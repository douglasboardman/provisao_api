import { isDeepStrictEqual } from 'node:util';
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { configuracaoOrgao, regrasSociedade, votoNaSociedade } from '../orgaos/sociedades-regras';
import { composicaoNaTransacao } from '../orgaos/composicao.service';
import { periodoOrgao } from '../orgaos/acesso-sociedades';
import { consultarRol } from './rol-assembleia';
import { mesaVigente } from './mesa-assembleia';
import { quorumDaAta } from './regras-modelo-reuniao';
import type { ConfiguracaoModelo, ReuniaoInput, VersaoInput } from './secretaria.dto';

type Tx = Prisma.TransactionClient;
type Orgao = { id: string; tipo: string; tipo_padrao?: string | null };
type Reuniao = { id: string; igreja_id: string; contexto_id: string; instalacao_formal?: boolean };

async function membrosDoOrgao(tx: Tx, igreja: string, orgao: Orgao, dia: string, rol: Awaited<ReturnType<typeof consultarRol>>): Promise<{ pessoa_id: string; oficios: string[] }[]> {
  if (orgao.tipo === 'CONSELHO' || orgao.tipo === 'JUNTA') {
    const composicao = await composicaoNaTransacao(tx, igreja, orgao.tipo, dia, undefined, orgao.id);
    if (composicao.situacao_indeterminada.length || composicao.membros.some(m => m.revisao_pendente || m.oficios.length > 1))
      throw new BadRequestException('A composição do órgão exige conferência. Revise o cadastro ou informe as contagens manualmente.');
    return composicao.membros;
  }
  const data = new Date(dia + 'T00:00:00Z');
  if (orgao.tipo === 'ASSEMBLEIA_GERAL') {
    return rol.filter(m => m.categoria === 'COMUNGANTES').map(m => ({ pessoa_id: m.pessoa_id, oficios: [] }));
  }
  const where = { igreja_id: igreja, orgao_id: orgao.id, ...periodoOrgao(data) };
  const membrosLocais = new Set(rol.filter(p => p.categoria !== 'CONFERIR').map(p => p.pessoa_id));
  if (orgao.tipo === 'SOCIEDADE_INTERNA') {
    const versao = await tx.versao_orgao.findFirst({ where, select: { configuracao: true } });
    const regras = regrasSociedade.safeParse(configuracaoOrgao(versao?.configuracao).regra_sociedade);
    if (!regras.success) throw new BadRequestException('Confira a configuração de voto da sociedade na data da reunião.');
    const membros = await tx.membro_orgao.findMany({ where, select: { pessoa_id: true, categoria_participacao: true,
      pessoa: { select: { data_nascimento: true, sexo: true } } } });
    return membros.filter(m => votoNaSociedade(regras.data, orgao.tipo_padrao ?? null, dia, m, membrosLocais.has(m.pessoa_id)))
      .map(m => ({ pessoa_id: m.pessoa_id, oficios: [] }));
  }
  const [membros, titulares] = await Promise.all([
    tx.membro_orgao.findMany({ where, select: { pessoa_id: true } }),
    tx.ocupacao_cargo.findMany({ where: { ...where, AND: [{ OR: [{ termino_previsto: null }, { termino_previsto: { gte: data } }] }] }, select: { pessoa_id: true } }),
  ]);
  return [...membros, ...titulares].filter(m => membrosLocais.has(m.pessoa_id)).map(m => ({ ...m, oficios: [] }));
}

export function sincronizarPresencasDaMesa(registro: VersaoInput['conteudo']['comparecimento'],
  participantes: { pessoa_id: string; presente: boolean; retrato: unknown }[]) {
  if (!registro) return;
  const ausentes = new Set(participantes.filter(p => !p.presente).map(p => p.pessoa_id));
  for (const [id, lista] of Object.entries(registro.listas)) registro.listas[id] = lista.filter(p => !ausentes.has(p));
  const incluidos = new Set(Object.values(registro.listas).flat());
  const geral = registro.listas.geral ??= [];
  const nomes = registro.nomes ??= {};
  for (const p of participantes) {
    if (!p.presente) { delete nomes[p.pessoa_id]; continue; }
    if (!incluidos.has(p.pessoa_id)) geral.push(p.pessoa_id);
    nomes[p.pessoa_id] = (p.retrato as { nome: string }).nome;
  }
}

