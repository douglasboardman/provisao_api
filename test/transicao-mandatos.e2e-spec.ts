import type { Server } from 'node:http';
import type { ContasAutorizacaoService } from '../src/autorizacao/contas.service';
import type { ModelosAtuacaoService } from '../src/autorizacao/modelos-atuacao.service';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { SessionService } from '../src/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { composicaoNaTransacao } from '../src/orgaos/composicao.service';
import { AtuacaoModeloService } from '../src/secretaria/atuacao-modelo.service';
import { exigirServicoDoUsuario } from '../src/autorizacao/operacao-atual';

const integration = process.env.E00_INTEGRATION === '1' ? describe : describe.skip;
integration('Transição de mandatos', () => {
  let app: INestApplication<Server>, db: PrismaService;
  const hoje = new Date(new Date().toISOString().slice(0, 10));
  const dia = (n: number) => new Date(+hoje + n * 86_400_000);
  const civil = (n: number) => dia(n).toISOString().slice(0, 10);
  const inicio = dia(-300);
  const http = (cookie: string, method: 'get' | 'post' | 'patch', url: string) =>
    request(app.getHttpServer())
      [method](url)
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3001')
      .set('X-Provisao-Request', '1');
  const navegar = async (cookie: string) =>
    (await http(cookie, 'get', '/autorizacao/navegacao').expect(200)).body as Awaited<
      ReturnType<ContasAutorizacaoService['navegacao']>
    >;
  const configurar = (cookie: string, dias: number) =>
    http(cookie, 'patch', '/orgaos/gestao/fuso').send({
      fuso_iana: 'UTC',
      dias_transicao_mandato: dias,
      idempotencia: randomUUID(),
    });

  beforeAll(async () => {
    if (
      process.env.DATABASE_URL !==
      'postgresql://provisao_test:provisao_test@127.0.0.1:55439/provisao_test?schema=public'
    )
      throw new Error('Use o PostgreSQL descartável E00.');
    Object.assign(process.env, {
      FEATURE_SECRETARIA: 'true',
      FEATURE_GOVERNANCA: 'true',
      FEATURE_ORGAOS: 'true',
      FEATURE_ORGAOS_GESTAO: 'true',
    });
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    app.useGlobalPipes(new ZodValidationPipe());
    await app.init();
    db = app.get(PrismaService);
  });
  afterAll(async () => {
    await app?.close();
  });

  async function preparar(dias: number, tesoureiro = false) {
    const igreja_id = (await db.igreja.create({ data: { nome: 'Ensaio de transição', mfa_obrigatorio: false } })).id;
    await db.$executeRaw`SELECT instalar_estrutura_institucional(${igreja_id})`;
    async function conta(admin: boolean) {
      const pessoa = await db.pessoas.create({
        data: {
          igreja_id,
          nome_completo: 'Pessoa de teste',
          sexo: 'MASCULINO',
          data_nascimento: new Date('1980-01-01'),
        },
      });
      const usuario = await db.usuarios.create({
        data: {
          igreja_id,
          pessoa_id: pessoa.id,
          nome_usuario: 'Conta de teste',
          email_login: randomUUID() + '@example.invalid',
          senha_hash: 'sem-login',
          perfil: admin ? 'ADMINISTRADOR' : 'COMUM',
          conta_atuacao: !admin,
        },
      });
      const cookie =
        'provisao_session=' + (await app.get(SessionService).create(usuario.id, igreja_id, usuario.auth_version));
      return { cookie, id: usuario.id, pessoa_id: pessoa.id, geracao_vinculo: usuario.geracao_vinculo };
    }
    const admin = await conta(true),
      titular = await conta(false);
    const { pessoa_id, geracao_vinculo } = titular;
    const cargo = await db.cargo_orgao.findFirstOrThrow({
      where: { igreja_id, orgao: { tipo: 'CONSELHO' }, funcao: tesoureiro ? 'TESOUREIRO' : 'SECRETARIO' },
    });
    const { orgao_id } = cargo;
    const oficial = await db.oficial.create({ data: { igreja_id, pessoa_id, tipo: 'PRESBITERO_REGENTE' } });
    await db.eventos_membresia.create({
      data: {
        igreja_id,
        pessoa_id,
        tipo_evento: 'ADMISSAO',
        rol: 'COMUNGANTES',
        motivacao_evento: 'PROFISSAO_DE_FE',
        data_evento: inicio,
      },
    });
    await db.evento_oficial.create({
      data: {
        igreja_id,
        oficial_id: oficial.id,
        tipo: 'ORDENACAO',
        data_efeito: inicio,
        ordem: 1,
        autoridade: 'Conselho',
        evidencia: 'Ata',
      },
    });
    const termino_previsto = dia(-dias);
    const mandato = await db.mandato_oficial.create({
      data: {
        igreja_id,
        oficial_id: oficial.id,
        data_eleicao: inicio,
        data_posse: inicio,
        termino_previsto,
        autoridade: 'Assembleia',
        evidencia: 'Ata',
        avaliacao_eleicao: {},
      },
    });
    const ocupacao = await db.ocupacao_cargo.create({
      data: { igreja_id, orgao_id, pessoa_id, cargo_id: cargo.id, inicio, termino_previsto },
    });
    const ato = await db.ato_orgao.create({
      data: {
        igreja_id,
        orgao_id,
        operador_id: admin.id,
        tipo: 'ELEICAO_CARGO',
        autoridade: 'Conselho',
        evidencia: 'Ata',
        data_efeito: inicio,
        detalhes: { ocupacao_id: ocupacao.id, cargo_id: cargo.id, data_eleicao: civil(-300) },
      },
    });
    const referencia = {
      igreja_id,
      registrado_por_id: admin.id,
      justificativa: 'Trecho privado',
      sequencia: 1,
      referencia_externa: {
        identificacao: 'Ata nº 42',
        concilio: 'Conselho',
        data: civil(-300),
        localizacao: 'Sede',
        conferida: true,
      },
    };
    await db.referencia_ata_institucional.create({ data: { ...referencia, ato_orgao_id: ato.id, etapa: 'ELEICAO' } });
    const escopo = { igreja_id, usuario_id: titular.id, pessoa_id, geracao_vinculo, inicio, fim: dia(1 - dias) };
    async function perfil(porCargo: boolean, acoes: string[]) {
      const nome = porCargo ? 'Perfil eleito' : 'Perfil de presbítero';
      const modelo = await db.modelo_atribuicoes.create({
        data: {
          igreja_id,
          nome,
          nome_normalizado: nome.toLowerCase(),
          acoes,
          ...(porCargo ? { cargo_id: cargo.id, dashboard: 'institucional' } : { oficio: 'PRESBITERO_REGENTE' }),
        },
      });
      const c = await db.concessao_modelo_atuacao.create({
        data: { ...escopo, modelo_id: modelo.id, qualificacao_id: porCargo ? ocupacao.id : mandato.id },
      });
      await db.atribuicao_servico.createMany({
        data: acoes.map((acao) => ({ ...escopo, acao, concessao_modelo_id: c.id })),
      });
      return c;
    }
    const concessao = await perfil(
      true,
      tesoureiro ? ['LANCAMENTOS_EDITAR'] : ['PESSOAS_CONSULTAR', 'IGREJA_EDITAR', 'CARGOS_REGISTRAR'],
    );
    await perfil(false, ['CONTAS_CONSULTAR']);
    await db.atribuicao_servico.create({ data: { ...escopo, acao: 'USUARIOS_CONSULTAR' } });
    return { igreja_id, admin, titular, cargo, ocupacao, mandato, concessao };
  }

  it('recupera permissões existentes pela origem, sem prolongar o exercício ou atribuições avulsas', async () => {
    const { igreja_id, titular, cargo, admin, concessao } = await preparar(31);
    const nav = await navegar(titular.cookie);
    expect(nav.dashboard).toBe('institucional');
    expect(nav.permissoes.pessoas).toContain('view');
    expect(nav.permissoes.contas).toContain('view');
    expect(nav.permissoes.usuarios).not.toContain('view');
    expect(nav.transicoes).toHaveLength(2);
    expect(nav.transicoes).toContainEqual(
      expect.objectContaining({
        cargo: cargo.nome,
        ata: 'Ata nº 42',
        encerramento: civil(-31),
        ultimo_dia: civil(29),
        dias_restantes: 30,
        alertar_login: true,
      }),
    );
    expect(JSON.stringify(nav)).not.toContain('Trecho privado');
    expect((await navegar(admin.cookie)).transicoes).toEqual([]);
    await http(titular.cookie, 'get', '/pessoas').expect(200);
    await http(titular.cookie, 'patch', '/igrejas/me').send({ exibir_data_referencia: true }).expect(200);
    await db.$transaction((tx) => exigirServicoDoUsuario(tx, igreja_id, titular.id, 'CARGOS_REGISTRAR'));
    const rota = '/autorizacao/modelos-atuacao/' + concessao.modelo_id + '/concessoes';
    const consulta = (await http(admin.cookie, 'get', rota).expect(200)).body as Awaited<
      ReturnType<ModelosAtuacaoService['consultarConcessoes']>
    >;
    expect(consulta.concessoes[0]).toMatchObject({ vigente: true, em_transicao: true });
    expect(consulta.contas).toEqual([]);
    await http(admin.cookie, 'post', rota + '/previa')
      .send({ usuario_id: titular.id })
      .expect(400);
    const contexto = await db.contexto_secretaria.findUniqueOrThrow({
      where: { orgao_id: cargo.orgao_id },
      include: { orgao: true },
    });
    const atuacao = app.get(AtuacaoModeloService);
    expect(await atuacao.papeis(db, contexto, titular.pessoa_id, civil(0))).toContain(cargo.id);
    expect(
      (await atuacao.papeisPorPessoa(db, contexto, [titular.pessoa_id], civil(0))).get(titular.pessoa_id)?.size,
    ).toBe(0);
    expect((await composicaoNaTransacao(db, igreja_id, 'CONSELHO', civil(0))).membros).toEqual([]);
    await http(admin.cookie, 'post', '/autorizacao/concessoes-modelo/' + concessao.id + '/revogar')
      .send({})
      .expect(201);
    await http(titular.cookie, 'get', '/pessoas').expect(403);
    expect((await navegar(titular.cookie)).permissoes.contas).toContain('view');
  });

  it('valida as opções, aplica a mudança à igreja e encerra o acesso após o último dia', async () => {
    const a = await preparar(61),
      b = await preparar(60);
    const rota = '/orgaos/gestao/fuso';
    expect((await http(a.admin.cookie, 'get', rota).expect(200)).body).toMatchObject({ dias_transicao_mandato: 60 });
    await configurar(a.titular.cookie, 120).expect(403);
    await configurar(a.admin.cookie, 45).expect(400);
    await http(a.titular.cookie, 'get', '/pessoas').expect(403);
    expect((await navegar(a.titular.cookie)).transicoes).toEqual([]);
    await configurar(a.admin.cookie, 90).expect(200);
    await http(a.titular.cookie, 'get', '/pessoas').expect(200);
    expect((await navegar(a.titular.cookie)).transicoes[0].dias_restantes).toBe(30);
    expect((await navegar(b.titular.cookie)).transicoes[0].dias_restantes).toBe(1);
    await configurar(a.admin.cookie, 120).expect(200);
    expect((await navegar(a.titular.cookie)).transicoes[0].alertar_login).toBe(false);
    await configurar(a.admin.cookie, 30).expect(200);
    await http(a.titular.cookie, 'patch', '/igrejas/me').send({ exibir_data_referencia: true }).expect(403);
    expect((await navegar(a.titular.cookie)).dashboard).toBe('padrao');
  });

  it('alerta nos últimos 15 dias do prazo mínimo e encerra as origens antigas na recondução', async () => {
    const { igreja_id, titular, admin, cargo, mandato } = await preparar(16);
    await configurar(admin.cookie, 30).expect(200);
    const nav = await navegar(titular.cookie);
    expect(nav.transicoes).toHaveLength(2);
    expect(nav.transicoes[0]).toMatchObject({ dias_restantes: 15, alertar_login: true });
    await http(titular.cookie, 'get', '/pessoas').expect(200);
    await db.mandato_oficial.create({
      data: {
        igreja_id,
        oficial_id: mandato.oficial_id,
        data_eleicao: hoje,
        data_posse: hoje,
        termino_previsto: dia(300),
        autoridade: 'Assembleia',
        evidencia: 'Ata',
        avaliacao_eleicao: {},
      },
    });
    await db.ocupacao_cargo.create({
      data: {
        igreja_id,
        orgao_id: cargo.orgao_id,
        cargo_id: cargo.id,
        pessoa_id: titular.pessoa_id,
        inicio: hoje,
        termino_previsto: dia(300),
      },
    });
    const atual = await navegar(titular.cookie);
    expect(atual.transicoes).toEqual([]);
    expect(atual.perfis_atuacao).toEqual([]);
    await http(titular.cookie, 'get', '/pessoas').expect(403);
  });

  it('respeita encerramentos antecipados mesmo quando o término previsto já passou', async () => {
    const { titular, ocupacao, mandato } = await preparar(4);
    await db.ocupacao_cargo.update({ where: { id: ocupacao.id }, data: { fim: dia(-9), fim_ordem: 1 } });
    await db.mandato_oficial.update({
      where: { id: mandato.id },
      data: { termino_efetivo: dia(-8), motivo_encerramento: 'Renúncia' },
    });
    const nav = await navegar(titular.cookie);
    expect(nav.transicoes).toEqual([]);
    expect(nav.perfis_atuacao).toEqual([]);
    await http(titular.cookie, 'get', '/pessoas').expect(403);
  });

  it('avisa o administrador que também é tesoureiro e limita apenas as permissões do mandato', async () => {
    const { igreja_id, admin, cargo } = await preparar(45, true);
    const { pessoa_id } = admin;
    await db.eventos_membresia.create({
      data: {
        igreja_id,
        pessoa_id,
        tipo_evento: 'ADMISSAO',
        rol: 'COMUNGANTES',
        motivacao_evento: 'PROFISSAO_DE_FE',
        data_evento: inicio,
      },
    });
    await db.ocupacao_cargo.create({
      data: {
        igreja_id,
        pessoa_id,
        orgao_id: cargo.orgao_id,
        cargo_id: cargo.id,
        inicio: dia(-40),
        termino_previsto: dia(-31),
      },
    });
    const nav = await navegar(admin.cookie);
    expect(nav.permissoes.lancamentos).toContain('edit');
    expect(nav.transicoes).toMatchObject([{ cargo: cargo.nome, dias_restantes: 30, alertar_login: true }]);
    await configurar(admin.cookie, 30).expect(200);
    const aposPrazo = await navegar(admin.cookie);
    expect(aposPrazo.transicoes).toEqual([]);
    expect(aposPrazo.permissoes.lancamentos).not.toContain('edit');
    expect(aposPrazo.permissoes.usuarios).toContain('edit');
  });

  it('cessa a transição do cargo na posse seguinte e preserva os impedimentos do ofício', async () => {
    const { igreja_id, titular, admin, cargo, mandato } = await preparar(1, true);
    expect((await navegar(titular.cookie)).permissoes.lancamentos).toContain('edit');
    await db.ocupacao_cargo.create({
      data: {
        igreja_id,
        orgao_id: cargo.orgao_id,
        cargo_id: cargo.id,
        pessoa_id: admin.pessoa_id,
        inicio: hoje,
        termino_previsto: dia(200),
      },
    });
    const nav = await navegar(titular.cookie);
    expect(nav.permissoes.lancamentos).not.toContain('edit');
    expect(nav.transicoes).toMatchObject([{ cargo: 'Presbítero regente' }]);
    await db.evento_oficial.create({
      data: {
        igreja_id,
        oficial_id: mandato.oficial_id,
        tipo: 'SUSPENSAO',
        data_efeito: hoje,
        ordem: 1,
        autoridade: 'Conselho',
        evidencia: 'Ata',
      },
    });
    const bloqueada = await navegar(titular.cookie);
    expect(bloqueada.transicoes).toEqual([]);
    expect(bloqueada.permissoes.contas).not.toContain('view');
  });
});
