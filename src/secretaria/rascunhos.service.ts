import { verificarSigiloDosAnexos } from './sigilo-anexos';
import { AssinaturasService } from './assinaturas.service';
import { mesaVigente } from './mesa-assembleia';
import { ForbiddenException } from '@nestjs/common';
import { impressaoDocumental } from './impressao-documental';
import { exigirEscritaDocumental } from './operacao-documental';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { livro_atas, Prisma, registro_livro, registro_livro_natureza, trabalho_renderizacao } from '@prisma/client';
import { PDFDocument, degrees, rgb } from 'pdf-lib';
import { randomUUID } from 'node:crypto';
import { PrivateStorageService } from '../private-storage/private-storage.service';
import { hashAto, transacaoComRetentativa } from '../orgaos/idempotencia';
import { AtorSecretaria, SecretariaBaseService, Tx, json } from './secretaria-base.service';
import { validar, conteudoSchema, configuracaoSchema, imagensDaEstrutura, politicaLivro } from './secretaria.dto';
import { FonteRenderizacao, LimiteExpansaoDocumento, gerarPdf, medirPaginasLivro } from './renderizador';
import { decodificarImagemDocumental, limitePixelsDocumento, logoDocumental } from './imagens-documentais';

import { assinaturasDisponiveis } from './expedicao-estado';
import { SecretariaCadastrosService } from './secretaria-cadastros.service';
import { LivrosService, livrosDisponiveis } from './livros.service';
import { ocorrencias } from './composicao-pagina';
import { resolucoesParaMatriz } from './resolucoes';

type Documento = Awaited<ReturnType<SecretariaBaseService['documento']>>;
type Versao = Documento['versoes'][number];
export type ResolverRascunho = (tx: Tx, d: Documento, v: Versao) => Promise<FonteTrabalho>;
type ArquivoFonte = { id: string; igreja_id: string; tamanho: number; sha256: string };
export type FonteTrabalho = { impressao?: ReturnType<typeof impressaoDocumental>; paginacao?: 'composicao-v2'; fonte: FonteRenderizacao; arquivos: ArquivoFonte[] };
export type SignatarioRenderizacao = Pick<Versao['arrolados'][number], 'assina' | 'pessoa_id'> & { retrato: unknown };
type VersaoFonte = Pick<Versao, 'assunto' | 'data_documento' | 'resolucoes'> & {
  conteudo: unknown; modelo: Pick<NonNullable<Versao['modelo']>, 'modelo_id' | 'configuracao'> | null;
  anexos: Pick<Versao['anexos'][number], 'arquivo_id' | 'arquivo' | 'nome'>[];
};
type Vinculo = { livro: livro_atas; natureza: registro_livro_natureza };
type Finalidade = 'RASCUNHO' | 'MATRIZ_APROVADA' | 'MEDICAO_LIVRO';
type Igreja = FonteRenderizacao['igreja'] & { url_logo: string | null };
export const igrejaSelect = { nome: true, cnpj: true, url_logo: true, cidade: true, estado: true, logradouro: true, numero: true, bairro: true, cep: true, complemento: true } as const;
function chaveRascunho(fonte: FonteTrabalho) {
  if (!fonte.impressao) throw new Error('Rascunho sem impressão documental.');
  return fonte.impressao.regra + ':' + fonte.impressao.sha256;
}

const limiteTentativas = 3;
const conflitoDeFila = (erro: unknown) => erro instanceof Prisma.PrismaClientKnownRequestError
  && erro.code === 'P2002'
  && Array.isArray(erro.meta?.target) && erro.meta.target.includes('versao_id');

@Injectable()
export class RascunhosService {
  constructor(private readonly base: SecretariaBaseService, private readonly storage: PrivateStorageService,
    private readonly cadastros: SecretariaCadastrosService, private readonly livros: LivrosService, readonly assinaturas: AssinaturasService) {}

