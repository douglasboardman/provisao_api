import { estadoDaLiberacao, exigirOperacaoDisponivel } from './liberacao-servico';
import { exigirAtribuicaoParaEscrita } from './operacao-atual';
import { PrismaService } from '../prisma/prisma.service';
import { contaDaSessao, type Ator, type Servico, type Tx } from './politica';

/** Preserva a autorização durante a gravação, inclusive contra revogação,
 * conversão da conta ou troca da identidade por outra transação. */
export async function exigirServicoNaTransacao(tx: Tx, ator: Ator | undefined, acao: Servico) {
  if (!ator) return;
  const estado = await estadoDaLiberacao(tx, ator.igreja_id, acao, true);
  exigirOperacaoDisponivel(estado);
  await tx.$queryRaw`SELECT id FROM usuarios WHERE id = ${ator.sub} AND igreja_id = ${ator.igreja_id} FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM sessoes WHERE id = ${ator.sessao_id} AND usuario_id = ${ator.sub} FOR SHARE`;
  const conta = await contaDaSessao(tx, ator);
  await exigirAtribuicaoParaEscrita(tx, conta, acao);
}

export function gravarPorServico<T>(prisma: PrismaService, ator: Ator | undefined, acao: Servico, gravar: (tx: Tx) => Promise<T>) {
  if (!ator) return gravar(prisma);
  return prisma.$transaction(async tx => {
    await exigirServicoNaTransacao(tx, ator, acao);
    return gravar(tx);
  });
}
