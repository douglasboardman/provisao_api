import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { RascunhosService } from '../src/secretaria/rascunhos.service';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfiguracaoModelo } from '../src/secretaria/secretaria.dto';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { usuarios_perfil } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { SessionService } from '../src/auth/session.service';
import { PrivateStorageService } from '../src/private-storage/private-storage.service';
import { ConteudoCabecalhoRodape, conteudoCabecalhoRodapeSchema, paginaDoConjunto } from '../src/secretaria/cabecalhos-rodapes.dto';

const texto = (value: string): ConteudoCabecalhoRodape['cabecalho'] => [
  { tipo: 'paragrafo', alinhamento: 'centro', trechos: [{ tipo: 'texto', texto: value }] },
];
const conteudo = (header = 'Igreja de ensaio', footer = ''): ConteudoCabecalhoRodape => ({
  versao_formato: 2, fonte: 'Noto Serif', tamanho_pt: 12,
  altura_minima_cm: { cabecalho: 2.5, rodape: 0 },
  espacamento_cm: { cabecalho: { superior: 0, inferior: 0.5 }, rodape: { superior: 0, inferior: 0 } },
  cabecalho: texto(header), rodape: footer ? texto(footer) : [],
});

// Sem banco: testa o contrato compartilhado com o futuro composer.
describe('Contrato de conteúdo de cabeçalhos e rodapés', () => {
  it.each(['corpo', 'notas', 'pagina', 'valores', 'definicoes'])('recusa propriedade externa %s', key => {
    expect(conteudoCabecalhoRodapeSchema.safeParse({ ...conteudo(), [key]: {} }).success).toBe(false);
  });
  it('recusa geometria sem espaço útil e referência a nota no cabeçalho', () => {
    expect(conteudoCabecalhoRodapeSchema.safeParse({ ...conteudo(), altura_minima_cm: { cabecalho: 27, rodape: 0 } }).success).toBe(false);
    const c = conteudo(); c.cabecalho = [{ tipo: 'paragrafo', alinhamento: 'centro', trechos: [{ tipo: 'referencia_nota', nota_id: randomUUID() }] }];
    expect(conteudoCabecalhoRodapeSchema.safeParse(c).success).toBe(false);
  });
  it.each(['quebra', 'assinaturas'])('recusa bloco %s nas regiões', tipo => {
    expect(conteudoCabecalhoRodapeSchema.safeParse({ ...conteudo(), rodape: [{ tipo }] }).success).toBe(false);
  });
});

