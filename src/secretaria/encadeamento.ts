import { z } from 'zod';
import { itemLocal, selecionarItens } from './listas-de-origem';
import { permissoesAtasDaConta } from './sigilo-ata';
import { identificacaoDocumento } from './numeracao-ata-livro';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { valoresPaginaSchema, type ValoresPagina } from './composicao-pagina';
import { configuracaoSchema, limparItemPauta, validar, type ConfiguracaoModelo, type VersaoInput } from './secretaria.dto';
import type { AtorSecretaria, SecretariaBaseService, Tx } from './secretaria-base.service';

type Regra = NonNullable<ConfiguracaoModelo['antecedentes']>[number];
function compativel(regra: Regra, destino: ConfiguracaoModelo, origem: Pick<ConfiguracaoModelo, 'definicoes'>) {
  return Object.entries(regra.campos).every(([id, fonte]) => {
    const d = destino.definicoes?.[id], o = origem.definicoes?.[fonte];
    return d?.origem === 'manual' && !d.manual_do_modelo && !!o && o.tipo === d.tipo && o.multiplo === d.multiplo;
  });
}

export async function validarEncadeamento(tx: Tx, igreja_id: string, contexto_id: string, modelo: string, config: ConfiguracaoModelo) {
  const regras = config.antecedentes ?? [];
  const pautas = new Set(Object.entries(config.definicoes ?? {}).filter(([, campo]) => campo.origem === 'pauta_reuniao').map(([id]) => id));
  if (!regras.length) return [...pautas];
  const ids = regras.map(r => r.modelo_id);
  if (config.motivador === 'NAO_PERMITE' || new Set(ids).size !== ids.length) throw new BadRequestException('Confira os modelos antecedentes e a política de vínculo.');
  const modelos = await tx.modelo_documento.findMany({ where: { igreja_id, contexto_id, id: { in: ids } },
    select: { id: true, versoes: { take: 1, orderBy: { numero: 'desc' }, select: { configuracao: true } } } });
  for (const regra of regras) {
    const versao = modelos.find(m => m.id === regra.modelo_id)?.versoes[0];
    const origem = versao && validar(configuracaoSchema, versao.configuracao);
    if (!origem || !compativel(regra, config, origem)) {
      throw new BadRequestException('Modelo antecedente indisponível ou campos incompatíveis. Confira os tipos e a multiplicidade.');
    }
    for (const [destino, id] of Object.entries(regra.campos)) {
      if (origem.definicoes?.[id]?.origem === 'pauta_reuniao' || origem.campos_pauta?.includes(id)) pautas.add(destino);
    }
  }
  // Versões históricas também podem originar documentos. UNION visita cada modelo uma vez.
  const ciclo = await tx.$queryRaw<{ existe: boolean }[]>`
    WITH RECURSIVE caminho(id) AS (
      SELECT unnest(${ids}::text[])
      UNION
      SELECT regra->>'modelo_id' FROM caminho c
        JOIN modelo_documento_versao v ON v.modelo_id=c.id AND v.igreja_id=${igreja_id} AND v.contexto_id=${contexto_id}
        CROSS JOIN LATERAL jsonb_array_elements(v.configuracao->'antecedentes') regra
    ) SELECT EXISTS(SELECT 1 FROM caminho WHERE id=${modelo}) AS existe`;
  if (ciclo[0].existe) throw new BadRequestException('O encadeamento criaria um ciclo entre modelos.');
  return [...pautas];
}

// A busca e a escolha final consideram os tipos guardados em cada versão publicada.
export async function versoesElegiveis(tx: Tx, igreja_id: string, contexto_id: string, config: ConfiguracaoModelo) {
  const regras = config.antecedentes ?? [];
  if (!regras.length) return [];
  const porModelo = new Map(regras.map(r => [r.modelo_id,r]));
  const candidatas = await tx.$queryRaw<{ id: string; modelo_id: string; definicoes: ConfiguracaoModelo['definicoes'] }[]>`
    SELECT id, modelo_id, configuracao->'definicoes' AS definicoes
    FROM modelo_documento_versao WHERE igreja_id=${igreja_id} AND contexto_id=${contexto_id}
      AND modelo_id = ANY(${[...porModelo.keys()]}::text[])`;
  return candidatas.filter(v => compativel(porModelo.get(v.modelo_id)!, config, v)).map(v => v.id);
}

const pautaCongelada = z.object({ reuniao: z.object({
  id: z.uuid(), itens_pauta: z.array(z.object({ id: z.uuid(), descricao: z.string() })),
}) });

