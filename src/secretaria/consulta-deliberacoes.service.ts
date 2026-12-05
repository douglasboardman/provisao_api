import { ForbiddenException, HttpException, Injectable } from '@nestjs/common';
import { Prisma, resolucao_resultado } from '@prisma/client';
import { z } from 'zod';
import { SecretariaBaseService, type AtorSecretaria, type Tx } from './secretaria-base.service';
import { contextoDocumental, dataReuniaoAta, numeroFormatado, tabelasDocumentais } from './selecao-documental';
import { registrarEventoDocumental } from './operacao-documental';
import { validar } from './secretaria.dto';
import { acessoInstitucionalAtas } from './sigilo-ata';

const contexto = z.union([z.uuid(), z.literal('conselho'), z.literal('todos')]).default('conselho');
const filtros = z.object({
  contexto, tema: z.uuid().optional(), q: z.string().trim().min(1).max(255).optional(), pessoa: z.uuid().optional(),
  vinculo: z.enum(['arrolado', 'proponente', 'dissidente']).default('arrolado'),
  resultado: z.enum(resolucao_resultado).optional(), de: z.iso.date().optional(), ate: z.iso.date().optional(),
  pagina_textos: z.string().regex(/^\d{1,6}$/).transform(Number).default(0),
  pagina: z.string().regex(/^\d{1,6}$/).transform(Number).default(0),
}).strict().refine(f => !f.de || !f.ate || f.de <= f.ate, 'Informe um período válido.')
  .refine(f => !!f.pessoa || f.vinculo === 'arrolado', 'Selecione uma pessoa para filtrar o vínculo.');
const buscaPessoa = z.object({ contexto, q: z.string().trim().min(2).max(150).optional(), id: z.uuid().optional() })
  .strict().refine(f => !!f.q || !!f.id, 'Informe um nome ou uma pessoa.');
const tamanho = 25;
const idioma = Prisma.sql`'public.provisao_portugues'::regconfig`;

const teor = Prisma.sql`coalesce(v.conteudo->>'teor', '')`;
const transcricaoDisponivel = Prisma.sql`(d.estado = 'LEGADA_CONFERIDA' OR v.conteudo->>'composicao' IS NULL)
  AND btrim(${teor}) <> '' AND ${teor} ~ '[^[:space:]]'`;

function filtrarPessoa(f: z.infer<typeof filtros>) {
  if (!f.pessoa) return Prisma.empty;
  const relacao = f.vinculo === 'proponente' ? Prisma.sql`JOIN resolucao_proponente p ON p.arrolado_id = a.id AND p.resolucao_id = r.id`
    : f.vinculo === 'dissidente' ? Prisma.sql`JOIN resolucao_dissidente p ON p.arrolado_id = a.id AND p.resolucao_id = r.id AND NOT r.votacao_secreta`
    : Prisma.empty;
  return Prisma.sql`AND EXISTS (SELECT 1 FROM arrolado_documento a ${relacao}
    WHERE a.versao_id = r.versao_id AND a.pessoa_id = ${f.pessoa})`;
}

@Injectable()
export class ConsultaDeliberacoesService {
  constructor(private readonly base: SecretariaBaseService) {}

  private async atas(tx: Tx, ator: AtorSecretaria, origem: string) {
    const conta = await this.base.operador(tx, ator, true);
    const acesso = await acessoInstitucionalAtas(tx, conta.igreja_id, conta.pessoa_id);
    if (!acesso.conselheiro) throw new ForbiddenException('Consulta disponível aos membros em exercício do Conselho.');
    const visiveis = [...acesso.permissoes].filter(([, p]) => p.ler).map(([id]) => id);
    return Prisma.sql`${tabelasDocumentais} JOIN orgao_interno o ON o.id = c.orgao_id
      WHERE d.igreja_id = ${conta.igreja_id} AND d.tipo = 'ATA' AND d.excluido_em IS NULL
        AND d.estado IN ('APROVADO','EXPEDIDO','LEGADA_CONFERIDA') AND v.numero = d.versao_atual
        AND v.congelado_em IS NOT NULL AND ${visiveis.length ? Prisma.sql`d.contexto_id IN (${Prisma.join(visiveis)})` : Prisma.sql`false`}
        ${origem === 'conselho' ? Prisma.sql`AND o.tipo = 'CONSELHO'` : origem === 'todos' ? Prisma.empty : Prisma.sql`AND c.id = ${origem}`}`;
  }

