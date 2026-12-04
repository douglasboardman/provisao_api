import type { VersaoInput } from './secretaria.dto';
import { classificarPresentesDaMesa, contarComparecentes, sincronizarPresencasDaMesa } from './comparecimento-ata';
import { calcularQuorum } from './regras-modelo-reuniao';

describe('comparecimento da ata', () => {
  it('separa visitantes, membros e votantes e aplica a composição mínima do Conselho', () => {
    const habilitados = new Set(['pastor', 'regente1', 'regente2', 'regente3']);
    const pastores = new Set(['pastor']);
    const regentes = new Set(['regente1', 'regente2', 'regente3']);
    const membros = new Set(['membro', ...regentes]);
    const listas = { geral: ['visitante', 'membro', 'regente1'], mesa: ['pastor', 'regente1'] };
    const antes = contarComparecentes(listas, habilitados, pastores, regentes, membros);
    expect(antes).toEqual({ presentes: 4, membros_presentes: 2, universo: 4, habilitados_presentes: 2,
      pastores_presentes: 1, regentes_presentes: 1, regentes_exercicio: 3 });
    expect(calcularQuorum('Composição e maioria absoluta', antes)).toEqual({ minimo: 3, atingido: false });
    listas.geral.push('regente2');
    const depois = contarComparecentes(listas, habilitados, pastores, regentes, membros);
    expect(calcularQuorum('Composição e maioria absoluta', depois)).toEqual({ minimo: 3, atingido: true });
  });

  it('permite à mesa classificar seus presentes e preserva a filiação e a ordem das pessoas externas', () => {
    const conteudo: VersaoInput['conteudo'] = { teor: '', campos: {}, anexos: [], arrolados: [],
      comparecimento: { automatico: true, listas: { geral: ['ana'], convidados: ['externo', 'ana', 'outro'] } } };
    const alterar = (id: string, ids: string[]) => classificarPresentesDaMesa(conteudo, [{ id: 'convidados', nome: 'Convidados' }],
      { [id]: ids }, new Set(['ana', 'beto', 'ausente']), new Set(['ana', 'beto']));
    alterar('convidados', ['beto']);
    expect(conteudo.comparecimento?.listas).toEqual({ geral: ['ana'], convidados: ['externo', 'outro', 'beto'] });
    expect(() => alterar('desconhecida', [])).toThrow('Classifique somente');
    expect(() => alterar('convidados', ['ausente'])).toThrow('Classifique somente');
    expect(() => alterar('convidados', ['externo'])).toThrow('Classifique somente');
  });

  it('atualiza as listas pela mesa mantendo a classificação de quem continua presente', () => {
    const registro = { automatico: true, listas: { geral: ['a'], convidados: ['a', 'b'] }, nomes: { a: 'Ana', b: 'Beto' } };
    sincronizarPresencasDaMesa(registro, [
      { pessoa_id: 'a', presente: false, retrato: { nome: 'Ana' } },
      { pessoa_id: 'b', presente: true, retrato: { nome: 'Beto' } },
      { pessoa_id: 'c', presente: true, retrato: { nome: 'Caio' } },
    ]);
    expect(registro.listas).toEqual({ geral: ['c'], convidados: ['b'] });
    expect(registro.nomes).toEqual({ b: 'Beto', c: 'Caio' });
  });
});
