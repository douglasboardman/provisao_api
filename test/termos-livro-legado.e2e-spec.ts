import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PDFDocument } from 'pdf-lib';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { SessionService } from '../src/auth/session.service';
import { PrivateStorageService } from '../src/private-storage/private-storage.service';

const integration = process.env.E00_INTEGRATION === '1' ? describe : describe.skip;
integration('Termos legados dos livros de atas', () => {
  let app: INestApplication;
  let contexto: string;
  const igreja = randomUUID(), outraIgreja = randomUUID();
  const atores = { gestor: randomUUID(), leitor: randomUUID(), outra: randomUUID() };
  type PerfilTeste = keyof typeof atores;
  const cookies: Partial<Record<PerfilTeste, string>> = {};
  const origem = 'http://localhost:3001';
  const post = (path: string, ator: PerfilTeste = 'leitor') =>
    request(app.getHttpServer()).post('/secretaria/' + path).set('Cookie', cookies[ator]!)
      .set('Origin', origem).set('X-Provisao-Request', '1');
  const get = (path: string, ator: PerfilTeste = 'leitor') =>
    request(app.getHttpServer()).get('/secretaria/' + path).set('Cookie', cookies[ator]!);
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== 'postgresql://provisao_test:provisao_test@127.0.0.1:55439/provisao_test?schema=public')
      throw new Error('Exige banco descartável E00.');
    process.env.FEATURE_SECRETARIA = 'true';
    process.env.FEATURE_SECRETARIA_LIVROS = 'true';
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.init();
    const prisma = app.get(PrismaService);
    for (const id of [igreja, outraIgreja]) {
      await prisma.igreja.create({ data: { id, nome: 'Acervo de teste', mfa_obrigatorio: false } });
      await prisma.$executeRaw`SELECT instalar_estrutura_institucional(${id})`;
    }
    for (const papel of ['gestor', 'leitor', 'outra'] as const) {
      const tenant = papel === 'outra' ? outraIgreja : igreja;
      const pessoa = await prisma.pessoas.create({
        data: { igreja_id: tenant, nome_completo: 'Pessoa de teste', sexo: 'FEMININO', data_nascimento: new Date('1982-01-01') },
      });
      const u = await prisma.usuarios.create({
        data: { id: atores[papel], igreja_id: tenant, pessoa_id: pessoa.id, nome_usuario: papel,
          email_login: atores[papel] + '@example.invalid', senha_hash: 'inutilizavel', perfil: 'ADMINISTRADOR', ativo: true },
      });
      cookies[papel] = 'provisao_session=' + await app.get(SessionService).create(u.id, tenant, u.auth_version);
    }
    contexto = (await prisma.contexto_secretaria.findFirstOrThrow({
      where: { igreja_id: igreja, orgao: { tipo: 'CONSELHO' } },
    })).id;
    await post('competencias', 'leitor').send({
      contexto_id: contexto, usuario_id: atores.gestor, inicio: '2020-01-01',
      pode_aprovar: true, pode_deliberar: false, pode_consultar_restritos: true,
      autoridade: 'Conselho de teste', evidencia: 'Competência sintética', idempotencia: randomUUID(),
    }).expect(201);
  }, 30000);
  afterAll(async () => { await app?.close(); });

  it('recebe termos legados sem PDF integral ou data de encerramento e protege seus originais', async () => {
    const upload = (bytes: Buffer) => app.get(PrivateStorageService).save({ sub: atores.gestor, igreja_id: igreja }, bytes);
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const bytes = Buffer.from(await pdf.save());
    const arquivo = await upload(bytes);
    const identidade = { contexto_id: contexto, numero: 1, serie: 'ATA_PADRAO', capacidade_folhas: 100,
      faces_por_folha: 1, fonte_normativa: 'Acervo físico', idempotencia: randomUUID() };
    const termo = {
      natureza: 'ABERTURA', arquivo_id: arquivo.id, data_original: '2010-01-17',
      assinante: 'Assinante do original', cargo_assinante: 'Secretário', teor: 'Teor conferido do original.',
    };
    const entrada = { ...identidade, restrito: true, autoridade: 'Custódia', evidencia: 'Fotografia do termo', termos_legados: [termo] };
    await post('livros/importar', 'gestor').send({ ...entrada, termos_legados: [] }).expect(400);
    const { body: criado } = await post('livros/importar', 'gestor').send(entrada).expect(201);
    const livroUrl = `livros/${criado.id}`;
    const baixaAbertura = `${livroUrl}/termos-legados/ABERTURA/arquivo`;
    expect((await get(livroUrl, 'gestor').expect(200)).body).toMatchObject({
      totais: null, arquivo_historico_id: null, data_historica: null,
      termos_legados: [{ natureza: termo.natureza, data_original: '2010-01-17T00:00:00.000Z', assinante: termo.assinante, teor: termo.teor }],
    });
    expect((await get(baixaAbertura, 'gestor').expect('Content-Type', /application\/pdf/).expect(200)).body).toEqual(bytes);
    await get(baixaAbertura).expect(404);
    await get(baixaAbertura, 'outra').expect(404);
    await request(app.getHttpServer()).get(`/arquivos-privados/${arquivo.id}`).set('Cookie', cookies.gestor!).expect(404);

    const encerrar = { natureza: 'ENCERRAMENTO', assinante: termo.assinante, teor: 'Original assinado, sem indicação de data.' };
    const invalido = await upload(Buffer.from('não é PDF'));
    const fechamento = await upload(bytes);
    await post(`${livroUrl}/termos-legados`, 'gestor').send({ ...encerrar, idempotencia: randomUUID(), arquivo_id: invalido.id }).expect(400);
    await post(`${livroUrl}/termos-legados`, 'gestor').send({ ...encerrar, idempotencia: randomUUID(), arquivo_id: arquivo.id }).expect(400);
    const comando = { ...encerrar, idempotencia: randomUUID(), arquivo_id: fechamento.id };
    await post(`${livroUrl}/termos-legados`).send(comando).expect(404);
    await post(`${livroUrl}/termos-legados`, 'gestor').send(comando).expect(201);
    await post(`${livroUrl}/termos-legados`, 'gestor').send(comando).expect(201);
    await post(`${livroUrl}/termos-legados`, 'gestor').send({ ...comando, idempotencia: randomUUID() }).expect(409);
    const detalhe = (await get(livroUrl, 'gestor').expect(200)).body;
    expect(detalhe.termos_legados).toHaveLength(2);
    expect(detalhe.termos_legados[1]).toMatchObject({ natureza: encerrar.natureza, data_original: null, teor: encerrar.teor });
  });

});
