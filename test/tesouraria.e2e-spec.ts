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

integration('Tesouraria: transferências e acervo de comprovantes', () => {
  let app: INestApplication;
  let db: PrismaService;
  let storage: string;
  const igreja = randomUUID();
  const outraIgreja = randomUUID();
  let cookie: string;
  let outroCookie: string;
  let semServico: string;
  let conta: string;
  let destino: string;
  let contaExterna: string;

  function http(verbo: 'get' | 'post' | 'patch' | 'delete', rota: string, sessao = cookie) {
    return request(app.getHttpServer())[verbo](rota)
      .set('Cookie', sessao)
      .set('Origin', 'http://localhost:3001')
      .set('X-Provisao-Request', '1');
  }

  async function criarSessao(igreja_id: string, perfil: 'ADMINISTRADOR' | 'COMUM') {
    const id = randomUUID();
    const pessoa = await db.pessoas.create({ data: { igreja_id, nome_completo: 'Pessoa de teste', sexo: 'MASCULINO', data_nascimento: new Date('1990-01-01') } });
    const usuario = await db.usuarios.create({ data: {
      id, igreja_id, perfil, pessoa_id: pessoa.id, nome_usuario: 'Conta de teste', senha_hash: 'inutilizavel',
      email_login: id + '@example.invalid',
    } });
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
    cookie = await criarSessao(igreja, 'ADMINISTRADOR');
    outroCookie = await criarSessao(outraIgreja, 'ADMINISTRADOR');
    semServico = await criarSessao(igreja, 'COMUM');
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
});