  private async fonte(tx: Tx, documento: Pick<Documento, 'igreja_id' | 'tipo'>, versao: VersaoFonte, igreja: Igreja, arrolados: SignatarioRenderizacao[], numero: string, contexto: string, finalidade: FonteRenderizacao['finalidade'], vinculo?: Vinculo | null, decisoes?: FonteRenderizacao['resolucoes'], tituloPreservado?: string): Promise<FonteTrabalho> {
    if (!versao.modelo) throw new BadRequestException('A ata legada usa o PDF original do acervo.');
    const titulo = tituloPreservado ?? (await tx.modelo_documento.findUniqueOrThrow({
      where: { id: versao.modelo.modelo_id }, select: { nome: true },
    })).nome;
    const config = validar(configuracaoSchema, versao.modelo.configuracao);
    const conteudo = validar(conteudoSchema, versao.conteudo);
    const decisoesNoTexto = ocorrencias(conteudo.composicao).some(c => config.definicoes?.[c.campo_id]?.origem === 'deliberacoes_reuniao');
    const noCorpo = (r: { referencia_texto_id?: string | null }) => !decisoesNoTexto || r.referencia_texto_id;
    const resolucoes = decisoes ? decisoes.filter(noCorpo) : resolucoesParaMatriz(versao.resolucoes.filter(noCorpo), arrolados);
    const blocos = imagensDaEstrutura(conteudo.estrutura, conteudo.composicao);
    const imagens = new Set(blocos.map(b => b.arquivo_id));
    const arquivos = versao.anexos.filter(x => imagens.has(x.arquivo_id))
      .map(x => ({ id: x.arquivo_id, igreja_id: documento.igreja_id, ...x.arquivo })).sort((a, b) => a.id.localeCompare(b.id));
    const totalBytes = arquivos.reduce((total, arquivo) => total + arquivo.tamanho * blocos.filter(b => b.arquivo_id === arquivo.id).length, 0);
    if (arquivos.length !== imagens.size || totalBytes > 4 * 1024 * 1024) {
      throw new BadRequestException('Vincule todas as imagens à versão. O total permitido é de 4 MB.');
    }
    const signatarios = arrolados.filter(p => p.assina).sort((a, b) => a.pessoa_id.localeCompare(b.pessoa_id)).map(p => {
      const retrato = p.retrato as { nome: string; titulo_institucional?: string; cargos?: { nome: string }[] };
      const cargo = [...new Set([retrato.titulo_institucional, ...(retrato.cargos ?? []).map(c => c.nome)].filter(Boolean))].join(', ');
      return cargo ? `${retrato.nome} — ${cargo}` : retrato.nome;
    });
    const { url_logo, ...dadosIgreja } = igreja;
    return {
      arquivos,
      ...(conteudo.composicao?.versao_formato === 2 && { paginacao: 'composicao-v2' as const }),
      fonte: {
        tipo: documento.tipo, titulo, numero, contexto, finalidade, perfil: config.perfil,
        assunto: versao.assunto,
        registroLivro: politicaLivro(config) !== 'NAO_PERMITE',
        ...(vinculo ? { livro: { numero: vinculo.livro.numero, serie: vinculo.livro.serie, perfil: vinculo.livro.perfil, natureza: vinculo.natureza } } : {}), tiposCampos: config.tipos_campos,
        data: versao.data_documento.toISOString().slice(0, 10), igreja: dadosIgreja,
        logo: await logoDocumental(url_logo), conteudo, signatarios, imagens: {},
        ...(resolucoes.length ? { resolucoes } : {}),
      },
    };
  }

  private async enfileirar(tx: Tx, ator: AtorSecretaria, versao: Versao, revisao: number, finalidade: Finalidade, fonte: FonteTrabalho, medicaoRevisao?: number) {
    const job = await tx.trabalho_renderizacao.create({
      data: { igreja_id: ator.igreja_id, contexto_id: versao.contexto_id, versao_id: versao.id, revisao_documento: revisao, usuario_id: ator.sub, finalidade, chave_fonte: finalidade === 'RASCUNHO' ? chaveRascunho(fonte) : '', fonte: json(fonte), medicao_revisao: medicaoRevisao },
    });
    return this.resumo(job);
  }

  async fonteMatriz(tx: Tx, d: Pick<Documento, 'igreja_id' | 'tipo'>, v: VersaoFonte, igreja: Igreja, arrolados: SignatarioRenderizacao[], numero: string, contexto: string, vinculo?: Vinculo | null, decisoes?: FonteRenderizacao['resolucoes']) {
    const fonte = await this.fonte(tx, d, v, igreja, arrolados, numero, contexto, 'MATRIZ_APROVADA', vinculo, decisoes);
    if (assinaturasDisponiveis()) fonte.fonte.assinaturaSeparada = true;
    try { return { ...fonte, impressao: impressaoDocumental(fonte.fonte, v.anexos) }; }
    catch (erro) {
      if (erro instanceof LimiteExpansaoDocumento) throw new BadRequestException(erro.message);
      throw new BadRequestException('Não foi possível compor a matriz. Confira os campos e as notas da página.');
    }
  }

