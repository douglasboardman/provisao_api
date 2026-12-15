import { BadRequestException } from '@nestjs/common';
import { acessoInstitucional, fichaNominal, periodoOrgao } from '../orgaos/acesso-sociedades';
import { hojeDaIgreja } from '../orgaos/relogio-igreja';
import type { Conta } from '../autorizacao/politica';
import type { AtuacaoModeloService } from './atuacao-modelo.service';
import type { SelecaoDestinatarios } from './composicao-pagina';
import { consultarRol } from './rol-assembleia';
import { dataCivil, type Tx } from './secretaria-base.service';
import type { ConfiguracaoModelo } from './secretaria.dto';

export async function campoDestinatarios(tx: Tx, igreja_id: string, definicoes: ConfiguracaoModelo['definicoes']) {
  const ids = Object.entries(definicoes ?? {}).filter(([, campo]) =>
    campo.tipo === 'texto' && campo.origem === 'manual' && campo.multiplo && !campo.manual_do_modelo).map(([id]) => id);
  if (!ids.length) return null;
  return tx.campo_secretaria.findFirst({ where: { igreja_id, codigo: 'DESTINATARIOS', id: { in: ids } }, select: { id: true } });
}

export async function orgaosParaDestinatarios(tx: Tx, conta: Conta, atuacao: AtuacaoModeloService, ids?: string[]) {
  const igrejas = { igreja_id: conta.igreja_id };
  const [orgaos, acesso] = await Promise.all([
    tx.orgao_interno.findMany({ where: { ...igrejas, ativo: true, ...(ids && { id: { in: ids } }) },
      select: { id: true, nome: true, tipo: true, tipo_padrao: true, gestao_presidencial: true },
      orderBy: [{ nome: 'asc' }, { id: 'asc' }] }),
    acessoInstitucional(tx, conta, await hojeDaIgreja(tx, conta.igreja_id), atuacao),
  ]);
  return orgaos.filter(orgao => fichaNominal(acesso, orgao));
}

export async function integrantesDoOrgao(
  tx: Tx,
  igreja_id: string,
  atuacao: AtuacaoModeloService,
  orgao: Awaited<ReturnType<typeof orgaosParaDestinatarios>>[number],
  dia: string,
) {
  if (orgao.tipo === 'CONSELHO' || orgao.tipo === 'JUNTA') {
    const composicao = await atuacao.composicaoDoOrgao(tx, { igreja_id, orgao_id: orgao.id, orgao }, dia);
    return composicao.membros.map(p => p.pessoa_id);
  }
  const data = dataCivil(dia);
  if (orgao.tipo === 'ASSEMBLEIA_GERAL') {
    return (await consultarRol(tx, igreja_id, data)).filter(p => p.categoria === 'COMUNGANTES').map(p => p.pessoa_id);
  }
  const escopo = { igreja_id, orgao_id: orgao.id, ...periodoOrgao(data) };
  const [membros, titulares] = await Promise.all([
    tx.membro_orgao.findMany({ where: escopo, select: { pessoa_id: true } }),
    tx.ocupacao_cargo.findMany({ where: { ...escopo, cargo: { ativo: true },
      AND: [{ OR: [{ termino_previsto: null }, { termino_previsto: { gte: data } }] }],
    }, select: { pessoa_id: true } }),
  ]);
  return [...membros, ...titulares].map(p => p.pessoa_id);
}

export async function resolverDestinatarios(tx: Tx, conta: Conta, atuacao: AtuacaoModeloService, dia: string,
  campoId: string, selecao: SelecaoDestinatarios) {
  const erro = (message: string) => new BadRequestException({ message, destino: 'valor-' + campoId });
  const orgaosIds = [...new Set(selecao.orgaos_ids)];
  const orgaos = orgaosIds.length ? await orgaosParaDestinatarios(tx, conta, atuacao, orgaosIds) : [];
  if (orgaos.length !== orgaosIds.length) throw erro('Um dos órgãos selecionados está indisponível para esta conta.');
  const membros = await Promise.all(orgaos.map(async orgao => {
    const ids = await integrantesDoOrgao(tx, conta.igreja_id, atuacao, orgao, dia);
    if (!ids.length) throw erro('Nenhum integrante em exercício em ' + orgao.nome + ' na data do documento.');
    return ids;
  }));
  const ids = [...new Set([...selecao.pessoas_ids, ...membros.flat()])];
  const textos = selecao.textos?.map(t => t.trim()).filter(Boolean) ?? [];
  if (ids.length + textos.length > 1000) throw erro('Selecione até 1.000 destinatários.');
  const pessoas = ids.length ? await tx.pessoas.findMany({ where: { igreja_id: conta.igreja_id, id: { in: ids } },
    select: { nome_completo: true, id: true } }) : [];
  if (pessoas.length !== ids.length) throw erro('Uma das pessoas selecionadas está indisponível nesta igreja.');
  pessoas.sort((a, b) => a.nome_completo.localeCompare(b.nome_completo, 'pt-BR') || a.id.localeCompare(b.id));
  return [...pessoas.map(p => p.nome_completo), ...textos];
}
