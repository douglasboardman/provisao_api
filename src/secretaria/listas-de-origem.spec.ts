import { randomUUID } from 'node:crypto';
import { pautaDasResolucoes } from './resolucoes';
import { prepararCampos } from './campos-documento';
import { valoresPaginaSchema } from './composicao-pagina';
import { descreverCampos } from './descritores-campos';
import { resolverOrigem } from './encadeamento';
import { configuracaoSchema, versaoSchema } from './secretaria.dto';

const igreja = randomUUID(), contexto = randomUUID(), campo = randomUUID(), fonte = randomUUID();
const modeloOrigem = randomUUID(), versaoOrigem = randomUUID();
const itens = [randomUUID(), randomUUID(), randomUUID()];
const reuniao = {
  id: randomUUID(), revisao: 1, participantes: [], dados: {},
  itens_pauta: itens.map((id, i) => ({ id, descricao: ['Mesmo nome', 'Outro assunto', 'Mesmo nome'][i] })),
} as unknown as NonNullable<Parameters<typeof prepararCampos>[4]['reuniao']>;
const modelo = (tipo: 'texto' | 'numero' | 'sim_nao' = 'texto') => configuracaoSchema.parse({
  perfil: 'GERAL', contexto: 'ORGAO', motivador: 'OPCIONAL', resolucoes: 'OPCIONAL',
  campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [],
  definicoes: { [campo]: { nome: 'Assuntos', multiplo: true, tipo, origem: 'manual' } },
});
const minuta = () => versaoSchema.parse({
  modelo_versao_id: randomUUID(), reuniao_id: reuniao.id, assunto: 'Ata', data_documento: '2026-12-04',
  conteudo: { teor: '', campos: {}, arrolados: [], anexos: [] },
});
type Tx = Parameters<typeof prepararCampos>[0];

