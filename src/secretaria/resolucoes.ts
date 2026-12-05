import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Tx } from './secretaria-base.service';
import type { ConfiguracaoModelo, ReuniaoInput, VersaoInput } from './secretaria.dto';
import { resultadosResolucao, type ResolucaoInput } from './resolucoes.dto';
import { referenciasResolucoes } from './composicao-pagina';

const pessoaSelect = { pessoa_id: true, retrato: true, papeis: true } satisfies Prisma.arrolado_documentoSelect;
export const incluirResolucao = {
  proponentes: { select: { arrolado: { select: pessoaSelect } } },
  dissidentes: { select: { arrolado: { select: pessoaSelect } } },
} satisfies Prisma.resolucaoInclude;
export const incluirResolucoes = {
  orderBy: { ordem: 'asc' },
  include: incluirResolucao,
} satisfies Prisma.documento_versao$resolucoesArgs;
type Resolucao = Prisma.resolucaoGetPayload<{ include: typeof incluirResolucao }>;

export function entradaResolucoes(resolucoes: Resolucao[]): ResolucaoInput[] {
  return resolucoes.map((r) => ({
    id: r.id,
    item_pauta_id: r.item_pauta_id,
    ...(r.referencia_texto_id && { referencia_texto_id: r.referencia_texto_id }),
    ordem: r.ordem,
    assunto: r.assunto,
    texto_proposta: r.texto_proposta,
    texto_deliberado: r.texto_deliberado,
    resultado: r.resultado,
    eficaz: r.eficaz,
    data_efeito: r.data_efeito?.toISOString().slice(0, 10) ?? null,
    votacao_secreta: r.votacao_secreta,
    apuracao: r.apuracao as ResolucaoInput['apuracao'],
    proponentes_pessoas_ids: r.proponentes.map((p) => p.arrolado.pessoa_id),
    dissidentes_pessoas_ids: r.dissidentes.map((p) => p.arrolado.pessoa_id),
  }));
}

type ItemPauta = { id: string; descricao: string; ordem: number };

export function pautaDasResolucoes(config: ConfiguracaoModelo, conteudo: VersaoInput['conteudo'], reuniao: string | null | undefined, pauta: ItemPauta[]) {
  if (!reuniao || config.resolucoes === 'NAO_PERMITE') return null;
  const candidatas = Object.entries(conteudo.valores ?? {}).filter(([id, v]) => {
    const campo = config.definicoes?.[id];
    if (!campo?.multiplo || !v.multiplo) return false;
    if (v.origem.tipo === 'sistema') return campo.origem === 'pauta_reuniao' && v.origem.chave === 'pauta_reuniao';
    return v.origem.tipo === 'documento_anterior' && !!v.origem.reuniao_pauta_id;
  });
  if (!config.campo_pauta_resolucoes && candidatas.length > 1)
    throw new BadRequestException('Escolha no modelo o campo de pauta das resoluções.');
  const campo = config.campo_pauta_resolucoes ? candidatas.find(([id]) => id === config.campo_pauta_resolucoes) : candidatas[0];
  if (!campo) {
    const definido = config.campo_pauta_resolucoes ?? (config.campos_pauta?.length === 1 ? config.campos_pauta[0] : undefined);
    return definido ? { campo_id: definido, itens: [] } : null;
  }
  const [campo_id, v] = campo;
  const itens: ItemPauta[] = [];
  const lista = 'lista' in v && v.lista;
  const origem = v.origem.tipo === 'documento_anterior' ? v.origem.reuniao_pauta_id : v.origem.tipo === 'sistema' ? v.origem.registro_id : undefined;
  if (lista && v.multiplo && origem === reuniao) {
    const daReuniao = new Set(pauta.map(item => item.id));
    const vinculos = new Map(lista.vinculos_pauta?.map(v => [v.ocorrencia, v.item_id]));
    let ordem = 0;
    (lista.selecao ?? lista.chaves).forEach((id, indice) => {
      const descricao = String(v.valor[indice]).trim();
      if (!descricao) return;
      ordem++;
      const itemId = typeof id === 'string' ? id : vinculos.get(id);
      if (itemId && daReuniao.has(itemId)) itens.push({ id: itemId, ordem, descricao });
    });
  }
  return { campo_id, itens };
}

export function conflitoPautaResolucoes(pauta: ReturnType<typeof pautaDasResolucoes>, resolucoes: ResolucaoInput[] = []) {
  if (!pauta) return;
  const ids = new Set(pauta.itens.map(item => item.id));
  const fora = resolucoes.filter(r => r.item_pauta_id && !ids.has(r.item_pauta_id));
  if (fora.length) return 'Confira o vínculo com a pauta selecionada: ' + fora.map(r => 'Resolução ' + r.ordem + (r.assunto ? ' — ' + r.assunto : '')).join('; ') + '.';
}

