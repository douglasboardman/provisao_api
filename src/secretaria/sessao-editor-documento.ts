import { NotFoundException } from '@nestjs/common';
import type { Tx } from './secretaria-base.service';

// A abertura do composer e a exclusão disputam a mesma linha, inclusive em instâncias distintas da API.
export async function bloquearMinuta(tx: Tx, igreja: string, id: string) {
  const [doc] = await tx.$queryRaw<{ estado: string; encaminhado_em: Date | null }[]>`
    SELECT estado::text, encaminhado_em FROM documento WHERE id = ${id} AND igreja_id = ${igreja}
      AND excluido_em IS NULL FOR UPDATE`;
  if (!doc) throw new NotFoundException('Documento indisponível.');
  return doc;
}

export async function registrarEditor(tx: Tx, documento_id: string, operador: string, aba: string) {
  const agora = new Date();
  const expira_em = new Date(agora.getTime() + 180_000);
  await tx.sessao_editor_documento.deleteMany({ where: { documento_id, expira_em: { lte: agora } } });
  await tx.sessao_editor_documento.upsert({
    where: { documento_id_operador_aba: { documento_id, operador, aba } },
    create: { documento_id, operador, aba, expira_em }, update: { expira_em },
  });
}
