import { modelo_dashboard, oficio_tipo, type orgao_interno, Prisma } from '@prisma/client';
import { recursosDaSessao } from '../feature-flags/feature-flags';
import { periodoMandato } from '../oficiais/mandatos-vigentes';
import { acessoInstitucional, fichaNominal, periodoOrgao } from '../orgaos/acesso-sociedades';
import { composicaoNaTransacao } from '../orgaos/composicao.service';
import { numeroFormatado, tabelasDocumentais } from '../secretaria/selecao-documental';
import type { SecretariaBaseService } from '../secretaria/secretaria-base.service';
import { contextosDasAtasRestritas, visibilidadeDocumentosSql } from '../secretaria/visibilidade-documentos';
import { membresiaDashboard, periodosAte } from './dashboard-membresia';
import type { Ator, Conta, Servico, Tx } from './politica';

async function fluxoFinanceiro(tx: Tx, igreja: string, dia: string) {
  const mesCorrente = dia.slice(0, 7);
  const totais = await tx.$queryRaw<{ mes: string; receitas: Prisma.Decimal; despesas: Prisma.Decimal }[]>`
    SELECT to_char(data_transacao, 'YYYY-MM') AS mes,
      SUM(CASE WHEN tipo_transacao = 'RECEITA' THEN valor ELSE 0 END) AS receitas,
      SUM(CASE WHEN tipo_transacao = 'DESPESA' THEN valor ELSE 0 END) AS despesas
    FROM lancamentos WHERE igreja_id = ${igreja} AND data_transacao <= ${dia}::date
    GROUP BY 1 ORDER BY 1 DESC LIMIT 13`;
  const porMes = new Map(totais.map((t) => [t.mes, t]));
  function valores(mes: string) {
    const total = porMes.get(mes);
    return { mes, receitas: Number(total?.receitas ?? 0), despesas: Number(total?.despesas ?? 0) };
  }

  const ultimoEncerrado = totais.find((t) => t.mes < mesCorrente);
  const primeiroDisponivel = totais.at(-1)?.mes;
  const historico =
    ultimoEncerrado && primeiroDisponivel
      ? periodosAte(ultimoEncerrado.mes + '-01', 12, 1)
          .filter((p) => p.mes >= primeiroDisponivel)
          .map((p) => valores(p.mes))
      : [];
  return { historico, mes_corrente: valores(mesCorrente) };
}

function oficiaisDashboard(tx: Tx, igrejaId: string, dia: string) {
  return tx.$queryRaw<{ id: string; nome: string; tipo: oficio_tipo; vigente: boolean; posse: Date | null; termino: Date | null }[]>`
    WITH periodos AS (
      SELECT o.pessoa_id AS id, p.nome_completo AS nome, o.tipo, o.ativo, o.id AS oficial_id,
        COALESCE(v.data_inicio, m.data_posse) AS posse,
        COALESCE(v.data_fim, m.termino_efetivo, m.termino_previsto) AS termino
      FROM oficial o
      JOIN pessoas p ON p.id = o.pessoa_id AND p.igreja_id = o.igreja_id
      LEFT JOIN mandato_oficial m ON o.tipo <> 'PRESBITERO_DOCENTE' AND m.oficial_id = o.id AND m.igreja_id = o.igreja_id
        AND m.data_posse <= ${dia}::date
      LEFT JOIN vinculo_pastoral v ON o.tipo = 'PRESBITERO_DOCENTE' AND v.oficial_id = o.id AND v.igreja_id = o.igreja_id
        AND v.exercicio_institucional AND v.data_inicio <= ${dia}::date
      WHERE o.igreja_id = ${igrejaId}
    ), situacoes AS (
      SELECT *, posse IS NOT NULL AND (termino IS NULL OR termino >= ${dia}::date) AS vigente FROM periodos
    ), quadro AS (
      SELECT DISTINCT ON (id) id, nome, tipo, posse, termino, vigente
      FROM situacoes
      ORDER BY id, vigente DESC,
        CASE WHEN vigente AND tipo = 'PRESBITERO_DOCENTE' THEN posse ELSE termino END DESC NULLS LAST,
        posse DESC NULLS LAST, ativo DESC, oficial_id, termino DESC NULLS LAST
    )
    SELECT id, nome, tipo, posse, termino, vigente
    FROM quadro
    ORDER BY CASE
        WHEN NOT vigente THEN 4
        WHEN tipo = 'PRESBITERO_DOCENTE' THEN 1
        WHEN tipo = 'PRESBITERO_REGENTE' THEN 2
        WHEN tipo = 'DIACONO' THEN 3
      END,
      CASE WHEN vigente THEN termino END ASC NULLS LAST,
      CASE WHEN NOT vigente THEN termino END DESC NULLS LAST, nome, id`;
}

