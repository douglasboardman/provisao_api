import type { VersaoInput } from './secretaria.dto';
import { paragrafos } from './composicao-pagina';

const limparLinhas = (texto: string) => texto.split(/\r?\n/).map(linha => linha.trim().replace(/[\t \u00a0]+/g, ' ')).filter(Boolean).join('\n');

// Executada no teor encaminhado, antes da conferência e do cálculo de sua impressão.
export function normalizarTextoAta(conteudo: VersaoInput['conteudo']) {
  conteudo.teor = limparLinhas(conteudo.teor);
  const estrutura = conteudo.estrutura;
  if (estrutura) {
    for (const bloco of estrutura.corpo) {
      if (bloco.tipo === 'TEXTO') bloco.texto = limparLinhas(bloco.texto);
      if (bloco.tipo === 'LISTA') bloco.itens = bloco.itens.map(limparLinhas);
      if (bloco.tipo === 'TABELA') bloco.linhas = bloco.linhas.map(linha => linha.map(limparLinhas));
    }
    estrutura.corpo = estrutura.corpo.filter(b => b.tipo !== 'TEXTO' || b.texto.trim());
  }
  const pagina = conteudo.composicao;
  if (!pagina) return;
  for (const paragrafo of paragrafos(pagina.corpo)) {
    let espacoAnterior = true;
    for (const trecho of paragrafo.trechos) {
      if (trecho.tipo !== 'texto') { espacoAnterior = false; continue; }
      trecho.texto = trecho.texto.replace(/\s+/gu, ' ');
      if (espacoAnterior) trecho.texto = trecho.texto.trimStart();
      if (trecho.texto) espacoAnterior = trecho.texto.endsWith(' ');
    }
    for (let i = paragrafo.trechos.length - 1; i >= 0; i--) {
      const t = paragrafo.trechos[i];
      if (t.tipo !== 'texto') break;
      t.texto = t.texto.trimEnd();
      if (t.texto) break;
    }
    for (let i = paragrafo.trechos.length - 1; i >= 0; i--) {
      const t = paragrafo.trechos[i];
      if (t.tipo === 'texto' && !t.texto) paragrafo.trechos.splice(i, 1);
    }
  }
  // Uma célula ou um item de lista precisa conservar pelo menos um parágrafo.
  for (const bloco of pagina.corpo) {
    const conjuntos = bloco.tipo === 'lista' ? bloco.itens : bloco.tipo === 'tabela' ? bloco.linhas.flat() : [];
    for (const grupo of conjuntos) {
      for (let i = grupo.length - 1; i >= 0 && grupo.length > 1; i--) if (!grupo[i].trechos.length) grupo.splice(i, 1);
    }
  }
  for (let i = pagina.corpo.length - 1; i >= 0; i--) {
    const bloco = pagina.corpo[i];
    if (bloco.tipo === 'paragrafo' && !bloco.trechos.length) pagina.corpo.splice(i, 1);
  }
}
