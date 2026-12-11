import { exigirServicoDoUsuario, podeServico } from '../autorizacao/operacao-atual';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { logs_atividades_acao, oficial_evento_tipo, oficio_tipo, Prisma, usuarios_perfil } from '@prisma/client';
import { z } from 'zod';
import { exigirAcessoSensivel } from './acesso-sensivel.service';
import { PrismaService } from '../prisma/prisma.service';
import { contaDaSessao, type Ator } from '../autorizacao/politica';
import { exigirServicoHistorico } from './autorizacao-historico';
import { transacaoSerializavel } from '../orgaos/idempotencia';

const dia = z.iso.date().refine(s => { const d = new Date(`${s}T00:00:00.000Z`); return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s; });
const texto = z.string().trim().min(1).max(1000);
const registroSchema = z.object({ pessoa_id: z.string().uuid(), tipo: z.nativeEnum(oficio_tipo), ativo: z.boolean().default(true) }).strict();
const situacaoSchema = z.object({ ativo: z.boolean() }).strict();
const eventoSchema = z.object({ tipo: z.nativeEnum(oficial_evento_tipo), data_efeito: dia, ordem: z.number().int().min(1).max(9999), autoridade: texto, evidencia: texto, observacoes: z.string().trim().max(1000).optional(), evento_restaurado_id: z.string().uuid().optional() }).strict().refine(v => (v.tipo === 'RESTAURACAO') === !!v.evento_restaurado_id);
const textoOpcional = z.string().trim().max(1000).optional();
const ordenacaoPastoralSchema = z.strictObject({
  tipo: z.literal('ORDENACAO'),
  data_efeito: dia,
  autoridade: textoOpcional,
  evidencia: textoOpcional,
});
const registroEventoSchema = z.union([eventoSchema, ordenacaoPastoralSchema]);
const encerramentoSchema = z.object({ motivo: texto, autoridade: texto, evidencia: texto }).strict();
const vinculoSchema = z.object({ modalidade: texto, concilio: texto, ato: texto, data_inicio: dia, data_fim: dia.optional(), encerramento: encerramentoSchema.optional(), exercicio_institucional: z.boolean(), evidencia: texto }).strict().refine(v => (!v.data_fim && !v.encerramento) || (!!v.data_fim && !!v.encerramento && v.data_fim >= v.data_inicio));
type Tx = Prisma.TransactionClient;

const selecaoMandato = {
  id: true,
  data_eleicao: true,
  data_posse: true,
  termino_previsto: true,
  termino_efetivo: true,
  revisoes_pendentes: { where: { revisado_em: null }, select: { id: true }, take: 1 },
} satisfies Prisma.mandato_oficialSelect;

function apresentarMandato({ revisoes_pendentes, ...mandato }: Prisma.mandato_oficialGetPayload<{ select: typeof selecaoMandato }>) {
  return { ...mandato, revisao_pendente: revisoes_pendentes.length > 0 };
}

/** Comandos internos de registro; o operador não representa o órgão que decidiu o ato. */
@Injectable()
export class OficiaisService {
  constructor(private readonly prisma: PrismaService) {}

  async listarPeriodos(igrejaId: string, oficialId: string) {
    const oficial = await this.prisma.oficial.findFirst({ where: { id: oficialId, igreja_id: igrejaId }, select: { id: true } });
    if (!oficial) throw new NotFoundException('Oficial não encontrado nesta igreja.');
    const [mandatos, vinculos] = await Promise.all([
      this.prisma.mandato_oficial.findMany({ where: { igreja_id: igrejaId, oficial_id: oficialId },
        select: selecaoMandato, orderBy: { data_posse: 'desc' } }),
      this.prisma.vinculo_pastoral.findMany({ where: { igreja_id: igrejaId, oficial_id: oficialId },
        select: { id: true, modalidade: true, concilio: true, data_inicio: true, data_fim: true, exercicio_institucional: true },
        orderBy: { data_inicio: 'desc' } }),
    ]);
    return { mandatos: mandatos.map(apresentarMandato), vinculos };
  }

