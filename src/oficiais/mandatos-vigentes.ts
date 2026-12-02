import type { Tx } from '../autorizacao/politica';

export function mandatosVigentes(tx: Tx, igreja_id: string, data: Date) {
  return tx.mandato_oficial.findMany({
    where: { igreja_id, data_posse: { lte: data }, OR: [
      { termino_efetivo: { gte: data } }, { termino_efetivo: null, termino_previsto: { gte: data } },
    ] },
    select: { id: true, data_posse: true, termino_previsto: true, termino_efetivo: true,
      oficial: { select: { tipo: true, pessoa: { select: { nome_completo: true } } } } },
    orderBy: [{ termino_previsto: 'asc' }, { id: 'asc' }],
  });
}
