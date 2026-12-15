import { apurarQuorumReuniao, resolverComparecimento } from './comparecimento-ata';
import { mesaComRetratos } from './mesa-da-ata';
import type { ConfiguracaoModelo } from './secretaria.dto';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { configuracaoReuniao, calcularQuorum, quorumDaAta, validarClassificacaoModelo, validarIntervalo } from './regras-modelo-reuniao';
import { dadosConsolidadosAta } from './pendencias-tramitacao';
import { conteudoSchema, reuniaoDadosSchema } from './secretaria.dto';

const config = configuracaoReuniao.parse({
  tipo: 'Extraordinária',
  natureza: 'Eleitoral',
  obrigatoria: false,
  periodicidade: 'Conforme a necessidade',
  referencia: 'Membros comungantes',
  orgaos_participantes: [],
  primeira: '1/3',
  segunda: 'Qualquer número',
  antecedencia_dias: 7,
  intervalo_minutos: 10080,
  minimo_anual: null,
  colegiado: 'Assembleia',
  fundamentacao: 'Estatuto local',
  observacao: '',
});
const dados = reuniaoDadosSchema.parse({
  modelo_reuniao_id: randomUUID(),
  modelo_reuniao: { finalidade: 'Eleição', revisao: 1, configuracao: config },
  formato: 'Presencial',
  carater: 'Regular',
  convocacao: 'Primeira',
  modalidade: 'AGE',
  data: '2023-07-09',
  local: 'Local previsto',
  pauta: 'Eleição',
  restrito: false,
  universo_informado: 0,
  quorum_minimo: 0,
  resultado: '',
  participantes: Array.from({ length: 4 }, () => ({
    pessoa_id: randomUUID(),
    papeis: ['PARTICIPANTE'],
    presente: true,
  })),
});
const ata = conteudoSchema.parse({
  teor: 'Eleição',
  campos: {},
  arrolados: [],
  anexos: [],
  efetivos: {
    inicio: '2023-07-09T09:58:00-03:00',
    fim: '2023-07-09T10:59:00-03:00',
    local: 'Local da assembleia',
    presentes: 33,
    habilitados_presentes: 31,
    universo: 91,
  },
});

