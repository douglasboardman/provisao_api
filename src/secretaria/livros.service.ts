import type { CamposAbertura, CamposEncerramento } from './campos-termo';
import { verificarImagensDasMatrizes } from './sigilo-anexos';
import { permissoesAtasDaConta } from './sigilo-ata';
import { selecionarDocumentos, tabelasDocumentais } from './selecao-documental';
import { cancelarExpedicao } from './expedicao-estado';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { livro_atas, livro_estado, Prisma, registro_livro_natureza } from '@prisma/client';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { z } from 'zod';
import { featureEnabled } from '../feature-flags/feature-flags';
import { createHash } from 'node:crypto';
import { hojeDaIgreja } from '../orgaos/relogio-igreja';
import { ComposicaoService } from '../orgaos/composicao.service';
import { arquivoSemVinculoDeExpedicao, PrivateStorageService } from '../private-storage/private-storage.service';
import { capacidadeEmFaces, faceDoLivro, reservarPosicao, termoDeLivro, totaisLivro } from './livro-paginacao';
import { AtorSecretaria, dataCivil, json, SecretariaBaseService, Tx } from './secretaria-base.service';
import * as dto from './secretaria.dto';

const cadastro = z.object({
  ...dto.chave,
  contexto_id: z.uuid(),
  serie: dto.codigo,
  numero: z.number().int().min(1).max(2147483647),
  capacidade_folhas: z.number().int().min(1).max(1000),
  faces_por_folha: z.union([z.literal(1), z.literal(2)]),
  fonte_normativa: dto.texto,
  restrito: z.boolean(),
});
const criarSchema = cadastro
  .extend({
    modalidade: z.enum(['PARA_ENCADERNACAO', 'ELETRONICO']),
    perfil: z.enum(['CONCILIO_IPB_2025', 'LOCAL_V1']),
    reserva_exame: z.number().int().nonnegative().max(2000),
  })
  .strict();
const naturezaTermoLegado = z.enum(['ABERTURA', 'ENCERRAMENTO']);
const termoLegadoSchema = z.strictObject({
  natureza: naturezaTermoLegado,
  arquivo_id: z.uuid(),
  data_original: dto.dia.optional(),
  teor: z.string().trim().min(1).max(200000),
  assinante: dto.nome,
  cargo_assinante: dto.nome.optional(),
  observacoes: dto.texto.optional(),
});
const importarSchema = cadastro
  .extend({
    data_historica: dto.dia.optional(),
    arquivo_historico_id: z.uuid().optional(),
    termos_legados: z.array(termoLegadoSchema).max(2).optional(),
    autoridade: dto.nome,
    evidencia: dto.texto,
  })
  .strict()
  .refine(v => v.arquivo_historico_id || v.termos_legados?.length, 'Envie o PDF do acervo ou ao menos um termo legado.')
  .refine(v => !v.termos_legados || new Set(v.termos_legados.map(t => t.natureza)).size === v.termos_legados.length, 'Envie um termo por natureza.');
const referenciaIPB = 'Manual Presbiteriano 2025, Regulamento para Confecção de Atas, arts. 2 a 8, 11 e 20.';
const transicaoSchema = dto.comandoSchema.extend({ motivo: dto.texto }).strict();
const complementoSchema = transicaoSchema.extend({ versao_id: z.uuid() }).strict();

type Documento = Awaited<ReturnType<SecretariaBaseService['documento']>>;
type Versao = Documento['versoes'][number];
type LivroVinculado = { livro: livro_atas; natureza: registro_livro_natureza };
import { atasPendentesLivro } from './numeracao-ata-livro';

type Transicao = 'suspender' | 'retomar' | 'preparar-encerramento' | 'desistir-encerramento';
const transicoes = {
  suspender: { de: ['ABERTO'], para: 'SUSPENSO' },
  retomar: { de: ['SUSPENSO'], para: 'ABERTO' },
  'preparar-encerramento': { de: ['ABERTO', 'SUSPENSO'], para: 'EM_ENCERRAMENTO' },
  'desistir-encerramento': { de: ['EM_ENCERRAMENTO'], para: 'ABERTO' },
} as const;

