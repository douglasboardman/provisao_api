import { orgaosDeAtuacao } from '../orgaos/acesso-sociedades';
import { numeroFormatado } from '../secretaria/selecao-documental';
import { visibilidadeDocumentosSql } from '../secretaria/visibilidade-documentos';
import type { AtuacaoModeloService } from '../secretaria/atuacao-modelo.service';
import type { Conta, Tx } from './politica';
import { prazoTransicao, type Termo } from './transicao-mandatos';
import { qualificarPerfil } from './validade-modelo';

type AvisoTransicao = Pick<Termo, 'cargo' | 'contexto' | 'tipo_orgao'> &
  NonNullable<ReturnType<typeof prazoTransicao>> & { ata: string | null };

/** Exibe somente a identificação da ata. Não divulga o teor ou a justificativa do ato. */
async function referenciaAta(tx: Tx, igreja: string, termo: Termo, contextos: string[]) {
  const [ata] = await tx.$queryRaw<{ referencia: string | null }[]>`
    WITH ultimas AS (
      SELECT DISTINCT ON (r.etapa) r.*
      FROM e09_referencia r
      WHERE r.igreja_id = ${igreja} AND r.etapa IN ('ELEICAO','POSSE','ATO')
        AND r.grupo = ${termo.cargo_id ? 'ORGAO' : 'MANDATO'}
        AND r.alvo_id = CASE WHEN ${!!termo.cargo_id} THEN (
          SELECT a.id FROM ato_orgao a WHERE a.igreja_id = ${igreja} AND a.orgao_id = ${termo.orgao_id}
            AND a.tipo IN ('ELEICAO_CARGO','ELEICAO_CARGO_UNIDADE','PROVIMENTO')
            AND a.detalhes->>'ocupacao_id' = ${termo.id}
          ORDER BY a.criado_em DESC LIMIT 1
        ) ELSE ${termo.id} END
      ORDER BY r.etapa, r.sequencia DESC
    )
    SELECT CASE WHEN r.referencia_externa IS NOT NULL THEN r.referencia_externa->>'identificacao'
      ELSE concat_ws(' ', 'Ata', ${numeroFormatado}, 'de', to_char(v.data_documento, 'DD/MM/YYYY')) END AS referencia
    FROM ultimas r
    LEFT JOIN documento_versao v ON v.id = r.versao_id AND v.igreja_id = r.igreja_id
    LEFT JOIN documento d ON d.id = v.documento_id AND d.igreja_id = r.igreja_id
    WHERE r.referencia_externa IS NOT NULL OR (d.tipo = 'ATA' AND d.estado NOT IN ('ANULADO','CANCELADO')
      AND ${visibilidadeDocumentosSql([], contextos)})
    ORDER BY CASE r.etapa WHEN 'ELEICAO' THEN 1 WHEN 'POSSE' THEN 2 ELSE 3 END LIMIT 1
  `;
  return ata?.referencia ?? null;
}

export async function avisosTransicao(
  tx: Tx,
  conta: Conta,
  dia: string,
  termos: Termo[],
  atuacao: AtuacaoModeloService,
  atasVisiveis: string[],
) {
  if (!conta.pessoa_id || !conta.ativo) return [];
  const igreja = conta.igreja_id,
    pessoa = conta.pessoa_id;
  const avisos: AvisoTransicao[] = [];
  for (const termo of termos) {
    const prazo = prazoTransicao(termo.termino, dia, termo.prazo);
    if (!prazo) continue;
    if (termo.oficio || ['CONSELHO', 'JUNTA'].includes(termo.tipo_orgao)) {
      if (!(await qualificarPerfil(tx, [termo], igreja, pessoa, dia, termo.id, termos))) continue;
    } else {
      const contexto = await tx.contexto_secretaria.findFirst({
        where: { igreja_id: igreja, orgao_id: termo.orgao_id! },
        include: { orgao: true },
      });
      const habilitado = contexto
        ? (await atuacao.papeis(tx, contexto, pessoa, dia, termos)).has(termo.cargo_id!)
        : (await orgaosDeAtuacao(tx, conta, dia, termos)).includes(termo.orgao_id!);
      if (!habilitado) continue;
    }
    avisos.push({
      cargo: termo.cargo,
      contexto: termo.contexto,
      tipo_orgao: termo.tipo_orgao,
      ata: await referenciaAta(tx, igreja, termo, atasVisiveis),
      ...prazo,
    });
  }
  return avisos;
}
