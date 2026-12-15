import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { SecretariaBaseService } from './secretaria-base.service';
import { SecretariaCadastrosService } from './secretaria-cadastros.service';

describe('Consultas da realização da reunião', () => {
  const ator = { sub: randomUUID(), igreja_id: randomUUID(), perfil: 'ADMINISTRADOR' } as const;
  const orgao = { id: randomUUID(), tipo: 'UNIDADE_MINISTERIAL', tipo_padrao: null };
  const contexto_id = randomUUID();
  const id = randomUUID();
  const data = '2026-11-15';
  const membro = randomUUID(),
    titular = randomUUID();
  const dados = {
    data,
    modalidade: 'ORDINARIA',
    local: 'Sede',
    pauta: 'Relatórios',
    restrito: false,
    resultado: '',
    participantes: [],
    universo_informado: 0,
    quorum_minimo: 1,
  };
  const entrada = { data, revisao: 2, quorum_minimo: 1, presentes: [membro] };

  function preparar(restrito = false) {
    const reuniao = {
      id,
      contexto_id,
      restrito,
      igreja_id: ator.igreja_id,
      revisao: 2,
      dados: { ...dados, universo_informado: 2 },
    };
    const tx = {
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn().mockResolvedValue(
        [membro, titular].map((pessoa_id) => ({
          pessoa_id,
          nome: pessoa_id,
          data_evento: new Date('2025-01-01'),
          rol: 'COMUNGANTES',
          ordem_dia: 1,
        })),
      ),
      configuracao_fuso_igreja: { findUnique: jest.fn().mockResolvedValue(null) },
      orgao_interno: { findMany: jest.fn().mockResolvedValue([orgao]) },
      membro_orgao: { findMany: jest.fn().mockResolvedValue([{ pessoa_id: membro }]) },
      ocupacao_cargo: { findMany: jest.fn().mockResolvedValue([{ pessoa_id: membro }, { pessoa_id: titular }]) },
      pessoas: { count: jest.fn().mockResolvedValue(1) },
    };
    const base = {
      prisma: { $transaction: (fn: (cliente: typeof tx) => unknown) => fn(tx) },
      preparar: jest.fn().mockResolvedValue(ator),
      contexto: jest.fn().mockResolvedValue({ orgao }),
      concessoes: jest.fn().mockResolvedValue([]),
      conferirRevisao: (atual: number, revisao: number) =>
        SecretariaBaseService.prototype.conferirRevisao(atual, revisao),
    };
    const service = new SecretariaCadastrosService(
      base as unknown as SecretariaBaseService,
      {} as ConstructorParameters<typeof SecretariaCadastrosService>[1],
      {} as ConstructorParameters<typeof SecretariaCadastrosService>[2],
    );
    const carregar = jest
      .spyOn(service, 'carregarReuniao')
      .mockResolvedValue(reuniao as unknown as Awaited<ReturnType<typeof service.carregarReuniao>>);
    return { service, tx, base, carregar };
  }

  it('carrega membros e titulares uma única vez na data da reunião e no órgão da igreja', async () => {
    const { service, tx, base, carregar } = preparar();
    expect(await service.integrantesReuniao(ator, id, data)).toEqual([membro, titular]);
    expect(carregar).toHaveBeenCalledWith(tx, ator.igreja_id, id);
    expect(base.preparar).toHaveBeenCalledWith(tx, ator, contexto_id);
    expect(tx.orgao_interno.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { igreja_id: ator.igreja_id, ativo: true, id: { in: [orgao.id] } },
      }),
    );
    expect(tx.membro_orgao.findMany.mock.calls).toMatchObject([
      [
        {
          where: { igreja_id: ator.igreja_id, orgao_id: orgao.id, inicio: { lte: new Date(data) } },
        },
      ],
    ]);
  });

  it('protege as duas consultas de reunião restrita e respeita o acesso à ficha nominal', async () => {
    const { service, base, tx } = preparar(true);
    await expect(service.integrantesReuniao(ator, id, data)).rejects.toThrow(NotFoundException);
    await expect(service.previaQuorumReuniao(ator, id, entrada)).rejects.toThrow(NotFoundException);
    expect(base.preparar).not.toHaveBeenCalled();
    expect(tx.pessoas.count).not.toHaveBeenCalled();
    const semOrgao = preparar();
    semOrgao.tx.orgao_interno.findMany.mockResolvedValue([]);
    await expect(semOrgao.service.integrantesReuniao(ator, id, data)).rejects.toThrow(ForbiddenException);
    expect(semOrgao.tx.membro_orgao.findMany).not.toHaveBeenCalled();
  });

  it('confere revisão e pessoas da igreja antes de apurar a prévia', async () => {
    const { service, tx } = preparar();
    await expect(service.previaQuorumReuniao(ator, id, { ...entrada, revisao: 1 })).rejects.toThrow(ConflictException);
    expect(tx.pessoas.count).not.toHaveBeenCalled();
    tx.pessoas.count.mockResolvedValueOnce(0);
    await expect(service.previaQuorumReuniao(ator, id, entrada)).rejects.toThrow(/pessoas presentes/);
    expect(tx.pessoas.count).toHaveBeenCalledWith({ where: { igreja_id: ator.igreja_id, id: { in: [membro] } } });
    expect(tx.membro_orgao.findMany).not.toHaveBeenCalled();
    expect(await service.previaQuorumReuniao(ator, id, entrada)).toEqual({
      presentes: 1,
      habilitados_presentes: 1,
      universo: 2,
      quorum: { minimo: 1, atingido: true },
    });
  });
});
