import { prazoPadrao, prazosTransicao } from '../autorizacao/transicao-mandatos';
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { logs_atividades_acao } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service';
import { hashAto, registrarRequisicao, requisicaoAnterior, transacaoSerializavel } from './idempotencia';

const entrada = z.strictObject({
  fuso_iana: z.string().trim().min(1).max(100),
  dias_transicao_mandato: z.literal(prazosTransicao).optional(),
  idempotencia: z.uuid(),
});

// O catálogo do Intl omite UTC e os deslocamentos fixos do grupo Etc.
const fusosDisponiveis = [...new Set([
  ...Intl.supportedValuesOf('timeZone'),
  'UTC',
  ...Array.from({ length: 12 }, (_, i) => `Etc/GMT+${i + 1}`),
  ...Array.from({ length: 14 }, (_, i) => `Etc/GMT-${i + 1}`),
])].sort();

@Injectable()
export class FusoIgrejaService {
  constructor(private readonly prisma: PrismaService) {}

  async consultar(igreja: string) {
    const atual = await this.prisma.configuracao_fuso_igreja.findUnique({ where: { igreja_id: igreja }, select: { fuso_iana: true, dias_transicao_mandato: true, atualizado_em: true } });
    return { configuracao: atual, dias_transicao_mandato: atual?.dias_transicao_mandato ?? prazoPadrao, em_uso_pelos_orgaos: true, fusos_disponiveis: fusosDisponiveis };
  }

  async registrar(igreja: string, usuario: string, dados: z.infer<typeof entrada>) {
    const parsed = entrada.safeParse(dados);
    if (!parsed.success) throw new BadRequestException('Confira o fuso e o prazo de transição (30, 60, 90 ou 120 dias).');
    const { idempotencia: chave, ...v } = parsed.data;
    try { new Intl.DateTimeFormat('pt-BR', { timeZone: v.fuso_iana }).format(new Date()); }
    catch { throw new BadRequestException('Fuso horário IANA inválido.'); }
    const contexto = { igreja, usuario, idempotencia: chave.toLowerCase(), tipo: 'FUSO_IGREJA', hash: hashAto({ operacao: 'FUSO_IGREJA', dados: v }) };
    return transacaoSerializavel(this.prisma, async tx => {
      await tx.$queryRaw`SELECT id FROM usuarios WHERE id = ${usuario} AND igreja_id = ${igreja} FOR UPDATE`;
      if (!await tx.usuarios.findFirst({ where: { id: usuario, igreja_id: igreja, ativo: true, perfil: 'ADMINISTRADOR' }, select: { id: true } })) throw new ForbiddenException('Operador não autorizado.');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${igreja + ':fuso-orgao'}, 0))`;
      const repetida = await requisicaoAnterior(tx, contexto);
      if (repetida) {
        if (repetida.id !== igreja || typeof repetida.fuso_iana !== 'string') throw new BadRequestException('Resultado anterior indisponível.');
        return { id: igreja, fuso_iana: repetida.fuso_iana,
          ...(typeof repetida.dias_transicao_mandato === 'number' && { dias_transicao_mandato: repetida.dias_transicao_mandato }) };
      }
      await tx.$executeRaw`UPDATE igreja SET updated_at = updated_at WHERE id = ${igreja}`;
      const anterior = await tx.configuracao_fuso_igreja.findUnique({ where: { igreja_id: igreja }, select: { fuso_iana: true, dias_transicao_mandato: true } });
      await tx.configuracao_fuso_igreja.upsert({ where: { igreja_id: igreja }, create: { igreja_id: igreja, ...v }, update: v });
      await tx.logs_atividades.create({ data: { igreja_id: igreja, usuario_id: usuario, acao: anterior ? logs_atividades_acao.ATUALIZACAO : logs_atividades_acao.CRIACAO, tabela_afetada: 'configuracao_fuso_igreja', registro_id: igreja, dados_antigos: anterior ?? undefined, dados_novos: v } });
      const resposta = { id: igreja, ...v };
      await registrarRequisicao(tx, contexto, resposta);
      return resposta;
    });
  }
}