async function orgaosDashboard(tx: Tx, conta: Conta, dia: string, secretaria: SecretariaBaseService) {
  const igreja_id = conta.igreja_id;
  const acesso = await acessoInstitucional(tx, conta, dia, secretaria.atuacao);
  if (conta.perfil === 'COMUM' && !acesso.geral && !acesso.poder && !acesso.oficiais.length && !acesso.unidades.length && !acesso.orgaos.length) return null;
  const ativos = await tx.orgao_interno.findMany({ where: { igreja_id, ativo: true },
    select: { id: true, nome: true, sigla: true, tipo: true, tipo_padrao: true, gestao_presidencial: true }, orderBy: [{ nome: 'asc' }, { id: 'asc' }] });
  const orgaos = ativos.filter(o => fichaNominal(acesso, o));
  return { orgaos, acesso };
}

async function incluirIntegrantes(tx: Tx, igreja: string, dia: string, orgaos: Pick<orgao_interno, 'id' | 'nome' | 'sigla' | 'tipo'>[], membros: number | null) {
  const grupos = orgaos.filter(o => o.tipo === 'SOCIEDADE_INTERNA' || o.tipo === 'UNIDADE_MINISTERIAL').map(o => o.id);
  const contagens = grupos.length ? await tx.$queryRaw<{ orgao_id: string; integrantes: number }[]>`
    SELECT orgao_id, COUNT(DISTINCT pessoa_id)::int AS integrantes
    FROM membro_orgao
    WHERE igreja_id = ${igreja} AND orgao_id = ANY(${grupos}::text[])
      AND inicio <= ${dia}::date AND (fim IS NULL OR fim > ${dia}::date)
    GROUP BY orgao_id` : [];
  const porOrgao = new Map(contagens.map(c => [c.orgao_id, c.integrantes]));
  return Promise.all(orgaos.map(async ({ id, nome, sigla, tipo }) => {
    let integrantes: number | null;
    if (tipo === 'ASSEMBLEIA_GERAL') integrantes = membros;
    else if (tipo === 'CONSELHO' || tipo === 'JUNTA') integrantes = (await composicaoNaTransacao(tx, igreja, tipo, dia, undefined, id)).membros.length;
    else integrantes = porOrgao.get(id) ?? 0;
    return { id, nome, sigla, integrantes };
  }));
}

async function composicaoDiaconia(tx: Tx, igreja_id: string, orgao_id: string, dia: string) {
  const data = new Date(dia);
  const { membros } = await composicaoNaTransacao(tx, igreja_id, 'JUNTA', dia, undefined, orgao_id);
  if (!membros.length) return [];

  const revisoes = new Map(membros.map(m => [m.pessoa_id, m.revisao_pendente]));
  const mandatos = await tx.mandato_oficial.findMany({
    where: { igreja_id, ...periodoMandato(data, orgao_id), oficial: { tipo: 'DIACONO', pessoa_id: { in: [...revisoes.keys()] } } },
    select: { data_posse: true, termino_efetivo: true, termino_previsto: true, oficial: { select: { pessoa: { select: {
      id: true, nome_completo: true,
      ocupacoes_orgao: {
        where: { igreja_id, orgao_id, ...periodoOrgao(data),
          AND: [{ OR: [{ termino_previsto: null }, { termino_previsto: { gte: data } }] }], cargo: { ativo: true } },
        select: { cargo: { select: { nome: true } } },
        orderBy: [{ cargo: { nome: 'asc' } }, { cargo_id: 'asc' }],
      },
    } } } } },
    orderBy: [{ oficial: { pessoa: { nome_completo: 'asc' } } }, { id: 'asc' }],
  });
  return mandatos.map(({ oficial: { pessoa }, data_posse, termino_efetivo, termino_previsto }) => ({
    id: pessoa.id, nome: pessoa.nome_completo, posse: data_posse, termino: termino_efetivo ?? termino_previsto,
    cargos: pessoa.ocupacoes_orgao.map(({ cargo }) => cargo.nome), revisao_pendente: revisoes.get(pessoa.id) ?? false,
  }));
}

