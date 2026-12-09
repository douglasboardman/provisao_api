import { randomUUID } from 'node:crypto';
import type { documento_estado, documento_tipo } from '@prisma/client';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { SessionService } from '../src/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';

const integration = process.env.E00_INTEGRATION === '1' ? describe : describe.skip;
integration('Página inicial por perfil', () => {
  const igreja = randomUUID(), outra = randomUUID(), inicio = new Date('2020-01-01');
  const hoje = new Date(new Date().toISOString().slice(0, 10));
  const mesHistorico = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() - 2, 1));
  const totaisEsperados = {
    fluxo: [{ mes: mesHistorico.toISOString().slice(0, 7), receitas: 99.95, despesas: 0 }],
    mes_corrente: { mes: hoje.toISOString().slice(0, 7), receitas: 250, despesas: 50 },
  };
  let db: PrismaService, app: INestApplication, admin: string, externo: string, conta: string;
  let perfil: string, concessao: string, titular: string, conselho: string, reuniao: string;
  let diaconoSemMandato: string;
  const cookies = new Map<string, string>();
  const http = (id: string, method: 'get' | 'post' | 'patch', path: string) => request(app.getHttpServer())[method](path)
    .set('Cookie', cookies.get(id)!).set('Origin', 'http://localhost:3001').set('X-Provisao-Request', '1');
  const inicioDaConta = () => http(conta, 'get', '/autorizacao/dashboard').expect(200);
  const alterar = (modelo: string) => http(admin, 'patch', '/autorizacao/modelos-atuacao/' + perfil + '/dashboard').send({ dashboard: modelo });

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== 'postgresql://provisao_test:provisao_test@127.0.0.1:55439/provisao_test?schema=public')
      throw new Error('Exige o PostgreSQL descartável E00.');
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.init();
    db = app.get(PrismaService);
    for (const id of [igreja, outra]) await db.igreja.create({ data: { id, nome: 'Igreja de teste do dashboard', mfa_obrigatorio: false } });
    await db.$executeRaw`SELECT instalar_estrutura_institucional(${igreja})`;
    async function criarConta(igreja_id: string, administrador: boolean) {
      const pessoa = await db.pessoas.create({ data: { igreja_id, nome_completo: administrador ? 'Admin de teste' : 'Secretário de teste',
        sexo: 'MASCULINO', data_nascimento: new Date('1980-10-10') } });
      const u = await db.usuarios.create({ data: { igreja_id, pessoa_id: pessoa.id, nome_usuario: pessoa.nome_completo,
        email_login: randomUUID() + '@example.invalid', senha_hash: 'inutilizavel',
        perfil: administrador ? 'ADMINISTRADOR' : 'COMUM', conta_atuacao: !administrador } });
      cookies.set(u.id, 'provisao_session=' + await app.get(SessionService).create(u.id, igreja_id, u.auth_version));
      return u;
    }
    const administrador = await criarConta(igreja, true);
    const administradorExterno = await criarConta(outra, true);
    admin = administrador.id;
    externo = administradorExterno.id;
    const usuario = await criarConta(igreja, false);
    conta = usuario.id;
    titular = usuario.pessoa_id!;
    const cargo = await db.cargo_orgao.findFirstOrThrow({ where: { igreja_id: igreja, orgao: { tipo: 'CONSELHO' }, codigo: { in: ['PRIMEIRO_SECRETARIO', 'SECRETARIO'] } } });
    conselho = cargo.orgao_id;
    const oficial = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id: titular, tipo: 'PRESBITERO_REGENTE' } });
    await db.eventos_membresia.create({ data: { igreja_id: igreja, pessoa_id: titular, data_evento: inicio, tipo_evento: 'ADMISSAO',
      rol: 'COMUNGANTES', motivacao_evento: 'PROFISSAO_DE_FE', referencia_documental: 'Ata de teste' } });
    await db.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: oficial.id, data_efeito: inicio, ordem: 1, tipo: 'ORDENACAO', autoridade: 'Conselho', evidencia: 'Ata' } });
    await db.mandato_oficial.create({ data: { igreja_id: igreja, oficial_id: oficial.id, data_eleicao: inicio, data_posse: inicio,
      termino_previsto: new Date('2090-12-31'), autoridade: 'Assembleia', evidencia: 'Ata', avaliacao_eleicao: {} } });
    const anterior = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id: administrador.pessoa_id!, tipo: 'DIACONO' } });
    const primeiroOficio = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id: titular, tipo: 'DIACONO', ativo: false } });
    async function mandato(oficial_id: string, posse: string, previsto: string, efetivo?: string) {
      await db.mandato_oficial.create({ data: { igreja_id: igreja, oficial_id, data_eleicao: new Date(posse), data_posse: new Date(posse),
        termino_previsto: new Date(previsto), termino_efetivo: efetivo ? new Date(efetivo) : null,
        motivo_encerramento: efetivo ? 'Encerramento antecipado registrado em ata' : null,
        autoridade: 'Assembleia', evidencia: 'Ata', avaliacao_eleicao: {} } });
    }
    await mandato(primeiroOficio.id, '2010-01-01', '2014-12-31');
    await mandato(anterior.id, '2013-01-01', '2017-12-31');
    await mandato(anterior.id, '2020-01-01', '2090-12-31', '2024-06-30');
    await mandato(anterior.id, '2091-01-01', '2095-12-31');
    const semMandato = await db.pessoas.create({ data: { igreja_id: igreja, nome_completo: 'Oficial sem mandato anterior', sexo: 'MASCULINO', data_nascimento: new Date('1980-10-10') } });
    const diacono = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id: semMandato.id, tipo: 'DIACONO' } });
    diaconoSemMandato = diacono.id;
    await db.oficial.create({ data: { igreja_id: outra, pessoa_id: administradorExterno.pessoa_id!, tipo: 'DIACONO' } });
    const crianca = await db.pessoas.create({ data: { igreja_id: igreja, nome_completo: 'Membro não comungante', sexo: 'FEMININO', data_nascimento: inicio } });
    await db.eventos_membresia.create({ data: { igreja_id: igreja, pessoa_id: crianca.id, data_evento: inicio, tipo_evento: 'ADMISSAO',
      rol: 'NAO_COMUNGANTES', motivacao_evento: 'BATISMO_NA_INFANCIA', referencia_documental: 'Ata de batismo' } });
    await db.ocupacao_cargo.create({ data: { igreja_id: igreja, pessoa_id: titular, cargo_id: cargo.id, orgao_id: conselho, inicio } });
    const acoes = ['PESSOAS_CONSULTAR', 'MEMBRESIA_CONSULTAR', 'OFICIAIS_CONSULTAR', 'ORGAOS_CONSULTAR', 'LANCAMENTOS_CONSULTAR', 'BALANCO_CONSULTAR'];
    const modelos = '/autorizacao/modelos-atuacao';
    perfil = (await http(admin, 'post', modelos).send({ nome: 'Secretário de teste', requisitos: [{ tipo: 'cargo', id: cargo.id }],
      acoes, dashboard: 'institucional' }).expect(201)).body.id;
    const rota = modelos + '/' + perfil + '/concessoes';
    const { body: { previa } } = await http(admin, 'post', rota + '/previa').send({ usuario_id: conta }).expect(201);
    concessao = (await http(admin, 'post', rota).send({ usuario_id: conta, previa }).expect(201)).body.id;
    const ctx = await db.contexto_secretaria.findFirstOrThrow({ where: { orgao_id: conselho } });
    for (const restrito of [false, true]) {
      const r = await db.reuniao.create({ data: { igreja_id: igreja, contexto_id: ctx.id, data: hoje, modalidade: 'REGULAR', restrito,
        dados: { data: hoje.toISOString().slice(0, 10), local: 'Templo', pauta: 'Ata de teste', participantes: [] } } });
      if (!restrito) reuniao = r.id;
    }
    const banco = await db.contas.create({ data: { igreja_id: igreja, descricao: 'Caixa de teste', tipo_conta: 'CAIXA' } });
    await db.lancamentos.create({
      data: {
        igreja_id: igreja,
        usuario_id: admin,
        conta_id: banco.id,
        tipo_transacao: 'RECEITA',
        valor: 99.95,
        data_transacao: mesHistorico,
      },
    });
    await db.lancamentos.createMany({ data: Array.from({ length: 24 }, (_, i) => ({ igreja_id: igreja, usuario_id: admin,
      conta_id: banco.id, tipo_transacao: i < 20 ? 'RECEITA' : 'DESPESA', valor: 12.50, data_transacao: hoje })) });
  });
  afterAll(async () => { if (app) await app.close(); });

  it('resolve a página do secretário e expõe somente reuniões e indicadores consultáveis', async () => {
    const dados = (await inicioDaConta()).body;
    expect(dados).toMatchObject({
      modelo: 'institucional', documentos: [], reunioes: [{ id: reuniao, orgao: { id: conselho } }],
      membresia: { composicao: { COMUNGANTES: 1, NAO_COMUNGANTES: 1 }, evolucao: [] },
    });
    expect(dados.indicadores).toEqual({ pessoas: 4, membros: 2, oficiais: 1, orgaos: dados.orgaos.length });
    expect(dados.orgaos).toEqual(expect.arrayContaining([
      expect.objectContaining({ sigla: 'AG', integrantes: 2 }),
      expect.objectContaining({ id: conselho, integrantes: 1 }),
      expect.objectContaining({ sigla: 'JD', integrantes: 0 }),
    ]));
    const inativo = await db.orgao_interno.findFirstOrThrow({ where: { igreja_id: igreja, tipo_padrao: 'UMP', ativo: false } });
    expect(dados.orgaos).not.toContainEqual(expect.objectContaining({ id: inativo.id }));
    expect(dados.oficiais).toHaveLength(3);
    expect(dados.oficiais[0]).toMatchObject({ id: titular, tipo: 'PRESBITERO_REGENTE', vigente: true, termino: '2090-12-31T00:00:00.000Z' });
    expect(dados.oficiais).toContainEqual(expect.objectContaining({ nome: 'Admin de teste', vigente: false, termino: '2024-06-30T00:00:00.000Z' }));
    expect(dados.oficiais).toContainEqual(expect.objectContaining({ nome: 'Oficial sem mandato anterior', vigente: false, termino: null }));
    expect(dados.membresia.admissoes).toContainEqual(expect.objectContaining({ forma: 'PROFISSAO_DE_FE' }));
    expect((await http(admin, 'get', '/autorizacao/dashboard').expect(200)).body.modelo).toBe('padrao');
  });
  it('conta as participações vigentes por órgão no dia do dashboard', async () => {
    const sociedade = await db.orgao_interno.update({ where: { igreja_id_tipo_padrao: { igreja_id: igreja, tipo_padrao: 'UPH' } }, data: { ativo: true } });
    const unidade = await db.orgao_interno.create({ data: { igreja_id: igreja, tipo: 'UNIDADE_MINISTERIAL', constituicao: 'DESIGNACAO',
      nome: 'Unidade de teste', finalidade: 'Acompanhamento', data_criacao: inicio, criador_id: admin,
      instituidor_id: titular, evidencia_instituicao: 'Ato de teste' } });
    const outro = await db.usuarios.findUniqueOrThrow({ where: { id: admin } });
    const amanha = new Date(hoje.getTime() + 86_400_000);
    await db.membro_orgao.createMany({ data: [
      { igreja_id: igreja, orgao_id: sociedade.id, pessoa_id: titular, inicio },
      { igreja_id: igreja, orgao_id: sociedade.id, pessoa_id: outro.pessoa_id!, inicio, fim: hoje, fim_ordem: 1 },
      { igreja_id: igreja, orgao_id: unidade.id, pessoa_id: titular, inicio: amanha },
      { igreja_id: igreja, orgao_id: unidade.id, pessoa_id: outro.pessoa_id!, inicio: hoje },
    ] });
    expect((await inicioDaConta()).body.orgaos).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: sociedade.id, integrantes: 1 }),
      expect.objectContaining({ id: unidade.id, integrantes: 1 }),
    ]));
  });
  it('lista os seis últimos expedidos por data de expedição, respeitando igreja, contexto, sigilo e acesso exclusivo a atas', async () => {
    const ctx = await db.contexto_secretaria.findFirstOrThrow({ where: { orgao_id: conselho } });
    const junta = await db.contexto_secretaria.findFirstOrThrow({ where: { igreja_id: igreja, orgao: { tipo: 'JUNTA' } } });
    await db.$executeRaw`SELECT instalar_estrutura_institucional(${outra}, 'CONSELHO')`;
    const fora = await db.contexto_secretaria.findFirstOrThrow({ where: { igreja_id: outra } });
    async function documento(assunto: string, data: string, estado: documento_estado = 'EXPEDIDO', contexto = ctx, restrito = false, tipo: documento_tipo = 'OUTRO') {
      const escopo = { igreja_id: contexto.igreja_id, contexto_id: contexto.id };
      const modelo = await db.modelo_documento.create({ data: { ...escopo, nome: assunto, versoes: { create: {
        numero: 1, tipo, finalidade: tipo === 'ATA' ? 'ATA_AGO' : 'OFICIO',
        configuracao: { contexto: contexto.tipo, perfil: 'GERAL', motivador: 'NAO_PERMITE', resolucoes: 'NAO_PERMITE', campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [] },
      } } }, include: { versoes: true } });
      return db.documento.create({ data: { igreja_id: contexto.igreja_id, contexto_id: contexto.id, tipo, perfil: tipo === 'ATA' ? 'ATA' : 'OFICIO',
        estado, restrito, versoes: { create: { numero: 1, modelo_versao_id: modelo.versoes[0].id, assunto, data_documento: new Date(data), conteudo: { teor: assunto, campos: {} } } } }, include: { versoes: true } });
    }
    const anteriores: string[] = [];
    for (let dia = 1; dia <= 6; dia++) anteriores.unshift((await documento('Ofício ' + dia, '2024-05-0' + dia)).id);
    const ata = await documento('Ata da Junta', '2024-05-10', 'EXPEDIDO', junta, true, 'ATA');
    await documento('Ofício reservado', '2024-05-20', 'EXPEDIDO', ctx, true);
    await documento('Ofício da Junta', '2024-05-20', 'EXPEDIDO', junta);
    await documento('Ofício de outra igreja', '2024-05-20', 'EXPEDIDO', fora);
    await documento('Ofício anulado', '2024-05-20', 'ANULADO');
    await documento('Minuta', '2024-05-20', 'EM_EDICAO');

    const doc = await documento('Comunicado do Conselho', '2023-04-01', 'APROVADO');
    const escopo = { igreja_id: igreja, contexto_id: ctx.id, versao_id: doc.versoes[0].id };
    const arrolado = await db.arrolado_documento.create({ data: { ...escopo, pessoa_id: titular, papeis: ['SECRETARIO'], assina: true, obrigatorio: true, retrato: { nome: 'Secretário de teste' } } });
    await db.documento_versao.update({ where: { id: escopo.versao_id }, data: { congelado_em: new Date('2024-05-17'), fonte_congelada: { numero: '012/2024/CONS' } } });
    const matriz = randomUUID(), scan = randomUUID(), final = randomUUID(), hash = 'a'.repeat(64);
    await db.arquivo_privado.createMany({ data: [matriz, scan, final].map(id => ({ id, igreja_id: igreja, usuario_id: admin, tamanho: 1, sha256: hash })) });
    await db.expedicao_documento.create({ data: { ...escopo, operador_id: admin, fuso_iana: 'America/Sao_Paulo', modalidade: 'FISICA',
      codigo_verificacao: randomUUID().replaceAll('-', ''), matriz_id: matriz, manifesto_aceite: {}, aceite_sha256: hash } });
    await db.conferencia_fisica.create({ data: { ...escopo, arquivo_id: scan, operador_id: admin, operador_nome: 'Admin', evidencia: 'Via assinada' } });
    await db.assinatura_documento.create({ data: { ...escopo, arrolado_id: arrolado.id, metodo: 'FISICA', manifesto_sha256: hash, evidencias: {} } });
    await db.expedicao_documento.update({ where: { versao_id: escopo.versao_id }, data: { estado: 'CONCLUIDA', expedido_em: new Date('2024-05-19T02:30:00Z'),
      arquivo_final_id: final, manifesto_final: {}, final_sha256: hash } });
    await db.documento.update({ where: { id: doc.id }, data: { estado: 'EXPEDIDO' } });

    const { documentos } = (await inicioDaConta()).body;
    expect(documentos.map(d => d.id)).toEqual([doc.id, ata.id, ...anteriores.slice(0, 4)]);
    expect(documentos[0]).toMatchObject({ assunto: doc.versoes[0].assunto, contexto_id: ctx.id, numero: '012/2024/CONS', data: '2024-05-18', data_de_expedicao: true });
    expect(documentos[1]).toMatchObject({ contexto_id: junta.id, data: '2024-05-10', data_de_expedicao: false });
  });
  it('limita a configuração ao administrador da igreja e valida o modelo recebido', async () => {
    const path = '/autorizacao/modelos-atuacao/' + perfil + '/dashboard';
    await http(conta, 'patch', path).send({ dashboard: 'financeiro' }).expect(403);
    await http(externo, 'patch', path).send({ dashboard: 'financeiro' }).expect(404);
    await alterar('outro').expect(400);
    expect((await http(externo, 'get', '/autorizacao/dashboard').expect(200)).body.indicadores).toMatchObject({ pessoas: 1, contas: 0, lancamentos: 0 });
  });
  it('aplica pastoral à sessão aberta e calcula o fluxo financeiro além da primeira página', async () => {
    const institucional = (await inicioDaConta()).body;
    await alterar('pastoral').expect(200);
    const pastoral = (await inicioDaConta()).body;
    expect(pastoral.documentos).toBeNull();
    expect(pastoral.orgaos).toEqual(institucional.orgaos);
    expect(pastoral.oficiais).toEqual(institucional.oficiais);
    expect(pastoral).toHaveProperty('indicadores', { pessoas: 4, contas: null, acoes: null, lancamentos: 25 });
    expect(pastoral.membresia.evolucao).toHaveLength(12);
    expect(pastoral.membresia.evolucao[11].ativos).toBe(2);
    expect(pastoral.membresia.evolucao_semestral).toHaveLength(6);
    expect(pastoral.membresia.evolucao_semestral[5].ativos).toBe(2);
    expect(pastoral.membresia.evolucao_anual).toHaveLength(5);
    expect(pastoral.membresia.evolucao_anual[4].ativos).toBe(2);
    await alterar('financeiro').expect(200);
    const financeiro = (await inicioDaConta()).body;
    expect(financeiro).toMatchObject(totaisEsperados);
    expect(pastoral).toMatchObject(totaisEsperados);
    expect(financeiro.recentes).toHaveLength(5);
    expect(financeiro.membresia).toBeNull();
  });
  it('usa o vínculo pastoral institucional na data de referência e conta o pastor uma vez', async () => {
    await alterar('institucional').expect(200);
    const pessoa = await db.pessoas.create({ data: { igreja_id: igreja, nome_completo: 'Pastor de teste',
      sexo: 'MASCULINO', data_nascimento: new Date('1980-10-10') } });
    const pastor = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id: pessoa.id, tipo: 'PRESBITERO_DOCENTE' } });
    const dia = (intervalo: number) => new Date(hoje.getTime() + intervalo * 86_400_000);
    const vinculo = (inicio: number, fim: number | null, institucional = true) => db.vinculo_pastoral.create({ data: {
      igreja_id: igreja, oficial_id: pastor.id, modalidade: 'Pastor efetivo', concilio: 'Conselho', ato: 'Eleição', evidencia: 'Ata',
      data_inicio: dia(inicio), data_fim: fim === null ? null : dia(fim), exercicio_institucional: institucional,
    } });
    try {
      await vinculo(-400, -31);
      await vinculo(30, 120);
      await vinculo(-5, null, false);
      const anterior = (await inicioDaConta()).body;
      expect(anterior.indicadores.oficiais).toBe(1);
      expect(anterior.oficiais.filter(o => o.id === pessoa.id)).toEqual([
        expect.objectContaining({ tipo: 'PRESBITERO_DOCENTE', vigente: false, termino: dia(-31).toISOString() }),
      ]);
      expect(anterior.oficiais.map(o => o.nome)).toEqual([
        'Secretário de teste', 'Pastor de teste', 'Admin de teste', 'Oficial sem mandato anterior',
      ]);

      const atual = await vinculo(-30, 0);
      const dados = (await inicioDaConta()).body;
      expect(dados.indicadores.oficiais).toBe(2);
      expect(dados.oficiais.filter(o => o.id === pessoa.id)).toEqual([
        expect.objectContaining({ vigente: true, posse: dia(-30).toISOString(), termino: hoje.toISOString() }),
      ]);

      await db.vinculo_pastoral.update({ where: { id: atual.id }, data: { data_fim: null } });
      await db.mandato_oficial.create({ data: { igreja_id: igreja, oficial_id: diaconoSemMandato,
        data_eleicao: dia(-2), data_posse: dia(-1), termino_previsto: dia(90),
        autoridade: 'Assembleia', evidencia: 'Ata', avaliacao_eleicao: {} } });
      await alterar('pastoral').expect(200);
      const { oficiais } = (await inicioDaConta()).body;
      expect(oficiais.filter(o => o.id === pessoa.id)).toEqual([
        expect.objectContaining({ tipo: 'PRESBITERO_DOCENTE', vigente: true, posse: dia(-30).toISOString(), termino: null }),
      ]);
      expect(oficiais.map(o => [o.tipo, o.vigente])).toEqual([
        ['PRESBITERO_DOCENTE', true], ['PRESBITERO_REGENTE', true], ['DIACONO', true], ['DIACONO', false],
      ]);
    } finally {
      await db.mandato_oficial.deleteMany({ where: { igreja_id: igreja, oficial_id: diaconoSemMandato } });
      await db.vinculo_pastoral.deleteMany({ where: { igreja_id: igreja, oficial_id: pastor.id } });
      await db.oficial.delete({ where: { id: pastor.id } });
      await db.pessoas.delete({ where: { id: pessoa.id } });
    }
  });
  it('volta ao padrão sem dados concedidos ao revogar o perfil', async () => {
    await http(admin, 'post', '/autorizacao/concessoes-modelo/' + concessao + '/revogar').send({}).expect(201);
    expect((await inicioDaConta()).body).toMatchObject({ modelo: 'padrao', indicadores: { pessoas: null, lancamentos: null }, recentes: null, pagina: null });
  });
  it('respeita o acesso ao rol ao mostrar o total da Assembleia Geral', async () => {
    const ocupacao = await db.ocupacao_cargo.findFirstOrThrow({ where: { igreja_id: igreja, pessoa_id: titular, orgao_id: conselho } });
    const base = '/autorizacao/modelos-atuacao';
    const { body: perfilOrgaos } = await http(admin, 'post', base).send({ nome: 'Consulta dos órgãos',
      requisitos: [{ tipo: 'cargo', id: ocupacao.cargo_id }], acoes: ['ORGAOS_CONSULTAR'], dashboard: 'institucional' }).expect(201);
    const rota = base + '/' + perfilOrgaos.id + '/concessoes';
    const { body: { previa } } = await http(admin, 'post', rota + '/previa').send({ usuario_id: conta }).expect(201);
    const { body: vinculo } = await http(admin, 'post', rota).send({ usuario_id: conta, previa }).expect(201);
    try {
      const { body } = await inicioDaConta();
      expect(body.membresia).toBeNull();
      expect(body.orgaos).toEqual(expect.arrayContaining([
        expect.objectContaining({ sigla: 'AG', integrantes: null }),
        expect.objectContaining({ id: conselho, integrantes: 1 }),
      ]));
      await http(admin, 'patch', base + '/' + perfilOrgaos.id + '/dashboard').send({ dashboard: 'diaconal' }).expect(200);
      expect((await inicioDaConta()).body).toMatchObject({ modelo: 'diaconal', fluxo: null, membresia: null, diaconia: [] });
    } finally {
      await http(admin, 'post', '/autorizacao/concessoes-modelo/' + vinculo.id + '/revogar').send({}).expect(201);
    }
  });

  it('mostra a Junta em exercício, seus cargos vigentes e os documentos expedidos que o diácono pode consultar', async () => {
    const junta = await db.contexto_secretaria.findFirstOrThrow({ where: { igreja_id: igreja, orgao: { tipo: 'JUNTA' } } });
    const orgao_id = junta.orgao_id!;
    const diacono = await db.oficial.findUniqueOrThrow({ where: { id: diaconoSemMandato }, include: { pessoa: true } });
    const pessoa_id = diacono.pessoa_id;
    const termino = new Date('2090-12-31');
    await db.eventos_membresia.create({ data: { igreja_id: igreja, pessoa_id, data_evento: inicio, tipo_evento: 'ADMISSAO',
      rol: 'COMUNGANTES', motivacao_evento: 'PROFISSAO_DE_FE', referencia_documental: 'Admissão em ata' } });
    await db.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: diacono.id, data_efeito: inicio, ordem: 1,
      tipo: 'ORDENACAO', autoridade: 'Conselho', evidencia: 'Ata de ordenação' } });
    await db.mandato_oficial.create({ data: { igreja_id: igreja, oficial_id: diacono.id, data_eleicao: inicio, data_posse: inicio,
      termino_previsto: termino, autoridade: 'Assembleia', evidencia: 'Ata de eleição', avaliacao_eleicao: {} } });
    const cargo = await db.cargo_orgao.findFirstOrThrow({ where: { igreja_id: igreja, orgao_id, codigo: 'PRESIDENTE' } });
    await db.ocupacao_cargo.create({ data: { igreja_id: igreja, orgao_id, pessoa_id, cargo_id: cargo.id, inicio } });
    const anterior = await db.cargo_orgao.findFirstOrThrow({ where: { igreja_id: igreja, orgao_id, codigo: 'VICE_PRESIDENTE' } });
    await db.ocupacao_cargo.create({ data: { igreja_id: igreja, orgao_id, pessoa_id, cargo_id: anterior.id,
      inicio: new Date('2010-01-01'), termino_previsto: new Date('2019-12-31'), fim: inicio, fim_ordem: 1 } });
    const usuario = await db.usuarios.create({ data: { igreja_id: igreja, pessoa_id, nome_usuario: 'Diácono de teste',
      email_login: randomUUID() + '@example.invalid', senha_hash: 'inutilizavel', perfil: 'COMUM', conta_atuacao: true } });
    cookies.set(usuario.id, 'provisao_session=' + await app.get(SessionService).create(usuario.id, igreja, usuario.auth_version));

    const base = '/autorizacao/modelos-atuacao';
    const { body: modelo } = await http(admin, 'post', base).send({ nome: 'Diácono', dashboard: 'diaconal',
      requisitos: [{ tipo: 'oficio', oficio: 'DIACONO' }], acoes: ['MEMBRESIA_CONSULTAR', 'ORGAOS_CONSULTAR', 'BALANCO_CONSULTAR'] }).expect(201);
    const concessoes = base + '/' + modelo.id + '/concessoes';
    const { body: { previa } } = await http(admin, 'post', concessoes + '/previa').send({ usuario_id: usuario.id }).expect(201);
    await http(admin, 'post', concessoes).send({ usuario_id: usuario.id, previa }).expect(201);

    async function ataExpedida(contexto_id: string, assunto: string, restrito = false) {
      const modelo = await db.modelo_documento.create({ data: { igreja_id: igreja, contexto_id, nome: assunto, versoes: { create: {
        numero: 1, tipo: 'ATA', finalidade: 'ATA_AGO', configuracao: {},
      } } }, include: { versoes: true } });
      return db.documento.create({ data: { igreja_id: igreja, contexto_id, tipo: 'ATA', perfil: 'ATA_AGO', estado: 'EXPEDIDO', restrito,
        versoes: { create: { numero: 1, modelo_versao_id: modelo.versoes[0].id, assunto, data_documento: hoje,
          conteudo: { teor: 'Ata', campos: {} } } },
      } });
    }
    const ata = await ataExpedida(junta.id, 'Ata expedida da Diaconia');
    const conselhoContexto = await db.contexto_secretaria.findFirstOrThrow({ where: { igreja_id: igreja, orgao_id: conselho } });
    const restrito = await ataExpedida(conselhoContexto.id, 'Ata reservada do Conselho', true);

    const { body: dados } = await http(usuario.id, 'get', '/autorizacao/dashboard').expect(200);
    expect(dados).toMatchObject({ modelo: 'diaconal', oficiais: null, orgaos: null,
      membresia: { composicao: { COMUNGANTES: 2, NAO_COMUNGANTES: 1 }, evolucao: [] },
      diaconia: [{ id: pessoa_id, nome: diacono.pessoa.nome_completo, cargos: [cargo.nome], posse: inicio.toISOString(),
        termino: termino.toISOString(), revisao_pendente: false }],
    });
    expect(dados.membresia.admissoes).toEqual(expect.arrayContaining([expect.objectContaining({ nome: diacono.pessoa.nome_completo })]));
    expect(dados).toMatchObject(totaisEsperados);
    expect(dados.documentos.map(d => d.id)).toContain(ata.id);
    expect(dados.documentos.map(d => d.id)).not.toContain(restrito.id);
  });
});
