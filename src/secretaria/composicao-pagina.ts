import { z } from 'zod';
import { itemLocal, listaDeOrigemSchema } from './listas-de-origem';

// O discriminador identifica o formato da página, independentemente da revisão do ato.
const fonte = z.enum(['Noto Serif', 'Noto Sans', 'Liberation Serif']);
const tamanho = z.number().positive().max(144);
const cm = z.number().nonnegative().max(29.7);
const espacamento = z.strictObject({ superior: cm, inferior: cm });
const alinhamento = z.enum(['esquerda', 'direita', 'centro', 'justificado']);
const estilo = {
  fonte: fonte.optional(), tamanho_pt: tamanho.optional(),
  negrito: z.boolean().optional(), italico: z.boolean().optional(), sublinhado: z.boolean().optional(),
};
const campoId = z.uuid();
const notaId = z.uuid();
const campo = z.strictObject({
  tipo: z.literal('campo'), campo_id: campoId,
  apresentacao: z.enum(['individual', 'em_linha', 'em_linha_numerada', 'lista_marcadores', 'lista_numerada']), indice: z.number().int().min(0).max(999).optional(), ...estilo,
});
const referencia = z.strictObject({ tipo: z.literal('referencia_nota'), nota_id: notaId, campo_ancora_id: campoId.optional() });
const trechoTexto = z.strictObject({ tipo: z.literal('texto'), texto: z.string().max(20000), ...estilo });
const nota = z.strictObject({
  texto: z.string().trim().max(20000),
  trechos: z.array(z.discriminatedUnion('tipo', [trechoTexto, campo])).min(1).max(1000).optional(),
}).refine(n => n.trechos ? n.trechos.some(t => t.tipo === 'campo' || t.texto.trim()) : !!n.texto, 'Informe o texto da nota.');
const trecho = z.discriminatedUnion('tipo', [
  trechoTexto,
  campo, referencia, z.strictObject({ tipo: z.literal('referencia_resolucao'), referencia_id: z.uuid().transform(id => id.toLowerCase()), ...estilo }),
]);
const paragrafo = z.strictObject({
  tipo: z.literal('paragrafo'), alinhamento,
  estilo: z.enum(['normal', 'titulo', 'subtitulo']).optional(),
  trechos: z.array(trecho).max(1000),
});
function blocosComParagrafos<P extends typeof paragrafo | typeof paragrafoComImagem>(p: P) {
  const paragrafosInternos = z.array(p).min(1).max(100);
  return [
    p,
    z.strictObject({ tipo: z.literal('lista'), ordenada: z.boolean(), itens: z.array(paragrafosInternos).max(100) }),
    z.strictObject({ tipo: z.literal('tabela'), linhas: z.array(z.array(paragrafosInternos).min(1).max(12)).min(1).max(100), primeira_linha_cabecalho: z.boolean() }),
    z.strictObject({ tipo: z.literal('imagem'), arquivo_id: z.uuid(), descricao: z.string().max(255) }),
    z.strictObject({ tipo: z.literal('quebra') }),
    z.strictObject({ tipo: z.literal('separador') }),
    z.strictObject({ tipo: z.literal('assinaturas') }),
  ] as const;
}

const bloco = z.discriminatedUnion('tipo', blocosComParagrafos(paragrafo));

const composicaoBase = z.strictObject({
  versao_formato: z.literal(1),
  pagina: z.strictObject({
    papel: z.literal('A4'), orientacao: z.literal('retrato'), fonte, tamanho_pt: tamanho,
    margens_cm: z.strictObject({ superior: cm, inferior: cm, esquerda: cm, direita: cm }),
    espacamento_cm: z.strictObject({ cabecalho: espacamento, corpo: espacamento, rodape: espacamento }),
  }),
  cabecalho: z.array(bloco).max(30), corpo: z.array(bloco).max(200), rodape: z.array(bloco).max(30),
  notas_ativas: z.boolean().optional(),
  ordem_notas: z.array(notaId).optional(),
  notas: z.record(notaId, nota),
});