// A mesa classifica os participantes da sessão. As classificações externas conservam a ordem original.
export function classificarPresentesDaMesa(conteudo: VersaoInput['conteudo'], listasModelo: ConfiguracaoModelo['listas_comparecentes'],
  alteracoes: Record<string, string[]>, elegiveis: Set<string>, presentes: Set<string>) {
  const permitidas = new Set(listasModelo?.map(lista => lista.id));
  const registro = conteudo.comparecimento ??= { automatico: false, listas: {} };
  for (const [id, pessoas] of Object.entries(alteracoes)) {
    if (!permitidas.has(id) || pessoas.some(p => !elegiveis.has(p) || !presentes.has(p)))
      throw new BadRequestException('Classifique somente participantes presentes da sessão em listas do modelo.');
    const anteriores = registro.listas[id] ?? [];
    const selecionados = new Set(pessoas);
    const existentes = new Set(anteriores);
    registro.listas[id] = [...anteriores.filter(p => !elegiveis.has(p) || selecionados.has(p)), ...pessoas.filter(p => !existentes.has(p))];
  }
}

export function valorListaComparecentes(registro: VersaoInput['conteudo']['comparecimento'], id: string) {
  return { tipo: 'texto' as const, multiplo: true as const, ajustado_manualmente: false,
    origem: { tipo: 'sistema' as const, cadastro: 'comparecimento', chave: 'lista_comparecentes' },
    valor: (registro?.listas[id] ?? []).flatMap(pessoa => registro?.nomes?.[pessoa] ?? []) };
}

export function contarComparecentes(listas: Record<string, string[]>, habilitados: Set<string>, pastores: Set<string>, regentes: Set<string>, membros: Set<string>) {
  const presentes = new Set(Object.values(listas).flat());
  const contar = (grupo: Set<string>) => [...grupo].filter(id => presentes.has(id)).length;
  return { presentes: presentes.size, membros_presentes: contar(membros), habilitados_presentes: contar(habilitados), universo: habilitados.size,
    pastores_presentes: contar(pastores), regentes_presentes: contar(regentes), regentes_exercicio: regentes.size };
}

export async function resolverComparecimento(tx: Tx, r: Reuniao, orgao: Orgao, dados: ReuniaoInput, config: ConfiguracaoModelo, conteudo: VersaoInput['conteudo']) {
  const registro = conteudo.comparecimento;
  if (!registro) return;
  const permitidas = new Set(['geral', ...(config.listas_comparecentes ?? []).map(l => l.id)]);
  if (Object.keys(registro.listas).some(id => !permitidas.has(id))) throw new BadRequestException('Lista de comparecentes ausente no modelo desta ata.');
  const ids = [...new Set(Object.values(registro.listas).flat())];
  const pessoas = await tx.pessoas.findMany({ where: { igreja_id: r.igreja_id, id: { in: ids } }, select: { id: true, nome_completo: true } });
  if (pessoas.length !== ids.length) throw new BadRequestException('Selecione pessoas cadastradas nesta igreja.');
  registro.nomes = Object.fromEntries(pessoas.map(p => [p.id, p.nome_completo]));
  if (!registro.automatico) {
    if (conteudo.efetivos) delete conteudo.efetivos.membros_presentes;
    return quorumDaAta(dados, conteudo.efetivos);
  }

  const contagens = await apurarComparecimento(tx, r, orgao, dados, ids);
  conteudo.efetivos = { ...conteudo.efetivos, ...contagens };
  return quorumDaAta(dados, conteudo.efetivos);
}

