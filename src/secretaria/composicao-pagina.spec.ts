import { normalizarTextoAta } from './normalizar-texto-ata';
import { regiaoHtml } from './pagina-html';
import type { Ocorrencia } from './composicao-pagina';
import { composicaoPaginaSchema as schema, leituraComposicaoSchema, notasSemAtribuicao, ocorrencias, valoresPaginaSchema } from './composicao-pagina';
import { resolucoesDaEntrada, validarResolucoes } from './resolucoes';
import { configuracaoSchema, versaoSchema } from './secretaria.dto';
import { gerarPdf, htmlDocumento, type FonteRenderizacao } from './renderizador';
import { spawnSync } from 'node:child_process';
import { impressaoDocumental } from './impressao-documental';
import { pendenciasConteudo } from './pendencias-tramitacao';

const id = '310797a0-cf1d-4d3a-b679-1a0c2890fb2a';
const espacamento = { superior: 0, inferior: 0 };
const pagina = {
  papel: 'A4', orientacao: 'retrato', fonte: 'Noto Serif', tamanho_pt: 12,
  margens_cm: { esquerda: 2, direita: 2, superior: 2, inferior: 2 },
  espacamento_cm: { corpo: espacamento, rodape: espacamento, cabecalho: espacamento },
};
const paragrafo = { tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [
  { tipo: 'texto', texto: 'Convocação', negrito: true }, { tipo: 'referencia_nota', nota_id: id },
] };
const exemplo = { versao_formato: 1, pagina, corpo: [paragrafo], cabecalho: [], rodape: [], notas: { [id]: { texto: 'Edital.' } } };

it('normaliza o corpo da ata preservando estilos, campos, referências e rodapé', () => {
  const campo = { tipo: 'campo', campo_id: id, apresentacao: 'individual' };
  const referencia = { tipo: 'referencia_nota', nota_id: id, campo_ancora_id: id };
  const rodape = { ...paragrafo, trechos: [{ tipo: 'texto', texto: 'Rodapé  original' }] };
  const vazio = { ...paragrafo, trechos: [{ tipo: 'texto', texto: '  ' }] };
  const texto = { ...paragrafo, trechos: [{ tipo: 'texto', texto: '  Ata   ', negrito: true },
    { tipo: 'texto', texto: ' de   número ' }, campo, referencia, { tipo: 'texto', texto: '  ' }] };
  const { conteudo } = versaoSchema.parse({ modelo_versao_id: id, assunto: 'Ata', data_documento: '2026-12-04',
    conteudo: { teor: '', campos: {}, arrolados: [], anexos: [], composicao: {
      ...exemplo, corpo: [vazio, texto, vazio], rodape: [rodape],
    } } });
  normalizarTextoAta(conteudo);
  expect(conteudo.composicao?.corpo).toEqual([{ ...paragrafo, trechos: [
    { tipo: 'texto', texto: 'Ata ', negrito: true }, { tipo: 'texto', texto: 'de número ' }, campo, referencia,
  ] }]);
  expect(conteudo.composicao?.rodape).toEqual([rodape]);
  expect(conteudo.composicao?.notas).toEqual(exemplo.notas);
});

