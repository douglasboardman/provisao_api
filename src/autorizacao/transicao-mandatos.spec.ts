import { prazoTransicao } from './transicao-mandatos';
import { dataCivilNoFuso } from '../orgaos/relogio-igreja';

describe('prazo de transição no calendário da igreja', () => {
  const fim = new Date('2028-02-28');
  const dia = (n: number) => new Date(+fim + n * 86_400_000).toISOString().slice(0, 10);
  it.each([
    [30, 15],
    [60, 30],
    [90, 30],
    [120, 30],
  ])('conta %i dias completos e alerta nos últimos %i', (prazo, alerta) => {
    expect(prazoTransicao(fim, dia(-1), prazo)).toBeNull();
    expect(prazoTransicao(fim, dia(0), prazo)).toBeNull();
    expect(prazoTransicao(fim, dia(1), prazo)).toEqual({
      encerramento: dia(0),
      ultimo_dia: dia(prazo),
      dias_restantes: prazo,
      alertar_login: false,
    });
    expect(prazoTransicao(fim, dia(prazo - alerta), prazo)?.alertar_login).toBe(false);
    expect(prazoTransicao(fim, dia(prazo - alerta + 1), prazo)).toMatchObject({
      dias_restantes: alerta,
      alertar_login: true,
    });
    expect(prazoTransicao(fim, dia(prazo), prazo)).toMatchObject({ dias_restantes: 1, alertar_login: true });
    expect(prazoTransicao(fim, dia(prazo + 1), prazo)).toBeNull();
  });

  it('usa a meia-noite local, incluindo a mudança de horário de verão', () => {
    const local = (hora: string) => dataCivilNoFuso(new Date(hora), 'America/New_York');
    expect(prazoTransicao(fim, local('2028-02-29T04:59:59Z'), 30)).toBeNull();
    expect(prazoTransicao(fim, local('2028-02-29T05:00:00Z'), 30)?.dias_restantes).toBe(30);
    expect(prazoTransicao(fim, local('2028-03-30T03:59:59Z'), 30)?.dias_restantes).toBe(1);
    expect(prazoTransicao(fim, local('2028-03-30T04:00:00Z'), 30)).toBeNull();
  });
});