  async ordenacoesEMandatosDaPessoa(ator: Ator, pessoaId: string) {
    const igreja_id = ator.igreja_id;
    const conta = await contaDaSessao(this.prisma, ator);
    const podeConsultarAcervo = await podeServico(this.prisma, conta, 'HISTORICO_OFICIAIS_CONSULTAR');
    const pessoa = await this.prisma.pessoas.findFirst({
      where: { id: pessoaId, igreja_id },
      select: { oficiais: { where: { igreja_id }, select: {
        tipo: true,
        eventos: { where: { igreja_id, tipo: 'ORDENACAO' }, select: { id: true, data_efeito: true } },
        mandatos: { where: { igreja_id }, select: selecaoMandato },
        registros_historicos: podeConsultarAcervo && {
          where: { igreja_id, tipo: 'ORDENACAO' },
          select: { id: true, data_evento: true, situacao_documental: true },
        },
      } } },
    });
    if (!pessoa) throw new NotFoundException('Pessoa não encontrada nesta igreja.');

    const ordenacoes = pessoa.oficiais.flatMap(({ tipo, eventos, registros_historicos }) => [
      ...eventos.map(e => ({ id: e.id, tipo, data: e.data_efeito, situacao_documental: null })),
      ...(registros_historicos ?? []).map(r => ({ id: r.id, tipo, data: r.data_evento, situacao_documental: r.situacao_documental })),
    ]).sort((a, b) => (b.data?.getTime() ?? -Infinity) - (a.data?.getTime() ?? -Infinity) || a.id.localeCompare(b.id));
    const mandatos = pessoa.oficiais.flatMap(({ tipo, mandatos }) => mandatos.map(m => ({ ...apresentarMandato(m), tipo })))
      .sort((a, b) => b.data_posse.getTime() - a.data_posse.getTime() || a.id.localeCompare(b.id));
    return { ordenacoes, mandatos };
  }

  private async autorizar(tx: Tx, igrejaId: string, usuarioId: string) {
    const usuario = await exigirServicoDoUsuario(tx, igrejaId, usuarioId, 'OFICIAIS_REGISTRAR');
    if (!usuario) throw new ForbiddenException('Operador não autorizado nesta igreja.');
  }
  private async oficialBloqueado(tx: Tx, igrejaId: string, oficialId: string) {
    const registros = await tx.$queryRaw<Array<{ id: string; tipo: oficio_tipo; pessoa_id: string; ativo: boolean }>>`
      SELECT id, tipo, pessoa_id, ativo FROM oficial WHERE id = ${oficialId} AND igreja_id = ${igrejaId} FOR UPDATE`;
    if (!registros.length) throw new NotFoundException('Oficial não encontrado nesta igreja.');
    return registros[0];
  }
  private async auditar(tx: Tx, igrejaId: string, usuarioId: string, tabela: string, id: string, dados: Prisma.InputJsonValue) {
    await tx.logs_atividades.create({ data: { igreja_id: igrejaId, usuario_id: usuarioId, acao: logs_atividades_acao.CRIACAO, tabela_afetada: tabela, registro_id: id, dados_novos: dados } });
  }

  private async conferirOficioAtivo(tx: Tx, igrejaId: string, pessoaId: string) {
    const ativo = await tx.oficial.findFirst({
      where: { igreja_id: igrejaId, pessoa_id: pessoaId, ativo: true },
      select: { id: true },
    });
    if (ativo) throw new ConflictException('Esta pessoa já tem um ofício ativo na igreja.');
  }