// O retrato da sessão permite identificar uma descrição única, mesmo quando o campo guarda só o texto.
function referenciasDoRetrato(retrato: unknown, reuniao: string, valores: readonly unknown[]) {
  const dados = pautaCongelada.safeParse(retrato);
  if (!dados.success || dados.data.reuniao.id !== reuniao) return [];
  const referencias = new Map<string, string | null>();
  for (const item of dados.data.reuniao.itens_pauta) {
    const descricao = limparItemPauta(item.descricao);
    referencias.set(descricao, referencias.has(descricao) ? null : item.id);
  }
  const vistos = new Set<string>();
  for (const valor of valores) {
    if (typeof valor !== 'string') continue;
    const descricao = limparItemPauta(valor);
    if (vistos.has(descricao)) referencias.set(descricao, null);
    vistos.add(descricao);
  }
  return valores.map(v => typeof v === 'string' ? referencias.get(limparItemPauta(v)) : undefined);
}

export async function copiarOrigem(tx: Tx, base: SecretariaBaseService, a: AtorSecretaria, contexto: string, restrito: boolean,
  config: ConfiguracaoModelo, origemId: string, historica: boolean, reuniaoAta?: string) {
  const fonte = await tx.documento_versao.findFirst({ where: { id: origemId, igreja_id: a.igreja_id, contexto_id: contexto, congelado_em: { not: null } },
    select: { id: true, numero: true, assunto: true, data_documento: true, numero_original: true, fonte_congelada: true, conteudo: true, reuniao_id: true, modelo: { select: { modelo_id: true, finalidade: true, configuracao: true } },
      documento: { select: { tipo: true, restrito: true, estado: true, versao_atual: true, numero: true, identificacao_livro: true, sigla: true, ano: true } } } });
  const regra = config.antecedentes?.find(r => r.modelo_id === fonte?.modelo?.modelo_id);
  if (!fonte?.modelo || !regra || (reuniaoAta && (fonte.reuniao_id !== reuniaoAta || fonte.modelo.finalidade !== 'CONVOCACAO')) || (fonte.documento.restrito && !restrito) ||
    (!historica && (fonte.documento.estado !== 'EXPEDIDO' || fonte.numero !== fonte.documento.versao_atual))) {
    throw new BadRequestException('Documento anterior indisponível para este modelo e contexto.');
  }
  if (fonte.documento.restrito) {
    if (fonte.documento.tipo === 'ATA') {
      if (!(await permissoesAtasDaConta(tx, a.igreja_id, a.sub)).get(contexto)?.ler)
        throw new BadRequestException('Documento anterior indisponível para este modelo e contexto.');
    } else {
      await base.competente(tx, a, contexto, 'pode_consultar_restritos');
    }
  }
  const modeloOrigem = validar(configuracaoSchema, fonte.modelo.configuracao);
  if (!compativel(regra, config, modeloOrigem)) throw new BadRequestException('Campos incompatíveis com a versão do documento anterior.');
  const valores = validar(valoresPaginaSchema, (fonte.conteudo as VersaoInput['conteudo']).valores ?? {});
  const copiados = validar(valoresPaginaSchema, Object.fromEntries(Object.entries(regra.campos).map(([id, campo_id]) => {
    const d = config.definicoes![id];
    const campo = valores[campo_id];
    const valor = campo?.valor ?? (d.multiplo ? [] : null);
    const lista = campo && 'lista' in campo ? campo.lista : undefined;
    const reuniaoPauta = modeloOrigem.definicoes?.[campo_id]?.origem === 'pauta_reuniao' ? fonte.reuniao_id :
      campo?.origem.tipo === 'documento_anterior' ? campo.origem.reuniao_pauta_id : undefined;
    const publicadas = lista?.selecao ?? lista?.chaves;
    const vinculos = new Map(lista?.vinculos_pauta?.map(v => [v.ocorrencia, v.item_id]));
    const retrato = !lista && reuniaoPauta && campo?.origem.tipo === 'sistema' && campo.origem.chave === 'pauta_reuniao' &&
      campo.origem.registro_id === reuniaoPauta && !campo.ajustado_manualmente && Array.isArray(valor)
      ? referenciasDoRetrato(fonte.fonte_congelada, reuniaoPauta, valor) : [];
    const chaves = Array.isArray(valor) ? valor.map((_, i) => {
      const chave = publicadas?.[i];
      if (typeof chave === 'string' && !itemLocal(chave)) return chave;
      if (typeof chave === 'number') return vinculos.get(chave) ?? i;
      return retrato[i] ?? i;
    }) : undefined;
    return [id, { tipo: d.tipo, multiplo: d.multiplo, valor, ...(chaves && { lista: { chaves } }),
      origem: { tipo: 'documento_anterior', versao_id: fonte.id, campo_id, ...(reuniaoPauta && { reuniao_pauta_id: reuniaoPauta }) }, ajustado_manualmente: false }];
  })));
  const d = fonte.documento;
  const numero = fonte.numero_original ?? identificacaoDocumento(d);
  const data = fonte.data_documento.toISOString().slice(0,10).split('-').reverse().join('/');
  return { valores: copiados, antecedente: { versao_id: fonte.id, identificacao: [numero, data, fonte.assunto, 'v'+fonte.numero].join(' · ') } };
}

