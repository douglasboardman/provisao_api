import { ConflictException } from '@nestjs/common';
import { marcadorCampoPorCodigo, regioesPagina, trechosPorLocal, type LocalCampo, type Ocorrencia } from './composicao-pagina';
import { regraExigenciaCampo, type Exigencia } from './exigencias-campos';
import { configuracaoSchema, type ConfiguracaoModelo, type TipoCampo } from './secretaria.dto';

type Definicao = NonNullable<ConfiguracaoModelo['definicoes']>[string];
type Referencia = LocalCampo & { ocorrencia: Ocorrencia };
type FontePropria =
  | { tipo: 'manual'; modo: 'redator' | 'metadados' }
  | { tipo: 'sistema'; chave: Exclude<Definicao['origem'], 'manual'> }
  | { tipo: 'comparecimento'; lista_id: string };
type FonteModelo = FontePropria | {
  tipo: 'documento_anterior'; vinculos: { modelo_id: string; campo_id: string }[]; sem_vinculo: FontePropria | null;
};

export type UsoCampoModelo = {
  campo_id: string; escopo: 'modelo' | 'biblioteca'; definicao: Definicao;
  fonte: FonteModelo; exigencia: Exigencia; referencias: Referencia[];
} | {
  codigo: string; escopo: 'codigo'; tipo: TipoCampo; fonte: { tipo: 'codigo' }; exigencia: Exigencia; referencias: LocalCampo[];
};

function adicionar<T>(mapa: Map<string, T[]>, id: string, item: T) {
  const itens = mapa.get(id);
  if (itens) itens.push(item);
  else mapa.set(id, [item]);
}

function fonteDoModelo(campo: Definicao, lista: string | undefined): FontePropria {
  if (lista) return { tipo: 'comparecimento', lista_id: lista };
  if (campo.origem !== 'manual') return { tipo: 'sistema', chave: campo.origem };
  return { tipo: 'manual', modo: campo.manual_do_modelo || campo.preenchimento_manual ? 'redator' : 'metadados' };
}

// Lê somente o retrato da versão. O valor da minuta, sua procedência efetiva e as permissões pertencem a outro fluxo.
export function usosCamposModelo(config: ConfiguracaoModelo): UsoCampoModelo[] {
  const porId = new Map<string, Referencia[]>();
  const porCodigo = new Map<string, LocalCampo[]>();
  function lerCodigos(texto: string, local: LocalCampo) {
    for (const marca of texto.matchAll(marcadorCampoPorCodigo)) adicionar(porCodigo, marca[1], local);
  }

  for (const { local, trechos } of trechosPorLocal(config.composicao_padrao)) {
    // A substituição de códigos une trechos com estilos diferentes. Campos e outras inserções interrompem o texto.
    let texto = '';
    for (const trecho of trechos) {
      if (trecho.tipo === 'texto') { texto += trecho.texto; continue; }
      if (local.regiao !== 'nota') lerCodigos(texto, local);
      texto = '';
      if (trecho.tipo === 'campo') adicionar(porId, trecho.campo_id, { ...local, ocorrencia: trecho });
    }
    // As notas resolvem ocorrências tipadas e conservam códigos literais.
    if (local.regiao !== 'nota') lerCodigos(texto, local);
  }
  for (const regiao of regioesPagina) {
    for (const bloco of config.estrutura_padrao?.[regiao] ?? []) {
      const textos = bloco.tipo === 'TEXTO' ? [bloco.texto] : bloco.tipo === 'LISTA' ? bloco.itens : bloco.tipo === 'TABELA' ? bloco.linhas.flat() : [];
      for (const texto of textos) lerCodigos(texto, { regiao });
    }
  }

  const listas = new Map(config.listas_comparecentes?.map(lista => [lista.id, lista]));
  const antecedentes = new Map<string, { modelo_id: string; campo_id: string }[]>();
  for (const regra of config.antecedentes ?? []) {
    for (const [destino, campo_id] of Object.entries(regra.campos)) adicionar(antecedentes, destino, { modelo_id: regra.modelo_id, campo_id });
  }
  const ids = new Set([...porId.keys(), ...Object.keys(config.definicoes ?? {}), ...(config.obrigatorios_biblioteca ?? []),
    ...(config.obrigatorios_no_texto ?? []), ...antecedentes.keys(), ...listas.keys()]);
  const usos: UsoCampoModelo[] = [];
  for (const id of ids) {
    const lista = listas.get(id);
    const campo: Definicao | undefined = config.definicoes?.[id] ?? (lista && {
      nome: lista.nome, tipo: 'texto', origem: 'manual', multiplo: true, manual_do_modelo: true,
    });
    const referencias = porId.get(id) ?? [];
    if (!campo) throw new ConflictException('A versão do modelo contém um campo sem definição: ' + id);
    const propria = fonteDoModelo(campo, lista?.id);
    const vinculos = antecedentes.get(id);
    const fonte: FonteModelo = vinculos ? { tipo: 'documento_anterior', vinculos, sem_vinculo: config.motivador === 'OPCIONAL' ? propria : null } : propria;
    usos.push({ campo_id: id, definicao: campo, escopo: campo.manual_do_modelo ? 'modelo' : 'biblioteca',
      exigencia: regraExigenciaCampo(config, id), referencias, fonte });
  }
  const exigidos = new Set(config.campos_obrigatorios);
  for (const codigo of new Set([...porCodigo.keys(), ...exigidos, ...Object.keys(config.tipos_campos ?? {})])) {
    const referencias = porCodigo.get(codigo) ?? [];
    usos.push({ codigo, escopo: 'codigo', tipo: config.tipos_campos?.[codigo] ?? 'TEXTO', fonte: { tipo: 'codigo' },
      exigencia: exigidos.has(codigo) ? 'documento' : 'no_texto', referencias });
  }
  return usos;
}

type VersaoParaLeitura = { configuracao: unknown };

function comUsosDaVersao<T extends VersaoParaLeitura>(versao: T) {
  const config = configuracaoSchema.safeParse(versao.configuracao);
  if (!config.success) throw new ConflictException('A configuração armazenada do modelo é inválida.');
  return { ...versao, usos_campos: usosCamposModelo(config.data) };
}

export function comUsosCamposModelo<T extends { versoes: VersaoParaLeitura[]; rascunho?: VersaoParaLeitura | null }>(modelo: T) {
  return { ...modelo, versoes: modelo.versoes.map(comUsosDaVersao),
    ...(modelo.rascunho && { rascunho: comUsosDaVersao(modelo.rascunho) }) };
}
