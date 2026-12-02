import { randomUUID } from 'node:crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { AtuacaoModeloService } from '../src/secretaria/atuacao-modelo.service';
import { ComposicaoService } from '../src/orgaos/composicao.service';
import { SecretariaBaseService, AtorSecretaria } from '../src/secretaria/secretaria-base.service';
import { SecretariaCadastrosService } from '../src/secretaria/secretaria-cadastros.service';
import { DocumentosService } from '../src/secretaria/documentos.service';
import { ReferenciasAtaService } from '../src/secretaria/referencias-ata.service';
import { RascunhosService } from '../src/secretaria/rascunhos.service';
import { PrivateStorageService } from '../src/private-storage/private-storage.service';
import { LivrosService } from '../src/secretaria/livros.service';
import { CabecalhosRodapesService } from '../src/secretaria/cabecalhos-rodapes.service';

const integration = process.env.E00_INTEGRATION === '1' ? describe : describe.skip;
integration('Documentos relacionados à reunião (PostgreSQL descartável)', () => {
  let db: PrismaClient;
  let documentos: DocumentosService;
  let ator: AtorSecretaria;
  let contexto: string, outroContexto: string, reuniao: string, outra: string, cruzada: string, restrita: string;
  let ata: string, convocacao: string, outroDocumento: string;

  beforeAll(async () => {
    if (!/^\/provisao_teste_reunioes_[a-z0-9_]+$/.test(new URL(process.env.DATABASE_URL!).pathname))
      throw new Error('Exige banco descartável provisao_teste_reunioes_*.');
    db = new PrismaClient();
    const igreja = await db.igreja.create({ data: { nome: 'Documentos de reuniões de teste' } });
    const u = await db.usuarios.create({
      data: {
        igreja_id: igreja.id,
        nome_usuario: 'Admin teste',
        email_login: 'admin@example.invalid',
        senha_hash: 'inutilizavel',
        perfil: 'ADMINISTRADOR',
      },
    });
    ator = { sub: u.id, igreja_id: igreja.id, perfil: 'ADMINISTRADOR' };
    async function criarContexto(nome: string) {
      const o = await db.orgao_interno.create({
        data: {
          igreja_id: igreja.id,
          nome,
          tipo: nome === 'AG' ? 'ASSEMBLEIA_GERAL' : 'JUNTA',
          constituicao: 'OFICIAL',
          finalidade: 'Teste',
          criador_id: u.id,
          data_criacao: new Date('2020-01-01'),
        },
      });
      return (
        await db.contexto_secretaria.create({
          data: {
            igreja_id: igreja.id,
            orgao_id: o.id,
            tipo: nome === 'AG' ? 'ASSEMBLEIA_GERAL' : 'ORGAO',
            nome,
            sigla: nome,
          },
        })
      ).id;
    }
    contexto = await criarContexto('AG');
    outroContexto = await criarContexto('Outra');
    async function encontro(c: string, sigilo = false) {
      return (
        await db.reuniao.create({
          data: {
            igreja_id: igreja.id,
            contexto_id: c,
            data: new Date('2026-01-10'),
            modalidade: c === contexto ? 'AGO' : 'REGULAR',
            restrito: sigilo,
            dados: { data: '2026-01-10', local: 'Templo', pauta: 'Teste', participantes: [] },
          },
        })
      ).id;
    }
    reuniao = await encontro(contexto);
    outra = await encontro(contexto);
    cruzada = await encontro(outroContexto);
    restrita = await encontro(contexto, true);
    async function documento(tipo: 'ATA' | 'OUTRO', assunto: string, r: string, sigilo = false, versao = 1) {
      const d = await db.documento.create({
        data: {
          igreja_id: igreja.id,
          contexto_id: contexto,
          tipo,
          perfil: 'GERAL',
          restrito: sigilo,
          versao_atual: versao,
        },
      });
      const modelo = await db.modelo_documento.create({
        data: { igreja_id: igreja.id, contexto_id: contexto, nome: assunto },
      });
      const mv = await db.modelo_documento_versao.create({
        data: {
          igreja_id: igreja.id,
          contexto_id: contexto,
          modelo_id: modelo.id,
          numero: 1,
          tipo,
          finalidade: tipo === 'ATA' ? 'ATA_AGO' : 'CONVOCACAO',
          configuracao: {},
        },
      });
      await db.documento_versao.create({
        data: {
          modelo_versao_id: mv.id,
          igreja_id: igreja.id,
          contexto_id: contexto,
          documento_id: d.id,
          numero: versao,
          assunto,
          reuniao_id: r,
          data_documento: new Date('2026-01-10'),
          conteudo: {},
        },
      });
      return d.id;
    }
    ata = await documento('ATA', 'Ata vinculada', reuniao);
    convocacao = await documento('OUTRO', 'Convocação vinculada', reuniao);
    outroDocumento = await documento('ATA', 'Ata de outra reunião', outra);
    await documento('ATA', 'Ata restrita', reuniao, true);
    await documento('OUTRO', 'Convocação restrita', reuniao, true);
    const antigo = await documento('OUTRO', 'Versão atual em outra reunião', outra, false, 2);
    const atualAntigo = await db.documento_versao.findFirstOrThrow({ where: { documento_id: antigo, numero: 2 } });
    await db.documento_versao.create({
      data: {
        modelo_versao_id: atualAntigo.modelo_versao_id,
        igreja_id: igreja.id,
        contexto_id: contexto,
        documento_id: antigo,
        numero: 1,
        assunto: 'Vínculo antigo',
        reuniao_id: reuniao,
        data_documento: new Date('2025-01-10'),
        conteudo: {},
      },
    });
    const base = new SecretariaBaseService(
      db as PrismaService,
      new AtuacaoModeloService(new ComposicaoService(db as PrismaService)),
    );
    const cadastros = new SecretariaCadastrosService(base, {} as PrivateStorageService, {} as CabecalhosRodapesService);
    documentos = new DocumentosService(
      {} as ReferenciasAtaService,
      base,
      cadastros,
      {} as RascunhosService,
      {} as PrivateStorageService,
      {} as LivrosService,
    );
  }, 30000);
  afterAll(async () => {
    await db?.$disconnect();
  });
  const consulta = (r = reuniao, c = contexto) =>
    documentos.consultar(ator, { contexto: c, reuniao: r, visao: 'todos' });

  it('lista ata e convocação vinculadas sem misturar outras reuniões, versões antigas ou documentos restritos', async () => {
    const r = await consulta();
    expect(r.itens.map((d) => d.id).sort()).toEqual([ata, convocacao].sort());
    expect(r.tem_proxima).toBe(false);
  });
  it('filtra de modo independente a segunda reunião', async () => {
    expect((await consulta(outra)).itens.map((d) => d.id)).toContain(outroDocumento);
    expect((await consulta(outra)).itens.map((d) => d.id)).not.toContain(ata);
  });
  it('recusa reunião de outro contexto e de outra igreja', async () => {
    await expect(consulta(cruzada)).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      documentos.consultar({ ...ator, igreja_id: randomUUID() }, { contexto, reuniao, visao: 'todos' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('recusa consultar documentos por uma reunião restrita sem autorização', async () => {
    await expect(consulta(restrita)).rejects.toBeInstanceOf(NotFoundException);
  });
  it('preserva a consulta do Acervo sem filtro de reunião', async () => {
    expect((await documentos.consultar(ator, { contexto, visao: 'todos' })).itens.map((d) => d.id)).toEqual(
      expect.arrayContaining([ata, convocacao, outroDocumento]),
    );
  });
  it('pagina os documentos da reunião sem repetir ou omitir resultados', async () => {
    const v = await db.documento_versao.findFirstOrThrow({ where: { documento_id: ata } });
    const ids = Array.from({ length: 31 }, () => randomUUID());
    await db.documento.createMany({
      data: ids.map((id) => ({
        id,
        igreja_id: ator.igreja_id,
        contexto_id: contexto,
        tipo: 'ATA' as const,
        perfil: 'GERAL',
      })),
    });
    await db.documento_versao.createMany({
      data: ids.map((id) => ({
        documento_id: id,
        igreja_id: ator.igreja_id,
        contexto_id: contexto,
        numero: 1,
        modelo_versao_id: v.modelo_versao_id,
        reuniao_id: reuniao,
        assunto: 'Ata adicional',
        data_documento: new Date('2026-01-10'),
        conteudo: {},
      })),
    });
    const pagina = (n: number) => documentos.consultar(ator, { contexto, reuniao, visao: 'todos', pagina: n });
    const a = await pagina(0),
      b = await pagina(1);
    expect(a.itens).toHaveLength(30);
    expect(a.tem_proxima).toBe(true);
    expect(b.tem_proxima).toBe(false);
    expect([...a.itens, ...b.itens].map((d) => d.id).sort()).toEqual([ata, convocacao, ...ids].sort());
  });
});
