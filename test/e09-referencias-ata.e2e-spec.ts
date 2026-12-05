import { conteudoSchema, configuracaoSchema } from '../src/secretaria/secretaria.dto';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ZodValidationPipe } from 'nestjs-zod';
import { documento_tipo, orgao_tipo } from '@prisma/client';
import { PDFDocument } from 'pdf-lib';
import { seedSecretaria } from '../prisma/seed-secretaria';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { SessionService } from '../src/auth/session.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { hojeDaIgreja } from '../src/orgaos/relogio-igreja';
import { sha256 } from '../src/secretaria/expedicao-arquivos';
import { ExpedicaoWorkerService } from '../src/secretaria/expedicao-worker.service';
import { RascunhosService } from '../src/secretaria/rascunhos.service';

const integracao = process.env.E09_INTEGRATION === '1' ? describe : describe.skip;
const data = '2026-01-10';
const dia = new Date(data);
const externo = {
  concilio: 'Presbitério',
  identificacao: 'Ata 14',
  data,
  localizacao: 'Arquivo histórico',
  livro: '2',
  paginas: '30–31',
  conferida: true,
};

integracao('E09 – referências documentais', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let storage: string;
  const igreja = randomUUID(),
    outraIgreja = randomUUID(),
    gestor = randomUUID(),
    pessoa = randomUUID(),
    membro = randomUUID();
  const cookies = new Map<string, string>();
  const concedente = randomUUID(), conselheiro = randomUUID(), pessoaConselheiro = randomUUID();
  let conselho: string,
    assembleia: string,
    unidade: string,
    junta: string,
    evento: string,
    disciplinar: string,
    mandato: string,
    pastoral: string,
    ocupacao: string,
    dispensa: string,
    diretoria: string,
    projeto: string;
  type Ata = { documento: string; versao: string };
  let ataConselho: Ata, ataJunta: Ata, ataEleicao: Ata, ataRestrita: Ata, outraAta: Ata, carta: Ata;

  const http = (metodo: 'post' | 'patch' | 'get' | 'put' | 'delete', path: string, ator = 'gestor') =>
    request(app.getHttpServer())
      [metodo](path)
      .set('Cookie', cookies.get(ator)!)
      .set('Origin', 'http://localhost:3001')
      .set('X-Provisao-Request', '1');
  const ref = (grupo: string, id: string, etapa = 'ATO') => `/secretaria/referencias-ata/${grupo}/${id}/${etapa}`;
  const ligacao = (ata: Ata, revisao: string | null = null) => ({
    ata_documento_id: ata.documento,
    versao_id: ata.versao,
    justificativa: 'Conferência no acervo',
    revisao_esperada: revisao,
  });
  const pendente = { justificativa: 'Aguardando a ata', revisao_esperada: null };

  async function renderizarTrabalho(id: string) {
    const worker = app.get(RascunhosService);
    for (let i = 0; i < 40; i++) {
      const trabalho = await prisma.trabalho_renderizacao.findUniqueOrThrow({ where: { id } });
      if (trabalho.estado === 'CONCLUIDO') return;
      if (!['PENDENTE', 'PROCESSANDO'].includes(trabalho.estado) || !await worker.executarUm()) break;
    }
    throw new Error('O trabalho de renderização não foi concluído.');
  }

  async function expedirFisicamente(id: string, revisao: number, versao: { id: string; arrolados: { id: string }[] }) {
    const fila = await prisma.trabalho_renderizacao.findFirstOrThrow({ where: { versao_id: versao.id, finalidade: 'MATRIZ_APROVADA' } });
    await renderizarTrabalho(fila.id);
    const base = { versao_id: versao.id, revisao };
    await http('post', `/secretaria/documentos/${id}/assinaturas/via`)
      .send({ ...base, idempotencia: randomUUID() })
      .expect(201);
    const via = (await http('get', `/secretaria/documentos/${id}/assinaturas/${versao.id}/arquivos/via`).expect(200))
      .body as Buffer;
    const scan = await PDFDocument.load(via);
    scan.getPages().at(-1)!.drawText('Conferencia E09', { x: 80, y: 70, size: 9 });
    const digitalizacao = Buffer.from(await scan.save());
    await http('post', `/secretaria/documentos/${id}/assinaturas/fisica/conferir`)
      .field(
        'dados',
        JSON.stringify({
          ...base,
          idempotencia: randomUUID(),
          via_sha256: sha256(via),
          evidencia: 'Conferência local',
          assinaturas: [{ arrolado_id: versao.arrolados[0].id, data, evidencia: 'Firma conferida' }],
        }),
      )
      .attach('file', digitalizacao, 'scan.pdf')
      .expect(201);
    await app.get(ExpedicaoWorkerService).executarUm();
    expect((await http('get', `/secretaria/documentos/${id}/assinaturas/${versao.id}/arquivos/scan`).expect(200)).body).toEqual(digitalizacao);
  }

  async function contextoOrgao(tipo: orgao_tipo, nome: string) {
    const orgao = await prisma.orgao_interno.create({
      data: {
        igreja_id: igreja,
        tipo,
        constituicao: tipo === 'UNIDADE_MINISTERIAL' ? 'DESIGNACAO' : 'OFICIAL',
        nome,
        sigla: nome,
        finalidade: 'Teste',
        data_criacao: dia,
        criador_id: gestor,
        instituidor_id: pessoa,
        evidencia_instituicao: 'Teste',
      },
    });
    const c = await prisma.contexto_secretaria.create({
      data: { igreja_id: igreja, tipo: 'ORGAO', orgao_id: orgao.id, nome, sigla: nome },
    });
    return { contexto: c.id, orgao: orgao.id };
  }

  async function planejamento(contexto_id: string) {
    const modelo = await prisma.modelo_reuniao.create({ data: {
      igreja_id: igreja, contexto_id, finalidade: 'Reunião de teste ' + randomUUID(),
      configuracao: { tipo: 'Ordinária', natureza: 'Mista', obrigatoria: false,
        periodicidade: 'Conforme a necessidade', referencia: 'Integrantes do órgão/unidade',
        orgaos_participantes: [], primeira: 'Qualquer número', segunda: 'Não prevista',
        antecedencia_dias: null, intervalo_minutos: null, minimo_anual: null,
        colegiado: 'Colegiado', fundamentacao: 'Configuração de teste', observacao: '' },
    } });
    return { modelo_reuniao_id: modelo.id, formato: 'Presencial', carater: 'Regular', convocacao: 'Primeira' };
  }

  async function documento(
    contexto_id: string,
    tipo: documento_tipo,
    igreja_id = igreja,
    restrito = false,
  ): Promise<Ata> {
    const m = await prisma.modelo_documento.create({ data: { contexto_id, igreja_id, nome: randomUUID() } });
    const mv = await prisma.modelo_documento_versao.create({
      data: { contexto_id, igreja_id, modelo_id: m.id, numero: 1, tipo, finalidade: 'TESTE', configuracao: {
        perfil: 'TESTE', contexto: contexto_id === assembleia ? 'ASSEMBLEIA_GERAL' : 'ORGAO', motivador: 'OPCIONAL', resolucoes: 'OPCIONAL',
        campos_obrigatorios: [], cargos_obrigatorios: [], papeis_obrigatorios: [],
      } },
    });
    const d = await prisma.documento.create({
      data: { contexto_id, igreja_id, tipo, restrito, perfil: randomUUID(), numero: 1234, ano: 2026, sigla: 'E09' },
    });
    const v = await prisma.documento_versao.create({
      data: {
        contexto_id,
        igreja_id,
        documento_id: d.id,
        numero: 1,
        modelo_versao_id: mv.id,
        assunto: 'Reunião de teste',
        data_documento: dia,
        conteudo: { campos: {}, teor: '', arrolados: [], anexos: [] },
      },
    });
    return { documento: d.id, versao: v.id };
  }

  function acesso(contexto_id: string) {
    return prisma.competencia_secretaria.create({
      data: {
        contexto_id,
        igreja_id: igreja,
        usuario_id: gestor,
        pessoa_id: pessoa,
        registrado_por_id: gestor,
        inicio: new Date('2020-01-01'),
        pode_aprovar: true,
        pode_deliberar: true,
        pode_consultar_restritos: true,
        autoridade: 'Igreja de teste',
        evidencia: 'E09',
      },
    });
  }

  beforeAll(async () => {
    if (
      process.env.DATABASE_URL !==
      'postgresql://provisao_test:provisao_test@127.0.0.1:55439/e09_integracao_codex?schema=public'
    ) {
      throw new Error('Use o banco exclusivo e descartável de E09.');
    }
    storage = await mkdtemp(join(tmpdir(), 'provisao-e09-'));
    Object.assign(process.env, {
      FEATURE_CONSULTA_DELIBERACOES: 'true',
      FEATURE_SECRETARIA: 'true',
      FEATURE_GOVERNANCA: 'true',
      FEATURE_ORGAOS: 'true',
      FEATURE_ORGAOS_GESTAO: 'true',
      FEATURE_SECRETARIA_ASSINATURAS: 'true',
      FEATURE_SECRETARIA_LIVROS: 'true',
      PRIVATE_STORAGE_ROOT: storage,
      FRONTEND_URL: 'http://localhost:3001',
    });
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    app.useGlobalPipes(new ZodValidationPipe());
    await app.init();
    prisma = app.get(PrismaService);
    await prisma.igreja.createMany({
      data: [
        { id: igreja, nome: 'E09', mfa_obrigatorio: false },
        { id: outraIgreja, nome: 'Outra igreja', mfa_obrigatorio: false },
      ],
    });
    const membroDisciplina = randomUUID(),
      liderUnidade = randomUUID();
    await prisma.pessoas.createMany({
      data: [pessoa, membro, membroDisciplina, liderUnidade, pessoaConselheiro].map((id) => ({
        id,
        igreja_id: igreja,
        nome_completo: id === membroDisciplina ? 'Identidade reservada' : 'Membro de teste',
        sexo: 'MASCULINO',
        data_nascimento: new Date('1980-01-01'),
      })),
    });
    for (const [nome, perfil, igreja_id, id] of [
      ['gestor', 'ADMINISTRADOR', igreja, gestor],
      ['presidente', 'COMUM', igreja, randomUUID()],
      ['conselheiro', 'COMUM', igreja, conselheiro],
      ['concedente', 'ADMINISTRADOR', igreja, concedente],
      ['auditor', 'AUDITOR', igreja, randomUUID()],
      ['secretario', 'COMUM', igreja, randomUUID()],
      ['secretarioOutra', 'COMUM', outraIgreja, randomUUID()],
      ['tesoureiro', 'COMUM', igreja, randomUUID()],
      ['operador', 'COMUM', igreja, randomUUID()],
      ['outra', 'ADMINISTRADOR', outraIgreja, randomUUID()],
    ] as const) {
      const pessoaConta = id === gestor || nome === 'presidente' ? pessoa : id === conselheiro ? pessoaConselheiro : (await prisma.pessoas.create({ data: { igreja_id, nome_completo: nome, sexo: 'MASCULINO', data_nascimento: new Date('1980-01-01') } })).id;
      const u = await prisma.usuarios.create({
        data: {
          id,
          igreja_id,
          perfil,
          nome_usuario: nome,
          pessoa_id: pessoaConta,
          conta_atuacao: nome.startsWith('secretario') || nome === 'presidente',
          email_login: `${id}@example.invalid`,
          senha_hash: 'teste',
        },
      });
      const acoes = nome === 'operador' || perfil === 'ADMINISTRADOR' ? [] : [
        'VINCULOS_DOCUMENTAIS_CONSULTAR',
        ...(perfil === 'AUDITOR' ? ['AUTORIZACOES_FINANCEIRAS_CONSULTAR'] : ['VINCULOS_DOCUMENTAIS_REGISTRAR']),
        ...(['tesoureiro', 'outra'].includes(nome) ? ['AUTORIZACOES_FINANCEIRAS_CONSULTAR', 'AUTORIZACOES_FINANCEIRAS_REGISTRAR', 'LANCAMENTOS_REGISTRAR', 'PESSOAS_EDITAR'] : []),
      ];
      for (const acao of acoes) await prisma.atribuicao_servico.create({ data: { igreja_id, usuario_id: u.id, pessoa_id: pessoaConta, geracao_vinculo: u.geracao_vinculo, acao, inicio: new Date('2020-01-01') } });
      cookies.set(nome, 'provisao_session=' + (await app.get(SessionService).create(u.id, igreja_id, u.auth_version)));
    }
    conselho = (await contextoOrgao('CONSELHO', 'CON')).contexto;
    const ctxJunta = await contextoOrgao('JUNTA', 'JUN');
    junta = ctxJunta.contexto;
    unidade = (await contextoOrgao('UNIDADE_MINISTERIAL', 'UNI')).orgao;
    assembleia = (
      await prisma.contexto_secretaria.create({
        data: { igreja_id: igreja, tipo: 'ASSEMBLEIA_GERAL', nome: 'Assembleia', sigla: 'AG' },
      })
    ).id;
    const ctxOutra = await prisma.contexto_secretaria.create({
      data: { igreja_id: outraIgreja, tipo: 'ASSEMBLEIA_GERAL', nome: 'Outra Assembleia', sigla: 'AG' },
    });
    await Promise.all([acesso(conselho), acesso(assembleia), acesso(junta)]);
    const [ata1, ata2, ata3, ata4, ata5, doc6] = await Promise.all([
      documento(conselho, 'ATA'),
      documento(junta, 'ATA'),
      documento(assembleia, 'ATA'),
      documento(conselho, 'ATA', igreja, true),
      documento(ctxOutra.id, 'ATA', outraIgreja),
      documento(conselho, 'OUTRO'),
    ]);
    [ataConselho, ataJunta, ataEleicao, ataRestrita, outraAta, carta] = [ata1, ata2, ata3, ata4, ata5, doc6];
    evento = (
      await prisma.eventos_membresia.create({
        data: {
          igreja_id: igreja,
          pessoa_id: membro,
          tipo_evento: 'ADMISSAO',
          rol: 'COMUNGANTES',
          motivacao_evento: 'PROFISSAO_DE_FE',
          data_evento: dia,
          ordem_dia: 1,
        },
      })
    ).id;
    disciplinar = (
      await prisma.eventos_membresia.create({
        data: {
          igreja_id: igreja,
          pessoa_id: membroDisciplina,
          tipo_evento: 'DEMISSAO',
          rol: 'EXCLUIDOS',
          motivacao_evento: 'EXCLUSAO_POR_DISCIPLINA',
          data_evento: dia,
          ordem_dia: 1,
        },
      })
    ).id;
    const of = await prisma.oficial.create({ data: { igreja_id: igreja, pessoa_id: pessoa, tipo: 'DIACONO' } });
    const secretarioJunta = await prisma.pessoas.create({ data: { igreja_id: igreja, nome_completo: 'Secretário da Junta', sexo: 'MASCULINO', data_nascimento: new Date('1980-01-01') } });
    await prisma.usuarios.updateMany({ where: { igreja_id: igreja, nome_usuario: 'secretario' }, data: { pessoa_id: secretarioJunta.id } });
    await prisma.usuarios.updateMany({ where: { igreja_id: igreja, nome_usuario: 'secretario' }, data: { conta_atuacao: true } });
    const secretarioAtual = await prisma.usuarios.findFirstOrThrow({ where: { igreja_id: igreja, nome_usuario: 'secretario' } });
    await prisma.atribuicao_servico.updateMany({ where: { usuario_id: secretarioAtual.id }, data: { pessoa_id: secretarioJunta.id, geracao_vinculo: secretarioAtual.geracao_vinculo } });
    cookies.set('secretario', 'provisao_session=' + await app.get(SessionService).create(secretarioAtual.id, igreja, secretarioAtual.auth_version));
    const diacono = await prisma.oficial.create({ data: { igreja_id: igreja, pessoa_id: secretarioJunta.id, tipo: 'DIACONO' } });
    await prisma.eventos_membresia.create({ data: { igreja_id: igreja, pessoa_id: secretarioJunta.id, tipo_evento: 'ADMISSAO', rol: 'COMUNGANTES', motivacao_evento: 'PROFISSAO_DE_FE', data_evento: dia, referencia_documental: 'Registro de teste' } });
    await prisma.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: diacono.id, tipo: 'ORDENACAO', data_efeito: dia, ordem: 1, autoridade: 'Conselho', evidencia: 'Ato conferido' } });
    await prisma.mandato_oficial.create({ data: { igreja_id: igreja, oficial_id: diacono.id, data_eleicao: dia, data_posse: dia, termino_previsto: new Date('2031-01-09'), autoridade: 'Assembleia', evidencia: 'Ata', avaliacao_eleicao: {} } });
    const cargoJunta = await prisma.cargo_orgao.create({ data: { igreja_id: igreja, orgao_id: ctxJunta.orgao, codigo: 'SECRETARIO', funcao: 'SECRETARIO', nome: 'Primeiro secretário' } });
    await prisma.ocupacao_cargo.create({ data: { igreja_id: igreja, orgao_id: ctxJunta.orgao, pessoa_id: secretarioJunta.id, cargo_id: cargoJunta.id, inicio: dia, termino_previsto: new Date('2027-01-09') } });
    const pastor = await prisma.oficial.create({
      data: { igreja_id: igreja, pessoa_id: pessoa, tipo: 'PRESBITERO_DOCENTE', ativo: false },
    });
    mandato = (
      await prisma.mandato_oficial.create({
        data: {
          igreja_id: igreja,
          oficial_id: of.id,
          data_eleicao: dia,
          data_posse: dia,
          termino_previsto: new Date('2031-01-09'),
          autoridade: 'Assembleia',
          evidencia: 'Decisão registrada',
          avaliacao_eleicao: {},
        },
      })
    ).id;
    pastoral = (
      await prisma.vinculo_pastoral.create({
        data: {
          igreja_id: igreja,
          oficial_id: pastor.id,
          modalidade: 'DESIGNACAO',
          concilio: 'Presbitério',
          ato: 'Encaminhamento',
          data_inicio: dia,
          exercicio_institucional: true,
          evidencia: 'Item conferido',
        },
      })
    ).id;
    await prisma.eventos_membresia.create({
      data: {
        igreja_id: igreja,
        pessoa_id: liderUnidade,
        tipo_evento: 'ADMISSAO',
        rol: 'COMUNGANTES',
        motivacao_evento: 'PROFISSAO_DE_FE',
        data_evento: dia,
        ordem_dia: 1,
      },
    });
    const cargo = await prisma.cargo_orgao.create({
      data: { igreja_id: igreja, orgao_id: unidade, nome: 'Líder', codigo: 'LIDER' },
    });
    await prisma.presidencia_conselho.create({
      data: {
        igreja_id: igreja,
        oficial_id: pastor.id,
        inicio: dia,
        evidencia: 'Presidência conferida',
        registrado_por: concedente,
      },
    });
    await prisma.evento_oficial.create({
      data: {
        igreja_id: igreja,
        oficial_id: pastor.id,
        tipo: 'ORDENACAO',
        data_efeito: dia,
        ordem: 1,
        autoridade: 'Presbitério',
        evidencia: 'Ato conferido',
      },
    });
    const data_efeito = await hojeDaIgreja(prisma, igreja);
    const rota = `/orgaos/gestao/${unidade}/cargos/${cargo.id}/designacoes`;
    const designado = await http('post', rota, 'presidente')
      .send({
        pessoa_id: liderUnidade,
        data_efeito,
        ordem_efeito: 1,
        evidencia: 'Designação do presidente',
        idempotencia: randomUUID(),
      })
      .expect(201);
    ocupacao = designado.body.ocupacao_id;
    const dispensado = await http('post', rota, 'presidente')
      .send({
        pessoa_id: null,
        data_efeito,
        ordem_efeito: 2,
        evidencia: 'Dispensa pelo presidente',
        idempotencia: randomUUID(),
      })
      .expect(201);
    dispensa = dispensado.body.ato_id;
    diretoria = (
      await prisma.ato_orgao.create({
        data: {
          igreja_id: igreja,
          orgao_id: ctxJunta.orgao,
          operador_id: gestor,
          tipo: 'ELEICAO_CARGO',
          data_efeito: new Date('2026-01-11'),
          autoridade: 'Junta',
          evidencia: 'Ato registrado',
          detalhes: { data_eleicao: data },
        },
      })
    ).id;
    const conta = await prisma.contas.create({
      data: { igreja_id: igreja, descricao: 'Caixa de teste', tipo_conta: 'CAIXA' },
    });
    projeto = (
      await prisma.acoes.create({
        data: {
          igreja_id: igreja,
          nome: 'Projeto já cadastrado',
          responsavel_pessoa_id: pessoa,
          conta_id: conta.id,
          data_inicio: dia,
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (app) await app.close();
    if (storage) await rm(storage, { recursive: true, force: true });
  });

  it('rejeita OUTRO, igreja e contexto cruzados e preserva o histórico inclusive por cascata', async () => {
    const path = ref('MEMBRESIA', evento);
    const busca = await http('get', path + '/atas', 'auditor')
      .query({ numero: '1234/2026/E09', data, contexto: conselho })
      .expect(200);
    expect(busca.body.itens.map((x) => x.documento_id)).toEqual([ataConselho.documento]);
    for (const ruim of [carta, ataEleicao, outraAta]) await http('post', path).send(ligacao(ruim)).expect(400);
    await http('post', path).send({ ...ligacao(ataConselho), versao_id: ataEleicao.versao }).expect(400);
    await http('post', path, 'outra').send(ligacao(ataConselho)).expect(404);
    await http('post', path, 'auditor').send(ligacao(ataConselho)).expect(403);
    await http('post', path).send(ligacao(ataConselho)).expect(201);
    const atual = await http('get', path).expect(200);
    expect(atual.body).toMatchObject({
      situacao: 'MINUTA_VINCULADA',
      itens: [{ ata_documento_id: ataConselho.documento, versao_id: ataConselho.versao }],
    });
    const revisoes = await Promise.all(
      [1, 2].map(() =>
        http('post', path).send({ ...pendente, referencia_externa: externo, revisao_esperada: atual.body.itens[0].id }),
      ),
    );
    expect(revisoes.map((r) => r.status).sort()).toEqual([201, 409]);
    const historico = await http('get', path).expect(200);
    expect(historico.body.itens.map((x) => x.situacao)).toEqual(['EXTERNA_CONFERIDA', 'MINUTA_VINCULADA']);
    expect(await prisma.logs_atividades.count({ where: { igreja_id: igreja, tabela_afetada: 'referencia_ata' } })).toBe(
      2,
    );
    await expect(prisma.documento_versao.delete({ where: { id: ataConselho.versao } })).rejects.toMatchObject({
      code: 'P2003',
    });
    await expect(prisma.pessoas.delete({ where: { id: membro } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(prisma.referencia_ata_membresia.delete({ where: { id: historico.body.itens[1].id } })).rejects.toThrow(
      'Preserve o registro',
    );
    await expect(
      prisma.referencia_ata_membresia.create({
        data: {
          igreja_id: igreja,
          evento_id: evento,
          registrado_por_id: gestor,
          sequencia: 3,
          ata_documento_id: ataConselho.documento,
          versao_id: ataEleicao.versao,
          justificativa: 'Par incorreto',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
    const inversa = await http('get', `/secretaria/documentos/${ataConselho.documento}/registros-vinculados`).expect(
      200,
    );
    expect(inversa.body.itens.some((x) => x.alvo_id === evento)).toBe(false);
  });

  it('filtra candidatos, atos e pendências antes de devolver resultados e paginação', async () => {
    const path = ref('MEMBRESIA', disciplinar);
    await http('get', path).expect(404);
    await prisma.acesso_eventos_sensiveis.create({
      data: {
        igreja_id: igreja,
        usuario_id: gestor,
        concedido_por_id: concedente,
        pode_consultar: true,
        pode_registrar: true,
        fundamento: 'Conferência de acervo disciplinar',
      },
    });
    await http('post', path).send(ligacao(ataConselho)).expect(400);
    await http('post', path).send(ligacao(ataRestrita)).expect(400);
    const docente = await prisma.oficial.create({ data: { igreja_id: igreja, pessoa_id: pessoaConselheiro, tipo: 'PRESBITERO_DOCENTE' } });
    await prisma.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: docente.id, tipo: 'ORDENACAO', data_efeito: dia,
      ordem: 1, autoridade: 'Presbitério', evidencia: 'Ata de ordenação' } });
    await prisma.vinculo_pastoral.create({ data: { igreja_id: igreja, oficial_id: docente.id, data_inicio: dia, exercicio_institucional: true,
      modalidade: 'Pastor', concilio: 'Presbitério', ato: 'Posse', evidencia: 'Ata de posse' } });
    await http('get', path, 'conselheiro').expect(404);
    await prisma.acesso_eventos_sensiveis.create({ data: { igreja_id: igreja, usuario_id: conselheiro, concedido_por_id: concedente,
      pode_consultar: true, pode_registrar: true, fundamento: 'Conferência disciplinar' } });
    await http('post', path, 'conselheiro').send(ligacao(ataRestrita)).expect(201);
    await http('get', path, 'auditor').expect(404);
    await http('get', `/secretaria/documentos/${ataRestrita.documento}/registros-vinculados`, 'auditor').expect(404);
    const pendencias = await http('get', '/secretaria/pendencias-documentais', 'auditor').expect(200);
    expect(JSON.stringify(pendencias.body)).not.toContain('Identidade reservada');
    const interno = await http('get', `/secretaria/documentos/${ataRestrita.documento}/registros-vinculados`, 'conselheiro').expect(
      200,
    );
    expect(interno.body.itens).toEqual([expect.objectContaining({ alvo_id: disciplinar })]);
  });

  it('separa eleição e posse de oficiais e de diretorias, preservando efeitos já registrados', async () => {
    await http('post', ref('MANDATO', mandato, 'ELEICAO'))
      .send(ligacao(ataEleicao))
      .expect(201);
    await http('post', ref('MANDATO', mandato, 'POSSE'))
      .send(ligacao(ataConselho))
      .expect(201);
    await http('post', ref('MANDATO', mandato, 'ENCERRAMENTO'))
      .send(pendente)
      .expect(404);
    const ataEncerramento = await documento(conselho, 'ATA');
    await prisma.documento.update({ where: { id: ataEncerramento.documento }, data: { estado: 'APROVADO' } });
    const encerramento = await http('patch', `/oficiais/mandatos/${mandato}/encerrar`, 'concedente')
      .send({ data_efeito: '2026-01-11', motivo: 'Renúncia', ata_encerramento: ataEncerramento.versao })
      .expect(200);
    expect(encerramento.body.termino_efetivo).toContain('2026-01-11');
    await http('get', ref('MANDATO', mandato, 'ENCERRAMENTO')).expect(200)
      .expect(r => expect(r.body.itens[0].versao_id).toBe(ataEncerramento.versao));
    await http('post', ref('PASTORAL', pastoral, 'INICIO'))
      .send({ ...pendente, referencia_externa: externo })
      .expect(201);
    const novaAtaJunta = await documento(junta, 'ATA');
    await http('post', ref('ORGAO', diretoria, 'ELEICAO'))
      .send(ligacao(ataJunta))
      .expect(201);
    await http('post', ref('ORGAO', diretoria, 'POSSE'))
      .send(ligacao(ataConselho))
      .expect(400);
    await http('post', ref('ORGAO', diretoria, 'POSSE'))
      .send(ligacao(novaAtaJunta))
      .expect(201);
    const docDispensa = await http('post', ref('ORGAO', dispensa)).send(pendente).expect(201);
    const antes = await prisma.ocupacao_cargo.findUniqueOrThrow({ where: { id: ocupacao } });
    expect(antes.fim).not.toBeNull();
    expect(antes.fim_ordem).toBe(2);
    await http('post', ref('ORGAO', dispensa)).send(ligacao(ataConselho, docDispensa.body.id)).expect(201);
    expect(await prisma.ocupacao_cargo.findUnique({ where: { id: ocupacao } })).toEqual(antes);
    const pendencias = await http('get', '/secretaria/pendencias-documentais?grupo=ORGAO').expect(200);
    expect(pendencias.body.itens).toContainEqual(
      expect.objectContaining({ alvo_id: dispensa, situacao: 'MINUTA_VINCULADA' }),
    );
    const inversa = await http('get', `/secretaria/documentos/${ataConselho.documento}/registros-vinculados`).expect(
      200,
    );
    expect(inversa.body.itens).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ alvo_id: mandato, etapa: 'POSSE' }),
        expect.objectContaining({ alvo_id: dispensa, tipo: 'DISPENSA' }),
      ]),
    );
  });

  it('documenta decisão já tomada sem alterar orçamento, saldos ou permissões da Secretaria', async () => {
    const caixa = await prisma.acoes.findUniqueOrThrow({ where: { id: projeto } });
    const dados = {
      idempotencia: randomUUID(),
      tipo: 'APROVACAO_PROJETO',
      projeto_id: projeto,
      assunto: 'Autorização já aprovada',
      data_decisao: data,
      autoridade: 'Conselho',
      evidencia: 'Registro da reunião',
      decisao_ocorreu: true,
    };
    const path = '/secretaria/autorizacoes-financeiras';
    await http('post', path, 'tesoureiro')
      .send({ ...dados, decisao_ocorreu: false })
      .expect(400);
    await http('post', path, 'auditor').send(dados).expect(403);
    await http('post', path, 'outra').send(dados).expect(404);
    const { body } = await http('post', path, 'tesoureiro').send(dados).expect(201);
    expect((await http('post', path, 'tesoureiro').send(dados).expect(201)).body.id).toBe(body.id);
    expect((await http('get', '/secretaria/contextos', 'tesoureiro').expect(200)).body).toEqual([]);
    await http('get', ref('MANDATO', mandato, 'ELEICAO'), 'tesoureiro').expect(200);
    await http('get', path, 'operador').expect(403);
    expect(await prisma.acoes.findUnique({ where: { id: projeto } })).toEqual(caixa);
    await http('post', ref('FINANCEIRO', body.id), 'tesoureiro').send(ligacao(ataRestrita)).expect(400);
    await http('post', ref('FINANCEIRO', body.id), 'tesoureiro').send(ligacao(ataEleicao)).expect(201);
    expect((await http('get', path, 'tesoureiro').query({ projeto }).expect(200)).body.itens).toEqual([
      expect.objectContaining({ id: body.id, situacao: 'MINUTA_VINCULADA' }),
    ]);
    await http('delete', `/acoes/${projeto}`).expect(409);
  });

  it('mantém lançamento rotineiro e edição de contato disponíveis sem ata', async () => {
    const acao = await prisma.acoes.findUniqueOrThrow({ where: { id: projeto } });
    await http('post', '/lancamentos', 'tesoureiro')
      .send({ conta_id: acao.conta_id, acao_id: projeto, data_transacao: data, valor: 25, tipo_transacao: 'RECEITA' })
      .expect(201);
    const rotaPessoa = `/pessoas/${pessoa}`;
    const atualizado = await http('patch', rotaPessoa).send({ telefone_celular: '(11) 91234-5678' }).expect(200);
    expect(atualizado.body.telefone_celular).toBe('11912345678');
    await http('patch', rotaPessoa).send({ telefone_celular: '(11) 91234' }).expect(400);
    expect((await http('get', rotaPessoa).expect(200)).body.telefone_celular).toBe('11912345678');
    expect((await http('patch', rotaPessoa).send({ telefone_celular: null }).expect(200)).body.telefone_celular).toBeNull();
  });

  it('atualiza para formalizada após expedição real da versão com resolução sem proponente', async () => {
    const comando = (revisao: number) => ({
      revisao,
      idempotencia: randomUUID(),
      autoridade: 'Assembleia',
      evidencia: 'Ato conferido',
    });
    const modelo = await http('post', '/secretaria/modelos')
      .send({
        publicar: true,
        tipo: 'ATA',
        finalidade: 'ATA_AGO',
        contexto_id: assembleia,
        nome: 'Modelo E09',
        idempotencia: randomUUID(),
        configuracao: {
          perfil: 'E09',
          atuacao: { criar: ['PRESIDENCIA_CONSELHO'], preparar: [], assinar: [] },
          contexto: 'ASSEMBLEIA_GERAL',
          motivador: 'NAO_PERMITE',
          resolucoes: 'OPCIONAL',
          campos_obrigatorios: [],
          papeis_obrigatorios: [],
          cargos_obrigatorios: [],
        },
      })
      .expect(201);
    const reuniao = await http('post', '/secretaria/reunioes')
      .send({
        contexto_id: assembleia,
        idempotencia: randomUUID(),
        dados: {
          ...await planejamento(assembleia),
          restrito: false,
          modalidade: 'AGO',
          data,
          local: 'Templo',
          pauta: 'Deliberação',
          competencia: 'Assembleia',
          universo_informado: 1,
          quorum_minimo: 1,
          quorum_conferido: true,
          fundamento_quorum: 'Conferido',
          resultado: '',
          participantes: [{ pessoa_id: pessoa, presente: true, papeis: ['PRESIDENTE', 'SECRETARIO'] }],
        },
      })
      .expect(201);
    const criado = await http('post', '/secretaria/documentos')
      .send({
        contexto_id: assembleia,
        restrito: false,
        idempotencia: randomUUID(),
        versao: {
          modelo_versao_id: modelo.body.versao_id,
          reuniao_id: reuniao.body.id,
          motivador_id: null,
          assunto: 'Ata de eleição',
          data_documento: data,
          conteudo: {
            teor: 'Deliberação registrada.',
            efetivos: { inicio: '2026-01-10T12:00:00Z', fim: '2026-01-10T13:00:00Z', local: 'Templo', presentes: 1, habilitados_presentes: 1, universo: 1 },
            campos: {},
            anexos: [],
            arrolados: [
              {
                pessoa_id: pessoa,
                papeis: ['PRESIDENTE', 'SECRETARIO'],
                cargo_id: null,
                assina: true,
                obrigatorio: true,
                responsavel: true,
                fundamento: 'Mesa',
              },
            ],
          },
          resolucoes: [
            {
              ordem: 1,
              assunto: 'Eleição',
              texto_proposta: null,
              texto_deliberado: 'Eleição registrada',
              resultado: 'APROVADA',
              eficaz: true,
              data_efeito: null,
              votacao_secreta: false,
              apuracao: null,
              proponentes_pessoas_ids: [],
              dissidentes_pessoas_ids: [],
            },
          ],
        },
      })
      .expect(201);
    const id = criado.body.id;
    const versao = (await http('get', `/secretaria/documentos/${id}`).expect(200)).body.versoes[0];
    const path = ref('MANDATO', mandato, 'ELEICAO');
    await http('post', path)
      .send(ligacao({ documento: id, versao: versao.id }, (await http('get', path).expect(200)).body.itens[0].id))
      .expect(201);
    expect((await http('get', path).expect(200)).body.situacao).toBe('MINUTA_VINCULADA');
    const rota = '/secretaria/documentos/' + id;
    const previaEncerramento = (fim: string) => http('post', rota + '/previa-fontes').send({
      revisao: 1,
      versao: {
        modelo_versao_id: versao.modelo_versao_id, reuniao_id: reuniao.body.id, assunto: versao.assunto, data_documento: data,
        conteudo: { ...versao.conteudo, efetivos: { ...versao.conteudo.efetivos, fim } },
      },
    }).expect(201);
    const futuro = new Date(Date.now() + 86_400_000).toISOString();
    const bloqueada = await previaEncerramento(futuro);
    expect(bloqueada.body.destino_pendencia).toBe('encerramento-ata');
    expect(bloqueada.body.pendencia_leitura).toContain('ainda está no futuro');
    expect((await previaEncerramento(versao.conteudo.efetivos.fim)).body.pendencia_leitura).toBeNull();
    const conferir = async (revisao: number, acao: 'deliberar' | 'aprovar') =>
      (await http('post', rota + '/conferencia').send({ revisao, acao }).expect(201)).body;
    const deliberar = (revisao: number, conferencia: unknown) => http('post', rota + '/deliberar')
      .send({ ...comando(revisao), conferencia, data, reuniao_id: reuniao.body.id, resultado: 'APROVADA' });
    const minuta = await conferir(1, 'deliberar');
    expect(minuta.numero).toBe('Sem número reservado');
    await deliberar(1, minuta.conferencia).expect(201);
    await http('post', rota + '/encaminhar').send(comando(2)).expect(201);
    const numerada = await conferir(3, 'deliberar');
    expect(numerada.numero).not.toBe(minuta.numero);
    expect(numerada.conferencia.sha256).not.toEqual(minuta.conferencia.sha256);
    await deliberar(3, minuta.conferencia).expect(409);
    await deliberar(3, numerada.conferencia).expect(201);
    const antes = await conferir(4, 'aprovar');
    const oferta = (revisao: number, conferencia?: unknown) => http('post', rota + '/aprovar')
      .send({ ...comando(revisao), modalidade: 'FISICA', conferencia });
    await oferta(4).expect(409);
    const cadastroIgreja = await prisma.igreja.findUniqueOrThrow({ where: { id: igreja }, select: { nome: true } });
    await prisma.igreja.update({ where: { id: igreja }, data: { nome: 'Igreja atualizada após deliberação' } });
    await oferta(4, antes.conferencia).expect(409);
    expect(await prisma.trabalho_renderizacao.count({ where: { versao_id: versao.id, finalidade: 'MATRIZ_APROVADA' } })).toBe(0);
    await http('post', rota + '/encaminhar').send(comando(4)).expect(201);
    await http('post', rota + '/conferencia').send({ revisao: 5, acao: 'aprovar' }).expect(400);
    const revista = await conferir(5, 'deliberar');
    await deliberar(5, revista.conferencia).expect(201);
    const previa = await conferir(6, 'aprovar');
    const texto = spawnSync('pdftotext', ['-layout', '-', '-'], { input: Buffer.from(previa.pdf, 'base64'), encoding: 'utf8' });
    expect(texto.stdout).toContain(numerada.numero);
    expect(texto.stdout).toContain('Igreja atualizada após deliberação');
    await oferta(6, previa.conferencia).expect(201);
    await prisma.igreja.update({ where: { id: igreja }, data: cadastroIgreja });
    const aprovado = (await http('get', `/secretaria/documentos/${id}`).expect(200)).body;
    const [semNumero, comNumero, revisada] = aprovado.versoes[0].deliberacoes;
    expect(semNumero.impressao_conferida).toBe(minuta.conferencia.sha256);
    expect(comNumero.impressao_conferida).toBe(numerada.conferencia.sha256);
    expect(comNumero.revisao_conteudo).toBe(semNumero.revisao_conteudo + 1);
    expect(revisada.revisao_conteudo).toBe(comNumero.revisao_conteudo + 1);
    expect(revisada.impressao_conferida).toBe(revista.conferencia.sha256);
    expect(aprovado.versoes[0].fonte_congelada).not.toHaveProperty('renderizacao');
    const congelada = aprovado.versoes[0].fonte_congelada.impressao;
    expect(congelada).toMatchObject({ regra: 1, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const matriz = await prisma.trabalho_renderizacao.findFirstOrThrow({ where: { versao_id: versao.id, finalidade: 'MATRIZ_APROVADA' } });
    expect(matriz.fonte).toMatchObject({ impressao: congelada });
    const salva = await prisma.documento_versao.findUniqueOrThrow({ where: { id: versao.id } });
    expect(salva.fonte_congelada).toMatchObject({ renderizacao: matriz.fonte, fuso_iana: expect.any(String) });
    expect(congelada.sha256).toEqual(previa.conferencia.sha256);
    // Simula a queda do trabalhador logo após obter a reserva.
    await prisma.trabalho_renderizacao.update({ where: { id: matriz.id }, data: { estado: 'PROCESSANDO', reserva_ate: new Date(0), reserva_id: randomUUID() } });
    await expedirFisicamente(id, aprovado.revisao, aprovado.versoes[0]);
    const finalUrl = rota + '/assinaturas/' + versao.id + '/arquivos/final';
    const respostaFinal = await http('get', finalUrl).expect(200);
    const registroFinal = await prisma.expedicao_documento.findUniqueOrThrow({ where: { versao_id: versao.id } });
    const arquivoFinal = join(storage, registroFinal.arquivo_final_id!);
    await rename(arquivoFinal, arquivoFinal + '.reserva');
    try {
      const ausente = await http('get', finalUrl).expect(404);
      expect(ausente.body.message).toContain('ausente');
      const alterado = Buffer.from(respostaFinal.body);
      alterado[0] = 0;
      await writeFile(arquivoFinal, alterado);
      const adulterado = await http('get', finalUrl).expect(500);
      expect(adulterado.body.message).toContain('Integridade');
    } finally {
      await rename(arquivoFinal + '.reserva', arquivoFinal);
    }
    const modeloSalvo = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: versao.modelo_versao_id } });
    const contextoSalvo = await prisma.contexto_secretaria.findUniqueOrThrow({ where: { id: assembleia } });
    const encontroSalvo = await prisma.reuniao.findUniqueOrThrow({ where: { id: reuniao.body.id } });
    const pessoaSalva = await prisma.pessoas.findUniqueOrThrow({ where: { id: pessoa } });
    const nomeModelo = aprovado.versoes[0].fonte_congelada.titulo_modelo;
    await prisma.modelo_documento.update({ where: { id: modeloSalvo.modelo_id }, data: { nome: 'Modelo renomeado após a expedição' } });
    await prisma.pessoas.update({ where: { id: pessoa }, data: { nome_completo: 'Pessoa renomeada após a expedição' } });
    await prisma.contexto_secretaria.update({ where: { id: assembleia }, data: { nome: 'Contexto renomeado após a expedição' } });
    await prisma.reuniao.update({ where: { id: reuniao.body.id }, data: { data: new Date('2026-02-04'),
      dados: { ...encontroSalvo.dados as object, data: '2026-02-04', pauta: 'Pauta alterada', local: 'Sede alterada' } } });
    try {
      const atual = (await http('get', rota).expect(200)).body.versoes[0];
      expect(atual.fonte_congelada).toMatchObject({ titulo_modelo: nomeModelo, reuniao: { dados: { data, local: 'Templo', pauta: 'Deliberação' } } });
      expect(atual.arrolados[0].retrato.nome).toBe(pessoaSalva.nome_completo);
      expect(atual.evidencias).toMatchObject({ via_final: true, digitalizacao: true, manifesto: true });
      const acervo = '/secretaria/documentos';
      const itens = (await http('get', acervo + '/consulta').query({ contexto: assembleia, visao: 'todos', busca: 'Deliberação' }).expect(200)).body.itens;
      expect(itens).toEqual(expect.arrayContaining([expect.objectContaining({ id, modelo_nome: nomeModelo, numero_formatado: numerada.numero })]));
      const reaberta = (await http('get', finalUrl + '?visualizacao=pdf').expect('Content-Disposition', /^inline/).expect(200)).body;
      expect(sha256(reaberta)).toBe(sha256(respostaFinal.body));
      expect(reaberta).toEqual(respostaFinal.body);

      const antiga = await prisma.documento.create({ data: {
        igreja_id: igreja, contexto_id: assembleia, tipo: 'ATA', perfil: 'ANTIGA', estado: 'APROVADO',
      } });
      const { renderizacao: _, titulo_modelo: _titulo, ...parcial } = salva.fonte_congelada as Record<string, object>;
      const antigaVersao = await prisma.documento_versao.create({ data: {
        igreja_id: igreja, contexto_id: assembleia, documento_id: antiga.id, numero: 1, modelo_versao_id: modeloSalvo.id,
        assunto: 'Assunto preservado na versão antiga', data_documento: dia, conteudo: salva.conteudo!, fonte_congelada: parcial, congelado_em: dia,
      } });
      const rotaAntiga = acervo + '/' + antiga.id;
      const recuperada = (await http('post', rotaAntiga + '/versoes/' + antigaVersao.id + '/matriz').expect(201)).body;
      expect(recuperada.reconstrucao).toBe(true);
      await renderizarTrabalho(recuperada.id);
      const reconstruida = await http('get', rotaAntiga + '/artefatos/' + recuperada.id + '/arquivo').expect(200);
      const texto = spawnSync('pdftotext', ['-layout', '-', '-'], { input: reconstruida.body, encoding: 'utf8' }).stdout;
      expect(texto).toContain('RECONSTRUÇÃO DOCUMENTAL');
      expect(texto).toContain(antigaVersao.assunto);
      expect(texto).not.toContain('Modelo renomeado após a expedição');
    } finally {
      await prisma.reuniao.update({ where: { id: reuniao.body.id }, data: { data: encontroSalvo.data, dados: encontroSalvo.dados! } });
      await prisma.contexto_secretaria.update({ where: { id: assembleia }, data: { nome: contextoSalvo.nome } });
      await prisma.pessoas.update({ where: { id: pessoa }, data: { nome_completo: pessoaSalva.nome_completo } });
      await prisma.modelo_documento.update({ where: { id: modeloSalvo.modelo_id }, data: { nome: nomeModelo } });
    }
    expect((await http('get', path).expect(200)).body.situacao).toBe('FORMALIZADA');
    const pendencias = await http('get', '/secretaria/pendencias-documentais?grupo=MANDATO').expect(200);
    expect(pendencias.body.itens.some((a) => a.alvo_id === mandato && a.etapa === 'ELEICAO')).toBe(false);
    // Retificar uma ata expedida cria outro documento e também oferece reatribuição.
    const expedida = (await http('get', `/secretaria/documentos/${id}`).expect(200)).body;
    const atos = (await http('get', `/secretaria/documentos/${id}/atos-para-reatribuir`).expect(200)).body;
    const retificacao = { ...comando(expedida.revisao),
      reatribuicao_atos: { vistas: atos.map(a => a.referencia_id), selecionadas: atos.map(a => a.referencia_id) },
      versao: { modelo_versao_id: versao.modelo_versao_id, assunto: 'Ata retificada', data_documento: data,
        reuniao_id: reuniao.body.id, motivador_id: null, livro_id: null, conteudo: versao.conteudo },
    };
    const nova = (await http('post', `/secretaria/documentos/${id}/retificar`).send(retificacao).expect(201)).body;
    expect(nova.id).not.toBe(id);
    const revisoes = (await http('get', path).expect(200)).body.itens;
    expect(revisoes[0].ata_documento_id).toBe(nova.id);
    expect(revisoes[1].versao_id).toBe(versao.id);

  });

  it('mantém um rascunho por modelo e bloqueia a criação durante toda a edição', async () => {
    const base = { tipo: 'OUTRO', finalidade: 'CARTA', configuracao: {
      perfil: 'CARTA', contexto: 'ASSEMBLEIA_GERAL', motivador: 'OPCIONAL', resolucoes: 'NAO_PERMITE',
      atuacao: { criar: ['PRESIDENCIA_CONSELHO'], preparar: [], assinar: [] },
      campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [],
    } };
    const modelo = (await http('post', '/secretaria/modelos').send({ ...base, nome: 'Carta de teste',
      contexto_id: assembleia, idempotencia: randomUUID() }).expect(201)).body;
    const url = '/secretaria/modelos/' + modelo.id;
    const ler = async () => (await http('get', '/secretaria/modelos?contexto=' + assembleia).expect(200)).body.find(m => m.id === modelo.id);
    const dados = (revisao: number) => ({ ...base, revisao, idempotencia: randomUUID() });
    const versao = (modelo_versao_id: string) => ({ modelo_versao_id, assunto: 'Carta', data_documento: data,
      conteudo: { campos: {}, teor: 'Texto original', anexos: [], arrolados: [] } });
    const gerar = (id: string, vigente = true) => http('post', '/secretaria/documentos').send({
      contexto_id: assembleia, restrito: false, ...(vigente && { usar_modelo_vigente: true }), idempotencia: randomUUID(), versao: versao(id),
    });
    expect(await ler()).toMatchObject({ estado: 'EM_EDICAO', versoes: [] });
    await http('patch', url + '/rascunho').send(dados(1)).expect(200);
    await http('patch', url + '/rascunho').send(dados(2)).expect(200);
    expect((await ler()).versoes).toHaveLength(0);
    const v1 = (await http('post', url + '/publicar').send(dados(3)).expect(201)).body.versao_id;
    const doc = (await gerar(v1).expect(201)).body;
    expect(await ler()).toMatchObject({ estado: 'PUBLICADO', rascunho: null, versoes: [{ numero: 1 }] });
    await http('post', url + '/editar', 'auditor').send({ revisao: 4, idempotencia: randomUUID() }).expect(403);
    await http('post', url + '/editar').send({ revisao: 4, idempotencia: randomUUID() }).expect(201);
    await gerar(v1).expect(409);
    await gerar(v1, false).expect(409);
    await http('patch', '/secretaria/documentos/' + doc.id).send({ revisao: 1, idempotencia: randomUUID(), versao: versao(v1) }).expect(200);
    await http('patch', url + '/rascunho').send({ ...dados(5), finalidade: 'OFICIO' }).expect(200);
    expect(await ler()).toMatchObject({ estado: 'EM_EDICAO', rascunho: { finalidade: 'OFICIO' }, versoes: [{ id: v1, finalidade: 'CARTA' }] });
    await http('post', url + '/publicar').send(dados(5)).expect(409);
    const publicar = { ...dados(6), finalidade: 'OFICIO' };
    const v2 = (await http('post', url + '/publicar').send(publicar).expect(201)).body.versao_id;
    expect((await http('post', url + '/publicar').send(publicar).expect(201)).body.versao_id).toBe(v2);
    expect((await ler()).versoes.map(v => v.numero)).toEqual([2, 1]);
    await gerar(v2).expect(201);
    expect((await http('get', '/secretaria/documentos/' + doc.id)).body.versoes[0].modelo_versao_id).toBe(v1);
  });

  it('preserva a fonte de cada campo ao publicar, reabrir e republicar o modelo', async () => {
    const iniciais = await seedSecretaria(prisma, igreja, conselho, concedente);
    const anterior = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: iniciais.CORRESPONDENCIA } });
    const ata = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: iniciais.ATA_REUNIAO } });
    const config = configuracaoSchema.parse(ata.configuracao);
    const biblioteca = await prisma.campo_secretaria.findMany({ where: { igreja_id: igreja } });
    const campo = (codigo: string) => biblioteca.find(c => c.codigo === codigo)!.id;
    const manual = campo('MENSAGEM'), recebido = campo('OBSERVACOES'), automatico = campo('LOCAL_REUNIAO');
    const local = randomUUID(), lista = randomUUID(), nota = randomUUID();
    const referencia = (campo_id: string) => ({ tipo: 'campo', campo_id, apresentacao: 'individual' });
    const corpo = [{ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [referencia(local),
      { ...referencia(manual), italico: true }, referencia(manual), referencia(automatico),
      { ...referencia(lista), apresentacao: 'em_linha_numerada' }, { tipo: 'referencia_nota', nota_id: nota, campo_ancora_id: lista }] }];
    const notas = { [nota]: { texto: '', trechos: [referencia(local), { ...referencia(lista), apresentacao: 'lista_numerada' }] } };
    const configuracao = { ...config, composicao_padrao: { ...config.composicao_padrao, corpo, notas, ordem_notas: [nota] },
      listas_comparecentes: [{ id: lista, nome: 'Visitantes' }], obrigatorios_biblioteca: [recebido], obrigatorios_no_texto: [local, lista],
      antecedentes: [{ modelo_id: anterior.modelo_id, campos: { [recebido]: manual } }],
      definicoes: { [manual]: { ...configuracaoSchema.parse(anterior.configuracao).definicoes![manual], preenchimento_manual: true },
        [local]: { nome: biblioteca.find(c => c.id === manual)!.nome, origem: 'manual', tipo: 'texto', multiplo: false, manual_do_modelo: true },
        [lista]: { nome: 'Visitantes', origem: 'manual', tipo: 'texto', multiplo: true, manual_do_modelo: true } } };
    const dados = { tipo: 'ATA', finalidade: 'ATA_REUNIAO', configuracao };
    const modelo = (await http('post', '/secretaria/modelos').send({ ...dados, nome: 'Leitura por versão',
      contexto_id: conselho, idempotencia: randomUUID() }).expect(201)).body;
    const url = '/secretaria/modelos/' + modelo.id;
    const ler = async (usos = true, id = modelo.id) => (await http('get', '/secretaria/modelos?contexto=' + conselho + (usos ? '&incluir_usos=true' : ''))
      .expect(200)).body.find(m => m.id === id);
    const esperado = [
      { campo_id: local, escopo: 'modelo', fonte: { tipo: 'manual', modo: 'redator' }, exigencia: 'no_texto' },
      { campo_id: manual, escopo: 'biblioteca', fonte: { tipo: 'manual', modo: 'redator' }, exigencia: 'opcional' },
      { campo_id: automatico, fonte: { tipo: 'sistema', chave: 'local_reuniao' } },
      { campo_id: lista, escopo: 'modelo', fonte: { tipo: 'comparecimento', lista_id: lista } },
      { campo_id: recebido, exigencia: 'documento', referencias: [], fonte: { tipo: 'documento_anterior',
        vinculos: [{ modelo_id: anterior.modelo_id, campo_id: manual }] } },
    ];
    const rascunho = (await ler()).rascunho;
    for (const uso of esperado) expect(rascunho.usos_campos.find(c => c.campo_id === uso.campo_id)).toMatchObject(uso);
    expect((await ler(false)).rascunho).not.toHaveProperty('usos_campos');
    await http('post', url + '/publicar').send({ ...dados, revisao: 1, idempotencia: randomUUID() }).expect(201);
    expect((await ler()).versoes[0].usos_campos).toEqual(rascunho.usos_campos);

    const publicado = await ler();
    const aberta = (await http('post', url + '/editar').send({ revisao: publicado.revisao, idempotencia: randomUUID() }).expect(201)).body;
    const reaberto = (await ler()).rascunho;
    expect(reaberto.usos_campos).toEqual(rascunho.usos_campos);
    expect(reaberto.usos_campos.find(c => c.campo_id === lista).referencias).toMatchObject([
      { regiao: 'corpo', ocorrencia: { campo_id: lista, apresentacao: 'em_linha_numerada' } },
      { regiao: 'nota', nota_id: nota, ocorrencia: { campo_id: lista, apresentacao: 'lista_numerada' } },
    ]);
    expect(reaberto.usos_campos.find(c => c.campo_id === local).referencias).toMatchObject([
      { regiao: 'corpo', ocorrencia: referencia(local) }, { regiao: 'nota', nota_id: nota, ocorrencia: referencia(local) },
    ]);
    expect(reaberto.usos_campos.find(c => c.campo_id === manual).referencias).toMatchObject([
      { ocorrencia: { ...referencia(manual), italico: true } }, { ocorrencia: referencia(manual) },
    ]);
    await http('post', url + '/publicar').send({ ...dados, configuracao: reaberto.configuracao, revisao: aberta.revisao, idempotencia: randomUUID() }).expect(201);
    expect((await ler()).versoes.map(v => v.usos_campos)).toEqual([rascunho.usos_campos, rascunho.usos_campos]);
  });

  it('preenche as duas formas do número no primeiro encaminhamento válido', async () => {
    const campos = await prisma.campo_secretaria.findMany({ where: { igreja_id: igreja, origem: { in: ['numero_documento', 'numero_documento_por_extenso'] } } });
    expect(campos).toHaveLength(2);
    const modelos = await seedSecretaria(prisma, igreja, conselho, concedente);
    const modeloBase = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: modelos.CORRESPONDENCIA } });
    const config = configuracaoSchema.parse(modeloBase.configuracao);
    const composicao = { ...config.composicao_padrao, corpo: [{ tipo: 'paragrafo', alinhamento: 'esquerda',
      trechos: campos.map(c => ({ tipo: 'campo', campo_id: c.id, apresentacao: 'individual' })) }] };
    const modelo = (await http('post', '/secretaria/modelos').send({ publicar: true, contexto_id: conselho, idempotencia: randomUUID(),
      nome: 'Documento numerado', tipo: 'OUTRO', finalidade: 'CORRESPONDENCIA',
      configuracao: { ...config, composicao_padrao: composicao, obrigatorios_biblioteca: campos.map(c => c.id), papeis_obrigatorios: [] },
    }).expect(201)).body;
    const versao = { modelo_versao_id: modelo.versao_id, data_documento: data, assunto: 'Correspondência de teste',
      conteudo: { composicao, teor: '', campos: {}, anexos: [], arrolados: [] } };
    const criado = (await http('post', '/secretaria/documentos').send({ contexto_id: conselho, restrito: false, idempotencia: randomUUID(), versao }).expect(201)).body;
    const url = '/secretaria/documentos/' + criado.id;
    const comando = (revisao: number) => ({ revisao, idempotencia: randomUUID(), autoridade: 'Conselho', evidencia: 'Conferência' });
    await http('post', url + '/encaminhar').send(comando(1)).expect(400);
    const minuta = (await http('get', url).expect(200)).body;
    expect(minuta.numero).toBeNull();
    expect(minuta.tramitacao.pendencias.map(p => p.destino)).not.toContain('teor');
    for (const c of campos) {
      expect(minuta.versoes[0].conteudo.valores[c.id].valor).toBeNull();
      expect(minuta.tramitacao.pendencias.map(p => p.destino)).not.toContain('valor-' + c.id);
    }
    const arrolados = [{ pessoa_id: pessoa, papeis: ['SECRETARIO'], cargo_id: null, assina: true, obrigatorio: true, responsavel: true, fundamento: 'Secretário' }];
    const editar = (revisao: number) => http('patch', url).send({ revisao, idempotencia: randomUUID(), versao: { ...versao, conteudo: { ...versao.conteudo, arrolados } } }).expect(200);
    await editar(1);
    await http('post', url + '/encaminhar').send(comando(2)).expect(201);
    async function conferirNumero() {
      const doc = (await http('get', url).expect(200)).body;
      expect(doc.numero).toBe(1);
      for (const c of campos) {
        expect(doc.versoes[0].conteudo.valores[c.id]).toMatchObject({
          valor: c.origem === 'numero_documento' ? 1 : 'um', origem: { tipo: 'sistema', chave: c.origem },
        });
      }
    }
    await conferirNumero();
    await editar(3);
    await http('post', url + '/encaminhar').send(comando(4)).expect(201);
    await conferirNumero();
  });

  it.each(['Conselho', 'Junta Diaconal'])('leva os itens da reunião regular de %s à ata na ordem cadastrada', async nome => {
    const contexto_id = nome === 'Conselho' ? conselho : junta;
    const itens = [
      { descricao: 'Leitura da correspondência', proponente_id: pessoa },
      { descricao: 'Planejamento do encontro', proponente_id: null },
    ];
    const dados = {
      ...await planejamento(contexto_id),
      restrito: false, modalidade: 'REGULAR', data, local: 'Templo', competencia: nome,
      universo_informado: 0, quorum_minimo: 0, quorum_conferido: false, fundamento_quorum: 'Cadastro',
      resultado: '', participantes: [], itens_pauta: itens,
    };
    const criar = (dadosReuniao: Omit<typeof dados, 'participantes'> & { participantes: { pessoa_id: string; presente: boolean; papeis: string[] }[] }) => http('post', '/secretaria/reunioes')
      .send({ contexto_id, idempotencia: randomUUID(), dados: dadosReuniao });
    await criar({ ...dados, itens_pauta: [{ ...itens[0], proponente_id: randomUUID() }] }).expect(400);
    const { body: reuniao } = await criar({ ...dados, itens_pauta: itens.map(i => ({ ...i, descricao: i.descricao + '…?!' })) }).expect(201);
    const caminho = '/secretaria/reunioes/' + reuniao.id;
    const inicial = (await http('get', caminho).expect(200)).body;
    expect(inicial.itens_pauta).toMatchObject(itens.map((item, i) => ({ ...item, ordem: i + 1 })));
    expect(inicial.itens_pauta[0].proponente.nome_completo).toBe('Membro de teste');
    await http('patch', caminho).send({ revisao: 1, idempotencia: randomUUID(), dados: { ...inicial.dados, pauta: 'Mudança por editor antigo' } }).expect(409);
    const invertidos = [itens[1], itens[0]];
    await http('patch', caminho).send({ revisao: 1, idempotencia: randomUUID(), dados: { ...dados, itens_pauta: invertidos } }).expect(200);
    expect((await http('get', caminho).expect(200)).body.itens_pauta).toMatchObject(invertidos.map((item, i) => ({ ...item, ordem: i + 1 })));
    const modelos = await seedSecretaria(prisma, igreja, contexto_id, concedente);
    const modelo = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: modelos.ATA_REUNIAO } });
    const campo = await prisma.campo_secretaria.findFirstOrThrow({ where: { igreja_id: igreja, origem: 'pauta_reuniao' } });
    const { composicao_padrao } = modelo.configuracao as { composicao_padrao: object };
    const { body: ata } = await http('post', '/secretaria/documentos', nome === 'Conselho' ? 'gestor' : 'secretario').send({
      contexto_id, restrito: false, idempotencia: randomUUID(), versao: {
        modelo_versao_id: modelo.id, reuniao_id: reuniao.id, motivador_id: null,
        assunto: 'Ata da reunião regular', data_documento: data,
        conteudo: { teor: '', composicao: composicao_padrao, campos: {}, anexos: [], arrolados: [] },
      },
    }).expect(201);
    const versao = (await http('get', '/secretaria/documentos/' + ata.id).expect(200)).body.versoes[0];
    expect(versao.conteudo.valores[campo.id].valor).toEqual(invertidos.map(i => i.descricao));
    if (nome === 'Conselho') {
      const lista = { id: randomUUID(), nome: 'Convidados presentes' };
      const configuracao = configuracaoSchema.parse(modelo.configuracao);
      const composicao = { ...composicao_padrao, corpo: [{ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [
        { tipo: 'campo', campo_id: lista.id, apresentacao: 'em_linha' }, { tipo: 'campo', campo_id: campo.id, apresentacao: 'em_linha_numerada' },
      ] }] };
      const definido = await http('post', '/secretaria/modelos').send({ publicar: true, contexto_id, idempotencia: randomUUID(),
        nome: 'Ata com listas de comparecentes', tipo: 'ATA', finalidade: 'ATA_REUNIAO', configuracao: { ...configuracao,
          listas_comparecentes: [lista], composicao_padrao: composicao, definicoes: { ...configuracao.definicoes,
            [lista.id]: { nome: lista.nome, tipo: 'texto', origem: 'manual', multiplo: true, manual_do_modelo: true } } } }).expect(201);
      const criarMinuta = (ids: string[]) => http('post', '/secretaria/documentos').send({ contexto_id, restrito: false, idempotencia: randomUUID(),
        versao: { modelo_versao_id: definido.body.versao_id, reuniao_id: reuniao.id, assunto: 'Ata com presenças', data_documento: data,
          conteudo: { campos: {}, teor: '', anexos: [], arrolados: [], composicao,
            efetivos: { presentes: 99, universo: 99 }, comparecimento: { automatico: true, listas: { geral: [pessoa], [lista.id]: ids },
              nomes: { [pessoa]: 'Nome fornecido pelo cliente' } } } } });
      await criarMinuta([randomUUID()]).expect(400);
      const criada = await criarMinuta([pessoa, membro]).expect(201);
      const conteudo = (await http('get', '/secretaria/documentos/' + criada.body.id).expect(200)).body.versoes[0].conteudo;
      expect(conteudo.efetivos).toMatchObject({ presentes: 2, local: 'Templo' });
      expect(conteudo.efetivos.universo).not.toBe(99);
      expect(conteudo.valores[lista.id].valor).toEqual(['Membro de teste', 'Membro de teste']);
      expect(conteudo.comparecimento.nomes[pessoa]).toBe('Membro de teste');
      const outra = (await criar({ ...dados, participantes: [{ pessoa_id: membro, presente: true, papeis: ['PARTICIPANTE'] }] }).expect(201)).body;
      const url = '/secretaria/documentos/' + criada.body.id;
      const entrada = { modelo_versao_id: definido.body.versao_id, reuniao_id: outra.id, assunto: 'Ata com presenças', data_documento: data,
        conteudo: { campos: {}, teor: '', anexos: [], arrolados: [], composicao } };
      const conferir = async (revisao: number, registro?: object) => {
        const versao = { ...entrada, conteudo: { ...entrada.conteudo, comparecimento: registro } };
        const previa = (await http('post', url + '/previa-fontes').send({ revisao, versao }).expect(201)).body;
        await http('patch', url).send({ revisao, idempotencia: randomUUID(), versao: { ...versao, atualizar_fontes: previa.assinatura } }).expect(200);
        const salva = (await http('get', url).expect(200)).body.versoes.at(-1);
        expect(salva.conteudo.comparecimento).toEqual(previa.comparecimento);
        expect(salva.descritores[lista.id]).toEqual({ ...previa.descritores[lista.id], acao: 'consultar' });
        return previa.comparecimento.listas;
      };
      expect(await conferir(1)).toEqual({ geral: [membro] });
      expect(await conferir(2, { automatico: false, listas: { geral: [], [lista.id]: [pessoa] } })).toEqual({ geral: [], [lista.id]: [pessoa] });
      expect(await conferir(3)).toEqual({ geral: [], [lista.id]: [pessoa] });
      expect(await conferir(4, { automatico: false, listas: { [lista.id]: [] } })).toEqual({ geral: [], [lista.id]: [] });

    }
  });

  it('seleciona um local da igreja e conserva o endereço e usa a data da reunião por extenso na ata', async () => {
    await prisma.configuracao_fuso_igreja.upsert({ where: { igreja_id: igreja }, create: { igreja_id: igreja, fuso_iana: 'America/Sao_Paulo' }, update: { fuso_iana: 'America/Sao_Paulo' } });
    const local = {
      descritivo: 'Templo', endereco_logradouro: 'Rua General Câmara', endereco_numero: '2786',
      endereco_bairro: 'Centro', endereco_cep: '97500283', endereco_cidade: 'Uruguaiana', endereco_uf: 'RS',
    };
    const pedido = { local, idempotencia: randomUUID() };
    const cadastro = (await http('post', '/secretaria/locais').send(pedido).expect(201)).body;
    expect((await http('post', '/secretaria/locais').send(pedido).expect(201)).body.id).toBe(cadastro.id);
    const caminho = '/secretaria/locais/' + cadastro.id;
    const localidades = (await http('get', '/secretaria/locais').expect(200)).body;
    const encontrado = localidades.find(l => l.id === cadastro.id);
    expect(encontrado.endereco_extenso).toBe('Rua General Câmara, 2786 - Bairro Centro, CEP 97500-283, Uruguaiana/RS');
    expect(encontrado.endereco_declarativo).toBe('sito à Rua General Câmara, número 2786, Bairro Centro, CEP 97500-283, em Uruguaiana, Rio Grande do Sul');
    expect((await http('get', '/secretaria/locais', 'outra').expect(200)).body).not.toContainEqual(expect.objectContaining({ id: cadastro.id }));
    const localOutra = (await http('post', '/secretaria/locais', 'outra').send(pedido).expect(201)).body;
    const dados = {
      ...await planejamento(conselho),
      restrito: false, modalidade: 'REGULAR', data: '2025-12-01', inicio: '2025-12-01T22:30:00Z', fim: '2025-12-02T01:01:00Z', competencia: 'Conselho', pauta: 'Visitas',
      universo_informado: 0, quorum_minimo: 0, quorum_conferido: false, fundamento_quorum: 'Cadastro',
      resultado: '', participantes: [],
    };
    const criar = (local_id: string) => http('post', '/secretaria/reunioes').send({
      contexto_id: conselho, dados, local_id, idempotencia: randomUUID(),
    });
    await criar(localOutra.id).expect(400);
    const reuniao = (await criar(cadastro.id).expect(201)).body;
    const editar = { revisao: 1, idempotencia: randomUUID(), local: { ...local, descritivo: 'Sede', declarativo_personalizado: 'nas dependências da sede' } };
    await http('patch', caminho, 'auditor').send(editar).expect(403);
    await http('patch', caminho).send(editar).expect(200);
    await http('patch', caminho).send({ ...editar, idempotencia: randomUUID() }).expect(409);
    const outraReuniao = (await criar(cadastro.id).expect(201)).body;
    expect((await http('get', '/secretaria/reunioes/' + outraReuniao.id).expect(200)).body.local_retrato.endereco_declarativo).toBe('nas dependências da sede');
    await http('patch', '/secretaria/reunioes/' + reuniao.id).send({ dados, local_id: cadastro.id, revisao: 1, idempotencia: randomUUID() }).expect(200);
    const modelos = await seedSecretaria(prisma, igreja, conselho, concedente);
    const base = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: modelos.ATA_REUNIAO } });
    const config = configuracaoSchema.parse(base.configuracao);
    const campos = await prisma.campo_secretaria.findMany({ where: { igreja_id: igreja, origem: { in: ['local_reuniao', 'endereco_declarativo', 'endereco_extenso', 'endereco_uf', 'dia_reuniao_por_extenso', 'mes_reuniao_por_extenso', 'ano_reuniao_por_extenso', 'horario_inicio_reuniao', 'horario_inicio_reuniao_por_extenso', 'horario_encerramento_reuniao', 'horario_encerramento_reuniao_por_extenso', 'redator_ata'] } } });
    expect(campos).toHaveLength(12);
    const composicao = { ...config.composicao_padrao, corpo: campos.map(c => ({ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [{ tipo: 'campo', campo_id: c.id, apresentacao: 'individual' }] })) };
    const modelo = (await http('post', '/secretaria/modelos').send({ publicar: true, contexto_id: conselho, idempotencia: randomUUID(),
      nome: 'Ata com endereço', tipo: 'ATA', finalidade: 'ATA_REUNIAO', configuracao: { ...config, composicao_padrao: composicao },
    }).expect(201)).body;
    const versaoAta = { modelo_versao_id: modelo.versao_id, reuniao_id: reuniao.id, assunto: 'Ata com endereço', data_documento: '2026-02-01',
      conteudo: { teor: '', composicao, campos: {}, anexos: [], arrolados: [] } };
    const criarAta = (pessoa_id: string) => http('post', '/secretaria/documentos').send({ contexto_id: conselho, restrito: false, idempotencia: randomUUID(),
      versao: { ...versaoAta, conteudo: { ...versaoAta.conteudo, redator_ata: { pessoa_id, nome: 'Nome fornecido pelo cliente' } } } });
    const externo = await prisma.pessoas.create({ data: { igreja_id: outraIgreja, nome_completo: 'Outra igreja', sexo: 'MASCULINO', data_nascimento: dia } });
    await criarAta(externo.id).expect(400);
    const ata = (await criarAta(membro).expect(201)).body;
    const urlAta = '/secretaria/documentos/' + ata.id;
    const salva = (await http('get', urlAta).expect(200)).body.versoes[0].conteudo;
    expect(salva.redator_ata).toEqual({ pessoa_id: membro, nome: 'Membro de teste' });
    const valores = salva.valores;
    const esperados = { ...encontrado, redator_ata: 'Membro de teste', local_reuniao: 'Templo', dia_reuniao_por_extenso: 'primeiro', mes_reuniao_por_extenso: 'dezembro', ano_reuniao_por_extenso: 'dois mil e vinte e cinco',
      horario_inicio_reuniao: '19:30', horario_inicio_reuniao_por_extenso: 'dezenove horas e trinta minutos',
      horario_encerramento_reuniao: '22:01', horario_encerramento_reuniao_por_extenso: 'vinte e duas horas e um minuto' };
    for (const c of campos) expect(valores[c.id].valor).toBe(esperados[c.origem]);
    const campoDia = campos.find(c => c.origem === 'dia_reuniao_por_extenso')!;
    const conferirDia = async (inicio: string | null) => {
      const registro = await prisma.reuniao.findUniqueOrThrow({ where: { id: reuniao.id } });
      await prisma.reuniao.update({ where: { id: registro.id }, data: { dados: { ...registro.dados as object, inicio, fim: inicio ? dados.fim : null } } });
      const resposta = await http('post', urlAta + '/previa-fontes').send({ revisao: 1, versao: versaoAta }).expect(201);
      return { campo: resposta.body.valores[campoDia.id], data: resposta.body.data_efetiva_reuniao };
    };
    expect(await conferirDia(null)).toMatchObject({ campo: { valor: 'primeiro', origem: { origem_data: 'prevista' } }, data: undefined });
    expect(await conferirDia('2025-12-01T01:00:00Z')).toMatchObject({ campo: { valor: 'trinta', origem: { origem_data: 'efetiva' } }, data: '2025-11-30' });
    await conferirDia(dados.inicio);
    const campoRedator = campos.find(c => c.origem === 'redator_ata')!;
    const previa = () => http('post', urlAta + '/previa-fontes').send({ revisao: 1, versao: versaoAta });
    const rascunho = () => http('post', urlAta + '/rascunhos').send({ revisao: 1 });
    const inicial = (await previa().expect(201)).body;
    expect(inicial.apresentacoes).toContainEqual({ campo_id: campoRedator.id, apresentacao: 'individual', itens: ['Membro de teste'] });
    expect(inicial.impressao).toEqual({ regra: 1, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect((await http('get', urlAta).expect(200)).body.versoes[0].conteudo).toEqual(salva);
    await prisma.pessoas.update({ where: { id: membro }, data: { email: 'editor@example.invalid' } });
    expect((await previa().expect(201)).body.impressao).toEqual(inicial.impressao);

    await prisma.pessoas.update({ where: { id: membro }, data: { nome_completo: 'Redator atualizado' } });
    const atualizada = (await previa().expect(201)).body;
    expect(inicial.assinatura).toBe(inicial.impressao.sha256);
    expect(atualizada.impressao).not.toEqual(inicial.impressao);
    await http('patch', urlAta).send({ revisao: 1, idempotencia: randomUUID(),
      versao: { ...versaoAta, atualizar_fontes: inicial.assinatura } }).expect(409);
    expect(atualizada.valores[campoRedator.id].valor).toBe('Redator atualizado');
    await http('post', urlAta + '/rascunhos').send({ revisao: 1, impressao_esperada: inicial.impressao.sha256 }).expect(409);
    const trabalho = (await http('post', urlAta + '/rascunhos').send({ revisao: 1, impressao_esperada: atualizada.impressao.sha256 }).expect(201)).body;
    expect(trabalho.impressao).toEqual(atualizada.impressao);
    const fila = await prisma.trabalho_renderizacao.findUniqueOrThrow({ where: { id: trabalho.id } });
    expect(fila.fonte).toMatchObject({ impressao: atualizada.impressao,
      fonte: { conteudo: { valores: atualizada.valores }, finalidade: 'RASCUNHO' } });
    expect((await rascunho().expect(201)).body.id).toBe(trabalho.id);
    await renderizarTrabalho(trabalho.id);
    const pdf = (await http('get', urlAta + '/rascunhos/' + trabalho.id + '/arquivo').expect(200)).body as Buffer;
    const textoPdf = spawnSync('pdftotext', ['-layout', '-', '-'], { input: pdf, encoding: 'utf8' });
    expect(textoPdf.status).toBe(0);
    expect(textoPdf.stdout).toContain('Redator atualizado');
    expect((await http('get', urlAta).expect(200)).body.revisao).toBe(1);

    // Só a fonte perde a visibilidade. A ata continua aberta e na mesma revisão.
    await prisma.reuniao.update({ where: { id: reuniao.id }, data: { restrito: true } });
    await prisma.competencia_secretaria.updateMany({ where: { contexto_id: conselho, usuario_id: gestor }, data: { pode_consultar_restritos: false } });
    try {
      for (const pedido of [previa, rascunho, () => http('get', urlAta), () => http('get', urlAta + '/artefatos'),
        () => http('get', urlAta + '/rascunhos/' + trabalho.id), () => http('get', urlAta + '/rascunhos/' + trabalho.id + '/arquivo')]) {
        const negada = await pedido().expect(404);
        expect(negada.text).not.toContain('Redator atualizado');
      }
    } finally {
      await prisma.reuniao.update({ where: { id: reuniao.id }, data: { restrito: false } });
      await prisma.competencia_secretaria.updateMany({ where: { contexto_id: conselho, usuario_id: gestor }, data: { pode_consultar_restritos: true } });
      await prisma.pessoas.update({ where: { id: membro }, data: { nome_completo: 'Membro de teste', email: null } });
    }
    const mesmoPedido = await Promise.all([rascunho().expect(201), rascunho().expect(201)]);
    const outro = mesmoPedido[0].body.id;
    expect(mesmoPedido[1].body.id).toBe(outro);
    expect(outro).not.toBe(trabalho.id);
    expect((await http('get', urlAta + '/artefatos').expect(200)).body.map(j => j.id)).toEqual([outro]);
    await http('get', urlAta + '/rascunhos/' + trabalho.id + '/arquivo').expect(404);
    // A origem muda durante a fila e volta ao conteúdo de um PDF já concluído.
    await prisma.pessoas.update({ where: { id: membro }, data: { nome_completo: 'Redator atualizado' } });
    await renderizarTrabalho(outro);
    expect((await http('get', urlAta + '/rascunhos/' + outro).expect(200)).body.estado).toBe('OBSOLETO');
    await http('get', urlAta + '/rascunhos/' + outro + '/arquivo').expect(404);
    expect((await rascunho().expect(201)).body.id).toBe(trabalho.id);
    await prisma.pessoas.update({ where: { id: membro }, data: { nome_completo: 'Membro de teste' } });
    expect((await rascunho().expect(201)).body.id).toBe(outro);
    const novoPdf = (await http('get', urlAta + '/rascunhos/' + outro + '/arquivo').expect(200)).body as Buffer;
    expect(spawnSync('pdftotext', ['-layout', '-', '-'], { input: novoPdf, encoding: 'utf8' }).stdout).toContain('Membro de teste');
    const semRedator = await http('post', urlAta + '/previa-fontes').send({ revisao: 1,
      versao: { ...versaoAta, conteudo: { ...versaoAta.conteudo, redator_ata: null } } }).expect(201);
    expect(semRedator.body.pendencias).toContainEqual(expect.objectContaining({ campo_id: campoRedator.id,
      motivo: config.obrigatorios_biblioteca?.includes(campoRedator.id) ? 'obrigatorio_vazio' : 'valor_indisponivel' }));
    await http('patch', urlAta).send({ revisao: 1, idempotencia: randomUUID(), versao: { ...versaoAta, atualizar_fontes: inicial.assinatura } }).expect(200);
    expect((await http('get', urlAta).expect(200)).body.versoes[0].conteudo.redator_ata).toEqual(salva.redator_ata);
    await http('patch', urlAta).send({ revisao: 2, idempotencia: randomUUID(),
      versao: { ...versaoAta, conteudo: { ...versaoAta.conteudo, redator_ata: null } } }).expect(200);
    expect((await http('get', urlAta).expect(200)).body.versoes[0].conteudo.valores[campoRedator.id].valor).toBeNull();
  });

  it('obtém o preparador na criação e preserva sua identidade ao editar a minuta', async () => {
    const campo = await prisma.campo_secretaria.findFirstOrThrow({ where: { igreja_id: igreja, origem: 'nome_preparador' } });
    const modelo = await http('post', '/secretaria/modelos').send({
      contexto_id: conselho, nome: 'Carta para identificação de autor', tipo: 'OUTRO', finalidade: 'CARTA', publicar: true, idempotencia: randomUUID(),
      configuracao: { contexto: 'ORGAO', tipos_orgao: ['CONSELHO'], constituicoes: ['OFICIAL'],
        perfil: 'CARTA', motivador: 'NAO_PERMITE', resolucoes: 'NAO_PERMITE',
        campos_obrigatorios: [], cargos_obrigatorios: [], papeis_obrigatorios: [], obrigatorios_biblioteca: [campo.id],
        atuacao: { criar: ['PRESIDENCIA_CONSELHO'], preparar: [], assinar: [] } },
    }).expect(201);
    const entrada = { modelo_versao_id: modelo.body.versao_id, assunto: 'Carta', data_documento: data,
      conteudo: { teor: 'Minuta.', arrolados: [], anexos: [], campos: {} } };
    const doc = (await http('post', '/secretaria/documentos').send({ contexto_id: conselho, restrito: false,
      idempotencia: randomUUID(), versao: entrada }).expect(201)).body;
    const url = '/secretaria/documentos/' + doc.id;
    const versao = (await http('get', url).expect(200)).body.versoes[0];
    expect(versao.conteudo.autores_origem.preparador).toBe(pessoa);
    expect(versao.conteudo.valores[campo.id].origem).toMatchObject({ cadastro: 'pessoa', registro_id: pessoa });
    const forjada = { ...entrada, conteudo: { ...entrada.conteudo, autores_origem: { preparador: randomUUID(), convocante: null } } };
    await http('patch', url).send({ revisao: 1, idempotencia: randomUUID(), versao: forjada }).expect(200);
    expect((await http('get', url).expect(200)).body.versoes[0].conteudo.autores_origem).toEqual(versao.conteudo.autores_origem);
  });

  it('resolve os campos de um termo nos formatos de texto e estrutura antes da criação', async () => {
    const modelos = await seedSecretaria(prisma, igreja, conselho, concedente);
    const livro = await prisma.livro_atas.create({ data: { igreja_id: igreja, contexto_id: conselho,
      titular: 'Conselho', serie: 'ATA_PADRAO', numero: 9, modalidade: 'PARA_ENCADERNACAO', perfil: 'LOCAL_V1',
      capacidade_folhas: 50, faces_por_folha: 1, reserva_exame: 1, fonte_normativa: 'Regimento', restrito: false } });
    const termo = { modelo_versao_id: modelos.TERMO_ABERTURA, livro_id: livro.id, assunto: 'Abertura', data_documento: data };
    const texto = 'Livro {{NUMERO_LIVRO}} de {{TITULAR}}';
    const formatos = [{ teor: texto }, { teor: '', estrutura: { cabecalho: [], corpo: [
      { tipo: 'TEXTO', texto, alinhamento: 'ESQUERDA', estilo: 'NORMAL', rico: false }], rodape: [] } }];
    for (const formato of formatos) {
      const versao = { ...termo, conteudo: { ...formato, campos: {}, arrolados: [], anexos: [] } };
      const previa = await http('post', '/secretaria/contextos/' + conselho + '/previa-fontes')
        .send({ versao, restrito: false, acao: 'criar', incluir_html: true }).expect(201);
      expect(previa.body.html).toContain('Livro 9 de Conselho');
      expect(previa.body.campos_texto).toMatchObject({ NUMERO_LIVRO: '9', TITULAR: 'Conselho', CAPACIDADE_FOLHAS: '50' });
    }
    expect(await prisma.documento_versao.count({ where: { livro_id: livro.id } })).toBe(0);
  });

  it('resolve a prévia da assembleia pelo convite sem gravar a digitação, e respeita a revogação', async () => {
    const modelos = await seedSecretaria(prisma, igreja, assembleia, concedente);
    const base = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: modelos.ATA_REUNIAO } });
    const config = configuracaoSchema.parse(base.configuracao);
    const lista = { id: randomUUID(), nome: 'Integrantes da mesa' };
    const comissao = { id: randomUUID(), nome: 'Comissão de leitura' };
    const campo = await prisma.campo_secretaria.findFirstOrThrow({ where: { igreja_id: igreja, codigo: 'LOCAL_REUNIAO' } });
    const modelo = await http('post', '/secretaria/modelos').send({ publicar: true, contexto_id: assembleia, idempotencia: randomUUID(),
      nome: 'Ata com identificação da mesa', tipo: 'ATA', finalidade: 'ATA_REUNIAO', configuracao: { ...config,
        atuacao: { ...config.atuacao!, preparar: ['PRESIDENCIA_CONSELHO'] },
        listas_comparecentes: [lista, comissao], obrigatorios_biblioteca: [campo.id, lista.id], definicoes: { ...config.definicoes,
          [comissao.id]: { nome: comissao.nome, tipo: 'texto', origem: 'manual', multiplo: true, manual_do_modelo: true },
          [lista.id]: { nome: lista.nome, tipo: 'texto', origem: 'manual', multiplo: true, manual_do_modelo: true } } } }).expect(201);
    const escopo = { igreja_id: igreja, contexto_id: assembleia };
    const dados = { data, modalidade: 'AGO', situacao: 'EM_ANDAMENTO', restrito: false, local: 'Sede', local_efetivo: 'Remota',
      participantes: [], pauta: 'Pauta', competencia: 'Sessão', universo_informado: 0, quorum_minimo: 0, quorum_conferido: false, fundamento_quorum: 'Rol', resultado: '' };
    const reuniao = await prisma.reuniao.create({ data: { ...escopo, data: dia, modalidade: 'AGO', instalacao_formal: true, dados } });
    const secretario = await prisma.pessoas.create({ data: { igreja_id: igreja, nome_completo: 'Secretário eleito',
      sexo: 'MASCULINO', data_nascimento: dia, email: randomUUID() + '@example.invalid' } });
    const pastor = await prisma.oficial.findFirstOrThrow({ where: { igreja_id: igreja, pessoa_id: pessoa } });
    const mesa = await prisma.mesa_assembleia.create({ data: { ...escopo, reuniao_id: reuniao.id, ordem: 1,
      votantes_confirmados: [pessoa, secretario.id], presidente_oficial_id: pastor.id, presidente_nome: 'Presidente', secretario_id: secretario.id, secretario_nome: secretario.nome_completo,
      motivo: 'PRESIDENCIA_INSTITUCIONAL', fundamento: 'Instalação', vigente_desde: dia, registrada_por: gestor } });
    const documento = await prisma.documento.create({ data: { ...escopo, tipo: 'ATA', perfil: 'GERAL' } });
    const versao = await prisma.documento_versao.create({ data: { ...escopo, documento_id: documento.id, numero: 1,
      modelo_versao_id: modelo.body.versao_id, reuniao_id: reuniao.id, assunto: 'Ata', data_documento: dia,
      conteudo: { teor: 'Texto salvo', comparecimento: { automatico: true, listas: { geral: [secretario.id], [comissao.id]: [pessoaConselheiro, secretario.id] } }, campos: {}, anexos: [], arrolados: [{ pessoa_id: secretario.id, papeis: ['SECRETARIO'], assina: true, obrigatorio: true, responsavel: false, fundamento: 'Eleição' }] } } });
    const token = sha256(Buffer.from(randomUUID()));
    const acesso = await prisma.acesso_assembleia.create({ data: { ...escopo, reuniao_id: reuniao.id, mesa_id: mesa.id,
      versao_id: versao.id, solicitacao: randomUUID(), concedido_por: gestor, email: secretario.email!, hash: sha256(Buffer.from(token)),
      expira_em: new Date(Date.now() + 3600000) } });
    const ativacao = await request(app.getHttpServer()).post('/minha-assembleia/ativar').set('Origin', 'http://localhost:3001').set('X-Provisao-Request','1').send({ token }).expect(201);
    const cookie = String(ativacao.headers['set-cookie'][0]).split(';')[0];
    const ficha = () => request(app.getHttpServer()).get('/minha-assembleia').query({ acesso: acesso.id }).set('Cookie', cookie);
    const previa = () => request(app.getHttpServer()).post('/minha-assembleia/previa').query({ acesso: acesso.id }).set('Cookie', cookie)
      .set('Origin', 'http://localhost:3001').set('X-Provisao-Request','1').send({ revisao: 1, revisao_reuniao: 1, teor: 'Texto em digitação', resolucoes: [] });
    await prisma.pessoas.update({ where: { id: secretario.id }, data: { nome_completo: 'Nome documental corrigido' } });
    const secretaria = (await http('post', '/secretaria/documentos/' + documento.id + '/previa-fontes').send({
      revisao: 1, versao: { modelo_versao_id: versao.modelo_versao_id, reuniao_id: reuniao.id, assunto: versao.assunto,
        data_documento: data, conteudo: versao.conteudo } }).expect(201)).body;
    const mesaPrevia = (await previa().expect(201)).body;
    expect(mesaPrevia.valores[campo.id]).toEqual(secretaria.valores[campo.id]);
    expect(mesaPrevia.descritores[lista.id]).toMatchObject({ ...secretaria.descritores[lista.id], acao: 'classificar' });
    expect(mesaPrevia.pendencias).toEqual(secretaria.pendencias);
    expect(mesaPrevia).not.toHaveProperty('comparecimento');
    expect((await previa().expect(201)).body.arrolados[secretario.id]).toEqual({ nome: 'Nome documental corrigido', cargos: [] });
    expect((await ficha().expect(200)).body).toMatchObject({ secretario: 'Secretário eleito',
      arrolados_documentais: { [secretario.id]: { nome: 'Nome documental corrigido' } } });
    expect((await ficha().expect(200)).body.valores[campo.id].valor).toBe('Remota');
    await prisma.reuniao.update({ where: { id: reuniao.id }, data: { dados: { ...dados, local_efetivo: 'Auditório' } } });
    expect((await previa().expect(201)).body.valores[campo.id].valor).toBe('Auditório');
    expect((await ficha().expect(200)).body).toMatchObject({ revisao: 1, teor: 'Texto salvo' });
    expect((await previa().expect(201)).body.pendencias).toContainEqual(expect.objectContaining({ campo_id: lista.id, destino: 'valor-' + lista.id }));
    const presencas = (ids: string[], revisao = 1) => request(app.getHttpServer()).post('/minha-assembleia/presencas').query({ acesso: acesso.id }).set('Cookie', cookie)
      .set('Origin', 'http://localhost:3001').set('X-Provisao-Request','1').send({ revisao, revisao_reuniao: revisao,
        universo: 2, minimo: 1, competencia: 'Sessão', fundamento: 'Rol', listas: { [lista.id]: ids, [comissao.id]: [secretario.id] },
        pessoas: [pessoa, secretario.id].map(id => ({ id, presente: true, arrolado: true, pode_propor: false })) });
    await presencas([randomUUID()]).expect(400);
    await presencas([secretario.id]).expect(201);
    expect((await ficha().expect(200)).body).toMatchObject({ revisao: 2, classificacao_presentes: { [lista.id]: [secretario.id] },
      valores: { [lista.id]: { valor: ['Nome documental corrigido'], origem: { tipo: 'sistema', cadastro: 'comparecimento' } } } });
    const registroSalvo = async () => conteudoSchema.parse((await prisma.documento_versao.findUniqueOrThrow({ where: { id: versao.id } })).conteudo);
    expect(await registroSalvo()).toMatchObject({ comparecimento: { listas: {
      geral: [secretario.id, pessoa], [lista.id]: [secretario.id], [comissao.id]: [pessoaConselheiro, secretario.id],
    } }, efetivos: { presentes: 3, habilitados_presentes: 2, universo: 2 } });
    await presencas([], 2).expect(201);
    expect(await registroSalvo()).toMatchObject({ comparecimento: { listas: {
      geral: [secretario.id, pessoa], [lista.id]: [], [comissao.id]: [pessoaConselheiro, secretario.id],
    } }, efetivos: { presentes: 3, habilitados_presentes: 2 } });
    const pessoasDaMesa = () => request(app.getHttpServer()).get('/minha-assembleia/pessoas')
      .query({ acesso: acesso.id, busca: 'Nome documental' }).set('Cookie', cookie);
    await pessoasDaMesa().expect(200);
    const antesDaRevogacao = await registroSalvo();
    await prisma.acesso_assembleia.update({ where: { id: acesso.id }, data: { revogado_em: new Date() } });
    await ficha().expect(403);
    await previa().expect(403);
    await pessoasDaMesa().expect(403);
    await presencas([secretario.id], 3).expect(403);
    expect(await registroSalvo()).toEqual(antesDaRevogacao);
  });

  it('preenche os destinatários com pessoas e integrantes de vários órgãos e preserva a seleção na minuta', async () => {
    const biblioteca = await prisma.campo_secretaria.findFirstOrThrow({ where: { igreja_id: igreja, codigo: 'DESTINATARIOS' } });
    const modelos = await seedSecretaria(prisma, igreja, conselho, concedente);
    const referencia = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: modelos.CORRESPONDENCIA } });
    const config = configuracaoSchema.parse(referencia.configuracao);
    const composicao = { ...config.composicao_padrao, corpo: [{ tipo: 'paragrafo', alinhamento: 'esquerda',
      trechos: [{ tipo: 'campo', campo_id: biblioteca.id, apresentacao: 'lista_numerada' }] }] };
    const modelo = (await http('post', '/secretaria/modelos').send({ publicar: true, contexto_id: conselho, idempotencia: randomUUID(),
      nome: 'Convocação com destinatários', tipo: 'OUTRO', finalidade: 'CONVOCACAO', configuracao: {
        ...config, composicao_padrao: composicao, obrigatorios_biblioteca: [biblioteca.id],
        atuacao: { ...config.atuacao, criar: ['PRESIDENCIA_CONSELHO'] },
      },
    }).expect(201)).body;
    const primeira = (await contextoOrgao('UNIDADE_MINISTERIAL', 'Grupo A')).orgao;
    const segunda = (await contextoOrgao('UNIDADE_MINISTERIAL', 'Grupo B')).orgao;
    const futura = new Date('2026-02-01');
    await prisma.membro_orgao.createMany({ data: [
      { igreja_id: igreja, orgao_id: primeira, pessoa_id: pessoa, inicio: dia },
      { igreja_id: igreja, orgao_id: segunda, pessoa_id: pessoa, inicio: dia },
      { igreja_id: igreja, orgao_id: segunda, pessoa_id: membro, inicio: dia },
      { igreja_id: igreja, orgao_id: segunda, pessoa_id: pessoaConselheiro, inicio: futura },
    ] });
    const opcoesUrl = '/secretaria/contextos/' + conselho + '/modelos/' + modelo.versao_id + '/destinatarios';
    const opcoes = (await http('get', opcoesUrl).expect(200)).body;
    expect(opcoes.campo_id).toBe(biblioteca.id);
    expect(opcoes.orgaos.map(o => o.id)).toEqual(expect.arrayContaining([primeira, segunda]));
    expect(opcoes.pessoas.map(p => p.id)).toEqual(expect.arrayContaining([pessoa, membro]));
    const registro = await prisma.presidencia_conselho.findFirstOrThrow({ where: { igreja_id: igreja, oficial: { pessoa_id: pessoa } } });
    await prisma.evento_autorizacao.create({ data: { igreja_id: igreja, recurso_id: registro.id, pessoa_id: pessoa,
      operador_id: concedente, acao: 'PRESIDENCIA_CONFERIDA', fundamento: 'Presidência conferida', dados: {} } });
    const presidencia = (await http('get', opcoesUrl, 'presidente').expect(200)).body;
    const conselhoId = (await prisma.contexto_secretaria.findUniqueOrThrow({ where: { id: conselho } })).orgao_id;
    expect(presidencia.orgaos.map(o => o.id)).toContain(conselhoId);
    expect(presidencia.orgaos.map(o => o.id)).not.toContain(primeira);
    await http('get', opcoesUrl, 'secretarioOutra').expect(404);

    const selecao = { pessoas_ids: [pessoa], orgaos_ids: [primeira, segunda], textos: ['Convidado já registrado'] };
    const versao = (destinatarios = selecao) => ({ modelo_versao_id: modelo.versao_id, data_documento: data, assunto: 'Convocação',
      conteudo: { composicao, teor: '', campos: {}, anexos: [], arrolados: [], valores: {
        [biblioteca.id]: { tipo: 'texto', multiplo: true, origem: { tipo: 'manual', destinatarios },
          ajustado_manualmente: true, valor: ['Valor informado pelo navegador'] },
      } },
    });
    const previa = (entrada: ReturnType<typeof versao>, ator = 'gestor') =>
      http('post', '/secretaria/contextos/' + conselho + '/previa-fontes', ator).send({ versao: entrada, restrito: false, acao: 'criar' });
    const conferida = (await previa(versao()).expect(201)).body;
    const valor = ['Membro de teste', 'Membro de teste', 'Convidado já registrado'];
    expect(conferida.valores[biblioteca.id]).toMatchObject({ valor, origem: { destinatarios: selecao } });
    expect(conferida.pendencias.some(p => p.campo_id === biblioteca.id)).toBe(false);
    await previa(versao(), 'presidente').expect(400);
    await previa(versao({ ...selecao, pessoas_ids: [randomUUID()] })).expect(400);
    const doc = (await http('post', '/secretaria/documentos').send({
      contexto_id: conselho, restrito: false, idempotencia: randomUUID(), versao: versao(),
    }).expect(201)).body;
    const ficha = (await http('get', '/secretaria/documentos/' + doc.id).expect(200)).body;
    expect(ficha.versoes[0].conteudo.valores[biblioteca.id]).toMatchObject({ valor, origem: { destinatarios: selecao } });
  });

  it('atualiza o local previsto em dois órgãos e distingue o anúncio expedido da realização', async () => {
    const biblioteca = await prisma.campo_secretaria.findMany({ where: { igreja_id: igreja } });
    const campo = (codigo: string) => biblioteca.find(c => c.codigo === codigo)!.id;
    const nome = campo('LOCAL_REUNIAO'), numero = campo('ENDERECO_NUMERO'), pauta = campo('PAUTA_REUNIAO');
    const previsto = campo('LOCAL_PREVISTO_REUNIAO'), modalidade = campo('MODALIDADE_REUNIAO');
    const anunciado = campo('OBSERVACOES'), convocada = campo('PAUTA');
    const local = { descritivo: 'Salão antigo', endereco_logradouro: 'Rua A', endereco_numero: '10',
      extenso_personalizado: 'Rua A', declarativo_personalizado: 'na Rua A' };
    const cadastro = (await http('post', '/secretaria/locais').send({ local, idempotencia: randomUUID() }).expect(201)).body;
    const alterar = (revisao: number, descritivo: string, endereco_numero: string) => http('patch', '/secretaria/locais/' + cadastro.id)
      .send({ revisao, local: { ...local, descritivo, endereco_numero }, idempotencia: randomUUID() }).expect(200);
    const emitir = async (contexto_id: string, ator: string) => {
      const modelos = await seedSecretaria(prisma, igreja, contexto_id, concedente);
      const referencia = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: modelos.CORRESPONDENCIA } });
      const config = configuracaoSchema.parse(referencia.configuracao);
      const camposPagina = (ids: string[]) => ({ ...config.composicao_padrao, corpo: ids.map(id => ({
        tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [{ tipo: 'campo', campo_id: id,
          apresentacao: [pauta, convocada].includes(id) ? 'lista_numerada' : 'individual' }],
      })) });
      const modelo = (await http('post', '/secretaria/modelos').send({ publicar: true, contexto_id, idempotencia: randomUUID(),
        nome: 'Edital da reunião', tipo: 'OUTRO', finalidade: 'CONVOCACAO', configuracao: {
          ...config, vinculo_reuniao: 'OBRIGATORIO', composicao_padrao: camposPagina([nome, numero, pauta, previsto, modalidade]),
        } }).expect(201)).body;
      const dados = { ...await planejamento(contexto_id), restrito: false, modalidade: 'REGULAR', data, local: local.descritivo,
        ...(contexto_id === conselho && { situacao: 'AGENDADA' }), horario_previsto: '15:00',
        competencia: 'Reunião', universo_informado: 0, quorum_minimo: 0, quorum_conferido: false,
        fundamento_quorum: 'Cadastro', resultado: '', participantes: [], pauta: 'Orçamento' };
      const reuniao = (await http('post', '/secretaria/reunioes').send({ contexto_id, local_id: cadastro.id, dados, idempotencia: randomUUID() }).expect(201)).body;
      const versao = { modelo_versao_id: modelo.versao_id, reuniao_id: reuniao.id, assunto: 'Edital de teste', data_documento: data,
        conteudo: { teor: '', composicao: camposPagina([nome, numero, pauta, previsto, modalidade]), campos: {}, anexos: [], arrolados: [{ pessoa_id: pessoa, papeis: ['SECRETARIO'], assina: true,
          obrigatorio: true, responsavel: true, fundamento: 'Designação' }] } };
      const preparacao = await http('post', '/secretaria/contextos/' + contexto_id + '/previa-fontes', ator)
        .send({ versao, restrito: false, acao: 'criar' }).expect(201);
      expect(preparacao.body.valores[numero].valor).toBe('10');
      expect(preparacao.body.valores[previsto]).toMatchObject({ valor: 'Salão antigo', origem: { origem_local: 'cadastro_previsto' } });
      expect(preparacao.body.valores[modalidade]).toMatchObject({ valor: 'Presencial', origem: { cadastro: 'reuniao', registro_id: reuniao.id } });
      const doc = (await http('post', '/secretaria/documentos', ator).send({ contexto_id, restrito: false, idempotencia: randomUUID(), versao }).expect(201)).body;
      return { url: '/secretaria/documentos/' + doc.id, doc, reuniao, modelo, modelos, versao, camposPagina, ator, dados };
    };
    const conselhoEdital = await emitir(conselho, 'gestor'), juntaEdital = await emitir(junta, 'secretario');
    const { url, versao, reuniao, modelo, modelos, camposPagina } = conselhoEdital;
    const comando = (revisao: number) => ({ revisao, idempotencia: randomUUID(), autoridade: 'Conselho', evidencia: 'Conferência' });
    const modoOriginal = process.env.SECRETARIA_CAMPOS_DINAMICOS_ESCRITA;
    const restaurarModo = () => {
      if (modoOriginal === undefined) delete process.env.SECRETARIA_CAMPOS_DINAMICOS_ESCRITA;
      else process.env.SECRETARIA_CAMPOS_DINAMICOS_ESCRITA = modoOriginal;
    };
    try {
      process.env.SECRETARIA_CAMPOS_DINAMICOS_ESCRITA = 'pausada';
      await http('post', url + '/encaminhar').send(comando(1)).expect(503);
      await http('post', url + '/rascunhos').send({ revisao: 1 }).expect(503);
      process.env.SECRETARIA_CAMPOS_DINAMICOS_ESCRITA = conselho;
      await http('patch', juntaEdital.url, juntaEdital.ator)
        .send({ revisao: 1, idempotencia: randomUUID(), versao: juntaEdital.versao }).expect(503);
      await http('post', url + '/previa-fontes').send({ revisao: 1, versao }).expect(201);
      const trabalho = await http('post', url + '/rascunhos').send({ revisao: 1 }).expect(201);
      expect(trabalho.body.id).toBeTruthy();
      expect((await http('get', url).expect(200)).body.revisao).toBe(1);
    } finally {
      restaurarModo();
    }
    // Só muda uma parte estruturada. As duas formas personalizadas permanecem idênticas.
    await alterar(1, local.descritivo, '12');
    await http('post', url + '/encaminhar').send(comando(1)).expect(409);
    for (const edital of [conselhoEdital, juntaEdital]) {
      const previa = (await http('post', edital.url + '/previa-fontes', edital.ator).send({ revisao: 1, versao: edital.versao }).expect(201)).body;
      expect(previa.valores[numero]).toMatchObject({ valor: '12', origem: { cadastro: 'local_reuniao', registro_id: cadastro.id, origem_local: 'cadastro_previsto' } });
      const ficha = (await http('get', '/secretaria/reunioes/' + edital.reuniao.id).expect(200)).body;
      expect(ficha.local_retrato.endereco_numero).toBe('10');
      expect(ficha.local_da_sessao).toBeNull();
      await http('patch', edital.url, edital.ator).send({ revisao: 1, idempotencia: randomUUID(),
        versao: { ...edital.versao, atualizar_fontes: previa.assinatura } }).expect(200);
    }
    await http('post', url + '/encaminhar').send(comando(2)).expect(201);
    const previaDecisao = (await http('post', url + '/conferencia').send({ revisao: 3, acao: 'aprovar' }).expect(201)).body;
    const comandos = [comando(3), comando(3)].map(c => ({ ...c, modalidade: 'FISICA', conferencia: previaDecisao.conferencia }));
    const aprovar = (dados: typeof comandos[number]) => http('post', url + '/aprovar').send(dados);
    await alterar(2, local.descritivo, '13');
    await aprovar(comandos[0]).expect(409);
    expect((await http('get', url).expect(200)).body.estado).toBe('EM_EDICAO');
    await alterar(3, local.descritivo, '12');
    const concorrentes = await Promise.all(comandos.map(aprovar));
    expect(concorrentes.map(r => r.status).sort()).toEqual([201, 409]);
    const vencedor = concorrentes.findIndex(r => r.status === 201);
    expect((await aprovar(comandos[vencedor]).expect(201)).body).toEqual(concorrentes[vencedor].body);
    const aprovado = (await http('get', url).expect(200)).body;
    try {
      process.env.SECRETARIA_CAMPOS_DINAMICOS_ESCRITA = 'pausada';
      await expedirFisicamente(aprovado.id, aprovado.revisao, aprovado.versoes[0]);
    } finally {
      restaurarModo();
    }
    const expedido = (await http('get', url).expect(200)).body;
    expect(expedido.estado).toBe('EXPEDIDO');
    const origem = expedido.versoes[0];
    const baixarEdital = async () => (await http('get', url + '/assinaturas/' + origem.id + '/arquivos/final').expect(200)).body as Buffer;
    const pdfExpedido = await baixarEdital();
    const textoExpedido = spawnSync('pdftotext', ['-layout', '-', '-'], { input: pdfExpedido, encoding: 'utf8' });
    expect(textoExpedido.stdout).toContain('Salão antigo');
    await alterar(4, 'Nova sede', '99');
    const reuniaoUrl = '/secretaria/reunioes/' + reuniao.id;
    expect((await http('get', reuniaoUrl).expect(200)).body.convocacoes[0].agendamento_alterado).toBe(true);
    const dados = { ...conselhoEdital.dados, situacao: 'EM_ANDAMENTO', pauta: 'Prestação de contas', local_efetivo: 'Videoconferência', formato: 'Híbrida' };
    const itens_pauta = [{ descricao: dados.pauta, proponente_id: null }];
    await http('patch', reuniaoUrl).send({ revisao: 1, idempotencia: randomUUID(), local_id: cadastro.id, local_efetivo_id: null, dados: { ...dados, itens_pauta } }).expect(200);
    const baseAta = await prisma.modelo_documento_versao.findUniqueOrThrow({ where: { id: modelos.ATA_REUNIAO } });
    const ata = (await http('post', '/secretaria/modelos').send({ publicar: true, contexto_id: conselho, idempotencia: randomUUID(),
      nome: 'Ata com local anunciado e efetivo', tipo: 'ATA', finalidade: 'ATA_REUNIAO', configuracao: {
        ...configuracaoSchema.parse(baseAta.configuracao), composicao_padrao: camposPagina([anunciado, nome, numero, convocada, pauta, previsto, modalidade]),
        antecedentes: [{ modelo_id: modelo.id, campos: { [anunciado]: nome, [convocada]: pauta } }],
      } }).expect(201)).body;
    const versaoAta = { ...versao, modelo_versao_id: ata.versao_id, motivador_id: origem.id,
      conteudo: { ...versao.conteudo, composicao: camposPagina([anunciado, nome, numero, convocada, pauta, previsto, modalidade]) } };
    const minuta = (await http('post', '/secretaria/documentos').send({ contexto_id: conselho, restrito: false,
      idempotencia: randomUUID(), versao: versaoAta }).expect(201)).body;
    const valores = (await http('get', '/secretaria/documentos/' + minuta.id).expect(200)).body.versoes[0].conteudo.valores;
    expect(valores[anunciado]).toMatchObject({ valor: 'Salão antigo', origem: { tipo: 'documento_anterior', versao_id: origem.id } });
    expect(valores[nome]).toMatchObject({ valor: 'Videoconferência', origem: { origem_local: 'texto_efetivo' } });
    expect(valores[previsto]).toMatchObject({ valor: 'Nova sede', origem: { origem_local: 'cadastro_previsto', registro_id: cadastro.id } });
    expect(valores[modalidade].valor).toBe('Híbrida');
    expect(origem.conteudo.valores[modalidade].valor).toBe('Presencial');
    expect(valores[numero].valor).toBeNull();
    expect(valores[convocada].valor).toEqual(['Orçamento']);
    expect(valores[pauta].valor).toEqual(['Prestação de contas']);
    const outroLocal = { descritivo: 'Auditório', endereco_logradouro: 'Rua B', endereco_numero: '42' };
    const fisico = (await http('post', '/secretaria/locais').send({ local: outroLocal, idempotencia: randomUUID() }).expect(201)).body;
    await http('patch', reuniaoUrl).send({ revisao: 2, idempotencia: randomUUID(), local_id: cadastro.id,
      local_efetivo_id: fisico.id, dados: { ...dados, itens_pauta } }).expect(200);
    await http('patch', '/secretaria/locais/' + fisico.id).send({ revisao: 1, idempotencia: randomUUID(),
      local: { ...outroLocal, endereco_numero: '48' } }).expect(200);
    const previaAta = async (localDeclarado?: string) => (await http('post', '/secretaria/documentos/' + minuta.id + '/previa-fontes')
      .send({ revisao: 1, versao: { ...versaoAta, conteudo: { ...versaoAta.conteudo,
        ...(localDeclarado && { efetivos: { local: localDeclarado } }) } } }).expect(201)).body.valores;
    const presencial = await previaAta();
    expect(presencial[anunciado]).toMatchObject({ valor: 'Salão antigo', origem: { versao_id: origem.id } });
    expect(presencial[nome]).toMatchObject({ valor: 'Auditório', origem: { origem_local: 'registro_efetivo' } });
    expect(presencial[numero].valor).toBe('42');
    const remoto = await previaAta('Sala virtual');
    expect(remoto[nome].valor).toBe('Sala virtual');
    expect(remoto[numero].valor).toBeNull();
    expect((await http('get', url).expect(200)).body.versoes[0].conteudo).toEqual(origem.conteudo);
    expect(sha256(await baixarEdital())).toBe(sha256(pdfExpedido));
    const atual = await http('post', juntaEdital.url + '/previa-fontes', 'secretario').send({ revisao: 2, versao: juntaEdital.versao }).expect(201);
    expect(atual.body.valores[nome].valor).toBe('Nova sede');
    expect(atual.body.valores[numero].valor).toBe('99');
  });

  it('vincula uma reunião ordinária do Conselho à ata legada e preserva sua referência', async () => {
    // Conta institucional: cargo vigente de secretário, com perfil COMUM.
    const institucional = await prisma.pessoas.create({ data: { igreja_id: igreja, nome_completo: 'Secretaria institucional',
      sexo: 'MASCULINO', data_nascimento: new Date('1980-01-01') } });
    const conta = await prisma.usuarios.create({ data: { igreja_id: igreja, pessoa_id: institucional.id,
      nome_usuario: 'Secretaria institucional', email_login: randomUUID() + '@example.invalid', senha_hash: 'inutilizavel',
      perfil: 'COMUM', conta_atuacao: true } });
    cookies.set('secretariaInstitucional', 'provisao_session=' + await app.get(SessionService).create(conta.id, igreja, conta.auth_version));
    const oficialSecretario = await prisma.oficial.create({ data: { igreja_id: igreja, pessoa_id: institucional.id, tipo: 'PRESBITERO_REGENTE' } });
    await prisma.eventos_membresia.create({ data: { igreja_id: igreja, pessoa_id: institucional.id, tipo_evento: 'ADMISSAO',
      rol: 'COMUNGANTES', motivacao_evento: 'PROFISSAO_DE_FE', data_evento: dia, referencia_documental: 'Registro de teste' } });
    await prisma.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: oficialSecretario.id, tipo: 'ORDENACAO',
      data_efeito: dia, ordem: 1, autoridade: 'Concílio', evidencia: 'Registro' } });
    await prisma.mandato_oficial.create({ data: { igreja_id: igreja, oficial_id: oficialSecretario.id, data_eleicao: dia,
      data_posse: dia, termino_previsto: new Date('2031-01-09'), autoridade: 'Assembleia', evidencia: 'Ata', avaliacao_eleicao: {} } });
    const orgao = (await prisma.contexto_secretaria.findUniqueOrThrow({ where: { id: conselho } })).orgao_id;
    const cargo = await prisma.cargo_orgao.create({ data: { igreja_id: igreja, orgao_id: orgao,
      codigo: 'SECRETARIO', funcao: 'SECRETARIO', nome: 'Secretário do Conselho' } });
    const ocupacao = await prisma.ocupacao_cargo.create({ data: { igreja_id: igreja, orgao_id: orgao, cargo_id: cargo.id,
      pessoa_id: institucional.id, inicio: dia, termino_previsto: new Date('2031-01-09') } });
    for (const acao of ['VINCULOS_DOCUMENTAIS_CONSULTAR', 'VINCULOS_DOCUMENTAIS_REGISTRAR'] as const)
      await prisma.atribuicao_servico.create({ data: { igreja_id: igreja, usuario_id: conta.id, pessoa_id: institucional.id,
        geracao_vinculo: conta.geracao_vinculo, acao, inicio: dia } });
    const caminho = '/secretaria/atas-legadas';
    const dadosReuniao = {
      ...await planejamento(conselho),
      restrito: false,
      modalidade: 'ORDINARIA',
      data,
      local: 'Templo',
      pauta: 'Deliberação do Conselho',
      competencia: 'Conselho',
      universo_informado: 1,
      quorum_minimo: 1,
      quorum_conferido: true,
      fundamento_quorum: 'Conferido',
      resultado: '',
      participantes: [{ pessoa_id: pessoa, presente: true, papeis: ['SECRETARIO'] }],
    };
    await http('post', '/secretaria/reunioes')
      .send({ contexto_id: assembleia, idempotencia: randomUUID(), dados: dadosReuniao })
      .expect(400);
    const reuniao = await http('post', '/secretaria/reunioes')
      .send({ contexto_id: conselho, idempotencia: randomUUID(), dados: dadosReuniao })
      .expect(201);
    expect(await prisma.reuniao.findUnique({ where: { id: reuniao.body.id } })).toMatchObject({
      contexto_id: conselho, modalidade: 'ORDINARIA', dados: { modalidade: 'ORDINARIA' },
    });
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('Teor do documento historico');
    const bytes = Buffer.from(await pdf.save());
    const upload = async (nome: string) =>
      (await http('post', '/arquivos-privados').attach('file', bytes, nome).expect(201)).body.id as string;
    const arquivo_id = await upload('ata-legada.pdf');
    const livroArquivo = await upload('livro-legado.pdf');
    const extrair = { contexto_id: conselho, arquivo_id };
    await http('post', caminho + '/teor', 'auditor')
      .send(extrair)
      .expect(403);
    if (spawnSync('pdftotext', ['-v']).error) {
      await http('post', caminho + '/teor')
        .send(extrair)
        .expect(503);
    } else {
      const resposta = await http('post', caminho + '/teor')
        .send(extrair)
        .expect(200);
      expect(resposta.body.teor).toBe('Teor do documento historico');
    }
    const entrada = {
      contexto_id: conselho,
      idempotencia: randomUUID(),
      numero_original: '004 bis',
      assunto: 'Ata histórica do Conselho',
      data_documento: data,
      restrito: false,
      reuniao_id: reuniao.body.id,
      reuniao: { data, local: 'Templo', modalidade: 'ORDINARIA', inicio: null, fim: null, pauta: dadosReuniao.pauta },
      teor: 'Teor conferido do documento histórico.',
      pdf: { arquivo_id, nome: 'ata-legada.pdf' },
      arrolados: [{ pessoa_id: pessoa, papeis: ['SECRETARIO'], fundamento: 'Assinatura no original' }],
      resolucoes: [
        {
          ordem: 1,
          assunto: 'Admissão',
          texto_deliberado: 'Receber membro conforme o registro.',
          resultado: 'APROVADA',
          proponentes_pessoas_ids: [pessoa],
        },
      ],
      autoridade: 'Secretaria',
      evidencia: 'Conferido com o acervo',
      conferida: true,
    };
    await http('post', caminho, 'auditor').send(entrada).expect(403);
    await http('post', caminho)
      .send({ ...entrada, contexto_id: assembleia, reuniao_id: null })
      .expect(400);
    await http('post', caminho)
      .send({ ...entrada, conferida: false })
      .expect(400);
    const { id, revisao } = (await http('post', caminho).send(entrada).expect(201)).body;
    expect((await http('post', caminho).send(entrada).expect(201)).body).toEqual({ id, revisao });
    await http('post', caminho)
      .send({
        ...entrada,
        idempotencia: randomUUID(),
        pdf: { arquivo_id: await upload('duplicada.pdf'), nome: 'duplicada.pdf' },
      })
      .expect(409);

    const documento = '/secretaria/documentos/' + id;
    const detalhe = (await http('get', documento).expect(200)).body;
    expect(detalhe).toMatchObject({
      estado: 'LEGADA_CONFERIDA',
      numero: null,
      versoes: [
        {
          modelo_versao_id: null,
          numero_original: entrada.numero_original,
          livro_id: null,
          conteudo: { teor: entrada.teor },
          reuniao_id: reuniao.body.id,
          fonte_congelada: { legado: { reuniao: { local: 'Templo', modalidade: 'ORDINARIA' }, sha256: sha256(bytes) } },
          arrolados: [{ pessoa_id: pessoa, papeis: ['SECRETARIO'] }],
          resolucoes: [{ assunto: 'Admissão', proponentes: [{ arrolado: { pessoa_id: pessoa } }] }],
        },
      ],
    });
    const versao = detalhe.versoes[0].id;
    const temasVersao = documento + '/versoes/' + versao + '/temas';
    const tema = (await http('post', '/secretaria/consultas/deliberacoes/temas', 'secretariaInstitucional')
      .send({ nome: 'Recepção de membros', sinonimos: ['Acolhimento'], revisao: 0, idempotencia: randomUUID() }).expect(201)).body.id;
    const atribuicao = documento + '/versoes/' + versao + '/resolucoes/' + detalhe.versoes[0].resolucoes[0].id + '/temas/' + tema;
    const pedidoTema = { vinculado: true, idempotencia: randomUUID() };
    await http('put', atribuicao, 'secretariaInstitucional').send(pedidoTema).expect(200);
    await http('get', temasVersao, 'secretarioOutra').expect(404);
    const selecao = '/oficiais/indicacoes/selecao-atas';
    const filtros = { tipo: 'CONSELHO', assunto: 'histórica', de: data, ate: data, contexto: conselho,
      pauta: 'liberação', arrolado: 'de teste', pagina: '0' };
    const opcoes = (await http('get', selecao).query(filtros).expect(200)).body;
    expect(opcoes.itens).toEqual([expect.objectContaining({ versao_id: versao, numero_formatado: entrada.numero_original,
      pauta: dadosReuniao.pauta, arrolados: ['Membro de teste'],
      resolucoes: [{ assunto: 'Admissão', texto: 'Receber membro conforme o registro.', resultado: 'APROVADA' }] })]);
    expect(opcoes.itens[0]).not.toHaveProperty('conteudo');
    for (const filtro of [{ tipo: 'ASSEMBLEIA' }, { arrolado: 'ausente' }, { pauta: 'ausente' }, { de: '2025-01-01', ate: '2025-12-31' }]) {
      expect((await http('get', selecao).query({ ...filtros, ...filtro }).expect(200)).body.itens).toEqual([]);
    }
    await http('get', selecao).query({ ...filtros, ate: '2020-01-01' }).expect(400);
    await expect(
      prisma.documento_versao.update({
        where: { id: versao },
        data: { assunto: 'Alteração após conferência' },
      }),
    ).rejects.toThrow('Versão documental congelada é imutável');
    const anexo = documento + '/versoes/' + versao + '/anexos/' + arquivo_id;
    expect((await http('get', anexo + '?visualizacao=original').expect('Content-Type', 'application/pdf').expect(200)).body).toEqual(bytes);
    await http('get', anexo + '?visualizacao=original', 'outra').expect(404);
    await http('get', anexo, 'outra').expect(404);
    const path = ref('MEMBRESIA', evento);
    const busca = await http('get', path + '/atas')
      .query({ numero: '004 bis', data, contexto: conselho })
      .expect(200);
    expect(busca.body.itens).toEqual([expect.objectContaining({ documento_id: id, numero_formatado: '004 bis' })]);

    const { id: livro } = (
      await http('post', '/secretaria/livros/importar')
        .send({
          contexto_id: conselho,
          idempotencia: randomUUID(),
          numero: 3,
          serie: 'ATA_PADRAO',
          capacidade_folhas: 5,
          faces_por_folha: 1,
          fonte_normativa: 'Registro histórico',
          restrito: false,
          arquivo_historico_id: livroArquivo,
          data_historica: data,
          autoridade: 'Secretaria',
          evidencia: 'Livro original digitalizado',
        })
        .expect(201)
    ).body;
    const livros = (
      await http('get', '/secretaria/livros')
        .query({
          contexto: conselho,
          estado: 'ENCERRADO',
          modalidade: 'FISICO_DIGITALIZADO',
          restrito: false,
        })
        .expect(200)
    ).body;
    expect(livros.map((l) => l.id)).toContain(livro);
    await http('post', caminho + '/' + id + '/livro')
      .send({
        idempotencia: randomUUID(),
        revisao,
        livro_id: livro,
        folhas: '2–3',
        autoridade: 'Secretaria',
        evidencia: 'Numeração visível',
      })
      .expect(201);
    expect((await http('get', '/secretaria/livros/' + livro).expect(200)).body).toMatchObject({
      atas_legadas: [{ documento_id: id, folhas_legadas: '2–3' }],
      registros: [],
      manifesto_sha256: null,
    });

    const referenciaLegada = ref('MEMBRESIA', evento);
    const anterior = (await http('get', referenciaLegada).expect(200)).body.itens[0]?.id ?? null;
    await http('post', referenciaLegada).send(ligacao({ documento: id, versao }, anterior)).expect(201);
    const referencia = (await http('get', referenciaLegada).expect(200)).body;
    expect(referencia.situacao).toBe('LEGADA_CONFERIDA');
    expect(referencia.itens[0]).toMatchObject({
      ata_documento_id: id, versao_id: versao, ata: { numero_formatado: '004 bis' },
    });

    const referenciaMandato = ref('MANDATO', mandato, 'POSSE');
    const anteriorMandato = (await http('get', referenciaMandato).expect(200)).body.itens[0]?.id ?? null;
    const refMandato = (await http('post', referenciaMandato).send(ligacao({ documento: id, versao }, anteriorMandato)).expect(201)).body.id;

    const edicao = { idempotencia: randomUUID(), revisao: (await http('get', documento)).body.revisao,
      assunto: 'Ata revisada', numero_original: entrada.numero_original, data_documento: data,
      reuniao_id: reuniao.body.id, reuniao: { ...entrada.reuniao, local: 'Salão', pauta: 'Pauta corrigida' },
      teor: 'Transcrição corrigida.', arrolados: [...entrada.arrolados, { pessoa_id: membro, papeis: ['PRESENTE'] }],
      resolucoes: [{ ...entrada.resolucoes[0], assunto: 'Admissão revisada', proponentes_pessoas_ids: [membro] }],
    };
    const editar = (ator: string, valores = {}) => http('patch', caminho + '/' + id, ator).send({ ...edicao, ...valores });
    await editar('gestor').expect(403);
    await editar('auditor').expect(403);
    await editar('secretarioOutra').expect(404);
    await http('patch', caminho + '/' + ataRestrita.documento, 'secretario').send(edicao).expect(404);
    await http('patch', caminho + '/' + ataConselho.documento, 'secretariaInstitucional')
      .send({ ...edicao, revisao: (await http('get', '/secretaria/documentos/' + ataConselho.documento, 'secretariaInstitucional')).body.revisao }).expect(400);
    await editar('secretariaInstitucional', { pdf: entrada.pdf }).expect(400);
    await editar('secretariaInstitucional', { resolucoes: [{ ...edicao.resolucoes[0], proponentes_pessoas_ids: [randomUUID()] }] }).expect(400);
    // A consulta e a decisão são obrigatórias quando há atos vinculados.
    await editar('secretariaInstitucional').expect(409);
    let modal = (await http('get', documento + '/atos-para-reatribuir', 'secretariaInstitucional').expect(200)).body;
    expect(modal).toHaveLength(2);
    expect(modal.find(a => a.grupo === 'MEMBRESIA')).toMatchObject({ alvo_id: evento, pode_reatribuir: true });
    await http('get', documento + '/atos-para-reatribuir', 'secretarioOutra').expect(404);
    await editar('secretariaInstitucional', { reatribuicao_atos: { vistas: [randomUUID()], selecionadas: [] } }).expect(409);
    // Um vínculo mudado enquanto o modal está aberto invalida a decisão inteira.
    const membroAntes = modal.find(a => a.grupo === 'MEMBRESIA').referencia_id;
    await http('post', referenciaLegada).send(ligacao({ documento: id, versao }, membroAntes)).expect(201);
    await editar('secretariaInstitucional', { reatribuicao_atos: { vistas: modal.map(a => a.referencia_id), selecionadas: [membroAntes] } }).expect(409);
    expect((await http('get', documento).expect(200)).body.versao_atual).toBe(1);
    modal = (await http('get', documento + '/atos-para-reatribuir', 'secretariaInstitucional').expect(200)).body;
    const decisao = { reatribuicao_atos: { vistas: modal.map(a => a.referencia_id), selecionadas: [modal.find(a => a.grupo === 'MEMBRESIA').referencia_id] } };
    const salva = (await editar('secretariaInstitucional', decisao).expect(200)).body;
    expect((await editar('secretariaInstitucional', decisao).expect(200)).body).toEqual(salva);
    await editar('secretariaInstitucional', { idempotencia: randomUUID() }).expect(409);
    const corrigida = (await http('get', documento, 'secretariaInstitucional').expect(200)).body;
    expect((await http('get', temasVersao, 'secretariaInstitucional').expect(200)).body)
      .toMatchObject({ editar: false, vinculos: [{ tema: { id: tema } }] });
    expect((await http('get', documento + '/versoes/' + corrigida.versoes[1].id + '/temas', 'secretariaInstitucional').expect(200)).body)
      .toMatchObject({ editar: true, vinculos: [] });
    await http('put', atribuicao, 'secretariaInstitucional').send(pedidoTema).expect(403);
    expect((await http('get', '/secretaria/consultas/deliberacoes?tema=' + tema, 'secretariaInstitucional').expect(200)).body.total).toBe(0);
    expect(corrigida.versao_atual).toBe(2);
    expect(corrigida.versoes[0]).toMatchObject({ id: versao, conteudo: { teor: entrada.teor } });
    expect(corrigida.versoes[1]).toMatchObject({
      retifica_versao_id: versao, numero_original: entrada.numero_original, assunto: edicao.assunto,
      conteudo: { teor: edicao.teor }, anexos: [{ arquivo_id }], livro_id: livro, folhas_legadas: '2–3',
      fonte_congelada: { legado: { sha256: sha256(bytes), reuniao: { pauta: edicao.reuniao.pauta } } },
      resolucoes: [{ assunto: 'Admissão revisada', proponentes: [{ arrolado: { pessoa_id: membro } }] }],
    });
    expect(corrigida.versoes[1].arrolados).toHaveLength(2);
    expect((await http('get', '/secretaria/reunioes/' + reuniao.body.id, 'secretariaInstitucional').expect(200)).body.dados)
      .toMatchObject({ local: 'Salão', pauta: 'Pauta corrigida' });
    expect((await http('get', '/secretaria/livros/' + livro).expect(200)).body.atas_legadas).toHaveLength(1);
    expect((await http('get', referenciaMandato).expect(200)).body.itens[0]).toMatchObject({ id: refMandato, versao_id: versao, situacao: 'SUPERADA' });
    const transferida = (await http('get', referenciaLegada).expect(200)).body;
    expect(transferida.itens[0].versao_id).toBe(corrigida.versoes[1].id);
    expect(transferida.itens[1].versao_id).toBe(versao);
    expect(transferida.itens[1].situacao).toBe('SUPERADA');
    const novaLista = (await http('get', documento + '/atos-para-reatribuir', 'secretariaInstitucional').expect(200)).body;
    // NÃO cria a versão, mas mantém o ato na referência anterior.
    await editar('secretariaInstitucional', { revisao: salva.revisao, numero_original: '005', idempotencia: randomUUID(),
      reatribuicao_atos: { vistas: novaLista.map(a => a.referencia_id), selecionadas: [] } }).expect(200);
    const mantida = (await http('get', referenciaLegada).expect(200)).body;
    expect(mantida.itens[0].id).toBe(transferida.itens[0].id);
    expect(mantida.situacao).toBe('SUPERADA');

    const contextos = (await http('get', '/secretaria/contextos', 'secretariaInstitucional').expect(200)).body;
    expect(contextos.find(c => c.id === conselho).pode_editar_ata_legada).toBe(true);
    expect(contextos.find(c => c.id === assembleia).pode_editar_ata_legada).toBe(true);
    expect(contextos.find(c => c.id === junta)?.pode_editar_ata_legada ?? false).toBe(false);
    const listaInstitucional = (await http('get', documento + '/atos-para-reatribuir', 'secretariaInstitucional').expect(200)).body;
    const pedidoInstitucional = { revisao: (await http('get', documento).expect(200)).body.revisao, idempotencia: randomUUID(),
      reatribuicao_atos: { vistas: listaInstitucional.map(a => a.referencia_id), selecionadas: listaInstitucional.map(a => a.referencia_id) } };
    await editar('secretariaInstitucional', pedidoInstitucional).expect(200);
    await editar('secretariaInstitucional', pedidoInstitucional).expect(200);
    await prisma.ocupacao_cargo.update({ where: { id: ocupacao.id }, data: { fim: new Date('2026-01-11'), fim_ordem: 1 } });
    const semCargo = (await http('get', '/secretaria/contextos', 'secretariaInstitucional').expect(200)).body;
    expect(semCargo.find(c => c.id === conselho)?.pode_editar_ata_legada ?? false).toBe(false);
    await editar('secretariaInstitucional', pedidoInstitucional).expect(r => expect([403, 404]).toContain(r.status));

  });
});
