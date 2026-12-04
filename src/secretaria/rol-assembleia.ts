import type { Prisma } from '@prisma/client';
import type { membresia_rol } from '@prisma/client';
import { eventoVigente } from '../eventos-membresia/estado-temporal';
import { agruparPorPessoa } from '../pessoas/agrupar-por-pessoa';

export type EventoDoRol = { pessoa_id: string; nome: string; data_evento: Date; ordem_dia: number | null; rol: membresia_rol };

export function linhasDoRol(eventos: EventoDoRol[], referencia: Date) {
  const linhas: { pessoa_id: string; nome: string; categoria: 'COMUNGANTES' | 'NAO_COMUNGANTES' | 'CONFERIR' }[] = [];
  for (const [id, historico] of agruparPorPessoa(eventos)) {
    const vigente = eventoVigente(historico, referencia);
    if (vigente.situacao === 'SEM_EVENTO') continue;
    const categoria = vigente.situacao === 'AMBIGUO' ? 'CONFERIR' : vigente.evento.rol;
    if (categoria === 'COMUNGANTES' || categoria === 'NAO_COMUNGANTES' || categoria === 'CONFERIR')
      linhas.push({ pessoa_id: id, nome: historico[0].nome, categoria });
  }
  return linhas.sort((a,b) => a.nome.localeCompare(b.nome,'pt-BR') || a.pessoa_id.localeCompare(b.pessoa_id));
}

export async function consultarRol(tx: Prisma.TransactionClient, igreja_id: string, dia: Date) {
  // Trazer todos os eventos do último dia de cada pessoa preserva ambiguidades do acervo.
  const eventos = await tx.$queryRaw<EventoDoRol[]>`
    WITH ultima_data AS (
      SELECT pessoa_id, MAX(data_evento) AS dia
      FROM eventos_membresia WHERE igreja_id = ${igreja_id} AND data_evento <= ${dia}
      GROUP BY pessoa_id
    )
    SELECT e.pessoa_id, p.nome_completo AS nome, e.data_evento, e.ordem_dia, e.rol::text
    FROM ultima_data u
    JOIN eventos_membresia e ON e.igreja_id = ${igreja_id} AND e.pessoa_id = u.pessoa_id AND e.data_evento = u.dia
    JOIN pessoas p ON p.id = e.pessoa_id AND p.igreja_id = e.igreja_id`;
  return linhasDoRol(eventos, dia);
}
