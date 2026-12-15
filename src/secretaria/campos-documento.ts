import { conferirRevisaoPauta, resumoItem, selecionarItens, type AlteracaoLista } from './listas-de-origem';
import { descreverCampos } from './descritores-campos';
import { avaliarExigencias } from './exigencias-campos';
import { valorListaComparecentes } from './comparecimento-ata';
import { mesaComRetratos } from './mesa-da-ata';
import { contextoPorExtenso } from './contexto-por-extenso';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { livro_atas } from '@prisma/client';
import { mesaVigente } from './mesa-assembleia';
import { textosDeliberacoes } from './deliberacoes';
import { numeroPorExtenso } from '../core/numero-por-extenso';
import { itensCampo, textoGrupo, ocorrencias, valoresPaginaSchema, type SelecaoDestinatarios, type ValoresPagina } from './composicao-pagina';
import { camposEndereco, localDoDocumento, type LocalDocumental } from './local-reuniao';
import { dataCivilNoFuso } from '../orgaos/relogio-igreja';
import { dataReuniaoPorExtenso, juntarDataReuniaoPorExtenso } from './data-reuniao';
import { horariosDaReuniao, horarioCivilPorExtenso } from './horario-reuniao';
import { configuracaoSchema, conteudoSchema, limparItemPauta, validar, type ConfiguracaoModelo, type VersaoInput } from './secretaria.dto';
import type { Tx } from './secretaria-base.service';
import type { SecretariaCadastrosService } from './secretaria-cadastros.service';

type Reuniao = Awaited<ReturnType<SecretariaCadastrosService['reuniao']>>;
type Fontes = {
  contexto?: { id: string; nome: string; sigla: string };
  reuniao?: Reuniao; livro?: livro_atas; previsto: boolean; ata?: boolean; planejamento?: string;
  secretarioLivro?: string; preparador?: string | null; convocante?: string | null; atualizar?: boolean;
  simularSelecao?: boolean;
  resolverDestinatarios?: (id: string, selecao: SelecaoDestinatarios) => Promise<string[]>;
};
type Retrato = { cadastro: string; origem_data?: 'prevista' | 'efetiva'; origem_local?: LocalDocumental['origem']; registro_id?: string; revisao?: number; atualizado_em?: string };

export function camposManuaisDaAta(configuracao: unknown, fonte: unknown) {
  const modelo = configuracaoSchema.safeParse(configuracao);
  if (!modelo.success) return [];
  const conteudo = conteudoSchema.safeParse(fonte);
  if (!conteudo.success) return [];
  const campos = new Map<string, { id: string; nome: string; valor: string }>();
  const descritores = descreverCampos(modelo.data, conteudo.data, conteudo.data.antecedente?.versao_id ?? null, { tipo: 'consulta' });
  for (const [id, descritor] of Object.entries(descritores)) {
    if (!descritor.redacao || !descritor.preenchido || !(descritor.no_texto || descritor.obrigatorio)) continue;
    const campo = modelo.data.definicoes![id];
    const valor = textoGrupo(itensCampo({ tipo: 'campo', campo_id: id, apresentacao: 'em_linha' }, conteudo.data.valores));
    if (valor) campos.set(id, { id, nome: campo.nome, valor });
  }
  const registro = conteudo.data.comparecimento;
  if (registro) for (const lista of [{ id: 'geral', nome: 'Lista geral de comparecentes' }, ...(modelo.data.listas_comparecentes ?? [])]) {
    const valor = textoGrupo((registro.listas[lista.id] ?? []).flatMap(id => registro.nomes?.[id] ?? []));
    if (valor) campos.set(lista.id, { ...lista, valor });
  }
  return [...campos.values()];
}