function bytesManifesto(manifesto: Prisma.JsonValue) {
  const ordenar = (valor: Prisma.JsonValue): Prisma.JsonValue => {
    if (Array.isArray(valor)) return valor.map(ordenar);
    if (!valor || typeof valor !== 'object') return valor;
    return Object.fromEntries(
      Object.keys(valor)
        .sort()
        .map((chave) => [chave, ordenar(valor[chave]!)]),
    );
  };
  return Buffer.from(JSON.stringify(ordenar(manifesto)), 'utf8');
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function livrosDisponiveis() {
  return featureEnabled('secretaria') && featureEnabled('livros');
}

export function exigirLivros() {
  if (!livrosDisponiveis()) throw new NotFoundException('Recurso de livros indisponível.');
}

@Injectable()
export class LivrosService {
  constructor(
    private readonly base: SecretariaBaseService,
    private readonly storage: PrivateStorageService,
    private readonly composicao: ComposicaoService,
  ) {}

  async autorizado(tx: Tx, a: AtorSecretaria, id: string) {
    const livro = await tx.livro_atas.findFirst({ where: { id, igreja_id: a.igreja_id } });
    if (
      !livro ||
      (livro.restrito &&
        !(await this.base.concessoes(tx, a, livro.contexto_id)).some((c) => c.pode_consultar_restritos))
    ) {
      throw new NotFoundException('Livro indisponível nesta igreja.');
    }
    await this.base.contexto(tx, a, livro.contexto_id);
    return livro;
  }

  private async podeLerAtasRestritas(tx: Tx, a: AtorSecretaria, contextoId: string) {
    return (await permissoesAtasDaConta(tx, a.igreja_id, a.sub)).get(contextoId)?.ler === true;
  }

  private registros(tx: Tx, id: string) {
    return tx.registro_livro.findMany({ where: { livro_id: id }, orderBy: { ordem: 'asc' } });
  }

  private async evento(
    tx: Tx,
    a: AtorSecretaria,
    livro: livro_atas,
    tipo: string,
    ato: { motivo: string; autoridade: string; evidencia: string },
  ) {
    const operador = await this.base.operador(tx, a);
    const competencias = await this.base.concessoes(tx, a, livro.contexto_id);
    await tx.evento_livro.create({
      data: {
        igreja_id: a.igreja_id,
        contexto_id: livro.contexto_id,
        livro_id: livro.id,
        operador_id: a.sub,
        tipo,
        ...ato,
        retrato: json({
          nome: operador.nome_usuario,
          perfil: operador.perfil,
          pessoa_id: operador.pessoa_id,
          competencias: competencias.filter((c) => c.pode_aprovar).map((c) => c.id),
        }),
      },
    });
  }

  private async identidade(tx: Tx, a: AtorSecretaria, v: z.infer<typeof cadastro>) {
    const contexto = await this.base.contexto(tx, a, v.contexto_id);
    if (v.restrito) await this.base.competente(tx, a, v.contexto_id, 'pode_consultar_restritos');
    if (
      await tx.livro_atas.findFirst({
        where: { igreja_id: a.igreja_id, contexto_id: v.contexto_id, serie: v.serie, numero: v.numero },
      })
    ) {
      throw new ConflictException('O número já pertence a esta série do titular.');
    }
    const { idempotencia: _, ...dados } = cadastro.parse(v);
    return { contexto, dados: { ...dados, igreja_id: a.igreja_id, titular: contexto.orgao?.nome ?? contexto.nome } };
  }

  criar(a: AtorSecretaria, dados: unknown) {
    exigirLivros();
    const v = dto.validar(criarSchema, dados);
    if (capacidadeEmFaces(v) <= 2 + v.reserva_exame)
      throw new BadRequestException(
        'Informe capacidade para os dois termos, a reserva de exame e ao menos uma face de ata.',
      );
    return this.criarComando(a, 'LIVRO_CRIAR', v, async (tx) => {
      await this.base.preparar(tx, a, v.contexto_id);
      const { contexto, dados } = await this.identidade(tx, a, v);
      if (
        v.perfil === 'CONCILIO_IPB_2025' &&
        (contexto.orgao?.tipo !== 'CONSELHO' ||
          v.modalidade !== 'PARA_ENCADERNACAO' ||
          v.capacidade_folhas < 50 ||
          v.capacidade_folhas > 100)
      ) {
        throw new BadRequestException(
          'O perfil de concílios exige Conselho, livro para encadernação e capacidade de 50 a 100 folhas.',
        );
      }
      const livro = await tx.livro_atas.create({
        data: {
          ...dados,
          fonte_normativa: v.perfil === 'CONCILIO_IPB_2025' ? referenciaIPB : dados.fonte_normativa,
          perfil: v.perfil,
          modalidade: v.modalidade,
          reserva_exame: v.reserva_exame,
        },
      });
      return { id: livro.id, revisao: livro.revisao };
    });
  }

  importar(a: AtorSecretaria, dados: unknown) {
    exigirLivros();
    const v = dto.validar(importarSchema, dados);
    return this.criarComando(a, 'LIVRO_IMPORTAR', v, async (tx) => {
      await this.base.competente(tx, a, v.contexto_id, 'pode_aprovar');
      const { dados } = await this.identidade(tx, a, v);
      if (v.data_historica && v.data_historica > (await hojeDaIgreja(tx, a.igreja_id)))
        throw new BadRequestException('Data histórica posterior ao dia atual.');
      if (v.arquivo_historico_id) await this.conferirPdfHistorico(tx, a, v.arquivo_historico_id);
      const livro = await tx.livro_atas.create({
        data: {
          ...dados,
          perfil: 'ACERVO_HISTORICO',
          modalidade: 'FISICO_DIGITALIZADO',
          reserva_exame: 0,
          estado: 'ENCERRADO',
          arquivo_historico_id: v.arquivo_historico_id,
          data_historica: v.data_historica ? dataCivil(v.data_historica) : null,
        },
      });
      await this.evento(tx, a, livro, 'IMPORTAR_ACERVO', {
        autoridade: v.autoridade,
        evidencia: v.evidencia,
        motivo: 'Cadastro de acervo físico histórico',
      });
      for (const termo of v.termos_legados ?? []) await this.salvarTermoLegado(tx, a, livro, termo);
      return { id: livro.id, revisao: livro.revisao };
    });
  }

  private async conferirPdfHistorico(tx: Tx, a: AtorSecretaria, id: string) {
    const arquivo = await tx.arquivo_privado.findFirst({
      where: {
        id, igreja_id: a.igreja_id, usuario_id: a.sub,
        artefatos_documento: { none: {} }, anexos_documento: { none: {} },
        imagens_modelo: { none: {} }, imagens_modelo_rascunho: { none: {} },
        imagens_cabecalho_rodape: { none: {} }, imagens_cabecalho_rodape_rascunho: { none: {} },
        livros_historicos: { none: {} }, registros_livro: { none: {} }, matrizes_assinadas: { none: {} },
        ...arquivoSemVinculoDeExpedicao,
      },
    });
    if (!arquivo) throw new BadRequestException('Envie um PDF digitalizado ainda disponível no armazenamento privado.');
    const bytes = await this.storage.readVerified(arquivo);
    if (bytes.subarray(0, 5).toString() !== '%PDF-')
      throw new BadRequestException('Envie o original digitalizado em PDF.');
    return bytes;
  }

  private async salvarTermoLegado(tx: Tx, a: AtorSecretaria, livro: livro_atas, termo: z.infer<typeof termoLegadoSchema>) {
    if (livro.modalidade !== 'FISICO_DIGITALIZADO')
      throw new BadRequestException('Termos legados pertencem ao acervo físico digitalizado.');
    const { data_original, ...dados } = termo;
    if (data_original && data_original > await hojeDaIgreja(tx, livro.igreja_id))
      throw new BadRequestException('A data original do termo é posterior ao dia atual.');
    const chave = { livro_id: livro.id, natureza: termo.natureza };
    if (await tx.termo_livro_legado.findUnique({ where: { livro_id_natureza: chave }, select: { natureza: true } }))
      throw new ConflictException('O livro já tem um termo legado desta natureza.');
    const bytes = await this.conferirPdfHistorico(tx, a, termo.arquivo_id);
    const pdf = await PDFDocument.load(bytes).catch(() => null);
    if (!pdf?.getPageCount()) throw new BadRequestException('O original digitalizado deve ser um PDF válido com páginas.');
    await tx.termo_livro_legado.create({
      data: {
        ...dados, ...chave, igreja_id: livro.igreja_id, contexto_id: livro.contexto_id,
        data_original: data_original ? dataCivil(data_original) : null,
      },
    });
    await this.evento(tx, a, livro, 'IMPORTAR_TERMO_LEGADO', {
      autoridade: termo.assinante, evidencia: 'Original digitalizado e teor transcrito',
      motivo: termo.natureza === 'ABERTURA' ? 'Termo de abertura legado' : 'Termo de encerramento legado',
    });
  }

  async importarTermoLegado(a: AtorSecretaria, id: string, dados: unknown) {
    exigirLivros();
    const v = dto.validar(termoLegadoSchema.extend(dto.chave), dados);
    try {
      return await this.base.comando(a, 'LIVRO_IMPORTAR_TERMO', id, v, async tx => {
        const livro = await this.autorizado(tx, a, id);
        await this.base.competente(tx, a, livro.contexto_id, 'pode_aprovar');
        const { idempotencia: _, ...termo } = v;
        await this.salvarTermoLegado(tx, a, livro, termo);
        return { id, revisao: livro.revisao };
      });
    } catch (erro) {
      if (erro instanceof Prisma.PrismaClientKnownRequestError && erro.code === 'P2002')
        throw new ConflictException('O termo ou o PDF já está vinculado ao acervo.');
      throw erro;
    }
  }

  async baixarTermoLegado(a: AtorSecretaria, id: string, tipo: string) {
    exigirLivros();
    const natureza = dto.validar(naturezaTermoLegado, tipo);
    const termo = await this.base.prisma.$transaction(async tx => {
      await this.base.operador(tx, a);
      const livro = await this.autorizado(tx, a, id);
      return tx.termo_livro_legado.findFirst({
        where: { livro_id: livro.id, igreja_id: livro.igreja_id, contexto_id: livro.contexto_id, natureza },
        select: { arquivo: true },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    if (!termo) throw new NotFoundException('Termo legado indisponível.');
    return this.storage.readAuthorized(a, termo.arquivo);
  }

  private async criarComando<T extends { contexto_id: string; idempotencia: string }>(
    a: AtorSecretaria,
    operacao: string,
    v: T,
    executar: (tx: Tx) => Promise<{ id: string; revisao: number }>,
  ) {
    try {
      return await this.base.comando(a, operacao, v.contexto_id, v, executar);
    } catch (erro) {
      if (
        erro instanceof Prisma.PrismaClientKnownRequestError &&
        erro.code === 'P2002' &&
        Array.isArray(erro.meta?.target) &&
        erro.meta.target.includes('numero')
      ) {
        return this.base.comando(a, operacao, v.contexto_id, v, executar);
      }
      throw erro;
    }
  }

  listar(
    a: AtorSecretaria,
    contexto: string,
    pagina: number,
    vinculo?: { serie?: string; restrito: boolean; estado?: livro_estado; modalidade?: 'FISICO_DIGITALIZADO' },
  ) {
    exigirLivros();
    return this.base.prisma.$transaction(
      async (tx) => {
        await this.base.operador(tx, a);
        await this.base.contexto(tx, a, contexto);
        const podeRestritos = (await this.base.concessoes(tx, a, contexto)).some((c) => c.pode_consultar_restritos);
        if (vinculo?.restrito && !podeRestritos) return [];
        return tx.livro_atas.findMany({
          where: {
            igreja_id: a.igreja_id,
            contexto_id: contexto,
            ...(podeRestritos ? { restrito: vinculo?.restrito } : { restrito: false }),
            ...(vinculo ? { serie: vinculo.serie, modalidade: vinculo.modalidade, estado: vinculo.estado ?? { not: 'ENCERRADO' } } : {}),
          },
          select: {
            id: true,
            titular: true,
            serie: true,
            numero: true,
            estado: true,
            revisao: true,
            restrito: true,
            capacidade_folhas: true,
            faces_por_folha: true,
            modalidade: true,
            perfil: true,
          },
          orderBy: [{ numero: 'desc' }, { serie: 'asc' }],
          skip: pagina * 30,
          take: 30,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  detalhe(a: AtorSecretaria, id: string) {
    exigirLivros();
    return this.base.prisma.$transaction(
      async (tx) => {
        await this.base.operador(tx, a);
        const livro = await this.autorizado(tx, a, id);
        const podeLerAtasRestritas = await this.podeLerAtasRestritas(tx, a, livro.contexto_id);
        const sigilo: Prisma.documentoWhereInput = podeLerAtasRestritas ? {} : { NOT: { tipo: 'ATA', restrito: true } };
        const registros = await tx.registro_livro.findMany({
          where: { livro_id: id },
          orderBy: { ordem: 'asc' },
          include: {
            versao: { select: { documento_id: true, numero: true, assunto: true, documento: { select: { restrito: true, tipo: true } } } },
            arquivo: { select: { sha256: true } },
          },
        });
        const [termos, eventos, complementos, atasLegadas, termosLegados] = await Promise.all([
          tx.documento_versao.findMany({
            where: { livro_id: id, documento: { ...sigilo, excluido_em: null }, modelo: { finalidade: { in: ['TERMO_ABERTURA', 'TERMO_ENCERRAMENTO'] } } },
            select: {
              id: true,
              assunto: true,
              numero: true,
              modelo: { select: { finalidade: true } },
              documento: { select: { id: true, estado: true, versao_atual: true } },
            },
            orderBy: [{ data_documento: 'asc' }, { id: 'asc' }],
          }),
          tx.evento_livro.findMany({
            where: { livro_id: id },
            select: {
              id: true,
              tipo: true,
              motivo: true,
              autoridade: true,
              evidencia: true,
              retrato: true,
              criado_em: true,
            },
            orderBy: [{ criado_em: 'desc' }, { id: 'asc' }],
            take: 100,
          }),
          tx.complemento_livro.findMany({
            where: { livro_id: id, versao: { documento: sigilo } },
            include: {
              versao: {
                select: { documento_id: true, numero: true, assunto: true, documento: { select: { estado: true } } },
              },
            },
            orderBy: { criado_em: 'asc' },
          }),
          tx.documento_versao.findMany({
            where: { livro_id: id, igreja_id: a.igreja_id, contexto_id: livro.contexto_id,
              legada_superada: false, documento: { tipo: 'ATA', estado: 'LEGADA_CONFERIDA', ...sigilo } },
            select: { documento_id: true, numero_original: true, assunto: true, data_documento: true, folhas_legadas: true },
            orderBy: [{ data_documento: 'asc' }, { numero_original: 'asc' }, { id: 'asc' }],
          }),
          tx.termo_livro_legado.findMany({
            where: { livro_id: id },
            select: { natureza: true, data_original: true, teor: true, assinante: true, cargo_assinante: true, observacoes: true },
            orderBy: { natureza: 'asc' },
          }),
        ]);
        await tx.logs_atividades.create({
          data: {
            igreja_id: livro.igreja_id,
            usuario_id: a.sub,
            acao: 'CONSULTA',
            tabela_afetada: 'livro_atas',
            registro_id: id,
          },
        });
        const { manifesto: _, ...resumo } = livro;
        return {
          ...resumo,
          atas_pendentes: await atasPendentesLivro(tx, livro, podeLerAtasRestritas),
          numeros_cancelados: await tx.reserva_ata_livro.findMany({
            where: { livro_id: id, igreja_id: a.igreja_id, contexto_id: livro.contexto_id, cancelada_em: { not: null }, documento: sigilo },
            select: { numero: true, cancelada_em: true, motivo: true }, orderBy: { numero: 'asc' },
          }),
          capacidade_faces: capacidadeEmFaces(livro),
          totais: livro.modalidade === 'FISICO_DIGITALIZADO' ? null : totaisLivro(livro, registros),
          registros: registros.filter(r => podeLerAtasRestritas || r.versao.documento.tipo !== 'ATA' || !r.versao.documento.restrito).map((r) => ({
            ...r,
            inicio: faceDoLivro(livro, r.posicao_inicio),
            fim: faceDoLivro(livro, r.posicao_fim),
          })),
          termos,
          termos_legados: termosLegados,
          eventos,
          complementos,
          atas_legadas: atasLegadas,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  transicao(a: AtorSecretaria, id: string, acao: Transicao, dados: unknown) {
    exigirLivros();
    const v = dto.validar(transicaoSchema, dados);
    return this.base.comando(a, 'LIVRO_' + acao.toUpperCase(), id, v, async (tx) => {
      const livro = await this.autorizado(tx, a, id);
      await this.base.competente(tx, a, livro.contexto_id, 'pode_aprovar');
      this.base.conferirRevisao(livro.revisao, v.revisao);
      const regra = transicoes[acao];
      if (!regra.de.some((anterior) => anterior === livro.estado))
        throw new BadRequestException('Transição inválida para o estado atual do livro.');
      if (acao === 'preparar-encerramento') {
        const registros = await this.registros(tx, id);
        if (registros.some((r) => r.estado === 'RESERVADO'))
          throw new BadRequestException('Resolva todas as reservas antes de preparar o encerramento.');
        if ((await atasPendentesLivro(tx, livro)).length) throw new BadRequestException('Conclua, transfira ou cancele as atas numeradas em aberto antes do encerramento.');
        reservarPosicao(livro, registros, 'ENCERRAMENTO', 1);
      }
      if (acao === 'desistir-encerramento') {
        const termo = await this.termoAtual(tx, id, 'TERMO_ENCERRAMENTO');
        if (termo) {
          await cancelarExpedicao(tx, termo.id);
          await this.cancelarReserva(tx, termo.id);
          await tx.documento.update({
            where: { id: termo.documento_id },
            data: { estado: 'CANCELADO', revisao: { increment: 1 } },
          });
        }
      }
      const atualizado = await tx.livro_atas.update({
        where: { id },
        data: {
          estado: regra.para,
          revisao: { increment: 1 },
          motivo_encerramento: acao === 'preparar-encerramento' ? v.motivo : null,
        },
      });
      await this.evento(tx, a, livro, acao.toUpperCase(), {
        motivo: v.motivo,
        autoridade: v.autoridade,
        evidencia: v.evidencia,
      });
      return { id, revisao: atualizado.revisao };
    });
  }

  private async termoAtual(tx: Tx, livro: string, finalidade: string) {
    const termos = await tx.documento_versao.findMany({
      where: {
        livro_id: livro,
        modelo: { finalidade },
        documento: { estado: { notIn: ['CANCELADO', 'ANULADO'] } },
      },
      select: { id: true, documento_id: true, numero: true, documento: { select: { versao_atual: true } } },
    });
    return termos.find((t) => t.numero === t.documento.versao_atual);
  }

  async validarVinculo(
    tx: Tx,
    a: AtorSecretaria,
    contexto: string,
    restrito: boolean,
    modelo: NonNullable<Versao['modelo']>,
    config: dto.ConfiguracaoModelo,
    entrada: dto.VersaoInput,
    atualId?: string,
  ): Promise<LivroVinculado | null> {
    const termo = dto.finalidadeTermo(modelo.finalidade);
    if (termo && modelo.tipo !== 'OUTRO')
      throw new BadRequestException('Termos de abertura e encerramento devem ser documentos do tipo OUTRO.');
    if (entrada.livro_id || termo) exigirLivros();
    const politica = dto.politicaLivro(config);
    if (!entrada.livro_id) {
      if (termo || (livrosDisponiveis() && politica === 'OBRIGATORIO'))
        throw new BadRequestException('Selecione o livro para esta versão do documento.');
      return null;
    }
    if (!termo && politica === 'NAO_PERMITE') throw new BadRequestException('O modelo não permite registro em livro.');
    const livro = await this.autorizado(tx, a, entrada.livro_id);
    const conservaLivroDaAta = modelo.tipo === 'ATA' && atualId && livro.restrito !== restrito &&
      await tx.documento_versao.findFirst({ where: { id: atualId, igreja_id: a.igreja_id, contexto_id: contexto, livro_id: livro.id }, select: { id: true } });
    if (
      livro.contexto_id !== contexto ||
      (livro.restrito !== restrito && !conservaLivroDaAta) ||
      (modelo.tipo === 'ATA' && livro.serie !== config.perfil)
    ) {
      throw new BadRequestException('Titular, série ou classificação de acesso incompatível com o livro.');
    }
    const estado = termo === 'ABERTURA' ? 'EM_PREPARACAO' : termo === 'ENCERRAMENTO' ? 'EM_ENCERRAMENTO' : 'ABERTO';
    if (livro.estado !== estado)
      throw new BadRequestException(
        termo ? 'Termo incompatível com o estado do livro.' : 'Somente livros abertos recebem novas inclusões.',
      );
    if (termo) {
      const anterior = await this.termoAtual(tx, livro.id, modelo.finalidade);
      if (anterior && anterior.id !== atualId)
        throw new ConflictException('O livro já tem um termo ativo desta finalidade.');
      if (
        termo === 'ENCERRAMENTO' &&
        livro.aberto_em &&
        dataCivil(entrada.data_documento) < (await this.dataMinimaEncerramento(tx, livro.id))
      ) {
        throw new BadRequestException('Data de encerramento anterior a um registro efetivado.');
      }
    }
    const natureza =
      termo ??
      (modelo.tipo === 'ATA' ? 'ATA_ORIGINAL' : modelo.finalidade === 'TERMO_EXAME' ? 'EXAME' : 'OUTRO_AUTORIZADO');
    if (termo) Object.assign(entrada.conteudo.campos, await this.camposTermo(tx, livro, termo));
    return { livro, natureza };
  }

  private async dataMinimaEncerramento(tx: Tx, id: string) {
    const registro = await tx.documento_versao.findFirstOrThrow({
      where: { livro_id: id, registro_livro: { estado: 'EFETIVADO' } },
      orderBy: { data_documento: 'desc' },
      select: { data_documento: true },
    });
    return registro.data_documento;
  }

  async camposTermo(tx: Tx, livro: livro_atas, natureza: 'ABERTURA' | 'ENCERRAMENTO'): Promise<Record<string, string>> {
    const comuns = {
      NUMERO_LIVRO: String(livro.numero),
      CAPACIDADE_FOLHAS: String(livro.capacidade_folhas),
      TITULAR: livro.titular,
      SERIE_LIVRO: livro.serie,
      MODALIDADE_LIVRO: livro.modalidade === 'ELETRONICO' ? 'eletrônico' : 'para encadernação',
    };
    if (natureza === 'ABERTURA') return { ...comuns, TITULAR_LIVRO: livro.titular, CAPACIDADE_FOLHAS_LIVRO: String(livro.capacidade_folhas) } satisfies CamposAbertura;
    const registros = await this.registros(tx, livro.id);
    if (registros.some((r) => r.estado === 'RESERVADO' && r.natureza !== 'ENCERRAMENTO'))
      throw new BadRequestException('Há reservas pendentes no inventário.');
    const inventario = registros.filter((r) => r.natureza !== 'ENCERRAMENTO');
    const previsto = reservarPosicao(livro, inventario, 'ENCERRAMENTO', 1);
    const totais = totaisLivro(livro, [...inventario, { ...previsto, estado: 'EFETIVADO', natureza: 'ENCERRAMENTO' }]);
    const numerados = inventario.filter((r) => r.estado === 'EFETIVADO' && r.natureza !== 'ABERTURA');
    return {
      ...comuns,
      FOLHAS_UTILIZADAS: String(totais.folhas_utilizadas),
      PAGINAS_UTILIZADAS: String(totais.paginas_utilizadas),
      TOTAL_ATAS: String(totais.total_atas),
      SALDO_FOLHAS: String(totais.saldo_folhas),
      SALDO_FACES: String(totais.saldo_faces),
      INTERVALO_REGISTROS: numerados.length
        ? `${numerados[0].posicao_inicio - 1} a ${numerados.at(-1)!.posicao_fim - 1}`
        : 'sem páginas numeradas',
      MOTIVO_ENCERRAMENTO: livro.motivo_encerramento!,
    } satisfies CamposEncerramento;
  }

  async conferirResponsabilidade(tx: Tx, vinculo: LivroVinculado, entrada: dto.VersaoInput) {
    if (vinculo.livro.perfil !== 'CONCILIO_IPB_2025' || !termoDeLivro(vinculo.natureza)) return;
    return this.conferirPresidenciaTermo(tx, vinculo.livro.igreja_id, entrada.data_documento, entrada.conteudo.arrolados);
  }

  private async presidenciaTermo(tx: Tx, igreja_id: string, dia: string) {
    const data = dataCivil(dia);
    const presidencia = await tx.presidencia_conselho.findMany({
      where: { igreja_id, inicio: { lte: data }, OR: [{ fim: null }, { fim: { gt: data } }] },
      select: { id: true, oficial: { select: { pessoa_id: true, pessoa: { select: { nome_completo: true } } } } },
    });
    const presidente = presidencia.length === 1 && presidencia[0].oficial.pessoa_id;
    const composicao = await this.composicao.consultarNaTransacao(tx, igreja_id, 'CONSELHO', dia);
    if (!presidente || !composicao.membros.some(p => p.pessoa_id === presidente && !p.revisao_pendente)) return null;
    return { presidencia_id: presidencia[0].id, pessoa_id: presidente, nome: presidencia[0].oficial.pessoa.nome_completo };
  }

  async conferirPresidenciaTermo(tx: Tx, igreja_id: string, dia: string, arrolados: dto.VersaoInput['conteudo']['arrolados']) {
    const titular = await this.presidenciaTermo(tx, igreja_id, dia);
    const presidente = titular?.pessoa_id;
    if (!titular ||
      !arrolados.some(
        (p) => p.pessoa_id === presidente && p.assina && p.obrigatorio && p.papeis.includes('PRESIDENTE'),
      )
    ) {
      throw new BadRequestException(
        'O termo do Conselho exige o presidente institucional em exercício como signatário obrigatório.',
      );
    }
    return { presidencia_id: titular.presidencia_id, pessoa_id: titular.pessoa_id };
  }

  async responsaveisAbertura(tx: Tx, contexto: Awaited<ReturnType<SecretariaBaseService['contexto']>>, livro: livro_atas,
    dia: string, config: dto.ConfiguracaoModelo, preparadorId?: string | null) {
    const data = dataCivil(dia);
    const orgao = contexto.tipo === 'ASSEMBLEIA_GERAL' ? { tipo: 'CONSELHO' as const, ativo: true } : { id: contexto.orgao_id!, ativo: true };
    const substituto = config.atuacao?.substituicao_assinatura?.substituto;
    const ocupacoes = await tx.ocupacao_cargo.findMany({ where: { igreja_id: livro.igreja_id,
      cargo: { ativo: true, orgao, OR: [{ codigo: { in: ['PRIMEIRO_SECRETARIO', 'SECRETARIO'] } }, ...(substituto ? [{ id: substituto }] : [])] },
      inicio: { lte: data }, OR: [{ fim: null }, { fim: { gt: data } }],
      AND: [{ OR: [{ termino_previsto: null }, { termino_previsto: { gte: data } }] }],
    }, select: { pessoa_id: true, cargo_id: true, pessoa: { select: { nome_completo: true } } } });
    const papeis = await this.base.atuacao.papeisPorPessoa(tx, contexto, ocupacoes.map(o => o.pessoa_id), dia);
    const elegiveis = ocupacoes.filter(o => papeis.get(o.pessoa_id)?.has(o.cargo_id));
    function unico(grupo: typeof ocupacoes) {
      const titular = grupo[0];
      return titular && new Set(grupo.map(o => o.pessoa_id)).size === 1 ? { pessoa_id: titular.pessoa_id, nome: titular.pessoa.nome_completo } : null;
    }
    const titulares = elegiveis.filter(o => o.cargo_id !== substituto);
    const suplente = unico(elegiveis.filter(o => o.cargo_id === substituto));
    const secretario = suplente && (suplente.pessoa_id === preparadorId || !titulares.length) ? suplente : unico(titulares);
    const preparador = preparadorId ? await tx.pessoas.findFirst({ where: { id: preparadorId, igreja_id: livro.igreja_id }, select: { nome_completo: true } }) : null;
    const presidente = livro.perfil === 'CONCILIO_IPB_2025' ? await this.presidenciaTermo(tx, livro.igreja_id, dia) : null;
    const pendencias: string[] = [];
    if (!secretario) pendencias.push('Confira o cargo e a vigência do secretário responsável pelo livro na data do termo.');
    if (!preparador) pendencias.push('Vincule uma pessoa à conta que prepara o termo.');
    if (!presidente && livro.perfil === 'CONCILIO_IPB_2025') pendencias.push('Confira a presidência institucional do Conselho na data do termo.');
    return { preparador: preparador && { pessoa_id: preparadorId!, nome: preparador.nome_completo },
      secretario, titulares: [unico(titulares), suplente].filter(p => p !== null),
      presidente: presidente && { pessoa_id: presidente.pessoa_id, nome: presidente.nome }, pendencias };
  }

  conferirSecretarioAbertura(abertura: { titulares: { pessoa_id: string }[] }, arrolados: dto.VersaoInput['conteudo']['arrolados']) {
    const signatarios = arrolados.filter(p => p.assina && p.obrigatorio && p.papeis.includes('SECRETARIO'));
    if (signatarios.length !== 1 || !abertura.titulares.some(p => p.pessoa_id === signatarios[0].pessoa_id)) {
      throw new BadRequestException('Indique o secretário em exercício na data do termo como signatário obrigatório.');
    }
  }

  async fixarTermo(tx: Tx, vinculo: LivroVinculado | null) {
    if (!vinculo || !termoDeLivro(vinculo.natureza)) return;
    await tx.livro_atas.update({ where: { id: vinculo.livro.id }, data: { revisao: { increment: 1 } } });
  }

  async preverReserva(tx: Tx, { livro, natureza }: LivroVinculado, paginas: number) {
    return reservarPosicao(livro, await this.registros(tx, livro.id), natureza, paginas);
  }

  async reservar(tx: Tx, vinculo: LivroVinculado, v: Versao, paginas: number) {
    const { livro, natureza } = vinculo;
    const posicao = await this.preverReserva(tx, vinculo, paginas);
    return tx.registro_livro.create({
      data: {
        ...posicao,
        natureza,
        igreja_id: livro.igreja_id,
        contexto_id: livro.contexto_id,
        livro_id: livro.id,
        versao_id: v.id,
      },
    });
  }

  async cancelarReserva(tx: Tx, versao: string) {
    await tx.registro_livro.updateMany({
      where: { versao_id: versao, estado: 'RESERVADO' },
      data: { estado: 'CANCELADO', cancelado_em: new Date() },
    });
  }

  candidatosComplemento(a: AtorSecretaria, id: string, pagina: number, filtros?: Record<string, string>) {
    exigirLivros();
    return this.base.prisma.$transaction(
      async (tx) => {
        await this.base.operador(tx, a);
        const livro = await this.autorizado(tx, a, id);
        await this.base.competente(tx, a, livro.contexto_id, 'pode_aprovar');
        if (livro.estado !== 'ENCERRADO')
          throw new BadRequestException('Atos complementares são vinculados ao acervo encerrado.');
        const podeLerAtasRestritas = livro.restrito && await this.podeLerAtasRestritas(tx, a, livro.contexto_id);
        const escopo = Prisma.sql`${tabelasDocumentais}
          JOIN modelo_documento_versao m ON m.id = v.modelo_versao_id
        WHERE v.igreja_id = ${livro.igreja_id} AND v.contexto_id = ${livro.contexto_id} AND d.restrito = ${livro.restrito}
          AND (NOT d.restrito OR d.tipo <> 'ATA' OR ${podeLerAtasRestritas})
          AND d.estado IN ('APROVADO','EXPEDIDO') AND v.numero = d.versao_atual AND v.congelado_em IS NOT NULL AND v.livro_id IS NULL
          AND ((v.retifica_versao_id IS NULL AND m.finalidade IN ('TERMO_EXAME','RETIFICACAO')) OR EXISTS (
            SELECT 1 FROM registro_livro r WHERE r.livro_id = ${id} AND r.versao_id = v.retifica_versao_id AND r.estado = 'EFETIVADO'))
          AND NOT EXISTS (SELECT 1 FROM complemento_livro c WHERE c.livro_id = ${id} AND c.versao_id = v.id)
        `;
        if (filtros) return selecionarDocumentos(tx, escopo, filtros, false, livro.restrito ? [livro.contexto_id] : []);
        const candidatos = await tx.$queryRaw<{ id: string; assunto: string; numero: number }[]>`
        SELECT v.id, v.assunto, v.numero ${escopo}
        ORDER BY d.criado_em DESC, v.id ASC
        LIMIT 30 OFFSET ${pagina * 30}`;
        return candidatos;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  complementar(a: AtorSecretaria, id: string, dados: unknown) {
    exigirLivros();
    const v = dto.validar(complementoSchema, dados);
    return this.base.comando(a, 'LIVRO_COMPLEMENTAR', id, v, async (tx) => {
      const livro = await this.autorizado(tx, a, id);
      await this.base.competente(tx, a, livro.contexto_id, 'pode_aprovar');
      this.base.conferirRevisao(livro.revisao, v.revisao);
      const versao = await tx.documento_versao.findFirst({
        where: { id: v.versao_id, igreja_id: livro.igreja_id, contexto_id: livro.contexto_id },
        include: { modelo: true, documento: true },
      });
      if (
        livro.estado !== 'ENCERRADO' ||
        !versao?.congelado_em ||
        !['APROVADO', 'EXPEDIDO'].includes(versao.documento.estado) ||
        versao.numero !== versao.documento.versao_atual ||
        versao.documento.restrito !== livro.restrito ||
        (versao.documento.tipo === 'ATA' && versao.documento.restrito && !await this.podeLerAtasRestritas(tx, a, livro.contexto_id)) ||
        versao.livro_id ||
        !versao.modelo ||
        (versao.modelo.finalidade !== 'TERMO_EXAME' &&
          versao.modelo.finalidade !== 'RETIFICACAO' &&
          !versao.retifica_versao_id)
      ) {
        throw new BadRequestException(
          'Vincule uma versão aprovada de exame ou retificação do mesmo titular e classificação a um livro encerrado.',
        );
      }
      if (
        versao.retifica_versao_id &&
        !(await tx.registro_livro.findFirst({
          where: { livro_id: id, versao_id: versao.retifica_versao_id, estado: 'EFETIVADO' },
        }))
      ) {
        throw new BadRequestException('A versão retificada não integra este livro.');
      }
      const anterior = await tx.complemento_livro.findUnique({
        where: { livro_id_versao_id: { livro_id: id, versao_id: versao.id } },
      });
      if (anterior) throw new ConflictException('A versão já é um complemento deste livro.');
      await tx.complemento_livro.create({
        data: { livro_id: id, contexto_id: livro.contexto_id, igreja_id: livro.igreja_id, versao_id: versao.id },
      });
      await this.evento(tx, a, livro, 'COMPLEMENTAR', {
        motivo: v.motivo,
        autoridade: v.autoridade,
        evidencia: v.evidencia,
      });
      return { id, versao_id: versao.id };
    });
  }

  /**
   * Integração interna da expedição. E07 valida as assinaturas e chama este método na mesma transação que grava EXPEDIDO.
   * O artefato deve conter as faces destinadas ao livro. Comprovantes extras são arquivados à parte.
   */
  async efetivarExpedicao(tx: Tx, a: AtorSecretaria, versaoId: string, arquivoId: string) {
    exigirLivros();
    const registro = await tx.registro_livro.findFirst({
      where: { versao_id: versaoId, igreja_id: a.igreja_id },
      include: { livro: true, versao: { include: { documento: true } } },
    });
    if (!registro) {
      if (
        await tx.documento_versao.findFirst({
          where: { id: versaoId, igreja_id: a.igreja_id, livro_id: { not: null } },
        })
      )
        throw new BadRequestException('Versão vinculada sem reserva de livro.');
      return;
    }
    const { livro, natureza, versao } = registro;
    if (registro.estado === 'EFETIVADO' && registro.arquivo_id === arquivoId) return;
    if (
      registro.estado !== 'RESERVADO' ||
      versao.documento.estado !== 'EXPEDIDO' ||
      versao.documento.versao_atual !== versao.numero ||
      !versao.congelado_em
    ) {
      throw new BadRequestException('A efetivação exige a reserva da versão expedida.');
    }
    if ((natureza === 'ABERTURA' && livro.estado !== 'EM_PREPARACAO') ||
        (natureza === 'ENCERRAMENTO' && livro.estado !== 'EM_ENCERRAMENTO') ||
        (natureza !== 'ABERTURA' && natureza !== 'ENCERRAMENTO' && !['ABERTO', 'SUSPENSO'].includes(livro.estado))) {
      throw new BadRequestException('Estado do livro impede a efetivação desta reserva.');
    }
    const matriz = await tx.trabalho_renderizacao.findFirst({
      where: { versao_id: versaoId, finalidade: 'MATRIZ_APROVADA', estado: 'CONCLUIDO' },
      include: { arquivo: true },
    });
    if (!matriz?.arquivo) throw new BadRequestException('Matriz da reserva indisponível.');
    await this.storage.readVerified(matriz.arquivo);
    const arquivo = await tx.arquivo_privado.findFirstOrThrow({ where: { id: arquivoId, igreja_id: a.igreja_id } });
    const pdf = await PDFDocument.load(await this.storage.readVerified(arquivo));
    if (pdf.getPageCount() !== registro.posicao_fim - registro.posicao_inicio + 1)
      throw new BadRequestException('O artefato expedido diverge da paginação reservada.');
    const agora = new Date();
    await tx.registro_livro.update({
      where: { id: registro.id },
      data: { arquivo_id: arquivo.id, estado: 'EFETIVADO', efetivado_em: agora },
    });
    if (natureza === 'ABERTURA') {
      await tx.livro_atas.update({ where: { id: livro.id }, data: { estado: 'ABERTO', aberto_em: agora } });
    }
    if (natureza === 'ENCERRAMENTO') {
      const registros = await tx.registro_livro.findMany({
        where: { livro_id: livro.id, estado: 'EFETIVADO' },
        orderBy: { ordem: 'asc' },
        include: {
          arquivo: true,
          versao: { select: { documento_id: true, numero: true } },
        },
      });
      const totais = totaisLivro(livro, await this.registros(tx, livro.id));
      if (totais.pendencias || !registros.some((r) => r.natureza === 'ABERTURA'))
        throw new BadRequestException('Inventário de encerramento incompleto.');
      for (const r of registros) await this.storage.readVerified(r.arquivo!);
      const manifesto = {
        formato: 1,
        livro: {
          id: livro.id,
          titular: livro.titular,
          numero: livro.numero,
          serie: livro.serie,
          capacidade_folhas: livro.capacidade_folhas,
          faces_por_folha: livro.faces_por_folha,
          motivo: livro.motivo_encerramento,
        },
        totais,
        registros: registros.map((r) => ({
          ordem: r.ordem,
          natureza: r.natureza,
          posicao_inicio: r.posicao_inicio,
          posicao_fim: r.posicao_fim,
          numero_visivel_inicio: r.numero_visivel_inicio,
          documento_id: r.versao.documento_id,
          versao_id: r.versao_id,
          versao: r.versao.numero,
          arquivo_id: r.arquivo_id,
          sha256: r.arquivo!.sha256,
        })),
      };
      await tx.livro_atas.update({
        where: { id: livro.id },
        data: {
          estado: 'ENCERRADO',
          encerrado_em: agora,
          manifesto: json(manifesto),
          manifesto_sha256: sha256(bytesManifesto(manifesto)),
        },
      });
    }
  }

  async baixarRegistro(a: AtorSecretaria, id: string, registroId: string) {
    exigirLivros();
    const item = await this.base.prisma.$transaction(
      async (tx) => {
        await this.base.operador(tx, a);
        const livro = await this.autorizado(tx, a, id);
        const registro = await tx.registro_livro.findFirst({
          where: { id: registroId, livro_id: livro.id, igreja_id: livro.igreja_id, estado: 'EFETIVADO' },
          include: { arquivo: true, versao: { select: { documento: { select: { restrito: true, tipo: true } } } } },
        });
        const doc = registro?.versao.documento;
        if (doc?.tipo === 'ATA' && doc.restrito && !await this.podeLerAtasRestritas(tx, a, livro.contexto_id))
          throw new NotFoundException('Original indisponível.');
        if (registro) await verificarImagensDasMatrizes(tx, a.igreja_id, a.sub, [registro.versao_id]);
        return registro;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    if (!item?.arquivo) throw new NotFoundException('Original indisponível.');
    return this.storage.readAuthorized(a, item.arquivo);
  }

  async baixar(a: AtorSecretaria, id: string, tipo: 'historico' | 'manifesto' | 'compilacao') {
    exigirLivros();
    const livro = await this.base.prisma.$transaction(
      async (tx) => {
        await this.base.operador(tx, a);
        const livro = await this.autorizado(tx, a, id);
        // O PDF histórico é indivisível. Na compilação bastam os registros efetivados que ela contém.
        const vinculo: Prisma.documento_versaoWhereInput = tipo === 'historico' ? { livro_id: id } : { registro_livro: { livro_id: id, estado: 'EFETIVADO' } };
        const restrita = await tx.documento_versao.findFirst({
          where: { ...vinculo, igreja_id: a.igreja_id, contexto_id: livro.contexto_id, documento: { tipo: 'ATA', restrito: true } },
          select: { id: true },
        });
        if (restrita && !await this.podeLerAtasRestritas(tx, a, livro.contexto_id))
          throw new NotFoundException('Arquivo indisponível no acervo.');
        const volume = await tx.livro_atas.findUniqueOrThrow({
          where: { id },
          include: {
            arquivo_historico: true,
            registros: { where: { estado: 'EFETIVADO' }, orderBy: { ordem: 'asc' }, include: { arquivo: true } },
          },
        });
        if (tipo === 'compilacao')
          await verificarImagensDasMatrizes(tx, a.igreja_id, a.sub, volume.registros.map(r => r.versao_id));
        return volume;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    if (tipo === 'historico' && livro.arquivo_historico) return this.storage.readAuthorized(a, livro.arquivo_historico);
    if (livro.estado !== 'ENCERRADO' || !livro.manifesto || tipo === 'historico') {
      throw new NotFoundException('Arquivo indisponível no acervo.');
    }
    const manifesto = bytesManifesto(livro.manifesto);
    if (sha256(manifesto) !== livro.manifesto_sha256)
      throw new ConflictException('Integridade do manifesto de fechamento inválida.');
    const dadosManifesto = livro.manifesto as { registros: { arquivo_id: string; sha256: string }[] };
    if (
      dadosManifesto.registros.length !== livro.registros.length ||
      livro.registros.some(
        (r, i) =>
          r.arquivo?.id !== dadosManifesto.registros[i].arquivo_id ||
          r.arquivo.sha256 !== dadosManifesto.registros[i].sha256,
      )
    ) {
      throw new ConflictException('Os artefatos divergem do manifesto de fechamento.');
    }
    let resposta: Buffer;
    if (tipo === 'manifesto') {
      resposta = manifesto;
    } else {
      if (livro.registros.reduce((total, r) => total + (r.arquivo?.tamanho ?? 0), 0) > 50 * 1024 * 1024) {
        throw new BadRequestException(
          'A compilação excede 50 MB. Os originais continuam disponíveis no índice do livro.',
        );
      }
      const compilacao = await PDFDocument.create();
      const capa = compilacao.addPage();
      const fonte = await compilacao.embedFont(StandardFonts.Helvetica);
      capa.drawText('Compilação para leitura', { x: 50, y: 760, size: 20, font: fonte });
      capa.drawText(`Livro ${livro.numero} - ${livro.serie}`, { x: 50, y: 725, size: 12, font: fonte });
      capa.drawText('Consulte os arquivos originais para verificar assinaturas.', {
        x: 50,
        y: 700,
        size: 11,
        font: fonte,
      });
      let posicao = 1;
      for (const r of livro.registros) {
        const original = await PDFDocument.load(await this.storage.readVerified(r.arquivo!));
        const paginas = await compilacao.copyPages(original, original.getPageIndices());
        if (r.posicao_inicio < posicao || paginas.length !== r.posicao_fim - r.posicao_inicio + 1)
          throw new ConflictException('Posições do acervo divergentes.');
        for (; posicao < r.posicao_inicio; posicao++)
          compilacao.addPage([paginas[0].getWidth(), paginas[0].getHeight()]);
        for (const pagina of paginas) compilacao.addPage(pagina);
        posicao += paginas.length;
      }
      resposta = Buffer.from(await compilacao.save());
    }
    await this.base.prisma.logs_atividades.create({
      data: {
        igreja_id: a.igreja_id,
        usuario_id: a.sub,
        acao: 'DOWNLOAD',
        tabela_afetada: 'livro_atas',
        registro_id: id,
        dados_novos: { tipo },
      },
    });
    return resposta;
  }
}