// A ocorrência vive no trecho de texto que a ancora. Reordenar o parágrafo leva a imagem junto.
export const imagemPaginaV2Schema = z.strictObject({
  tipo: z.literal('imagem'), ocorrencia_id: z.uuid(), arquivo_id: z.uuid(),
  descricao: z.string().max(255), legenda: z.string().max(255).optional(),
  largura_cm: cm.positive(), altura_cm: cm.positive(), manter_proporcao: z.boolean(),
  ajuste: z.enum(['original', 'ajustar', 'preencher', 'personalizado']),
  horizontal: z.enum(['esquerda', 'centro', 'direita']), vertical: z.enum(['topo', 'centro', 'base']),
  x_cm: z.number().min(-21).max(21), y_cm: z.number().min(-29.7).max(29.7),
  relacao: z.enum(['em_linha', 'acima_abaixo', 'ao_redor', 'atraves', 'atras', 'a_frente']),
  opacidade: z.number().min(0).max(1), distancia_texto_cm: cm,
  repeticao: z.enum(['todas', 'primeira']).optional(),
});
const paragrafoComImagem = paragrafo.extend({
  trechos: z.array(z.discriminatedUnion('tipo', [...trecho.options, imagemPaginaV2Schema])).max(1000),
});
const blocoV2 = z.discriminatedUnion('tipo', blocosComParagrafos(paragrafoComImagem));
const composicaoV2Base = composicaoBase.extend({
  versao_formato: z.literal(2),
  pagina: composicaoBase.shape.pagina.extend({ altura_minima_cm: z.strictObject({ cabecalho: cm, rodape: cm }), numeracao_linhas: z.enum(['continua', 'por_pagina']).optional() }),
  cabecalho: z.array(blocoV2).max(30), corpo: z.array(blocoV2).max(200), rodape: z.array(blocoV2).max(30),
});

function validarComposicao(valor: z.infer<typeof composicaoBase> | z.infer<typeof composicaoV2Base>, ctx: z.RefinementCtx) {
  const erro = (message: string) => ctx.addIssue({ code: 'custom', message });
  const { margens_cm: m, espacamento_cm } = valor.pagina;
  if (valor.versao_formato === 2 && valor.pagina.numeracao_linhas && m.esquerda < 1.5) erro('A numeração de linhas requer margem esquerda de pelo menos 1,5 cm.');
  const interno = Object.values(espacamento_cm).reduce((total, e) => total + e.superior + e.inferior, 0);
  const minimos = valor.versao_formato === 2 ? valor.pagina.altura_minima_cm : { cabecalho: 0, rodape: 0 };
  if (m.esquerda + m.direita >= 21 || m.superior + m.inferior + interno + minimos.cabecalho + minimos.rodape >= 29.7) erro('A configuração deve deixar espaço útil na página A4.');
  if (JSON.stringify(valor).length > 200000) erro('Composição excede 200000 caracteres.');

  const usadas = new Set<string>();
  const resolucoes = new Set<string>();
  const imagens = new Set<string>();
  for (const regiao of ['cabecalho', 'corpo', 'rodape'] as const) {
    for (const b of valor[regiao]) {
      const paragrafos = b.tipo === 'paragrafo' ? [b] : b.tipo === 'lista' ? b.itens.flat() : b.tipo === 'tabela' ? b.linhas.flat(2) : [];
      for (const p of paragrafos) for (const t of p.trechos) {
        if (t.tipo === 'referencia_resolucao') {
          if (regiao !== 'corpo' || resolucoes.has(t.referencia_id)) erro('Cada resolução pode ter uma única referência no corpo da ata.');
          resolucoes.add(t.referencia_id);
        }
        if (t.tipo === 'imagem') {
          if (imagens.has(t.ocorrencia_id)) erro('Cada ocorrência de imagem deve ter identidade própria.');
          imagens.add(t.ocorrencia_id);
          if (regiao === 'corpo' && t.repeticao) erro('Repetição de imagem exclusiva de cabeçalho e rodapé.');
        }
        if (t.tipo !== 'referencia_nota') continue;
        if (regiao !== 'corpo' || usadas.has(t.nota_id) || !valor.notas[t.nota_id]) erro('Cada nota deve ter uma única referência no corpo.');
        usadas.add(t.nota_id);
      }
    }
  }
  const ids = Object.keys(valor.notas);
  if (valor.ordem_notas) {
    if (valor.ordem_notas.length !== ids.length || new Set(valor.ordem_notas).size !== ids.length ||
      valor.ordem_notas.some(id => !valor.notas[id])) erro('A ordem deve incluir cada nota uma única vez.');
  } else if (ids.some(id => !usadas.has(id) || valor.notas[id].trechos)) erro('Nota sem referência no corpo ou sem ordem registrada.');
}

// O leitor aceita as duas gerações. O discriminador mantém o contrato v1 estrito.
export const composicaoPaginaSchema = composicaoBase.superRefine(validarComposicao);
export const composicaoPaginaV2Schema = composicaoV2Base.superRefine(validarComposicao);
export const paginaTextoSchema = z.discriminatedUnion('versao_formato', [composicaoPaginaSchema, composicaoPaginaV2Schema]);
export type ComposicaoPaginaV2 = z.infer<typeof composicaoPaginaV2Schema>;
export type ImagemPaginaV2 = z.infer<typeof imagemPaginaV2Schema>;

