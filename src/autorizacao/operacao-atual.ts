import { ForbiddenException } from '@nestjs/common';
import { camposConta, decidirServico, type Conta, type Servico, type Tx } from './politica';
import { estadoDaLiberacao } from './liberacao-servico';

export async function podeServico(tx: Tx, conta: Conta, acao: Servico) {
  return await estadoDaLiberacao(tx, conta.igreja_id, acao) !== 'PAUSADO' && (await decidirServico(tx, conta, acao)).permite;
}
export async function exigirServicoDoUsuario(tx: Tx, igreja_id: string, id: string, acao: Servico) {
  if (await estadoDaLiberacao(tx, igreja_id, acao, true) === 'PAUSADO') throw new ForbiddenException('Esta operação está suspensa nesta igreja.');
  await tx.$queryRaw`SELECT id FROM usuarios WHERE id = ${id} AND igreja_id = ${igreja_id} FOR SHARE`;
  const conta = await tx.usuarios.findFirst({ where: { id, igreja_id, ativo: true }, select: camposConta });
  if (!conta) throw new ForbiddenException('Atribuição vigente necessária nesta igreja.');
  await exigirAtribuicaoParaEscrita(tx, conta, acao);
  return conta;
}

/** Bloqueia a atribuição da própria conta e reconfirma sua origem após o bloqueio. */
export async function exigirAtribuicaoParaEscrita(tx: Tx, conta: Conta, acao: Servico) {
  const decisao = await decidirServico(tx, conta, acao);
  if (decisao.permite && decisao.motivo === 'ADMINISTRACAO') return;
  if (!decisao.permite || !decisao.origem) throw new ForbiddenException('Atribuição vigente necessária nesta igreja.');
  const [vigente] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM atribuicao_servico
    WHERE id = ${decisao.origem} AND igreja_id = ${conta.igreja_id} AND usuario_id = ${conta.id}
      AND geracao_vinculo = ${conta.geracao_vinculo} AND acao = ${acao} AND revogado_em IS NULL
      AND inicio <= clock_timestamp()
      AND (fim IS NULL OR fim > clock_timestamp() OR (${!!decisao.em_transicao} AND concessao_modelo_id IS NOT NULL))
    FOR SHARE
  `;
  if (!vigente) throw new ForbiddenException('A atribuição expirou ou foi revogada.');
  const atual = await decidirServico(tx, conta, acao);
  if (!atual.permite || atual.origem !== vigente.id) throw new ForbiddenException('A atribuição expirou ou foi revogada.');
}
