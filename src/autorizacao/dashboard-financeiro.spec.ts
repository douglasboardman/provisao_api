import { Prisma } from '@prisma/client';
import type { SecretariaBaseService } from '../secretaria/secretaria-base.service';
import { consultarDashboard } from './dashboard';
import type { Ator, Conta, Tx } from './politica';

describe('evolução financeira no dashboard', () => {
  const conta = { igreja_id: 'igreja' } as Conta;
  const ator = {} as Ator;
  const secretaria = {} as SecretariaBaseService;
  const hoje = '2026-12-08';

  it('retorna doze competências com valores e mantém as seis do painel resumido', async () => {
    const query = jest.fn().mockResolvedValue([
      { mes: '2026-01', receitas: new Prisma.Decimal('100.25'), despesas: new Prisma.Decimal('50.10') },
      { mes: '2026-12', receitas: new Prisma.Decimal('78.50'), despesas: new Prisma.Decimal('0') },
    ]);
    const dados = await consultarDashboard({ $queryRaw: query } as unknown as Tx,
      conta, ator, 'financeiro', new Set(['BALANCO_CONSULTAR']), hoje, secretaria);

    expect(query).toHaveBeenCalledWith(expect.anything(), conta.igreja_id, new Date('2026-01-01'), hoje);
    expect(dados.evolucao_financeira).toHaveLength(12);
    expect(dados.evolucao_financeira?.[0]).toEqual({ mes: '2026-01', receitas: 100.25, despesas: 50.1 });
    expect(dados.evolucao_financeira?.[1]).toEqual({ mes: '2026-02', receitas: 0, despesas: 0 });
    expect(dados.evolucao_financeira?.at(-1)).toEqual({ mes: '2026-12', receitas: 78.5, despesas: 0 });
    expect(dados.fluxo).toEqual(dados.evolucao_financeira?.slice(-6));
  });

  it('restringe as duas séries à permissão de consultar o balanço', async () => {
    const query = jest.fn();
    const dados = await consultarDashboard({ $queryRaw: query } as unknown as Tx,
      conta, ator, 'financeiro', new Set(), hoje, secretaria);

    expect(query).not.toHaveBeenCalled();
    expect(dados.evolucao_financeira).toBeNull();
    expect(dados.fluxo).toBeNull();
  });
});
