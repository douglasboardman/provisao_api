import type { Prisma } from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';
import { AtuacaoModeloService } from './atuacao-modelo.service';
import { ComposicaoService } from '../orgaos/composicao.service';
import { SecretariaCadastrosService } from './secretaria-cadastros.service';
import { SecretariaBaseService } from './secretaria-base.service';
import { PrivateStorageService } from '../private-storage/private-storage.service';
import { CabecalhosRodapesService } from './cabecalhos-rodapes.service';
import { reuniaoSchema } from './secretaria.dto';
import { randomUUID } from 'node:crypto';

describe('Agendamento pelas presidências dos órgãos', () => {
  const contexto = (tipo = 'CONSELHO', ativo = true) => ({
    id: 'contexto',
    igreja_id: 'igreja',
    tipo: 'ORGAO',
    orgao_id: 'orgao',
    orgao: { tipo, ativo },
  });
  let atuacao: AtuacaoModeloService;
  let cargos: { findFirst: jest.Mock };
  let tx: Prisma.TransactionClient;

  beforeEach(() => {
    atuacao = new AtuacaoModeloService({} as ComposicaoService);
    cargos = { findFirst: jest.fn().mockResolvedValue(null) };
    tx = { cargo_orgao: cargos, modelo_documento: { findMany: jest.fn() } } as unknown as Prisma.TransactionClient;
    jest.spyOn(atuacao, 'papeis').mockResolvedValue(new Set(['cargo-vigente']));
  });

  it.each(['CONSELHO', 'JUNTA', 'SOCIEDADE_INTERNA', 'UNIDADE_MINISTERIAL'])(
    'autoriza presidente e vice em exercício no próprio contexto de %s',
    async (tipo) => {
      cargos.findFirst.mockResolvedValue({ id: 'cargo-vigente' });
      expect(await atuacao.podeAgendar(tx, contexto(tipo), 'pessoa')).toBe(true);
      expect(cargos.findFirst).toHaveBeenCalledWith({
        where: {
          igreja_id: 'igreja',
          orgao_id: 'orgao',
          id: { in: ['cargo-vigente'] },
          ativo: true,
          OR: [
            { codigo: { in: ['PRESIDENTE', 'VICE_PRESIDENTE'] } },
            { funcao: { in: ['PRESIDENTE', 'VICE_PRESIDENTE'] } },
          ],
        },
      });
    },
  );

  it('reconhece a presidência institucional do Conselho', async () => {
    jest.mocked(atuacao.papeis).mockResolvedValue(new Set(['PRESIDENCIA_CONSELHO']));
    expect(await atuacao.podeAgendar(tx, contexto(), 'pessoa')).toBe(true);
  });

  it.each(['CONSELHO', 'JUNTA', 'SOCIEDADE_INTERNA', 'UNIDADE_MINISTERIAL'])(
    'não autoriza outro cargo de %s por possuir acesso à convocação',
    async (tipo) => {
      expect(await atuacao.podeAgendar(tx, contexto(tipo), 'pessoa')).toBe(false);
      expect(tx.modelo_documento.findMany).not.toHaveBeenCalled();
    },
  );

  it('não autoriza cargo encerrado, vencido ou fora de exercício', async () => {
    jest.mocked(atuacao.papeis).mockResolvedValue(new Set());
    expect(await atuacao.podeAgendar(tx, contexto('UNIDADE_MINISTERIAL'), 'pessoa')).toBe(false);
    expect(cargos.findFirst).not.toHaveBeenCalled();
  });

  it('recusa órgão inativo e pessoa não vinculada', async () => {
    expect(await atuacao.podeAgendar(tx, contexto('JUNTA', false), 'pessoa')).toBe(false);
    expect(await atuacao.podeAgendar(tx, contexto(), null)).toBe(false);
    expect(atuacao.papeis).not.toHaveBeenCalled();
  });

  it('mantém as regras próprias da convocação da Assembleia', async () => {
    jest.mocked(tx.modelo_documento.findMany).mockResolvedValue([]);
    expect(await atuacao.podeAgendar(tx, { ...contexto('ASSEMBLEIA_GERAL'), tipo: 'ASSEMBLEIA_GERAL' }, 'pessoa')).toBe(
      false,
    );
    expect(tx.modelo_documento.findMany).toHaveBeenCalled();
    expect(cargos.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orgao: { tipo: 'CONSELHO', ativo: true } }) }),
    );
  });

  it('recusa o cadastro agendado no servidor antes de gravar quando falta presidência', async () => {
    const c = contexto('JUNTA');
    const base = {
      preparar: jest.fn(),
      operador: jest.fn().mockResolvedValue({ pessoa_id: 'pessoa' }),
      contexto: jest.fn().mockResolvedValue(c),
      atuacao,
    } as unknown as SecretariaBaseService;
    const cadastros = new SecretariaCadastrosService(base, {} as PrivateStorageService, {} as CabecalhosRodapesService);
    const gravar = jest.fn();
    Object.assign(tx, { reuniao: { create: gravar } });
    const entrada = reuniaoSchema.parse({
      contexto_id: randomUUID(),
      idempotencia: randomUUID(),
      dados: {
        modalidade: 'REGULAR',
        data: '2030-01-01',
        situacao: 'AGENDADA',
        horario_previsto: '19:00',
        local: 'Templo',
        restrito: false,
        participantes: [],
        pauta: 'Visitas',
        universo_informado: 0,
        quorum_minimo: 0,
        resultado: '',
      },
    });
    await expect(
      cadastros.gravarReuniao(tx, { sub: 'conta', igreja_id: 'igreja', perfil: 'COMUM' }, entrada),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(gravar).not.toHaveBeenCalled();
  });
});