describe('entradas e referências das notas de rodapé', () => {
  const outra = '9327fbe6-9a2b-44f1-b2eb-7da57ab5f07c';
  const campo = { tipo: 'campo', campo_id: outra, apresentacao: 'individual' } as const;
  const notas = { [id]: { texto: 'Nota da referência', trechos: [{ tipo: 'texto', texto: 'NOTA TESTE ' }, campo] },
    [outra]: { texto: 'Segunda nota' } };

  it('permite salvar entradas pendentes, mas acusa a pendência na formalização', () => {
    const p = schema.parse({ ...exemplo, notas, ordem_notas: [outra, id] });
    expect(notasSemAtribuicao(p)).toEqual([1]);
    expect(ocorrencias(p)).toContainEqual(campo);
    const versao = versaoSchema.parse({ modelo_versao_id: id, assunto: 'Ata', data_documento: '2026-12-03',
      conteudo: { teor: '', campos: {}, anexos: [], arrolados: [], composicao: p } });
    const config = configuracaoSchema.parse({ perfil: 'ATA_PADRAO', contexto: 'ORGAO',
      motivador: 'OPCIONAL', resolucoes: 'OPCIONAL', campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [] });
    expect(pendenciasConteudo(config, versao.conteudo, null, 0)[0].mensagem).toContain('Atribua todas');
    expect(schema.safeParse({ ...exemplo, notas, ordem_notas: [id, id] }).success).toBe(false);
  });

  it('reavalia o campo de referência e o texto da nota ao formalizar', () => {
    const config = configuracaoSchema.parse({ perfil: 'ATA_PADRAO', contexto: 'ORGAO', motivador: 'OPCIONAL', resolucoes: 'OPCIONAL',
      campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [] });
    const ref = { tipo: 'referencia_nota', nota_id: id, campo_ancora_id: outra };
    const verificar = (valor: string, manterCampo: boolean) => {
      const composicao = schema.parse({ ...exemplo, ordem_notas: [id], notas: { [id]: { texto: 'Campo', trechos: [campo] } },
        corpo: [{ ...paragrafo, trechos: [{ tipo: 'texto', texto: 'Abertura ' }, ...(manterCampo ? [campo] : []), ref] }] });
      return pendenciasConteudo(config, { teor: '', anexos: [], arrolados: [], campos: {}, composicao, valores: {
        [outra]: { tipo: 'texto', multiplo: false, origem: { tipo: 'manual' }, ajustado_manualmente: true, valor },
      } }, null, 0).filter(p => p.destino === 'teor').map(p => p.mensagem);
    };
    expect(verificar('19h', true)).toEqual([]);
    expect(verificar('', true)).toEqual([expect.stringContaining('referência no corpo'), expect.stringContaining('campos da nota 1')]);
    expect(verificar('19h', false)).toEqual([expect.stringContaining('reatribua')]);
  });

  it('soma a expansão das notas e do corpo antes de gerar a matriz', () => {
    const composicao = schema.parse({ ...exemplo, ordem_notas: [id], notas: { [id]: { texto: 'Campo', trechos: Array(15).fill(campo) } },
      corpo: [{ ...paragrafo, trechos: [...Array(15).fill(campo), { tipo: 'referencia_nota', nota_id: id }] }] });
    const fonte: FonteRenderizacao = { tipo: 'ATA', titulo: 'Ata', numero: '1', data: '2026-12-03',
      igreja: { nome: 'Igreja' }, signatarios: [], imagens: {},
      conteudo: { teor: '', campos: {}, anexos: [], arrolados: [], composicao, valores: {
        [outra]: { tipo: 'texto', multiplo: false, origem: { tipo: 'manual' }, ajustado_manualmente: true, valor: 'a'.repeat(20000) },
      } } };
    expect(() => htmlDocumento(fonte)).toThrow('Limite de expansão');
    composicao.notas[id].trechos = [campo];
    expect(() => htmlDocumento(fonte)).not.toThrow();
  });

  it.each([1, 2])('congela o teor e conserva a nota na página da referência no formato %i', async formato => {
    const corpo = Array.from({ length: 26 }, (_, i) => ({ ...paragrafo,
      trechos: i === 17 ? [{ tipo: 'texto', texto: 'LINHA DA REFERENCIA' }, { tipo: 'referencia_nota', nota_id: id }]
        : i === 1 ? [{ tipo: 'texto', texto: 'OUTRA REFERENCIA' }, { tipo: 'referencia_nota', nota_id: outra }]
          : [{ tipo: 'texto', texto: 'Linha ' + i }] }));
    const composicao = leituraComposicaoSchema.parse({
      ...exemplo, versao_formato: formato, corpo, ordem_notas: [id, outra],
      pagina: { ...pagina, margens_cm: { ...pagina.margens_cm, superior: 9.6, inferior: 9.6 },
        ...(formato === 2 && { altura_minima_cm: { cabecalho: 0, rodape: 0 } }) },
      notas: { ...notas, [id]: { ...notas[id], trechos: [...notas[id].trechos,
        { tipo: 'texto', texto: '\n'.concat('continua\n'.repeat(5), 'FIM DA NOTA') }] } },
    });
    const valor = (texto: string) => valoresPaginaSchema.parse({ [outra]: { tipo: 'texto', multiplo: false, valor: texto,
      origem: { tipo: 'manual' }, ajustado_manualmente: true } });
    const f: FonteRenderizacao = { tipo: 'ATA', titulo: 'Ata', numero: '1', data: '2026-12-03', finalidade: 'MATRIZ_APROVADA',
      igreja: { nome: 'Igreja' }, signatarios: [], imagens: {},
      conteudo: { teor: '', campos: {}, anexos: [], arrolados: [], composicao, valores: valor('VALOR CONGELADO') } };
    expect(htmlDocumento(f)).toContain('>' + '2' + '</sup>');
    expect(impressaoDocumental(f, [])).not.toEqual(impressaoDocumental({ ...f, conteudo: { ...f.conteudo, valores: valor('NOVO') } }, []));
    const pdf = await gerarPdf(f);
    const extracao = spawnSync('pdftotext', ['-', '-'], { input: pdf, encoding: 'utf8' });
    expect(extracao.status).toBe(0);
    const folhas = extracao.stdout.split('\f');
    const folha = folhas.find(texto => texto.includes('LINHA DA REFERENCIA'));
    expect(folhas[0]).not.toContain('LINHA DA REFERENCIA');
    expect(folha).toContain('NOTA TESTE VALOR CONGELADO');
    expect(folha).toContain('FIM DA NOTA');
    expect(folhas.filter(texto => texto.includes('FIM DA NOTA'))).toHaveLength(1);
  }, 30000);
});

