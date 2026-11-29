import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { aplicarConjunto } from '../src/secretaria/aplicar-conjunto';
import { paginaTextoSchema } from '../src/secretaria/composicao-pagina';
import { conteudoCabecalhoRodapeSchema } from '../src/secretaria/cabecalhos-rodapes.dto';
import { gerarPdf, type FonteRenderizacao } from '../src/secretaria/renderizador';

const paragrafo = (texto: string) => ({ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [{ tipo: 'texto', texto }] });
const espaco = { superior: 0, inferior: 0 };
function fonte(): FonteRenderizacao {
  const arquivo = randomUUID(), campo = randomUUID(), nota = randomUUID();
  const imagem = { tipo: 'imagem', arquivo_id: arquivo, descricao: 'Logo de ensaio', largura_cm: 2, altura_cm: 1,
    manter_proporcao: true, ajuste: 'ajustar', horizontal: 'direita', vertical: 'topo', x_cm: 0, y_cm: 0,
    relacao: 'ao_redor', opacidade: 1, distancia_texto_cm: 0.1 };
  const origem = conteudoCabecalhoRodapeSchema.parse({ versao_formato: 2, fonte: 'Noto Sans', tamanho_pt: 10,
    altura_minima_cm: { cabecalho: 2.5, rodape: 1.5 }, espacamento_cm: { cabecalho: { ...espaco, inferior: 0.5 }, rodape: espaco },
    cabecalho: [{ ...paragrafo(''), trechos: [{ tipo: 'campo', campo_id: campo, apresentacao: 'individual' },
      { ...imagem, ocorrencia_id: randomUUID(), repeticao: 'primeira' }] }],
    rodape: [{ ...paragrafo('Arquivo permanente'), trechos: [...paragrafo('Arquivo permanente').trechos,
      { ...imagem, ocorrencia_id: randomUUID(), repeticao: 'todas' }] }],
  });
  const destino = paginaTextoSchema.parse({ versao_formato: 1, notas_ativas: true,
    pagina: { papel: 'A4', orientacao: 'retrato', fonte: 'Noto Serif', tamanho_pt: 12,
      margens_cm: { superior: 2, inferior: 2, esquerda: 2.5, direita: 2.5 }, espacamento_cm: { cabecalho: espaco, corpo: espaco, rodape: espaco } },
    cabecalho: [], rodape: [], corpo: [paragrafo('Primeira folha de conferência.'),
      paragrafo('Este documento verifica texto, campos e imagens copiados do modelo. '.repeat(16)), { tipo: 'quebra' },
      { ...paragrafo(''), trechos: [...paragrafo('Segunda folha de conferência').trechos, { tipo: 'referencia_nota', nota_id: nota }] },
      paragrafo('Conteúdo posterior à quebra. '.repeat(10))], notas: { [nota]: { texto: 'Nota da segunda folha.' } },
  });
  return { tipo: 'OUTRO', titulo: 'Homologação', numero: '001/2026', data: '2026-11-28', igreja: { nome: 'Igreja' }, signatarios: [],
    imagens: { [arquivo]: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' },
    conteudo: { composicao: aplicarConjunto(destino, origem), teor: '', campos: {}, arrolados: [], anexos: [], valores: {
      [campo]: { tipo: 'texto', multiplo: false, origem: { tipo: 'manual' }, ajustado_manualmente: false, valor: 'Igreja de conferência' },
    } } };
}

describe('Identidade visual aplicada na saída PDF', () => {
  it.each(['RASCUNHO', 'MATRIZ_APROVADA'] as const)('preserva regiões, fontes, imagens e nota após quebra em %s', async finalidade => {
    const pdf = await gerarPdf({ ...fonte(), finalidade });
    const folhas = execFileSync('pdftotext', ['-layout', '-', '-'], { input: pdf, encoding: 'utf8' }).trimEnd().split('\f');
    expect(folhas).toHaveLength(2);
    expect(folhas[0]).toContain('Primeira folha');
    expect(folhas[0]).not.toContain('Segunda folha');
    expect(folhas[0]).not.toContain('Nota da segunda');
    expect(folhas[1]).toContain('Segunda folha');
    expect(folhas[1]).toContain('1. Nota da segunda folha.');
    for (const folha of folhas) {
      expect(folha).toContain('Igreja de conferência');
      expect(folha).toContain('Arquivo permanente');
      expect(folha).not.toContain('Lorem ipsum');
    }
    if (finalidade === 'MATRIZ_APROVADA') expect(folhas.join('')).not.toContain('RASCUNHO');
    const imagens = execFileSync('pdfimages', ['-list', '-'], { input: pdf, encoding: 'utf8' }).split('\n')
      .filter(l => /^\s*\d+\s+\d+\s+image\s/.test(l)).map(l => Number(l.trim().split(/\s+/)[0]));
    expect(imagens.filter(p => p === 1)).toHaveLength(2);
    expect(imagens.filter(p => p === 2)).toHaveLength(1);
    const fontes = execFileSync('pdffonts', ['-'], { input: pdf, encoding: 'utf8' });
    expect(fontes).toContain('NotoSans'); expect(fontes).toContain('NotoSerif');
  }, 60000);
  it.each([['LOCAL_V1', 2.5, 2], ['CONCILIO_IPB_2025', 3, 3]] as const)('respeita margens e altura do cabeçalho no perfil %s', async (perfil, lateral, superior) => {
    const f = fonte(), c = f.conteudo.composicao!;
    f.conteudo.composicao = paginaTextoSchema.parse({ ...c, corpo: [c.corpo[0], ...c.corpo.slice(2)] });
    const pdf = await gerarPdf({ ...f, finalidade: 'MATRIZ_APROVADA',
      livro: { numero: 1, serie: 'ATA', perfil, natureza: 'ATA_ORIGINAL' } });
    const xml = execFileSync('pdftotext', ['-bbox', '-', '-'], { input: pdf, encoding: 'utf8' });
    const palavra = (texto: string) => {
      const m = xml.match(new RegExp('<word xMin="([0-9.]+)" yMin="([0-9.]+)"[^>]*>' + texto + '</word>'));
      expect(m).not.toBeNull(); return { x: Number(m![1]), y: Number(m![2]) };
    };
    const cabecalho = palavra('Igreja'), corpo = palavra('Primeira');
    for (const p of [cabecalho, corpo]) expect(Math.abs(p.x - lateral * 72 / 2.54)).toBeLessThan(1);
    expect(cabecalho.y).toBeGreaterThan(superior * 72 / 2.54);
    expect(cabecalho.y).toBeLessThan(superior * 72 / 2.54 + 8);
    expect(Math.abs(corpo.y - cabecalho.y - 3 * 72 / 2.54)).toBeLessThan(3);
  }, 60000);

});
