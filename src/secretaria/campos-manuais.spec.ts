import { avaliarExigencias } from './exigencias-campos';
import { descreverCampos } from './descritores-campos';
import { pendenciasConteudo } from './pendencias-tramitacao';
import { randomUUID } from 'node:crypto';
import { camposManuaisDaAta, prepararCampos } from './campos-documento';
import { itensCampo, valoresPaginaSchema } from './composicao-pagina';
import { configuracaoSchema, versaoSchema } from './secretaria.dto';

const campo = randomUUID();
const igreja = randomUUID();
const ana = randomUUID();
const joao = randomUUID();
const ocorrencia = { tipo: 'campo', campo_id: campo, apresentacao: 'individual' } as const;
const espaco = { superior: 0, inferior: 0 };
const reuniao = {
  id: randomUUID(), dados: { data: '2026-12-03', local: 'Sede' }, itens_pauta: [],
  participantes: [
    { pessoa_id: ana, presente: true, papeis: ['PARTICIPANTE'], retrato: { nome: 'Ana da reunião' } },
    { pessoa_id: joao, presente: false, papeis: ['PARTICIPANTE'], retrato: { nome: 'João ausente' } },
  ],
} as unknown as NonNullable<Parameters<typeof prepararCampos>[4]['reuniao']>;

function dados(tipo: 'pessoa' | 'pessoa_presente', pessoa_id: string, inserirCampo = true) {
  const modelo = configuracaoSchema.parse({
    perfil: 'GERAL', contexto: 'ORGAO', motivador: 'OPCIONAL', resolucoes: 'OPCIONAL',
    campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [],
    definicoes: { [campo]: { nome: 'Pessoa citada', tipo, origem: 'manual', multiplo: false, manual_do_modelo: true } },
  });
  const versao = versaoSchema.parse({
    modelo_versao_id: randomUUID(), reuniao_id: tipo === 'pessoa_presente' ? reuniao.id : null, assunto: 'Minuta',
    data_documento: '2026-12-03', motivador_id: null,
    conteudo: {
      teor: '', campos: {}, arrolados: [], anexos: [],
      valores: { [campo]: { tipo, multiplo: false, origem: { tipo: 'manual', pessoa_id }, valor: 'Nome enviado pelo navegador',
        ajustado_manualmente: true } },
      composicao: { versao_formato: 1, notas: {}, cabecalho: [], rodape: [],
        corpo: [{ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: inserirCampo ? [ocorrencia] : [{ tipo: 'texto', texto: 'Sem campo' }] }],
        pagina: { papel: 'A4', orientacao: 'retrato', fonte: 'Noto Serif', tamanho_pt: 12,
          margens_cm: { superior: 2, inferior: 2, esquerda: 2, direita: 2 },
          espacamento_cm: { cabecalho: espaco, corpo: espaco, rodape: espaco } } },
    },
  });
  return { modelo, versao };
}