function documentosExpedidos(tx: Tx, igreja: string, dia: string, visiveis: string[], restritos: string[], atas: string[]) {
  if (!visiveis.length && !atas.length) return null;
  return tx.$queryRaw<{ id: string; assunto: string; numero: string | null; contexto_id: string; orgao: string; data: string; data_de_expedicao: boolean }[]>`
    SELECT d.id, v.assunto, ${numeroFormatado} AS numero, c.id AS contexto_id, o.nome AS orgao,
      to_char(COALESCE((e.expedido_em AT TIME ZONE 'UTC') AT TIME ZONE e.fuso_iana, v.data_documento), 'YYYY-MM-DD') AS data,
      e.expedido_em IS NOT NULL AS data_de_expedicao
    ${tabelasDocumentais}
    JOIN orgao_interno o ON o.id = c.orgao_id AND o.igreja_id = c.igreja_id
    LEFT JOIN expedicao_documento e ON e.versao_id = v.id AND e.igreja_id = d.igreja_id AND e.contexto_id = c.id
    WHERE d.igreja_id = ${igreja} AND d.estado = 'EXPEDIDO' AND d.excluido_em IS NULL AND v.numero = d.versao_atual
      AND ((e.estado = 'CONCLUIDA' AND e.expedido_em <= CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        OR (e.id IS NULL AND v.data_documento <= ${dia}::date))
      AND (c.id = ANY(${visiveis}::text[]) OR (d.tipo = 'ATA' AND c.id = ANY(${atas}::text[])))
      AND ${visibilidadeDocumentosSql(restritos, atas)}
    ORDER BY COALESCE(e.expedido_em, v.data_documento::timestamp) DESC, d.id
    LIMIT 6`;
}

async function estruturaDashboard(tx: Tx, conta: Conta, ator: Ator, dia: string, modelo: modelo_dashboard, secretaria: SecretariaBaseService) {
  const igreja_id = conta.igreja_id;
  const recursos = recursosDaSessao(igreja_id);
  const estrutura = recursos.orgaos ? await orgaosDashboard(tx, conta, dia, secretaria) : null;
  const diaconal = modelo === 'diaconal';
  const junta = diaconal ? estrutura?.orgaos.find(o => o.tipo === 'JUNTA' && o.tipo_padrao === 'JUNTA') : undefined;
  const diaconia = junta ? await composicaoDiaconia(tx, igreja_id, junta.id, dia) : null;
  const orgaos = diaconal ? null : estrutura?.orgaos ?? null;
  if (modelo === 'pastoral' || !recursos.secretaria) return { orgaos, diaconia, reunioes: null, documentos: null };
  const contextos = await tx.contexto_secretaria.findMany({ where: { igreja_id }, include: { orgao: true } });
  const visiveis: typeof contextos = [];
  for (const c of contextos) if (await secretaria.contextoVisivel(tx, c, conta)) visiveis.push(c);
  const concessoes = await secretaria.concessoes(tx, { ...ator, perfil: conta.perfil });
  const restritos = concessoes.filter(c => c.pode_consultar_restritos).map(c => c.contexto_id);
  const atas = await contextosDasAtasRestritas(tx, igreja_id, ator.sub);
  const documentos = await documentosExpedidos(tx, igreja_id, dia, visiveis.map(c => c.id), restritos, atas);
  if (!estrutura || diaconal) return { orgaos, diaconia, documentos, reunioes: null };
  const paraReunioes = visiveis.filter(c => fichaNominal(estrutura.acesso, c.orgao)).map(c => c.id);
  const reunioes = await tx.reuniao.findMany({
    where: { igreja_id, contexto_id: { in: paraReunioes }, data: { lte: new Date(dia) },
      OR: [{ restrito: false }, { contexto_id: { in: restritos } }] },
    select: { id: true, data: true, modalidade: true, contexto: { select: { orgao: { select: { id: true, nome: true } } } } },
    orderBy: [{ data: 'desc' }, { criado_em: 'desc' }, { id: 'asc' }], take: 6,
  });
  return { orgaos, diaconia, documentos, reunioes: reunioes.map(({ contexto, ...r }) => ({ ...r, orgao: contexto.orgao })) };
}

