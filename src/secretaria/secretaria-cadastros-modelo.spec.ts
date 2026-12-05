import { randomUUID } from 'node:crypto';
import { AtuacaoModeloService } from './atuacao-modelo.service';
import { SecretariaCadastrosService } from './secretaria-cadastros.service';
import { pendenciasConteudo } from './pendencias-tramitacao';
import { configuracaoSchema, conteudoSchema } from './secretaria.dto';

describe('Regras de assinatura na publicação do modelo de ata', () => {
  const comando = jest.fn();
  const cadastros = new SecretariaCadastrosService(
    { comando } as unknown as ConstructorParameters<typeof SecretariaCadastrosService>[0],
    {} as ConstructorParameters<typeof SecretariaCadastrosService>[1],
    {} as ConstructorParameters<typeof SecretariaCadastrosService>[2],
  );
  const ator = { igreja_id: randomUUID() } as Parameters<typeof cadastros.criarModelo>[0];
  const cargo = randomUUID();
  const dados = (assinaturas_reuniao: 'CARGOS' | 'MESA' | 'PRESENTES' | undefined, assinar: string[] = []) => ({
    idempotencia: randomUUID(),
    nome: 'Ata',
    tipo: 'ATA',
    finalidade: 'ATA_REUNIAO',
    configuracao: {
      perfil: 'GERAL',
      contexto: 'ASSEMBLEIA_GERAL',
      motivador: 'OPCIONAL',
      resolucoes: 'OPCIONAL',
      assinaturas_reuniao,
      campos_obrigatorios: [],
      cargos_obrigatorios: [],
      papeis_obrigatorios: [],
      atuacao: { criar: [cargo], preparar: [], assinar },
    },
  });

  beforeEach(() => comando.mockClear());

  it('rejeita publicar uma ata com regra de cargos e nenhum cargo signatário', () => {
    const erro = 'Selecione pelo menos um cargo para assinar a ata antes de publicar o modelo.';
    expect(() => cadastros.criarModelo(ator, { ...dados('CARGOS'), contexto_id: randomUUID(), publicar: true })).toThrow(erro);
    expect(() => cadastros.salvarModelo(ator, randomUUID(), { ...dados('CARGOS'), revisao: 1 }, 'publicar')).toThrow(erro);
    expect(comando).not.toHaveBeenCalled();
  });

  it('permite salvar o rascunho da ata enquanto os cargos são definidos', () => {
    cadastros.criarModelo(ator, { ...dados('CARGOS'), contexto_id: randomUUID(), publicar: false });
    cadastros.salvarModelo(ator, randomUUID(), { ...dados('CARGOS'), revisao: 1 }, 'rascunho');
    expect(comando).toHaveBeenCalledTimes(2);
  });

  it('permite guardar entradas de notas e exige suas referências para publicar', () => {
    const modelo = dados('MESA');
    const nota = randomUUID();
    const espaco = { superior: 0, inferior: 0 };
    const configuracao = { ...modelo.configuracao, composicao_padrao: {
      versao_formato: 1, cabecalho: [], corpo: [], rodape: [], ordem_notas: [nota], notas: { [nota]: { texto: 'Fonte' } },
      pagina: { papel: 'A4', orientacao: 'retrato', fonte: 'Noto Serif', tamanho_pt: 12,
        margens_cm: { esquerda: 2, direita: 2, superior: 2, inferior: 2 },
        espacamento_cm: { cabecalho: espaco, corpo: espaco, rodape: espaco } },
    } };
    const erro = 'Atribua todas as notas de rodapé no corpo do modelo antes de publicar.';
    expect(() => cadastros.criarModelo(ator, { ...modelo, configuracao, contexto_id: randomUUID(), publicar: true })).toThrow(erro);
    expect(() => cadastros.salvarModelo(ator, randomUUID(), { ...modelo, configuracao, revisao: 1 }, 'publicar')).toThrow(erro);
    cadastros.salvarModelo(ator, randomUUID(), { ...modelo, configuracao, revisao: 1 }, 'rascunho');
    expect(comando).toHaveBeenCalledTimes(1);
  });

  it('aceita uma ata com um cargo e aceita as regras de reunião e a configuração legada', () => {
    for (const modelo of [dados('CARGOS', [cargo]), dados('MESA'), dados('PRESENTES'), dados(undefined)]) {
      cadastros.criarModelo(ator, { ...modelo, contexto_id: randomUUID(), publicar: true });
    }
    expect(comando).toHaveBeenCalledTimes(4);
  });
});

