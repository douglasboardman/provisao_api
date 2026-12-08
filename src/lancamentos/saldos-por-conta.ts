import type { Prisma } from '@prisma/client';
import type { Tx } from '../autorizacao/politica';

export async function saldosPorConta(tx: Tx, igreja: string, inicio: Date, fim: Date) {
  const saldos = await tx.$queryRaw<{
    id: string; descricao: string; saldo_anterior: Prisma.Decimal; saldo_final: Prisma.Decimal;
    transferencias_recebidas: Prisma.Decimal; transferencias_enviadas: Prisma.Decimal;
  }[]>`
    WITH movimentos AS (
      SELECT conta_id, data_transacao, tipo_transacao,
        CASE WHEN tipo_transacao = 'RECEITA' THEN valor ELSE -valor END AS valor
      FROM lancamentos WHERE igreja_id = ${igreja} AND data_transacao <= ${fim}::date
      UNION ALL
      SELECT conta_destino_id, data_transacao, tipo_transacao, valor
      FROM lancamentos WHERE igreja_id = ${igreja} AND data_transacao <= ${fim}::date
        AND tipo_transacao = 'TRANSFERENCIA'
    )
    SELECT c.id, c.descricao,
      c.saldo_inicial + COALESCE(SUM(m.valor) FILTER (WHERE m.data_transacao < ${inicio}::date), 0) AS saldo_anterior,
      c.saldo_inicial + COALESCE(SUM(m.valor), 0) AS saldo_final,
      COALESCE(SUM(m.valor) FILTER (
        WHERE m.data_transacao >= ${inicio}::date AND m.tipo_transacao = 'TRANSFERENCIA' AND m.valor > 0
      ), 0) AS transferencias_recebidas,
      COALESCE(-SUM(m.valor) FILTER (
        WHERE m.data_transacao >= ${inicio}::date AND m.tipo_transacao = 'TRANSFERENCIA' AND m.valor < 0
      ), 0) AS transferencias_enviadas
    FROM contas c LEFT JOIN movimentos m ON m.conta_id = c.id
    WHERE c.igreja_id = ${igreja}
    GROUP BY c.id, c.descricao, c.saldo_inicial
    ORDER BY c.descricao, c.id`;
  return saldos.map(c => ({
    id: c.id, descricao: c.descricao,
    saldo_anterior: c.saldo_anterior.toNumber(),
    saldo_final: c.saldo_final.toNumber(),
    transferencias_recebidas: c.transferencias_recebidas.toNumber(),
    transferencias_enviadas: c.transferencias_enviadas.toNumber(),
  }));
}
