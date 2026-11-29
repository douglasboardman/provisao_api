import { aplicarConjunto, campoEquivalente } from './aplicar-conjunto';
import { paginaDoConjunto, ConteudoCabecalhoRodape } from './cabecalhos-rodapes.dto';
import { paginaTextoSchema } from './composicao-pagina';
import { randomUUID } from 'node:crypto';

const origem = (): ConteudoCabecalhoRodape => ({ versao_formato: 2, fonte: 'Noto Sans', tamanho_pt: 14,
  altura_minima_cm: { cabecalho: 3, rodape: 0 }, espacamento_cm: { cabecalho: { superior: 0, inferior: 0.5 }, rodape: { superior: 0, inferior: 0 } },
  cabecalho: [{ tipo: 'paragrafo', alinhamento: 'centro', estilo: 'titulo', trechos: [{ tipo: 'texto', texto: 'Identidade' }] }], rodape: [] });
describe('Aplicação independente de cabeçalho e rodapé', () => {
  it('materializa herança, limpa região vazia e preserva corpo, notas e configuração global', () => {
    const fonte = origem(), destino = paginaDoConjunto(origem()), nota = randomUUID();
    destino.pagina.fonte = 'Noto Serif'; destino.pagina.tamanho_pt = 10; destino.pagina.margens_cm.esquerda = 3;
    destino.corpo = [{ tipo: 'paragrafo', alinhamento: 'justificado', trechos: [{ tipo: 'texto', texto: 'Texto do documento' }, { tipo: 'referencia_nota', nota_id: nota }] }];
    destino.notas = { [nota]: { texto: 'Nota preservada' } }; destino.rodape = structuredClone(destino.cabecalho);
    const antes = structuredClone(destino), aplicado = aplicarConjunto(destino, fonte);
    expect(destino).toEqual(antes); expect(aplicado.corpo).toEqual(destino.corpo); expect(aplicado.notas).toEqual(destino.notas);
    expect(aplicado.pagina.fonte).toBe('Noto Serif'); expect(aplicado.pagina.margens_cm.esquerda).toBe(3);
    expect(aplicado.rodape).toEqual([]);
    expect(aplicado.cabecalho[0]).toMatchObject({ trechos: [{ fonte: 'Noto Sans', tamanho_pt: 18.900000000000002 }] });
    expect(fonte.cabecalho[0]).not.toHaveProperty('trechos.0.fonte');
  });
  it('recusa a composição sem espaço útil no destino, sem mutação', () => {
    const destino = paginaDoConjunto(origem()); destino.pagina.margens_cm.superior = 25;
    const antes = structuredClone(destino);
    expect(() => aplicarConjunto(destino, origem())).toThrow('não cabem'); expect(destino).toEqual(antes);
  });
  it('normaliza v1 sem modificar corpo e compara mapeamento independentemente da ordem das propriedades', () => {
    const destino = paginaDoConjunto(origem());
    const { altura_minima_cm: _, ...pagina } = destino.pagina;
    const aplicado = aplicarConjunto(paginaTextoSchema.parse({ ...destino, versao_formato: 1, pagina }), origem());
    expect(aplicado.versao_formato).toBe(2); expect(aplicado.corpo).toEqual(destino.corpo);
    const a = { nome: 'Campo', tipo: 'texto' as const, multiplo: false, origem: 'igreja' as const, mapeamento: { cadastro: 'igreja', propriedade: 'nome', transformacao: null } };
    expect(campoEquivalente(a, { ...a, mapeamento: { transformacao: null, propriedade: 'nome', cadastro: 'igreja' } })).toBe(true);
    expect(campoEquivalente(a, { ...a, multiplo: true })).toBe(false);
  });
});