export function validarResolucoes(versao: VersaoInput, config: ConfiguracaoModelo, reuniao?: ReuniaoInput, pauta: { id: string; descricao: string }[] = [], tipo = 'ATA') {
  const resolucoes = versao.resolucoes ?? [];
  if (resolucoes.length && config.resolucoes === 'NAO_PERMITE')
    throw new BadRequestException('Modelo não permite resoluções.');
  const referencias = new Set(referenciasResolucoes(versao.conteudo.composicao));
  const ancoradas = resolucoes.flatMap(r => r.referencia_texto_id ? [r.referencia_texto_id] : []);
  if (referencias.size !== ancoradas.length || ancoradas.some(id => !referencias.delete(id)) || (ancoradas.length && tipo !== 'ATA'))
    throw new BadRequestException('Cada referência no corpo da ata deve corresponder a uma única resolução registrada.');

  const arrolados = new Map(versao.conteudo.arrolados.map((p) => [p.pessoa_id, p]));
  const participantes = new Map(reuniao?.participantes.map((p) => [p.pessoa_id, p]));
  const podePropor = (id: string) => {
    const fundamento = arrolados.get(id)?.fundamento;
    if (!reuniao) return !!fundamento;
    const participante = participantes.get(id);
    // Reuniões anteriores à E08 podem estar fechadas para edição.
    return participante?.presente && (participante.pode_propor ?? !!fundamento);
  };
  for (const r of resolucoes) {
    if (r.item_pauta_id) {
      const item = pauta.find(i => i.id === r.item_pauta_id);
      if (!item) throw new BadRequestException('O item selecionado não pertence à pauta desta reunião.');
      if (!r.assunto) r.assunto = Array.from(item.descricao.trim()).slice(0, 255).join('');
    }
    if ([...r.proponentes_pessoas_ids, ...r.dissidentes_pessoas_ids].some((id) => !arrolados.has(id))) {
      throw new BadRequestException(
        `Resolução ${r.ordem}: proponentes e dissidentes devem estar arrolados nesta versão.`,
      );
    }
    if (r.proponentes_pessoas_ids.some((id) => !podePropor(id))) {
      throw new BadRequestException(
        `Resolução ${r.ordem}: confirme a competência de cada proponente ${reuniao ? 'na reunião ou no fundamento do arrolamento histórico' : 'no fundamento do seu arrolamento'}.`,
      );
    }
  }
}

export async function salvarResolucoes(
  tx: Tx,
  escopo: { igreja_id: string; contexto_id: string; versao_id: string },
  resolucoes: ResolucaoInput[] = [],
  anteriores?: { id: string }[],
) {
  const idsDaVersao = new Set(anteriores?.map(r => r.id));
  if (anteriores && resolucoes.some(r => r.id && !idsDaVersao.has(r.id)))
    throw new BadRequestException('A resolução informada não pertence a esta versão.');
  if (!resolucoes.length) return;
  const arrolados = await tx.arrolado_documento.findMany({ where: escopo, select: { id: true, pessoa_id: true } });
  const porPessoa = new Map(arrolados.map((p) => [p.pessoa_id, p.id]));
  const vinculos = (ids: string[]) =>
    ids.map((pessoa) => {
      const arrolado_id = porPessoa.get(pessoa);
      if (!arrolado_id) throw new BadRequestException('Pessoa não arrolada nesta versão.');
      return { arrolado_id, ...escopo };
    });
  for (const r of resolucoes) {
    const { id: idAnterior, proponentes_pessoas_ids, dissidentes_pessoas_ids, data_efeito, apuracao, ...dados } = r;
    const { id } = await tx.resolucao.create({
      data: {
        ...dados,
        ...(anteriores && idAnterior && { id: idAnterior }),
        ...escopo,
        data_efeito: data_efeito ? new Date(data_efeito) : null,
        apuracao: apuracao ?? undefined,
      },
      select: { id: true },
    });
    if (proponentes_pessoas_ids.length) {
      await tx.resolucao_proponente.createMany({
        data: vinculos(proponentes_pessoas_ids).map((p) => ({ ...p, resolucao_id: id })),
      });
    }
    if (dissidentes_pessoas_ids.length) {
      await tx.resolucao_dissidente.createMany({
        data: vinculos(dissidentes_pessoas_ids).map((p) => ({ ...p, resolucao_id: id })),
      });
    }
  }
}

type Retrato = { nome: string; cargo?: { nome: string } | null; cargos?: { nome: string }[] };
export function nomeComCargos(retrato: unknown) {
  const p = retrato as Retrato;
  const cargos = p.cargos?.length ? p.cargos : p.cargo ? [p.cargo] : [];
  return cargos.length ? `${p.nome} (${cargos.map((c) => c.nome).join(', ')})` : p.nome;
}

export function resolucoesParaMatriz(resolucoes: Resolucao[], retratos: { pessoa_id: string; retrato: unknown }[]) {
  // Versões antigas podem ter o retrato preservado apenas no vínculo da resolução.
  const historicos = resolucoes.flatMap(r => [...r.proponentes, ...r.dissidentes].map(p => p.arrolado));
  return resolucoesDaEntrada(entradaResolucoes(resolucoes), [...historicos, ...retratos]);
}

export function resolucoesDaEntrada(resolucoes: ResolucaoInput[], retratos: { pessoa_id: string; retrato: unknown }[]) {
  const porPessoa = new Map(retratos.map(p => [p.pessoa_id, p.retrato]));
  const nomes = (ids: string[]) => ids.map(id => nomeComCargos(porPessoa.get(id))).sort((a,b) => a.localeCompare(b, 'pt-BR'));
  return [...resolucoes].sort((a,b) => a.ordem - b.ordem).map(r => ({
    ...(r.referencia_texto_id && { referencia_texto_id: r.referencia_texto_id }),
    ...(r.referencia_texto_id && { somente_deliberado: true }),
    ordem: r.ordem,
    assunto: r.assunto,
    proposta: r.texto_proposta,
    deliberado: r.texto_deliberado,
    resultado: resultadosResolucao[r.resultado],
    eficaz: r.eficaz,
    dataEfeito: r.data_efeito ?? undefined,
    secreta: r.votacao_secreta,
    apuracao: r.apuracao as ResolucaoInput['apuracao'],
    proponentes: nomes(r.proponentes_pessoas_ids),
    dissidentes: nomes(r.dissidentes_pessoas_ids),
  }));
}