export async function prepararCampos(tx: Tx, igreja_id: string, config: ConfiguracaoModelo, v: VersaoInput,
  fontes: Fontes, copiados: ValoresPagina, numero: number | null, anterior?: { conteudo: unknown; modelo_versao_id: string | null; reuniao_id: string | null }) {
  const definicoes = config.definicoes ?? {};
  const valores = v.conteudo.valores ?? {};
  const usos = ocorrencias(v.conteudo.composicao);
  const usados = new Set(usos.map(uso => uso.campo_id));
  const obrigatorios = new Set(config.obrigatorios_biblioteca);
  if (Object.keys(valores).some(id => !definicoes[id]) || usos.some(c => !definicoes[c.campo_id] ||
    (!definicoes[c.campo_id].multiplo && (c.apresentacao !== 'individual' || c.indice)))) {
    throw new BadRequestException('Campo ou apresentação incompatível com a versão do modelo.');
  }
  const salvo = anterior?.conteudo as VersaoInput['conteudo'] | undefined;
  const salvos = anterior?.modelo_versao_id === v.modelo_versao_id ? salvo?.valores : undefined;
  v.conteudo.autores_origem = { preparador: fontes.preparador ?? salvo?.autores_origem?.preparador ?? null,
    convocante: salvo?.autores_origem?.convocante ?? fontes.convocante ?? null };
  const r = fontes.reuniao, l = fontes.livro;
  const dados = r?.dados as { data: string; inicio?: string; fim?: string; horario_previsto?: string; formato?: string; situacao?: string; local: string; participantes?: { pessoa_id: string }[] } | undefined;
  const efetivos = fontes.previsto ? undefined : v.conteudo.efetivos;
  const local = localDoDocumento(r, fontes.previsto, efetivos?.local);
  const endereco = local?.endereco;
  const inicioEfetivo = fontes.previsto ? undefined : efetivos?.inicio ?? dados?.inicio;
  const fimEfetivo = fontes.previsto ? undefined : efetivos?.fim ?? dados?.fim;
  const encerramento = fimEfetivo && Number.isFinite(Date.parse(fimEfetivo)) ? new Date(fimEfetivo) : undefined;
  const fuso = inicioEfetivo || encerramento ? await tx.configuracao_fuso_igreja.findUnique({ where: { igreja_id }, select: { fuso_iana: true } }) : null;
  const horarios = efetivos ? horariosDaReuniao(efetivos.inicio, efetivos.fim, fuso?.fuso_iana) : undefined;
  const diaEfetivo = inicioEfetivo ? dataCivilNoFuso(new Date(inicioEfetivo), fuso?.fuso_iana ?? 'UTC') : undefined;
  const diaExtenso = diaEfetivo ? dataReuniaoPorExtenso(new Date(diaEfetivo+'T00:00Z')) : undefined;
  const dataReuniaoExtenso = diaExtenso ?? (r?.data && dataReuniaoPorExtenso(r.data));
  const diaEncerramento = encerramento && dataCivilNoFuso(encerramento, fuso?.fuso_iana ?? 'UTC');
  const ordemNaSessao = new Map(dados?.participantes?.map((p, i) => [p.pessoa_id, i]));
  const pessoas = (r?.participantes.filter(p => p.presente) ?? []).sort((a, b) =>
    (ordemNaSessao.get(a.pessoa_id) ?? Infinity) - (ordemNaSessao.get(b.pessoa_id) ?? Infinity) ||
    a.pessoa_id.localeCompare(b.pessoa_id));
  const nome = (p: typeof pessoas[number]) => (p.retrato as {nome: string}).nome;
  const registro = v.conteudo.comparecimento;
  const nomesPresentes = registro ? new Map([...new Set(Object.values(registro.listas).flat())].map(id => [id, registro.nomes?.[id]]))
    : new Map(pessoas.map(p => [p.pessoa_id, nome(p)]));
  const emSessao = !dados?.situacao || ['EM_ANDAMENTO', 'ENCERRADA'].includes(dados.situacao) || !!efetivos?.inicio;
  const mesaFormal = r?.instalacao_formal && Object.values(definicoes).some(d => ['nome_presidente_mesa','nome_secretario_mesa'].includes(d.origem))
    ? await mesaVigente(tx, r) : null;
  function mesa(papel: 'PRESIDENTE' | 'SECRETARIO') {
    if (r?.instalacao_formal) return papel === 'PRESIDENTE' ? mesaFormal?.presidente_nome : mesaFormal?.secretario_nome;
    if (!emSessao && v.conteudo.mesa_ata?.[papel] === undefined) return null;
    const candidatos = mesaComRetratos(r?.participantes ?? [], v.conteudo).filter(p => p.presente && p.papeis.includes(papel));
    return candidatos.length === 1 ? (candidatos[0].retrato as { nome: string }).nome : null;
  }
  const pautaDisponivel = fontes.previsto || emSessao || (fontes.ata && dados?.situacao === 'AGENDADA');
  const pauta = (pautaDisponivel ? (r?.itens_pauta ?? []) : [])
    .map((item) => ({ id: item.id, descricao: limparItemPauta(item.descricao) }))
    .filter((item) => item.descricao);
  const valoresFonte: Record<string, unknown> = {
    'contexto.nome': fontes.contexto?.nome, 'contexto.sigla': fontes.contexto?.sigla,
    'documento.assunto': v.assunto, 'documento.data_documento': v.data_documento,
    'documento.numero': numero, 'documento.numero.por_extenso': numero === null ? null : numeroPorExtenso(numero),
    'reuniao.data': dados?.data, 'reuniao.data.dia_por_extenso': diaExtenso?.dia_reuniao_por_extenso ?? r?.dia_reuniao_por_extenso,
    'reuniao.data.mes_por_extenso': diaExtenso?.mes_reuniao_por_extenso ?? r?.mes_reuniao_por_extenso, 'reuniao.data.ano_por_extenso': diaExtenso?.ano_reuniao_por_extenso ?? r?.ano_reuniao_por_extenso,
    'reuniao.data.por_extenso': dataReuniaoExtenso && juntarDataReuniaoPorExtenso(dataReuniaoExtenso),
    'reuniao.horario_previsto': dados?.horario_previsto, 'reuniao.horario_previsto.hora_por_extenso': horarioCivilPorExtenso(dados?.horario_previsto),
    'reuniao.inicio.hora_local': horarios?.horario_inicio_reuniao ?? r?.horario_inicio_reuniao, 'reuniao.inicio.hora_local_extenso': horarios?.horario_inicio_reuniao_por_extenso ?? r?.horario_inicio_reuniao_por_extenso,
    'reuniao.fim.hora_local': horarios?.horario_encerramento_reuniao ?? r?.horario_encerramento_reuniao, 'reuniao.fim.hora_local_extenso': horarios?.horario_encerramento_reuniao_por_extenso ?? r?.horario_encerramento_reuniao_por_extenso,
    'reuniao.fim.data_local': diaEncerramento,
    'reuniao.fim.data_local_por_extenso': diaEncerramento && juntarDataReuniaoPorExtenso(dataReuniaoPorExtenso(new Date(diaEncerramento+'T00:00Z'))),
    'reuniao.local': local?.nome,
    'reuniao.local_previsto': r?.local_previsto?.nome,
    'reuniao.formato': dados?.formato,
    'reuniao.participantes.nomes_presentes': [...nomesPresentes.values()].filter(Boolean),
    'mesa.presidente_mesa.nome': mesa('PRESIDENTE'), 'mesa.secretario_mesa.nome': mesa('SECRETARIO'),
    'livro.numero': l?.numero, 'livro.titular': l?.titular, 'livro.serie': l?.serie,
    'livro.capacidade_folhas': l?.capacidade_folhas, 'livro.modalidade': l && { ELETRONICO: 'Eletrônico', PARA_ENCADERNACAO: 'Para encadernação', FISICO_DIGITALIZADO: 'Físico digitalizado' }[l.modalidade],
    'pessoa.redator_ata.nome': v.conteudo.redator_ata?.nome,
  };
  for (const k of camposEndereco) valoresFonte['reuniao.local.'+k] = endereco?.[k] || null;
  const definidas = Object.values(definicoes);
  const igreja = definidas.some(d => d.origem === 'igreja' || d.origem === 'contexto_por_extenso') ? await tx.igreja.findUniqueOrThrow({
    where: { id: igreja_id }, select: { nome: true, updated_at: true },
  }) : undefined;
  if (fontes.contexto && igreja) valoresFonte['contexto.nome.por_extenso'] = contextoPorExtenso(fontes.contexto.nome, igreja.nome);
  valoresFonte['igreja.nome'] = igreja?.nome;
  const autores = v.conteudo.autores_origem;
  const pessoasPorPapel: Record<string, string | null | undefined> = {
    nome_secretario_livro: fontes.secretarioLivro, redator_ata: v.conteudo.redator_ata?.pessoa_id, nome_convocante: autores.convocante, nome_preparador: autores.preparador,
  };
  const ids = definidas.map(d => pessoasPorPapel[d.origem]).filter((id): id is string => !!id);
  for (const id of new Set([...usados, ...obrigatorios])) {
    const valor = valores[id];
    if (definicoes[id]?.tipo === 'pessoa' && valor?.tipo === 'pessoa' && valor.origem.tipo === 'manual' && valor.origem.pessoa_id)
      ids.push(valor.origem.pessoa_id);
  }
  const decisoes = (v.resolucoes ?? []).filter(r => !r.referencia_texto_id);
  const posicionaDecisoes = definidas.some(d => d.origem === 'deliberacoes_reuniao');
  const registros = ids.length ? await tx.pessoas.findMany({
    where: { igreja_id, id: { in: ids } }, select: { id: true, nome_completo: true, updated_at: true },
  }) : [];
  const pessoasPorId = new Map(registros.map(p => [p.id, p]));
  if (posicionaDecisoes) valoresFonte['documento.resolucoes'] = textosDeliberacoes(decisoes);
  valoresFonte['pessoa.secretario_livro.nome'] = pessoasPorId.get(fontes.secretarioLivro ?? '')?.nome_completo;
  for (const papel of ['convocante','preparador'] as const)
    valoresFonte['pessoa.'+papel+'.nome'] = pessoasPorId.get(autores[papel] ?? '')?.nome_completo;
  if (v.conteudo.redator_ata && definidas.some(d => d.origem === 'redator_ata')) {
    const redator = pessoasPorId.get(v.conteudo.redator_ata.pessoa_id);
    valoresFonte['pessoa.redator_ata.nome'] = redator?.nome_completo;
    v.conteudo.redator_ata.nome = redator?.nome_completo;
  }
  const saida: Record<string, unknown> = {};
  const pautasOriginais: ValoresPagina = {};
  const alteracoes_listas: Record<string, AlteracaoLista> = {};
  const mesmaFonte = anterior?.modelo_versao_id === v.modelo_versao_id && anterior.reuniao_id === v.reuniao_id;
  if (anterior && !mesmaFonte && !v.confirmar_troca_origem && Object.values(salvo?.valores ?? {}).some(
    c => c.origem.tipo === 'sistema' && 'lista' in c && c.lista?.selecao !== undefined))
    throw new ConflictException('Confirme a troca da origem para substituir a seleção de itens da pauta.');

  for (const [id,d] of Object.entries(definicoes)) {
    if (d.manual_do_modelo && !usados.has(id) && !obrigatorios.has(id)) continue;
    if (config.listas_comparecentes?.some(l => l.id === id)) {
      saida[id] = valorListaComparecentes(registro, id);
      continue;
    }
    if (copiados[id]) { saida[id] = copiados[id]; continue; }
    const informado = valores[id];
    const entrada = mesmaFonte && d.origem === 'pauta_reuniao' && !(informado && 'lista' in informado && informado.lista)
      ? salvos?.[id] ?? informado : informado;
    const lista = entrada && 'lista' in entrada ? entrada.lista : undefined;
    if (lista && d.origem !== 'pauta_reuniao')
      throw new BadRequestException('Este campo não admite seleção de itens da fonte.');
    if (d.origem === 'manual') {
      const valor = valores[id];
      if (!valor) continue;
      if (valor.tipo !== d.tipo || valor.multiplo !== d.multiplo || valor.origem.tipo !== 'manual') throw new BadRequestException('Valor incompatível com o campo ' + d.nome + '.');
      if ('destinatarios' in valor.origem) {
        if (!fontes.resolverDestinatarios) throw new BadRequestException('Seleção de destinatários indisponível.');
        const nomes = await fontes.resolverDestinatarios(id, valor.origem.destinatarios);
        saida[id] = { ...valor, valor: nomes, ajustado_manualmente: true };
        continue;
      }
      if ((valor.tipo === 'pessoa' || valor.tipo === 'pessoa_presente') && valor.origem.pessoa_id) {
        const pessoa = valor.origem.pessoa_id;
        const nomeSelecionado = valor.tipo === 'pessoa_presente' ? nomesPresentes.get(pessoa) : pessoasPorId.get(pessoa)?.nome_completo;
        if (!nomeSelecionado) throw new BadRequestException('Seleção inválida para o campo ' + d.nome + '.');
        saida[id] = { ...valor, valor: nomeSelecionado, ajustado_manualmente: true };
        continue;
      }
      saida[id] = { ...valor, ajustado_manualmente: true };
      continue;
    }
    const mapa = d.mapeamento;
    if (!mapa) throw new BadRequestException('Origem indisponível para o campo ' + d.nome + '.');
    const origem: Retrato = { cadastro: mapa.cadastro };
    if (['reuniao','mesa'].includes(mapa.cadastro) && r) Object.assign(origem, {registro_id: r.id, revisao: r.revisao});
    const localDaFonte = mapa.propriedade === 'local_previsto' ? r?.local_previsto
      : mapa.propriedade === 'local' || mapa.propriedade.startsWith('local.') ? local : undefined;
    if (mapa.cadastro === 'reuniao' && localDaFonte) {
      origem.origem_local = localDaFonte.origem;
      if (localDaFonte.origem === 'cadastro_previsto') Object.assign(origem, { cadastro: 'local_reuniao', registro_id: localDaFonte.registro_id, revisao: localDaFonte.revisao });
    }
    if (mapa.cadastro === 'reuniao' && mapa.propriedade === 'data' && r) origem.origem_data = diaEfetivo && mapa.transformacao ? 'efetiva' : 'prevista';
    if (mapa.cadastro === 'reuniao' && mapa.propriedade === 'fim' && diaEncerramento &&
      (mapa.transformacao === 'data_local' || mapa.transformacao === 'data_local_por_extenso')) origem.origem_data = 'efetiva';
    if (mapa.cadastro === 'livro' && l) Object.assign(origem, {registro_id: l.id, revisao: l.revisao});
    if (mapa.cadastro === 'contexto') origem.registro_id = fontes.contexto?.id;
    if (mapa.cadastro === 'igreja') Object.assign(origem, { registro_id: igreja_id, atualizado_em: igreja?.updated_at.toISOString() });
    if (mapa.cadastro === 'pessoa') {
      origem.registro_id = pessoasPorPapel[d.origem] ?? undefined;
      origem.atualizado_em = pessoasPorId.get(origem.registro_id ?? '')?.updated_at.toISOString();
    }
    const chave = [mapa.cadastro, mapa.propriedade, mapa.transformacao].filter(Boolean).join('.');
    const valorAtual = valoresFonte[chave];
    if (d.origem === 'pauta_reuniao' && r) {
      let selecao = lista?.selecao;
      const dadosOrigem = entrada?.origem;
      if (lista && (entrada?.tipo !== d.tipo || !entrada.multiplo || dadosOrigem?.tipo !== 'sistema' || dadosOrigem.chave !== d.origem ||
        dadosOrigem.registro_id !== r.id || !dadosOrigem.revisao || dadosOrigem.revisao > r.revisao ||
        (selecao && (!fontes.ata || dadosOrigem.campo_id !== id))))
        throw new BadRequestException('Confira a reunião e a revisão da pauta selecionada.');
      const valoresPauta = pauta.map(item => item.descricao);
      const chaves = pauta.map(item => item.id);
      const resumos = valoresPauta.map(resumoItem);
      if (lista && entrada?.multiplo && dadosOrigem?.tipo === 'sistema' && dadosOrigem.revisao !== r.revisao) {
        const mudancas = conferirRevisaoPauta(lista, entrada.valor, pauta, resumos);
        if (mudancas.incluidos.length || mudancas.alterados.length || mudancas.removidos_selecionados.length)
          alteracoes_listas[id] = mudancas;
        if (mudancas.removidos_selecionados.length) {
          if (!fontes.simularSelecao) throw new ConflictException('Revise os itens removidos da pauta antes de salvar ou encaminhar a ata.');
          const disponiveis = new Set<string | number>(chaves);
          selecao = selecao?.filter(chave => disponiveis.has(chave));
        }
      }
      const original = { tipo: 'texto', multiplo: true, origem: { tipo: 'sistema', chave: d.origem, ...origem, campo_id: id },
        ajustado_manualmente: false, valor: valoresPauta, lista: { chaves, resumos } } as const;
      pautasOriginais[id] = original;
      const projetado = selecionarItens(valoresPauta, chaves, selecao);
      saida[id] = { ...original, valor: projetado.valor, lista: { ...projetado.lista, resumos } };
      continue;
    }
    if (lista?.selecao) throw new BadRequestException('Selecione a reunião de origem da pauta.');
    saida[id] = { tipo: d.tipo, multiplo: d.multiplo, valor: valorAtual ?? (d.multiplo ? [] : null),
      origem: { tipo: 'sistema', chave: d.origem, ...(mapa.cadastro !== 'documento' && origem) }, ajustado_manualmente: false };
  }
  if (definidas.length) v.conteudo.valores = validar(valoresPaginaSchema, saida);
  if (fontes.planejamento) v.conteudo.planejamento_origem = fontes.atualizar || !salvo?.planejamento_origem ? fontes.planejamento : salvo.planejamento_origem;
  else delete v.conteudo.planejamento_origem;
  const valoresResolvidos = v.conteudo.valores ?? {};
  const apresentacoes = usos.map(({ campo_id, apresentacao, indice }) => ({ campo_id, apresentacao, indice }));
  const desapareceram = new Set(usos.filter(uso => salvos?.[uso.campo_id] &&
    !itensCampo(uso, valoresResolvidos).length && itensCampo(uso, salvos).length).map(uso => uso.campo_id));
  const pendencias = avaliarExigencias(config, v.conteudo, !!fontes.ata, numero === null);
  for (const id of desapareceram) {
    const campo = definicoes[id];
    const valor = valoresResolvidos[id];
    if (valor && 'lista' in valor && valor.lista?.selecao !== undefined) continue;
    if (campo.origem !== 'manual' && !pendencias.some(p => p.campo_id === id)) {
      pendencias.push({ campo_id: id, motivo: 'valor_indisponivel', destino: 'valor-' + id, mensagem: 'Valor indisponível: ' + campo.nome + '.' });
    }
  }
  return { pautasOriginais, alteracoes_listas, valores: valoresResolvidos, apresentacoes, pendencias, data_efetiva_reuniao: diaEfetivo };
}