describe('Contrato das listas de origem', () => {
  async function prepararPauta(previsto: boolean) {
    const config = modelo(), versao = minuta();
    config.definicoes![campo] = { ...config.definicoes![campo], origem: 'pauta_reuniao',
      mapeamento: { cadastro: 'reuniao', propriedade: 'itens_pauta', transformacao: 'descricoes_em_ordem' } };
    const preparar = () => prepararCampos({} as Tx, igreja, config, versao, { previsto, ata: !previsto, reuniao }, {}, null);
    const { pautasOriginais } = await preparar();
    const descritor = () => descreverCampos(config, versao.conteudo, null,
      { tipo: 'secretaria', ata: !previsto, listasOriginais: pautasOriginais })[campo];
    return { preparar, versao, config, descritor };
  }

  it('carrega a pauta da reunião agendada ao reabrir uma ata salva sem itens e sem horário de início', async () => {
    const { config, versao } = await prepararPauta(false);
    const agendada = {
      ...reuniao,
      dados: { situacao: 'AGENDADA', inicio: null },
      itens_pauta: reuniao.itens_pauta.slice(0, 2),
    };
    versao.conteudo.valores = valoresPaginaSchema.parse({
      [campo]: { ...versao.conteudo.valores![campo], valor: [], lista: { chaves: [], resumos: [] } },
    });
    const fontes = { previsto: false, ata: true, reuniao: agendada };
    const previa = await prepararCampos({} as Tx, igreja, config, versao, fontes, {}, null, structuredClone(versao));
    const descritor = descreverCampos(config, versao.conteudo, null, {
      tipo: 'secretaria',
      ata: true,
      listasOriginais: previa.pautasOriginais,
    })[campo];
    expect(previa.valores[campo]).toMatchObject({
      valor: ['Mesmo nome', 'Outro assunto'],
      lista: { chaves: itens.slice(0, 2) },
    });
    expect(descritor.itens_disponiveis).toEqual(agendada.itens_pauta.map((i) => ({ chave: i.id, valor: i.descricao })));
  });

  it('identifica os itens homônimos da pauta e preserva a origem e a ordem da seleção', async () => {
    const { versao, preparar, descritor, config } = await prepararPauta(false);
    expect(descritor().operacoes_lista).toEqual(['selecionar_itens']);
    expect(descritor().itens_disponiveis?.map(item => item.chave)).toEqual(itens);
    const valor = versao.conteudo.valores![campo];
    if (!('lista' in valor) || !valor.lista) throw new Error('Pauta sem referências');
    valor.lista.selecao = [itens[2], itens[0]];
    versao.conteudo.valores = valoresPaginaSchema.parse({ [campo]: { ...valor, valor: ['Enviado', 'Enviado'] } });
    const resultado = await preparar();
    expect(resultado.valores[campo]).toMatchObject({ valor: ['Mesmo nome', 'Mesmo nome'],
      lista: { chaves: itens, selecao: [itens[2], itens[0]] }, origem: { registro_id: reuniao.id, revisao: 1 } });
    expect(descreverCampos(config, versao.conteudo, null, { tipo: 'consulta' })[campo]).toMatchObject({ operacoes_lista: [] });
    expect(descreverCampos(config, versao.conteudo, null, { tipo: 'consulta' })[campo].itens_disponiveis).toBeUndefined();
  });

  it('rejeita seleção direta em convocação, com outra reunião ou revisão desatualizada', async () => {
    for (const caso of ['convocacao', 'reuniao', 'revisao']) {
      const { versao, preparar } = await prepararPauta(caso === 'convocacao');
      const valor = versao.conteudo.valores![campo];
      if (!('lista' in valor) || !valor.lista || valor.origem.tipo !== 'sistema') throw new Error('Pauta sem origem');
      valor.lista.selecao = [...itens];
      if (caso === 'reuniao') valor.origem.registro_id = randomUUID();
      if (caso === 'revisao') valor.origem.revisao = 2;
      await expect(preparar()).rejects.toThrow('Confira a reunião e a revisão');
    }
  });

  async function receber(tipo: 'texto' | 'numero' | 'sim_nao', valorFonte: unknown, pauta = false) {
    const config = modelo(tipo), versao = minuta();
    const origem = modelo(tipo);
    origem.definicoes = { [fonte]: { ...origem.definicoes![campo], ...(pauta && { origem: 'pauta_reuniao' }) } };
    config.antecedentes = [{ modelo_id: modeloOrigem, campos: { [campo]: fonte } }];
    versao.motivador_id = versaoOrigem;
    const tx = { documento_versao: { findFirst: async () => ({
      id: versaoOrigem, numero: 1, data_documento: new Date('2026-12-04'), numero_original: 'Convocação 1',
      reuniao_id: reuniao.id, documento: { restrito: false, estado: 'EXPEDIDO', versao_atual: 1 },
      modelo: { modelo_id: modeloOrigem, finalidade: 'CONVOCACAO', configuracao: origem },
      fonte_congelada: { reuniao }, conteudo: { valores: { [fonte]: valorFonte } },
    }) }, item_pauta_reuniao: { count: async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.filter(id => itens.some(chave => chave === id)).length } } as unknown as Tx;
    const resolver = () => resolverOrigem(tx, {} as Parameters<typeof resolverOrigem>[1],
      { igreja_id: igreja } as Parameters<typeof resolverOrigem>[2], contexto, false, config, versao, undefined, reuniao.id);
    return { config, versao, resolver };
  }

  it('usa a pauta designada e preserva a identidade da reunião também no campo recebido', async () => {
    const convocacao = await prepararPauta(true);
    const direto = convocacao.versao.conteudo.valores![campo];
    const { config, versao, resolver } = await receber('texto', direto, true);
    const copia = (await resolver()).copiados[campo];
    expect(copia.origem).toMatchObject({ tipo: 'documento_anterior', reuniao_pauta_id: reuniao.id });
    const pauta = reuniao.itens_pauta.map((item, ordem) => ({ ...item, ordem: ordem + 1 }));
    const elegiveis = () => pautaDasResolucoes(config, versao.conteudo, reuniao.id, pauta);
    versao.conteudo.valores = { [campo]: copia };
    expect(elegiveis()?.itens.map(i => i.id)).toEqual(itens);
    const outra = randomUUID();
    config.definicoes![outra] = convocacao.config.definicoes![campo];
    versao.conteudo.valores[outra] = direto;
    expect(elegiveis).toThrow('Escolha no modelo');
    config.campo_pauta_resolucoes = campo;
    expect(elegiveis()?.campo_id).toBe(campo);
    expect(pautaDasResolucoes(config, versao.conteudo, randomUUID(), pauta)?.itens).toEqual([]);
    delete versao.conteudo.valores[campo];
    expect(elegiveis()).toEqual({ campo_id: campo, itens: [] });
  });

  it('recebe a pauta expedida, conserva homônimos por ocorrência e só vincula uma identidade após conferência', async () => {
    const { versao, config, resolver } = await receber('texto', {
      tipo: 'texto', multiplo: true, valor: reuniao.itens_pauta.map(i => i.descricao), ajustado_manualmente: false,
      origem: { tipo: 'sistema', chave: 'pauta_reuniao', registro_id: reuniao.id },
    }, true);
    const copia = (await resolver()).copiados[campo];
    expect(copia).toMatchObject({ lista: { chaves: [0, itens[1], 2] } });
    const escolher = (id: string) => {
      versao.conteudo.valores = valoresPaginaSchema.parse({ [campo]: { ...copia, valor: ['Mesmo nome'],
        lista: { chaves: [0, itens[1], 2], selecao: [2], vinculos_pauta: [{ ocorrencia: 2, item_id: id }] } } });
    };
    escolher(randomUUID());
    await expect(resolver()).rejects.toThrow('associação dos itens');
    escolher(itens[2]);
    versao.conteudo.valores = (await resolver()).copiados;
    const pauta = reuniao.itens_pauta.map((item, i) => ({ ...item, ordem: i + 1 }));
    expect(pautaDasResolucoes(config, versao.conteudo, reuniao.id, pauta)?.itens)
      .toEqual([{ id: itens[2], ordem: 1, descricao: 'Mesmo nome' }]);
    const seguinte = await receber('texto', versao.conteudo.valores[campo]);
    expect((await seguinte.resolver()).copiados[campo]).toMatchObject({ lista: { chaves: [itens[2]] } });
  });

  it.each([
    ['numero', [4, 9, 0], 0],
    ['sim_nao', [true, true, false], false],
  ] as const)('preserva o tipo %s ao selecionar, desmarcar todos e restaurar', async (tipo, valores, ultimo) => {
    const { config, versao, resolver } = await receber(tipo, { tipo, multiplo: true, valor: valores,
      origem: { tipo: 'manual' }, ajustado_manualmente: true });
    const { originais, copiados } = await resolver();
    versao.conteudo.valores = copiados;
    const descritor = descreverCampos(config, versao.conteudo, versaoOrigem, { tipo: 'secretaria', listasOriginais: originais })[campo];
    expect(descritor.operacoes_lista).toEqual(['selecionar_itens', 'ajustar_redacao']);
    expect(descritor.itens_disponiveis?.[2]).toEqual({ chave: 2, valor: ultimo });
    const recebido = copiados[campo];
    if (!('lista' in recebido) || !recebido.lista) throw new Error('Cópia sem referências');
    recebido.lista.selecao = [2];
    versao.conteudo.valores = valoresPaginaSchema.parse({ [campo]: { ...recebido, valor: [valores[0]] } });
    expect((await resolver()).copiados[campo].valor).toEqual([ultimo]);
    recebido.lista.selecao = [];
    versao.conteudo.valores = valoresPaginaSchema.parse({ [campo]: { ...recebido, valor: [] } });
    expect((await resolver()).copiados[campo].valor).toEqual([]);
    delete recebido.lista.selecao;
    versao.conteudo.valores = copiados;
    expect((await resolver()).copiados[campo].valor).toEqual(valores);
    recebido.lista.selecao = [8];
    await expect(resolver()).rejects.toThrow('não está mais disponível');
    recebido.lista = { chaves: [0, 1, 8], selecao: [0] };
    await expect(resolver()).rejects.toThrow('não correspondem ao campo da versão de origem');
  });

  it('recupera a seleção salva e exige conferência quando um assunto escolhido desaparece', async () => {
    const { versao, config, preparar } = await prepararPauta(false);
    const original = versao.conteudo.valores![campo];
    if (!('lista' in original) || !original.lista) throw new Error('Pauta sem referências');
    original.lista.selecao = [itens[2], itens[0]];
    await preparar();
    const anterior = structuredClone(versao);
    delete versao.conteudo.valores;
    const atualizada = { ...reuniao, revisao: 2, itens_pauta: [
      { ...reuniao.itens_pauta[0], descricao: 'Abertura atualizada' },
      { ...reuniao.itens_pauta[1], descricao: 'Assunto não selecionado atualizado' },
      { ...reuniao.itens_pauta[2], id: randomUUID(), descricao: 'Novo assunto' },
    ] };
    const resolver = (simularSelecao: boolean) => prepararCampos({} as Tx, igreja, config, versao,
      { previsto: false, ata: true, reuniao: atualizada, simularSelecao }, {}, null, anterior);
    await expect(resolver(false)).rejects.toThrow('Revise os itens removidos');
    const previa = await resolver(true);
    expect(previa.alteracoes_listas[campo]).toEqual({ incluidos: ['Novo assunto'],
      alterados: ['Abertura atualizada', 'Assunto não selecionado atualizado'], removidos_selecionados: ['Mesmo nome'] });
    expect(previa.valores[campo]).toMatchObject({ valor: ['Abertura atualizada'], lista: { selecao: [itens[0]] } });
    expect((await resolver(false)).alteracoes_listas).toEqual({});
    versao.conteudo.valores = structuredClone(previa.pautasOriginais);
    expect((await resolver(false)).valores[campo].valor).toEqual(atualizada.itens_pauta.map(i => i.descricao));
  });

  it('conserva a seleção vazia e aplica a exigência do modelo', async () => {
    const { versao, config, preparar } = await prepararPauta(false);
    const original = versao.conteudo.valores![campo];
    if (!('lista' in original) || !original.lista) throw new Error('Pauta sem referências');
    original.lista.selecao = [];
    const vazia = await preparar();
    expect(vazia.valores[campo]).toMatchObject({ valor: [], lista: { selecao: [] } });
    expect(vazia.pendencias).toEqual([]);
    config.obrigatorios_biblioteca = [campo];
    expect((await preparar()).pendencias).toMatchObject([{ campo_id: campo, motivo: 'obrigatorio_vazio' }]);
  });

  it('encadeia só as ocorrências publicadas, com redação própria, acréscimos locais e IDs de domínio', async () => {
    const convocacao = await prepararPauta(true);
    const { versao, resolver } = await receber('texto', convocacao.versao.conteudo.valores![campo]);
    const copia = (await resolver()).copiados[campo];
    const local = 'local:' + randomUUID();
    versao.conteudo.valores = valoresPaginaSchema.parse({ [campo]: { ...copia,
      valor: ['Mesmo nome revisto', 'Assunto adicional', 'Texto enviado sem ajuste'],
      lista: { chaves: itens, selecao: [itens[2], local, itens[0]], editados: [itens[2]] }, ajustado_manualmente: true } });
    const publicada = (await resolver()).copiados[campo];
    expect(publicada.valor).toEqual(['Mesmo nome revisto', 'Assunto adicional', 'Mesmo nome']);
    const proxima = await receber('texto', publicada);
    expect((await proxima.resolver()).copiados[campo]).toMatchObject({ valor: publicada.valor,
      lista: { chaves: [itens[2], 1, itens[0]] }, ajustado_manualmente: false });
  });

  it('distingue edição livre, destinatários e classificação de comparecimento', () => {
    const config = modelo(), versao = minuta();
    const descrever = (fluxo: Parameters<typeof descreverCampos>[3]) => descreverCampos(config, versao.conteudo, null, fluxo)[campo];
    expect(descrever({ tipo: 'secretaria' }).operacoes_lista).toEqual(['editar_itens']);
    expect(descrever({ tipo: 'secretaria', destinatarios: campo }).operacoes_lista).toEqual(['editar_destinatarios']);
    config.listas_comparecentes = [{ id: campo, nome: 'Presentes' }];
    expect(descrever({ tipo: 'secretaria' }).operacoes_lista).toEqual(['classificar_comparecentes']);
    expect(descrever({ tipo: 'mesa', presencasAbertas: false, codigosEditaveis: [] }).operacoes_lista).toEqual([]);
  });

  it('rejeita chaves duplicadas, sem valor correspondente ou de procedência manual', () => {
    const origem = { tipo: 'documento_anterior', campo_id: fonte, versao_id: versaoOrigem };
    const campoRecebido = { tipo: 'numero', multiplo: true, origem, ajustado_manualmente: false, valor: [0] };
    for (const dados of [{ lista: { chaves: [0, 0] } }, { lista: { chaves: [] } },
      { lista: { chaves: [0], selecao: [1] } }, { origem: { tipo: 'manual' }, lista: { chaves: [0] } }]) {
      expect(valoresPaginaSchema.safeParse({ [campo]: { ...campoRecebido, ...dados } }).success).toBe(false);
    }
  });
});