describe('resoluções no texto da ata', () => {
  const paragrafoComResolucao = { ...paragrafo, trechos: [
    { tipo: 'texto', texto: 'O Conselho deliberou. ' }, { tipo: 'referencia_resolucao', referencia_id: id },
  ] };
  const composicao = { ...exemplo, corpo: [paragrafoComResolucao], notas: {} };
  const config = configuracaoSchema.parse({ perfil: 'ATA_PADRAO', contexto: 'ORGAO',
    motivador: 'OPCIONAL', resolucoes: 'OPCIONAL', campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [] });
  const entrada = () => versaoSchema.parse({
    modelo_versao_id: id, assunto: 'Ata de teste', data_documento: '2026-12-03',
    conteudo: { teor: '', campos: {}, anexos: [], arrolados: [], composicao },
    resolucoes: [{ referencia_texto_id: id, ordem: 1, assunto: 'Orçamento', resultado: 'APROVADA',
      texto_deliberado: 'Aprovado <valor> de teste.' }],
  });

  it('valida o vínculo nos dois sentidos e restringe a tag ao corpo de atas', () => {
    const versao = entrada();
    expect(() => validarResolucoes(versao, config)).not.toThrow();
    expect(() => validarResolucoes(versao, config, undefined, [], 'OUTRO')).toThrow();
    expect(() => validarResolucoes({ ...versao, resolucoes: [] }, config)).toThrow();
    expect(() => validarResolucoes({ ...versao, conteudo: { ...versao.conteudo, composicao: undefined } }, config)).toThrow();
    expect(schema.safeParse({ ...composicao, corpo: [paragrafoComResolucao, paragrafoComResolucao] }).success).toBe(false);
    expect(schema.safeParse({ ...composicao, corpo: [], cabecalho: [paragrafoComResolucao] }).success).toBe(false);
    expect(configuracaoSchema.safeParse({ ...config, composicao_padrao: composicao }).success).toBe(false);
  });

  it('imprime a deliberação no trecho da ata, escapa o texto e não a duplica no bloco antigo', async () => {
    const versao = entrada();
    const resolucoes = resolucoesDaEntrada(versao.resolucoes!, []);
    const fonte: FonteRenderizacao = {
      tipo: 'ATA', titulo: 'Ata', numero: '001', finalidade: 'MATRIZ_APROVADA', data: versao.data_documento,
      igreja: { nome: 'Igreja' }, imagens: {}, signatarios: [], conteudo: versao.conteudo, resolucoes,
    };
    const html = htmlDocumento(fonte);
    expect(html).toMatch(/O Conselho deliberou\. <\/span><span style="">Aprovado &lt;valor&gt; de teste\./);
    expect(html.match(/Aprovado &lt;valor&gt; de teste/g)).toHaveLength(1);
    expect(html).not.toContain(id);
    const historico = structuredClone(fonte);
    delete historico.resolucoes![0].somente_deliberado;
    expect(htmlDocumento(historico)).toContain('Orçamento — Aprovada — Aprovado &lt;valor&gt; de teste.');
    const pdf = await gerarPdf(fonte);
    const extracao = spawnSync('pdftotext', ['-', '-'], { input: pdf, encoding: 'utf8' });
    expect(extracao.status).toBe(0);
    expect(extracao.stdout.replace(/\s+/g, ' ')).toContain('O Conselho deliberou. Aprovado <valor> de teste.');
  }, 30000);
});

