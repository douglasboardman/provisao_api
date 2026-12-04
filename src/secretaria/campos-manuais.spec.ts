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

  it('descarta o valor de campo removido do texto e valida formato de hora', async () => {
    const { modelo, versao } = dados('pessoa', joao, false);
    const r = await prepararCampos(tx, igreja, modelo, versao, { previsto: false }, {}, null);
    expect(r.valores).toEqual({});
    expect(findMany).not.toHaveBeenCalled();
    const horario = { tipo: 'horario', multiplo: false, origem: { tipo: 'manual' }, ajustado_manualmente: true };
    expect(valoresPaginaSchema.safeParse({ [campo]: { ...horario, valor: '19:30' } }).success).toBe(true);
    expect(valoresPaginaSchema.safeParse({ [campo]: { ...horario, valor: '24:00' } }).success).toBe(false);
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
    const biblioteca = { ...modelo, definicoes: { [campo]: { nome: 'Observações', tipo: 'texto', origem: 'manual', multiplo: false } } };
    const manual = { ...ocorrencia, preenchimento_manual: true };
    const composicao = { ...conteudo.composicao, corpo: [{ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [manual] }] };
    const valores = { [campo]: { tipo: 'texto', valor: 'Leitura aprovada', multiplo: false, ajustado_manualmente: true, origem: { tipo: 'manual' } } };
    expect(camposManuaisDaAta(biblioteca, { ...conteudo, composicao, valores })).toEqual([{ id: campo, nome: 'Observações', valor: 'Leitura aprovada' }]);
  });
});