export async function resolverOrigem(tx: Tx, base: SecretariaBaseService, a: AtorSecretaria, contexto: string, restrito: boolean,
  config: ConfiguracaoModelo, v: VersaoInput, atualId?: string, reuniaoAta?: string, novoDocumento = false) {
  const anterior = atualId ? await tx.documento_versao.findFirst({ where: { id: atualId, igreja_id: a.igreja_id, contexto_id: contexto },
    select: { modelo_versao_id: true, motivador_id: true, reuniao_id: true, conteudo: true } }) : null;
  const salvos = (anterior?.conteudo as VersaoInput['conteudo'] | undefined)?.valores ?? {};
  const mesma = anterior?.reuniao_id === v.reuniao_id && anterior?.motivador_id === v.motivador_id && anterior?.modelo_versao_id === v.modelo_versao_id;
  const encadeado = !!config.antecedentes?.length;
  if (encadeado && config.motivador === 'OBRIGATORIO' && !v.motivador_id) throw new BadRequestException('Selecione o documento anterior exigido pelo modelo.');
  const historica = mesma && !novoDocumento;
  const previa = encadeado && v.motivador_id ? await copiarOrigem(tx, base, a, contexto, restrito, config, v.motivador_id, historica, reuniaoAta) : null;
  if (previa) v.conteudo.antecedente = previa.antecedente;
  else delete v.conteudo.antecedente;
  const originais = previa?.valores ?? {};
  const copiados = { ...originais };
  if (anterior && !mesma && !v.confirmar_troca_origem && Object.entries(salvos).some(([id, c]) => (c.ajustado_manualmente || ('lista' in c && (c.lista?.selecao !== undefined || !!c.lista?.vinculos_pauta))) && (copiados[id] || c.origem.tipo === 'documento_anterior'))) {
    throw new ConflictException('Confirme a troca da origem para substituir campos ajustados manualmente.');
  }
  for (const [id, copia] of Object.entries(copiados)) {
    const recebido = v.conteudo.valores?.[id], origem = recebido?.origem;
    if (origem && (origem.tipo !== 'documento_anterior' || copia.origem.tipo !== 'documento_anterior' ||
        origem.versao_id !== copia.origem.versao_id || origem.campo_id !== copia.origem.campo_id)) throw new BadRequestException('A origem informada para o campo não corresponde ao documento selecionado.');
    if (recebido && (recebido.tipo !== copia.tipo || recebido.multiplo !== copia.multiplo)) throw new BadRequestException('Tipo de campo incompatível com a origem.');
    const informaAjuste = recebido && (recebido.ajustado_manualmente || ('lista' in recebido && recebido.lista));
    const ajuste = informaAjuste ? recebido : mesma ? salvos[id] : undefined;
    if (!ajuste || copia.origem.tipo !== 'documento_anterior') continue;
    if ('lista' in copia && copia.lista && 'lista' in ajuste && ajuste.lista) {
      const chavesFonte = copia.lista.chaves;
      if (ajuste.lista.chaves.length !== chavesFonte.length || ajuste.lista.chaves.some((chave, i) => chave !== chavesFonte[i]))
        throw new BadRequestException('As referências da lista não correspondem ao campo da versão de origem.');
      const temRedacao = ajuste.lista.editados?.length || ajuste.lista.selecao?.some(itemLocal);
      const resultado = selecionarItens<string | number | boolean>(copia.valor, chavesFonte, ajuste.lista.selecao,
        temRedacao ? { valores: ajuste.valor, editados: ajuste.lista.editados ?? [] } : undefined);
      const vinculos = ajuste.lista.vinculos_pauta;
      if (vinculos) {
        if (!reuniaoAta || copia.origem.reuniao_pauta_id !== reuniaoAta ||
          await tx.item_pauta_reuniao.count({ where: { igreja_id: a.igreja_id, contexto_id: contexto, reuniao_id: reuniaoAta,
            id: { in: vinculos.map(v => v.item_id) } } }) !== vinculos.length)
          throw new BadRequestException('Confira a associação dos itens com a pauta da reunião.');
      }
      copiados[id] = validar(valoresPaginaSchema, { [id]: { ...copia, ...resultado,
        lista: { ...resultado.lista, ...(vinculos && { vinculos_pauta: vinculos }) },
        ajustado_manualmente: !!resultado.lista.editados?.length || !!resultado.lista.selecao?.some(itemLocal) } })[id];
    } else if (ajuste.ajustado_manualmente) {
      if (ajuste.multiplo) throw new BadRequestException('Confirme os itens da lista recebida.');
      copiados[id] = { ...ajuste, origem: copia.origem };
    }
  }
  return { originais, copiados };
}
