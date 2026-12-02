import { z } from 'zod';
import { chave, revisao } from './secretaria.dto';
import { composicaoPaginaV2Schema, type ComposicaoPaginaV2, paragrafos } from './composicao-pagina';

const pagina = composicaoPaginaV2Schema.shape.pagina.shape;
// Corpo, notas, margens do documento e definições enviadas pelo cliente não fazem parte do conjunto.
const conteudoBase = z.strictObject({
  versao_formato: z.literal(2),
  fonte: pagina.fonte, tamanho_pt: pagina.tamanho_pt,
  margem_inferior_cm: pagina.margens_cm.shape.inferior.optional(),
  altura_minima_cm: pagina.altura_minima_cm,
  espacamento_cm: z.strictObject({ cabecalho: pagina.espacamento_cm.shape.cabecalho, rodape: pagina.espacamento_cm.shape.rodape }),
  cabecalho: composicaoPaginaV2Schema.shape.cabecalho,
  rodape: composicaoPaginaV2Schema.shape.rodape,
});
export type ConteudoCabecalhoRodape = z.infer<typeof conteudoBase>;

/** Adaptador interno para os validadores existentes. A área demonstrativa nunca é persistida. */
export function paginaDoConjunto(c: ConteudoCabecalhoRodape): ComposicaoPaginaV2 {
  return { versao_formato: 2, cabecalho: c.cabecalho, rodape: c.rodape, corpo: [], notas: {},
    pagina: { papel: 'A4', orientacao: 'retrato', fonte: c.fonte, tamanho_pt: c.tamanho_pt,
      altura_minima_cm: c.altura_minima_cm, margens_cm: { superior: 2, inferior: c.margem_inferior_cm ?? 2, esquerda: 2, direita: 2 },
      espacamento_cm: { ...c.espacamento_cm, corpo: { superior: 0, inferior: 0 } } } };
}
export function temConteudoVisual(c: ConteudoCabecalhoRodape) {
  const blocos = [...c.cabecalho, ...c.rodape];
  return blocos.some(b => b.tipo === 'imagem' || b.tipo === 'separador') || paragrafos(blocos).some(p => p.trechos.some(t =>
    t.tipo === 'campo' || t.tipo === 'imagem' || (t.tipo === 'texto' && t.texto.trim().length > 0)));
}
export const conteudoCabecalhoRodapeSchema = conteudoBase.superRefine((c, ctx) => {
  const resultado = composicaoPaginaV2Schema.safeParse(paginaDoConjunto(c));
  if (!resultado.success) for (const issue of resultado.error.issues)
    ctx.addIssue({ code: 'custom', message: issue.message });
  if ([...c.cabecalho, ...c.rodape].some(b => b.tipo === 'quebra' || b.tipo === 'assinaturas'))
    ctx.addIssue({ code: 'custom', message: 'Quebras de página e assinaturas não pertencem ao conjunto visual.' });
});
const dados = { nome: z.string().trim().min(1).max(255), descricao: z.string().trim().max(1000).default(''), conteudo: conteudoCabecalhoRodapeSchema };
export const criarConjuntoSchema = z.strictObject({ ...chave, ...dados, contexto_id: z.uuid(), publicar: z.boolean().default(false) });
export const salvarConjuntoSchema = z.strictObject({ ...chave, ...revisao, ...dados });
export const comandoConjuntoSchema = z.strictObject({ ...chave, ...revisao });
export const compartilharConjuntoSchema = comandoConjuntoSchema.extend({ contextos_ids: z.array(z.uuid()).max(100).refine(ids => new Set(ids).size === ids.length, 'Contexto duplicado.') });
export const listarConjuntosSchema = z.strictObject({ contexto: z.uuid(), visao: z.enum(['uso', 'gestao']).default('uso'),
  pagina: z.coerce.number().int().min(0).max(10000).default(0), arquivados: z.enum(['true', 'false']).default('false') });
export type DadosConjunto = z.infer<typeof salvarConjuntoSchema>;