  enfileirarMatriz(tx: Tx, a: AtorSecretaria, d: Documento, v: Versao, fonte: FonteTrabalho) {
    return this.enfileirar(tx, a, v, d.revisao + 1, 'MATRIZ_APROVADA', fonte);
  }

  private medicaoRecente(tx: Tx, versao: string, revisao?: number) {
    return tx.trabalho_renderizacao.findFirst({
      where: { versao_id: versao, finalidade: 'MEDICAO_LIVRO', medicao_revisao: revisao },
      orderBy: { revisao_documento: 'asc' },
    });
  }

  private mesmaFonte(medicao: trabalho_renderizacao, fonte: FonteTrabalho) {
    const anterior = medicao.fonte as unknown as FonteTrabalho;
    if (anterior.impressao && fonte.impressao) {
      return anterior.impressao.regra === fonte.impressao.regra && anterior.impressao.sha256 === fonte.impressao.sha256;
    }
    // Trabalhos anteriores à regra 1 só permitem comparar a fonte completa que guardaram.
    const comparavel = structuredClone(fonte);
    delete comparavel.impressao;
    if (!anterior.fonte.conteudo.regra_resolucao) delete comparavel.fonte.conteudo.regra_resolucao;
    return hashAto(medicao.fonte as Prisma.JsonObject) === hashAto(json(comparavel) as Prisma.JsonObject);
  }

  async enfileirarMedicao(tx: Tx, a: AtorSecretaria, d: Documento, v: Versao, fonte: FonteTrabalho) {
    const anterior = await this.medicaoRecente(tx, v.id);
    if (anterior?.medicao_revisao === d.revisao && this.mesmaFonte(anterior, fonte)) return this.repetirFalha(tx, anterior);
    // A sequência negativa preserva a chave de rascunhos e matrizes das versões anteriores.
    return this.enfileirar(tx, a, v, (anterior?.revisao_documento ?? 0) - 1, 'MEDICAO_LIVRO', fonte, d.revisao);
  }

  async paginasMedidas(tx: Tx, d: Documento, v: Versao, fonte: FonteTrabalho) {
    const medicao = await this.medicaoRecente(tx, v.id, d.revisao);
    if (medicao?.estado !== 'CONCLUIDO' || !medicao.paginas_medidas || !this.mesmaFonte(medicao, fonte)) {
      throw new BadRequestException('Meça novamente a paginação desta versão antes de aprovar a matriz.');
    }
    return medicao.paginas_medidas;
  }

  fixarPaginacao(fonte: FonteTrabalho, reserva: Pick<registro_livro, 'posicao_fim' | 'posicao_inicio' | 'numero_visivel_inicio'>, anexos: VersaoFonte['anexos']) {
    if (!fonte.fonte.livro) throw new Error('Fonte de matriz sem livro.');
    fonte.fonte.livro.paginas = reserva.posicao_fim - reserva.posicao_inicio + 1;
    fonte.fonte.livro.numeroVisivel = reserva.numero_visivel_inicio;
    fonte.impressao = impressaoDocumental(fonte.fonte, anexos);
  }

