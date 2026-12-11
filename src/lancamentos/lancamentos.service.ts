import { gravarPorServico } from '../autorizacao/escrita-servico';
import type { Ator, Tx } from '../autorizacao/politica';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { lancamentos_tipo_transacao as Tipo, Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { CreateLancamentoDto } from './dto/create-lancamento.dto';
import { UpdateLancamentoDto } from './dto/update-lancamento.dto';
import { ListarLancamentosDto } from './dto/listar-lancamentos.dto';
import { PeriodoRelatorioDto, relatorioFinanceiro } from './relatorio-financeiro';
import { saldosPorConta } from './saldos-por-conta';

export const camposComprovante = { id: true, igreja_id: true, nome: true, created_at: true, arquivo: { select: { tamanho: true } } } as const;
const RELACOES = { contas: true, conta_destino: true, receitas: true, despesas: true, pessoas: true, acoes: true } as const;
const COM_COMPROVANTE = { ...RELACOES, comprovante: { select: camposComprovante } } as const;

type LancamentoDetalhado = Prisma.lancamentosGetPayload<{ include: typeof RELACOES }>;
type ContasDoLancamento = Pick<LancamentoDetalhado, 'tipo_transacao' | 'conta_id' | 'conta_destino_id'>;

function isolarVinculos<T extends LancamentoDetalhado>(l: T) {
  const daIgreja = <V extends { igreja_id: string }>(r: V | null) => r?.igreja_id === l.igreja_id ? r : null;
  return { ...l, contas: daIgreja(l.contas), conta_destino: daIgreja(l.conta_destino), acoes: daIgreja(l.acoes),
    receitas: daIgreja(l.receitas), despesas: daIgreja(l.despesas), pessoas: daIgreja(l.pessoas) };
}

function dadosDaTransferencia(dto: UpdateLancamentoDto, anterior?: ContasDoLancamento) {
  if ((dto.tipo_transacao ?? anterior?.tipo_transacao) !== Tipo.TRANSFERENCIA) {
    if (dto.conta_destino_id) throw new BadRequestException('Conta de destino é exclusiva de transferências.');
    return anterior?.tipo_transacao === Tipo.TRANSFERENCIA ? { conta_destino_id: null } : {};
  }

  const origem = dto.conta_id ?? anterior?.conta_id;
  const destino = dto.conta_destino_id === undefined ? anterior?.conta_destino_id : dto.conta_destino_id;
  if (!destino || !origem || origem === destino) {
    throw new BadRequestException('Selecione contas de origem e destino distintas.');
  }
  if (dto.receita_id || dto.despesa_id || dto.pessoa_id || dto.acao_id) {
    throw new BadRequestException('Transferências entre contas não têm categoria, pessoa ou ação.');
  }
  return { conta_destino_id: destino, receita_id: null, despesa_id: null, pessoa_id: null, acao_id: null };
}

@Injectable()
export class LancamentosService {
  constructor(private readonly prisma: PrismaService) {}

  private async conferirVinculos(tx: Tx, igreja_id: string, dto: UpdateLancamentoDto) {
    const vinculos = await Promise.all([
      dto.conta_id ? tx.contas.findFirst({ where: { id: dto.conta_id, igreja_id }, select: { id: true } }) : true,
      dto.conta_destino_id ? tx.contas.findFirst({ where: { id: dto.conta_destino_id, igreja_id }, select: { id: true } }) : true,
      dto.acao_id ? tx.acoes.findFirst({ where: { id: dto.acao_id, igreja_id }, select: { id: true } }) : true,
      dto.receita_id ? tx.receitas.findFirst({ where: { id: dto.receita_id, igreja_id }, select: { id: true } }) : true,
      dto.despesa_id ? tx.despesas.findFirst({ where: { id: dto.despesa_id, igreja_id }, select: { id: true } }) : true,
      dto.pessoa_id ? tx.pessoas.findFirst({ where: { id: dto.pessoa_id, igreja_id }, select: { id: true } }) : true,
      dto.comprovante_id ? tx.comprovante_lancamento.findFirst({ where: { id: dto.comprovante_id, igreja_id }, select: { id: true } }) : true,
    ]);
    if (vinculos.includes(null)) throw new BadRequestException('Vínculo indisponível nesta igreja.');
  }

  async create(igreja_id: string, usuario_id: string, dto: CreateLancamentoDto, ator?: Ator) {
    return gravarPorServico(this.prisma, ator, 'LANCAMENTOS_REGISTRAR', async tx => {
      const data = { ...dto, ...dadosDaTransferencia(dto) };
      await this.conferirVinculos(tx, igreja_id, data);
      return isolarVinculos(await tx.lancamentos.create({
        data: { ...data, igreja_id, usuario_id, data_transacao: new Date(dto.data_transacao) },
        include: COM_COMPROVANTE,
      }));
    });
  }

  async findAll(igreja_id: string, filtros: ListarLancamentosDto = {}) {
    const {
      page = 1, per_page = 20, tipo, conta_id, pessoa_id, cat_receita_id, cat_despesa_id, de, ate, mes, ano,
    } = filtros;
    const skip = (page - 1) * per_page;
    const where: Prisma.lancamentosWhereInput = { igreja_id };
    if (tipo) where.tipo_transacao = tipo;
    if (conta_id) where.OR = [{ conta_id }, { conta_destino_id: conta_id }];
    if (pessoa_id) where.pessoas = { id: pessoa_id, igreja_id };
    if (cat_receita_id) {
      where.tipo_transacao = Tipo.RECEITA;
      where.receitas = { igreja_id, cat_receita: { id: cat_receita_id, igreja_id } };
    }
    if (cat_despesa_id) {
      where.tipo_transacao = Tipo.DESPESA;
      where.despesas = { igreja_id, cat_despesa: { id: cat_despesa_id, igreja_id } };
    }
    if (mes !== undefined && ano !== undefined) {
      where.data_transacao = {
        gte: new Date(Date.UTC(ano, mes - 1, 1)),
        lte: new Date(Date.UTC(ano, mes, 0)),
      };
    }
    if (de || ate) {
      where.AND = { data_transacao: { gte: de ? new Date(de) : undefined, lte: ate ? new Date(ate) : undefined } };
    }

    const [data, total] = await Promise.all([
      this.prisma.lancamentos.findMany({
        where, skip, take: per_page,
        orderBy: [{ data_transacao: 'desc' }, { created_at: 'desc' }, { id: 'asc' }],
        include: COM_COMPROVANTE,
      }),
      this.prisma.lancamentos.count({ where }),
    ]);

    return { data: data.map(isolarVinculos), meta: { total, page, per_page, total_pages: Math.ceil(total / per_page) } };
  }

  async opcoesDeFiltro(igreja_id: string) {
    const categoria = { select: { id: true, nome: true }, orderBy: { nome: 'asc' } } as const;
    const [contas, pessoas, categorias_receita, categorias_despesa] = await Promise.all([
      this.prisma.contas.findMany({
        where: { igreja_id },
        select: { id: true, descricao: true },
        orderBy: { descricao: 'asc' },
      }),
      this.prisma.pessoas.findMany({
        where: { igreja_id, lancamentos: { some: { igreja_id } } },
        select: { id: true, nome_completo: true },
        orderBy: [{ nome_completo: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.cat_receita.findMany({
        where: { igreja_id, receitas: { some: { igreja_id, lancamentos: { some: { igreja_id, tipo_transacao: Tipo.RECEITA } } } } },
        ...categoria,
      }),
      this.prisma.cat_despesa.findMany({
        where: { igreja_id, despesas: { some: { igreja_id, lancamentos: { some: { igreja_id, tipo_transacao: Tipo.DESPESA } } } } },
        ...categoria,
      }),
    ]);
    return { contas, pessoas, categorias_receita, categorias_despesa };
  }

  async anosRelatorios(igreja: string) {
    const anos = await this.prisma.$queryRaw<{ ano: number }[]>`
      SELECT DISTINCT EXTRACT(YEAR FROM data_transacao)::int AS ano
      FROM lancamentos WHERE igreja_id = ${igreja} ORDER BY ano DESC`;
    return anos.map(a => a.ano);
  }

  relatorio(igreja: string, periodo: PeriodoRelatorioDto) {
    return this.prisma.$transaction(tx => relatorioFinanceiro(tx, igreja, periodo),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async balanco(igreja_id: string, mes: number, ano: number) {
    const inicio = new Date(Date.UTC(ano, mes - 1, 1));
    const fim = new Date(Date.UTC(ano, mes, 0));
    const where = { igreja_id, data_transacao: { gte: inicio, lte: fim } };
    return this.prisma.$transaction(async tx => {
      const lancamentos = await tx.lancamentos.findMany({
        where,
        orderBy: [{ data_transacao: 'desc' }, { created_at: 'desc' }, { id: 'asc' }],
        include: RELACOES,
      });
      const total = (tipo: Tipo) => lancamentos
        .filter(l => l.tipo_transacao === tipo)
        .reduce((soma, l) => soma.plus(l.valor), new Prisma.Decimal(0));
      const receitas = total(Tipo.RECEITA);
      const despesas = total(Tipo.DESPESA);

      return {
        mes, ano,
        total_receitas: receitas.toNumber(),
        total_despesas: despesas.toNumber(),
        saldo: receitas.minus(despesas).toNumber(),
        saldos_contas: await saldosPorConta(tx, igreja_id, inicio, fim),
        lancamentos: lancamentos.map(isolarVinculos),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async findOne(id: string, igreja_id: string, tx: Tx = this.prisma) {
    const lancamento = await tx.lancamentos.findFirst({
      where: { id, igreja_id },
      include: COM_COMPROVANTE,
    });
    if (!lancamento) throw new NotFoundException('Lançamento não encontrado.');
    return isolarVinculos(lancamento);
  }

  async update(id: string, igreja_id: string, dto: UpdateLancamentoDto, ator?: Ator) {
    return gravarPorServico(this.prisma, ator, 'LANCAMENTOS_EDITAR', async tx => {
      await tx.$queryRaw`SELECT id FROM lancamentos WHERE id = ${id} AND igreja_id = ${igreja_id} FOR UPDATE`;
      const anterior = await this.findOne(id, igreja_id, tx);
      const { data_transacao, ...dados } = dto;
      const data = { ...dados, ...dadosDaTransferencia(dto, anterior) };
      await this.conferirVinculos(tx, igreja_id, data);
      return isolarVinculos(await tx.lancamentos.update({
        where: { id, igreja_id },
        data: { ...data, ...(data_transacao ? { data_transacao: new Date(data_transacao) } : {}) },
        include: COM_COMPROVANTE,
      }));
    });
  }

  async remove(id: string, igreja_id: string, ator?: Ator) {
    return gravarPorServico(this.prisma, ator, 'LANCAMENTOS_EXCLUIR', async tx => {
      const removidos = await tx.lancamentos.deleteMany({ where: { id, igreja_id } });
      if (!removidos.count) throw new NotFoundException('Lançamento não encontrado.');
      return { message: 'Lançamento removido com sucesso.' };
    });
  }
}
