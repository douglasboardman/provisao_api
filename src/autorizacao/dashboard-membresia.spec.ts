import { resumirMembresia } from './dashboard-membresia';

type Movimento = Parameters<typeof resumirMembresia>[0][number];
const evento = (pessoa: string, data: string, dados: Partial<Movimento> = {}): Movimento => ({
  id: pessoa + data, nome: pessoa, pessoa_id: pessoa, data_evento: new Date(data),
  documentado: true, ordem_dia: null, tipo_evento: 'ADMISSAO', motivacao_evento: 'PROFISSAO_DE_FE', rol: 'COMUNGANTES', ...dados,
});

it('apura os ativos ao fim de cada mês e corta o mês corrente na data de referência', () => {
  const resumo = resumirMembresia([
    evento('Ana', '2024-01-01'), evento('Ana', '2026-01-01', { rol: 'EXCLUIDOS', tipo_evento: 'DEMISSAO' }),
    evento('Bia', '2025-12-31', { rol: 'NAO_COMUNGANTES' }), evento('Ivo', '2026-01-11'),
  ], '2026-01-10', true);
  expect(resumo.evolucao).toHaveLength(12);
  expect(resumo.evolucao.slice(-2)).toEqual([{ mes: '2025-12', ativos: 2 }, { mes: '2026-01', ativos: 1 }]);
  expect(resumo.composicao).toEqual({ COMUNGANTES: 0, NAO_COMUNGANTES: 1, EXCLUIDOS: 1, ROL_SEPARADO: 0 });
  expect(resumo.admissoes.map(a => a.nome)).toEqual(['Bia']);
});

it('exclui históricos sem comprovação ou ordem certa e considera somente a última admissão por membro', () => {
  const resumo = resumirMembresia([
    evento('Ana', '2025-01-02'), evento('Ana', '2026-01-02', { motivacao_evento: 'RESTAURACAO' }),
    evento('Ivo', '2025-01-01'), evento('Ivo', '2025-01-01', { rol: 'EXCLUIDOS', tipo_evento: 'DEMISSAO' }),
    evento('Caio', '2025-01-01', { documentado: false }),
  ], '2026-01-10', false);
  expect(resumo.evolucao).toEqual([]);
  expect(resumo.evolucao_semestral).toEqual([]);
  expect(resumo.evolucao_anual).toEqual([]);
  expect(resumo.pendentes).toBe(2);
  expect(resumo.composicao.COMUNGANTES).toBe(1);
  expect(resumo.admissoes).toEqual([expect.objectContaining({ nome: 'Ana', forma: 'RESTAURACAO', data: new Date('2026-01-02') })]);
});

it('apura o saldo nos limites do semestre e do ano e usa a data de referência para o período aberto', () => {
  const movimentos = [
    evento('Ana', '2021-12-31'),
    evento('Bia', '2023-12-31', { rol: 'NAO_COMUNGANTES' }),
    evento('Eva', '2024-01-01'),
    evento('Ivo', '2024-06-30'),
    evento('Ana', '2024-07-01', { tipo_evento: 'DEMISSAO', rol: 'EXCLUIDOS' }),
    evento('Lia', '2024-12-31'),
    evento('Eva', '2025-01-01', { tipo_evento: 'DEMISSAO', rol: 'ROL_SEPARADO' }),
    evento('Luís', '2025-03-01'), evento('Caio', '2025-06-30', { documentado: false }),
    evento('Rui', '2025-07-01'),
  ];
  const junho = resumirMembresia(movimentos, '2025-06-30', true);
  expect(junho.evolucao_semestral).toEqual([
    { mes: '2022-07', ativos: 1 }, { mes: '2023-01', ativos: 1 }, { mes: '2023-07', ativos: 2 },
    { mes: '2024-01', ativos: 4 }, { mes: '2024-07', ativos: 4 }, { mes: '2025-01', ativos: 4 },
  ]);
  expect(junho.evolucao_anual).toEqual([
    { mes: '2021-01', ativos: 1 }, { mes: '2022-01', ativos: 1 }, { mes: '2023-01', ativos: 2 },
    { mes: '2024-01', ativos: 4 }, { mes: '2025-01', ativos: 4 },
  ]);
  expect(junho.pendentes).toBe(1);
  expect(junho.composicao.COMUNGANTES + junho.composicao.NAO_COMUNGANTES).toBe(4);
  const julho = resumirMembresia(movimentos, '2025-07-01', true);
  expect(julho.evolucao_semestral.slice(-2)).toEqual([{ mes: '2025-01', ativos: 4 }, { mes: '2025-07', ativos: 5 }]);
  expect(julho.evolucao_anual.at(-1)?.ativos).toBe(5);
  expect(julho.evolucao.at(-1)?.ativos).toBe(5);
});