  async solicitar(a: AtorSecretaria, id: string, revisao: number, resolver: ResolverRascunho, impressaoEsperada?: string) {
    return transacaoComRetentativa(this.base.prisma, async tx => {
      const d = await this.base.documento(tx, a, id);
      await this.base.preparar(tx, a, d.contexto_id);
      this.base.conferirRevisao(d.revisao, revisao);
      if (d.estado !== 'EM_EDICAO') throw new BadRequestException('Rascunho exige documento em edição.');
      const v = d.versoes.find(x => x.numero === d.versao_atual)!;
      if (a.perfil === 'COMUM') {
        if (v.reuniao_id && d.tipo === 'ATA' && await mesaVigente(tx, { id: v.reuniao_id, igreja_id: a.igreja_id, contexto_id: d.contexto_id }))
          throw new ForbiddenException('A redação desta sessão está sob a mesa.');
        if (!v.modelo) throw new ForbiddenException('O documento exige um modelo com atuação definida.');
        await this.base.autorizarModelo(tx, a, d.contexto_id, v.modelo.configuracao, 'editar', true);
      }
      exigirEscritaDocumental(d.contexto_id);
      const fonte = await resolver(tx, d, v);
      if (impressaoEsperada && fonte.impressao?.sha256 !== impressaoEsperada)
        throw new ConflictException('O conteúdo da prévia mudou. Confira as fontes antes de gerar o PDF.');
      const trabalho = await this.rascunhoAtual(tx, v.id, revisao, fonte);
      const job = trabalho ? await this.repetirFalha(tx, trabalho) : await this.enfileirar(tx, a, v, revisao, 'RASCUNHO', fonte);
      return { ...job, impressao: fonte.impressao };
    }, Prisma.TransactionIsolationLevel.Serializable, conflitoDeFila);
  }

  async solicitarMatriz(a: AtorSecretaria, id: string, versaoId: string) {
    return transacaoComRetentativa(this.base.prisma, async tx => {
      const d = await this.base.documento(tx, a, id);
      await this.base.competente(tx, a, d.contexto_id, 'pode_aprovar');
      const v = d.versoes.find(item => item.id === versaoId && item.congelado_em);
      if (!v) throw new NotFoundException('Versão aprovada não encontrada.');
      const job = await tx.trabalho_renderizacao.findFirst({ where: { versao_id: v.id, finalidade: 'MATRIZ_APROVADA' } });
      const expedicao = await tx.expedicao_documento.findUnique({ where: { versao_id: v.id }, select: { arquivo_final_id: true } });
      if (expedicao?.arquivo_final_id) throw new ConflictException('Esta versão já possui via expedida arquivada.');
      if (job) return this.repetirFalha(tx, job);
      const salva = v.fonte_congelada as unknown as {
        resolucoes_somente_deliberado?: boolean; renderizacao?: FonteTrabalho; igreja?: Igreja; contexto?: { nome: string }; numero?: string; titulo_modelo?: string;
        arrolados?: Versao['arrolados']; registro_livro?: Pick<registro_livro, 'natureza' | 'posicao_inicio' | 'posicao_fim' | 'numero_visivel_inicio'> & {
          numero_livro: number; serie_livro: string;
        };
      } | null;
      if (salva?.renderizacao) return this.enfileirar(tx, a, v, d.revisao, 'MATRIZ_APROVADA', salva.renderizacao);
      if (!v.modelo || !salva?.numero || !salva.contexto?.nome || !salva.igreja?.nome)
        throw new BadRequestException('Não há dados preservados suficientes para reconstruir esta versão.');
      await verificarSigiloDosAnexos(tx, a.igreja_id, a.sub, v.anexos.map(anexo => anexo.arquivo_id));
      const registro = salva.registro_livro;
      if (v.livro_id && (!registro || !v.livro?.perfil))
        throw new BadRequestException('A paginação histórica desta versão não está disponível.');
      const fonte = await this.fonte(tx, d, v, { ...salva.igreja, url_logo: null }, salva.arrolados ?? v.arrolados, salva.numero,
        salva.contexto.nome, 'RECONSTRUCAO', null, undefined, salva.titulo_modelo ?? v.assunto);
      if (!salva.resolucoes_somente_deliberado) {
        for (const r of fonte.fonte.resolucoes ?? []) delete r.somente_deliberado;
      }
      if (registro && v.livro) {
        fonte.fonte.livro = { numero: registro.numero_livro, serie: registro.serie_livro, perfil: v.livro.perfil,
          natureza: registro.natureza, paginas: registro.posicao_fim - registro.posicao_inicio + 1, numeroVisivel: registro.numero_visivel_inicio };
      }
      await this.incorporarImagens(fonte);
      return this.enfileirar(tx, a, v, 0, 'MATRIZ_APROVADA', fonte);
    }, Prisma.TransactionIsolationLevel.Serializable, conflitoDeFila);
  }

  private async repetirFalha(tx: Tx, job: trabalho_renderizacao) {
    if (job.estado !== 'FALHOU') return this.resumo(job);
    const reset = await tx.trabalho_renderizacao.update({
      where: { id: job.id }, data: { estado: 'PENDENTE', tentativas: 0, executar_apos: new Date() },
    });
    return this.resumo(reset);
  }

