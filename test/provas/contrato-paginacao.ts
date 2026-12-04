import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import * as ts from 'typescript';
import type { FolhaNotas } from '../../src/secretaria/paginar-notas';

const pastaApi = resolve(__dirname, '../../src/secretaria');
const pastaEditor = resolve(__dirname, '../../../provisao_frontend/src/pages/secretaria/editor');

async function verificar() {
  for (const [arquivo, inicio] of [
    ['motor-imagens.ts', 'export interface FaixaImagem'],
    ['leitura-paginada.ts', 'export const estiloLeitura'],
    ['complementos-leitura.ts', 'const escape'],
  ]) {
    const fontes = [pastaApi, pastaEditor].map((pasta) => {
      const fonte = readFileSync(resolve(pasta, arquivo), 'utf8');
      assert.ok(fonte.includes(inicio), arquivo);
      return fonte.slice(fonte.indexOf(inicio));
    });
    assert.equal(fontes[0], fontes[1], arquivo);
  }
  const browser = await chromium.launch();
  try {
    const resultados: FolhaNotas[][] = [];
    for (const pasta of [pastaEditor, pastaApi]) {
      const fonte = readFileSync(resolve(pasta, 'paginar-notas.ts'), 'utf8');
      const js = ts.transpileModule(fonte, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      });
      const page = await browser.newPage();
      await page.setContent(
        '<main id="corpo"><p>Abertura da reunião</p><div class="quebra"></div><p>Encerramento<sup data-nota="fim">1</sup></p></main><div id="medidor"></div>',
      );
      await page.addScriptTag({ content: 'window.exports = {};\n' + js.outputText });
      const folhas = await page.evaluate(() => {
        const { paginarNotas } = (window as unknown as { exports: typeof import('../../src/secretaria/paginar-notas') })
          .exports;
        return paginarNotas({
          corpo: '#corpo',
          medidor: '#medidor',
          altura: 400,
          numeracaoLinhas: 'continua',
          notas: { fim: { texto: 'Encerramento no dia seguinte.', numero: 1 } },
        });
      });
      assert.equal(folhas.length, 2);
      assert.deepEqual(folhas[0].notas, []);
      assert.deepEqual(
        folhas[1].notas.map((n) => [n.id, n.texto]),
        [['fim', 'Encerramento no dia seguinte.']],
      );
      assert.deepEqual(
        folhas.flatMap((f) => f.numeros?.map((n) => n.numero)),
        [1, 2],
      );
      resultados.push(folhas);
      await page.close();
    }
    assert.deepEqual(resultados[0], resultados[1], 'A prévia e a impressão devem produzir as mesmas folhas.');
  } finally {
    await browser.close();
  }
}
void verificar().catch((erro: unknown) => {
  console.error(erro);
  process.exitCode = 1;
});
