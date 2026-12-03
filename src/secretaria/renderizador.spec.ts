import { impressaoDocumental } from './impressao-documental';
import { spawnSync } from 'node:child_process';
import { gerarPdf, htmlDocumento, FonteRenderizacao } from './renderizador';
import { conteudoSchema } from './secretaria.dto';

const fonte = (): FonteRenderizacao => ({ tipo: 'OUTRO', titulo: 'Ofício', numero: '1000/2026/CONS', data: '2026-11-17', igreja: { nome: 'Igreja São José', cidade: 'São Paulo' }, conteudo: { teor: 'Olá {{DESTINATARIO}}', campos: { DESTINATARIO: '<script>alert(1)</script>' }, anexos: [], arrolados: [], estrutura: { cabecalho: [], corpo: [{ tipo: 'TABELA', linhas: [['ação', 'oração']] }, { tipo: 'IMAGEM', arquivo_id: 'img', descricao: 'Imagem' }, { tipo: 'ASSINATURAS' }], rodape: [] } }, imagens: { img: 'http://127.0.0.1/private' }, signatarios: ['José'] });

describe('renderização de rascunho', () => {
  it('escapa texto e campos e não inclui imagens externas', () => {
    const html = htmlDocumento(fonte());
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('http://127.0.0.1');
    expect(html).toContain('1000/2026/CONS');
    expect(html).toContain('RASCUNHO');
  });
  it('formata campos tipados e distingue a matriz aprovada do rascunho', () => {
    const f = fonte();
    f.finalidade = 'MATRIZ_APROVADA';
    f.tiposCampos = { DATA: 'DATA', VALOR: 'NUMERO', ATIVO: 'SIM_NAO' };
    f.conteudo.campos = { DATA: '2026-11-17', VALOR: '-0.75', ATIVO: 'NAO' };
    f.conteudo.teor = '{{DATA}} · {{VALOR}} · {{ATIVO}}';
    const html = htmlDocumento(f);
    expect(html).toContain('17/11/2026 · -0,75 · Não');
    expect(html).toContain('Matriz aprovada');
    expect(html).not.toContain('RASCUNHO');
  });
  it('apresenta o rodapé institucional no HTML e no PDF da correspondência clássica', async () => {
    const f = fonte();
    f.igreja.logradouro = 'Rua das Flores';
    f.igreja.cnpj = '12.345.678/0001-00';
    const html = htmlDocumento(f, true);
    const pdf = await gerarPdf(f);
    const texto = spawnSync('pdftotext', ['-layout', '-', '-'], { input: pdf, encoding: 'utf8' });
    expect(texto.status).toBe(0);
    for (const trecho of ['Rua das Flores', 'CNPJ 12.345.678/0001-00']) {
      expect(html).toContain(trecho);
      expect(texto.stdout).toContain(trecho);
      expect(htmlDocumento(f)).not.toContain(trecho);
    }
  }, 30000);
  it('rejeita blocos desconhecidos e conteúdo inesperado', () => {
    expect(conteudoSchema.safeParse({ teor: '', campos: {}, anexos: [], arrolados: [], estrutura: { cabecalho: [], corpo: [{ tipo: 'HTML', html: '<script />' }], rodape: [] } }).success).toBe(false);
  });
});

describe('impressão digital da resolução documental', () => {
  it('desconsidera a marca de rascunho, campos sem ocorrência e a ordem de consulta dos anexos', () => {
    const f = fonte();
    const anexos = ['a', 'b'].map(id => ({ arquivo_id: id, nome: id, arquivo: { sha256: id, tamanho: 10 } }));
    const inicial = impressaoDocumental(f, anexos);
    f.finalidade = 'RASCUNHO';
    f.conteudo.campos.TELEFONE = 'telefone cadastral';
    expect(impressaoDocumental(f, [...anexos].reverse())).toEqual(inicial);
    f.conteudo.campos.DESTINATARIO = 'Outra pessoa';
    expect(impressaoDocumental(f, anexos)).not.toEqual(inicial);
    f.conteudo.campos.DESTINATARIO = fonte().conteudo.campos.DESTINATARIO;
    anexos[0].arquivo.sha256 = 'outro conteúdo';
    expect(impressaoDocumental(f, anexos)).not.toEqual(inicial);
  });

  it('considera o signatário e a numeração visível das folhas reservadas', () => {
    const f = fonte();
    f.livro = { numero: 1, serie: 'Atas', perfil: 'CONCILIO_IPB_2025', natureza: 'ATA_ORIGINAL', paginas: 2, numeroVisivel: 5 };
    const inicial = impressaoDocumental(f, []);
    f.livro.numeroVisivel = 7;
    expect(impressaoDocumental(f, [])).not.toEqual(inicial);
    f.livro.numeroVisivel = 5;
    f.signatarios = ['Outra pessoa'];
    expect(impressaoDocumental(f, [])).not.toEqual(inicial);
  });
});