const integration = process.env.CABECALHOS_RODAPES_INTEGRATION === '1' ? describe : describe.skip;
integration('Cabeçalhos e rodapés: HTTP e PostgreSQL real', () => {
  let app: INestApplication, db: PrismaService, igreja: string, outra: string, storageRoot: string;
  let admin: string, externo: string, comum: string, auditor: string, secretario: string, segundo: string, ocupacao: string;
  let conselho: string, assembleia: string, junta: string, contextoExterno: string;
  const cookies = new Map<string, string>();
  const base = '/secretaria/cabecalhos-rodapes';
  const http = (id: string, method: 'get' | 'post' | 'patch', path = '') => request(app.getHttpServer())[method](base + path)
    .set('Cookie', cookies.get(id)!).set('Origin', 'http://localhost:3001').set('X-Provisao-Request', '1');
  const comando = (revisao: number) => ({ idempotencia: randomUUID(), revisao });
  const criar = (overrides: Record<string, unknown> = {}) => ({ idempotencia: randomUUID(), contexto_id: conselho,
    nome: 'Conjunto de ensaio', descricao: '', conteudo: conteudo(), publicar: true, ...overrides });
  const salvar = (revisao: number, c = conteudo(), nome = 'Conjunto de ensaio') => ({ ...comando(revisao), nome, descricao: '', conteudo: c });
  async function conta(perfil: usuarios_perfil, church = igreja, atuacao = false) {
    const pessoa = await db.pessoas.create({ data: { igreja_id: church, nome_completo: 'Pessoa de ensaio', sexo: 'MASCULINO', data_nascimento: new Date('1980-01-01') } });
    const u = await db.usuarios.create({ data: { igreja_id: church, perfil, pessoa_id: pessoa.id, conta_atuacao: atuacao,
      nome_usuario: 'Conta de ensaio', email_login: randomUUID() + '@example.invalid', senha_hash: 'inutilizavel' } });
    cookies.set(u.id, 'provisao_session=' + await app.get(SessionService).create(u.id, church, u.auth_version));
    return u.id;
  }
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== 'postgresql://provisao_cr_test:provisao_cr_test@127.0.0.1:55441/provisao_cr_test?schema=public')
      throw new Error('Use somente o PostgreSQL descartável da entrega 3.');
    storageRoot = await mkdtemp(join(tmpdir(), 'provisao-cr-test-'));
    Object.assign(process.env, { FEATURE_SECRETARIA: 'true', FEATURE_GOVERNANCA: 'true', FEATURE_ORGAOS: 'true',
      FEATURE_SECRETARIA_ASSINATURAS: 'true', FRONTEND_URL: 'http://localhost:3001', PRIVATE_STORAGE_ROOT: storageRoot, SECRETARIA_EDITOR_PAGINA_CONTEXTOS: '*' });
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    await app.init(); db = app.get(PrismaService);
    igreja = (await db.igreja.create({ data: { nome: 'Teste de cabeçalhos', mfa_obrigatorio: false } })).id;
    outra = (await db.igreja.create({ data: { nome: 'Outra igreja', mfa_obrigatorio: false } })).id;
    admin = await conta('ADMINISTRADOR'); externo = await conta('ADMINISTRADOR', outra);
    comum = await conta('COMUM'); auditor = await conta('AUDITOR'); secretario = await conta('COMUM', igreja, true); segundo = await conta('COMUM', igreja, true);
    await db.$executeRaw`SELECT instalar_estrutura_institucional(${igreja})`;
    await db.$executeRaw`SELECT instalar_estrutura_institucional(${outra})`;
    const cs = await db.contexto_secretaria.findMany({ where: { igreja_id: igreja }, include: { orgao: true } });
    conselho = cs.find(c => c.orgao.tipo === 'CONSELHO')!.id;
    assembleia = cs.find(c => c.orgao.tipo === 'ASSEMBLEIA_GERAL')!.id;
    junta = cs.find(c => c.orgao.tipo === 'JUNTA')!.id;
    contextoExterno = (await db.contexto_secretaria.findFirstOrThrow({ where: { igreja_id: outra } })).id;
    async function ocupar(id: string, codigo: string) {
      const u = await db.usuarios.findUniqueOrThrow({ where: { id } }), dia = new Date('2026-01-01');
      const of = await db.oficial.create({ data: { igreja_id: igreja, pessoa_id: u.pessoa_id!, tipo: 'PRESBITERO_REGENTE' } });
      await db.eventos_membresia.create({ data: { igreja_id: igreja, pessoa_id: u.pessoa_id!, tipo_evento: 'ADMISSAO', rol: 'COMUNGANTES', motivacao_evento: 'PROFISSAO_DE_FE', data_evento: dia, referencia_documental: 'Ensaio' } });
      await db.evento_oficial.create({ data: { igreja_id: igreja, oficial_id: of.id, tipo: 'ORDENACAO', data_efeito: dia, ordem: 1, autoridade: 'Concílio', evidencia: 'Ensaio' } });
      await db.mandato_oficial.create({ data: { igreja_id: igreja, oficial_id: of.id, data_eleicao: dia, data_posse: dia, termino_previsto: new Date('2031-01-01'), autoridade: 'Assembleia', evidencia: 'Ensaio', avaliacao_eleicao: {} } });
      const orgao_id = cs.find(c => c.id === conselho)!.orgao_id;
      const cargo = await db.cargo_orgao.findFirstOrThrow({ where: { igreja_id: igreja, orgao_id, codigo } });
      return (await db.ocupacao_cargo.create({ data: { igreja_id: igreja, orgao_id, cargo_id: cargo.id, pessoa_id: u.pessoa_id!, inicio: dia, termino_previsto: new Date('2031-01-01') } })).id;
    }
    ocupacao = await ocupar(secretario, 'SECRETARIO');
    await ocupar(segundo, 'SEGUNDO_SECRETARIO');
  }, 30000);
  afterAll(async () => { await app?.close(); if (storageRoot) await rm(storageRoot, { recursive: true, force: true }); });

  it('exige sessão, CSRF, permissão contextual e igreja correta', async () => {
    await request(app.getHttpServer()).get(base).query({ contexto: conselho }).expect(401);
    await request(app.getHttpServer()).post(base).set('Cookie', cookies.get(admin)!).send(criar()).expect(403);
    for (const id of [comum, auditor]) {
      await http(id, 'get').query({ contexto: conselho }).expect(id === auditor ? 403 : 404);
      await http(id, 'post').send(criar()).expect(id === auditor ? 403 : 404);
    }
    await http(secretario, 'post').send(criar({ contexto_id: junta })).expect(404);
    await http(admin, 'post').send(criar({ contexto_id: contextoExterno })).expect(404);
    const m = (await http(admin, 'post').send(criar()).expect(201)).body;
    await http(externo, 'get', '/' + m.id).query({ contexto: contextoExterno }).expect(404);
    await http(externo, 'get', '/versoes/' + m.versao_id).query({ contexto: contextoExterno }).expect(404);
    await http(externo, 'patch', '/' + m.id + '/rascunho').send(salvar(1)).expect(404);
  });
  it('salva rascunho vazio, bloqueia publicação vazia e permite apenas rodapé', async () => {
    const c = conteudo(''); const m = (await http(admin, 'post').send(criar({ publicar: false, conteudo: c })).expect(201)).body;
    await http(admin, 'post', '/' + m.id + '/publicar').send(salvar(1, c)).expect(400);
    expect((await db.modelo_cabecalho_rodape.findUniqueOrThrow({ where: { id: m.id } })).revisao).toBe(1);
    expect(await db.modelo_cabecalho_rodape_rascunho.count({ where: { modelo_id: m.id } })).toBe(1);
    const v = (await http(admin, 'post', '/' + m.id + '/publicar').send(salvar(1, conteudo('', 'Endereço'))).expect(201)).body;
    expect(v).toMatchObject({ revisao: 2, estado: 'PUBLICADO' });
    const snapshot = (await http(admin, 'get', '/versoes/' + v.versao_id).query({ contexto: conselho }).expect(200)).body;
    expect(snapshot.conteudo.rodape).toEqual(texto('Endereço'));
    expect(snapshot.conteudo.corpo).toBeUndefined();
    await http(admin, 'post').send(criar({ conteudo: { ...conteudo(), corpo: texto('Lorem ipsum') } })).expect(400);
  });
  it('mantém versão publicada durante a edição, conflito de revisão e idempotência', async () => {
    const dados = criar(); const m = (await http(admin, 'post').send(dados).expect(201)).body;
    expect((await http(admin, 'post').send(dados).expect(201)).body).toEqual(m);
    await http(admin, 'post').send({ ...dados, nome: 'Outro conteúdo' }).expect(409);
    await http(admin, 'post', '/' + m.id + '/editar').send(comando(1)).expect(201);
    const resultados = await Promise.all(['Rascunho A', 'Rascunho B'].map(nome => http(admin, 'patch', '/' + m.id + '/rascunho').send(salvar(2, conteudo(nome), nome))));
    expect(resultados.map(r => r.status).sort()).toEqual([200, 409]);
    const uso = (await http(admin, 'get').query({ contexto: conselho }).expect(200)).body.itens.find(i => i.id === m.id);
    expect(uso.nome).toBe(dados.nome); expect(uso.ultima_versao.id).toBe(m.versao_id);
    const v2 = (await http(admin, 'post', '/' + m.id + '/publicar').send(salvar(3, conteudo('Versão 2'))).expect(201)).body;
    expect(v2.versao_id).not.toBe(m.versao_id);
    const v1 = (await http(admin, 'get', '/versoes/' + m.versao_id).query({ contexto: conselho }).expect(200)).body;
    expect(v1.conteudo).toEqual(dados.conteudo);
    expect(await db.modelo_cabecalho_rodape_rascunho.count({ where: { modelo_id: m.id } })).toBe(0);
    await expect(db.modelo_cabecalho_rodape_versao.update({ where: { id: m.versao_id }, data: { nome: 'Mutação' } })).rejects.toThrow();
    await expect(db.modelo_cabecalho_rodape_versao.delete({ where: { id: m.versao_id } })).rejects.toThrow();
  });
  it('compartilha somente publicados; não concede edição; revoga acesso imediatamente', async () => {
    const m = (await http(admin, 'post').send(criar({ contexto_id: junta })).expect(201)).body;
    await http(secretario, 'get', '/' + m.id).query({ contexto: conselho }).expect(404);
    await http(admin, 'patch', '/' + m.id + '/compartilhamento').send({ ...comando(1), contextos_ids: [contextoExterno] }).expect(404);
    await http(admin, 'patch', '/' + m.id + '/compartilhamento').send({ ...comando(1), contextos_ids: [conselho] }).expect(200);
    await http(admin, 'post', '/' + m.id + '/editar').send(comando(2)).expect(201);
    const res = (await http(secretario, 'get', '/' + m.id).query({ contexto: conselho }).expect(200)).body;
    expect(res.rascunho).toBeUndefined(); expect(res.contextos_compartilhados).toBeUndefined();
    await http(secretario, 'get', '/versoes/' + m.versao_id).query({ contexto: conselho }).expect(200);
    await http(secretario, 'patch', '/' + m.id + '/rascunho').send(salvar(3)).expect(404);
    await http(admin, 'patch', '/' + m.id + '/compartilhamento').send({ ...comando(3), contextos_ids: [] }).expect(200);
    await http(secretario, 'get', '/versoes/' + m.versao_id).query({ contexto: conselho }).expect(404);
    const proprio = (await http(secretario, 'post').send(criar()).expect(201)).body;
    await http(secretario, 'patch', '/' + proprio.id + '/compartilhamento').send({ ...comando(1), contextos_ids: [assembleia] }).expect(403);
    const draft = (await http(admin, 'post').send(criar({ contexto_id: junta, publicar: false })).expect(201)).body;
    await http(admin, 'patch', '/' + draft.id + '/compartilhamento').send({ ...comando(1), contextos_ids: [conselho] }).expect(200);
    await http(secretario, 'get', '/' + draft.id).query({ contexto: conselho }).expect(404);
    expect((await http(secretario, 'get').query({ contexto: conselho })).body.itens.some(i => i.id === draft.id)).toBe(false);
  });
  it('dá aos dois secretários a mesma gestão no Conselho e na Assembleia e somente consulta na Junta', async () => {
    const criado = (await http(admin, 'post').send(criar({ contexto_id: junta })).expect(201)).body;
    const rascunho = (await http(admin, 'post').send(criar({ contexto_id: junta, publicar: false })).expect(201)).body;
    const chamar = (id: string, url: string) => request(app.getHttpServer()).get(url).set('Cookie', cookies.get(id)!);
    const criarAta = (restrito: boolean) => db.$transaction(async tx => {
      const doc = await tx.documento.create({ data: { igreja_id: igreja, contexto_id: junta, tipo: 'ATA', perfil: 'ATA_LEGADA', estado: 'LEGADA_CONFERIDA', restrito } });
      const v = await tx.documento_versao.create({ data: { igreja_id: igreja, contexto_id: junta, documento_id: doc.id,
        numero: 1, assunto: 'Ata de teste', data_documento: new Date('2026-02-02'), conteudo: { teor: 'Texto de teste' },
        fonte_congelada: { legado: { autoridade: 'Ensaio' } } } });
      await tx.documento_versao.update({ where: { id: v.id }, data: { congelado_em: new Date() } });
      return doc.id;
    });
    const ata = await criarAta(false), sigilosa = await criarAta(true);
    const minuta = await db.documento.create({ data: { igreja_id: igreja, contexto_id: junta, tipo: 'OUTRO', perfil: 'CARTA' } });
    for (const usuario of [secretario, segundo]) {
      const contextos = (await chamar(usuario, '/secretaria/contextos').expect(200)).body;
      expect(contextos).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: conselho, pode_gerir_modelos: true, pode_editar_ata_legada: true }),
        expect.objectContaining({ id: assembleia, pode_gerir_modelos: true, pode_editar_ata_legada: true }),
        expect.objectContaining({ id: junta, somente_consulta_documental: true, pode_gerir_modelos: false, pode_editar_ata_legada: false, pode_preparar: false }),
      ]));
      for (const contexto_id of [conselho, assembleia]) {
        const modelo = (await http(admin, 'post').send(criar({ contexto_id })).expect(201)).body;
        await http(usuario, 'post', '/' + modelo.id + '/editar').send(comando(1)).expect(201);
      }
      const modelos = (await http(usuario, 'get').query({ contexto: junta, visao: 'gestao' }).expect(200)).body.itens;
      expect(modelos).toEqual(expect.arrayContaining([expect.objectContaining({ id: criado.id, estado: 'PUBLICADO' })]));
      expect(modelos.some(m => m.id === rascunho.id)).toBe(false);
      await http(usuario, 'get', '/versoes/' + criado.versao_id).query({ contexto: junta }).expect(200);
      await http(usuario, 'post', '/' + criado.id + '/editar').send(comando(1)).expect(404);
      await http(usuario, 'get', '/' + rascunho.id).query({ contexto: junta }).expect(404);
      const documentos = (await chamar(usuario, '/secretaria/documentos/consulta').query({ contexto: junta, visao: 'todos' }).expect(200)).body.itens;
      expect(documentos.map(d => d.id).sort()).toEqual([ata, sigilosa].sort());
      await chamar(usuario, '/secretaria/documentos/' + ata).expect(200);
      // Membros do Conselho já têm acesso às atas restritas. A consulta não revela a minuta.
      await chamar(usuario, '/secretaria/documentos/' + sigilosa).expect(200);
      await chamar(usuario, '/secretaria/documentos/' + minuta.id).expect(404);
    }
  });
  it('arquiva sem perder histórico e retira o conjunto do seletor', async () => {
    const m = (await http(admin, 'post').send(criar()).expect(201)).body;
    await http(admin, 'post', '/' + m.id + '/arquivar').send(comando(1)).expect(201);
    expect((await http(admin, 'get').query({ contexto: conselho })).body.itens.some(i => i.id === m.id)).toBe(false);
    expect((await http(admin, 'get').query({ contexto: conselho, visao: 'gestao', arquivados: 'true' })).body.itens.some(i => i.id === m.id)).toBe(true);
    await http(admin, 'get', '/versoes/' + m.versao_id).query({ contexto: conselho }).expect(200);
    await http(admin, 'post', '/' + m.id + '/editar').send(comando(2)).expect(409);
  });
  it('captura definições, recusa campo de outra igreja e campo inativo', async () => {
    const campo = await db.campo_secretaria.create({ data: { igreja_id: igreja, nome: 'Identificação', tipo: 'texto', multiplo: false, origem: 'manual' } });
    const c = conteudo(); c.cabecalho = [{ tipo: 'paragrafo', alinhamento: 'centro', trechos: [{ tipo: 'campo', campo_id: campo.id, apresentacao: 'individual' }] }];
    const m = (await http(admin, 'post').send(criar({ conteudo: c })).expect(201)).body;
    const v = (await http(admin, 'get', '/versoes/' + m.versao_id).query({ contexto: conselho })).body;
    expect(v.definicoes[campo.id]).toMatchObject({ nome: 'Identificação', tipo: 'texto' });
    await db.campo_secretaria.update({ where: { id: campo.id }, data: { ativo: false, nome: 'Renomeado' } });
    await http(admin, 'post').send(criar({ conteudo: c })).expect(400);
    expect((await http(admin, 'get', '/versoes/' + m.versao_id).query({ contexto: conselho })).body.definicoes).toEqual(v.definicoes);
    await db.campo_secretaria.update({ where: { id: campo.id }, data: { ativo: true } });
    await http(externo, 'post').send(criar({ contexto_id: contextoExterno, conteudo: c })).expect(400);
  });
  it('mantém imagens históricas após remover do rascunho; impede acesso e vínculos indevidos', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const file = await db.$transaction(tx => app.get(PrivateStorageService).saveArtifact(tx, { sub: admin, igreja_id: igreja }, randomUUID(), png));
    const c = conteudo(); c.cabecalho = [{ tipo: 'paragrafo', alinhamento: 'centro', trechos: [{
      tipo: 'imagem', arquivo_id: file.id, ocorrencia_id: randomUUID(), descricao: 'Logo', legenda: 'Identidade visual',
      largura_cm: 2, altura_cm: 1, manter_proporcao: true, ajuste: 'ajustar', horizontal: 'direita', vertical: 'topo',
      x_cm: 0.5, y_cm: 0.2, relacao: 'ao_redor', opacidade: 0.75, distancia_texto_cm: 0.1, repeticao: 'primeira',
    }] }];
    await http(admin, 'post').send(criar({ conteudo: { ...c, rodape: c.cabecalho } })).expect(400);
    await http(secretario, 'post').send(criar({ conteudo: c })).expect(400);
    await http(externo, 'post').send(criar({ contexto_id: contextoExterno, conteudo: c })).expect(400);
    const m = (await http(admin, 'post').send(criar({ conteudo: c })).expect(201)).body;
    expect((await http(admin, 'get', '/versoes/' + m.versao_id).query({ contexto: conselho })).body.conteudo).toEqual(c);
    const path = '/versoes/' + m.versao_id + '/imagens/' + file.id;
    const res = await http(secretario, 'get', path).query({ contexto: conselho }).expect(200);
    expect(res.headers['content-type']).toContain('image/png'); expect(res.body).toEqual(png);
    expect(res.headers['cache-control']).toBe('private, no-store');
    await http(externo, 'get', path).query({ contexto: contextoExterno }).expect(404);
    await http(comum, 'get', path).query({ contexto: conselho }).expect(404);
    await http(secretario, 'get', '/versoes/' + m.versao_id + '/imagens/' + randomUUID()).query({ contexto: conselho }).expect(404);
    await http(secretario, 'post', '/' + m.id + '/editar').send(comando(1)).expect(201);
    await http(secretario, 'patch', '/' + m.id + '/rascunho').send(salvar(2, c)).expect(200);
    await http(secretario, 'patch', '/' + m.id + '/rascunho').send(salvar(3)).expect(200);
    await http(secretario, 'get', '/' + m.id + '/rascunho/imagens/' + file.id).expect(404);
    await http(secretario, 'get', path).query({ contexto: conselho }).expect(200);
    await expect(db.imagem_cabecalho_rodape_versao.deleteMany({ where: { versao_id: m.versao_id } })).rejects.toThrow();
    await expect(db.arquivo_privado.delete({ where: { id: file.id } })).rejects.toThrow();
    const foreignFile = await db.$transaction(tx => app.get(PrivateStorageService).saveArtifact(tx, { sub: externo, igreja_id: outra }, randomUUID(), png));
    await expect(db.imagem_cabecalho_rodape_versao.create({ data: { versao_id: m.versao_id, igreja_id: igreja, contexto_id: conselho, arquivo_id: foreignFile.id } })).rejects.toMatchObject({ code: 'P2003' });
    await expect(db.modelo_cabecalho_rodape_versao.create({ data: { modelo_id: m.id, igreja_id: outra, contexto_id: contextoExterno, numero: 2, nome: 'Vínculo indevido', descricao: '', conteudo: c, definicoes: {}, criado_por_id: externo } })).rejects.toMatchObject({ code: 'P2003' });
  });
  const destino = (): ConfiguracaoModelo => ({ perfil: 'CARTA', contexto: 'ORGAO', tipos_orgao: ['CONSELHO'], constituicoes: ['OFICIAL'],
    motivador: 'NAO_PERMITE', resolucoes: 'NAO_PERMITE', registro_livro: false, vinculo_reuniao: 'NAO_PERMITE',
    campos_obrigatorios: [], papeis_obrigatorios: [], cargos_obrigatorios: [], atuacao: { criar: [], preparar: [], assinar: [] },
    composicao_padrao: { ...paginaDoConjunto(conteudo()), cabecalho: [], rodape: [], corpo: texto('Corpo preservado') } });
  const doc = (id: string, method: 'post' | 'patch' | 'get', path = '') => request(app.getHttpServer())[method]('/secretaria/modelos' + path)
    .set('Cookie', cookies.get(id)!).set('Origin', 'http://localhost:3001').set('X-Provisao-Request', '1');
  const novoDocumento = (configuracao: ConfiguracaoModelo) => ({ idempotencia: randomUUID(), contexto_id: conselho, nome: 'Documento de ensaio', tipo: 'OUTRO', finalidade: 'CARTA', publicar: false, configuracao });
  it('prepara atomicamente, regenera imagens e mantém a cópia após revogar compartilhamento', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const file = await db.$transaction(tx => app.get(PrivateStorageService).saveArtifact(tx, { sub: admin, igreja_id: igreja }, randomUUID(), png));
    const c = conteudo(); const ocorrencia = randomUUID();
    c.cabecalho = [{ tipo: 'paragrafo', alinhamento: 'centro', trechos: [{ tipo: 'imagem', arquivo_id: file.id, ocorrencia_id: ocorrencia,
      descricao: 'Logo', largura_cm: 2, altura_cm: 1, manter_proporcao: true, ajuste: 'ajustar', horizontal: 'direita', vertical: 'topo',
      x_cm: 0, y_cm: 0, relacao: 'ao_redor', opacidade: 0.75, distancia_texto_cm: 0.1, repeticao: 'primeira' }] }];
    const fonte = (await http(admin, 'post').send(criar({ contexto_id: junta, conteudo: c })).expect(201)).body;
    await http(admin, 'patch', '/' + fonte.id + '/compartilhamento').send({ ...comando(1), contextos_ids: [conselho] }).expect(200);
    const entrada = { contexto_id: conselho, configuracao: destino() };
    const copiar = () => http(secretario, 'post', '/versoes/' + fonte.versao_id + '/aplicar').send(entrada);
    const resposta = (await copiar().expect(201)).body;
    expect(resposta.configuracao.composicao_padrao.corpo).toEqual(entrada.configuracao.composicao_padrao!.corpo);
    expect(resposta.configuracao.composicao_padrao.cabecalho[0].trechos[0]).toMatchObject({ ...c.cabecalho[0]['trechos'][0], ocorrencia_id: expect.any(String) });
    expect(resposta.configuracao.composicao_padrao.cabecalho[0].trechos[0].ocorrencia_id).not.toBe(ocorrencia);
    expect(resposta.arquivos).toEqual([file.id]);
    expect(await db.aplicacao_cabecalho_rodape.count({ where: { versao_id: fonte.versao_id } })).toBe(0);
    const aplicado = resposta.configuracao;
    const salvo = (await doc(secretario, 'post').send(novoDocumento(aplicado)).expect(201)).body;
    expect(await db.imagem_modelo_rascunho.count({ where: { modelo_id: salvo.id, arquivo_id: file.id } })).toBe(1);
    await http(admin, 'patch', '/' + fonte.id + '/compartilhamento').send({ ...comando(2), contextos_ids: [] }).expect(200);
    await copiar().expect(404);
    await doc(secretario, 'get', '/' + salvo.id + '/rascunho/imagens/' + file.id).expect(200);
    await doc(externo, 'get', '/' + salvo.id + '/rascunho/imagens/' + file.id).expect(404);
    const gravar = (configuracao: ConfiguracaoModelo, revisao: number) => doc(secretario, 'patch', '/' + salvo.id + '/rascunho').send({ ...comando(revisao), tipo: 'OUTRO', finalidade: 'CARTA', configuracao });
    await gravar({ ...aplicado, composicao_padrao: { ...aplicado.composicao_padrao, cabecalho: texto('Personalizado') } }, 1).expect(200);
    // Restaurar uma aplicação já salva não depende mais do acesso à origem.
    await gravar(aplicado, 2).expect(200);
    await doc(secretario, 'post').send(novoDocumento(aplicado)).expect(404);
    await expect(db.aplicacao_cabecalho_rodape.deleteMany({ where: { modelo_id: salvo.id } })).rejects.toThrow();
    const publicar = { ...aplicado, atuacao: { criar: ['PRESIDENCIA_CONSELHO'], preparar: [], assinar: [] } };
    const publicado = (await doc(secretario, 'post', '/' + salvo.id + '/publicar').send({ ...comando(3), tipo: 'OUTRO', finalidade: 'CARTA', configuracao: publicar }).expect(201)).body;
    expect(await db.imagem_modelo_rascunho.count({ where: { modelo_id: salvo.id } })).toBe(0);
    expect(await db.imagem_modelo_documento.count({ where: { versao_id: publicado.versao_id, arquivo_id: file.id } })).toBe(1);
    await doc(secretario, 'get', '/versoes/' + publicado.versao_id + '/imagens/' + file.id).expect(200);
  });
  it('revalida a origem no primeiro save; não altera destino nem registra recibo após arquivamento', async () => {
    const fonte = (await http(admin, 'post').send(criar()).expect(201)).body;
    const config = (await http(admin, 'post', '/versoes/' + fonte.versao_id + '/aplicar').send({ contexto_id: conselho, configuracao: destino() }).expect(201)).body.configuracao;
    const quantidade = await db.modelo_documento.count();
    await http(admin, 'post', '/' + fonte.id + '/arquivar').send(comando(1)).expect(201);
    await doc(admin, 'post').send(novoDocumento(config)).expect(404);
    expect(await db.modelo_documento.count()).toBe(quantidade);
    expect(await db.aplicacao_cabecalho_rodape.count({ where: { aplicacao_id: config.origem_visual.aplicacao_id } })).toBe(0);
  });
  it('recusa aplicação por outra igreja e incompatibilidade de campos; aceita versão explicitamente escolhida', async () => {
    const campo = await db.campo_secretaria.create({ data: { igreja_id: igreja, nome: 'Campo visual', tipo: 'texto', multiplo: false, origem: 'manual' } });
    const c = conteudo(); c.cabecalho = [{ tipo: 'paragrafo', alinhamento: 'centro', trechos: [{ tipo: 'campo', campo_id: campo.id, apresentacao: 'individual' }] }];
    const fonte = (await http(admin, 'post').send(criar({ conteudo: c })).expect(201)).body;
    const path = '/versoes/' + fonte.versao_id + '/aplicar';
    await http(externo, 'post', path).send({ contexto_id: contextoExterno, configuracao: destino() }).expect(404);
    await http(auditor, 'post', path).send({ contexto_id: conselho, configuracao: destino() }).expect(403);
    await http(admin, 'post', '/' + fonte.id + '/editar').send(comando(1)).expect(201);
    await http(admin, 'post', '/' + fonte.id + '/publicar').send(salvar(2, conteudo('Nova versão'))).expect(201);
    const copia = (await http(admin, 'post', path).send({ contexto_id: conselho, configuracao: destino() }).expect(201)).body.configuracao;
    expect(copia.origem_visual.numero).toBe(1); expect(copia.definicoes[campo.id].tipo).toBe('texto');
    await db.campo_secretaria.update({ where: { id: campo.id }, data: { tipo: 'numero' } });
    await http(admin, 'post', path).send({ contexto_id: conselho, configuracao: destino() }).expect(400);
    await doc(admin, 'post').send(novoDocumento(copia)).expect(400);
    await db.campo_secretaria.update({ where: { id: campo.id }, data: { tipo: 'texto', ativo: false } });
    await http(admin, 'post', path).send({ contexto_id: conselho, configuracao: destino() }).expect(400);
  });
  it('recusa geometria incompatível e mantém modelos comuns sem origem visual', async () => {
    const fonte = (await http(admin, 'post').send(criar({ conteudo: { ...conteudo(), altura_minima_cm: { cabecalho: 12, rodape: 0 } } })).expect(201)).body;
    const config = destino(); if (config.composicao_padrao?.versao_formato !== 2) throw new Error('Formato de teste'); config.composicao_padrao.pagina.altura_minima_cm = { cabecalho: 0, rodape: 0 }; config.composicao_padrao!.pagina.margens_cm.superior = 17;
    await http(admin, 'post', '/versoes/' + fonte.versao_id + '/aplicar').send({ contexto_id: conselho, configuracao: config }).expect(400);
    const comum = (await doc(admin, 'post').send(novoDocumento(destino())).expect(201)).body;
    expect(await db.aplicacao_cabecalho_rodape.count({ where: { modelo_id: comum.id } })).toBe(0);
  });
  it('serializa aplicações concorrentes no destino e repete o save sem duplicar recibos', async () => {
    const fontes = await Promise.all(['Identidade A', 'Identidade B'].map(nome => http(admin, 'post').send(criar({ conteudo: conteudo(nome) })).expect(201)));
    const alvo = (await doc(secretario, 'post').send(novoDocumento(destino())).expect(201)).body;
    const configs = await Promise.all(fontes.map(f => http(secretario, 'post', '/versoes/' + f.body.versao_id + '/aplicar')
      .send({ contexto_id: conselho, modelo_id: alvo.id, configuracao: destino() }).expect(201)));
    const entradas = configs.map(c => ({ ...comando(1), tipo: 'OUTRO', finalidade: 'CARTA', configuracao: c.body.configuracao }));
    const respostas = await Promise.all(entradas.map(e => doc(secretario, 'patch', '/' + alvo.id + '/rascunho').send(e)));
    expect(respostas.map(r => r.status).sort()).toEqual([200, 409]);
    const vencedor = respostas.findIndex(r => r.status === 200);
    expect((await doc(secretario, 'patch', '/' + alvo.id + '/rascunho').send(entradas[vencedor]).expect(200)).body).toEqual(respostas[vencedor].body);
    const recibos = await db.aplicacao_cabecalho_rodape.findMany({ where: { modelo_id: alvo.id } });
    expect(recibos).toHaveLength(1);
    expect(recibos[0].versao_id).toBe(fontes[vencedor].body.versao_id);
    expect((await db.modelo_documento.findUniqueOrThrow({ where: { id: alvo.id } })).revisao).toBe(2);
    const rascunho = await db.modelo_documento_rascunho.findUniqueOrThrow({ where: { modelo_id: alvo.id } });
    expect(rascunho.configuracao).toMatchObject({ origem_visual: entradas[vencedor].configuracao.origem_visual });
  });
  it('cria documento da cópia arquivada, aprova e renderiza matriz com imagem própria e fonte congelada', async () => {
    const api = (user: string, method: 'post' | 'get', path: string) => request(app.getHttpServer())[method]('/secretaria/' + path)
      .set('Cookie', cookies.get(user)!).set('Origin', 'http://localhost:3001').set('X-Provisao-Request', '1');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const file = await db.$transaction(tx => app.get(PrivateStorageService).saveArtifact(tx, { sub: admin, igreja_id: igreja }, randomUUID(), png));
    const c = conteudo('Identidade preservada', 'Rodapé da cópia');
    c.cabecalho = [{ tipo: 'paragrafo', alinhamento: 'esquerda', trechos: [{ tipo: 'texto', texto: 'Identidade preservada' },
      { tipo: 'imagem', arquivo_id: file.id, ocorrencia_id: randomUUID(), descricao: 'Logo', largura_cm: 2, altura_cm: 1,
        manter_proporcao: true, ajuste: 'ajustar', horizontal: 'direita', vertical: 'topo', x_cm: 0, y_cm: 0,
        relacao: 'ao_redor', opacidade: 1, distancia_texto_cm: 0.1, repeticao: 'primeira' }] }];
    const fonte = (await http(admin, 'post').send(criar({ conteudo: c })).expect(201)).body;
    const configuracao = (await http(secretario, 'post', '/versoes/' + fonte.versao_id + '/aplicar')
      .send({ contexto_id: conselho, configuracao: destino() }).expect(201)).body.configuracao;
    const cargo = (await db.ocupacao_cargo.findUniqueOrThrow({ where: { id: ocupacao } })).cargo_id;
    configuracao.atuacao = { criar: [cargo], preparar: [cargo], assinar: [] };
    configuracao.composicao_padrao.corpo = [...texto('Primeira folha'), { tipo: 'quebra' }, ...texto('Segunda folha')];
    const modelo = (await doc(secretario, 'post').send({ ...novoDocumento(configuracao), publicar: true }).expect(201)).body;
    await http(admin, 'post', '/' + fonte.id + '/editar').send(comando(1)).expect(201);
    await http(admin, 'post', '/' + fonte.id + '/publicar').send(salvar(2, conteudo('Identidade nova'))).expect(201);
    await http(admin, 'post', '/' + fonte.id + '/arquivar').send(comando(3)).expect(201);
    const pessoa = (await db.usuarios.findUniqueOrThrow({ where: { id: secretario } })).pessoa_id!;
    const documento = (await api(secretario, 'post', 'documentos').send({ idempotencia: randomUUID(), contexto_id: conselho, restrito: false,
      versao: { modelo_versao_id: modelo.versao_id, reuniao_id: null, motivador_id: null, assunto: 'Emissão de ensaio', data_documento: '2026-11-28',
        conteudo: { teor: '', campos: {}, anexos: [], arrolados: [{ pessoa_id: pessoa, papeis: ['SECRETARIO'], cargo_id: cargo, cargos_ids: [],
          assina: true, obrigatorio: true, responsavel: true, fundamento: 'Conferência de homologação' }] } } }).expect(r => { if (r.status !== 201) throw Error(JSON.stringify(r.body)); }).expect(201)).body;
    const caminho = 'documentos/' + documento.id;
    let d = (await api(secretario, 'get', caminho).expect(200)).body;
    expect(d.versoes[0].conteudo.composicao.cabecalho).toEqual(configuracao.composicao_padrao.cabecalho);
    await api(secretario, 'post', caminho + '/encaminhar').send({ ...comando(d.revisao), autoridade: 'Conselho de ensaio', evidencia: 'Conferência de homologação' }).expect(r => { if (r.status !== 201) throw Error(JSON.stringify(r.body)); }).expect(201);
    d = (await api(secretario, 'get', caminho).expect(200)).body;
    await api(secretario, 'post', caminho + '/aprovar').send({ ...comando(d.revisao), autoridade: 'Conselho de ensaio', evidencia: 'Conferência de homologação', modalidade: 'FISICA' }).expect(403);
    // Competência explícita apenas no banco descartável; o espelho não recebe privilégios.
    await api(admin, 'post', 'competencias').send({ idempotencia: randomUUID(), contexto_id: conselho, usuario_id: comum,
      inicio: '2026-01-01', pode_aprovar: true, pode_deliberar: false, pode_consultar_restritos: false, autoridade: 'Ensaio descartável', evidencia: 'Conferência de matriz' }).expect(201);
    const prova = (await api(comum, 'post', caminho + '/conferencia').send({ revisao: d.revisao, acao: 'aprovar' }).expect(201)).body.conferencia;
    await api(comum, 'post', caminho + '/aprovar').send({ conferencia: prova, ...comando(d.revisao), autoridade: 'Conselho de ensaio', evidencia: 'Conferência de homologação', modalidade: 'FISICA' }).expect(r => { if (r.status !== 201) throw Error(JSON.stringify(r.body)); }).expect(201);
    d = (await api(secretario, 'get', caminho).expect(200)).body;
    expect(d.estado).toBe('APROVADO');
    const congelada = d.versoes[0].fonte_congelada;
    const jobs = (await api(secretario, 'get', caminho + '/artefatos').expect(200)).body;
    expect(jobs).toHaveLength(1); expect(jobs[0].finalidade).toBe('MATRIZ_APROVADA');
    await app.get(RascunhosService).executarUm();
    const job = await db.trabalho_renderizacao.findUniqueOrThrow({ where: { id: jobs[0].id } });
    expect(job.estado).toBe('CONCLUIDO');
    const pdf = (await api(secretario, 'get', caminho + '/artefatos/' + job.id + '/arquivo').expect(200)).body as Buffer;
    const folhas = execFileSync('pdftotext', ['-layout', '-', '-'], { input: pdf, encoding: 'utf8' }).trimEnd().split('\f');
    expect(folhas).toHaveLength(2);
    expect(folhas[0]).toContain('Primeira folha'); expect(folhas[1]).toContain('Segunda folha');
    for (const folha of folhas) { expect(folha).toContain('Identidade preservada'); expect(folha).toContain('Rodapé da cópia'); }
    expect(folhas.join('')).not.toMatch(/Identidade nova|RASCUNHO|Lorem ipsum/);
    const imagens = execFileSync('pdfimages', ['-list', '-'], { input: pdf, encoding: 'utf8' }).split('\n').filter(l => /^\s*\d+\s+\d+\s+image\s/.test(l));
    expect(imagens).toHaveLength(1);
    const metadados = await db.arquivo_privado.findUniqueOrThrow({ where: { id: job.arquivo_id! } });
    expect(createHash('sha256').update(pdf).digest('hex')).toBe(metadados.sha256);
    expect((await api(secretario, 'get', caminho).expect(200)).body.versoes[0].fonte_congelada).toEqual(congelada);
    await api(externo, 'get', caminho + '/artefatos/' + job.id + '/arquivo').expect(404);
  }, 60000);
  it('revalida cargo revogado antes de replay de idempotência', async () => {
    const dados = criar(); const m = (await http(secretario, 'post').send(dados).expect(201)).body;
    await db.ocupacao_cargo.update({ where: { id: ocupacao }, data: { fim: new Date('2026-02-01'), fim_ordem: 1 } });
    await http(secretario, 'post').send(dados).expect(404);
    await http(secretario, 'get', '/' + m.id).query({ contexto: conselho }).expect(404);
    expect(await db.modelo_cabecalho_rodape.count({ where: { id: m.id } })).toBe(1);
  });
});
