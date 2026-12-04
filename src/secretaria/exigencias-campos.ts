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
  const vaziosNoTexto = new Set(ocorrencias(conteudo.composicao)
    .filter(uso => !itensCampo(uso, conteudo.valores).length).map(uso => uso.campo_id));
  for (const [id, campo] of Object.entries(config.definicoes ?? {})) {
    const regra = regraExigenciaCampo(config, id);
    if (aguardandoNumero && ehCampoNumeracao(campo.origem)) continue;
    const faltaValor = regra === 'documento' && !itensCampo({ tipo: 'campo', campo_id: id, apresentacao: 'em_linha' }, conteudo.valores).length;
    if (!faltaValor && !(regra === 'no_texto' && vaziosNoTexto.has(id))) continue;
    const destinos: Record<string, string> = { redator_ata: 'redator-ata', nome_presidente_mesa: 'mesa-PRESIDENTE', nome_secretario_mesa: 'mesa-SECRETARIO' };
    pendencias.push({ campo_id: id, motivo: 'obrigatorio_vazio', destino: destinos[campo.origem] ?? 'valor-' + id,
      mensagem: faltaValor ? 'Campo obrigatório: ' + campo.nome + '.' : 'Preencha o campo ' + campo.nome + ' ou retire-o do texto ' + (ata ? 'da ata.' : 'do documento.') });
  }
  return pendencias;
}