describe('Campos manuais do modelo', () => {
  const findMany = jest.fn();
  const tx = { pessoas: { findMany } } as unknown as Parameters<typeof prepararCampos>[0];

  beforeEach(() => findMany.mockReset());

  it('grava o nome do participante presente registrado na reunião', async () => {
    const { modelo, versao } = dados('pessoa_presente', ana);
    const r = await prepararCampos(tx, igreja, modelo, versao, { previsto: false, reuniao }, {}, null);
    expect(itensCampo(ocorrencia, r.valores)).toEqual(['Ana da reunião']);
    expect(r.valores[campo].origem).toEqual({ tipo: 'manual', pessoa_id: ana });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('recusa ausentes e pessoas fora do cadastro da igreja', async () => {
    const ata = dados('pessoa_presente', joao);
    await expect(prepararCampos(tx, igreja, ata.modelo, ata.versao, { previsto: false, reuniao }, {}, null))
      .rejects.toThrow('Seleção inválida para o campo Pessoa citada.');
    findMany.mockResolvedValue([]);
    const outro = dados('pessoa', joao);
    await expect(prepararCampos(tx, igreja, outro.modelo, outro.versao, { previsto: false }, {}, null))
      .rejects.toThrow('Seleção inválida para o campo Pessoa citada.');
  });

  it('consulta o cadastro da própria igreja e persiste o nome como valor textual', async () => {
    findMany.mockResolvedValue([{ id: joao, nome_completo: 'João do cadastro' }]);
    const { modelo, versao } = dados('pessoa', joao);
    const r = await prepararCampos(tx, igreja, modelo, versao, { previsto: false }, {}, null);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { igreja_id: igreja, id: { in: [joao] } } }));
    expect(itensCampo(ocorrencia, r.valores)).toEqual(['João do cadastro']);
  });

  it('mantém na ficha o campo obrigatório do documento mesmo sem ocorrência no texto', async () => {
    const { modelo, versao } = dados('pessoa_presente', ana, false);
    modelo.obrigatorios_biblioteca = [campo];
    await prepararCampos(tx, igreja, modelo, versao, { previsto: false, reuniao, ata: true }, {}, null);
    expect(camposManuaisDaAta(modelo, versao.conteudo)).toEqual([{ id: campo, nome: 'Pessoa citada', valor: 'Ana da reunião' }]);
  });

  it('descarta o valor de campo removido do texto e valida formato de hora', async () => {
    const { modelo, versao } = dados('pessoa', joao, false);
    const r = await prepararCampos(tx, igreja, modelo, versao, { previsto: false }, {}, null);
    expect(r.valores).toEqual({});
    expect(findMany).not.toHaveBeenCalled();
    const horario = { tipo: 'horario', multiplo: false, origem: { tipo: 'manual' }, ajustado_manualmente: true };
    expect(valoresPaginaSchema.safeParse({ [campo]: { ...horario, valor: '19:30' } }).success).toBe(true);
    expect(valoresPaginaSchema.safeParse({ [campo]: { ...horario, valor: '24:00' } }).success).toBe(false);
  });

  it('aplica a mesma exigência da prévia à tramitação, mesmo quando o campo aparece só na nota', async () => {
    const { modelo, versao } = dados('pessoa_presente', ana);
    const nota = randomUUID();
    const pagina = versao.conteudo.composicao!;
    pagina.corpo = [];
    pagina.notas = { [nota]: { texto: '', trechos: [ocorrencia] } };
    delete versao.conteudo.valores;
    const faltas = () => pendenciasConteudo(modelo, versao.conteudo, null, 0, { ata: true })
      .filter(p => p.destino === 'valor-' + campo);
    const conferir = async () => (await prepararCampos(tx, igreja, modelo, versao, { previsto: false, ata: true }, {}, null));
    const descritor = () => descreverCampos(modelo, versao.conteudo, null, { tipo: 'secretaria' })[campo];
    expect(descritor().exigencia).toBe('opcional');
    modelo.obrigatorios_no_texto = [campo];
    const previa = await conferir();
    expect(descritor().exigencia).toBe('no_texto');
    expect(previa.pendencias).toEqual(faltas());
    expect(faltas()).toHaveLength(1);
    modelo.obrigatorios_no_texto = [];
    expect(descritor().exigencia).toBe('opcional');
    expect(faltas()).toEqual([]);
    modelo.obrigatorios_no_texto = [campo];
    pagina.notas = {};
    expect(faltas()).toEqual([]);
    modelo.obrigatorios_biblioteca = [campo];
    expect(descritor().exigencia).toBe('documento');
    expect(faltas()).toHaveLength(1);
  });

  it('confere a posição na sequência efetiva também nas notas e só exige posições obrigatórias', () => {
    const { modelo, versao } = dados('pessoa', ana);
    modelo.definicoes![campo] = { nome: 'Pauta', tipo: 'texto', multiplo: true, origem: 'manual' };
    versao.conteudo.valores = { [campo]: { tipo: 'texto', multiplo: true, origem: { tipo: 'manual' },
      ajustado_manualmente: true, valor: ['Abertura', 'Eleição'] } };
    const nota = randomUUID();
    versao.conteudo.composicao!.notas = { [nota]: { texto: '', trechos: [{ ...ocorrencia, indice: 2 }] } };
    const conferir = () => avaliarExigencias(modelo, versao.conteudo, true);
    expect(conferir()).toEqual([]);
    modelo.obrigatorios_no_texto = [campo];
    expect(conferir()[0].mensagem).toContain('na posição 3');
    modelo.obrigatorios_biblioteca = [campo];
    expect(conferir()[0].mensagem).toContain('na posição 3');
    versao.conteudo.composicao!.notas[nota].trechos = [{ ...ocorrencia, indice: 1 }];
    expect(conferir()).toEqual([]);
  });

  it('distingue o vínculo opcional em aberto, o preenchimento local e o ajuste de um valor recebido', () => {
    const { modelo, versao } = dados('pessoa', ana);
    modelo.definicoes![campo] = { nome: 'Aprovado', tipo: 'sim_nao', origem: 'manual', multiplo: false, preenchimento_manual: true };
    const origemId = randomUUID(), versaoId = randomUUID();
    modelo.antecedentes = [{ modelo_id: randomUUID(), campos: { [campo]: origemId } }];
    versao.conteudo.valores = {};
    const descrever = (fluxo: Parameters<typeof descreverCampos>[3]) =>
      descreverCampos(modelo, versao.conteudo, versao.motivador_id, fluxo)[campo];
    expect(descrever({ tipo: 'secretaria' })).toMatchObject({ fonte: 'documento_anterior', procedencia: 'aguardando_origem',
      preenchido: false, acao: 'preencher' });
    versao.conteudo.valores[campo] = { tipo: 'sim_nao', multiplo: false, origem: { tipo: 'manual' }, ajustado_manualmente: true, valor: false };
    expect(descrever({ tipo: 'secretaria' })).toMatchObject({ procedencia: 'manual', preenchido: true, redacao: true });
    versao.motivador_id = versaoId;
    const origem = { tipo: 'documento_anterior', versao_id: versaoId, campo_id: origemId } as const;
    versao.conteudo.valores[campo] = { tipo: 'sim_nao', multiplo: false, origem, ajustado_manualmente: false, valor: false };
    expect(descrever({ tipo: 'mesa', presencasAbertas: true, codigosEditaveis: [] })).toMatchObject({ procedencia: 'recebido',
      origem, preenchido: true, redacao: false, acao: 'consultar' });
    expect(descrever({ tipo: 'secretaria' }).acao).toBe('ajustar');
    versao.conteudo.valores[campo].ajustado_manualmente = true;
    expect(descrever({ tipo: 'consulta' })).toMatchObject({ procedencia: 'recebido_ajustado', origem, acao: 'consultar' });
  });

  it('apresenta a procedência dos códigos do termo inclusive na ficha da versão', () => {
    const { modelo, versao } = dados('pessoa', ana);
    versao.conteudo.campos = { NUMERO_LIVRO: '4', ASSUNTO: '' };
    versao.conteudo.teor = 'Livro {{NUMERO_LIVRO}}: {{ASSUNTO}}';
    const minuta = descreverCampos(modelo, versao.conteudo, null, { tipo: 'secretaria' }, 'TERMO_ABERTURA');
    expect(minuta.NUMERO_LIVRO).toMatchObject({ procedencia: 'sistema', fonte: 'codigo', preenchido: true, obrigatorio: true, acao: 'consultar' });
    expect(minuta.ASSUNTO).toMatchObject({ procedencia: 'codigo', preenchido: false, no_texto: true, acao: 'preencher' });
    const ficha = descreverCampos(modelo, versao.conteudo, null, { tipo: 'consulta' }, 'TERMO_ABERTURA');
    expect(ficha.NUMERO_LIVRO).toEqual(minuta.NUMERO_LIVRO);
    expect(ficha.ASSUNTO).toEqual({ ...minuta.ASSUNTO, acao: 'consultar' });
  });

  it('resolve a lista a partir das pessoas mesmo quando uma minuta antiga traz texto manual', async () => {
    const { modelo, versao } = dados('pessoa_presente', ana);
    modelo.listas_comparecentes = [{ id: campo, nome: 'Convidados' }];
    modelo.definicoes![campo] = { nome: 'Convidados', tipo: 'texto', origem: 'manual', multiplo: true, manual_do_modelo: true };
    versao.conteudo.comparecimento = { automatico: false, listas: { geral: [ana], [campo]: [joao, ana] }, nomes: { [ana]: 'Ana', [joao]: 'João' } };
    versao.conteudo.valores = { [campo]: { tipo: 'texto', multiplo: true, origem: { tipo: 'manual' }, ajustado_manualmente: true, valor: ['Antigo'] } };
    const resultado = await prepararCampos(tx, igreja, modelo, versao, { previsto: false, ata: true }, {}, null);
    expect(resultado.valores[campo]).toMatchObject({ origem: { tipo: 'sistema', cadastro: 'comparecimento' }, ajustado_manualmente: false, valor: ['João', 'Ana'] });
    expect(camposManuaisDaAta(modelo, versao.conteudo)).toContainEqual({ id: campo, nome: 'Convidados', valor: 'João e Ana' });
  });

  it('projeta na ficha somente campos preenchidos que permanecem no texto congelado', async () => {
    const { modelo, versao } = dados('pessoa_presente', ana);
    await prepararCampos(tx, igreja, modelo, versao, { previsto: false, reuniao }, {}, null);
    const conteudo = versao.conteudo;
    const corpo = conteudo.composicao!.corpo;
    corpo.push({ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [ocorrencia] });
    expect(camposManuaisDaAta(modelo, conteudo)).toEqual([{ id: campo, nome: 'Pessoa citada', valor: 'Ana da reunião' }]);
    expect(camposManuaisDaAta(modelo, { ...conteudo, composicao: { ...conteudo.composicao, corpo: [] } })).toEqual([]);
    expect(camposManuaisDaAta(modelo, { ...conteudo, valores: {} })).toEqual([]);
    const biblioteca = { ...modelo, definicoes: { [campo]: { nome: 'Observações', tipo: 'texto', origem: 'manual', multiplo: false, preenchimento_manual: true } } };
    const composicao = { ...conteudo.composicao, corpo: [{ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [ocorrencia] }] };
    const valores = { [campo]: { tipo: 'texto', valor: 'Leitura aprovada', multiplo: false, ajustado_manualmente: true, origem: { tipo: 'manual' } } };
    expect(camposManuaisDaAta(biblioteca, { ...conteudo, composicao, valores })).toEqual([{ id: campo, nome: 'Observações', valor: 'Leitura aprovada' }]);
  });
});
