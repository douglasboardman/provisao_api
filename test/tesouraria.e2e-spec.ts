import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZodValidationPipe } from 'nestjs-zod';
import { PDFDocument } from 'pdf-lib';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { SessionService } from '../src/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';

const integration = process.env.TESOURARIA_INTEGRATION === '1' ? describe : describe.skip;

integration('Tesouraria: lançamentos, transferências e comprovantes', () => {
  let app: INestApplication;
  let db: PrismaService;
  let storage: string;
  const igreja = randomUUID();
  const outraIgreja = randomUUID();
  let cookie: string;
  let outroCookie: string;
  let semServico: string;
  let somenteConsulta: string;
  let administradorSemCargo: string;
  let ocupacaoTesouraria: string;
  let conta: string;
  let destino: string;
  let contaExterna: string;

  function http(verbo: 'get' | 'post' | 'patch' | 'delete', rota: string, sessao = cookie) {
    return request(app.getHttpServer())[verbo](rota)
      .set('Cookie', sessao)
      .set('Origin', 'http://localhost:3001')
      .set('X-Provisao-Request', '1');
  }

  async function criarSessao(igreja_id: string, perfil: 'ADMINISTRADOR' | 'COMUM', acesso?: 'tesoureiro' | 'consulta') {
    const id = randomUUID();
    const pessoa = await db.pessoas.create({ data: { igreja_id, nome_completo: 'Pessoa de teste', sexo: 'MASCULINO', data_nascimento: new Date('1990-01-01') } });
    const usuario = await db.usuarios.create({ data: {
      id, igreja_id, perfil, pessoa_id: pessoa.id, nome_usuario: 'Conta de teste', senha_hash: 'inutilizavel',
      email_login: id + '@example.invalid',
    } });
    const inicio = new Date('2025-01-01T00:00:00Z');
    const acoes = acesso === 'tesoureiro'
      ? ['LANCAMENTOS_CONSULTAR', 'LANCAMENTOS_REGISTRAR', 'LANCAMENTOS_EDITAR', 'LANCAMENTOS_EXCLUIR', 'BALANCO_CONSULTAR']
      : acesso === 'consulta' ? ['LANCAMENTOS_CONSULTAR'] : [];
    if (acoes.length) await db.atribuicao_servico.createMany({ data: acoes.map(acao => ({
      igreja_id, usuario_id: usuario.id, pessoa_id: pessoa.id, geracao_vinculo: usuario.geracao_vinculo, acao, inicio,
    })) });
    if (acesso === 'tesoureiro') {
      const orgao = await db.orgao_interno.create({ data: {
        igreja_id, nome: 'Conselho de teste', tipo: 'CONSELHO', constituicao: 'OFICIAL', finalidade: 'Teste',
        data_criacao: inicio, criador_id: usuario.id,
      } });
      const cargo = await db.cargo_orgao.create({ data: { igreja_id, orgao_id: orgao.id, codigo: 'TESOUREIRO', nome: 'Tesoureiro' } });
      await db.eventos_membresia.create({ data: {
        igreja_id, pessoa_id: pessoa.id, tipo_evento: 'ADMISSAO', rol: 'COMUNGANTES', motivacao_evento: 'PROFISSAO_DE_FE', data_evento: inicio,
      } });
      ocupacaoTesouraria = (await db.ocupacao_cargo.create({
        data: { igreja_id, orgao_id: orgao.id, cargo_id: cargo.id, pessoa_id: pessoa.id, inicio },
      })).id;
    }
    return 'provisao_session=' + await app.get(SessionService).create(id, igreja_id, usuario.auth_version);
  }

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/tesouraria_test' || url.username !== 'tesouraria_test') {
      throw new Error('Use um banco descartável local tesouraria_test.');
    }
    storage = await mkdtemp(join(tmpdir(), 'provisao-tesouraria-'));
    process.env.PRIVATE_STORAGE_ROOT = storage;
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ZodValidationPipe());
    await app.init();
    db = app.get(PrismaService);
    for (const id of [igreja, outraIgreja]) {
      await db.igreja.create({ data: { id, nome: 'Igreja de teste', mfa_obrigatorio: false } });
    }
    cookie = await criarSessao(igreja, 'COMUM', 'tesoureiro');
    outroCookie = await criarSessao(outraIgreja, 'ADMINISTRADOR');
    semServico = await criarSessao(igreja, 'COMUM');
    somenteConsulta = await criarSessao(igreja, 'COMUM', 'consulta');
    administradorSemCargo = await criarSessao(igreja, 'ADMINISTRADOR');
    conta = (await db.contas.create({
      data: { igreja_id: igreja, descricao: 'Banco de teste', tipo_conta: 'CORRENTE', saldo_inicial: '350.12' },
    })).id;
    destino = (await db.contas.create({
      data: { igreja_id: igreja, descricao: 'Aplicação de teste', tipo_conta: 'INVESTIMENTO', saldo_inicial: '100.00' },
    })).id;
    contaExterna = (await db.contas.create({
      data: { igreja_id: outraIgreja, descricao: 'Conta de outra igreja', tipo_conta: 'CORRENTE' },
    })).id;
  });

  afterAll(async () => {
    await app?.close();
    if (storage) await rm(storage, { recursive: true, force: true });
  });

  it('cria uma transferência atômica, inclui as duas pontas nos saldos e preserva o resultado do mês', async () => {
    const base = { data_transacao: '2026-05-03', valor: 100.07, conta_id: conta, tipo_transacao: 'TRANSFERENCIA' };
    await http('post', '/lancamentos').send(base).expect(400);
    await http('post', '/lancamentos').send({ ...base, conta_destino_id: conta }).expect(400);
    await http('post', '/lancamentos').send({ ...base, conta_destino_id: contaExterna }).expect(400);
    await http('post', '/lancamentos').send({ ...base, conta_destino_id: destino, despesa_id: 1 }).expect(400);
    const criado = await http('post', '/lancamentos').send({ ...base, conta_destino_id: destino }).expect(201);
    const id = criado.body.id;
    expect(criado.body.conta_destino.descricao).toBe('Aplicação de teste');
    await http('post', '/lancamentos').send({ data_transacao: '2026-04-28', valor: 40.05, conta_id: conta, tipo_transacao: 'RECEITA', comprovante_url: 'https://example.invalid/legado.pdf' }).expect(201);
    await http('post', '/lancamentos').send({ data_transacao: '2026-05-06', valor: 12.03, conta_id: destino, tipo_transacao: 'DESPESA' }).expect(201);
    for (const lado of [conta, destino]) {
      const lista = await http('get', '/lancamentos?tipo=TRANSFERENCIA&conta_id=' + lado).expect(200);
      expect(lista.body.data.map((t: { id: string }) => t.id)).toEqual([id]);
    }
    const balanco = (await http('get', '/lancamentos/balanco?mes=5&ano=2026').expect(200)).body;
    expect(balanco).toMatchObject({ total_receitas: 0, total_despesas: 12.03, saldo: -12.03 });
    expect(balanco.saldos_contas).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: conta, saldo_anterior: 390.17, saldo_final: 290.10, transferencias_enviadas: 100.07 }),
      expect.objectContaining({ id: destino, saldo_anterior: 100, saldo_final: 188.04, transferencias_recebidas: 100.07 }),
    ]));
    const rotaRelatorios = '/lancamentos/relatorios';
    const periodo = '?inicio=2026-05-01&fim=2026-05-31';
    expect((await http('get', rotaRelatorios + '/anos').expect(200)).body).toEqual([2026]);
    expect((await http('get', rotaRelatorios + '/anos', outroCookie).expect(200)).body).toEqual([]);
    await http('get', rotaRelatorios + periodo, somenteConsulta).expect(403);
    await http('get', rotaRelatorios + '?inicio=2026-05-01&fim=2026-04-30').expect(400);
    const fechamento = (await http('get', rotaRelatorios + periodo).expect(200)).body;
    expect(fechamento).toMatchObject({
      igreja: { nome: 'Igreja de teste' }, responsaveis: { presidente: null, tesoureiro: 'Pessoa de teste' },
      receitas: { total: 0 }, despesas: { total: 1203, categorias: [{ nome: null, subtotal: 1203 }] },
      saldo_anterior: 49017, saldo_final: 47814, resultado: -1203, total_transferencias: 10007,
      transferencias: [{ origem: 'Banco de teste', destino: 'Aplicação de teste', quantidade: 1, valor: 10007 }],
    });
    const seguinte = (await http('get', rotaRelatorios + '?inicio=2026-06-01&fim=2026-06-30').expect(200)).body;
    expect(seguinte).toMatchObject({ saldo_anterior: fechamento.saldo_final, saldo_final: fechamento.saldo_final, resultado: 0 });
    await http('patch', '/lancamentos/' + id).send({ conta_id: destino }).expect(400);
    await http('patch', '/lancamentos/' + id).send({ conta_destino_id: contaExterna }).expect(400);
    await http('patch', '/lancamentos/' + id).send({ valor: 25.03 }).expect(200);
    const atualizado = await http('patch', '/lancamentos/' + id).send({ tipo_transacao: 'DESPESA' }).expect(200);
    expect(atualizado.body.conta_destino_id).toBeNull();
    await http('patch', '/lancamentos/' + id).send({ tipo_transacao: 'TRANSFERENCIA', conta_destino_id: destino }).expect(200);
    await http('delete', '/lancamentos/' + id).expect(200);
    const semTransferencia = (await http('get', '/lancamentos/balanco?mes=5&ano=2026').expect(200)).body;
    expect(semTransferencia.saldos_contas).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: conta, saldo_final: 390.17, transferencias_enviadas: 0 }),
      expect.objectContaining({ id: destino, saldo_final: 87.97, transferencias_recebidas: 0 }),
    ]));
  });

  it('valida o PDF, deduplica envios concorrentes e reutiliza o comprovante somente na própria igreja', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const bytes = Buffer.from(await pdf.save());
    const rota = '/lancamentos/comprovantes';
    await http('post', rota).attach('file', Buffer.from('não é pdf'), 'extrato.pdf').expect(400);
    await http('get', rota, semServico).expect(403);
    await http('post', rota, semServico).attach('file', bytes, 'extrato.pdf').expect(403);
    const [primeiro, segundo] = await Promise.all([
      http('post', rota).attach('file', bytes, 'Extrato.pdf').expect(201),
      http('post', rota).attach('file', bytes, 'Cópia.pdf').expect(201),
    ]);
    const comprovante = primeiro.body.id;
    expect(segundo.body.id).toBe(comprovante);
    expect(await db.arquivo_privado.count({ where: { igreja_id: igreja } })).toBe(1);
    const base = { data_transacao: '2026-06-01', valor: 10, conta_id: conta, tipo_transacao: 'RECEITA', comprovante_id: comprovante };
    const vinculados = await Promise.all([1, 2].map(() => http('post', '/lancamentos').send(base).expect(201)));
    for (const r of vinculados) expect(r.body.comprovante.id).toBe(comprovante);
    await http('post', '/lancamentos', outroCookie).send({ ...base, conta_id: contaExterna }).expect(400);
    await http('patch', '/lancamentos/' + vinculados[0].body.id).send({ comprovante_id: null }).expect(200);
    await http('delete', '/lancamentos/' + vinculados[1].body.id).expect(200);
    const acervo = (await http('get', rota).expect(200)).body;
    expect(acervo.data.map((p: { id: string }) => p.id)).toEqual([comprovante]);
    expect((await http('get', rota, outroCookie).expect(200)).body.data).toEqual([]);
    await http('get', rota + '/' + comprovante, outroCookie).expect(404);
    await http('get', '/arquivos-privados/' + comprovante).expect(404);
    const download = await http('get', rota + '/' + comprovante).expect(200)
      .expect('Content-Type', /application\/pdf/).expect('Cache-Control', 'private, no-store');
    expect(download.body).toEqual(bytes);
  });

  it('combina filtros inclusivos antes de paginar e oferece opções a quem só consulta lançamentos', async () => {
    const pessoa = await db.pessoas.create({ data: { igreja_id: igreja, nome_completo: 'Pessoa filtrável', sexo: 'FEMININO', data_nascimento: new Date('1990-01-01') } });
    const pessoaExterna = await db.pessoas.create({ data: { igreja_id: outraIgreja, nome_completo: 'Nome de outra igreja', sexo: 'FEMININO', data_nascimento: new Date('1990-01-01') } });
    const catReceita = await db.cat_receita.create({ data: { igreja_id: igreja, nome: 'Ofertas de teste' } });
    const catDespesa = await db.cat_despesa.create({ data: { igreja_id: igreja, nome: 'Encargos de teste' } });
    const catExterna = await db.cat_receita.create({ data: { igreja_id: outraIgreja, nome: 'Categoria de outra igreja' } });
    const receita = await db.receitas.create({ data: { igreja_id: igreja, nome: 'Oferta', cat_receita_id: catReceita.id } });
    const despesa = await db.despesas.create({ data: { igreja_id: igreja, nome: 'Encargo', cat_despesa_id: catDespesa.id } });
    const receitaExterna = await db.receitas.create({ data: { igreja_id: outraIgreja, nome: 'Oferta externa', cat_receita_id: catExterna.id } });
    const base = { data_transacao: '2026-09-02', valor: 100, conta_id: conta, pessoa_id: pessoa.id };
    const entrada = (await http('post', '/lancamentos').send({ ...base, tipo_transacao: 'RECEITA', receita_id: receita.id }).expect(201)).body;
    const saida = (await http('post', '/lancamentos').send({ ...base, tipo_transacao: 'DESPESA', despesa_id: despesa.id }).expect(201)).body;
    await http('post', '/lancamentos', outroCookie).send({
      ...base, tipo_transacao: 'RECEITA', conta_id: contaExterna, pessoa_id: pessoaExterna.id, receita_id: receitaExterna.id,
    }).expect(201);
    await db.lancamentos.createMany({ data: Array.from({ length: 21 }, () => ({
      igreja_id: igreja, conta_id: conta, usuario_id: entrada.usuario_id, valor: 10,
      data_transacao: new Date('2026-09-30'), tipo_transacao: 'RECEITA', receita_id: receita.id,
    })) });

    const resumo = (await http('get', '/lancamentos/relatorios?inicio=2026-09-02&fim=2026-09-30').expect(200)).body;
    expect(resumo.receitas).toEqual({ total: 31000, categorias: [{ nome: catReceita.nome, subtotal: 31000, itens: [{ nome: receita.nome, valor: 31000 }] }] });
    expect(resumo.mensal).toEqual({ '2026-09': { receitas: 31000, despesas: 10000 } });
    const filtros = (await http('get', '/lancamentos/filtros', somenteConsulta).expect(200)).body;
    expect(filtros.pessoas).toContainEqual({ id: pessoa.id, nome_completo: pessoa.nome_completo });
    expect(filtros.pessoas.map(p => p.id)).not.toContain(pessoaExterna.id);
    expect(filtros.categorias_receita).toEqual([{ id: catReceita.id, nome: catReceita.nome }]);
    expect(filtros.categorias_despesa).toEqual([{ id: catDespesa.id, nome: catDespesa.nome }]);
    await http('get', '/lancamentos/filtros', semServico).expect(403);
    const pagina2 = (await http('get', '/lancamentos?mes=9&ano=2026&page=2&cat_receita_id=' + catReceita.id, somenteConsulta).expect(200)).body;
    expect(pagina2.meta).toMatchObject({ page: 2, total: 22, total_pages: 2 });
    expect(pagina2.data.map(l => l.id)).toContain(entrada.id);
    const url = '/lancamentos?de=2026-09-02&ate=2026-09-02&pessoa_id=' + pessoa.id + '&conta_id=' + conta;
    const filtrada = (await http('get', url + '&cat_receita_id=' + catReceita.id, somenteConsulta).expect(200)).body;
    expect(filtrada.data.map(l => l.id)).toEqual([entrada.id]);
    const filtradaDespesa = (await http('get', url + '&cat_despesa_id=' + catDespesa.id, somenteConsulta).expect(200)).body;
    expect(filtradaDespesa.data.map(l => l.id)).toEqual([saida.id]);
    const externa = (await http('get', '/lancamentos?cat_receita_id=' + catExterna.id, somenteConsulta).expect(200)).body;
    expect(externa.data).toEqual([]);
    await http('get', '/lancamentos?de=2026-09-03&ate=2026-09-02', somenteConsulta).expect(400);
    await http('get', '/lancamentos?tipo=DESPESA&cat_receita_id=' + catReceita.id, somenteConsulta).expect(400);
    await http('get', '/lancamentos?de=2026-02-30', somenteConsulta).expect(400);
  });

  it('reserva edição e exclusão ao tesoureiro vigente, inclusive diante de uma conta administrativa', async () => {
    const criado = (await http('post', '/lancamentos').send({
      data_transacao: '2026-10-05', valor: 10, conta_id: conta, tipo_transacao: 'RECEITA',
    }).expect(201)).body;
    const rota = '/lancamentos/' + criado.id;
    await http('get', rota, somenteConsulta).expect(200);
    await http('patch', rota, somenteConsulta).send({ valor: 15 }).expect(403);
    await http('patch', rota, administradorSemCargo).send({ valor: 15 }).expect(403);
    await http('delete', rota, administradorSemCargo).expect(403);
    await http('patch', rota).send({ valor: 15 }).expect(200);
    const vigente = (await http('get', '/autorizacao/navegacao').expect(200)).body;
    expect(vigente.permissoes.lancamentos).toEqual(expect.arrayContaining(['view', 'edit', 'delete']));
    await db.ocupacao_cargo.update({ where: { id: ocupacaoTesouraria }, data: { fim: new Date('2025-02-01'), fim_ordem: 1 } });
    await http('patch', rota).send({ valor: 20 }).expect(403);
    await http('delete', rota).expect(403);
    const encerrado = (await http('get', '/autorizacao/navegacao').expect(200)).body;
    expect(encerrado.permissoes.lancamentos).toEqual(['view', 'create']);
  });
});
