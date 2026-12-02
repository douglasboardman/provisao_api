import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { paginaTextoSchema, paragrafos, type ComposicaoPagina } from './composicao-pagina';
import type { ConteudoCabecalhoRodape } from './cabecalhos-rodapes.dto';
import type { ConfiguracaoModelo } from './secretaria.dto';

type Definicao = NonNullable<ConfiguracaoModelo['definicoes']>[string];
export function campoEquivalente(a: Definicao, b: Definicao) {
  return a.tipo === b.tipo && a.multiplo === b.multiplo && a.origem === b.origem &&
    JSON.stringify(a.mapeamento ? [a.mapeamento.cadastro, a.mapeamento.propriedade, a.mapeamento.transformacao] : null) === JSON.stringify(b.mapeamento ? [b.mapeamento.cadastro, b.mapeamento.propriedade, b.mapeamento.transformacao] : null);
}
export function aplicarConjunto(destino: ComposicaoPagina, origem: ConteudoCabecalhoRodape): ComposicaoPagina {
  const regioes = structuredClone({ cabecalho: origem.cabecalho, rodape: origem.rodape });
  for (const p of paragrafos([...regioes.cabecalho, ...regioes.rodape])) {
    p.trechos = p.trechos.map(t => t.tipo === 'imagem' ? { ...t, ocorrencia_id: randomUUID() } :
      t.tipo === 'texto' || t.tipo === 'campo' ? { ...t, fonte: t.fonte ?? origem.fonte,
        tamanho_pt: t.tamanho_pt ?? origem.tamanho_pt * (p.estilo === 'titulo' ? 1.35 : p.estilo === 'subtitulo' ? 1.15 : 1) } : t);
  }
  const pagina = { ...structuredClone(destino), ...regioes, versao_formato: 2 as const,
    pagina: { ...destino.pagina, altura_minima_cm: structuredClone(origem.altura_minima_cm),
      margens_cm: { ...destino.pagina.margens_cm, inferior: origem.margem_inferior_cm ?? destino.pagina.margens_cm.inferior },
      espacamento_cm: { ...destino.pagina.espacamento_cm, ...structuredClone(origem.espacamento_cm) } } };
  const validado = paginaTextoSchema.safeParse(pagina);
  if (!validado.success) throw new BadRequestException('As medidas ou o conteúdo do conjunto não cabem no modelo de destino. Confira as regiões e margens.');
  return validado.data;
}
