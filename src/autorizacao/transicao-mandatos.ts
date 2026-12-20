import type { oficio_tipo, Prisma } from '@prisma/client';
import type { Tx } from './politica';

export type Termo = {
  id: string;
  cargo_id: string | null;
  oficio: oficio_tipo | null;
  orgao_id: string | null;
  tipo_orgao: string;
  contexto: string;
  cargo: string;
  termino: Date;
  prazo: number;
};

export type CalendarioAcesso = { dia: string; termos: Termo[] };

export const prazosTransicao = [30, 60, 90, 120] as const;
export const prazoPadrao = 60;
const diaCivil = 86_400_000;

// Ao remover requisitos ou ações, inclua concessões que ainda poderiam
// voltar a valer com a maior janela, mesmo após mudança de fuso.
export function limiteHistoricoTransicao(agora: Date) {
  return new Date(+agora - (Math.max(...prazosTransicao) + 1) * diaCivil);
}

export function prazoTransicao(termino: Date, dia: string, prazo: number) {
  // Datas civis representadas à meia-noite UTC, inclusive no último dia de acesso.
  const decorridos = (Date.parse(dia) - termino.getTime()) / diaCivil;
  if (decorridos < 1 || decorridos > prazo) return null;
  const restantes = prazo - decorridos + 1;
  return {
    encerramento: termino.toISOString().slice(0, 10),
    ultimo_dia: new Date(termino.getTime() + prazo * diaCivil).toISOString().slice(0, 10),
    dias_restantes: restantes,
    alertar_login: restantes <= (prazo === 30 ? 15 : 30),
  };
}

/**
 * Somente para autorização operacional. O término previsto é inclusivo e o
 * campo fim da ocupação é exclusivo. Uma baixa antecipada ou a posse de um
 * sucessor (inclusive recondução) impede o uso da origem anterior.
 */
export async function termosEmTransicao(tx: Tx, igreja: string, pessoa: string, dia: string) {
  return tx.$queryRaw<Termo[]>`
    WITH calendario AS (
      SELECT ${dia}::date AS hoje, COALESCE((SELECT dias_transicao_mandato
        FROM configuracao_fuso_igreja WHERE igreja_id = ${igreja}), ${prazoPadrao}::int) AS prazo
    )
    SELECT oc.id, oc.cargo_id, NULL::text AS oficio, oc.orgao_id, org.tipo::text AS tipo_orgao,
      org.nome AS contexto, c.nome AS cargo, oc.termino_previsto AS termino, prazo
    FROM ocupacao_cargo oc
    JOIN cargo_orgao c ON c.id = oc.cargo_id AND c.igreja_id = oc.igreja_id AND c.ativo
    JOIN orgao_interno org ON org.id = oc.orgao_id AND org.igreja_id = oc.igreja_id AND org.ativo
    CROSS JOIN calendario
    WHERE oc.igreja_id = ${igreja} AND oc.pessoa_id = ${pessoa}
      AND oc.termino_previsto BETWEEN hoje - prazo AND hoje - 1
      AND (oc.fim IS NULL OR oc.fim > oc.termino_previsto)
      AND NOT EXISTS (SELECT 1 FROM ocupacao_cargo nova
        WHERE nova.igreja_id = oc.igreja_id AND nova.cargo_id = oc.cargo_id
          AND nova.inicio > oc.termino_previsto AND nova.inicio <= hoje)
    UNION ALL
    SELECT m.id, NULL, o.tipo::text, m.orgao_id,
      CASE WHEN o.tipo = 'DIACONO' THEN 'JUNTA' ELSE 'CONSELHO' END,
      COALESCE(org.nome, CASE WHEN o.tipo = 'DIACONO' THEN 'Junta Diaconal' ELSE 'Conselho' END),
      CASE WHEN o.tipo = 'DIACONO' THEN 'Diácono' ELSE 'Presbítero regente' END,
      COALESCE(m.termino_efetivo, m.termino_previsto), prazo
    FROM mandato_oficial m
    JOIN oficial o ON o.id = m.oficial_id AND o.igreja_id = m.igreja_id AND o.ativo
    LEFT JOIN orgao_interno org ON org.id = m.orgao_id AND org.igreja_id = m.igreja_id
    CROSS JOIN calendario
    WHERE m.igreja_id = ${igreja} AND o.pessoa_id = ${pessoa} AND o.tipo IN ('DIACONO','PRESBITERO_REGENTE')
      AND (m.orgao_id IS NULL OR org.ativo)
      AND (m.termino_efetivo IS NULL OR m.termino_efetivo >= m.termino_previsto)
      AND COALESCE(m.termino_efetivo, m.termino_previsto) BETWEEN hoje - prazo AND hoje - 1
      AND NOT EXISTS (SELECT 1 FROM mandato_oficial novo
        WHERE novo.igreja_id = m.igreja_id AND novo.oficial_id = m.oficial_id
          AND novo.data_posse > COALESCE(m.termino_efetivo, m.termino_previsto) AND novo.data_posse <= hoje)
    ORDER BY termino, cargo
  `;
}

export function ocupacaoParaAcesso(data: Date, termos: Termo[] = []): Prisma.ocupacao_cargoWhereInput {
  const ids = termos.filter((t) => t.cargo_id).map((t) => t.id);
  const vigente = {
    inicio: { lte: data },
    OR: [{ fim: null }, { fim: { gt: data } }],
    AND: [{ OR: [{ termino_previsto: null }, { termino_previsto: { gte: data } }] }],
  };
  return ids.length ? { OR: [vigente, { id: { in: ids } }] } : vigente;
}

export function mandatosParaAcesso(termos: Termo[], orgaoId?: string) {
  return termos.filter((t) => t.oficio && (!orgaoId || !t.orgao_id || t.orgao_id === orgaoId)).map((t) => t.id);
}