  pessoas(ator: AtorSecretaria, entrada: unknown) {
    const f = validar(buscaPessoa, entrada);
    return this.base.prisma.$transaction(async tx => {
      const atas = await this.atas(tx, ator, f.contexto);
      return tx.$queryRaw<{ id: string; nome: string; nomes: string[]; contexto: string; numero: string | null; data: string; papeis: string[] }[]>`
        WITH versoes AS (SELECT v.id, coalesce(${contextoDocumental}, c.nome) AS contexto, ${numeroFormatado} AS numero,
          coalesce(${dataReuniaoAta}, to_char(v.data_documento, 'YYYY-MM-DD')) AS data ${atas}
          AND (EXISTS (SELECT 1 FROM resolucao r WHERE r.versao_id = v.id)
          OR (${transcricaoDisponivel})))
        , ocorrencias AS (
          SELECT a.pessoa_id AS id, a.retrato->>'nome' AS nome, v.contexto, v.numero, v.data, a.papeis,
            row_number() OVER (PARTITION BY a.pessoa_id ORDER BY v.data DESC, v.id) AS ordem
          FROM versoes v JOIN arrolado_documento a ON a.versao_id = v.id
          WHERE a.retrato->>'nome' IS NOT NULL AND
            ${f.q ? Prisma.sql`strpos(lower(public.unaccent(a.retrato->>'nome')), lower(public.unaccent(${f.q}))) > 0`
                 : Prisma.sql`a.pessoa_id = ${f.id}`}
        )
        SELECT o.id, o.nome, n.nomes, o.contexto, o.numero, o.data, o.papeis
        FROM ocorrencias o JOIN (SELECT id, array_agg(DISTINCT nome ORDER BY nome) AS nomes FROM ocorrencias GROUP BY id) n USING (id)
        WHERE o.ordem = 1
        ORDER BY nome, id LIMIT 40`;
    }, { isolationLevel: 'RepeatableRead' });
  }

  private async transcricoes(tx: Tx, atas: Prisma.Sql, f: z.infer<typeof filtros>) {
    if ((!f.q && !f.pessoa) || f.resultado || f.tema || f.vinculo !== 'arrolado')
      return { total: 0, itens: [], pagina: f.pagina_textos };
    const termo = Prisma.sql`plainto_tsquery(${idioma}, ${f.q ?? ''})`;
    const data = Prisma.sql`coalesce(${dataReuniaoAta}, to_char(v.data_documento, 'YYYY-MM-DD'))`;
    const [resultado] = await tx.$queryRaw<{total: number; itens: Prisma.JsonArray}[]>`
      WITH fontes AS (
        SELECT v.id AS versao_id, d.id AS documento_id, c.id AS contexto_id, ${contextoDocumental} AS contexto,
          ${numeroFormatado} AS numero, v.assunto, ${data} AS data, ${dataReuniaoAta} IS NULL AS data_documental, ${teor} AS teor
        ${atas}
        AND ${transcricaoDisponivel}
        AND NOT EXISTS (SELECT 1 FROM resolucao r WHERE r.versao_id = v.id)
        ${f.q ? Prisma.sql`AND to_tsvector(${idioma}, ${teor}) @@ ${termo}` : Prisma.empty}
        ${f.de ? Prisma.sql`AND ${data} >= ${f.de}` : Prisma.empty}
        ${f.ate ? Prisma.sql`AND ${data} <= ${f.ate}` : Prisma.empty}
        ${f.pessoa ? Prisma.sql`AND EXISTS (SELECT 1 FROM arrolado_documento p WHERE p.versao_id = v.id AND p.pessoa_id = ${f.pessoa})` : Prisma.empty}
      ), ocorrencias AS (
        SELECT f.versao_id, f.documento_id, f.contexto_id, f.contexto, f.numero, f.assunto, f.data, f.data_documental,
          p.linha, p.paragrafo FROM fontes f CROSS JOIN LATERAL (
            SELECT linha, paragrafo FROM regexp_split_to_table(f.teor, chr(10)) WITH ORDINALITY AS partes(paragrafo, linha)
            WHERE paragrafo ~ '[^[:space:]]' AND btrim(paragrafo) <> ''
            ${f.q ? Prisma.sql`AND to_tsvector(${idioma}, paragrafo) @@ ${termo}` : Prisma.empty}
            ORDER BY linha LIMIT 1
          ) p
      ), pagina AS (SELECT * FROM ocorrencias ORDER BY data DESC, documento_id LIMIT ${tamanho} OFFSET ${f.pagina_textos * tamanho})
      SELECT (SELECT count(*)::int FROM ocorrencias) AS total,
        coalesce((SELECT jsonb_agg((to_jsonb(p) - 'paragrafo') || jsonb_build_object('trecho',
          ${f.q ? Prisma.sql`ts_headline(${idioma}, p.paragrafo, ${termo}, 'StartSel="", StopSel="", MaxWords=40, MinWords=15, MaxFragments=2')`
               : Prisma.sql`left(p.paragrafo, 320)`}) ORDER BY p.data DESC, p.documento_id) FROM pagina p), '[]') AS itens`;
    return { ...resultado, pagina: f.pagina_textos };
  }

