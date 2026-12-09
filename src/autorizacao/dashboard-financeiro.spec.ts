import { Prisma } from '@prisma/client';
import type { SecretariaBaseService } from '../secretaria/secretaria-base.service';
import { consultarDashboard } from './dashboard';
import type { Ator, Conta, Tx } from './politica';

describe('evolução financeira no dashboard', () => {
  const conta = { igreja_id: 'igreja' } as Conta;
  const ator = {} as Ator;
  const secretaria = {} as SecretariaBaseService;
  const hoje = '2026-12-08';

  it('encerra os gráficos no último mês anterior com dados e apura o mês corrente separadamente', async () => {
    const linhas = [
      { mes: '2026-12', receitas: 78.5, despesas: 10 },
      { mes: '2026-10', receitas: 100.25, despesas: 50.1 },
      { mes: '2025-08', receitas: 9, despesas: 0 },
    ];
    const query = jest.fn().mockResolvedValue(
      linhas.map((l) => ({
        mes: l.mes,
        receitas: new Prisma.Decimal(l.receitas),
        despesas: new Prisma.Decimal(l.despesas),
      })),
    );
    const dados = await consultarDashboard(
      { $queryRaw: query } as unknown as Tx,
      conta,
      ator,
      'financeiro',
      new Set(['BALANCO_CONSULTAR']),
      hoje,
      secretaria,
    );

    expect(query).toHaveBeenCalledWith(expect.anything(), conta.igreja_id, hoje);
    expect(dados.mes_corrente).toEqual(linhas[0]);
    expect(dados.evolucao_financeira).toHaveLength(12);
    expect(dados.evolucao_financeira?.[0]).toEqual({ mes: '2025-11', receitas: 0, despesas: 0 });
    expect(dados.evolucao_financeira?.at(-1)).toEqual(linhas[1]);
    expect(dados.fluxo).toEqual(dados.evolucao_financeira?.slice(-6));
  });

  it('mostra os totais zerados em janeiro, sem acrescentar meses ao histórico disponível', async () => {
    const dezembro = { mes: '2026-12', receitas: 7, despesas: 6 };
    const query = jest.fn().mockResolvedValue([dezembro]);
    const dados = await consultarDashboard(
      { $queryRaw: query } as unknown as Tx,
      conta,
      ator,
      'financeiro',
      new Set(['BALANCO_CONSULTAR']),
      '2027-01-01',
      secretaria,
    );
    expect(dados.mes_corrente).toEqual({ mes: '2027-01', receitas: 0, despesas: 0 });
    expect(dados.fluxo).toEqual([dezembro]);
  });

  it('restringe as duas séries à permissão de consultar o balanço', async () => {
    const query = jest.fn();
    const dados = await consultarDashboard(
      { $queryRaw: query } as unknown as Tx,
      conta,
      ator,
      'financeiro',
      new Set(),
      hoje,
      secretaria,
    );

    expect(query).not.toHaveBeenCalled();
    expect(dados.evolucao_financeira).toBeNull();
    expect(dados.fluxo).toBeNull();
    expect(dados.mes_corrente).toBeNull();
  });
});
