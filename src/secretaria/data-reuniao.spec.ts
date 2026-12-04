import { numeroPorExtenso } from '../core/numero-por-extenso';
import { dataReuniaoPorExtenso, juntarDataReuniaoPorExtenso } from './data-reuniao';
import { prepararCampos } from './campos-documento';
import { itensCampo } from './composicao-pagina';
import { configuracaoSchema, versaoSchema } from './secretaria.dto';

describe('Escrita por extenso em português brasileiro', () => {
  it('permite usar cardinais e ordinais fora das datas', () => {
    expect(numeroPorExtenso(1)).toBe('um');
    expect(numeroPorExtenso(1, 'ordinal')).toBe('primeiro');
    expect(numeroPorExtenso(17)).toBe('dezessete');
    expect(numeroPorExtenso(1000n)).toBe('mil');
  });

  it.each([
    ['2000-01-01', 'primeiro', 'janeiro', 'dois mil'],
    ['2024-02-29', 'vinte e nove', 'fevereiro', 'dois mil e vinte e quatro'],
    ['1999-12-31', 'trinta e um', 'dezembro', 'mil novecentos e noventa e nove'],
  ])('usa a data civil da reunião em %s', (data, dia, mes, ano) => {
    const partes = dataReuniaoPorExtenso(new Date(data));
    expect(partes).toEqual({
      dia_reuniao_por_extenso: dia, mes_reuniao_por_extenso: mes, ano_reuniao_por_extenso: ano,
    });
    expect(juntarDataReuniaoPorExtenso(partes)).toBe(`${dia} de ${mes} de ${ano}`);
  });
});

describe('Datas da reunião na ata', () => {
  const id = '310797a0-cf1d-4d3a-b679-1a0c2890fb2a';
  const aberturaId = '1ca44af3-a846-42b2-b879-e23530a9b53b';
  const encerramentoId = '8543a2f5-9f36-41a1-8871-0a99c8b21808';
  const origem = 'data_encerramento_reuniao';
  const mapeamento = { cadastro: 'reuniao', propriedade: 'fim', transformacao: 'data_local' };
  const tx = {
    configuracao_fuso_igreja: { findUnique: async () => ({ fuso_iana: 'America/Sao_Paulo' }) },
    origem_campo_secretaria: { findMany: async () => [{ chave: origem, ...mapeamento }] },
  } as unknown as Parameters<typeof prepararCampos>[0];

  async function resolver(fimAta?: string, fimReuniao?: string, previsto = false, inicioAta?: string) {
    const config = configuracaoSchema.parse({
      perfil: 'ATA_PADRAO', contexto: 'ORGAO', motivador: 'OPCIONAL', resolucoes: 'OPCIONAL',
      campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [],
      definicoes: {
        [id]: { nome: 'Data efetiva de encerramento da reunião', tipo: 'data', origem, multiplo: false,
          mapeamento: fimAta ? mapeamento : undefined },
        [aberturaId]: { nome: 'Data da reunião por extenso', tipo: 'texto', multiplo: false, origem: 'data_reuniao_por_extenso',
          mapeamento: { cadastro: 'reuniao', propriedade: 'data', transformacao: 'por_extenso' } },
        [encerramentoId]: { nome: 'Data efetiva de encerramento da reunião por extenso', tipo: 'texto', multiplo: false,
          origem: 'data_encerramento_reuniao_por_extenso', mapeamento: { ...mapeamento, transformacao: 'data_local_por_extenso' } },
      },
    });
    const versao = versaoSchema.parse({
      modelo_versao_id: id, reuniao_id: id, assunto: 'Ata', data_documento: '2026-12-04',
      conteudo: { teor: '', campos: {}, arrolados: [], anexos: [], efetivos: { inicio: inicioAta, fim: fimAta } },
    });
    const reuniao = {
      id, revisao: 2, data: new Date('2026-12-03'),
      dados: { data: '2026-12-03', local: 'Sede', fim: fimReuniao }, participantes: [], itens_pauta: [],
    } as unknown as NonNullable<Parameters<typeof prepararCampos>[4]['reuniao']>;
    const resultado = await prepararCampos(tx, id, config, versao, { previsto, reuniao }, {}, null);
    return { valores: resultado.valores, gravado: versao.conteudo.valores?.[id] };
  }

  it('prioriza o encerramento informado na ata e grava a data civil após a virada', async () => {
    const { valores, gravado } = await resolver('2026-12-05T03:30:00Z', '2026-12-05T02:15:00Z');
    expect(gravado).toMatchObject({ tipo: 'data', valor: '2026-12-05',
      origem: { tipo: 'sistema', cadastro: 'reuniao', origem_data: 'efetiva', registro_id: id } });
    expect(itensCampo({ tipo: 'campo', campo_id: id, apresentacao: 'individual' }, valores)).toEqual(['05/12/2026']);
  });

  it('usa o encerramento registrado na reunião no fuso da igreja', async () => {
    const { gravado, valores } = await resolver(undefined, '2026-12-05T02:15:00Z');
    expect(gravado?.valor).toBe('2026-12-04');
    expect(valores[encerramentoId].valor).toBe('quatro de dezembro de dois mil e vinte e seis');
    expect(valores[aberturaId]).toMatchObject({
      valor: 'três de dezembro de dois mil e vinte e seis', origem: { origem_data: 'prevista' },
    });
  });

  it('distingue abertura e encerramento por extenso após a virada do dia', async () => {
    const { valores } = await resolver('2026-12-05T03:30:00Z', '2026-12-05T02:15:00Z', false, '2026-12-05T02:00:00Z');
    expect(valores[aberturaId]).toMatchObject({
      valor: 'quatro de dezembro de dois mil e vinte e seis', origem: { origem_data: 'efetiva' },
    });
    expect(valores[encerramentoId]).toMatchObject({
      valor: 'cinco de dezembro de dois mil e vinte e seis', origem: { origem_data: 'efetiva' },
    });
  });

  it('mantém o campo vazio sem encerramento ou na convocação', async () => {
    expect((await resolver()).gravado?.valor).toBeNull();
    const convocacao = await resolver(undefined, '2026-12-05T03:30:00Z', true, '2026-12-05T02:00:00Z');
    expect(convocacao.gravado?.valor).toBeNull();
    expect(convocacao.valores[encerramentoId].valor).toBeNull();
    expect(convocacao.valores[aberturaId].valor).toBe('três de dezembro de dois mil e vinte e seis');
  });
});