  private resumo(job: Pick<trabalho_renderizacao, 'id' | 'estado' | 'finalidade' | 'versao_id' | 'revisao_documento' | 'medicao_revisao' | 'paginas_medidas'>) {
    return { id: job.id, estado: job.estado, finalidade: job.finalidade, reconstrucao: job.finalidade === 'MATRIZ_APROVADA' && job.revisao_documento === 0, versao_id: job.versao_id, revisao_documento: job.medicao_revisao ?? job.revisao_documento, paginas_medidas: job.paginas_medidas };
  }

  private visivel(d: Documento, job: trabalho_renderizacao) {
    return job.finalidade === 'MATRIZ_APROVADA' || (d.estado === 'EM_EDICAO' && (job.medicao_revisao ?? job.revisao_documento) === d.revisao &&
      (job.finalidade !== 'MEDICAO_LIVRO' || livrosDisponiveis()));
  }

  async autorizarFontesSalvas(tx: Tx, a: AtorSecretaria, d: Documento, v: Versao) {
    if (v.congelado_em || d.estado !== 'EM_EDICAO' || v.numero !== d.versao_atual) return;
    if (v.reuniao_id) await this.cadastros.reuniao(tx, a, v.reuniao_id);
    if (v.livro_id) await this.livros.autorizado(tx, a, v.livro_id);
    await this.base.conferirMotivador(tx, a, v.motivador_id, d.id, v.id);
    await verificarSigiloDosAnexos(tx, a.igreja_id, a.sub, v.anexos.map(anexo => anexo.arquivo_id));
  }

  private async rascunhoAtual(tx: Tx, versao_id: string, revisao_documento: number, fonte: FonteTrabalho) {
    const where = { versao_id, revisao_documento, finalidade: 'RASCUNHO' };
    const atual = await tx.trabalho_renderizacao.findFirst({ where: { ...where, chave_fonte: chaveRascunho(fonte) } });
    if (atual) return atual;
    const legado = await tx.trabalho_renderizacao.findFirst({ where: { ...where, chave_fonte: '' } });
    return legado && this.mesmaFonte(legado, fonte) ? legado : null;
  }

