import { termosEmTransicao, type CalendarioAcesso } from './transicao-mandatos';
import type { Servico } from './catalogo-servicos';
import type { Conta, Tx } from './politica';
import { calendarioPerfis, qualificarPerfil } from './validade-modelo';

export const servicosPrivativosTesouraria: readonly Servico[] = ['LANCAMENTOS_EDITAR', 'LANCAMENTOS_EXCLUIR'];

export async function tesoureiroDoConselho(tx: Tx, conta: Conta, agora: Date, calendario?: CalendarioAcesso) {
  const { igreja_id, pessoa_id } = conta;
  if (!conta.ativo || !pessoa_id) return false;
  const cargos = await tx.cargo_orgao.findMany({
    where: {
      igreja_id, ativo: true,
      orgao: { tipo: 'CONSELHO', ativo: true },
      OR: [{ funcao: 'TESOUREIRO' }, { codigo: 'TESOUREIRO' }],
      ocupacoes: { some: { igreja_id, pessoa_id } },
    },
    select: { id: true },
  });
  if (!cargos.length) return false;
  const { dia } = calendario ?? await calendarioPerfis(tx, igreja_id, agora);
  const termos = calendario?.termos ?? await termosEmTransicao(tx, igreja_id, pessoa_id, dia);
  return !!await qualificarPerfil(tx, cargos.map(({ id }) => ({ cargo_id: id, oficio: null })), igreja_id, pessoa_id, dia, undefined, termos);
}
