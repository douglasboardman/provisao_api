import { BadRequestException, ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';

const chaveFonte = z.union([z.uuid(), z.number().int().min(0).max(999)]);
const chaveLocal = z.union([z.templateLiteral(['local:', z.uuid()]), z.string().regex(/^local:(?:0|[1-9]\d{0,2})$/)]);
function distintas<T extends z.ZodType>(chave: T) {
  return z.array(chave).max(1000).refine(ids => new Set(ids).size === ids.length, 'Item duplicado na lista.');
}
export const listaDeOrigemSchema = z.strictObject({
  chaves: distintas(chaveFonte),
  selecao: distintas(z.union([chaveFonte, chaveLocal])).optional(),
  editados: distintas(chaveFonte).optional(),
  vinculos_pauta: z.array(z.strictObject({ ocorrencia: z.number().int().min(0).max(999), item_id: z.uuid() })).min(1).max(1000).optional(),
  // Permitem comparar até itens desmarcados sem guardar uma segunda cópia dos textos.
  resumos: z.array(z.string().length(22)).max(1000).optional(),
}).refine(lista => {
  const fonte = new Set(lista.chaves);
  const selecionados = new Set(lista.selecao ?? lista.chaves);
  const vinculos = lista.vinculos_pauta ?? [];
  return new Set(vinculos.map(v => v.ocorrencia)).size === vinculos.length &&
    new Set(vinculos.map(v => v.item_id)).size === vinculos.length &&
    vinculos.every(v => selecionados.has(v.ocorrencia) && !fonte.has(v.item_id)) &&
    (!lista.resumos || lista.resumos.length === fonte.size) &&
    (lista.selecao?.every(id => fonte.has(id) || itemLocal(id)) ?? true) &&
    (lista.editados?.every(id => fonte.has(id) && selecionados.has(id)) ?? true);
}, 'As referências dos itens não correspondem à lista.');

export type ListaDeOrigem = z.infer<typeof listaDeOrigemSchema>;
export type ChaveItem = z.infer<typeof chaveFonte>;
export function itemLocal(chave: ChaveItem) {
  return typeof chave === 'string' && chave.startsWith('local:');
}

export function resumoItem(texto: string) {
  return createHash('sha256').update(texto).digest().subarray(0, 16).toString('base64url');
}

// Somente os itens locais e as alterações identificadas usam a redação da minuta.
export function selecionarItens<T>(valores: readonly T[], chavesFonte: ChaveItem[], selecao?: ChaveItem[],
  redacao?: { valores: readonly T[]; editados: ChaveItem[] }) {
  if (valores.length !== chavesFonte.length || new Set(chavesFonte).size !== chavesFonte.length)
    throw new ConflictException('A fonte contém referências de itens inconsistentes.');
  const ordem = selecao ?? chavesFonte;
  const posicoes = new Map(chavesFonte.map((id, indice) => [id, indice]));
  const editados = new Set(redacao?.editados);
  const efetivos: ChaveItem[] = [];
  if (new Set(ordem).size !== ordem.length) throw new BadRequestException('Item duplicado na seleção.');
  if (redacao && redacao.valores.length !== ordem.length) throw new BadRequestException('Confira a redação de cada item.');
  const valor = ordem.map((id, i) => {
    if (redacao && itemLocal(id)) return redacao.valores[i];
    const posicao = posicoes.get(id);
    if (posicao === undefined) throw new ConflictException('Um item selecionado não está mais disponível na fonte.');
    if (redacao && editados.has(id) && redacao.valores[i] !== valores[posicao]) {
      efetivos.push(id);
      return redacao.valores[i];
    }
    return valores[posicao];
  });
  return { valor, lista: { chaves: chavesFonte, ...(selecao && { selecao }), ...(efetivos.length && { editados: efetivos }) } };
}

export interface AlteracaoLista {
  incluidos: string[];
  alterados: string[];
  removidos_selecionados: string[];
}

export function conferirRevisaoPauta(lista: ListaDeOrigem, anteriores: readonly (string | number | boolean)[],
  itens: { id: string; descricao: string }[], resumos: string[]): AlteracaoLista {
  const anterioresPorId = new Map(lista.chaves.map((id, i) => [id, i]));
  const selecionados = new Map((lista.selecao ?? lista.chaves).map((id, i) => [id, String(anteriores[i])]));
  const atuais = new Set<ChaveItem>(itens.map(item => item.id));
  const incluidos: string[] = [], alterados: string[] = [];
  itens.forEach((item, i) => {
    const pos = anterioresPorId.get(item.id);
    if (pos === undefined) incluidos.push(item.descricao);
    else if (lista.resumos ? lista.resumos[pos] !== resumos[i] :
      selecionados.has(item.id) && selecionados.get(item.id) !== item.descricao) alterados.push(item.descricao);
  });
  const removidos_selecionados = [...selecionados].filter(([id]) => !atuais.has(id)).map(([, descricao]) => descricao);
  return { incluidos, alterados, removidos_selecionados };
}
