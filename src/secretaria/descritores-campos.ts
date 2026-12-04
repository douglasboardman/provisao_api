import { codigosAutomaticosDoTermo } from './campos-termo';
import { itensCampo, marcadorCampoPorCodigo, type ValoresPagina } from './composicao-pagina';
import type { Exigencia } from './exigencias-campos';
import type { ConfiguracaoModelo, VersaoInput } from './secretaria.dto';
import { usosCamposModelo, type UsoCampoModelo } from './usos-campos-modelo';

type Fluxo = { tipo: 'consulta' } | { tipo: 'secretaria' }
  | { tipo: 'mesa'; presencasAbertas: boolean; codigosEditaveis: string[] };
type Procedencia = 'manual' | 'sistema' | 'comparecimento' | 'aguardando_origem' | 'recebido' | 'recebido_ajustado' | 'codigo';
export interface Descritor {
  escopo: UsoCampoModelo['escopo'];
  fonte: 'manual' | 'sistema' | 'comparecimento' | 'documento_anterior' | 'codigo';
  redacao: boolean;
  procedencia: Procedencia;
  origem: ValoresPagina[string]['origem'] | null;
  preenchido: boolean;
  exigencia: Exigencia;
  no_texto: boolean;
  obrigatorio: boolean;
  acao: 'consultar' | 'preencher' | 'ajustar' | 'classificar';
}

// A ocorrência e o valor são os da própria minuta ou versão consultada.
export function descreverCampos(config: ConfiguracaoModelo, conteudo: VersaoInput['conteudo'], motivador: string | null, fluxo: Fluxo, finalidade?: string) {
  const descritores: Record<string, Descritor> = {};
  const usos = usosCamposModelo({ ...config, composicao_padrao: conteudo.composicao, estrutura_padrao: conteudo.estrutura });
  const codigosTexto = new Set(Array.from(conteudo.teor.matchAll(marcadorCampoPorCodigo), marca => marca[1]));
  const codigos = new Set([...codigosTexto, ...Object.keys(conteudo.campos)]);
  for (const uso of usos) {
    if ('codigo' in uso) {
      codigos.add(uso.codigo);
      if (uso.referencias.length) codigosTexto.add(uso.codigo);
      continue;
    }
    const id = uso.campo_id;
    const valor = conteudo.valores?.[id];
    const origem = valor?.origem ?? null;
    const recebido = origem?.tipo === 'documento_anterior';
    const fonte = uso.fonte.tipo;
    const preenchido = itensCampo({ tipo: 'campo', campo_id: id, apresentacao: 'em_linha' }, conteudo.valores).length > 0;
    const aguarda = fonte === 'documento_anterior' && !motivador && !recebido && !preenchido;
    const noTexto = !!uso.referencias.length;
    const obrigatorio = uso.exigencia === 'documento' || uso.exigencia === 'no_texto' && noTexto;
    const redacao = fonte !== 'comparecimento' && !recebido && !!(uso.definicao.manual_do_modelo || uso.definicao.preenchimento_manual);
    let acao: Descritor['acao'] = 'consultar';
    if (fluxo.tipo !== 'consulta') {
      if (recebido && fluxo.tipo === 'secretaria') acao = 'ajustar';
      else if (fonte === 'comparecimento' && (fluxo.tipo === 'secretaria' || fluxo.presencasAbertas)) acao = 'classificar';
      else if (!recebido && fonte !== 'comparecimento' && uso.definicao.origem === 'manual' &&
        !(aguarda && config.motivador === 'OBRIGATORIO') && (!redacao || noTexto || obrigatorio)) acao = 'preencher';
    }
    let procedencia: Procedencia = uso.definicao.origem === 'manual' ? 'manual' : 'sistema';
    if (recebido) procedencia = valor?.ajustado_manualmente ? 'recebido_ajustado' : 'recebido';
    else if (aguarda) procedencia = 'aguardando_origem';
    else if (fonte === 'comparecimento') procedencia = 'comparecimento';
    descritores[id] = {
      escopo: uso.escopo, fonte, redacao, procedencia, origem, preenchido, exigencia: uso.exigencia, no_texto: noTexto, obrigatorio, acao,
    };
  }
  const automaticos = codigosAutomaticosDoTermo(finalidade);
  for (const codigo of codigos) {
    const global = config.campos_obrigatorios.includes(codigo);
    const noTexto = codigosTexto.has(codigo);
    const editar = fluxo.tipo === 'secretaria' && !automaticos?.has(codigo) || fluxo.tipo === 'mesa' && fluxo.codigosEditaveis.includes(codigo);
    descritores[codigo] = { escopo: 'codigo', fonte: 'codigo', redacao: false, procedencia: automaticos?.has(codigo) ? 'sistema' : 'codigo', origem: null, preenchido: !!conteudo.campos[codigo]?.trim(),
      exigencia: global ? 'documento' : 'no_texto', no_texto: noTexto, obrigatorio: global || noTexto, acao: editar ? 'preencher' : 'consultar' };
  }
  return descritores;
}
