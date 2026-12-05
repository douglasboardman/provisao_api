import { itensCampo, ocorrencias } from './composicao-pagina';
import { ehCampoNumeracao } from './numeracao-campos';
import type { ConfiguracaoModelo, VersaoInput } from './secretaria.dto';

export type Exigencia = 'opcional' | 'documento' | 'no_texto';
export interface PendenciaCampo {
  campo_id: string;
  motivo: 'obrigatorio_vazio' | 'valor_indisponivel';
  destino: string;
  mensagem: string;
}

export function regraExigenciaCampo(config: ConfiguracaoModelo, id: string): Exigencia {
  if (config.obrigatorios_biblioteca?.includes(id)) return 'documento';
  return config.obrigatorios_no_texto?.includes(id) ? 'no_texto' : 'opcional';
}

export function avaliarExigencias(config: ConfiguracaoModelo, conteudo: VersaoInput['conteudo'], ata: boolean, aguardandoNumero = false) {
  const pendencias: PendenciaCampo[] = [];
  const usosVazios = ocorrencias(conteudo.composicao).filter(uso => !itensCampo(uso, conteudo.valores).length);
  for (const [id, campo] of Object.entries(config.definicoes ?? {})) {
    const regra = regraExigenciaCampo(config, id);
    if (regra === 'opcional' || (aguardandoNumero && ehCampoNumeracao(campo.origem))) continue;
    const faltaValor = regra === 'documento' && !itensCampo({ tipo: 'campo', campo_id: id, apresentacao: 'em_linha' }, conteudo.valores).length;
    const vazios = usosVazios.filter(uso => uso.campo_id === id);
    const posicoes = [...new Set(vazios.filter(uso => campo.multiplo && uso.apresentacao === 'individual').map(uso => (uso.indice ?? 0) + 1))];
    if (!faltaValor && !posicoes.length && !(regra === 'no_texto' && vazios.length)) continue;
    let mensagem = 'Preencha o campo ' + campo.nome + ' ou retire-o do texto ' + (ata ? 'da ata.' : 'do documento.');
    if (faltaValor) mensagem = 'Campo obrigatório: ' + campo.nome + '.';
    else if (posicoes.length) {
      const local = posicoes.length === 1 ? 'na posição ' : 'nas posições ';
      mensagem = 'O texto exige um valor do campo ' + campo.nome + ' ' + local + posicoes.join(', ') + '. Confira a lista selecionada.';
    }
    const destinos: Record<string, string> = { redator_ata: 'redator-ata', nome_presidente_mesa: 'mesa-PRESIDENTE', nome_secretario_mesa: 'mesa-SECRETARIO' };
    pendencias.push({ campo_id: id, motivo: 'obrigatorio_vazio', destino: destinos[campo.origem] ?? 'valor-' + id, mensagem });
  }
  return pendencias;
}
