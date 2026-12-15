import { ConflictException } from '@nestjs/common';
import { hashAto } from '../orgaos/idempotencia';
import { registrarEventoDocumental } from './operacao-documental';
import { imagensDaEstrutura } from './secretaria.dto';
import { aplicarMargensDoLivro, comporImpressao, type FonteRenderizacao } from './renderizador';

type Anexo = { arquivo_id: string; nome: string; arquivo: { sha256: string; tamanho: number } };

// O HTML já aplica os formatos, índices e grupos opcionais do próprio renderizador.
// A paginação e as imagens posicionadas também usam entradas fora desse HTML.
export function impressaoDocumental(entrada: FonteRenderizacao, anexos: Anexo[]) {
  const fonte = aplicarMargensDoLivro(entrada);
  const regra = 1 as const;
  const pagina = fonte.conteudo.composicao;
  const posicoes = new Map(fonte.ordem_signatarios?.map((id, i) => [id, i]));
  const { html, notas } = comporImpressao({ ...fonte, finalidade: 'MATRIZ_APROVADA' });
  const sha256 = hashAto({
    regra, html,
    formato: pagina?.versao_formato, pagina: pagina?.pagina, notas: pagina?.notas,
    ...(pagina?.ordem_notas && { notas_renderizadas: notas }),
    imagens: imagensDaEstrutura(fonte.conteudo.estrutura, pagina),
    livro: fonte.livro,
    rodapeInstitucional: !pagina && !fonte.livro && fonte.tipo === 'OUTRO' ? fonte.igreja : undefined,
    nomesSignatarios: fonte.signatarios,
    signatarios: fonte.conteudo.arrolados
      .filter((p) => p.assina)
      .map((p) => ({
        pessoa: p.pessoa_id,
        obrigatorio: p.obrigatorio,
        papeis: [...p.papeis].sort(),
      }))
      .sort(
        (a, b) => (posicoes.get(a.pessoa) ?? 0) - (posicoes.get(b.pessoa) ?? 0) || a.pessoa.localeCompare(b.pessoa),
      ),
    anexos: anexos.map(({ arquivo_id, nome, arquivo }) => ({
      arquivo_id, nome, sha256: arquivo.sha256, tamanho: arquivo.tamanho,
    })).sort((a, b) => a.arquivo_id.localeCompare(b.arquivo_id)),
  });
  return { regra, sha256 };
}

export function conferenciaDocumental(fonte: FonteRenderizacao, sha256: string, anexos: Anexo[]) {
  return {
    sha256,
    partes: {
      signatarios: hashAto({
        nomes: fonte.signatarios,
        ...(fonte.ordem_signatarios && { ordem: fonte.ordem_signatarios }),
      }),
      anexos: hashAto({
        anexos: anexos.map((a) => [a.arquivo_id, a.nome, a.arquivo.sha256]).sort(([a], [b]) => a.localeCompare(b)),
      }),
      livro: hashAto({ livro: fonte.livro }),
    },
  };
}

export function exigirConferencia(esperada: ReturnType<typeof conferenciaDocumental> | undefined, atual: ReturnType<typeof conferenciaDocumental>, orientacao = '') {
  if (!esperada) {
    registrarEventoDocumental('conferencia_ausente');
    throw new ConflictException('Abra a conferência desta revisão antes de registrar a decisão.');
  }
  if (esperada.sha256 === atual.sha256) return;
  registrarEventoDocumental('conferencia_divergente');
  const alteracoes: string[] = [];
  if (esperada.partes.signatarios !== atual.partes.signatarios) alteracoes.push('signatários');
  if (esperada.partes.anexos !== atual.partes.anexos) alteracoes.push('anexos');
  if (esperada.partes.livro !== atual.partes.livro) alteracoes.push('paginação do livro');
  throw new ConflictException('A apresentação mudou. Confira novamente ' + (alteracoes.join(', ') || 'o teor do documento') + '.' + (orientacao ? ' ' + orientacao : ''));
}
