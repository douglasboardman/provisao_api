import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { gravarPorServico } from '../autorizacao/escrita-servico';
import type { Ator } from '../autorizacao/politica';
import { PrivateStorageService } from '../private-storage/private-storage.service';
import { PrismaService } from '../prisma/prisma.service';
import { camposComprovante } from './lancamentos.service';

export const LIMITE_COMPROVANTE = 10 * 1024 * 1024;
const POR_PAGINA = 20;

function nomeDoPdf(original: string) {
  // Os navegadores enviam nomes UTF-8 no multipart, que o Multer pode interpretar como Latin-1.
  const decodificado = Buffer.from(original, 'latin1').toString('utf8');
  const nome = ([...original].every(c => c.charCodeAt(0) <= 255) && !decodificado.includes('\uFFFD') ? decodificado : original)
    .split(/[\\/]/).pop()?.replace(/[\p{Cc}\p{Cf}]/gu, '').normalize('NFC').replace(/\.pdf$/i, '').trim();
  return (nome || 'Comprovante').slice(0, 247) + '.pdf';
}

@Injectable()
export class ComprovantesService {
  constructor(private readonly prisma: PrismaService, private readonly storage: PrivateStorageService) {}

  async incluir(ator: Ator, file?: Express.Multer.File, lancamentoId?: string) {
    if (!file?.buffer.length || file.buffer.length > LIMITE_COMPROVANTE) {
      throw new BadRequestException('Selecione um PDF de até 10 MB.');
    }
    const bytes = file.buffer;
    const valido = bytes.subarray(0, 5).toString('ascii') === '%PDF-' &&
      await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true })
        .then(pdf => pdf.getPageCount() > 0)
        .catch(() => false);
    if (!valido) throw new BadRequestException('O comprovante deve ser um PDF válido com pelo menos uma página.');

    const igreja_id = ator.igreja_id;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return gravarPorServico(this.prisma, ator, lancamentoId ? 'LANCAMENTOS_EDITAR' : 'LANCAMENTOS_REGISTRAR', async tx => {
      if (lancamentoId && !await tx.lancamentos.findFirst({ where: { id: lancamentoId, igreja_id }, select: { id: true } })) {
        throw new NotFoundException('Lançamento não encontrado.');
      }
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`comprovante:${igreja_id}:${sha256}`}, 0))::text`;
      const existente = await tx.comprovante_lancamento.findFirst({ where: { igreja_id, sha256 }, select: camposComprovante });
      if (existente) return existente;

      const id = randomUUID();
      await this.storage.saveArtifact(tx, ator, id, bytes, LIMITE_COMPROVANTE);
      return tx.comprovante_lancamento.create({
        data: { id, igreja_id, nome: nomeDoPdf(file.originalname), sha256 },
        select: camposComprovante,
      });
    });
  }

  async listar(igreja_id: string, busca: string, pagina: number) {
    const termo = busca.trim().slice(0, 120);
    const where = { igreja_id, ...(termo ? { nome: { contains: termo, mode: 'insensitive' as const } } : {}) };
    const [data, total] = await this.prisma.$transaction([
      this.prisma.comprovante_lancamento.findMany({
        where, select: camposComprovante,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip: (pagina - 1) * POR_PAGINA, take: POR_PAGINA,
      }),
      this.prisma.comprovante_lancamento.count({ where }),
    ], { isolationLevel: 'RepeatableRead' });
    return { data, meta: { page: pagina, per_page: POR_PAGINA, total, total_pages: Math.ceil(total / POR_PAGINA) } };
  }

  async baixar(ator: Ator, id: string) {
    const comprovante = await this.prisma.comprovante_lancamento.findFirst({
      where: { id, igreja_id: ator.igreja_id },
      select: { nome: true, arquivo: true },
    });
    if (!comprovante) throw new NotFoundException('Comprovante não encontrado.');
    return {
      nome: comprovante.nome,
      bytes: await this.storage.readAuthorized(ator, comprovante.arquivo, 'comprovante_lancamento'),
    };
  }
}
