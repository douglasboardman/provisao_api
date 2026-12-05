import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { SecretariaBaseService, type AtorSecretaria, type Tx } from './secretaria-base.service';
import { validar } from './secretaria.dto';
import { acessoInstitucionalAtas } from './sigilo-ata';

const normalizar = (nome: string) => nome.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const termo = z.string().trim().min(1).max(120).transform(v => v.replace(/\s+/g, ' '));
const temaSchema = z.object({
  idempotencia: z.uuid(), nome: termo, sinonimos: z.array(termo).max(30), revisao: z.int().nonnegative(),
}).strict().refine(t => new Set([t.nome, ...t.sinonimos].map(normalizar)).size === t.sinonimos.length + 1,
  'Use termos diferentes para o nome e os sinônimos.');
const classificacaoSchema = z.object({ idempotencia: z.uuid(), vinculado: z.boolean() }).strict();
const selecao = { id: true, nome: true, sinonimos: true, revisao: true } as const;

@Injectable()
export class TemasDeliberacoesService {
  constructor(private readonly base: SecretariaBaseService) {}

  private listar(tx: Tx, igreja_id: string) {
    return tx.tema_deliberacao.findMany({ where: { igreja_id }, select: selecao, orderBy: [{ nome_normalizado: 'asc' }, { id: 'asc' }] });
  }

  catalogo(ator: AtorSecretaria) {
    return this.base.prisma.$transaction(async tx => {
      const conta = await this.base.operador(tx, ator, true);
      if (!(await acessoInstitucionalAtas(tx, ator.igreja_id, conta.pessoa_id)).conselheiro &&
          !await this.base.podeGerirCadastros(tx, conta)) throw new ForbiddenException();
      return this.listar(tx, ator.igreja_id);
    }, { isolationLevel: 'RepeatableRead' });
  }

  salvarTema(ator: AtorSecretaria, id: string | null, entrada: unknown) {
    const v = validar(temaSchema, entrada);
    const data = { nome: v.nome, nome_normalizado: normalizar(v.nome), sinonimos: v.sinonimos };
    return this.base.comando(ator, 'SALVAR_TEMA', id, v, async tx => {
      if (!id) {
        if (v.revisao !== 0) throw new ConflictException('Revise o cadastro do tema.');
        return tx.tema_deliberacao.create({ data: { ...data, igreja_id: ator.igreja_id }, select: { id: true } });
      }
      const editado = await tx.tema_deliberacao.updateMany({ where: { id, igreja_id: ator.igreja_id, revisao: v.revisao },
        data: { ...data, revisao: { increment: 1 } } });
      if (!editado.count) throw new ConflictException('O tema mudou ou está indisponível. Reabra o cadastro.');
      return { id };
    }, async tx => {
      if (!await this.base.podeGerirCadastros(tx, await this.base.operador(tx, ator))) throw new ForbiddenException('Gestão de temas reservada à Secretaria ou à Administração.');
    }).catch((erro: unknown) => {
      if (erro instanceof Prisma.PrismaClientKnownRequestError && erro.code === 'P2002')
        throw new ConflictException('Já existe um tema com esse nome nesta igreja.');
      throw erro;
    });
  }

  private async versao(tx: Tx, ator: AtorSecretaria, documento: string, versaoId: string) {
    const conta = await this.base.operador(tx, ator, true);
    const d = await this.base.documento(tx, ator, documento, true);
    const versao = d.versoes.find(v => v.id === versaoId && v.congelado_em);
    if (!versao || d.tipo !== 'ATA') throw new NotFoundException('Versão de ata indisponível.');
    const atual = d.versao_atual === versao.numero && ['LEGADA_CONFERIDA', 'APROVADO', 'EXPEDIDO'].includes(d.estado);
    const contexto = (await this.base.contextoDeAtas(tx, ator, d.contexto_id, true)).contexto;
    const gestor = conta.perfil === 'ADMINISTRADOR' || await this.base.podeEditarAtaLegada(tx, contexto, conta);
    return { versao, editar: atual && gestor };
  }

  classificacoes(ator: AtorSecretaria, documento: string, versaoId: string) {
    return this.base.prisma.$transaction(async tx => {
      const { editar } = await this.versao(tx, ator, documento, versaoId);
      const vinculos = await tx.tema_resolucao.findMany({ where: { igreja_id: ator.igreja_id, versao_id: versaoId },
        select: { resolucao_id: true, tema: { select: { id: true, nome: true } }, atribuido_em: true,
          responsavel: { select: { nome_usuario: true } } }, orderBy: { tema: { nome_normalizado: 'asc' } } });
      return { editar, vinculos, catalogo: editar ? await this.listar(tx, ator.igreja_id) : [] };
    }, { isolationLevel: 'RepeatableRead' });
  }

  classificar(ator: AtorSecretaria, documento: string, versaoId: string, resolucao: string, tema: string, entrada: unknown) {
    const dados = { ...validar(classificacaoSchema, entrada), documento, versaoId, resolucao, tema };
    let contextoId: string;
    return this.base.comando(ator, 'CLASSIFICAR_TEMA', resolucao, dados, async tx => {
      const where = { resolucao_id: resolucao, tema_id: tema, igreja_id: ator.igreja_id, contexto_id: contextoId, versao_id: versaoId };
      if (dados.vinculado) await tx.tema_resolucao.createMany({ data: [{ ...where, atribuido_por_id: ator.sub }], skipDuplicates: true });
      else await tx.tema_resolucao.deleteMany({ where });
      return { id: resolucao };
    }, async tx => {
      const { versao, editar } = await this.versao(tx, ator, documento, versaoId);
      if (!editar) throw new ForbiddenException('A classificação exige uma ata atual e gestão autorizada neste contexto.');
      if (!versao.resolucoes.some(r => r.id === resolucao) ||
          !await tx.tema_deliberacao.findFirst({ where: { id: tema, igreja_id: ator.igreja_id }, select: { id: true } }))
        throw new NotFoundException('Deliberação ou tema indisponível.');
      contextoId = versao.contexto_id;
    });
  }
}