describe('composição JSON da página', () => {
  it('preserva formatação, âncora e texto da nota ao reabrir', () => {
    expect(schema.parse(JSON.parse(JSON.stringify(exemplo)))).toEqual(exemplo);
  });
  it.each([
    { notas: {} }, { corpo: [] }, { corpo: [paragrafo, paragrafo] },
    { corpo: [], rodape: [paragrafo] }, { versao_formato: 2 },
    { pagina: { ...pagina, margens_cm: { ...pagina.margens_cm, esquerda: 19 } } },
  ])('recusa composições inconsistentes', alteracao => {
    expect(schema.safeParse({ ...exemplo, ...alteracao }).success).toBe(false);
  });
});

describe('valores copiados para o documento', () => {
  const origem = { tipo: 'documento_anterior', versao_id: id, campo_id: id };
  it.each([
    ['sim_nao', false, false], ['numero', false, 0], ['data', false, null],
    ['texto', true, ['Primeiro', 'Segundo']], ['texto', true, []],
  ])('preserva valor e origem (%s)', (tipo, multiplo, valor) => {
    const dados = { [id]: { tipo, multiplo, valor, origem, ajustado_manualmente: false } };
    expect(valoresPaginaSchema.parse(dados)).toEqual(dados);
  });
  it('rejeita uma lista de datas inválidas', () => {
    expect(valoresPaginaSchema.safeParse({
      [id]: { tipo: 'data', multiplo: true, valor: ['2026-02-30'], origem, ajustado_manualmente: false },
    }).success).toBe(false);
  });
});

