import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { usuarios_perfil } from '@prisma/client';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { SessionService } from '../src/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';

const integration = process.env.E00_INTEGRATION === '1' ? describe : describe.skip;
integration('Base de autorização por conta e por igreja', () => {
  let db: PrismaService, app: INestApplication;
  const igreja = randomUUID(), outra = randomUUID();
  const fundamento = 'Ata de conferência da identidade e do serviço';
  const antes = new Date('2020-01-01');
  const cookie = new Map<string,string>();
  let admin: string, revisor: string, comum: string, alternativa: string, auditor: string, outroAdmin: string, mesmaPessoaAdmin: string;
  let pessoa: string, modelo: string, presidencia: string, contextoConselho: string;
  const http = (id: string, verbo: 'get' | 'post' | 'patch', rota: string) => request(app.getHttpServer())[verbo](rota)
    .set('Cookie', cookie.get(id)!).set('Origin','http://localhost:3001').set('X-Provisao-Request','1');
  const me = async (id: string) => (await http(id,'get','/autorizacao/me').expect(200)).body;
  const atuar = (id: string | null, anterior: string | null, operador = admin) => http(operador,'post','/autorizacao/conta-atuacao')
    .send({ conta_id: id, anterior_id: anterior, pessoa_id: pessoa, fundamento });
  const conceder = (id: string, acao = 'PESSOAS_CONSULTAR', operador = admin, fim: string | null = null) =>
    http(operador,'post','/autorizacao/contas/'+id+'/atribuicoes').send({ acao, fundamento, inicio: antes.toISOString(), fim });
  async function criarPessoa(igreja_id = igreja) {
    return (await db.pessoas.create({ data: { igreja_id, nome_completo: 'Pessoa de ensaio', sexo: 'MASCULINO', data_nascimento: antes } })).id;
  }
  async function criarConta(perfil: usuarios_perfil, igreja_id = igreja, pessoa_id?: string) {
    const id = randomUUID();
    await db.usuarios.create({ data: { id, igreja_id, pessoa_id: pessoa_id ?? await criarPessoa(igreja_id), nome_usuario: 'Conta de ensaio',
      perfil, senha_hash: 'inutilizavel', email_login: id+'@example.invalid' } });
    cookie.set(id,'provisao_session='+await app.get(SessionService).create(id, igreja_id, 0));
    return id;
  }
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== 'postgresql://provisao_test:provisao_test@127.0.0.1:55439/provisao_test?schema=public')
      throw new Error('Exige banco descartável E00.');
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.init();
    db = app.get(PrismaService);
    for (const id of [igreja, outra]) await db.igreja.create({ data: { id, nome: 'Igreja de ensaio', mfa_obrigatorio: false } });
    await db.$executeRaw`SELECT instalar_estrutura_institucional(${igreja})`;
    pessoa = await criarPessoa();
    admin = await criarConta('ADMINISTRADOR'); revisor = await criarConta('ADMINISTRADOR');
    comum = await criarConta('COMUM', igreja, pessoa); alternativa = await criarConta('COMUM', igreja, pessoa);
    mesmaPessoaAdmin = await criarConta('ADMINISTRADOR', igreja, pessoa);
    auditor = await criarConta('AUDITOR'); outroAdmin = await criarConta('ADMINISTRADOR', outra);
    const pastor = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id: pessoa, tipo: 'PRESBITERO_DOCENTE' } });
    await db.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: pastor.id, tipo: 'ORDENACAO', data_efeito: antes, ordem: 1, autoridade: 'Concílio', evidencia: fundamento } });
    await db.vinculo_pastoral.create({ data: { igreja_id: igreja, oficial_id: pastor.id, modalidade: 'Pastor', concilio: 'Concílio', ato: 'Posse', evidencia: fundamento, data_inicio: antes, exercicio_institucional: true } });
    presidencia = (await db.presidencia_conselho.create({ data: { igreja_id: igreja, oficial_id: pastor.id, inicio: antes, registrado_por: admin, evidencia: fundamento } })).id;
    const conselho = await db.contexto_secretaria.findFirstOrThrow({ where: { igreja_id: igreja, orgao: { tipo: 'CONSELHO' } } });
    contextoConselho = conselho.id;
    modelo = (await db.modelo_documento.create({ data: { igreja_id: igreja, contexto_id: conselho.id, nome: 'Modelo de ensaio' } })).id;
    await db.modelo_documento_versao.create({ data: { modelo_id: modelo, contexto_id: conselho.id, igreja_id: igreja, tipo: 'OUTRO', finalidade: 'CARTA', numero: 1,
      configuracao: { perfil: 'CARTA', contexto: 'ORGAO', motivador: 'OPCIONAL', resolucoes: 'OPCIONAL', campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [],
        atuacao: { criar: ['PRESIDENCIA_CONSELHO'], preparar: [], assinar: [] } } } });
  });
  afterAll(async () => { if (app) await app.close(); });

  it('compara a regra legada e aplica a atribuição na conta comum', async () => {
    await http(admin,'get','/pessoas').expect(200);
    await http(comum,'get','/pessoas').expect(403);
    const r = await http(admin, 'post', '/autorizacao/contas/' + comum + '/atribuicoes')
      .send({ acao: 'PESSOAS_CONSULTAR', inicio: antes.toISOString(), fim: null }).expect(201);
    expect((await me(comum)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'PESSOAS_CONSULTAR', permite: true }));
    await http(comum,'get','/pessoas').expect(200);
    await http(comum,'get','/contas').expect(403);
    const eventos = (await http(admin,'get','/autorizacao/historico').expect(200)).body.itens;
    expect(eventos).toContainEqual(expect.objectContaining({ destinatario_id: comum, fundamento: 'ATRIBUICAO_VIGENTE',
      dados: expect.objectContaining({ legado: false, proposta: true, origem_proposta: r.body.id }) }));
    expect(eventos).toContainEqual(expect.objectContaining({ destinatario_id: admin, fundamento: 'SEM_ATRIBUICAO',
      dados: expect.objectContaining({ legado: true, proposta: false }) }));
    await http(admin,'post','/autorizacao/atribuicoes/'+r.body.id+'/revogar').send({}).expect(201);
    expect((await me(comum)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'PESSOAS_CONSULTAR', permite: false, motivo: 'ATRIBUICAO_REVOGADA' }));
    const historico = await db.evento_autorizacao.findMany({ where: { igreja_id: igreja, recurso_id: r.body.id, operador_id: admin } });
    expect(historico).toEqual(expect.arrayContaining([
      expect.objectContaining({ acao: 'CONCEDER_SERVICO', fundamento: 'Concessão de atribuição de serviço.', destinatario_id: comum }),
      expect.objectContaining({ acao: 'REVOGAR_SERVICO', fundamento: 'Revogação de atribuição de serviço.', destinatario_id: comum }),
    ]));
  });

  it('bloqueia autoconcessão pelos dois logins, isolamento, escrita de auditor e autoridade por perfil para assinar', async () => {
    await conceder(comum, 'PESSOAS_CONSULTAR', mesmaPessoaAdmin).expect(403);
    await atuar(comum, null, mesmaPessoaAdmin).expect(403);
    await conceder(comum, 'PESSOAS_CONSULTAR', outroAdmin).expect(404);
    await conceder(auditor, 'PESSOAS_CADASTRAR').expect(400);
    await conceder(comum, 'ASSINAR_DOCUMENTO').expect(400);
    for (const id of [admin, auditor]) {
      expect((await me(id)).cargos_propostos).toEqual([]);
    }
    await http(comum,'get','/autorizacao/historico').expect(403);
    await http(outroAdmin,'get','/autorizacao/contas/'+comum).expect(404);
  });

  it('serializa escolhas e concessões concorrentes e exige CSRF no comando de troca', async () => {
    const pessoaLocal = await criarPessoa();
    const primeiro = await criarConta('COMUM', igreja, pessoaLocal), segundo = await criarConta('COMUM', igreja, pessoaLocal);
    const body = (id: string) => ({ conta_id: id, anterior_id: null, pessoa_id: pessoaLocal, fundamento });
    await request(app.getHttpServer()).post('/autorizacao/conta-atuacao').set('Cookie', cookie.get(admin)!).send(body(primeiro)).expect(403);
    const disputas = await Promise.all([primeiro, segundo].map(id => http(admin,'post','/autorizacao/conta-atuacao').send(body(id))));
    expect(disputas.map(r => r.status).sort()).toEqual([201, 409]);
    expect(await db.usuarios.count({ where: { pessoa_id: pessoaLocal, igreja_id: igreja, conta_atuacao: true } })).toBe(1);
    const concessoes = await Promise.all([conceder(primeiro), conceder(primeiro)]);
    expect(concessoes.map(r => r.status).sort()).toEqual([201, 409]);
  });

  it('seleciona, troca e retira a conta de atuação sem preenchimento de fundamento', async () => {
    const pessoa_id = await criarPessoa();
    const primeira = await criarConta('COMUM', igreja, pessoa_id);
    const segunda = await criarConta('COMUM', igreja, pessoa_id);
    const mudancas = [
      { conta_id: primeira, anterior_id: null, motivo: 'Seleção da conta de atuação institucional.' },
      { conta_id: segunda, anterior_id: primeira, motivo: 'Troca da conta de atuação institucional.' },
      { conta_id: null, anterior_id: segunda, motivo: 'Retirada da conta de atuação institucional.' },
    ];
    for (const { conta_id, anterior_id, motivo } of mudancas) {
      await http(admin, 'post', '/autorizacao/conta-atuacao').send({ pessoa_id, conta_id, anterior_id }).expect(201, { conta_id });
      const selecionada = await db.usuarios.findFirst({ where: { igreja_id: igreja, pessoa_id, conta_atuacao: true }, select: { id: true } });
      expect(selecionada?.id ?? null).toBe(conta_id);
      const evento = await db.evento_autorizacao.findFirstOrThrow({
        where: { igreja_id: igreja, acao: 'ESCOLHER_CONTA', pessoa_id, destinatario_id: conta_id },
      });
      expect(evento).toMatchObject({ operador_id: admin, fundamento: motivo, dados: { anterior_id } });
    }
  });

  it('permite que um administrador encaminhe e confira a presidência e transfere os poderes entre sessões abertas', async () => {
    const conferir = (id: string, etapa: string) => http(id,'post','/autorizacao/presidencias/'+presidencia+'/'+etapa).send({ fundamento });
    const comparar = async (id: string) => (await http(admin,'get','/autorizacao/contas/'+id+'/modelos/'+modelo).expect(200)).body[0];
    await atuar(comum, null).expect(201);
    const reunioes = '/secretaria/reunioes?contexto=' + contextoConselho;
    await http(comum, 'get', reunioes).expect(404);
    await conferir(admin,'conferir').expect(403);
    await conferir(mesmaPessoaAdmin,'encaminhar').expect(403);
    await conferir(outroAdmin,'encaminhar').expect(404);
    const { body: encaminhamento } = await conferir(admin,'encaminhar').expect(201);
    expect((await comparar(comum)).proposta).toMatchObject({ permite: false, motivo: 'PRESIDENCIA_SEM_CONFERENCIA' });
    await conferir(mesmaPessoaAdmin,'conferir').expect(403);
    await conferir(auditor,'conferir').expect(403);
    await conferir(outroAdmin,'conferir').expect(404);
    const { body: conferencia } = await conferir(admin,'conferir').expect(201);
    await conferir(admin,'conferir').expect(409);
    expect(await db.evento_autorizacao.findUnique({ where: { id: conferencia.id } })).toMatchObject({
      acao: 'PRESIDENCIA_CONFERIDA', operador_id: admin, recurso_id: presidencia, pessoa_id: pessoa,
      dados: expect.objectContaining({ encaminhamento_id: encaminhamento.id }),
    });
    expect(await comparar(comum)).toMatchObject({ proposta: { permite: true, origem: presidencia } });
    const { body: contextos } = await http(comum, 'get', '/secretaria/contextos').expect(200);
    expect(contextos).toContainEqual(expect.objectContaining({ id: contextoConselho, pode_preparar: true, pode_agendar: true }));
    await http(comum, 'get', reunioes).expect(200);
    expect((await me(comum)).cargos_propostos).toContainEqual(expect.objectContaining({ cargo: 'Presidente do Conselho', origem_id: presidencia }));
    expect((await me(alternativa)).cargos_propostos).toEqual([]);
    await atuar(alternativa, comum).expect(201);
    await atuar(comum, null).expect(409);
    expect((await me(comum)).cargos_propostos).toEqual([]);
    expect((await comparar(alternativa)).proposta.permite).toBe(true);
    await db.presidencia_conselho.update({ where: { id: presidencia }, data: { fim: new Date() } });
    expect((await me(alternativa)).cargos_propostos).toEqual([]);
  });

  it('respeita o fim exclusivo e a troca de vínculo sem reativar atribuições antigas', async () => {
    const r = await conceder(alternativa, 'AUDITORIA_CONSULTAR').expect(201);
    await db.atribuicao_servico.update({ where: { id: r.body.id }, data: { fim: new Date() } });
    expect((await me(alternativa)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'AUDITORIA_CONSULTAR', motivo: 'ATRIBUICAO_EXPIRADA' }));
    await conceder(alternativa, 'PESSOAS_CADASTRAR').expect(201);
    const vincular = (valor: string | null) => http(admin,'patch','/usuarios/'+alternativa+'/pessoa').send({ pessoa_id: valor });
    await vincular(null).expect(200); await vincular(pessoa).expect(200);
    const dados = await me(alternativa);
    expect(dados.conta_atuacao).toBe(false);
    expect(dados.servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'PESSOAS_CADASTRAR', motivo: 'VINCULO_ALTERADO', permite: false }));
    const e = await db.evento_autorizacao.findFirstOrThrow({ where: { igreja_id: igreja, acao: 'CONCEDER_SERVICO' } });
    await expect(db.evento_autorizacao.update({ where: { id: e.id }, data: { fundamento: 'Outro' } })).rejects.toThrow(/imutável/);
  });

  it('permite conceder e revogar um perfil elegível sem conceder poderes de administração à presidência', async () => {
    const ano = new Date().getUTCFullYear();
    const inicio = new Date(`${ano - 1}-01-01`);
    const hoje = new Date();
    hoje.setUTCHours(0, 0, 0, 0);
    const termino = new Date(`${ano + 1}-12-31`);
    const cargo = await db.cargo_orgao.findFirstOrThrow({
      where: { igreja_id: igreja, codigo: { in: ['PRIMEIRO_SECRETARIO', 'SECRETARIO'] }, orgao: { tipo: 'CONSELHO' } },
    });
    const titular = await criarPessoa();
    const conta = await criarConta('COMUM', igreja, titular);
    const segundaConta = await criarConta('COMUM', igreja, titular);
    const semCargo = await criarConta('COMUM');
    await db.usuarios.updateMany({ where: { id: { in: [conta, semCargo] } }, data: { conta_atuacao: true } });
    const oficial = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id: titular, tipo: 'PRESBITERO_REGENTE' } });
    await db.eventos_membresia.create({ data: { igreja_id: igreja, pessoa_id: titular, data_evento: inicio,
      tipo_evento: 'ADMISSAO', rol: 'COMUNGANTES', motivacao_evento: 'PROFISSAO_DE_FE' } });
    await db.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: oficial.id, tipo: 'ORDENACAO', data_efeito: inicio,
      ordem: 1, autoridade: 'Conselho', evidencia: fundamento } });
    const mandato = await db.mandato_oficial.create({ data: { igreja_id: igreja, oficial_id: oficial.id, data_eleicao: inicio,
      data_posse: inicio, termino_previsto: termino, autoridade: 'Assembleia', evidencia: fundamento, avaliacao_eleicao: {} } });
    const ocupacao = await db.ocupacao_cargo.create({ data: { igreja_id: igreja, pessoa_id: titular, cargo_id: cargo.id, orgao_id: cargo.orgao_id,
      inicio, termino_previsto: termino } });

    const pessoaPastor = await criarPessoa();
    const presidente = await criarConta('COMUM', igreja, pessoaPastor);
    await db.usuarios.update({ where: { id: presidente }, data: { conta_atuacao: true } });
    const pastor = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id: pessoaPastor, tipo: 'PRESBITERO_DOCENTE' } });
    await db.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: pastor.id, tipo: 'ORDENACAO', data_efeito: inicio,
      ordem: 1, autoridade: 'Concílio', evidencia: fundamento } });
    await db.vinculo_pastoral.create({ data: { igreja_id: igreja, oficial_id: pastor.id, modalidade: 'Pastor', concilio: 'Concílio',
      ato: 'Posse', evidencia: fundamento, data_inicio: inicio, exercicio_institucional: true } });
    const presidenteRegistro = await db.presidencia_conselho.create({ data: { igreja_id: igreja, oficial_id: pastor.id,
      inicio: hoje, registrado_por: admin, evidencia: fundamento } });

    const modelos = '/autorizacao/modelos-atuacao';
    const { body: opcoes } = await http(admin, 'get', modelos + '/opcoes').expect(200);
    expect(opcoes.catalogo).toEqual(expect.arrayContaining([
      expect.objectContaining({ acao: 'HISTORICO_MEMBRESIA_RETIFICAR', area: 'pessoas-membresia' }),
      expect.objectContaining({ acao: 'AUTORIZACOES_FINANCEIRAS_REGISTRAR', area: 'financeiro' }),
      expect.objectContaining({ acao: 'CARGOS_REGISTRAR', area: 'institucional' }),
      expect.objectContaining({ acao: 'ACOES_EDITAR', area: 'administracao' }),
    ]));
    expect(new Set(opcoes.catalogo.map(item => item.area))).toEqual(
      new Set(['pessoas-membresia', 'financeiro', 'institucional', 'administracao']),
    );
    const entrada = { nome: ' Perfil   Secretário ', requisito: { tipo: 'cargo', id: cargo.id },
      acoes: ['AUDITORIA_CONSULTAR', 'PESSOAS_CONSULTAR', 'MANDATOS_REGISTRAR'], fundamento };
    await http(presidente, 'get', modelos).expect(403);
    await db.evento_autorizacao.create({ data: { igreja_id: igreja, operador_id: revisor, pessoa_id: pessoaPastor,
      acao: 'PRESIDENCIA_CONFERIDA', recurso_id: presidenteRegistro.id, fundamento, dados: {} } });
    await http(presidente, 'post', modelos).send(entrada).expect(403);
    await http(admin, 'post', modelos).send({ ...entrada, acoes: ['PRESIDENCIA_CONFERIR'] }).expect(400);
    const { body: modeloCriado } = await http(admin, 'post', modelos).send(entrada).expect(201);
    expect(modeloCriado.nome).toBe('Perfil Secretário');
    await http(admin, 'post', modelos).send({ ...entrada, nome: 'perfil secretário' }).expect(409);
    expect((await http(presidente, 'get', modelos).expect(200)).body).toMatchObject({ pode_criar: false, modelos: [expect.objectContaining({ id: modeloCriado.id })] });
    expect((await http(outroAdmin, 'get', modelos).expect(200)).body.modelos).toEqual([]);
    expect((await http(admin, 'get', '/autorizacao/navegacao').expect(200)).body.perfis_atuacao).toEqual([]);

    const rota = modelos + '/' + modeloCriado.id + '/concessoes';
    const previa = (operador: string, usuario_id: string) => http(operador, 'post', rota + '/previa').send({ usuario_id });
    await http(outroAdmin, 'get', rota).expect(404);
    await previa(presidente, presidente).expect(403);
    await previa(presidente, segundaConta).expect(400);
    await previa(presidente, semCargo).expect(400);
    expect((await http(presidente, 'get', rota).expect(200)).body.contas.map(c => c.id)).toEqual([conta]);
    await http(conta, 'get', '/pessoas').expect(403);
    const selecao = '/oficiais/indicacoes/selecao-atas';
    const candidatos = '/oficiais/indicacoes/candidatos';
    const contextoAssembleia = await db.contexto_secretaria.findFirstOrThrow({ where: { igreja_id: igreja, tipo: 'ASSEMBLEIA_GERAL' } });
    const modeloAta = await db.modelo_documento.create({ data: { igreja_id: igreja, contexto_id: contextoAssembleia.id, nome: 'Ata de eleição' } });
    const baseAta = { igreja_id: igreja, contexto_id: contextoAssembleia.id };
    const versaoModelo = await db.modelo_documento_versao.create({ data: { ...baseAta, modelo_id: modeloAta.id,
      numero: 1, tipo: 'ATA', finalidade: 'TESTE', configuracao: {} } });
    const documento = await db.documento.create({ data: { ...baseAta, tipo: 'ATA', estado: 'APROVADO', perfil: 'TESTE' } });
    const ata = await db.documento_versao.create({ data: { ...baseAta, documento_id: documento.id, numero: 1,
      modelo_versao_id: versaoModelo.id, data_documento: hoje, assunto: 'Eleição de ensaio', conteudo: {} } });
    const buscarAtas = () => http(conta, 'get', selecao).query({ tipo: 'ASSEMBLEIA' });
    const buscarCandidatos = () => http(conta, 'get', candidatos).query({ tipo: 'ASSEMBLEIA', ata: ata.id });
    await buscarAtas().expect(403);
    await buscarCandidatos().expect(403);
    await conceder(conta, 'AUDITORIA_CONSULTAR').expect(201);
    const { body: proposta } = await previa(presidente, conta).expect(201);
    expect(proposta.itens).toEqual([
      expect.objectContaining({ acao: 'AUDITORIA_CONSULTAR', sobreposta: true }),
      expect.objectContaining({ acao: 'MANDATOS_REGISTRAR', sobreposta: false }),
      expect.objectContaining({ acao: 'PESSOAS_CONSULTAR', sobreposta: false }),
    ]);
    const aplicar = (operador: string, previa: string) => http(operador, 'post', rota).send({ usuario_id: conta, previa });
    const { body: { id: concessao } } = await aplicar(presidente, proposta.previa).expect(201);
    await aplicar(admin, proposta.previa).expect(409);
    await http(conta, 'get', '/pessoas').expect(200);
    expect((await http(conta, 'get', '/autorizacao/navegacao').expect(200)).body.perfis_atuacao).toEqual(['Perfil Secretário']);
    const listagemMandatos = '/orgaos/' + cargo.orgao_id + '/mandatos';
    expect((await http(conta, 'get', listagemMandatos).expect(200)).body.pode_registrar).toBe(true);
    await buscarAtas().expect(200).expect(r => expect(r.body.itens).toContainEqual(expect.objectContaining({ versao_id: ata.id })));
    await buscarCandidatos().expect(200);
    const ato = await db.evento_autorizacao.findFirstOrThrow({ where: { recurso_id: concessao, acao: 'ATRIBUIR_MODELO_ATUACAO' } });
    expect(ato).toMatchObject({ operador_id: presidente, fundamento: 'Concessão de perfil de acesso.' });
    expect(ato.dados).toMatchObject({ qualificacao_id: ocupacao.id, acoes: ['MANDATOS_REGISTRAR', 'PESSOAS_CONSULTAR'] });

    const { body: atribuicoes } = await http(admin, 'get', '/autorizacao/contas/' + conta).expect(200);
    const vinculada = atribuicoes.atribuicoes.find(a => a.concessao_modelo_id === concessao);
    await http(admin, 'post', '/autorizacao/atribuicoes/' + vinculada.id + '/revogar').send({ fundamento }).expect(400);
    const revogar = '/autorizacao/concessoes-modelo/' + concessao + '/revogar';
    await http(presidente, 'post', revogar).send({}).expect(201);
    expect(await db.evento_autorizacao.findFirst({ where: { recurso_id: concessao, acao: 'REVOGAR_MODELO_ATUACAO' } }))
      .toMatchObject({ operador_id: presidente, fundamento: 'Revogação de perfil de acesso.', dados: { modelo_id: modeloCriado.id } });
    await http(conta, 'get', '/pessoas').expect(403);
    await buscarAtas().expect(403);
    await buscarCandidatos().expect(403);
    expect((await http(conta, 'get', '/autorizacao/navegacao').expect(200)).body.perfis_atuacao).toEqual([]);
    expect((await me(conta)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'AUDITORIA_CONSULTAR', permite: true }));

    const { body: perfilSobreposto } = await http(admin, 'post', modelos).send({
      ...entrada, nome: 'Secretário com atribuição individual', dashboard: 'institucional', acoes: ['AUDITORIA_CONSULTAR'],
    }).expect(201);
    const rotaSobreposta = modelos + '/' + perfilSobreposto.id + '/concessoes';
    const { body: sobreposta } = await http(admin, 'post', rotaSobreposta + '/previa').send({ usuario_id: conta }).expect(201);
    expect(sobreposta.itens).toEqual([expect.objectContaining({ acao: 'AUDITORIA_CONSULTAR', sobreposta: true })]);
    const dadosConcessao = { usuario_id: conta, previa: sobreposta.previa };
    const { body: vinculo } = await http(admin, 'post', rotaSobreposta).send(dadosConcessao).expect(201);
    expect(vinculo.atribuidas).toBe(0);
    await http(admin, 'post', rotaSobreposta).send(dadosConcessao).expect(409);
    expect((await http(conta, 'get', '/autorizacao/navegacao').expect(200)).body)
      .toMatchObject({ dashboard: 'institucional', perfis_atuacao: [perfilSobreposto.nome] });
    await http(conta, 'get', '/autorizacao/dashboard').expect(200)
      .expect(r => expect(r.body.modelo).toBe('institucional'));
    await http(admin, 'post', '/autorizacao/concessoes-modelo/' + vinculo.id + '/revogar').send({}).expect(201);
    expect((await http(conta, 'get', '/autorizacao/navegacao').expect(200)).body)
      .toMatchObject({ dashboard: 'padrao', perfis_atuacao: [] });
    expect((await me(conta)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'AUDITORIA_CONSULTAR', permite: true }));

    const { body: nova } = await previa(admin, conta).expect(201);
    const respostas = await Promise.all([aplicar(admin, nova.previa), aplicar(revisor, nova.previa)]);
    expect(respostas.map(r => r.status).sort()).toEqual([201, 409]);
    const requisitoRegente = { tipo: 'oficio', oficio: 'PRESBITERO_REGENTE' };
    const perfilComposto = { nome: 'Perfil Secretário ou Regente', acoes: ['FAMILIAS_CONSULTAR'] };
    await http(admin, 'post', modelos).send({ ...perfilComposto, requisitos: [] }).expect(400);
    await http(admin, 'post', modelos).send({ ...perfilComposto, requisitos: [requisitoRegente, requisitoRegente] }).expect(400);
    await http(outroAdmin, 'post', modelos).send({ ...perfilComposto, requisitos: [requisitoRegente, entrada.requisito] }).expect(404);
    const { body: perfilRegente } = await http(admin, 'post', modelos).send({ ...perfilComposto,
      requisitos: [entrada.requisito, requisitoRegente] }).expect(201);
    expect(await db.evento_autorizacao.findFirst({ where: { recurso_id: perfilRegente.id, acao: 'SALVAR_MODELO_ATUACAO' } }))
      .toMatchObject({ operador_id: admin, fundamento: 'Criação de perfil de acesso' });
    const listagem = (await http(admin, 'get', modelos).expect(200)).body.modelos;
    expect(listagem.find(m => m.id === perfilRegente.id).requisitos).toEqual([expect.stringContaining(cargo.nome), 'Mandato de presbítero regente']);
    expect(listagem.find(m => m.id === modeloCriado.id).requisitos).toEqual([expect.stringContaining(cargo.nome)]);
    const rotaRegente = modelos + '/' + perfilRegente.id + '/concessoes';
    const { body: composta } = await http(admin, 'post', rotaRegente + '/previa').send({ usuario_id: conta }).expect(201);
    expect(composta.requisito).toContain(cargo.nome);
    const { body: concessaoComposta } = await http(admin, 'post', rotaRegente)
      .send({ usuario_id: conta, previa: composta.previa, fundamento }).expect(201);
    expect((await me(conta)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'FAMILIAS_CONSULTAR', permite: true }));

    await db.ocupacao_cargo.update({ where: { id: ocupacao.id }, data: { fim: hoje, fim_ordem: 1 } });
    await http(conta, 'get', '/pessoas').expect(403);
    const { body: navegacao } = await http(conta, 'get', '/autorizacao/navegacao').expect(200);
    expect(navegacao.permissoes.pessoas).not.toContain('view');
    expect(navegacao.perfis_atuacao).toEqual([]);
    await previa(admin, conta).expect(400);
    expect((await me(conta)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'FAMILIAS_CONSULTAR', permite: false }));
    await http(admin, 'post', '/autorizacao/concessoes-modelo/' + concessaoComposta.id + '/revogar').send({ fundamento }).expect(201);

    expect((await http(admin, 'get', rotaRegente).expect(200)).body.contas.map(c => c.id)).toEqual([conta]);
    const { body: regente } = await http(admin, 'post', rotaRegente + '/previa').send({ usuario_id: conta }).expect(201);
    expect(regente.requisito).toBe('Mandato de presbítero regente');
    await http(admin, 'post', rotaRegente).send({ usuario_id: conta, previa: regente.previa, fundamento }).expect(201);
    expect((await me(conta)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'FAMILIAS_CONSULTAR', permite: true }));
    expect((await http(conta, 'get', '/autorizacao/navegacao').expect(200)).body.perfis_atuacao).toEqual(['Perfil Secretário ou Regente']);
    await db.mandato_oficial.update({ where: { id: mandato.id }, data: { termino_efetivo: new Date(hoje.getTime() - 86_400_000),
      motivo_encerramento: 'Término registrado em ata de ensaio' } });
    expect((await me(conta)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'FAMILIAS_CONSULTAR', permite: false }));
  });

  it.each(['ofício', 'cargo'])('edita um perfil por %s na própria igreja sem conceder automaticamente novas permissões', async tipo => {
    const pessoa_id = await criarPessoa();
    const conta = await criarConta('COMUM', igreja, pessoa_id);
    await db.usuarios.update({ where: { id: conta }, data: { conta_atuacao: true } });
    const porCargo = tipo === 'cargo';
    const oficial = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id,
      tipo: porCargo ? 'PRESBITERO_REGENTE' : 'PRESBITERO_DOCENTE' } });
    await db.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: oficial.id, tipo: 'ORDENACAO', data_efeito: antes,
      ordem: 1, autoridade: 'Concílio', evidencia: fundamento } });

    type Requisito = { tipo: 'oficio'; oficio: string } | { tipo: 'cargo'; id: string };
    let exigido: Requisito = { tipo: 'oficio', oficio: 'PRESBITERO_DOCENTE' };
    let alternativo: Requisito = { tipo: 'oficio', oficio: 'PRESBITERO_REGENTE' };
    if (porCargo) {
      const conselho = { igreja_id: igreja, orgao: { tipo: 'CONSELHO' as const } };
      const primeiro = await db.cargo_orgao.findFirstOrThrow({
        where: { ...conselho, codigo: { in: ['PRIMEIRO_SECRETARIO', 'SECRETARIO'] } },
      });
      const segundo = await db.cargo_orgao.findFirstOrThrow({ where: { ...conselho, codigo: 'SEGUNDO_SECRETARIO' } });
      const termino = new Date(`${new Date().getUTCFullYear() + 1}-12-31`);
      await db.eventos_membresia.create({ data: { igreja_id: igreja, pessoa_id, data_evento: antes,
        tipo_evento: 'ADMISSAO', rol: 'COMUNGANTES', motivacao_evento: 'PROFISSAO_DE_FE' } });
      await db.mandato_oficial.create({ data: { igreja_id: igreja, oficial_id: oficial.id, data_eleicao: antes, data_posse: antes,
        termino_previsto: termino, autoridade: 'Assembleia', evidencia: fundamento, avaliacao_eleicao: {} } });
      await db.ocupacao_cargo.create({ data: { igreja_id: igreja, pessoa_id, cargo_id: segundo.id, orgao_id: segundo.orgao_id,
        inicio: antes, termino_previsto: termino } });
      exigido = { tipo: 'cargo', id: segundo.id };
      alternativo = { tipo: 'cargo', id: primeiro.id };
    } else {
      await db.vinculo_pastoral.create({ data: { igreja_id: igreja, oficial_id: oficial.id, modalidade: 'Pastor', concilio: 'Concílio',
        ato: 'Posse', evidencia: fundamento, data_inicio: antes, exercicio_institucional: true } });
    }

    const modelos = '/autorizacao/modelos-atuacao';
    const diacono = { tipo: 'oficio', oficio: 'DIACONO' };
    const entrada = { nome: `Perfil para edição por ${tipo}`, dashboard: 'padrao', requisitos: [alternativo, exigido],
      acoes: ['FAMILIAS_CONSULTAR', 'PESSOAS_CONSULTAR'] };
    const { body: { id } } = await http(admin, 'post', modelos).send(entrada).expect(201);
    const rota = `${modelos}/${id}`;
    const perfil = async () => (await http(admin, 'get', modelos).expect(200)).body.modelos.find(m => m.id === id);
    const previa = async () => (await http(admin, 'post', `${rota}/concessoes/previa`).send({ usuario_id: conta }).expect(201)).body.previa;
    const { body: concessao } = await http(admin, 'post', `${rota}/concessoes`).send({ usuario_id: conta, previa: await previa() }).expect(201);
    await conceder(conta, 'AUDITORIA_CONSULTAR').expect(201);
    await http(conta, 'get', '/pessoas').expect(200);

    const { edicao } = await perfil();
    expect(edicao.requisitos.map(r => r.requisito)).toEqual(entrada.requisitos);
    const mudancas = { ...entrada, revisao: edicao.revisao, nome: `Perfil revisado por ${tipo}`, dashboard: 'pastoral',
      requisitos: [exigido, diacono], acoes: ['FAMILIAS_CONSULTAR', 'PESSOAS_CADASTRAR'] };
    await http(auditor, 'patch', rota).send(mudancas).expect(403);
    await http(outroAdmin, 'patch', rota).send(mudancas).expect(404);
    await http(admin, 'patch', rota).send(mudancas).expect(200, { id, nome: mudancas.nome });
    await http(admin, 'patch', rota).send({ ...mudancas, nome: 'Edição desatualizada' }).expect(409);
    const atualizado = await perfil();
    expect(atualizado).toMatchObject({ nome: mudancas.nome, dashboard: mudancas.dashboard });
    expect(atualizado.edicao.requisitos.map(r => r.requisito)).toEqual(mudancas.requisitos);
    await http(conta, 'get', '/pessoas').expect(403);
    expect((await me(conta)).servicos_propostos).toEqual(expect.arrayContaining([
      expect.objectContaining({ acao: 'FAMILIAS_CONSULTAR', permite: true }),
      expect.objectContaining({ acao: 'PESSOAS_CADASTRAR', permite: false }),
      expect.objectContaining({ acao: 'AUDITORIA_CONSULTAR', permite: true }),
    ]));

    await http(admin, 'patch', rota).send({ ...mudancas, revisao: atualizado.edicao.revisao, requisitos: [diacono] }).expect(200);
    expect(await db.concessao_modelo_atuacao.findUniqueOrThrow({ where: { id: concessao.id } }))
      .toMatchObject({ revogado_em: expect.any(Date) });
    expect(await db.evento_autorizacao.findMany({ where: { recurso_id: id, acao: 'EDITAR_MODELO_ATUACAO' } })).toEqual(expect.arrayContaining([
      expect.objectContaining({ operador_id: admin, dados: expect.objectContaining({ concessoes_revogadas: [concessao.id] }) }),
    ]));
    const semRequisito = await perfil();
    await http(admin, 'patch', rota).send({ ...mudancas, revisao: semRequisito.edicao.revisao }).expect(200);
    expect((await me(conta)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'FAMILIAS_CONSULTAR', permite: false }));
    const novaPrevia = await previa();
    await http(admin, 'post', `${rota}/concessoes`).send({ usuario_id: conta, previa: novaPrevia }).expect(201);
    expect((await me(conta)).servicos_propostos).toContainEqual(expect.objectContaining({ acao: 'PESSOAS_CADASTRAR', permite: true }));
  });
});
