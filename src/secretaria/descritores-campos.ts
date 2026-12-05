import { codigosAutomaticosDoTermo } from './campos-termo';
import { itensCampo, marcadorCampoPorCodigo, type ValoresPagina } from './composicao-pagina';
import type { Exigencia } from './exigencias-campos';
import type { ConfiguracaoModelo, VersaoInput } from './secretaria.dto';
import { usosCamposModelo, type UsoCampoModelo } from './usos-campos-modelo';

type Fluxo = { tipo: 'consulta' } | { tipo: 'secretaria'; ata?: boolean; destinatarios?: string; listasOriginais?: ValoresPagina }
  | { tipo: 'mesa'; presencasAbertas: boolean; codigosEditaveis: string[] };
type Procedencia = 'manual' | 'sistema' | 'comparecimento' | 'aguardando_origem' | 'recebido' | 'recebido_ajustado' | 'codigo';
type OperacaoLista = 'editar_itens' | 'ajustar_redacao' | 'selecionar_itens' | 'classificar_comparecentes' | 'editar_destinatarios' | 'editar_deliberacoes';

function operacoesLista(uso: Extract<UsoCampoModelo, { campo_id: string }>, valor: ValoresPagina[string] | undefined,
  fluxo: Fluxo, acao: Descritor['acao'], resolucoes: ConfiguracaoModelo['resolucoes']): OperacaoLista[] {
  if (fluxo.tipo === 'consulta') return [];
  if (uso.fonte.tipo === 'comparecimento') return acao === 'classificar' ? ['classificar_comparecentes'] : [];
  if (valor?.origem.tipo === 'documento_anterior') return acao === 'ajustar' ? ['selecionar_itens', 'ajustar_redacao'] : [];
  if (uso.definicao.origem === 'presentes') {
    const aberta = fluxo.tipo === 'secretaria' ? fluxo.ata : fluxo.presencasAbertas;
    return aberta ? ['classificar_comparecentes'] : [];
  }
  if (uso.definicao.origem === 'deliberacoes_reuniao') return resolucoes !== 'NAO_PERMITE' && (fluxo.tipo === 'mesa' || fluxo.ata) ? ['editar_deliberacoes'] : [];
  if (uso.definicao.origem === 'pauta_reuniao')
    return fluxo.tipo === 'secretaria' && fluxo.ata && valor && 'lista' in valor && valor.lista ? ['selecionar_itens'] : [];
  if (acao !== 'preencher') return [];
  if ((fluxo.tipo === 'secretaria' && uso.campo_id === fluxo.destinatarios) ||
    (valor?.origem.tipo === 'manual' && 'destinatarios' in valor.origem)) return ['editar_destinatarios'];
  return ['editar_itens'];
}
export interface Descritor {
  escopo: UsoCampoModelo['escopo'];
  fonte: 'manual' | 'sistema' | 'comparecimento' | 'documento_anterior' | 'codigo';
  operacoes_lista?: OperacaoLista[];
  itens_disponiveis?: { chave: string | number; valor: string | number | boolean }[];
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
    const selecaoLocal = valor && 'lista' in valor && valor.lista?.selecao !== undefined;
    if (recebido) procedencia = valor?.ajustado_manualmente || selecaoLocal ? 'recebido_ajustado' : 'recebido';
    else if (aguarda) procedencia = 'aguardando_origem';
    else if (fonte === 'comparecimento') procedencia = 'comparecimento';
    const operacoes = uso.definicao.multiplo ? operacoesLista(uso, valor, fluxo, acao, config.resolucoes) : undefined;
    const original = fluxo.tipo === 'secretaria' ? fluxo.listasOriginais?.[id] : undefined;
    const chaves = original && 'lista' in original ? original.lista?.chaves : undefined;
    descritores[id] = {
      ...(operacoes && { operacoes_lista: operacoes }),
      ...(operacoes?.includes('selecionar_itens') && original?.multiplo && chaves && {
        itens_disponiveis: original.valor.map((valor, i) => ({ chave: chaves[i], valor })),
      }),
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
