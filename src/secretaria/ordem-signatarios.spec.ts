import { randomUUID } from 'node:crypto';
import { impressaoDocumental } from './impressao-documental';
import { signatariosDaMatriz, signatariosOrdenados } from './ordem-signatarios';
import { pendenciasConteudo } from './pendencias-tramitacao';
import { configuracaoSchema, type VersaoInput } from './secretaria.dto';

describe('Assinaturas da ata', () => {
  const [presidente, primeiro, segundo, redator] = Array.from({ length: 4 }, () => randomUUID()).sort();
  const config = configuracaoSchema.parse({
    perfil: 'ATA',
    contexto: 'ORGAO',
    motivador: 'OPCIONAL',
    resolucoes: 'OPCIONAL',
    papeis_obrigatorios: [],
    cargos_obrigatorios: [],
    campos_obrigatorios: [],
  });
  const arrolados = [segundo, redator, presidente, primeiro].map((pessoa_id) => ({
    pessoa_id,
    assina: true,
    obrigatorio: true,
    papeis: ['PARTICIPANTE'],
    cargos_ids: [],
    cargo_id: null,
    responsavel: pessoa_id === presidente,
    fundamento: '',
    retrato: { nome: 'Homônimo' },
  }));
  const ata: VersaoInput['conteudo'] = {
    teor: 'Ata da reunião',
    campos: {},
    arrolados,
    anexos: [],
    redator_ata: { pessoa_id: redator },
  };
  const participantes = [{ pessoa_id: presidente, presente: true, papeis: ['PRESIDENTE'], retrato: {} }];
  const ids = (lista: { pessoa_id: string }[]) => lista.map((p) => p.pessoa_id);

  it('coloca o redator antes dos demais e quem presidiu por último, mesmo com os IDs na ordem oposta', () => {
    const visitante = { ...arrolados[0], pessoa_id: randomUUID(), assina: false, obrigatorio: false };
    expect(ids(signatariosOrdenados([...arrolados, visitante], ata, participantes))).toEqual([
      redator,
      primeiro,
      segundo,
      presidente,
    ]);
    expect(ids(signatariosOrdenados(arrolados))).toEqual([presidente, primeiro, segundo, redator]);
  });

  it('prioriza a mesa definida na ata e reconhece a presidência institucional na falta de indicação', () => {
    const lista = arrolados.map((p) =>
      p.pessoa_id === primeiro
        ? { ...p, retrato: { ...p.retrato, titulo_institucional: 'Presidente do Conselho' } }
        : p,
    );
    expect(ids(signatariosOrdenados(lista, ata))).toEqual([redator, presidente, segundo, primeiro]);
    expect(ids(signatariosOrdenados(lista, ata, participantes))).toEqual([redator, primeiro, segundo, presidente]);
    const alterada = { ...ata, mesa_ata: { PRESIDENTE: segundo } };
    expect(ids(signatariosOrdenados(lista, alterada, participantes))).toEqual([redator, presidente, primeiro, segundo]);
    const cargo = arrolados.map((p) =>
      p.pessoa_id === presidente ? { ...p, retrato: { ...p.retrato, cargos: [{ funcao: 'PRESIDENTE' }] } } : p,
    );
    expect(ids(signatariosOrdenados(cargo, ata))).toEqual([redator, primeiro, segundo, presidente]);
  });

  it('mantém uma só linha quando a mesma pessoa redige e preside', () => {
    expect(ids(signatariosOrdenados(arrolados, { ...ata, mesa_ata: { PRESIDENTE: redator } }))).toEqual([
      redator,
      presidente,
      primeiro,
      segundo,
    ]);
  });

  it('exige o redator como assinante obrigatório para formalizar a ata, inclusive com outros signatários', () => {
    const faltas = (dados: typeof ata) => pendenciasConteudo(config, dados, null, 0, { ata: true });
    expect(faltas({ ...ata, redator_ata: null })).toContainEqual(expect.objectContaining({ destino: 'redator-ata' }));
    for (const assina of [true, false]) {
      const lista = arrolados.map((p) => (p.pessoa_id === redator ? { ...p, obrigatorio: false, assina } : p));
      expect(faltas({ ...ata, arrolados: lista })).toContainEqual({
        destino: 'arrolados',
        mensagem: 'Inclua o redator da ata como signatário obrigatório.',
      });
    }
    expect(faltas(ata)).toEqual([]);
    expect(pendenciasConteudo(config, { ...ata, redator_ata: null }, null, 0)).toEqual([]);
  });

  it('associa as linhas da matriz às pessoas mesmo com nomes iguais e preserva a ordem das matrizes antigas', () => {
    const ordem = [redator, primeiro, segundo, presidente];
    const versao = { arrolados, fonte_congelada: { renderizacao: { fonte: { ordem_signatarios: ordem } } } };
    expect(ids(signatariosDaMatriz(versao))).toEqual(ordem);
    expect(ids(signatariosDaMatriz({ arrolados, fonte_congelada: {} }))).toEqual([...ordem].sort());
    expect(() => signatariosDaMatriz({ ...versao, arrolados: arrolados.slice(1) })).toThrow('divergem');
    const fonte = {
      tipo: 'ATA' as const,
      titulo: 'Ata',
      numero: '1',
      data: '2026-11-15',
      igreja: { nome: 'Igreja' },
      conteudo: ata,
      imagens: {},
      signatarios: arrolados.map((p) => p.retrato.nome),
    };
    const imprimir = (ordem_signatarios?: string[]) => impressaoDocumental({ ...fonte, ordem_signatarios }, []);
    expect(imprimir(ordem)).not.toEqual(imprimir([...ordem].reverse()));
    expect(imprimir([...ordem].sort())).toEqual(imprimir());
  });
});
