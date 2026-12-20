import { ocupacaoParaAcesso, termosEmTransicao, type Termo } from '../autorizacao/transicao-mandatos';
import { Conta, papeisDaConta, Tx } from '../autorizacao/politica';
import { avaliarExercicio } from '../oficiais/exercicio';
import type { AtuacaoModeloService } from '../secretaria/atuacao-modelo.service';
import { podeServico } from '../autorizacao/operacao-atual';
import { dataCivilOrgao, sociedadeJuvenil } from './sociedades-regras';

export function periodoOrgao(data: Date) {
  return { inicio: { lte: data }, OR: [{ fim: null }, { fim: { gt: data } }] };
}

export async function presidenciaSociedades(tx: Tx, conta: Conta, dia: string) {
  if (!conta.conta_atuacao || !conta.pessoa_id || ['ADMINISTRADOR', 'AUDITOR'].includes(conta.perfil)) return null;
  const { presidencia_id } = await papeisDaConta(tx, conta, new Set(['PRESIDENCIA_CONSELHO']), dia);
  if (!presidencia_id) return null;
  const data = dataCivilOrgao(dia);
  const registro = await tx.presidencia_conselho.findFirst({ where: { id: presidencia_id, igreja_id: conta.igreja_id, oficial: { tipo: 'PRESBITERO_DOCENTE' } },
    select: { oficial: { select: { eventos: { where: { data_efeito: { lte: data } } },
      vinculos_pastorais: { where: { exercicio_institucional: true, data_inicio: { lte: data }, OR: [{ data_fim: null }, { data_fim: { gte: data } }] }, take: 2 },
    } } } });
  if (!registro || registro.oficial.vinculos_pastorais.length !== 1) return null;
  const [v] = registro.oficial.vinculos_pastorais;
  return avaliarExercicio({ data_posse: v.data_inicio, termino_previsto: data, termino_efetivo: v.data_fim }, registro.oficial.eventos, data).em_exercicio ? presidencia_id : null;
}

/** A lista nominal juvenil fica com o pastor responsável e com quem atua no próprio órgão. */
export async function orgaosDeAtuacao(tx: Tx, conta: Conta, dia: string, termos?: Termo[]) {
  if (!conta.conta_atuacao || !conta.pessoa_id || ['ADMINISTRADOR', 'AUDITOR'].includes(conta.perfil)) return [];
  const data = dataCivilOrgao(dia);
  const cargos = await tx.ocupacao_cargo.findMany({ where: { igreja_id: conta.igreja_id, pessoa_id: conta.pessoa_id,
    ...ocupacaoParaAcesso(data, termos ?? await termosEmTransicao(tx, conta.igreja_id, conta.pessoa_id, dia)),
    cargo: { ativo: true, orgao: { OR: [{ tipo: 'SOCIEDADE_INTERNA' }, { gestao_presidencial: true }] } } },
    distinct: ['orgao_id'], select: { orgao_id: true } });
  return cargos.map(c => c.orgao_id);
}

export async function orgaosJuvenisRestritos(tx: Tx, conta: Conta, dia: string) {
  const juvenis = await tx.orgao_interno.findMany({ where: { igreja_id: conta.igreja_id, tipo_padrao: { in: ['UCP', 'UPA'] } }, select: { id: true } });
  if (!juvenis.length || await presidenciaSociedades(tx, conta, dia)) return [];
  const permitidos = await orgaosDeAtuacao(tx, conta, dia);
  return juvenis.filter(o => !permitidos.includes(o.id)).map(o => o.id);
}

/** Ocupação em ficha oficial usa o mesmo exercício da Secretaria. */
export async function orgaosOficiaisDaConta(tx: Tx, conta: Conta, dia: string,
  atuacao: AtuacaoModeloService, termos?: Termo[]) {
  if (!conta.conta_atuacao || !conta.pessoa_id || ['ADMINISTRADOR', 'AUDITOR'].includes(conta.perfil)) return [];
  const contextos = await tx.contexto_secretaria.findMany({ where: { igreja_id: conta.igreja_id,
    orgao: { ativo: true, tipo: { in: ['CONSELHO', 'JUNTA'] } } }, include: { orgao: true } });
  const transicoes = termos ?? await termosEmTransicao(tx, conta.igreja_id, conta.pessoa_id, dia);
  const acessos = await Promise.all(contextos.map(async contexto => ({
    id: contexto.orgao_id, acessivel: (await papeisDaConta(tx, conta, await atuacao.papeis(tx, contexto, conta.pessoa_id, dia, transicoes), dia)).papeis.size > 0,
  })));
  return acessos.filter(v => v.acessivel).map(v => v.id);
}

export async function acessoInstitucional(tx: Tx, conta: Conta, dia: string, atuacao: AtuacaoModeloService) {
  const poder = await presidenciaSociedades(tx, conta, dia);
  const geral = conta.perfil === 'COMUM' && (await Promise.all((['ORGAOS_CONSULTAR','ORGAOS_CONFIGURAR','MANDATOS_REGISTRAR','CARGOS_REGISTRAR'] as const)
    .map(acao => podeServico(tx, conta, acao)))).some(Boolean);
  const oficiais = conta.perfil === 'COMUM' && !geral ? await orgaosOficiaisDaConta(tx, conta, dia, atuacao) : [];
  const competencia = conta.perfil === 'COMUM' && conta.pessoa_id && await tx.competencia_unidades.findFirst({ where: {
    igreja_id: conta.igreja_id, usuario_id: conta.id, pessoa_id: conta.pessoa_id,
    inicio: { lte: new Date(dia) }, OR: [{ fim: null }, { fim: { gt: new Date(dia) } }],
  }, select: { id: true } });
  const unidades = competencia ? await tx.orgao_interno.findMany({ where: {
    igreja_id: conta.igreja_id, tipo: 'UNIDADE_MINISTERIAL', gestao_presidencial: false,
  }, select: { id: true } }) : [];
  return { conta, dia, poder, geral, oficiais, unidades: unidades.map(u => u.id), orgaos: poder ? [] : await orgaosDeAtuacao(tx, conta, dia) };
}

export function fichaNominal(acesso: Awaited<ReturnType<typeof acessoInstitucional>>,
  orgao: { id: string; tipo: string; tipo_padrao: string | null; gestao_presidencial: boolean }) {
  if (acesso.conta.perfil !== 'COMUM' && !sociedadeJuvenil(orgao.tipo_padrao)) return true;
  if (!sociedadeJuvenil(orgao.tipo_padrao) && (acesso.geral || acesso.oficiais.includes(orgao.id) || acesso.unidades.includes(orgao.id))) return true;
  const contextual = orgao.tipo === 'SOCIEDADE_INTERNA' || orgao.gestao_presidencial;
  return contextual && (!!acesso.poder || acesso.orgaos.includes(orgao.id));
}
