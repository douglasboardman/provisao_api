import { PrismaClient } from '@prisma/client';
import { AtuacaoModeloService } from '../src/secretaria/atuacao-modelo.service';
import { ComposicaoService } from '../src/orgaos/composicao.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { SecretariaBaseService } from '../src/secretaria/secretaria-base.service';

const integration = process.env.E00_INTEGRATION === '1' ? describe : describe.skip;
integration('Presidências de unidades no agendamento (PostgreSQL descartável)', () => {
  let db: PrismaClient;
  let atuacao: AtuacaoModeloService;
  let contexto: string;
  const pessoas: string[] = [];
  let viceOcupacao: string;
  let conta: Awaited<ReturnType<PrismaClient['usuarios']['create']>>;

  beforeAll(async () => {
    if (!/^\/provisao_teste_reunioes_[a-z0-9_]+$/.test(new URL(process.env.DATABASE_URL!).pathname))
      throw new Error('Esta suíte exige um banco descartável provisao_teste_reunioes_*.');
    db = new PrismaClient();
    const igreja = await db.igreja.create({ data: { nome: 'Igreja de teste de reuniões' } });
    const instituidor = await db.pessoas.create({
      data: {
        igreja_id: igreja.id,
        nome_completo: 'Instituidor de teste',
        sexo: 'MASCULINO',
        data_nascimento: new Date('1980-01-01'),
      },
    });
    const criador = await db.usuarios.create({
      data: {
        igreja_id: igreja.id,
        nome_usuario: 'Admin de teste',
        email_login: 'admin@example.invalid',
        senha_hash: 'inutilizavel',
        perfil: 'ADMINISTRADOR',
      },
    });
    const orgao = await db.orgao_interno.create({
      data: {
        igreja_id: igreja.id,
        nome: 'Unidade de teste',
        tipo: 'UNIDADE_MINISTERIAL',
        constituicao: 'ELEICAO',
        finalidade: 'Teste',
        criador_id: criador.id,
        instituidor_id: instituidor.id,
        evidencia_instituicao: 'Ato de teste',
        data_criacao: new Date('2020-01-01'),
      },
    });
    contexto = (
      await db.contexto_secretaria.create({
        data: { igreja_id: igreja.id, orgao_id: orgao.id, tipo: 'ORGAO', nome: orgao.nome, sigla: 'UT' },
      })
    ).id;
    for (const codigo of ['PRESIDENTE', 'VICE_PRESIDENTE', 'SECRETARIO']) {
      const pessoa = await db.pessoas.create({
        data: {
          igreja_id: igreja.id,
          nome_completo: codigo,
          sexo: 'MASCULINO',
          data_nascimento: new Date('1980-01-01'),
        },
      });
      pessoas.push(pessoa.id);
      await db.eventos_membresia.create({
        data: {
          igreja_id: igreja.id,
          pessoa_id: pessoa.id,
          tipo_evento: 'ADMISSAO',
          motivacao_evento: 'PROFISSAO_DE_FE',
          rol: 'COMUNGANTES',
          data_evento: new Date('2020-01-01'),
        },
      });
      const cargo = await db.cargo_orgao.create({
        data: { igreja_id: igreja.id, orgao_id: orgao.id, codigo, funcao: codigo, nome: codigo },
      });
      const ocupacao = await db.ocupacao_cargo.create({
        data: {
          igreja_id: igreja.id,
          orgao_id: orgao.id,
          cargo_id: cargo.id,
          pessoa_id: pessoa.id,
          inicio: new Date('2020-01-01'),
        },
      });
      if (codigo === 'VICE_PRESIDENTE') {
        viceOcupacao = ocupacao.id;
        conta = await db.usuarios.create({
          data: {
            igreja_id: igreja.id,
            pessoa_id: pessoa.id,
            nome_usuario: 'Vice de teste',
            email_login: 'vice@example.invalid',
            senha_hash: 'inutilizavel',
            perfil: 'COMUM',
            conta_atuacao: true,
          },
        });
      }
    }
    const outro = await db.orgao_interno.create({
      data: {
        igreja_id: igreja.id,
        nome: 'Outra unidade',
        tipo: 'UNIDADE_MINISTERIAL',
        constituicao: 'ELEICAO',
        finalidade: 'Teste',
        criador_id: criador.id,
        instituidor_id: instituidor.id,
        evidencia_instituicao: 'Ato de teste',
        data_criacao: new Date('2020-01-01'),
      },
    });
    const cargo = await db.cargo_orgao.create({
      data: {
        igreja_id: igreja.id,
        orgao_id: outro.id,
        codigo: 'PRESIDENTE',
        funcao: 'PRESIDENTE',
        nome: 'Presidente',
      },
    });
    await db.ocupacao_cargo.create({
      data: {
        igreja_id: igreja.id,
        orgao_id: outro.id,
        cargo_id: cargo.id,
        pessoa_id: pessoas[2],
        inicio: new Date('2020-01-01'),
      },
    });
    atuacao = new AtuacaoModeloService(new ComposicaoService(db as PrismaService));
  }, 30000);
  afterAll(async () => {
    await db?.$disconnect();
  });

  const pode = (pessoa: string) =>
    db.$transaction(async (tx) => {
      const c = await tx.contexto_secretaria.findUniqueOrThrow({ where: { id: contexto }, include: { orgao: true } });
      return atuacao.podeAgendar(tx, c, pessoa);
    });

  it('permite presidente e vice-presidente em exercício', async () => {
    expect(await pode(pessoas[0])).toBe(true);
    expect(await pode(pessoas[1])).toBe(true);
  });
  it('recusa secretário, mesmo sendo presidente de outra unidade', async () => {
    expect(await pode(pessoas[2])).toBe(false);
  });
  it('reconhece a conta de atuação da vice-presidência da unidade', async () => {
    const base = new SecretariaBaseService(db as PrismaService, atuacao);
    const cargos = await db.$transaction(async (tx) => {
      const c = await tx.contexto_secretaria.findUniqueOrThrow({ where: { id: contexto }, include: { orgao: true } });
      return base.papeisContextuais(tx, c, conta);
    });
    expect(cargos.size).toBe(1);
  });
  it('revoga o agendamento com vencimento ou encerramento da ocupação', async () => {
    await db.ocupacao_cargo.update({ where: { id: viceOcupacao }, data: { termino_previsto: new Date('2021-01-01') } });
    expect(await pode(pessoas[1])).toBe(false);
    await db.ocupacao_cargo.update({
      where: { id: viceOcupacao },
      data: { termino_previsto: null, fim: new Date('2021-01-01'), fim_ordem: 1 },
    });
    expect(await pode(pessoas[1])).toBe(false);
  });
  it('recusa novos agendamentos após inativação do órgão', async () => {
    const c = await db.contexto_secretaria.findUniqueOrThrow({ where: { id: contexto } });
    await db.orgao_interno.update({ where: { id: c.orgao_id }, data: { ativo: false } });
    expect(await pode(pessoas[0])).toBe(false);
  });
});