describe('apresentação das ocorrências da biblioteca', () => {
  const resolver = (_chave: string, original: string) => original;
  const escapar = (s: string) => s.replaceAll('<', '&lt;');
  function renderizar(apresentacao: Ocorrencia['apresentacao'], itens: string[], indice?: number) {
    const campo: Ocorrencia = { tipo: 'campo', campo_id: id, apresentacao, indice };
    const valores = valoresPaginaSchema.parse({ [id]: { tipo: 'texto', multiplo: true, origem: { tipo: 'manual' }, ajustado_manualmente: true, valor: itens } });
    return regiaoHtml([{ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [campo] }], resolver, escapar, valores);
  }
  it.each([['individual'],['em_linha'],['lista_marcadores'],['lista_numerada']] as const)('suprime a linha vazia em %s', modo => {
    expect(renderizar(modo, [])).toBe('');
  });
  it('separa grupos, preserva a ordem e seleciona um item individual', () => {
    const itens = ['Ana','Bruno','Carla'];
    expect(renderizar('em_linha', itens.slice(0,1))).toContain('>Ana<');
    expect(renderizar('em_linha', itens.slice(0,2))).toContain('Ana e Bruno');
    expect(renderizar('em_linha_numerada', itens)).toContain('1) Ana; 2) Bruno; 3) Carla');
    expect(renderizar('em_linha', itens)).toContain('Ana, Bruno e Carla');
    expect(renderizar('individual', itens, 1)).toContain('>Bruno<');
    expect(renderizar('lista_marcadores', ['<texto>'])).toContain('<ul><li><span style="">&lt;texto>');
    expect(renderizar('lista_numerada', itens).match(/<li>/g)).toHaveLength(3);
  });
});

describe('contrato de leitura do editor dedicado', () => {
  const imagem = {
    tipo: 'imagem', arquivo_id: id, ocorrencia_id: id, descricao: 'Logo', legenda: 'Secretaria',
    largura_cm: 4, altura_cm: 4, ajuste: 'ajustar', manter_proporcao: true, horizontal: 'esquerda',
    vertical: 'centro', x_cm: 0, y_cm: 0, relacao: 'a_frente', opacidade: 1, distancia_texto_cm: 0,
  };
  const comImagem = (dados: object = {}) => ({ ...paragrafo, trechos: [{ ...imagem, ...dados }] });
  const v2 = { ...exemplo, versao_formato: 2, pagina: { ...pagina, altura_minima_cm: { cabecalho: 2, rodape: 1 } },
    cabecalho: [comImagem({ repeticao: 'primeira' })] };

  it('distingue leitura e gravação vigente e conserva as ocorrências ao reabrir', () => {
    expect(leituraComposicaoSchema.parse(exemplo)).toEqual(exemplo);
    expect(leituraComposicaoSchema.parse(JSON.parse(JSON.stringify(v2)))).toEqual(v2);
    expect(schema.safeParse(v2).success).toBe(false);
    expect(leituraComposicaoSchema.safeParse({ ...v2, versao_formato: 3 }).success).toBe(false);
  });

  it.each([
    { cabecalho: [comImagem({ largura_cm: -1 })] },
    { rodape: [comImagem()] },
    { corpo: [{ tipo: 'lista', ordenada: true, itens: [[comImagem({ repeticao: 'primeira' }), paragrafo]] }], cabecalho: [] },
    { cabecalho: [comImagem({ opacidade: 1.5 })] },
    { pagina: { ...v2.pagina, altura_minima_cm: { cabecalho: 20, rodape: 7 } } },
  ])('rejeita medida, repetição, identidade ou geometria inválida', alteracao => {
    expect(leituraComposicaoSchema.safeParse({ ...v2, ...alteracao }).success).toBe(false);
  });
  it('aceita dois usos do mesmo arquivo com identidades próprias', () => {
    const outra = comImagem({ ocorrencia_id: '9327fbe6-9a2b-44f1-b2eb-7da57ab5f07c' });
    expect(leituraComposicaoSchema.safeParse({ ...v2, rodape: [outra] }).success).toBe(true);
  });
  it('preserva a numeração de linhas e exige espaço na margem esquerda', () => {
    const numerada = { ...v2, pagina: { ...v2.pagina, numeracao_linhas: 'continua' } };
    expect(leituraComposicaoSchema.parse(JSON.parse(JSON.stringify(numerada)))).toEqual(numerada);
    expect(leituraComposicaoSchema.safeParse({ ...numerada, pagina: { ...numerada.pagina,
      margens_cm: { ...numerada.pagina.margens_cm, esquerda: 1 } } }).success).toBe(false);
  });
});