  async cadastrar(igrejaId: string, usuarioId: string, dados: z.input<typeof registroSchema>) {
    const validado = registroSchema.safeParse(dados);
    if (!validado.success) throw new BadRequestException('Dados do oficial inválidos.');
    return this.prisma.$transaction(async tx => {
      await this.autorizar(tx, igrejaId, usuarioId);
      const pessoa = await tx.pessoas.findFirst({ where: { id: validado.data.pessoa_id, igreja_id: igrejaId }, select: { id: true } });
      if (!pessoa) throw new NotFoundException('Pessoa não encontrada nesta igreja.');
      if (validado.data.ativo) await this.conferirOficioAtivo(tx, igrejaId, pessoa.id);
      const oficial = await tx.oficial.create({ data: { igreja_id: igrejaId, ...validado.data } });
      await this.auditar(tx, igrejaId, usuarioId, 'oficial', oficial.id, { pessoa_id: pessoa.id, tipo: oficial.tipo, ativo: oficial.ativo });
      return oficial;
    });
  }

  async alterarSituacao(igrejaId: string, usuarioId: string, oficialId: string, dados: z.infer<typeof situacaoSchema>) {
    const validado = situacaoSchema.safeParse(dados);
    if (!validado.success) throw new BadRequestException('Situação do ofício inválida.');
    const { ativo } = validado.data;
    return this.prisma.$transaction(async tx => {
      await this.autorizar(tx, igrejaId, usuarioId);
      const atual = await this.oficialBloqueado(tx, igrejaId, oficialId);
      if (atual.ativo === ativo) return { id: atual.id, ativo };
      if (ativo) await this.conferirOficioAtivo(tx, igrejaId, atual.pessoa_id);
      const atualizado = await tx.oficial.update({ where: { id: atual.id }, data: { ativo }, select: { id: true, ativo: true } });
      await tx.logs_atividades.create({ data: {
        igreja_id: igrejaId, usuario_id: usuarioId, acao: logs_atividades_acao.ATUALIZACAO,
        tabela_afetada: 'oficial', registro_id: atual.id,
        dados_antigos: { ativo: atual.ativo }, dados_novos: { ativo },
      } });
      return atualizado;
    });
  }

  async registrarEvento(igrejaId: string, usuarioId: string, oficialId: string, dados: z.input<typeof registroEventoSchema>, exigirConcessao = false, ator?: Ator) {
    const validado = registroEventoSchema.safeParse(dados);
    if (!validado.success) throw new BadRequestException('Dados do evento inválidos.');
    const v = validado.data, data = new Date(`${v.data_efeito}T00:00:00.000Z`);
    return transacaoSerializavel(this.prisma, async tx => {
      await exigirServicoHistorico(tx, igrejaId, usuarioId, 'HISTORICO_OFICIAIS_REGISTRAR', true, ator);
      if (exigirConcessao) await exigirAcessoSensivel(tx, igrejaId, usuarioId, 'registrar');
      const oficial = await this.oficialBloqueado(tx, igrejaId, oficialId);
      const escopo = { igreja_id: igrejaId, oficial_id: oficialId };
      let ordem: number;
      if ('ordem' in v) ordem = v.ordem;
      else {
        if (oficial.tipo !== 'PRESBITERO_DOCENTE')
          throw new BadRequestException('A ordenação sem ordem informada se aplica ao presbítero docente.');
        const existente = await tx.evento_oficial.findFirst({ where: { ...escopo, tipo: 'ORDENACAO' }, select: { id: true } });
        if (existente) throw new ConflictException('Já existe uma ordenação registrada para este ofício.');
        const ultimo = await tx.evento_oficial.findFirst({
          where: { ...escopo, data_efeito: data }, orderBy: { ordem: 'desc' }, select: { ordem: true },
        });
        ordem = (ultimo?.ordem ?? 0) + 1;
        if (ordem > 9999) throw new ConflictException('O limite de registros nesta data foi atingido.');
      }
      // Alterações retroativas precisam do futuro relatório de impacto; não alterar autoridade silenciosamente.
      const posterior = await tx.evento_oficial.findFirst({ where: { ...escopo, OR: [{ data_efeito: { gt: data } }, { data_efeito: data, ordem: { gte: ordem } }] }, select: { id: true } });
      if (posterior) throw new BadRequestException('Evento retroativo ou ordem ocupada exige conferência de impacto.');
      const evento = await tx.evento_oficial.create({ data: {
        ...escopo, ...v, data_efeito: data, ordem, autoridade: v.autoridade || 'Não informada',
        evidencia: v.evidencia || 'Referência documental não informada.',
      } });
      await this.auditar(tx, igrejaId, usuarioId, 'evento_oficial', evento.id, { oficial_id: oficialId, ...v, ordem });
      return evento;
    });
  }

