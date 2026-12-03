import { contextoPorExtenso } from './contexto-por-extenso';
import { BadRequestException } from '@nestjs/common';
import type { livro_atas } from '@prisma/client';
import { mesaVigente } from './mesa-assembleia';
import { textosDeliberacoes } from './deliberacoes';
import { numeroPorExtenso } from '../core/numero-por-extenso';
import { itensCampo, ocorrencias, valoresPaginaSchema, type ValoresPagina } from './composicao-pagina';
import { camposEndereco, localDeclarado, type LocalDocumental } from './local-reuniao';
import { dataCivilNoFuso } from '../orgaos/relogio-igreja';
import { dataReuniaoPorExtenso } from './data-reuniao';
import { horariosDaReuniao, horarioCivilPorExtenso } from './horario-reuniao';
import { validar, type ConfiguracaoModelo, type VersaoInput } from './secretaria.dto';
import type { Tx } from './secretaria-base.service';
import type { SecretariaCadastrosService } from './secretaria-cadastros.service';

type Reuniao = Awaited<ReturnType<SecretariaCadastrosService['reuniao']>>;
type Fontes = {
  contexto?: { id: string; nome: string; sigla: string };
  reuniao?: Reuniao; livro?: livro_atas; previsto: boolean; planejamento?: string;
  secretarioLivro?: string; preparador?: string | null; convocante?: string | null; atualizar?: boolean;
};
type Retrato = { cadastro: string; origem_data?: 'prevista' | 'efetiva'; origem_local?: LocalDocumental['origem']; registro_id?: string; revisao?: number; atualizado_em?: string };

