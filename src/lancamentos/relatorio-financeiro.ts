import { Prisma } from '@prisma/client';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import type { Tx } from '../autorizacao/politica';
import { calendarioPerfis } from '../autorizacao/validade-modelo';
import { periodoOrgao } from '../orgaos/acesso-sociedades';
import { saldosPorConta } from './saldos-por-conta';

export class PeriodoRelatorioDto extends createZodDto(z.object({
  inicio: z.iso.date().refine(data => data >= '0001-01-01'),
  fim: z.iso.date(),
}).refine(({ inicio, fim }) => inicio <= fim, { message: 'A data final deve ser igual ou posterior à inicial.' })) {}

type Linha = {
  tipo: 'RECEITA' | 'DESPESA'; categoria: string | null; detalhe: string | null;
  mes: string; valor: Prisma.Decimal;
};

function agrupar(linhas: Linha[]) {
  const categorias = new Map<string | null, Map<string | null, number>>();
  let total = 0;
  for (const linha of linhas) {
    const itens = categorias.get(linha.categoria) ?? new Map<string | null, number>();
    const centavos = linha.valor.times(100).toNumber();
    itens.set(linha.detalhe, (itens.get(linha.detalhe) ?? 0) + centavos);
    categorias.set(linha.categoria, itens);
    total += centavos;
  }
  return { total, categorias: Array.from(categorias, ([nome, detalhes]) => {
    const itens = Array.from(detalhes, ([nome, valor]) => ({ nome, valor }));
    return { nome, itens, subtotal: itens.reduce((soma, i) => soma + i.valor, 0) };
  }) };
}

async function responsaveisDoRelatorio(tx: Tx, igreja_id: string, fim: string) {
  const { dia: hoje } = await calendarioPerfis(tx, igreja_id, new Date());
  const referencia = fim < hoje ? fim : hoje;
  const data = new Date(referencia);
  const vigencia = { igreja_id, ...periodoOrgao(data) };
  const presidentes = await tx.presidencia_conselho.findMany({ where: vigencia,
    select: { oficial: { select: { pessoa: { select: { nome_completo: true } } } } }, take: 2 });
  const tesoureiros = await tx.ocupacao_cargo.findMany({ where: {
    ...vigencia, AND: [{ OR: [{ termino_previsto: null }, { termino_previsto: { gte: data } }] }],
    cargo: { orgao: { tipo: 'CONSELHO', constituicao: 'OFICIAL' }, OR: [{ funcao: 'TESOUREIRO' }, { codigo: 'TESOUREIRO' }] },
  }, select: { pessoa: { select: { nome_completo: true } } }, take: 2 });
  return { referencia, presidente: presidentes.length === 1 ? presidentes[0].oficial.pessoa.nome_completo : null,
    tesoureiro: tesoureiros.length === 1 ? tesoureiros[0].pessoa.nome_completo : null };
}

export async function relatorioFinanceiro(tx: Tx, igreja_id: string, { inicio, fim }: PeriodoRelatorioDto) {
  const de = new Date(inicio), ate = new Date(fim);
  const igreja = await tx.igreja.findUniqueOrThrow({ where: { id: igreja_id }, select: {
    nome: true, url_logo: true, cnpj: true, logradouro: true, numero: true, complemento: true,
    bairro: true, cidade: true, estado: true, cep: true,
  } });
  const responsaveis = await responsaveisDoRelatorio(tx, igreja_id, fim);
  const saldos = await saldosPorConta(tx, igreja_id, de, ate);
  const linhas = await tx.$queryRaw<Linha[]>`
    SELECT l.tipo_transacao AS tipo, COALESCE(cr.nome, cd.nome) AS categoria,
           COALESCE(r.nome, d.nome) AS detalhe, to_char(l.data_transacao, 'YYYY-MM') AS mes, SUM(l.valor) AS valor
    FROM lancamentos l
    LEFT JOIN receitas r ON l.tipo_transacao = 'RECEITA' AND r.id = l.receita_id AND r.igreja_id = l.igreja_id
    LEFT JOIN cat_receita cr ON cr.id = r.cat_receita_id AND cr.igreja_id = l.igreja_id
    LEFT JOIN despesas d ON l.tipo_transacao = 'DESPESA' AND d.id = l.despesa_id AND d.igreja_id = l.igreja_id
    LEFT JOIN cat_despesa cd ON cd.id = d.cat_despesa_id AND cd.igreja_id = l.igreja_id
    WHERE l.igreja_id = ${igreja_id} AND l.data_transacao BETWEEN ${de}::date AND ${ate}::date
      AND l.tipo_transacao IN ('RECEITA', 'DESPESA')
    GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`;
  const pares = await tx.lancamentos.groupBy({
    by: ['conta_id', 'conta_destino_id'],
    where: { igreja_id, tipo_transacao: 'TRANSFERENCIA', data_transacao: { gte: de, lte: ate } },
    _sum: { valor: true }, _count: true, orderBy: [{ conta_id: 'asc' }, { conta_destino_id: 'asc' }],
  });
  const nomes = new Map(saldos.map(c => [c.id, c.descricao]));
  const transferencias = pares.map(p => ({
    origem: nomes.get(p.conta_id) ?? 'Conta indisponível',
    destino: nomes.get(p.conta_destino_id ?? '') ?? 'Conta indisponível',
    quantidade: p._count, valor: p._sum.valor!.times(100).toNumber(),
  })).sort((a, b) => a.origem.localeCompare(b.origem, 'pt-BR') || a.destino.localeCompare(b.destino, 'pt-BR'));
  const receitas = agrupar(linhas.filter(l => l.tipo === 'RECEITA'));
  const despesas = agrupar(linhas.filter(l => l.tipo === 'DESPESA'));
  const contas = saldos.map(c => ({
    id: c.id, nome: c.descricao, anterior: Math.round(c.saldo_anterior * 100), final: Math.round(c.saldo_final * 100),
  }));
  const mensal: Record<string, { receitas: number; despesas: number }> = {};
  for (const linha of linhas) {
    const mes = mensal[linha.mes] ??= { receitas: 0, despesas: 0 };
    mes[linha.tipo === 'RECEITA' ? 'receitas' : 'despesas'] += linha.valor.times(100).toNumber();
  }
  // O contrato expressa todos os valores monetários em centavos.
  return { igreja, responsaveis, inicio, fim, emitido: new Date().toISOString(), receitas, despesas, transferencias, contas, mensal,
    resultado: receitas.total - despesas.total,
    total_transferencias: transferencias.reduce((s, t) => s + t.valor, 0),
    saldo_anterior: contas.reduce((s, c) => s + c.anterior, 0), saldo_final: contas.reduce((s, c) => s + c.final, 0) };
}