  async registrarVinculoPastoral(igrejaId: string, usuarioId: string, oficialId: string, dados: z.infer<typeof vinculoSchema>) {
    const validado = vinculoSchema.safeParse(dados);
    if (!validado.success) throw new BadRequestException('Dados do vínculo pastoral inválidos.');
    const v = validado.data;
    return this.prisma.$transaction(async tx => {
      await this.autorizar(tx, igrejaId, usuarioId);
      const oficial = await this.oficialBloqueado(tx, igrejaId, oficialId);
      if (oficial.tipo !== 'PRESBITERO_DOCENTE') throw new BadRequestException('Vínculo pastoral exige presbítero docente.');
      const vinculo = await tx.vinculo_pastoral.create({ data: { igreja_id: igrejaId, oficial_id: oficialId, modalidade: v.modalidade, concilio: v.concilio, ato: v.ato, data_inicio: new Date(`${v.data_inicio}T00:00:00.000Z`), data_fim: v.data_fim ? new Date(`${v.data_fim}T00:00:00.000Z`) : null, motivo_fim: v.encerramento?.motivo, autoridade_fim: v.encerramento?.autoridade, evidencia_fim: v.encerramento?.evidencia, exercicio_institucional: v.exercicio_institucional, evidencia: v.evidencia } });
      await this.auditar(tx, igrejaId, usuarioId, 'vinculo_pastoral', vinculo.id, { oficial_id: oficialId, ...v });
      return vinculo;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async encerrarVinculoPastoral(igrejaId: string, usuarioId: string, vinculoId: string, dados: z.infer<typeof encerramentoSchema> & { data_fim: string }) {
    const validado = encerramentoSchema.extend({ data_fim: dia }).safeParse(dados);
    if (!validado.success) throw new BadRequestException('Dados de encerramento pastoral inválidos.');
    const v = validado.data, fim = new Date(`${v.data_fim}T00:00:00.000Z`);
    return this.prisma.$transaction(async tx => {
      await this.autorizar(tx, igrejaId, usuarioId);
      // Usa a mesma ordem de bloqueio da inclusão de eventos retroativos.
      await tx.$queryRaw`SELECT o.id FROM oficial o JOIN vinculo_pastoral v ON v.oficial_id = o.id AND v.igreja_id = o.igreja_id WHERE v.id = ${vinculoId} AND v.igreja_id = ${igrejaId} FOR UPDATE OF o`;
      const rows = await tx.$queryRaw<Array<{ id: string; data_inicio: Date; data_fim: Date | null }>>`SELECT id, data_inicio, data_fim FROM vinculo_pastoral WHERE id = ${vinculoId} AND igreja_id = ${igrejaId} FOR UPDATE`;
      const atual = rows[0];
      if (!atual) throw new NotFoundException('Vínculo pastoral não encontrado nesta igreja.');
      if (atual.data_fim || fim < atual.data_inicio) throw new BadRequestException('Vínculo já encerrado ou data anterior ao início.');
      const vinculo = await tx.vinculo_pastoral.update({ where: { id: vinculoId }, data: { data_fim: fim, motivo_fim: v.motivo, autoridade_fim: v.autoridade, evidencia_fim: v.evidencia } });
      await tx.logs_atividades.create({ data: { igreja_id: igrejaId, usuario_id: usuarioId, acao: logs_atividades_acao.ATUALIZACAO, tabela_afetada: 'vinculo_pastoral', registro_id: vinculoId, dados_antigos: { data_fim: null }, dados_novos: { ...v } } });
      return vinculo;
    });
  }

}
