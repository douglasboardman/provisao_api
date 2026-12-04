import { BadRequestException, ConflictException } from '@nestjs/common';
import type { documento, livro_atas } from '@prisma/client';
import { numeroPorExtenso } from '../core/numero-por-extenso';
import type { Tx } from './secretaria-base.service';
import type { VersaoInput } from './secretaria.dto';

export function identificacaoDocumento(d: Pick<documento, 'numero' | 'ano' | 'sigla' | 'identificacao_livro'>) {
  return d.identificacao_livro ?? (d.numero ? [String(d.numero).padStart(3, '0'), d.ano, d.sigla].join('/') : 'Sem número reservado');
}

// A consulta da minuta é somente leitura. A reserva repete a consulta na transação
// serializável do encaminhamento, antes de congelar qualquer conteúdo assinado.
export async function numeroDaMinuta(tx: Tx, igreja: string, contexto: string, tipo: documento['tipo'],
  escolha: NonNullable<VersaoInput['conteudo']['numeracao_minuta']>) {
  const manual = escolha.modo === 'MANUAL' ? escolha.numero : null;
  const [serie] = await tx.$queryRaw<{ maior: number; ocupado: boolean }[]>`
    WITH numeros AS (
      SELECT COALESCE(d.numero, d.numero_provisorio) AS numero FROM documento d
        WHERE d.igreja_id = ${igreja} AND d.contexto_id = ${contexto} AND d.tipo = ${tipo}::documento_tipo
      UNION ALL
      SELECT substring(trim(v.numero_original) FROM '(?i)^(?:ata[[:space:]]*)?(?:n[º°.o]?[[:space:]]*)?([0-9]{1,10})(?:[^0-9]|$)')::bigint
        FROM documento d JOIN documento_versao v ON v.documento_id = d.id AND v.numero = d.versao_atual
        WHERE d.igreja_id = ${igreja} AND d.contexto_id = ${contexto} AND d.tipo = ${tipo}::documento_tipo
      UNION ALL
      SELECT numero FROM reserva_ata_livro WHERE igreja_id = ${igreja} AND contexto_id = ${contexto} AND ${tipo} = 'ATA'
    ) SELECT COALESCE(MAX(numero), 0)::float8 AS maior,
      COALESCE(bool_or(numero = ${manual}::bigint), false) AS ocupado FROM numeros`;
  if (serie.ocupado) throw new ConflictException('Esse número já foi utilizado neste contexto.');
  if (escolha.modo === 'MANUAL') return manual;
  if (serie.maior >= 2147483647) throw new ConflictException('A sequência de numeração atingiu o limite.');
  return serie.maior + 1;
}

export async function cancelarNumeroAta(tx: Tx, documento_id: string, motivo: string) {
  await tx.reserva_ata_livro.updateMany({ where: { documento_id, cancelada_em: null }, data: { cancelada_em: new Date(), motivo } });
}

export function identificacaoAtaLivro(numero: number, livro: Pick<livro_atas, 'numero' | 'serie'>, contexto: string) {
  return `Ata nº ${numero} · Livro nº ${livro.numero} · ${contexto} · ${livro.serie}`;
}

export async function numerarAta(tx: Tx, d: documento, v: Pick<VersaoInput, 'confirmar_troca_livro' | 'conteudo'>, livro: livro_atas | undefined,
  contexto: string, livroAnterior?: string | null, numeroEscolhido?: number) {
  if (d.tipo !== 'ATA') return;
  const mesmoLivro = livroAnterior === livro?.id;
  if (d.identificacao_livro && !livro) throw new BadRequestException('Selecione um livro aberto para transferir a ata numerada.');
  if (d.numero !== null && !d.identificacao_livro) {
    if (livro?.id !== (livroAnterior ?? undefined)) throw new BadRequestException('Uma ata com numeração anual já atribuída deve conservar seu livro.');
    return;
  }
  if (v.conteudo.numeracao_minuta && d.numero === null && numeroEscolhido === undefined) return;
  if (!livro || d.identificacao_livro && mesmoLivro) return;
  if (d.identificacao_livro) {
    if (!v.confirmar_troca_livro) throw new BadRequestException('Confirme a transferência da ata e a reserva de um novo número.');
    await cancelarNumeroAta(tx, d.id, 'TRANSFERENCIA');
  }
  const numero = await reservarNumeroNoLivro(tx, d, livro, numeroEscolhido);
  const identificacao_livro = identificacaoAtaLivro(numero, livro, contexto);
  await tx.documento.update({ where: { id: d.id }, data: { ...(numeroEscolhido ? { numero_provisorio: numero } : { numero }), identificacao_livro } });
  Object.assign(d, { numero, identificacao_livro });
  for (const campo of Object.values(v.conteudo.valores ?? {})) {
    if (campo.origem.tipo !== 'sistema' || campo.multiplo) continue;
    if (campo.origem.chave === 'numero_documento' && campo.tipo === 'numero') campo.valor = numero;
    if (campo.origem.chave === 'numero_documento_por_extenso' && campo.tipo === 'texto') campo.valor = numeroPorExtenso(numero);
  }
}

export async function reservarNumeroNoLivro(tx: Tx, d: Pick<documento, 'id' | 'igreja_id' | 'contexto_id'>,
  livro: Pick<livro_atas, 'id'>, numeroEscolhido?: number) {
  // ON CONFLICT serializa a atribuição por volume dentro da transação do comando.
  const [contador] = await tx.$queryRaw<{ ultimo: number }[]>`
    INSERT INTO contador_ata_livro (livro_id, ultimo) VALUES (${livro.id}, ${numeroEscolhido ?? 1})
    ON CONFLICT (livro_id) DO UPDATE SET ultimo = CASE WHEN ${numeroEscolhido ?? null}::int IS NULL THEN contador_ata_livro.ultimo + 1 ELSE GREATEST(contador_ata_livro.ultimo, EXCLUDED.ultimo) END RETURNING ultimo`;
  const numero = numeroEscolhido ?? contador.ultimo;
  await tx.reserva_ata_livro.create({ data: { livro_id: livro.id, numero, documento_id: d.id, igreja_id: d.igreja_id, contexto_id: d.contexto_id } });
  return numero;
}

export function atasPendentesLivro(tx: Tx, livro: livro_atas, incluirRestritas = true) {
  return tx.$queryRaw<{ documento_id: string; numero: number; assunto: string }[]>`
    SELECT d.id AS documento_id, coalesce(d.numero, d.numero_provisorio) AS numero, v.assunto FROM documento d
    JOIN documento_versao v ON v.documento_id = d.id AND v.numero = d.versao_atual
    WHERE v.livro_id = ${livro.id} AND d.igreja_id = ${livro.igreja_id} AND d.contexto_id = ${livro.contexto_id}
    AND (NOT d.restrito OR ${incluirRestritas}) AND d.tipo = 'ATA' AND coalesce(d.numero, d.numero_provisorio) IS NOT NULL AND d.estado IN ('EM_EDICAO', 'APROVADO')
    ORDER BY coalesce(d.numero, d.numero_provisorio), d.id`;
}