export async function prepararCampos(tx: Tx, igreja_id: string, config: ConfiguracaoModelo, v: VersaoInput,
  fontes: Fontes, copiados: ValoresPagina, numero: number | null, anterior?: { conteudo: unknown; modelo_versao_id: string | null; reuniao_id: string | null }) {
  const definicoes = config.definicoes ?? {};
  const valores = v.conteudo.valores ?? {};
  v.conteudo.regra_resolucao = 1;
  const usos = ocorrencias(v.conteudo.composicao);
  if (Object.keys(valores).some(id => !definicoes[id]) || usos.some(c => !definicoes[c.campo_id] ||
    (!definicoes[c.campo_id].multiplo && (c.apresentacao !== 'individual' || c.indice)))) {
    throw new BadRequestException('Campo ou apresentação incompatível com a versão do modelo.');
  }
  const salvo = anterior?.conteudo as VersaoInput['conteudo'] | undefined;
  const salvos = anterior?.modelo_versao_id === v.modelo_versao_id ? salvo?.valores : undefined;
  v.conteudo.autores_origem = { preparador: fontes.preparador ?? salvo?.autores_origem?.preparador ?? null,
    convocante: salvo?.autores_origem?.convocante ?? fontes.convocante ?? null };
  const r = fontes.reuniao, l = fontes.livro;
  const dados = r?.dados as { data: string; inicio?: string; horario_previsto?: string; situacao?: string; local: string; participantes?: { pessoa_id: string }[] } | undefined;
  const efetivos = fontes.previsto ? undefined : v.conteudo.efetivos;
  const local = fontes.previsto ? r?.local_previsto : localDeclarado(efetivos?.local, r?.local_da_sessao ?? null);
  const endereco = local?.endereco;
  const inicioEfetivo = fontes.previsto ? undefined : efetivos?.inicio ?? dados?.inicio;
  const fuso = inicioEfetivo || efetivos?.fim ? await tx.configuracao_fuso_igreja.findUnique({ where: { igreja_id }, select: { fuso_iana: true } }) : null;
  const horarios = efetivos ? horariosDaReuniao(efetivos.inicio, efetivos.fim, fuso?.fuso_iana) : undefined;
  const diaEfetivo = inicioEfetivo ? dataCivilNoFuso(new Date(inicioEfetivo), fuso?.fuso_iana ?? 'UTC') : undefined;
  const diaExtenso = diaEfetivo ? dataReuniaoPorExtenso(new Date(diaEfetivo+'T00:00Z')) : undefined;
  const ordemNaSessao = new Map(dados?.participantes?.map((p, i) => [p.pessoa_id, i]));
  const pessoas = (r?.participantes.filter(p => p.presente) ?? []).sort((a, b) =>
    (ordemNaSessao.get(a.pessoa_id) ?? Infinity) - (ordemNaSessao.get(b.pessoa_id) ?? Infinity) ||
    a.pessoa_id.localeCompare(b.pessoa_id));
  const nome = (p: typeof pessoas[number]) => (p.retrato as {nome: string}).nome;
  const emSessao = !dados?.situacao || ['EM_ANDAMENTO', 'ENCERRADA'].includes(dados.situacao) || !!efetivos?.inicio;
  const mesaFormal = r?.instalacao_formal && Object.values(definicoes).some(d => ['nome_presidente_mesa','nome_secretario_mesa'].includes(d.origem))
    ? await mesaVigente(tx, r) : null;
  function mesa(papel: string) {
    if (r?.instalacao_formal) return papel === 'PRESIDENTE' ? mesaFormal?.presidente_nome : mesaFormal?.secretario_nome;
    if (!emSessao) return null;
    const candidatos = pessoas.filter(p => p.papeis.includes(papel));
    return candidatos.length === 1 ? nome(candidatos[0]) : null;
  }
  const valoresFonte: Record<string, unknown> = {
    'contexto.nome': fontes.contexto?.nome, 'contexto.sigla': fontes.contexto?.sigla,
    'documento.assunto': v.assunto, 'documento.data_documento': v.data_documento,
    'documento.numero': numero, 'documento.numero.por_extenso': numero === null ? null : numeroPorExtenso(numero),
    'reuniao.data': dados?.data, 'reuniao.data.dia_por_extenso': diaExtenso?.dia_reuniao_por_extenso ?? r?.dia_reuniao_por_extenso,
    'reuniao.data.mes_por_extenso': diaExtenso?.mes_reuniao_por_extenso ?? r?.mes_reuniao_por_extenso, 'reuniao.data.ano_por_extenso': diaExtenso?.ano_reuniao_por_extenso ?? r?.ano_reuniao_por_extenso,
    'reuniao.horario_previsto': dados?.horario_previsto, 'reuniao.horario_previsto.hora_por_extenso': horarioCivilPorExtenso(dados?.horario_previsto),
    'reuniao.inicio.hora_local': horarios?.horario_inicio_reuniao ?? r?.horario_inicio_reuniao, 'reuniao.inicio.hora_local_extenso': horarios?.horario_inicio_reuniao_por_extenso ?? r?.horario_inicio_reuniao_por_extenso,
    'reuniao.fim.hora_local': horarios?.horario_encerramento_reuniao ?? r?.horario_encerramento_reuniao, 'reuniao.fim.hora_local_extenso': horarios?.horario_encerramento_reuniao_por_extenso ?? r?.horario_encerramento_reuniao_por_extenso,
    'reuniao.local': local?.nome,
    'reuniao.itens_pauta.descricoes_em_ordem': (fontes.previsto || emSessao) ? r?.itens_pauta.map(i => i.descricao) ?? [] : [],
    'reuniao.participantes.nomes_presentes': pessoas.map(nome),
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
  const decisoes = v.resolucoes ?? [];
  const posicionaDecisoes = definidas.some(d => d.origem === 'deliberacoes_reuniao');
  if (posicionaDecisoes) ids.push(...new Set(decisoes.flatMap(r => [...r.proponentes_pessoas_ids, ...r.dissidentes_pessoas_ids])));
  const registros = ids.length ? await tx.pessoas.findMany({
    where: { igreja_id, id: { in: ids } }, select: { id: true, nome_completo: true, updated_at: true },
  }) : [];
  const pessoasPorId = new Map(registros.map(p => [p.id, p]));
  if (posicionaDecisoes) valoresFonte['documento.resolucoes'] = textosDeliberacoes(decisoes, id => pessoasPorId.get(id)!.nome_completo);
  valoresFonte['pessoa.secretario_livro.nome'] = pessoasPorId.get(fontes.secretarioLivro ?? '')?.nome_completo;
  for (const papel of ['convocante','preparador'] as const)
    valoresFonte['pessoa.'+papel+'.nome'] = pessoasPorId.get(autores[papel] ?? '')?.nome_completo;
  if (v.conteudo.redator_ata && definidas.some(d => d.origem === 'redator_ata')) {
    const redator = pessoasPorId.get(v.conteudo.redator_ata.pessoa_id);
    valoresFonte['pessoa.redator_ata.nome'] = redator?.nome_completo;
    v.conteudo.redator_ata.nome = redator?.nome_completo;
  }
  const semMapa = definidas.filter(d => !d.mapeamento && d.origem !== 'manual').map(d => d.origem);
  const legados = semMapa.length ? await tx.origem_campo_secretaria.findMany({ where: { chave: { in: semMapa } } }) : [];
  const saida: Record<string, unknown> = {};
  for (const [id,d] of Object.entries(definicoes)) {
    if (copiados[id]) { saida[id] = copiados[id]; continue; }
    if (d.origem === 'manual') {
      const valor = valores[id];
      if (!valor) continue;
      if (valor.tipo !== d.tipo || valor.multiplo !== d.multiplo || valor.origem.tipo !== 'manual') throw new BadRequestException('Valor incompatível com o campo ' + d.nome + '.');
      saida[id] = { ...valor, ajustado_manualmente: true };
      continue;
    }
    const mapa = d.mapeamento ?? legados.find(m => m.chave === d.origem);
    if (!mapa) throw new BadRequestException('Origem indisponível para o campo ' + d.nome + '.');
    const origem: Retrato = { cadastro: mapa.cadastro };
    if (['reuniao','mesa'].includes(mapa.cadastro) && r) Object.assign(origem, {registro_id: r.id, revisao: r.revisao});
    if (mapa.cadastro === 'reuniao' && (mapa.propriedade === 'local' || mapa.propriedade.startsWith('local.')) && local) {
      origem.origem_local = local.origem;
      if (local.origem === 'cadastro_previsto') Object.assign(origem, { cadastro: 'local_reuniao', registro_id: local.registro_id, revisao: local.revisao });
    }
    if (mapa.cadastro === 'reuniao' && mapa.propriedade === 'data' && r) origem.origem_data = diaEfetivo && mapa.transformacao ? 'efetiva' : 'prevista';
    if (mapa.cadastro === 'livro' && l) Object.assign(origem, {registro_id: l.id, revisao: l.revisao});
    if (mapa.cadastro === 'contexto') origem.registro_id = fontes.contexto?.id;
    if (mapa.cadastro === 'igreja') Object.assign(origem, { registro_id: igreja_id, atualizado_em: igreja?.updated_at.toISOString() });
    if (mapa.cadastro === 'pessoa') {
      origem.registro_id = pessoasPorPapel[d.origem] ?? undefined;
      origem.atualizado_em = pessoasPorId.get(origem.registro_id ?? '')?.updated_at.toISOString();
    }
    const chave = [mapa.cadastro, mapa.propriedade, mapa.transformacao].filter(Boolean).join('.');
    const valorAtual = valoresFonte[chave];
    const anterior = salvos?.[id];
    if (valorAtual == null && !origem.registro_id && anterior?.origem.tipo === 'sistema' &&
      !anterior.origem.registro_id && anterior.origem.chave === d.origem &&
      (!salvo?.regra_resolucao || anterior.origem.cadastro === 'legado') &&
      itensCampo({ tipo: 'campo', campo_id: id, apresentacao: 'em_linha' }, salvos ?? {}).length) {
      // A versão antiga tinha um valor sem vínculo verificável. Preserva-se sua redação.
      saida[id] = { ...anterior, origem: { tipo: 'sistema', chave: d.origem, cadastro: 'legado' } };
      continue;
    }
    saida[id] = { tipo: d.tipo, multiplo: d.multiplo, valor: valorAtual ?? (d.multiplo ? [] : null),
      origem: { tipo: 'sistema', chave: d.origem, ...(mapa.cadastro !== 'documento' && origem) }, ajustado_manualmente: false };
  }
  if (definidas.length) v.conteudo.valores = validar(valoresPaginaSchema, saida);
  if (fontes.planejamento) v.conteudo.planejamento_origem = fontes.atualizar || !salvo?.planejamento_origem ? fontes.planejamento : salvo.planejamento_origem;
  else delete v.conteudo.planejamento_origem;
  const valoresResolvidos = v.conteudo.valores ?? {};
  const apresentacoes = usos.map(({ campo_id, apresentacao, indice }) => ({ campo_id, apresentacao, indice }));
  const obrigatorios = new Set(config.obrigatorios_biblioteca);
  const desapareceram = new Set(usos.filter(uso => salvos?.[uso.campo_id] &&
    !itensCampo(uso, valoresResolvidos).length && itensCampo(uso, salvos).length).map(uso => uso.campo_id));
  const pendencias: { campo_id: string; motivo: 'obrigatorio_vazio' | 'valor_indisponivel' }[] = [];
  for (const [id, definicao] of Object.entries(definicoes)) {
    const grupo = { tipo: 'campo', campo_id: id, apresentacao: 'em_linha' } as const;
    if (obrigatorios.has(id) && !itensCampo(grupo, valoresResolvidos).length) {
      pendencias.push({ campo_id: id, motivo: 'obrigatorio_vazio' });
    } else if (definicao.origem !== 'manual' && desapareceram.has(id)) {
      pendencias.push({ campo_id: id, motivo: 'valor_indisponivel' });
    }
  }
  return { valores: valoresResolvidos, apresentacoes, pendencias, data_efetiva_reuniao: diaEfetivo };
}