describe('Modelos e realização da reunião', () => {
  it('reserva o tipo excepcional à natureza disciplinar do Conselho e aceita finalidades locais', () => {
    const excepcional = { ...config, tipo: 'Excepcional', natureza: 'Disciplinar' } as const;
    const regular = { ...config, tipo: 'Regular ou Periódica' } as const;
    validarClassificacaoModelo(true, 'Tribunal eclesiástico', excepcional);
    validarClassificacaoModelo(true, 'Tratativas de ordem disciplinar', excepcional);
    validarClassificacaoModelo(true, 'Tratativas administrativas, eclesiásticas e disciplinares', { ...regular, natureza: 'Mista' });
    expect(() => validarClassificacaoModelo(true, 'Tratativas de ordem disciplinar', regular)).toThrow();
    validarClassificacaoModelo(true, 'Eleição de cargos internos', regular);
    validarClassificacaoModelo(true, 'Pauta local', { ...regular, natureza: 'Eclesiástica/Administrativa' });
    expect(() => validarClassificacaoModelo(true, 'Tribunal eclesiástico', regular)).toThrow();
    expect(() => validarClassificacaoModelo(true, 'Pauta local', { ...regular, natureza: 'Disciplinar' })).toThrow();
    expect(() => validarClassificacaoModelo(false, 'Pauta da Junta', excepcional)).toThrow();
    expect(() => validarClassificacaoModelo(true, 'Pauta local', config)).toThrow();
  });
  it('preserva os quatro participantes identificados e replica a contagem das assinaturas', () => {
    const r = dadosConsolidadosAta(dados, ata);
    expect(r).toMatchObject({
      total_presentes: 33,
      quorum_minimo: 31,
      quorum_conferido: true,
      local: 'Local previsto',
      local_efetivo: ata.efetivos!.local,
      inicio: ata.efetivos!.inicio,
      fim: ata.efetivos!.fim,
    });
    expect(r.participantes).toHaveLength(4);
  });
  it('usa o mesmo rol na data da reunião e na ata e separa visitantes de habilitados', async () => {
    const r = { id: randomUUID(), igreja_id: randomUUID(), contexto_id: randomUUID() };
    const orgao = { id: randomUUID(), tipo: 'ASSEMBLEIA_GERAL' };
    const pessoas = dados.participantes.map((p) => ({ id: p.pessoa_id, nome_completo: p.pessoa_id }));
    const rol = pessoas.slice(0, 3).map((p) => ({
      pessoa_id: p.id,
      nome: p.nome_completo,
      rol: 'COMUNGANTES',
      data_evento: new Date('2020-01-01'),
      ordem_dia: 1,
    }));
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue(rol),
      pessoas: {
        findMany: jest.fn().mockResolvedValue([pessoas[0], pessoas[3]]),
      },
    } as unknown as Prisma.TransactionClient;
    const participantes = dados.participantes.map((p, i) => ({ ...p, presente: i === 0 || i === 3 }));
    const previa = await apurarQuorumReuniao(tx, r, orgao, { ...dados, participantes });
    expect(previa).toEqual({
      presentes: 2,
      habilitados_presentes: 1,
      universo: 3,
      quorum: { minimo: 1, atingido: true },
    });
    const minuta = { ...ata, comparecimento: { automatico: true, listas: { geral: [pessoas[0].id, pessoas[3].id] } } };
    expect(await resolverComparecimento(tx, r, orgao, dados, {} as ConfiguracaoModelo, minuta)).toEqual(previa.quorum);
    expect(minuta.efetivos).toMatchObject({ presentes: 2, habilitados_presentes: 1, universo: 3 });
  });

  it('faz prevalecer a lista completa sem duplicar pessoas nem conceder competência para propor', () => {
    const [presidente, secretario, ausente, substituido] = dados.participantes;
    const novo = randomUUID();
    const participantes = [
      { ...presidente, papeis: ['PRESIDENTE'], pode_propor: true },
      { ...secretario, presente: false, papeis: ['PRESIDENTE'] },
      ausente,
      { ...substituido, papeis: ['SECRETARIO'] },
    ];
    const minuta = {
      ...ata,
      efetivos: { ...ata.efetivos, presentes: 3, habilitados_presentes: 3, universo: 9 },
      comparecimento: {
        automatico: true,
        listas: { geral: [presidente.pessoa_id, secretario.pessoa_id], outra: [novo, presidente.pessoa_id] },
      },
      mesa_ata: { SECRETARIO: secretario.pessoa_id },
    };
    const r = dadosConsolidadosAta({ ...dados, participantes, quorum_automatico: true }, minuta);
    expect(r.participantes).toEqual([
      participantes[0],
      { ...secretario, papeis: ['PARTICIPANTE', 'SECRETARIO'] },
      { ...ausente, presente: false },
      { ...participantes[3], presente: false },
      { pessoa_id: novo, presente: true, pode_propor: false, papeis: ['PARTICIPANTE'] },
    ]);
    expect(r).toMatchObject({
      pauta: dados.pauta,
      situacao: 'ENCERRADA',
      total_presentes: 3,
      universo_informado: 9,
      quorum_minimo: 3,
    });
    expect(r.quorum_automatico).toBeUndefined();
    expect(
      mesaComRetratos(
        participantes.map((p) => ({ ...p, retrato: {} })),
        minuta,
      ).map((p) => p.pessoa_id),
    ).toEqual([presidente.pessoa_id, secretario.pessoa_id]);
    expect(() => dadosConsolidadosAta(dados, minuta, true)).toThrow(/participantes registrados/);
    expect(() => dadosConsolidadosAta(dados, { ...minuta, efetivos: ata.efetivos })).toThrow(
      /participantes registrados/,
    );
    expect(() => dadosConsolidadosAta(dados, { ...minuta, mesa_ata: { PRESIDENTE: ausente.pessoa_id } })).toThrow(
      /titulares/,
    );
  });

  it('aplica o quórum da convocação selecionada e distingue assinantes de habilitados', () => {
    const menor = { ...ata, efetivos: { ...ata.efetivos, habilitados_presentes: 30 } };
    expect(() => dadosConsolidadosAta(dados, menor)).toThrow(/quórum/);
    expect(dadosConsolidadosAta({ ...dados, convocacao: 'Segunda' }, menor).quorum_minimo).toBe(1);
  });
  it('apura na minuta as contagens informadas antes de completar local e horários', () => {
    expect(quorumDaAta(dados, { habilitados_presentes: 30, universo: 91 })).toEqual({ minimo: 31, atingido: false });
    expect(quorumDaAta(dados, { habilitados_presentes: 31 })).toBeNull();
    const semModelo = { quorum_minimo: 5 };
    expect(quorumDaAta(semModelo, { presentes: 10, habilitados_presentes: 4 })).toEqual({ minimo: 5, atingido: false });
    expect(quorumDaAta(semModelo, { habilitados_presentes: 4, minimo_declarado: 4 })).toEqual({ minimo: 4, atingido: true });
  });
  it('permite rascunho parcial e exige todos os dados efetivos na formalização', () => {
    const minuta = { ...ata, efetivos: { presentes: 33 } };
    expect(conteudoSchema.safeParse(minuta).success).toBe(true);
    expect(() => dadosConsolidadosAta(dados, minuta)).toThrow();
  });
  it('observa os sete dias da AGE e o intervalo de quinze minutos de uma plenária', () => {
    const inicial = { data: '2026-11-10', horario_previsto: '09:00' };
    expect(() => validarIntervalo(inicial, { data: '2026-11-17', horario_previsto: '08:59' }, 10080)).toThrow();
    validarIntervalo(inicial, { data: '2026-11-17', horario_previsto: '09:00' }, 10080);
    validarIntervalo(inicial, { ...inicial, horario_previsto: '09:15' }, 15);
  });
  it('requer composição pastoral e presbiteral e aplica a maioria administrativa', () => {
    const e = {
      universo: 7,
      habilitados_presentes: 3,
      regentes_exercicio: 6,
      pastores_presentes: 1,
      regentes_presentes: 2,
    };
    expect(calcularQuorum('Composição do Conselho', e)).toEqual({ minimo: 3, atingido: true });
    expect(calcularQuorum('Composição e maioria absoluta', e)).toEqual({ minimo: 4, atingido: false });
    expect(calcularQuorum('Composição do Conselho', { ...e, pastores_presentes: 0 })).toMatchObject({
      atingido: false,
    });
  });
});