export type ComposicaoPagina = z.infer<typeof paginaTextoSchema>;

export function notasSemAtribuicao(p?: ComposicaoPagina) {
  if (!p?.ordem_notas?.length) return [];
  const usadas = new Set(paragrafos(p.corpo).flatMap(b => b.trechos.flatMap(t => t.tipo === 'referencia_nota' ? [t.nota_id] : [])));
  return p.ordem_notas.flatMap((id, i) => usadas.has(id) ? [] : [i + 1]);
}

const origem = z.discriminatedUnion('tipo', [
  z.strictObject({ tipo: z.literal('manual') }),
  z.strictObject({ tipo: z.literal('sistema'), campo_id: campoId.optional(), origem_data: z.enum(['prevista', 'efetiva']).optional(), origem_local: z.enum(['cadastro_previsto','texto_previsto','registro_efetivo','texto_efetivo','registro_historico']).optional(), chave: z.string().min(1).max(80), cadastro: z.string().max(32).optional(), registro_id: z.uuid().optional(), atualizado_em: z.iso.datetime().optional(), revisao: z.number().int().positive().optional() }),
  z.strictObject({ tipo: z.literal('documento_anterior'), versao_id: z.uuid(), campo_id: campoId, reuniao_pauta_id: z.uuid().optional() }),
]);
function valorTipado<T extends string, S extends z.ZodType>(tipo: T, item: S) {
  const dados = { tipo: z.literal(tipo), origem, ajustado_manualmente: z.boolean() };
  return z.discriminatedUnion('multiplo', [
    z.strictObject({ ...dados, multiplo: z.literal(true), lista: listaDeOrigemSchema.optional(), valor: z.array(item).max(1000) }),
    z.strictObject({ ...dados, multiplo: z.literal(false), valor: item.nullable() }),
  ]);
}

// Ausência de valor é null ou lista vazia. Zero e false são respostas preenchidas.
export const selecaoDestinatariosSchema = z.strictObject({
  pessoas_ids: z.array(z.uuid()).max(1000),
  orgaos_ids: z.array(z.uuid()).max(100),
  textos: z.array(z.string().max(20000)).max(1000).optional(),
});
export type SelecaoDestinatarios = z.infer<typeof selecaoDestinatariosSchema>;

export const valoresPaginaSchema = z.record(campoId, z.union([
  z.strictObject({ tipo: z.literal('texto'), multiplo: z.literal(true),
    origem: origem.options[0].extend({ destinatarios: selecaoDestinatariosSchema }),
    ajustado_manualmente: z.boolean(), valor: z.array(z.string().max(20000)).max(1000) }),
  z.strictObject({ tipo: z.literal('texto'), multiplo: z.literal(true),
    origem: origem.options[1].extend({ chave: z.literal('deliberacoes_reuniao') }),
    ajustado_manualmente: z.literal(false), valor: z.array(z.string().max(200000)).max(100) }),
  valorTipado('texto', z.string().max(20000)),
  valorTipado('numero', z.number()),
  valorTipado('data', z.iso.date()),
  valorTipado('sim_nao', z.boolean()),
  valorTipado('horario', z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)),
  z.strictObject({
    tipo: z.enum(['pessoa_presente', 'pessoa']), multiplo: z.literal(false),
    origem: z.union([origem.options[0].extend({ pessoa_id: z.uuid().optional() }), origem.options[2]]),
    valor: z.string().max(20000).nullable(), ajustado_manualmente: z.boolean(),
  }).refine(v => v.origem.tipo === 'documento_anterior' || (v.valor === null) === (v.origem.pessoa_id === undefined),
    'Informe a pessoa selecionada.'),
])).refine(valores => Object.values(valores).every(campo => {
  if (!('lista' in campo) || !campo.lista) return true;
  const { origem, lista } = campo;
  const fonteValida = origem.tipo === 'documento_anterior' || (origem.tipo === 'sistema' &&
    origem.chave === 'pauta_reuniao' && !!origem.registro_id && !!origem.revisao && lista.chaves.every(id => typeof id === 'string'));
  const temRedacao = !!lista.editados?.length || !!lista.selecao?.some(itemLocal);
  return fonteValida && (!lista.vinculos_pauta || (origem.tipo === 'documento_anterior' && !!origem.reuniao_pauta_id)) && (!temRedacao || origem.tipo === 'documento_anterior') &&
    campo.ajustado_manualmente === temRedacao && (lista.selecao ?? lista.chaves).length === campo.valor.length;
}), 'As referências da lista devem corresponder à origem e aos valores do campo.')
.refine(v => Object.keys(v).length <= 100 && JSON.stringify(v).length <= 800000 &&
  JSON.stringify(Object.fromEntries(Object.entries(v).filter(([,c]) => c.origem.tipo !== 'sistema' || c.origem.chave !== 'deliberacoes_reuniao'))).length <= 200000,
  'Os valores dos campos excedem o limite permitido.');

