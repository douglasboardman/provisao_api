import { randomUUID } from 'node:crypto';
import { configuracaoSchema } from './secretaria.dto';
import { comUsosCamposModelo, usosCamposModelo } from './usos-campos-modelo';

const base = { perfil: 'GERAL', contexto: 'ORGAO', motivador: 'OPCIONAL', resolucoes: 'OPCIONAL',
  campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [] };
const espaco = { superior: 0, inferior: 0 };
const pagina = { papel: 'A4', orientacao: 'retrato', fonte: 'Noto Serif', tamanho_pt: 12,
  margens_cm: { esquerda: 2, direita: 2, superior: 2, inferior: 2 }, espacamento_cm: { cabecalho: espaco, corpo: espaco, rodape: espaco } };
const id = randomUUID(), nota = randomUUID();
const campo = { tipo: 'campo', campo_id: id, apresentacao: 'individual', indice: 0, italico: true };
const negrito = { ...campo, negrito: true };
const paragrafo = (...trechos: object[]) => ({ tipo: 'paragrafo', alinhamento: 'esquerda', trechos });
const texto = (valor: string) => ({ tipo: 'texto', texto: valor });

describe('Leitura dos campos da versão do modelo', () => {
  it.each([1, 2])('conserva a apresentação das ocorrências e a ordem por região no formato %i', formato => {
    const config = { ...base, definicoes: { [id]: { nome: 'Observações', tipo: 'texto', origem: 'manual', multiplo: true, preenchimento_manual: true } },
      composicao_padrao: { versao_formato: formato, pagina: { ...pagina, ...(formato === 2 && { altura_minima_cm: { cabecalho: 0, rodape: 0 } }) },
        cabecalho: [paragrafo(texto('{{CAB'), { ...texto('}}'), negrito: true }, negrito)],
        corpo: [{ tipo: 'lista', ordenada: true, itens: [[paragrafo(texto('{{A'), campo, texto('B}}'), { tipo: 'referencia_nota', nota_id: nota })]] }],
        rodape: [{ tipo: 'tabela', primeira_linha_cabecalho: false, linhas: [[[paragrafo(negrito)]]] }],
        ordem_notas: [nota], notas: { [nota]: { texto: '', trechos: [campo, texto('{{LITERAL}}')] } } } };
    const antes = structuredClone(config);
    const modelo = comUsosCamposModelo({ versoes: [{ tipo: 'ATA', configuracao: config }] });
    expect(config).toEqual(antes);
    expect(modelo.versoes[0].usos_campos).toEqual([
      { campo_id: id, escopo: 'biblioteca', definicao: config.definicoes[id], exigencia: 'opcional', fonte: { tipo: 'manual', modo: 'redator' },
        referencias: [{ regiao: 'cabecalho', ocorrencia: negrito }, { regiao: 'corpo', ocorrencia: campo },
          { regiao: 'rodape', ocorrencia: negrito }, { regiao: 'nota', nota_id: nota, ocorrencia: campo }] },
      { codigo: 'CAB', escopo: 'codigo', tipo: 'TEXTO', fonte: { tipo: 'codigo' }, exigencia: 'no_texto', referencias: [{ regiao: 'cabecalho' }] },
    ]);
  });

  it('reconhece a entrada por metadados e o vínculo obrigatório com o modelo anterior', () => {
    const config = configuracaoSchema.parse({ ...base, motivador: 'OBRIGATORIO',
      definicoes: { [id]: { nome: 'Observações', tipo: 'texto', multiplo: false, origem: 'manual' } },
      obrigatorios_biblioteca: [id] });
    expect(usosCamposModelo(config)[0]).toMatchObject({ escopo: 'biblioteca', fonte: { tipo: 'manual', modo: 'metadados' },
      exigencia: 'documento', referencias: [] });
    const modelo_id = randomUUID(), campo_id = randomUUID();
    config.antecedentes = [{ modelo_id, campos: { [id]: campo_id } }];
    expect(usosCamposModelo(config)[0].fonte).toEqual({ tipo: 'documento_anterior', vinculos: [{ modelo_id, campo_id }], sem_vinculo: null });
  });

  it.each([[campo], [paragrafo({ ...campo, preenchimento_manual: true })]])('rejeita a sintaxe descontinuada na leitura e na escrita', bloco => {
    const config = { ...base, composicao_padrao: { versao_formato: 1, pagina, corpo: [bloco], cabecalho: [], rodape: [], notas: {} } };
    expect(configuracaoSchema.safeParse(config).success).toBe(false);
    expect(() => comUsosCamposModelo({ versoes: [{ tipo: 'ATA', configuracao: config }] })).toThrow();
  });

  it('identifica a referência cujo campo está ausente na versão', () => {
    const config = configuracaoSchema.parse({ ...base, obrigatorios_biblioteca: [id] });
    expect(() => usosCamposModelo(config)).toThrow(id);
  });

  it('mantém códigos independentes, inclusive obrigatórios e tipados sem ocorrência', () => {
    const config = configuracaoSchema.parse({ ...base, campos_obrigatorios: ['FORA'], tipos_campos: { FORA: 'NUMERO', FLAG: 'SIM_NAO' },
      estrutura_padrao: { cabecalho: [{ tipo: 'TEXTO', alinhamento: 'CENTRO', estilo: 'NORMAL', texto: '{{NOME}}' }],
        corpo: [{ tipo: 'LISTA', itens: ['{{NOME}}', '{{DIA}}'], ordenada: false }],
        rodape: [{ tipo: 'TABELA', linhas: [['{{DIA}}', 'sem campo']] }] } });
    expect(usosCamposModelo(config)).toMatchObject([
      { codigo: 'NOME', referencias: [{ regiao: 'cabecalho' }, { regiao: 'corpo' }], exigencia: 'no_texto' },
      { codigo: 'DIA', referencias: [{ regiao: 'corpo' }, { regiao: 'rodape' }] },
      { codigo: 'FORA', tipo: 'NUMERO', exigencia: 'documento', referencias: [] },
      { codigo: 'FLAG', tipo: 'SIM_NAO', exigencia: 'no_texto', referencias: [] },
    ]);
  });
});