  async listar(a: AtorSecretaria, documento: string, resolver: ResolverRascunho) {
    return this.base.prisma.$transaction(async tx => {
      await this.base.operador(tx, a, true);
      const d = await this.base.documento(tx, a, documento, true);
      const jobs = await tx.trabalho_renderizacao.findMany({
        where: {
          igreja_id: a.igreja_id, versao_id: { in: d.versoes.map(v => v.id) },
          finalidade: 'MATRIZ_APROVADA',
        },
        select: { id: true, estado: true, finalidade: true, revisao_documento: true, medicao_revisao: true, paginas_medidas: true, versao_id: true, arquivo: { select: { sha256: true, tamanho: true } } },
      });
      const atual = d.versoes.find(v => v.numero === d.versao_atual);
      if (atual) await this.autorizarFontesSalvas(tx, a, d, atual);
      let impressaoRascunho: FonteTrabalho['impressao'];
      if (atual && d.estado === 'EM_EDICAO' && await tx.trabalho_renderizacao.count({ where: { versao_id: atual.id, revisao_documento: d.revisao, finalidade: 'RASCUNHO' } })) {
        const fonte = await resolver(tx, d, atual);
        const job = await this.rascunhoAtual(tx, atual.id, d.revisao, fonte);
        if (job) {
          const arquivo = job.arquivo_id ? await tx.arquivo_privado.findUnique({ where: { id: job.arquivo_id }, select: { sha256: true, tamanho: true } }) : null;
          jobs.push({ ...job, arquivo });
          impressaoRascunho = fonte.impressao;
        }
      }
      const medicao = d.estado === 'EM_EDICAO' && livrosDisponiveis() && atual?.livro_id ? await this.medicaoRecente(tx, atual.id, d.revisao) : null;
      return [...jobs, ...(medicao ? [{ ...medicao, arquivo: null }] : [])].map(job => ({ ...this.resumo(job), ...(job.finalidade === 'RASCUNHO' && { impressao: impressaoRascunho }), sha256: job.arquivo?.sha256 ?? null, tamanho: job.arquivo?.tamanho ?? null }));
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  private async autorizado(tx: Tx, a: AtorSecretaria, documento: string, id: string, resolver: ResolverRascunho) {
    await this.base.operador(tx, a, true);
    const d = await this.base.documento(tx, a, documento, true);
    const job = await tx.trabalho_renderizacao.findFirst({ where: { id, igreja_id: a.igreja_id, versao_id: { in: d.versoes.map(v => v.id) } }, include: { arquivo: true } });
    if (!job) throw new NotFoundException('Artefato não encontrado.');
    let visivel = this.visivel(d, job);
    if (visivel && job.finalidade !== 'MATRIZ_APROVADA') {
      const versao = d.versoes.find(v => v.id === job.versao_id)!;
      await this.autorizarFontesSalvas(tx, a, d, versao);
      if (job.finalidade === 'RASCUNHO') visivel = versao.numero === d.versao_atual && this.mesmaFonte(job, await resolver(tx, d, versao));
    }
    return { job, visivel };
  }

  async consultar(a: AtorSecretaria, documento: string, id: string, resolver: ResolverRascunho) {
    return this.base.prisma.$transaction(async tx => {
      const { job, visivel } = await this.autorizado(tx, a, documento, id, resolver);
      return { ...this.resumo(job), estado: visivel ? job.estado : 'OBSOLETO', disponivel: visivel && !!job.arquivo, sha256: visivel ? job.arquivo?.sha256 ?? null : null };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async baixar(a: AtorSecretaria, documento: string, id: string, resolver: ResolverRascunho) {
    const artefato = await this.base.prisma.$transaction(async tx => {
      const { job, visivel } = await this.autorizado(tx, a, documento, id, resolver);
      if (!visivel || !job.arquivo) throw new NotFoundException('Artefato não disponível.');
      const fonte = job.fonte as unknown as FonteTrabalho;
      await verificarSigiloDosAnexos(tx, a.igreja_id, a.sub, fonte.arquivos.map(i => i.id));
      return { arquivo: job.arquivo, finalidade: job.finalidade, reconstrucao: job.revisao_documento === 0 };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const bytes = await this.storage.readAuthorized(a, artefato.arquivo, 'anexo_documento_consulta');
    return { bytes, nome: artefato.finalidade === 'MATRIZ_APROVADA' ? (artefato.reconstrucao ? 'reconstrucao-documental.pdf' : 'matriz-aprovada.pdf') : 'rascunho.pdf' };
  }

  limparTemporarios() { return this.storage.clearRenderTemps(); }

  private async reservar(lease: string) {
    return this.base.prisma.$transaction(async tx => {
      const [lock] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('provisao:renderizacao:e05')) AS ok`;
      if (!lock.ok) return null;
      const agora = new Date();
      if (await tx.trabalho_renderizacao.findFirst({ where: { estado: 'PROCESSANDO', reserva_ate: { gt: agora } }, select: { id: true } })) return null;
      await tx.trabalho_renderizacao.updateMany({
        where: { estado: 'PROCESSANDO', reserva_ate: { lte: agora }, tentativas: { gte: limiteTentativas } },
        data: { estado: 'FALHOU', reserva_id: null, reserva_ate: null },
      });
      const candidato = await tx.trabalho_renderizacao.findFirst({
        where: { ...(!livrosDisponiveis() ? { finalidade: { not: 'MEDICAO_LIVRO' } } : {}), OR: [{ estado: 'PENDENTE', executar_apos: { lte: agora } }, { estado: 'PROCESSANDO', reserva_ate: { lte: agora } }] },
        orderBy: [{ criado_em: 'asc' }, { id: 'asc' }], select: { id: true },
      });
      if (!candidato) return null;
      return tx.trabalho_renderizacao.update({
        where: { id: candidato.id },
        data: { estado: 'PROCESSANDO', reserva_id: lease, reserva_ate: new Date(Date.now() + 120000), tentativas: { increment: 1 } },
        include: { versao: { select: { numero: true, documento: { select: { estado: true, revisao: true, versao_atual: true } } } } },
      });
    });
  }

  private async concluir(job: trabalho_renderizacao, lease: string, pdf?: Buffer, paginas?: number) {
    await this.base.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM trabalho_renderizacao WHERE id = ${job.id} FOR UPDATE`;
      if (!await tx.trabalho_renderizacao.findFirst({ where: { id: job.id, reserva_id: lease, estado: 'PROCESSANDO' }, select: { id: true } })) return;
      const [documento] = await tx.$queryRaw<{ estado: string; revisao: number; versao_atual: number; numero: number; congelado_em: Date | null }[]>`
        SELECT d.estado, d.revisao, d.versao_atual, v.numero, v.congelado_em
        FROM documento d JOIN documento_versao v ON v.documento_id = d.id
        WHERE v.id = ${job.versao_id} AND v.igreja_id = ${job.igreja_id} FOR UPDATE OF d`;
      const valido = job.finalidade === 'MATRIZ_APROVADA' ? !!documento?.congelado_em :
        documento?.estado === 'EM_EDICAO' && documento.revisao === (job.medicao_revisao ?? job.revisao_documento) && documento.versao_atual === documento.numero;
      const arquivo = valido && pdf
        ? await this.storage.saveArtifact(tx, { sub: job.usuario_id, igreja_id: job.igreja_id }, job.id, pdf)
        : null;
      await tx.trabalho_renderizacao.update({
        where: { id: job.id },
        data: { estado: arquivo || (valido && paginas) ? 'CONCLUIDO' : 'OBSOLETO', arquivo_id: arquivo?.id, paginas_medidas: valido ? paginas : undefined, concluido_em: new Date(), reserva_id: null, reserva_ate: null },
      });
      if (arquivo && job.finalidade === 'MATRIZ_APROVADA' && job.revisao_documento > 0) {
        await this.assinaturas.iniciarColetaDaMatriz(tx, job.versao_id, { sub: job.usuario_id, igreja_id: job.igreja_id });
      }
    }, { timeout: 60000 });
  }

  async pdfConferencia(trabalho: FonteTrabalho) {
    await this.incorporarImagens(trabalho);
    const pdf = await PDFDocument.load(await gerarPdf(trabalho.fonte));
    for (const pagina of pdf.getPages()) pagina.drawText('PRÉVIA PARA CONFERÊNCIA', {
      x: 10, y: 18, size: 9, rotate: degrees(90), color: rgb(0.45, 0.45, 0.45),
    });
    return Buffer.from(await pdf.save()).toString('base64');
  }

  async incorporarImagens(trabalho: FonteTrabalho) {
    const { fonte, arquivos } = trabalho;
    const blocos = imagensDaEstrutura(fonte.conteudo.estrutura, fonte.conteudo.composicao);
    let totalPixels = 0;
    for (const arquivo of arquivos) {
      // A matriz congelada conserva os identificadores para reavaliar o sigilo no download.
      if (fonte.imagens[arquivo.id]) continue;
      const imagem = decodificarImagemDocumental(await this.storage.readVerified(arquivo));
      totalPixels += imagem.pixels * blocos.filter(b => b.arquivo_id === arquivo.id).length;
      if (totalPixels > limitePixelsDocumento) throw new Error('Imagens ultrapassam 32 megapixels.');
      fonte.imagens[arquivo.id] = imagem.uri;
    }
  }

  async executarUm() {
    const lease = randomUUID();
    const job = await this.reservar(lease);
    if (!job) return false;
    try {
      const { documento, numero } = job.versao;
      if (job.finalidade !== 'MATRIZ_APROVADA' && (documento.estado !== 'EM_EDICAO' || documento.revisao !== (job.medicao_revisao ?? job.revisao_documento) || documento.versao_atual !== numero)) {
        await this.concluir(job, lease);
        return true;
      }
      const trabalho = job.fonte as unknown as FonteTrabalho;
      await this.incorporarImagens(trabalho);
      const { fonte } = trabalho;
      const pdf = await gerarPdf(fonte);
      if (job.finalidade === 'MEDICAO_LIVRO') {
        await this.concluir(job, lease, undefined, await medirPaginasLivro(pdf, fonte.livro));
      } else {
        await this.concluir(job, lease, pdf);
      }
    } catch {
      await this.base.prisma.trabalho_renderizacao.updateMany({
        where: { id: job.id, reserva_id: lease, estado: 'PROCESSANDO' },
        data: { estado: job.tentativas >= limiteTentativas ? 'FALHOU' : 'PENDENTE', executar_apos: new Date(Date.now() + 15000 * job.tentativas), reserva_id: null, reserva_ate: null },
      });
    }
    return true;
  }
}