describe('Signatários obrigatórios e facultativos', () => {
  const obrigatorio = randomUUID();
  const opcional = randomUUID();
  const presidente = randomUUID();
  const tesoureiro = randomUUID();
  const visitante = randomUUID();
  const contexto = {
    id: randomUUID(), igreja_id: randomUUID(), tipo: 'ORGAO',
    orgao_id: randomUUID(), orgao: { ativo: true, tipo: 'CONSELHO' },
  };
  const tx = {
    cargo_orgao: { findMany: jest.fn().mockResolvedValue([{ id: obrigatorio, nome: 'Presidente' }]) },
  } as unknown as Parameters<AtuacaoModeloService['conferirAssinaturas']>[0];
  const atuacao = new AtuacaoModeloService({} as ConstructorParameters<typeof AtuacaoModeloService>[0]);
  const regra = { criar: [obrigatorio], preparar: [], assinar: [obrigatorio], assinar_opcional: [opcional] };
  const arrolado = (pessoa_id: string, obrigatorio: boolean) => ({
    pessoa_id, papeis: ['PARTICIPANTE'], assina: true, obrigatorio, responsavel: false, fundamento: 'Atuação na reunião',
  });
  const entrada = (...arrolados: ReturnType<typeof arrolado>[]) => ({
    data_documento: '2026-12-03', reuniao_id: randomUUID(),
    conteudo: conteudoSchema.parse({ teor: 'Ata', campos: {}, anexos: [], arrolados }),
  });

  beforeEach(() => {
    jest.spyOn(atuacao, 'papeisPorPessoa').mockResolvedValue(new Map([
      [presidente, new Set([obrigatorio])],
      [tesoureiro, new Set([opcional])],
    ]));
  });

  it('permite tramitar a convocação com signatário obrigatório e responsável sem fundamento textual', async () => {
    const minuta = entrada({ ...arrolado(presidente, true), responsavel: true, fundamento: '' });
    const config = configuracaoSchema.parse({
      perfil: 'CORRESPONDENCIA', contexto: 'ORGAO', motivador: 'OPCIONAL', resolucoes: 'OPCIONAL',
      campos_obrigatorios: [], cargos_obrigatorios: [], papeis_obrigatorios: [], atuacao: regra,
    });
    expect(pendenciasConteudo(config, minuta.conteudo, null, 0)).toEqual([]);
    await expect(atuacao.conferirAssinaturas(tx, contexto, regra, minuta, config)).resolves.toBeUndefined();
  });

  it('confere os cargos obrigatórios sem exigir a inclusão do facultativo', async () => {
    await expect(atuacao.conferirAssinaturas(tx, contexto, regra, entrada(arrolado(presidente, true)))).resolves.toBeUndefined();
    await expect(atuacao.conferirAssinaturas(tx, contexto, regra, entrada(arrolado(tesoureiro, false)))).rejects.toThrow('Falta assinatura obrigatória do titular em exercício');
  });

  it('aceita o facultativo autorizado e rejeita a inclusão de quem não ocupa cargo habilitado', async () => {
    await expect(atuacao.conferirAssinaturas(tx, contexto, regra, entrada(arrolado(presidente, true), arrolado(tesoureiro, false)))).resolves.toBeUndefined();
    await expect(atuacao.conferirAssinaturas(tx, contexto, regra, entrada(arrolado(presidente, true), arrolado(visitante, true)))).rejects.toThrow('obrigatório sem habilitação');
    await expect(atuacao.conferirAssinaturas(tx, contexto, regra, entrada(arrolado(presidente, true), arrolado(visitante, false)))).rejects.toThrow('signatário facultativo sem cargo autorizado');
  });

  it('só aceita o substituto quando o titular está ausente da reunião', async () => {
    const pessoas = jest.fn().mockResolvedValue([{ pessoa_id: tesoureiro, papeis: ['PARTICIPANTE'] }]);
    const db = { ...tx, participante_reuniao: { findMany: pessoas } } as unknown as typeof tx;
    const politica = { ...regra, assinar_opcional: [], substituicao_assinatura: { titular: obrigatorio, substituto: opcional } };
    const minuta = entrada(arrolado(tesoureiro, true));
    await expect(atuacao.conferirAssinaturas(db, contexto, politica, minuta)).resolves.toBeUndefined();
    pessoas.mockResolvedValue([{ pessoa_id: presidente, papeis: ['PARTICIPANTE'] }, { pessoa_id: tesoureiro, papeis: ['PARTICIPANTE'] }]);
    await expect(atuacao.conferirAssinaturas(db, contexto, politica, minuta)).rejects.toThrow('Falta assinatura obrigatória do titular');
  });

  it('sugere o facultativo presente com a assinatura marcada como opcional', async () => {
    const config = configuracaoSchema.parse({
      perfil: 'GERAL', contexto: 'ORGAO', motivador: 'OPCIONAL', resolucoes: 'OPCIONAL',
      campos_obrigatorios: [], cargos_obrigatorios: [], papeis_obrigatorios: [], atuacao: regra,
    });
    const participantes = [presidente, tesoureiro, visitante].map(pessoa_id => ({ pessoa_id, presente: true, papeis: ['PARTICIPANTE'] }));
    const sugestoes = await atuacao.sugerirArrolados(tx, contexto, config, '2026-12-03', participantes);
    expect(sugestoes.map(({ assina, obrigatorio }) => [assina, obrigatorio])).toEqual([[true, true], [true, false], [false, false]]);
  });
});