async function apurarComparecimento(tx: Tx, r: Reuniao, orgao: Orgao, dados: ReuniaoInput, ids: string[]) {
  const data = new Date(dados.data + 'T00:00:00Z');
  const regra = dados.modelo_reuniao?.configuracao;
  const referencia = regra?.referencia ?? (orgao.tipo === 'ASSEMBLEIA_GERAL' ? 'Membros comungantes' : 'Integrantes do órgão/unidade');
  const habilitados = new Set<string>(), pastores = new Set<string>(), regentes = new Set<string>();
  const rol = await consultarRol(tx, r.igreja_id, data);
  const membrosLocais = new Set(rol.filter(p => p.categoria !== 'CONFERIR').map(p => p.pessoa_id));
  if (rol.some(p => p.categoria === 'CONFERIR' && ids.includes(p.pessoa_id)))
    throw new BadRequestException('Confira a membresia dos comparecentes ou informe as contagens manualmente.');
  if (referencia.startsWith('Membros')) {
    if (rol.some(p => p.categoria === 'CONFERIR')) throw new BadRequestException('Confira as pendências do rol antes de calcular o quórum automaticamente.');
    for (const p of rol) if (p.categoria === 'COMUNGANTES' || referencia === 'Membros comungantes e não comungantes') habilitados.add(p.pessoa_id);
  }
  const outros = referencia === 'Integrantes de vários órgãos/unidades' ? await tx.orgao_interno.findMany({
    where: { igreja_id: r.igreja_id, id: { in: regra!.orgaos_participantes.filter(id => id !== orgao.id) } }, select: { id: true, tipo: true, tipo_padrao: true },
  }) : [];
  if (!referencia.startsWith('Membros') || orgao.tipo === 'CONSELHO') {
    for (const o of [orgao, ...outros]) {
      const membros = await membrosDoOrgao(tx, r.igreja_id, o, dados.data, rol);
      for (const m of membros) {
        if (!referencia.startsWith('Membros')) habilitados.add(m.pessoa_id);
        if (o.id !== orgao.id || !habilitados.has(m.pessoa_id)) continue;
        if (m.oficios.includes('PRESBITERO_DOCENTE')) pastores.add(m.pessoa_id);
        if (m.oficios.includes('PRESBITERO_REGENTE')) regentes.add(m.pessoa_id);
      }
    }
  }
  const contagens = contarComparecentes({ geral: ids }, habilitados, pastores, regentes, membrosLocais);
  if (r.instalacao_formal) {
    const mesa = await mesaVigente(tx, r);
    if (!Array.isArray(mesa?.votantes_confirmados)) throw new BadRequestException('Confira os votantes da mesa antes de apurar a presença automaticamente.');
    const votantes = new Set(mesa.votantes_confirmados);
    const presentesNaSessao = new Set(dados.participantes.filter(p => p.presente).map(p => p.pessoa_id));
    contagens.habilitados_presentes = ids.filter(id => votantes.has(id) && presentesNaSessao.has(id)).length;
    contagens.universo = dados.universo_informado;
  }
  return contagens;
}

export async function apurarQuorumReuniao(tx: Tx, r: Reuniao, orgao: Orgao, dados: ReuniaoInput) {
  const ids = dados.participantes.filter((p) => p.presente).map((p) => p.pessoa_id);
  const contagens = await apurarComparecimento(tx, r, orgao, dados, ids);
  return {
    presentes: contagens.presentes,
    habilitados_presentes: contagens.habilitados_presentes,
    universo: contagens.universo,
    quorum: quorumDaAta(dados, contagens),
  };
}

export async function sincronizarParticipantesAta(
  tx: Tx,
  origem: Reuniao & { participantes: { id: string; pessoa_id: string; presente: boolean; papeis: string[] }[] },
  participantes: ReuniaoInput['participantes'],
  conteudo: VersaoInput['conteudo'],
) {
  const vinculo = { reuniao_id: origem.id, igreja_id: origem.igreja_id, contexto_id: origem.contexto_id };
  const registrados = new Map(origem.participantes.map((p) => [p.pessoa_id, p]));
  const novos: Prisma.participante_reuniaoCreateManyInput[] = [];
  const inclusoes: string[] = [],
    ausencias: string[] = [];
  for (const { pessoa_id, papeis, presente } of participantes) {
    const registro = registrados.get(pessoa_id);
    if (!registro) {
      // resolverComparecimento atualizou os nomes com o cadastro da igreja nesta transação.
      const nome = conteudo.comparecimento?.nomes?.[pessoa_id];
      if (!nome) throw new BadRequestException('Confira a identificação dos comparecentes da ata.');
      novos.push({ ...vinculo, pessoa_id, presente, papeis, retrato: { nome } });
    } else if (!isDeepStrictEqual(registro.papeis, papeis)) {
      await tx.participante_reuniao.update({ where: { id: registro.id, ...vinculo }, data: { presente, papeis } });
    } else if (registro.presente !== presente) {
      (presente ? inclusoes : ausencias).push(pessoa_id);
    }
  }
  for (const [presente, ids] of [
    [true, inclusoes],
    [false, ausencias],
  ] as const) {
    if (ids.length)
      await tx.participante_reuniao.updateMany({ where: { ...vinculo, pessoa_id: { in: ids } }, data: { presente } });
  }
  if (novos.length) await tx.participante_reuniao.createMany({ data: novos });
}