export function paragrafos(blocos: ComposicaoPagina['corpo'][number][]) {
  return blocos.flatMap<z.infer<typeof paragrafoComImagem>>(b => b.tipo === 'paragrafo' ? [b] : b.tipo === 'lista' ? b.itens.flat() : b.tipo === 'tabela' ? b.linhas.flat(2) : []);
}

export function referenciasResolucoes(p?: ComposicaoPagina) {
  return paragrafos(p?.corpo ?? []).flatMap(b => b.trechos.flatMap(t => t.tipo === 'referencia_resolucao' ? [t.referencia_id] : []));
}

export function textosPagina(p?: ComposicaoPagina) {
  return p ? paragrafos([...p.cabecalho, ...p.corpo, ...p.rodape]).map(b =>
    b.trechos.map(t => t.tipo === 'texto' ? t.texto : '').join('')) : [];
}

export type ValoresPagina = z.infer<typeof valoresPaginaSchema>;
export type Ocorrencia = z.infer<typeof campo>;
export const marcadorCampoPorCodigo = /\{\{([A-Z][A-Z0-9_]{0,79})\}\}/g;
export const regioesPagina = ['cabecalho', 'corpo', 'rodape'] as const;
export type LocalCampo = { regiao: typeof regioesPagina[number] } | { regiao: 'nota'; nota_id: string };
type TrechoPagina = z.infer<typeof paragrafoComImagem>['trechos'][number];

export function* trechosPorLocal(p?: ComposicaoPagina): Generator<{ local: LocalCampo; trechos: TrechoPagina[] }> {
  if (!p) return;
  for (const regiao of regioesPagina) {
    const local = { regiao };
    for (const paragrafo of paragrafos(p[regiao])) yield { local, trechos: paragrafo.trechos };
  }
  for (const [nota_id, nota] of Object.entries(p.notas)) {
    yield { local: { regiao: 'nota', nota_id }, trechos: nota.trechos ?? [{ tipo: 'texto', texto: nota.texto }] };
  }
}

export function ocorrencias(p?: ComposicaoPagina): Ocorrencia[] {
  const campos: Ocorrencia[] = [];
  for (const { trechos } of trechosPorLocal(p)) {
    for (const trecho of trechos) if (trecho.tipo === 'campo') campos.push(trecho);
  }
  return campos;
}

export function notasParaImpressao(p: ComposicaoPagina, valores?: ValoresPagina, contar?: (n: number) => void) {
  if (!p.ordem_notas) {
    for (const nota of Object.values(p.notas)) contar?.(nota.texto.length);
    return p.notas;
  }
  return Object.fromEntries(p.ordem_notas.map((id, i) => {
    const n = p.notas[id];
    const texto = n.trechos?.map(t => {
      if (t.tipo === 'texto') { contar?.(t.texto.length); return t.texto; }
      const itens = itensCampo(t, valores);
      const expandido = t.apresentacao.startsWith('lista_') ? itens.map((item, j) =>
        (t.apresentacao === 'lista_numerada' ? (j + 1) + '. ' : '• ') + item).join('\n') : textoGrupo(itens, t.apresentacao);
      contar?.(expandido.length);
      return expandido;
    }).join('') ?? n.texto;
    if (!n.trechos) contar?.(texto.length);
    return [id, { texto, numero: i + 1 }];
  }));
}
export function itensCampo(c: Ocorrencia, valores?: ValoresPagina) {
  const v = valores?.[c.campo_id];
  if (!v || v.valor === null) return [];
  const itens = Array.isArray(v.valor) ? v.valor : [v.valor];
  const escolhidos = c.apresentacao === 'individual' ? itens.slice(c.indice ?? 0, (c.indice ?? 0) + 1) : itens;
  return escolhidos.map(x => v.tipo === 'data' ? String(x).split('-').reverse().join('/') :
    typeof x === 'boolean' ? (x ? 'Sim' : 'Não') : typeof x === 'number' ? x.toLocaleString('pt-BR', { maximumFractionDigits: 15 }) : x.trim()).filter(Boolean);
}
export const textoGrupo = (itens: string[], modo?: Ocorrencia['apresentacao']) => modo === 'em_linha_numerada'
  ? itens.map((item, i) => (i + 1) + ') ' + item).join('; ')
  : itens.length < 2 ? itens.join('') : itens.slice(0, -1).join(', ') + ' e ' + itens.at(-1);
