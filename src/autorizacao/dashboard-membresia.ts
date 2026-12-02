import { membresia_motivacao_evento, membresia_rol, membresia_tipo_evento } from '@prisma/client';
import { fontesDaMovimentacao, temFundamentoDocumental } from '../eventos-membresia/documentacao';
import { eventoVigente, sequenciaConferida } from '../eventos-membresia/estado-temporal';
import type { Tx } from './politica';

type Movimento = {
  id: string; pessoa_id: string; nome: string; data_evento: Date; ordem_dia: number | null;
  rol: membresia_rol; tipo_evento: membresia_tipo_evento; motivacao_evento: membresia_motivacao_evento;
  documentado: boolean;
};

export function periodosAte(dia: string, quantidade: number, mesesPorPeriodo: 1 | 6 | 12) {
  const [ano, mes] = dia.split('-').map(Number);
  const inicioAtual = Math.floor((mes - 1) / mesesPorPeriodo) * mesesPorPeriodo;
  return Array.from({ length: quantidade }, (_, i) => {
    const primeiroMes = inicioAtual - (quantidade - 1 - i) * mesesPorPeriodo;
    const inicio = new Date(Date.UTC(ano, primeiroMes, 1));
    const fim = i === quantidade - 1 ? new Date(dia) : new Date(Date.UTC(ano, primeiroMes + mesesPorPeriodo, 0));
    return { mes: inicio.toISOString().slice(0, 7), inicio, fim };
  });
}

export function resumirMembresia(movimentos: Movimento[], dia: string, comEvolucao: boolean) {
  const grupos = new Map<string, Movimento[]>();
  for (const evento of movimentos) {
    const grupo = grupos.get(evento.pessoa_id);
    if (grupo) grupo.push(evento);
    else grupos.set(evento.pessoa_id, [evento]);
  }
  const composicao: Record<membresia_rol, number> = { COMUNGANTES: 0, NAO_COMUNGANTES: 0, ROL_SEPARADO: 0, EXCLUIDOS: 0 };
  const recentes: Movimento[] = [];
  let pendentes = 0;
  const mensal = comEvolucao ? periodosAte(dia, 12, 1) : [];
  const semestral = comEvolucao ? periodosAte(dia, 6, 6) : [];
  const anual = comEvolucao ? periodosAte(dia, 5, 12) : [];
  const referencia = new Date(dia).getTime();
  const datas = new Set([referencia, ...[...mensal, ...semestral, ...anual].map(p => p.fim.getTime())]);
  const totais = new Map<number, number>();
  for (const data of datas) {
    const fim = new Date(data);
    let ativos = 0;
    const atual = data === referencia;
    for (const historico of grupos.values()) {
      const atos = historico.filter(e => e.data_evento <= fim);
      if (!atos.length) continue;
      if (atos.some(e => !e.documentado) || !sequenciaConferida(atos)) {
        if (atual) pendentes++;
        continue;
      }
      const estado = eventoVigente(atos, fim);
      if (estado.situacao !== 'DEFINIDO') continue;
      const rol = estado.evento.rol;
      if (rol === 'COMUNGANTES' || rol === 'NAO_COMUNGANTES') ativos++;
      if (!atual) continue;
      composicao[rol]++;
      if (rol === 'EXCLUIDOS') continue;
      const admissao = eventoVigente(atos.filter(e => e.tipo_evento === 'ADMISSAO'), fim);
      if (admissao.situacao === 'DEFINIDO') recentes.push(admissao.evento);
    }
    totais.set(data, ativos);
  }
  const serie = (periodos: typeof mensal) => periodos.map(({ mes, fim }) => ({ mes, ativos: totais.get(fim.getTime())! }));
  recentes.sort((a, b) => b.data_evento.getTime() - a.data_evento.getTime() || a.nome.localeCompare(b.nome, 'pt-BR') || a.id.localeCompare(b.id));
  return { composicao, pendentes, evolucao: serie(mensal), evolucao_semestral: serie(semestral), evolucao_anual: serie(anual),
    admissoes: recentes.slice(0, 6).map(e => ({ id: e.id, nome: e.nome, forma: e.motivacao_evento, data: e.data_evento })) };
}

export async function membresiaDashboard(tx: Tx, igreja_id: string, dia: string, comEvolucao: boolean) {
  const eventos = await tx.eventos_membresia.findMany({
    where: { igreja_id, pessoas: { igreja_id }, data_evento: { lte: new Date(dia) } },
    select: { id: true, pessoa_id: true, pessoas: { select: { nome_completo: true } }, data_evento: true,
      tipo_evento: true, ordem_dia: true, rol: true, motivacao_evento: true, referencia_documental: true, ...fontesDaMovimentacao },
  });
  return resumirMembresia(eventos.map(e => ({ ...e, nome: e.pessoas.nome_completo, documentado: temFundamentoDocumental(e) })), dia, comEvolucao);
}
