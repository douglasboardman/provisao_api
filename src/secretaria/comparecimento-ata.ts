import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { configuracaoOrgao, regrasSociedade, votoNaSociedade } from '../orgaos/sociedades-regras';
import { composicaoNaTransacao } from '../orgaos/composicao.service';
import { periodoOrgao } from '../orgaos/acesso-sociedades';
import { consultarRol } from './rol-assembleia';
import { mesaVigente } from './mesa-assembleia';
import { quorumDoModelo } from './regras-modelo-reuniao';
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
    return;
  }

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
  const contagens = contarComparecentes(registro.listas, habilitados, pastores, regentes, membrosLocais);
  if (r.instalacao_formal) {
    const mesa = await mesaVigente(tx, r);
    if (!Array.isArray(mesa?.votantes_confirmados)) throw new BadRequestException('Confira os votantes da mesa antes de apurar a presença automaticamente.');
    const votantes = new Set(mesa.votantes_confirmados);
    const presentesNaSessao = new Set(dados.participantes.filter(p => p.presente).map(p => p.pessoa_id));
    contagens.habilitados_presentes = ids.filter(id => votantes.has(id) && presentesNaSessao.has(id)).length;
    contagens.universo = dados.universo_informado;
  }
  conteudo.efetivos = { ...conteudo.efetivos, ...contagens };
  const formula = dados.convocacao === 'Segunda' ? regra?.segunda : regra?.primeira;
  if (regra && formula !== 'Pendente') return quorumDoModelo(dados, contagens);
  const minimo = conteudo.efetivos.minimo_declarado ?? dados.quorum_minimo;
  return minimo ? { minimo, atingido: contagens.habilitados_presentes >= minimo } : null;
}