  async consultar(ator: AtorSecretaria, entrada: unknown) {
    const inicio = performance.now();
    let resultado = 'falha';
    try {
      const f = validar(filtros, entrada);
      const resposta = await this.buscar(ator, f);
      resultado = resposta.total || resposta.transcricoes.total ? 'com_resultados' : 'vazia';
      return resposta;
    } catch (erro) {
      if (erro instanceof HttpException && erro.getStatus() < 500) resultado = 'recusada';
      throw erro;
    } finally {
      registrarEventoDocumental('consulta_deliberacoes', { motivo: resultado, duracao_ms: Math.round(performance.now() - inicio) });
    }
  }

  private buscar(ator: AtorSecretaria, f: z.infer<typeof filtros>) {
    return this.base.prisma.$transaction(async tx => {
      const atas = await this.atas(tx, ator, f.contexto);
      const data = Prisma.sql`coalesce(${dataReuniaoAta}, to_char(v.data_documento, 'YYYY-MM-DD'))`;
      const pesquisa = f.q ? Prisma.sql`CROSS JOIN LATERAL (
        SELECT campo, valor, prioridade FROM (
          SELECT * FROM (VALUES
          ('Assunto', r.assunto, 4), ('Texto deliberado', r.texto_deliberado, 3),
          ('Item de pauta', pauta.descricao, 2), ('Proposta', r.texto_proposta, 1)
          ) AS texto(campo, valor, prioridade)
          UNION ALL
          SELECT 'Tema', t.nome || coalesce(' · ' || nullif(array_to_string(t.sinonimos, ', '), ''), ''), 2
          FROM tema_resolucao tr JOIN tema_deliberacao t ON t.id = tr.tema_id AND t.igreja_id = tr.igreja_id
          WHERE tr.resolucao_id = r.id
        ) campos
        WHERE to_tsvector(${idioma}, valor) @@ termo.consulta
        ORDER BY prioridade DESC, campo, valor LIMIT 1
      ) achado` : Prisma.empty;
      const resultados = Prisma.sql`
        WITH atas AS (
          SELECT v.id, v.documento_id, c.id AS contexto_id, coalesce(${contextoDocumental}, c.nome) AS contexto,
            ${numeroFormatado} AS numero, ${data} AS data, ${dataReuniaoAta} IS NULL AS data_documental,
            c.nome AS orgao, (${transcricaoDisponivel}) AS tem_transcricao,
            v.fonte_congelada #> '{pauta_resolucoes,itens}' AS pauta_resolucoes,
            v.fonte_congelada #> '{reuniao,itens_pauta}' AS pauta_reuniao
          ${atas}
          ${f.de ? Prisma.sql`AND ${data} >= ${f.de}` : Prisma.empty}
          ${f.ate ? Prisma.sql`AND ${data} <= ${f.ate}` : Prisma.empty}
        ), encontrados AS (
          SELECT r.id, a.id AS versao_id, a.documento_id, a.contexto_id, a.contexto, a.numero, a.data, a.data_documental,
            r.ordem, r.assunto, r.resultado, r.eficaz,
            ${f.q ? Prisma.sql`achado.campo, achado.valor, achado.prioridade` : Prisma.sql`
              CASE WHEN r.texto_deliberado IS NULL THEN 'Proposta' ELSE 'Texto deliberado' END AS campo,
              coalesce(r.texto_deliberado, r.texto_proposta) AS valor, 0 AS prioridade`}
          FROM atas a JOIN resolucao r ON r.versao_id = a.id
          ${f.q ? Prisma.sql`CROSS JOIN (SELECT plainto_tsquery(${idioma}, ${f.q}) AS consulta) termo
            LEFT JOIN LATERAL (SELECT item->>'descricao' AS descricao FROM jsonb_array_elements(
              coalesce(nullif(a.pauta_resolucoes, 'null'), nullif(a.pauta_reuniao, 'null'), '[]')
            ) item WHERE item->>'id' = r.item_pauta_id LIMIT 1) pauta ON true` : Prisma.empty}
          ${pesquisa}
          WHERE true ${filtrarPessoa(f)}
          ${f.tema ? Prisma.sql`AND EXISTS (SELECT 1 FROM tema_resolucao tr WHERE tr.resolucao_id = r.id AND tr.tema_id = ${f.tema})` : Prisma.empty}
          ${f.resultado ? Prisma.sql`AND r.resultado = ${f.resultado}::resolucao_resultado` : Prisma.empty}
        )`;
      // Conta e página partilham a mesma seleção. Calcula os trechos somente para a página pedida.
      const [pagina] = await tx.$queryRaw<{total: number; atas: number; atas_sem_resolucao: number; cobertura: Prisma.JsonArray; itens: Prisma.JsonArray}[]>`${resultados},
        cobertura AS (
          SELECT a.contexto_id, a.orgao, count(*)::int AS total, count(r.presente)::int AS com_deliberacoes,
            count(*) FILTER (WHERE r.presente IS NULL AND a.tem_transcricao)::int AS apenas_transcricao,
            count(*) FILTER (WHERE r.presente IS NULL AND NOT a.tem_transcricao)::int AS a_conferir
          FROM atas a LEFT JOIN LATERAL (SELECT 1 AS presente FROM resolucao WHERE versao_id = a.id LIMIT 1) r ON true
          GROUP BY a.contexto_id, a.orgao
        ), pagina AS (SELECT * FROM encontrados ORDER BY prioridade DESC, data DESC, documento_id, ordem
          LIMIT ${tamanho} OFFSET ${f.pagina * tamanho})
        SELECT (SELECT count(*)::int FROM encontrados) AS total, (SELECT count(*)::int FROM atas) AS atas,
          (SELECT coalesce(sum(total - com_deliberacoes), 0)::int FROM cobertura) AS atas_sem_resolucao,
          coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.orgao, c.contexto_id) FROM cobertura c), '[]') AS cobertura,
          coalesce((SELECT jsonb_agg((to_jsonb(p) - 'valor' - 'prioridade') || jsonb_build_object('temas',
            ARRAY(SELECT t.nome FROM tema_resolucao tr JOIN tema_deliberacao t ON t.id = tr.tema_id
              WHERE tr.resolucao_id = p.id ORDER BY t.nome_normalizado), 'trecho',
            ${f.q ? Prisma.sql`ts_headline(${idioma}, p.valor, plainto_tsquery(${idioma}, ${f.q}),
              'StartSel="", StopSel="", MaxWords=40, MinWords=15, MaxFragments=2')` : Prisma.sql`left(p.valor, 320)`})
            ORDER BY p.prioridade DESC, p.data DESC, p.documento_id, p.ordem) FROM pagina p), '[]') AS itens`;
      return { ...pagina, pagina: f.pagina, tamanho, transcricoes: await this.transcricoes(tx, atas, f) };
    }, { isolationLevel: 'RepeatableRead' });
  }
}