export async function consultarDashboard(tx: Tx, conta: Conta, ator: Ator, modelo: modelo_dashboard, servicos: Set<Servico>, dia: string, secretaria: SecretariaBaseService) {
  const igreja_id = conta.igreja_id;
  const where = { igreja_id };
  const pastoral = modelo === 'pastoral';
  const institucional = modelo === 'institucional';
  const diaconal = modelo === 'diaconal';
  const eclesiastico = pastoral || institucional || diaconal;
  const comFluxo = pastoral || diaconal || modelo === 'financeiro';
  const podeLerLancamentos = servicos.has('LANCAMENTOS_CONSULTAR');
  const [pessoas, acoes, contas, lancamentos, transacoes, financeiro, membresia, oficiais, estrutura] = await Promise.all([
    servicos.has('PESSOAS_CONSULTAR') ? tx.pessoas.count({ where }) : null,
    !institucional && servicos.has('ACOES_CONSULTAR') ? tx.acoes.count({ where }) : null,
    !institucional && servicos.has('CONTAS_CONSULTAR') ? tx.contas.count({ where }) : null,
    !institucional && podeLerLancamentos ? tx.lancamentos.count({ where }) : null,
    podeLerLancamentos && (modelo === 'padrao' || modelo === 'financeiro') ? tx.lancamentos.findMany({
      where, select: { id: true, observacao: true, tipo_transacao: true, data_transacao: true, valor: true },
      orderBy: [{ data_transacao: 'desc' }, { created_at: 'desc' }, { id: 'asc' }], take: modelo === 'padrao' ? 20 : 5,
    }) : null,
    comFluxo && servicos.has('BALANCO_CONSULTAR') ? fluxoFinanceiro(tx, igreja_id, dia) : null,
    eclesiastico && servicos.has('MEMBRESIA_CONSULTAR') ? membresiaDashboard(tx, igreja_id, dia, pastoral) : null,
    (pastoral || institucional) && recursosDaSessao(igreja_id).governanca && servicos.has('OFICIAIS_CONSULTAR') ? oficiaisDashboard(tx, igreja_id, dia) : null,
    eclesiastico ? estruturaDashboard(tx, conta, ator, dia, modelo, secretaria) : null,
  ]);
  const pagina = modelo === 'padrao' && transacoes ? {
    receitas: transacoes.filter(l => l.tipo_transacao === 'RECEITA').reduce((s, l) => s + Number(l.valor), 0),
    despesas: transacoes.filter(l => l.tipo_transacao === 'DESPESA').reduce((s, l) => s + Number(l.valor), 0),
  } : null;
  const membros = membresia ? membresia.composicao.COMUNGANTES + membresia.composicao.NAO_COMUNGANTES : null;
  const orgaos = estrutura?.orgaos ? await incluirIntegrantes(tx, igreja_id, dia, estrutura.orgaos, membros) : null;
  const indicadores = institucional ? {
    pessoas, membros,
    orgaos: orgaos?.length ?? null,
    oficiais: oficiais?.filter(o => o.vigente).length ?? null,
  } : { pessoas, acoes, contas, lancamentos };
  return {
    modelo,
    dia,
    indicadores,
    pagina,
    mes_corrente: financeiro?.mes_corrente ?? null,
    fluxo: financeiro?.historico.slice(-6) ?? null,
    evolucao_financeira: financeiro?.historico ?? null,
    recentes: transacoes?.slice(0, 5).map((t) => ({ ...t, valor: Number(t.valor) })) ?? null,
    membresia,
    oficiais,
    orgaos,
    diaconia: estrutura?.diaconia ?? null,
    reunioes: estrutura?.reunioes ?? null,
    documentos: estrutura?.documentos ?? null,
  };
}
