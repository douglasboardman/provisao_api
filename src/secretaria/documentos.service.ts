import type { ResponsaveisAbertura } from './campos-termo';
import { descreverCampos } from './descritores-campos';
import { normalizarTextoAta } from './normalizar-texto-ata';
import { bloquearMinuta, registrarEditor } from './sessao-editor-documento';
import { conferenciaDocumental, exigirConferencia } from './impressao-documental';
import { exigirEscritaDocumental, registrarEventoDocumental } from './operacao-documental';
import { retratosArrolados, apresentacaoArrolados } from './retratos-arrolados';
import { ReferenciasAtaService } from './referencias-ata.service';
import { contextosDasAtasRestritas, visibilidadeDocumentosSql } from './visibilidade-documentos';
import { permissoesAtasDaConta } from './sigilo-ata';
import { verificarSigiloDosAnexos } from './sigilo-anexos';
import { orgaosJuvenisRestritos } from '../orgaos/acesso-sociedades';
import { ForbiddenException } from '@nestjs/common';
import { aplicarMesa, conferirApuracoes, conferirVotacao, mesaVigente } from './mesa-assembleia';
import { cancelarNumeroAta, identificacaoAtaLivro, identificacaoDocumento, numeroDaMinuta, numerarAta, reservarNumeroNoLivro } from './numeracao-ata-livro';
import { isDeepStrictEqual } from 'node:util';
import { permissoesModelo } from './atuacao-modelo.service';
import { ocorrencias, itensCampo } from './composicao-pagina';

import { exigirEditorPagina } from './liberacao-editor';
import { copiarOrigem, resolverOrigem, versoesElegiveis } from './encadeamento';
import { mesaComRetratos } from './mesa-da-ata';
import { ordemCongelada, signatariosOrdenados } from './ordem-signatarios';
import { resolverComparecimento, sincronizarParticipantesAta } from './comparecimento-ata';
import { prepararCampos } from './campos-documento';
import { dadosConsolidadosAta, pendenciasConteudo, pendenciasMesa, pendenciasAssinaturasReuniao, type PendenciaTramitacao } from './pendencias-tramitacao';
import { campoDestinatarios, resolverDestinatarios } from './destinatarios';
import { z } from 'zod';
import { buscaNumero, contextoDocumental, numeroFormatado, pautaDocumental, selecionarDocumentos, tabelasDocumentais, tituloModeloHistorico } from './selecao-documental';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { Prisma, type documento, type documento_versao } from '@prisma/client';
import { SecretariaBaseService, AtorSecretaria, Tx, dataCivil, estadosConsultaDocumental, json } from './secretaria-base.service';
import { planejamentoDaReuniao, SecretariaCadastrosService } from './secretaria-cadastros.service';
import { transacaoComRetentativa } from '../orgaos/idempotencia';
import { hojeDaIgreja } from '../orgaos/relogio-igreja';
import * as dto from './secretaria.dto';
import { LivrosService, exigirLivros, livrosDisponiveis } from './livros.service';
import { type ResolverRascunho, RascunhosService, igrejaSelect } from './rascunhos.service';
import { arquivoSemVinculoDeExpedicao, PrivateStorageService } from '../private-storage/private-storage.service';
import { assinaturasDisponiveis, cancelarExpedicao, exigirAssinaturas } from './expedicao-estado';
import { htmlDocumento } from './renderizador';
import { decodificarImagemDocumental, conferirCargaDeImagem } from './imagens-documentais';
import { conflitoPautaResolucoes, pautaDasResolucoes, entradaResolucoes, resolucoesDaEntrada, salvarResolucoes, validarResolucoes } from './resolucoes';
import { resolucoesSchema } from './resolucoes.dto';

type LinhaDocumento = Pick<documento,
  'id' | 'estado' | 'revisao' | 'versao_atual' | 'tipo' | 'numero' | 'identificacao_livro' | 'ano' | 'sigla' | 'restrito' | 'encaminhado_em'
> & {
  regra_edicao: dto.ConfiguracaoModelo['atuacao'];
  candidata_exclusao: boolean;
  aprovada_pelos_presentes: boolean;
  modelo_nome: string | null;
  numero_formatado: string | null;
  livro: { numero: number; serie: string } | null;
} & (
  | ({ versao_id: string } & Pick<documento_versao, 'numero_original' | 'assunto' | 'data_documento'>)
  | { versao_id: null; numero_original: null; assunto: null; data_documento: null }
);

function exigeRetomadaDaAta(d: Pick<documento, 'numero_provisorio' | 'encaminhado_em' | 'tipo'>,
  versao: { revisao_conteudo: number; deliberacoes: { resultado: string; revisao_conteudo: number }[] }) {
  const decisao = versao.deliberacoes.at(-1);
  return !!d.numero_provisorio && !!d.encaminhado_em && d.tipo === 'ATA' &&
    decisao?.resultado === 'APROVADA' && decisao.revisao_conteudo === versao.revisao_conteudo;
}

@Injectable()
export class DocumentosService {
  constructor(private readonly referencias: ReferenciasAtaService, readonly base: SecretariaBaseService, readonly cadastros: SecretariaCadastrosService, private readonly artefatos: RascunhosService, private readonly storage: PrivateStorageService, private readonly livros: LivrosService) {}

  async validarVersao(tx: Tx, a: AtorSecretaria, contexto: string, documento: string, v: dto.VersaoInput, anterior?: Pick<documento_versao, 'id' | 'conteudo' | 'modelo_versao_id' | 'reuniao_id' | 'motivador_id' | 'livro_id'>, restrito = false, numero: number | null = null, novoDocumento = false, opcoes: { sugerirSignatarios?: boolean; preparar?: boolean; convocante?: string | null; previa?: boolean; simularSelecao?: boolean } = {}) {
    const atualId = anterior?.id;
    // O resultado pode sinalizar o desaparecimento de um campo da origem substituída.
    if (anterior?.reuniao_id && anterior.reuniao_id !== v.reuniao_id) await this.cadastros.reuniao(tx, a, anterior.reuniao_id);
    if (anterior?.livro_id && anterior.livro_id !== v.livro_id) await this.livros.autorizado(tx, a, anterior.livro_id);
    if (anterior?.motivador_id && anterior.motivador_id !== v.motivador_id) await this.base.conferirMotivador(tx, a, anterior.motivador_id, documento, atualId);
    const m = await tx.modelo_documento_versao.findFirst({
      where: { id: v.modelo_versao_id, igreja_id: a.igreja_id, contexto_id: contexto },
      include: { modelo: { select: { rascunho: { select: { modelo_id: true } }, versoes: { select: { id: true }, orderBy: { numero: 'desc' }, take: 1 } } }, imagens: { select: { arquivo_id: true } } },
    });
    if (!m) throw new BadRequestException('Versão do modelo não pertence ao contexto.');
    if (m.modelo.rascunho && (novoDocumento || anterior?.modelo_versao_id !== m.id)) {
      throw new ConflictException('O modelo está em edição. Publique-o antes de criar um documento.');
    }
    if ((novoDocumento || anterior?.modelo_versao_id !== m.id) && m.modelo.versoes[0]?.id !== m.id)
      throw new ConflictException('Selecione a versão vigente do modelo.');
    if (novoDocumento && restrito) {
      if (m.tipo === 'ATA') await this.exigirClassificacaoAta(tx, a, contexto);
      else await this.base.competente(tx, a, contexto, 'pode_consultar_restritos');
    }
    const config = dto.validar(dto.configuracaoSchema, m.configuracao);
    const vinculo = await this.livros.validarVinculo(tx, a, contexto, restrito, m, config, v, atualId);
    dto.validarCampos(config, v.conteudo.campos);
    await this.cadastros.configurar(tx, a, contexto, config);
    const c = await this.base.contexto(tx, a, contexto);
    if (m.tipo === 'ATA' && !v.reuniao_id) throw new BadRequestException('Ata exige reunião.');
    const edital = m.finalidade === 'CONVOCACAO' && m.tipo === 'OUTRO';
    const politica = config.vinculo_reuniao ?? (edital ? 'OPCIONAL' : 'NAO_PERMITE');
    if (m.tipo !== 'ATA' && (politica === 'OBRIGATORIO' && !v.reuniao_id || politica === 'NAO_PERMITE' && v.reuniao_id))
      throw new BadRequestException('Confira o vínculo com reunião exigido pelo modelo.');
    if (edital && anterior?.reuniao_id && v.reuniao_id !== anterior.reuniao_id)
      throw new ConflictException('A convocação já está vinculada a uma reunião.');
    const redatorAnterior = (anterior?.conteudo as dto.VersaoInput['conteudo'] | undefined)?.redator_ata;
    const redator = v.conteudo.redator_ata === undefined ? redatorAnterior : v.conteudo.redator_ata;
    if (redator) {
      if (m.tipo !== 'ATA') throw new BadRequestException('Redator da ata exige um modelo de ata.');
      if (redator.pessoa_id === redatorAnterior?.pessoa_id && redatorAnterior.nome) {
        v.conteudo.redator_ata = redatorAnterior;
      } else {
        const pessoa = await tx.pessoas.findFirst({ where: { id: redator.pessoa_id, igreja_id: a.igreja_id }, select: { id: true, nome_completo: true } });
        if (!pessoa) throw new BadRequestException('Selecione uma pessoa da igreja como redator da ata.');
        v.conteudo.redator_ata = { pessoa_id: pessoa.id, nome: pessoa.nome_completo };
      }
    }
    let dadosReuniao: dto.ReuniaoInput | undefined;
    const reuniao = v.reuniao_id ? await this.cadastros.reuniao(tx, a, v.reuniao_id) : undefined;
    if (a.perfil === 'COMUM' && c.orgao.tipo === 'ASSEMBLEIA_GERAL' && m.tipo !== 'ATA')
      throw new ForbiddenException('Nesse contexto a conta pode preparar a minuta da ata.');
    if (a.perfil === 'COMUM' && m.tipo === 'ATA' && anterior?.reuniao_id && anterior.reuniao_id !== v.reuniao_id) {
      const origem = await this.cadastros.reuniao(tx, a, anterior.reuniao_id);
      if (await mesaVigente(tx, origem)) throw new ForbiddenException('A mesa assume a redação da sessão instalada.');
    }
    if (reuniao) {
      if (reuniao.contexto_id !== contexto || (m.tipo === 'ATA' && reuniao.data > dataCivil(v.data_documento)) || (reuniao.restrito && !restrito && (m.tipo !== 'ATA' || anterior?.reuniao_id !== reuniao.id)))
        throw new BadRequestException('Reunião/contexto, data ou sigilo incompatíveis.');
      dadosReuniao = dto.validar(dto.reuniaoDadosSchema, reuniao.dados);
      if (edital && anterior?.reuniao_id !== reuniao.id && dadosReuniao.situacao && dadosReuniao.situacao !== 'AGENDADA')
        throw new BadRequestException('Selecione uma reunião agendada para a convocação.');
    }
    if (v.conteudo.mesa_ata && (m.tipo !== 'ATA' || !reuniao || reuniao.instalacao_formal))
      throw new BadRequestException('A indicação da mesa exige uma ata vinculada a uma reunião sem instalação formal.');
    let quorumApurado;
    if (v.conteudo.comparecimento && (m.tipo !== 'ATA' || !reuniao)) throw new BadRequestException('O comparecimento exige uma ata vinculada à reunião.');
    if (m.tipo === 'ATA' && reuniao && dadosReuniao) {
      const salvo = anterior?.modelo_versao_id === m.id && anterior.reuniao_id === reuniao.id
        ? (anterior.conteudo as dto.VersaoInput['conteudo']).comparecimento : undefined;
      const informado = v.conteudo.comparecimento;
      const listas = { ...salvo?.listas, ...informado?.listas };
      listas.geral ??= dadosReuniao.participantes.filter(p => p.presente).map(p => p.pessoa_id);
      v.conteudo.comparecimento = { automatico: informado?.automatico ?? salvo?.automatico ?? false, listas };
      if (v.conteudo.local_conforme_reuniao || !v.conteudo.efetivos?.local) {
        v.conteudo.local_conforme_reuniao = true;
        const local = reuniao.local_da_sessao?.nome || reuniao.local_previsto?.nome || dadosReuniao.local;
        if (local) v.conteudo.efetivos = { ...v.conteudo.efetivos, local };
      }
      if (v.conteudo.mesa_ata) {
        const presentes = new Set([...dadosReuniao.participantes.filter(p => p.presente).map(p => p.pessoa_id),
          ...Object.values(v.conteudo.comparecimento?.listas ?? {}).flat()]);
        if (Object.values(v.conteudo.mesa_ata).some(id => id && !presentes.has(id)))
          throw new BadRequestException('Selecione os integrantes da mesa entre os comparecentes da ata.');
      }
      quorumApurado = await resolverComparecimento(tx, reuniao, c.orgao, dadosReuniao, config, v.conteudo);
    }
    if (m.tipo === 'ATA' && reuniao?.instalacao_formal) {
      const mesa = await mesaVigente(tx, reuniao);
      if (mesa && a.perfil === 'COMUM') throw new ForbiddenException('A redação desta sessão está sob a mesa. Use o acesso temporário.');
      if (mesa) {
        aplicarMesa(v.conteudo, mesa, config);
        conferirApuracoes(mesa, reuniao.participantes, v.resolucoes);
      }
      else v.conteudo.redator_ata = null;
    }
    validarResolucoes(v, config, dadosReuniao, reuniao?.itens_pauta, m.tipo);
    if (config.motivador === 'NAO_PERMITE' && v.motivador_id) throw new BadRequestException('Modelo não permite motivador.');
    await this.base.conferirMotivador(tx, a, v.motivador_id, documento, atualId);
    // Referência a acervo restrito não pode ser publicada em documento aberto.
    if (v.motivador_id) {
      const motivador = await tx.documento_versao.findUniqueOrThrow({ where: { id: v.motivador_id }, include: { documento: true } });
      if (motivador.documento.restrito && (!restrito ||
        (motivador.documento.tipo === 'ATA' && (m.tipo !== 'ATA' || motivador.contexto_id !== contexto)))) throw new BadRequestException('Documento motivado deve preservar o sigilo da fonte.');
    }
    const salvo = anterior?.conteudo as dto.VersaoInput['conteudo'] | undefined;
    const autores = salvo?.autores_origem;
    const preparador = !anterior ? (await this.base.operador(tx, a)).pessoa_id : autores?.preparador;
    const abertura = vinculo?.natureza === 'ABERTURA' ? await this.livros.responsaveisAbertura(tx, c, vinculo.livro, v.data_documento, config, preparador) : null;
    const indicados = v.conteudo.arrolados.filter(p => p.assina && p.obrigatorio && p.papeis.includes('SECRETARIO'));
    const secretarioLivro = abertura?.titulares.find(p => indicados.length === 1 && indicados[0].pessoa_id === p.pessoa_id) ?? abertura?.secretario;
    if (abertura) {
      Object.assign(v.conteudo.campos, {
        NOME_SECRETARIO_LIVRO: secretarioLivro?.nome ?? '', NOME_PREPARADOR: abertura.preparador?.nome ?? '',
      } satisfies ResponsaveisAbertura);
      if (opcoes.sugerirSignatarios) {
        for (const [papel, titular] of [['SECRETARIO', abertura.secretario], ['PRESIDENTE', abertura.presidente]] as const) {
          if (!titular) continue;
          const existente = v.conteudo.arrolados.find(p => p.pessoa_id === titular.pessoa_id);
          if (existente) existente.papeis.push(papel);
          else v.conteudo.arrolados.push({ pessoa_id: titular.pessoa_id, papeis: [papel], assina: true, obrigatorio: true,
            responsavel: papel === 'SECRETARIO', fundamento: 'Titular em exercício na data do termo', cargo_id: null, cargos_ids: [] });
        }
      }
    }
    const ids = v.conteudo.arrolados.map(p => p.pessoa_id);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Uma pessoa deve ser arrolada uma única vez com todos os papéis.');
    const papeis = m.tipo === 'ATA' && c.orgao.tipo === 'CONSELHO'
      ? await this.base.atuacao.papeisPorPessoa(tx, c, ids, reuniao?.data.toISOString().slice(0, 10) ?? v.data_documento) : undefined;
    const retratos = await retratosArrolados(tx, a.igreja_id, c.orgao_id, v.conteudo.arrolados, true, papeis);
    const imagensModelo = new Set(m.imagens.map(imagem => imagem.arquivo_id));
    if (!documento) {
      if (!v.conteudo.composicao && !v.conteudo.estrutura && !v.conteudo.teor && config.composicao_padrao) {
        v.conteudo.composicao = config.composicao_padrao;
      }
      if (!v.conteudo.composicao) v.conteudo.estrutura ??= config.estrutura_padrao;
    }
    const imagens = dto.imagensDaEstrutura(v.conteudo.estrutura, v.conteudo.composicao);
    for (const imagem of imagens) {
      // A ocorrência carrega a referência. O vínculo físico só é criado após a validação de acesso abaixo.
      if (('ocorrencia_id' in imagem || !documento && imagensModelo.has(imagem.arquivo_id)) &&
          !v.conteudo.anexos.some(a => a.arquivo_id === imagem.arquivo_id)) {
        v.conteudo.anexos.push({ arquivo_id: imagem.arquivo_id, nome: imagem.descricao.trim() || 'Imagem do documento' });
      }
    }
    const { originais, copiados } = opcoes.sugerirSignatarios && !v.motivador_id ? { originais: {}, copiados: {} } : await resolverOrigem(tx, this.base, a, contexto, restrito, config, v, atualId, m.tipo === 'ATA' ? v.reuniao_id ?? undefined : undefined, novoDocumento);

    const escolha = v.conteudo.numeracao_minuta;
    if (escolha) {
      if (numero !== null && escolha.modo === 'MANUAL' && escolha.numero !== numero)
        throw new ConflictException('O número já foi reservado para esta versão.');
      escolha.numero = numero ?? await numeroDaMinuta(tx, a.igreja_id, contexto, m.tipo, escolha);
    }
    const numeroPrevia = numero ?? escolha?.numero ?? null;
    const campos = await prepararCampos(tx, a.igreja_id, config, v, {
      contexto: c, reuniao, livro: vinculo?.livro, previsto: edital, ata: m.tipo === 'ATA',
      planejamento: edital && reuniao ? planejamentoDaReuniao(reuniao) : undefined,
      secretarioLivro: secretarioLivro?.pessoa_id, preparador, convocante: edital ? opcoes.convocante ?? (!anterior && !opcoes.preparar ? preparador : null) : null,
      simularSelecao: opcoes.simularSelecao,
      atualizar: !!v.atualizar_fontes || opcoes.previa,
      resolverDestinatarios: async (id, selecao) => {
        const campo = await campoDestinatarios(tx, a.igreja_id, config.definicoes);
        if (campo?.id !== id) throw new BadRequestException('Use o campo Destinatários da biblioteca para esta seleção.');
        return resolverDestinatarios(tx, await this.base.operador(tx, a), this.base.atuacao, v.data_documento, id, selecao);
      },
    }, copiados, numeroPrevia, anterior);
    const pautaResolucoes = m.tipo === 'ATA' ? pautaDasResolucoes(config, v.conteudo, reuniao?.id, reuniao?.itens_pauta ?? []) : null;
    const conflitoPauta = conflitoPautaResolucoes(pautaResolucoes, v.resolucoes);
    if (conflitoPauta && !opcoes.simularSelecao) throw new BadRequestException({ message: conflitoPauta, destino: 'resolucoes' });
    const arquivos = v.conteudo.anexos.map(p => p.arquivo_id);
    if (arquivos.length > 50) throw new BadRequestException('Até 50 anexos por versão.');
    if (new Set(arquivos).size !== arquivos.length) throw new BadRequestException('Anexo duplicado.');
    if (imagens.some(b => !arquivos.includes(b.arquivo_id))) throw new BadRequestException('Imagem deve ser um anexo privado da versão.');
    const carga = {bytes:0, pixels:0};
    await verificarSigiloDosAnexos(tx, a.igreja_id, a.sub, arquivos);
    const disponiveis = arquivos.length ? await tx.arquivo_privado.findMany({
      where: { id: { in: arquivos }, igreja_id: a.igreja_id,
        artefatos_documento: { none: {} }, livros_historicos: { none: {} }, registros_livro: { none: {} }, ...arquivoSemVinculoDeExpedicao },
      include: { anexos_documento: { select: { contexto_id: true, versao: { select: { documento: { select: { id: true, tipo: true, restrito: true } } } } } } },
    }) : [];
    const porArquivo = new Map(disponiveis.map(f => [f.id, f]));
    for (const id of arquivos) {
      const f = porArquivo.get(id);
      if (!f || (!imagensModelo.has(id) && (
        f.anexos_documento.some(vinc => vinc.versao.documento.tipo === 'ATA' && vinc.versao.documento.restrito &&
          vinc.versao.documento.id !== documento && !(m.tipo === 'ATA' && restrito && vinc.contexto_id === contexto)) ||
        (f.usuario_id !== a.sub && !f.anexos_documento.some(vinc => vinc.versao.documento.id === documento))
      ))) throw new BadRequestException('Anexo privado indisponível para vinculação.');
      const usos = imagens.filter(b => b.arquivo_id === id).length;
      if (!usos) continue;
      await conferirCargaDeImagem(carga, f.tamanho, usos, () => this.storage.readVerified(f));
    }
    const conferencia = abertura && vinculo ? createHash('sha256').update(JSON.stringify([
      vinculo.livro.id, vinculo.livro.revisao, m.id, v.data_documento, abertura,
    ])).digest('hex') : null;
    // A numeração pode ser reservada após validar a edição, na mesma transação.
    const fonteConferida = async (identificacao: string) => {
      const igreja = await tx.igreja.findUniqueOrThrow({ where: { id: a.igreja_id }, select: igrejaSelect });
      const arrolados = v.conteudo.arrolados.map(p => ({ ...p, retrato: retratos.get(p.pessoa_id)! }));
      const anexos = v.conteudo.anexos.map(anexo => {
        const { sha256, tamanho } = porArquivo.get(anexo.arquivo_id)!;
        return { ...anexo, arquivo: { sha256, tamanho } };
      });
      return this.artefatos.fonteMatriz(
        tx,
        { igreja_id: a.igreja_id, tipo: m.tipo },
        {
          modelo: m,
          assunto: v.assunto,
          conteudo: v.conteudo,
          participantes: reuniao?.participantes,
          data_documento: dataCivil(v.data_documento),
          anexos,
          resolucoes: [],
        },
        igreja,
        arrolados,
        identificacao,
        c.orgao?.nome ?? c.nome,
        vinculo,
        resolucoesDaEntrada(v.resolucoes ?? [], arrolados),
      );
    };
    const conferirPrevia = async (identificacao: string) => {
      if (v.atualizar_fontes && (await fonteConferida(identificacao)).impressao.sha256 !== v.atualizar_fontes)
        throw new ConflictException('O conteúdo da prévia mudou. Confira novamente antes de salvar.');
    };
    return { pautaResolucoes, conflitoPauta, originais, reuniao, numeroPrevia, quorumApurado, conferirPrevia, m, config, c, vinculo, abertura, conferencia, campos, fonteConferida, retratos };
  }

  async salvarArroladosAnexos(tx: Tx, a: AtorSecretaria, versaoId: string, contexto: string, conteudo: dto.VersaoInput['conteudo'], conferidos?: Awaited<ReturnType<typeof retratosArrolados>>) {
    const c = await this.base.contexto(tx, a, contexto);
    const retratos = conferidos ?? await retratosArrolados(tx, a.igreja_id, c.orgao_id, conteudo.arrolados, false);
    await tx.cargo_arrolado_documento.deleteMany({ where: { versao_id: versaoId } });
    await tx.arrolado_documento.deleteMany({ where: { versao_id: versaoId } });
    await tx.anexo_documento.deleteMany({ where: { versao_id: versaoId } });
    for (const p of conteudo.arrolados) {
      const retrato = retratos.get(p.pessoa_id)!;
      const arrolado = await tx.arrolado_documento.create({ data: { igreja_id: a.igreja_id, contexto_id: contexto, versao_id: versaoId, pessoa_id: p.pessoa_id, cargo_id: p.cargo_id, orgao_id: p.cargo_id ? c.orgao_id : null, papeis: [...new Set(p.papeis)], assina: p.assina, obrigatorio: p.obrigatorio, responsavel: p.responsavel, retrato: json(retrato) } });
      for (const cargo of retrato.cargos) await tx.cargo_arrolado_documento.create({ data: { igreja_id: a.igreja_id, contexto_id: contexto, versao_id: versaoId, arrolado_id: arrolado.id, cargo_id: cargo.id, orgao_id: c.orgao_id! } });
    }
    for (const p of conteudo.anexos) await tx.anexo_documento.create({ data: { igreja_id: a.igreja_id, contexto_id: contexto, versao_id: versaoId, arquivo_id: p.arquivo_id, nome: p.nome } });
  }

  async novaVersao(tx: Tx, a: AtorSecretaria, documento: string, contexto: string, numero: number, v: dto.VersaoInput, retifica?: string, retratos?: Awaited<ReturnType<typeof retratosArrolados>>) {
    exigirEscritaDocumental(contexto);
    const r = await tx.documento_versao.create({ data: { igreja_id: a.igreja_id, contexto_id: contexto, documento_id: documento, numero, modelo_versao_id: v.modelo_versao_id, livro_id: v.livro_id, reuniao_id: v.reuniao_id, motivador_id: v.motivador_id, assunto: v.assunto, data_documento: dataCivil(v.data_documento), conteudo: json(v.conteudo), retifica_versao_id: retifica } });
    await this.salvarArroladosAnexos(tx, a, r.id, contexto, v.conteudo, retratos);
    await salvarResolucoes(tx, { igreja_id: a.igreja_id, contexto_id: contexto, versao_id: r.id }, v.resolucoes);
    return r;
  }

  async previaTermo(a: AtorSecretaria, livroId: string, dados: unknown, finalidade: 'TERMO_ABERTURA' | 'TERMO_ENCERRAMENTO') {
    exigirLivros();
    const pedido = dto.validar(z.strictObject({ modelo_versao_id: z.uuid(), data: dto.dia.optional(), acao: z.enum(['criar', 'preparar']).default('criar') }), dados);
    return this.base.prisma.$transaction(async tx => {
      const livro = await this.livros.autorizado(tx, a, livroId);
      const modelo = await tx.modelo_documento_versao.findFirst({ where: { id: pedido.modelo_versao_id, igreja_id: a.igreja_id,
        contexto_id: livro.contexto_id, tipo: 'OUTRO', finalidade } });
      if (a.perfil === 'COMUM' && modelo && !await tx.modelo_documento.findFirst({ where: { id: modelo.modelo_id, rascunho: null,
        versoes: { none: { numero: { gt: modelo.numero } } } }, select: { id: true } })) throw new ConflictException('Selecione a versão vigente do modelo publicado.');
      if (!modelo) throw new BadRequestException('Selecione um modelo da finalidade solicitada neste contexto.');
      await this.base.autorizarModelo(tx, a, livro.contexto_id, modelo.configuracao, pedido.acao);
      const versao = dto.versaoSchema.parse({ modelo_versao_id: modelo.id, livro_id: livroId, assunto: finalidade === 'TERMO_ABERTURA' ? 'Abertura do livro de atas' : 'Encerramento do livro de atas',
        data_documento: pedido.data ?? await hojeDaIgreja(tx, a.igreja_id), conteudo: { teor: '', campos: {}, anexos: [], arrolados: [] } });
      const { abertura, conferencia } = await this.validarVersao(tx, a, livro.contexto_id, '', versao, undefined, livro.restrito, null, true, { sugerirSignatarios: true });
      if (versao.conteudo.composicao) exigirEditorPagina(livro.contexto_id);
      if (finalidade === 'TERMO_ENCERRAMENTO') return { versao };
      if (!abertura || !conferencia) throw new ConflictException('Este modelo não está disponível para abrir o livro.');
      return { versao, conferencia, preparador: abertura.preparador, secretario: abertura.secretario,
        presidente: abertura.presidente, pendencias: abertura.pendencias };
    }, { isolationLevel: 'RepeatableRead' });
  }

  async exigirClassificacaoAta(tx: Tx, a: AtorSecretaria, contexto: string) {
    if (!(await permissoesAtasDaConta(tx, a.igreja_id, a.sub)).get(contexto)?.classificar)
      throw new ForbiddenException('A classificação da ata exige cargo ou mandato vigente neste contexto.');
  }

  alterarSigiloAta(a: AtorSecretaria, id: string, dados: unknown) {
    const v = dto.validar(z.strictObject({ ...dto.chave, ...dto.revisao, restrito: z.boolean() }), dados);
    return this.base.comando(a, 'SIGILO_ATA', id, v, async tx => {
      const ata = await tx.documento.findFirstOrThrow({ where: { id, igreja_id: a.igreja_id, tipo: 'ATA', excluido_em: null }, select: { revisao: true, restrito: true } });
      this.base.conferirRevisao(ata.revisao, v.revisao);
      if (ata.restrito === v.restrito) return { id, revisao: ata.revisao };
      return tx.documento.update({ where: { id, igreja_id: a.igreja_id, revisao: v.revisao },
        data: { restrito: v.restrito, revisao: { increment: 1 } }, select: { id: true, revisao: true } });
    }, async tx => {
      const ata = await tx.documento.findFirst({ where: { id, igreja_id: a.igreja_id, tipo: 'ATA', excluido_em: null }, select: { contexto_id: true } });
      if (!ata) throw new NotFoundException('Ata não encontrada nesta igreja.');
      await this.exigirClassificacaoAta(tx, a, ata.contexto_id);
    });
  }

  async conferirAcessoAnexo(a: AtorSecretaria, arquivo: string) {
    await this.base.prisma.$transaction(tx => verificarSigiloDosAnexos(tx, a.igreja_id, a.sub, [arquivo]));
  }

  criar(a: AtorSecretaria, dados: unknown) {
    const v = dto.validar(dto.documentoSchema, dados);
    return this.base.comando(a, 'CRIAR_DOCUMENTO', v.contexto_id, v, async tx => {
      await this.base.preparar(tx, a, v.contexto_id);
      const entrada = structuredClone(v.versao);
      if (v.agendamento) {
        if (a.perfil === 'COMUM') throw new ForbiddenException('Agendamento exige autorização própria.');
        if (entrada.reuniao_id || v.agendamento.dados.situacao !== 'AGENDADA') throw new BadRequestException('Informe apenas um novo agendamento.');
        const r = await this.cadastros.gravarReuniao(tx, a, { ...v.agendamento, contexto_id: v.contexto_id, idempotencia: v.idempotencia });
        entrada.reuniao_id = r.id;
      }
      const { m, config, vinculo, conferencia, c, conferirPrevia, retratos } = await this.validarVersao(tx, a, v.contexto_id, '', entrada, undefined, v.restrito, null, true, { preparar: v.acao === 'preparar' });
      await conferirPrevia(identificacaoDocumento({ numero: null, ano: null, sigla: null, identificacao_livro: null }));
      if (v.conferencia_abertura && conferencia !== v.conferencia_abertura) throw new ConflictException('Os dados do livro ou dos responsáveis mudaram. Reabra a preparação para conferi-los.');
      if (v.agendamento && m.finalidade !== 'CONVOCACAO') throw new BadRequestException('O agendamento conjunto exige um modelo de convocação.');
      if (entrada.conteudo.composicao || config.composicao_padrao) exigirEditorPagina(v.contexto_id);
      await this.base.autorizarModelo(tx, a, v.contexto_id, m.configuracao, v.acao ?? 'criar');
      if (m.finalidade === 'CONVOCACAO' && entrada.reuniao_id) {
        const aberto = await this.cadastros.convocacaoEmCurso(tx, a, v.contexto_id, entrada.reuniao_id);
        if (aberto) {
          if (!v.retomar_convocacao || aberto.modelo_versao_id !== m.id || aberto.documento.restrito !== v.restrito || aberto.documento.estado !== 'EM_EDICAO')
            throw new ConflictException('Já existe uma convocação em andamento para esta reunião. Consulte a ficha da reunião.');
          await this.base.documento(tx, a, aberto.documento.id);
          return { id: aberto.documento.id, revisao: aberto.documento.revisao };
        }
      }
      await this.livros.fixarTermo(tx, vinculo);
      const d = await tx.documento.create({ data: { igreja_id: a.igreja_id, contexto_id: v.contexto_id, restrito: v.restrito, tipo: m.tipo, perfil: m.tipo === 'ATA' ? config.perfil : 'CORRESPONDENCIA' } });
      await numerarAta(tx, d, entrada, vinculo?.livro, c.orgao?.nome ?? c.nome);
      await this.novaVersao(tx, a, d.id, v.contexto_id, 1, entrada, undefined, retratos);
      return { id: d.id, revisao: 1 };
    });
  }

  private async respostaPrevia(tx: Tx, a: AtorSecretaria, versao: dto.VersaoInput, validacao: Awaited<ReturnType<DocumentosService['validarVersao']>>, numero: string, incluirHtml: boolean, inicio: number, somenteConsulta = false) {
    const { fonteConferida, retratos, config, c } = validacao;
    const { pautasOriginais, ...campos } = validacao.campos;
    const { fonte, arquivos, impressao } = await fonteConferida(numero);
    let html: string | undefined;
    if (incluirHtml && !versao.conteudo.composicao) {
      for (const arquivo of arquivos) fonte.imagens[arquivo.id] = decodificarImagemDocumental(await this.storage.readVerified(arquivo)).uri;
      html = htmlDocumento({ ...fonte, finalidade: 'RASCUNHO' }, true);
    }
    const apresentacoes = campos.apresentacoes.map(uso => ({ ...uso, itens: itensCampo({ ...uso, tipo: 'campo' }, campos.valores) }));
    registrarEventoDocumental('previa', { contexto: c.id, duracao_ms: Math.round(performance.now() - inicio) });
    const indisponiveis = new Map<string, { origem: string; motivo: string; quantidade: number }>();
    for (const { campo_id, motivo } of campos.pendencias) {
      const origem = config.definicoes?.[campo_id]?.origem ?? 'indeterminada';
      const chave = `${origem}:${motivo}`;
      const indicador = indisponiveis.get(chave) ?? { origem, motivo, quantidade: 0 };
      indicador.quantidade++;
      indisponiveis.set(chave, indicador);
    }
    for (const indicador of indisponiveis.values()) registrarEventoDocumental('campo_indisponivel', { contexto: c.id, ...indicador });
    let pendenciaLeitura: string | null = null;
    let destinoPendencia: string | undefined;
    const convocacaoConselho = validacao.m.tipo === 'OUTRO' && validacao.m.finalidade === 'CONVOCACAO' &&
      c.orgao.tipo === 'CONSELHO' && !versao.livro_id;
    if (validacao.m.tipo === 'ATA' || convocacaoConselho) {
      try {
        const hoje = convocacaoConselho ? await hojeDaIgreja(tx, a.igreja_id) : null;
        if (hoje && versao.data_documento > hoje)
          throw new BadRequestException({ message: 'A data do documento ainda é futura.', destino: 'data-documento' });
        await this.conferirRequisitos(tx, a, versao, validacao, validacao.numeroPrevia === null);
      }
      catch (erro) {
        if (!(erro instanceof BadRequestException || erro instanceof ConflictException)) throw erro;
        pendenciaLeitura = erro.message;
        const detalhe = erro.getResponse();
        if (typeof detalhe === 'object' && 'destino' in detalhe && typeof detalhe.destino === 'string') destinoPendencia = detalhe.destino;
      }
    }
    const fluxo = somenteConsulta ? { tipo: 'consulta' as const } : {
      tipo: 'secretaria' as const, ata: validacao.m.tipo === 'ATA',
      listasOriginais: { ...validacao.originais, ...pautasOriginais },
      destinatarios: (await campoDestinatarios(tx, a.igreja_id, config.definicoes))?.id,
    };
    return { pauta_resolucoes: validacao.pautaResolucoes, descritores: descreverCampos(config, versao.conteudo, versao.motivador_id, fluxo, validacao.m.finalidade),
      comparecimento: versao.conteudo.comparecimento, pendencia_leitura: validacao.conflitoPauta ?? pendenciaLeitura, destino_pendencia: validacao.conflitoPauta ? 'resolucoes' : destinoPendencia, numero_previa: validacao.numeroPrevia, assinatura: impressao.sha256, ...campos, apresentacoes, impressao, html, planejamento_origem: versao.conteudo.planejamento_origem,
      ordem_signatarios: fonte.ordem_signatarios,
      efetivos: versao.conteudo.efetivos, quorum_apurado: validacao.quorumApurado, campos_texto: versao.conteudo.campos, arrolados: apresentacaoArrolados(retratos) };
  }

  previaPreparacao(a: AtorSecretaria, contexto: string, dados: unknown) {
    const inicio = performance.now();
    const { versao, restrito, acao, incluir_html } = dto.validar(z.strictObject({ incluir_html: z.boolean().default(false), versao: dto.versaoSchema.extend({ assunto: z.string().trim().max(255) }), restrito: z.boolean(), acao: z.enum(['criar','preparar']) }), dados);
    return this.base.prisma.$transaction(async tx => {
      await this.base.preparar(tx, a, contexto);
      delete versao.atualizar_fontes;
      const modelo = await tx.modelo_documento_versao.findFirst({ where: { id: versao.modelo_versao_id, contexto_id: contexto, igreja_id: a.igreja_id }, select: { configuracao: true } });
      if (!modelo) throw new NotFoundException('Modelo indisponível no contexto.');
      await this.base.autorizarModelo(tx, a, contexto, modelo.configuracao, acao);
      const validacao = await this.validarVersao(tx, a, contexto, '', versao, undefined, restrito, null, true, { previa: true, simularSelecao: true, preparar: acao === 'preparar' });
      return this.respostaPrevia(tx, a, versao, validacao, identificacaoDocumento({ numero: null, ano: null, sigla: null, identificacao_livro: null }), incluir_html, inicio);
    }, { isolationLevel: 'RepeatableRead' });
  }

  async previaFontes(a: AtorSecretaria, id: string, dados: unknown) {
    const inicio = performance.now();
    const { versao, revisao, incluir_html } = dto.validar(z.strictObject({ incluir_html: z.boolean().default(false), versao: dto.versaoSchema, ...dto.revisao }), dados);
    return this.base.prisma.$transaction(async tx => {
      const d = await this.base.documento(tx, a, id);
      this.base.conferirRevisao(d.revisao, revisao);
      const atual = d.versoes.find(v => v.numero === d.versao_atual)!;
      if (!atual.modelo || d.estado !== 'EM_EDICAO') throw new ConflictException('Atualização disponível na edição da minuta.');
      await this.base.autorizarModelo(tx, a, d.contexto_id, atual.modelo.configuracao, 'editar', true);
      versao.resolucoes ??= entradaResolucoes(atual.resolucoes);
      delete versao.atualizar_fontes;
      const validacao = await this.validarVersao(tx, a, d.contexto_id, id, versao, atual, d.restrito, d.numero, false, { previa: true, simularSelecao: true });
      if (validacao.m.id !== atual.modelo.id) await this.base.autorizarModelo(tx, a, d.contexto_id, validacao.config, 'criar');
      return this.respostaPrevia(tx, a, versao, validacao, identificacaoDocumento(d), incluir_html, inicio, exigeRetomadaDaAta(d, atual));
    }, { isolationLevel: 'RepeatableRead' });
  }

  private async minutaNoEditor(tx: Tx, a: AtorSecretaria, id: string) {
    await bloquearMinuta(tx, a.igreja_id, id);
    const d = await this.base.documento(tx, a, id);
    const atual = d.versoes.find(v => v.numero === d.versao_atual);
    if (d.estado !== 'EM_EDICAO' || !atual?.modelo || atual.congelado_em) throw new ConflictException('Versão indisponível para edição.');
    await this.base.autorizarModelo(tx, a, d.contexto_id, atual.modelo.configuracao, 'editar', true);
    if (a.perfil === 'COMUM' && d.tipo === 'ATA' && atual.reuniao_id &&
        await mesaVigente(tx, { id: atual.reuniao_id, igreja_id: a.igreja_id, contexto_id: d.contexto_id }))
      throw new ForbiddenException('A redação desta sessão está sob a mesa.');
    return { d, atual };
  }

  abrirEditor(a: AtorSecretaria, id: string, aba: string) {
    return this.base.prisma.$transaction(async tx => {
      await this.minutaNoEditor(tx, a, id);
      await registrarEditor(tx, id, a.sub, aba);
    }, { isolationLevel: 'ReadCommitted' });
  }

  async fecharEditor(a: AtorSecretaria, id: string, aba: string) {
    await this.base.prisma.sessao_editor_documento.deleteMany({ where: {
      documento_id: id, operador: a.sub, aba, documento: { igreja_id: a.igreja_id },
    } });
  }

  excluirMinuta(a: AtorSecretaria, id: string, revisao: number) {
    return this.base.prisma.$transaction(async tx => {
      const { d, atual } = await this.minutaNoEditor(tx, a, id);
      exigirEscritaDocumental(d.contexto_id);
      this.base.conferirRevisao(d.revisao, revisao);
      if (d.encaminhado_em || d.versao_atual !== 1 || d.versoes.some(v => v.congelado_em))
        throw new ConflictException('Somente minutas em edição sem versão formalizada podem ser excluídas.');
      if (await tx.sessao_editor_documento.findFirst({ where: {
        documento_id: id, operador: { not: a.sub }, expira_em: { gt: new Date() },
      }, select: { aba: true } })) throw new ConflictException('Outro usuário está editando esta minuta. Aguarde o fechamento do composer.');
      if (atual.livro_id) {
        await cancelarNumeroAta(tx, id, 'EXCLUSAO_MINUTA');
        await this.livros.cancelarReserva(tx, atual.id);
        if (dto.finalidadeTermo(atual.modelo?.finalidade)) await tx.livro_atas.update({
          where: { id: atual.livro_id }, data: { revisao: { increment: 1 } },
        });
      }
      await tx.documento.update({ where: { id }, data: { estado: 'CANCELADO', excluido_em: new Date(), revisao: { increment: 1 } } });
      await tx.sessao_editor_documento.deleteMany({ where: { documento_id: id } });
      await tx.logs_atividades.create({ data: {
        acao: 'EXCLUSAO', igreja_id: a.igreja_id, usuario_id: a.sub, tabela_afetada: 'documento', registro_id: id,
        dados_novos: { operacao: 'EXCLUIR_MINUTA', revisao, contexto_id: d.contexto_id },
      } });
    }, { isolationLevel: 'ReadCommitted' });
  }

  editar(a: AtorSecretaria, id: string, dados: unknown) {
    const v = dto.validar(dto.editarDocumentoSchema, dados);
    return this.base.comando(a, 'EDITAR_DOCUMENTO', id, v, async tx => {
      const d = await this.base.documento(tx, a, id);
      await this.base.preparar(tx, a, d.contexto_id);
      this.base.conferirRevisao(d.revisao, v.revisao);
      if (d.estado !== 'EM_EDICAO') throw new BadRequestException('Conteúdo formalizado exige retificação/versionamento.');
      const atual = d.versoes.find(r => r.numero === d.versao_atual)!;
      if (exigeRetomadaDaAta(d, atual))
        throw new ConflictException('Retome a edição da ata antes de alterar a revisão aprovada pelos presentes.');
      if (atual.modelo) await this.base.autorizarModelo(tx, a, d.contexto_id, atual.modelo.configuracao, 'editar', true);
      exigirEscritaDocumental(d.contexto_id);
      const composicaoAnterior = (atual.conteudo as dto.VersaoInput['conteudo']).composicao;
      if (!composicaoAnterior && v.versao.conteudo.composicao) exigirEditorPagina(d.contexto_id);
      if (composicaoAnterior && !v.versao.conteudo.composicao) {
        throw new BadRequestException('Reabra esta versão no editor de página.');
      }
      if (atual.livro_id) exigirLivros();
      const versao = { ...v.versao, conteudo: structuredClone(v.versao.conteudo), resolucoes: v.versao.resolucoes ?? entradaResolucoes(atual.resolucoes) };
      const { m, config, vinculo, c, conferirPrevia, retratos } = await this.validarVersao(tx, a, d.contexto_id, id, versao, atual, d.restrito, d.numero, false, { previa: true });
      await conferirPrevia(identificacaoDocumento(d));
      if (m.finalidade === 'CONVOCACAO' && versao.reuniao_id && (m.id !== atual.modelo_versao_id || atual.reuniao_id !== versao.reuniao_id)) {
        const aberto = await this.cadastros.convocacaoEmCurso(tx, a, d.contexto_id, versao.reuniao_id);
        if (aberto && aberto.documento.id !== id) throw new ConflictException('Já existe uma convocação em andamento para esta reunião.');
      }
      if (m.id !== atual.modelo_versao_id) await this.base.autorizarModelo(tx, a, d.contexto_id, m.configuracao, 'criar');
      if ((dto.finalidadeTermo(atual.modelo?.finalidade) || dto.finalidadeTermo(m.finalidade)) &&
          (atual.modelo?.finalidade !== m.finalidade || atual.livro_id !== v.versao.livro_id)) {
        throw new BadRequestException('A finalidade e o livro de um termo são definidos na criação.');
      }
      await this.livros.fixarTermo(tx, vinculo);
      if (m.tipo !== d.tipo || (m.tipo === 'ATA' && config.perfil !== d.perfil) || (d.ano && d.ano !== Number(v.versao.data_documento.slice(0, 4)))) throw new BadRequestException('Tipo, série e ano reservado não podem mudar.');
      await numerarAta(tx, d, versao, vinculo?.livro, c.orgao?.nome ?? c.nome, atual.livro_id);
      if (atual.congelado_em) throw new BadRequestException('Versão congelada.');
      await tx.documento_versao.update({ where: { id: atual.id }, data: { modelo_versao_id: v.versao.modelo_versao_id, livro_id: v.versao.livro_id ?? null, reuniao_id: v.versao.reuniao_id, motivador_id: v.versao.motivador_id, assunto: v.versao.assunto, data_documento: dataCivil(v.versao.data_documento), conteudo: json(versao.conteudo), revisao_conteudo: { increment: 1 } } });
      const escopo = { versao_id: atual.id, igreja_id: a.igreja_id, contexto_id: d.contexto_id };
      await tx.resolucao.deleteMany({ where: escopo });
      await this.salvarArroladosAnexos(tx, a, atual.id, d.contexto_id, versao.conteudo, retratos);
      await salvarResolucoes(tx, escopo, versao.resolucoes, atual.resolucoes);
      await tx.documento.update({ where: { id }, data: { encaminhado_em: null, revisao: { increment: 1 } } });
      return { id, revisao: d.revisao + 1 };
    });
  }

  solicitarRascunho(a: AtorSecretaria, id: string, revisao: number, impressaoEsperada?: string) {
    return this.artefatos.solicitar(a, id, revisao, this.resolverRascunho(a), impressaoEsperada);
  }

  resolverRascunho(a: AtorSecretaria): ResolverRascunho {
    return async (tx, d, atual) => {
      const entrada = this.entradaSalva(atual);
      const { fonteConferida } = await this.validarVersao(tx, a, d.contexto_id, d.id, entrada, atual, d.restrito, d.numero, false, { previa: true });
      const fonte = await fonteConferida(identificacaoDocumento(d));
      fonte.fonte.finalidade = 'RASCUNHO';
      return fonte;
    };
  }

  private entradaSalva(atual: Awaited<ReturnType<SecretariaBaseService['documento']>>['versoes'][number]) {
    if (!atual.modelo_versao_id) throw new BadRequestException('Ata legada já conferida no acervo.');
    return { modelo_versao_id: atual.modelo_versao_id, livro_id: atual.livro_id, reuniao_id: atual.reuniao_id, motivador_id: atual.motivador_id, assunto: atual.assunto, data_documento: atual.data_documento.toISOString().slice(0, 10), conteudo: dto.validar(dto.conteudoSchema, atual.conteudo), resolucoes: dto.validar(resolucoesSchema, entradaResolucoes(atual.resolucoes)) };
  }

  async conferirAprovacao(tx: Tx, a: AtorSecretaria, d: Awaited<ReturnType<SecretariaBaseService['documento']>>, encaminhando = false) {
    const atual = d.versoes.find(v => v.numero === d.versao_atual)!;
    const entrada = this.entradaSalva(atual);
    if (encaminhando && d.tipo === 'ATA') normalizarTextoAta(entrada.conteudo);
    const validacao = await this.validarVersao(tx, a, d.contexto_id, d.id, entrada, atual, d.restrito, d.numero, false, { convocante: encaminhando ? (await this.base.operador(tx, a)).pessoa_id : null });
    const { config, c, vinculo, abertura, fonteConferida, retratos } = validacao;
    if (atual.modelo?.finalidade === 'CONVOCACAO' && atual.reuniao_id && entrada.conteudo.planejamento_origem) {
      const reuniao = await this.cadastros.reuniao(tx, a, atual.reuniao_id);
      if (planejamentoDaReuniao(reuniao, entrada.conteudo.planejamento_origem) !== entrada.conteudo.planejamento_origem)
        throw new ConflictException('O agendamento mudou. Confira os dados de origem e atualize a minuta antes de encaminhar ou aprovar.');
    }
    if (abertura && config.papeis_obrigatorios.includes('SECRETARIO')) {
      this.livros.conferirSecretarioAbertura(abertura, entrada.conteudo.arrolados);
    }
    const competenciaTermo = await this.conferirRequisitos(tx, a, entrada, validacao);
    return { atual, entrada, config, c, vinculo, competenciaTermo, fonteConferida, retratos, pautaResolucoes: validacao.pautaResolucoes };
  }

  private async conferirRequisitos(tx: Tx, a: AtorSecretaria, entrada: dto.VersaoInput,
    { config, c, m, reuniao, vinculo }: Awaited<ReturnType<DocumentosService['validarVersao']>>, aguardandoNumero = false) {
    const pendencias = pendenciasConteudo(config, entrada.conteudo, entrada.motivador_id, entrada.resolucoes?.length ?? 0, { ata: m.tipo === 'ATA', aguardandoNumero });
    if (pendencias.length) throw new BadRequestException({ message: pendencias[0].mensagem, destino: pendencias[0].destino });
    await this.base.atuacao.conferirCargosArrolados(tx, c, entrada);
    await this.base.atuacao.conferirAssinaturas(tx, c, config.atuacao, entrada, config, {
      ata: m.tipo === 'ATA', termoDeLivro: !!vinculo && !!dto.finalidadeTermo(m.finalidade),
    });
    const competenciaTermo = vinculo && await this.livros.conferirResponsabilidade(tx, vinculo, entrada);
    if (m.tipo === 'ATA') {
      const r = reuniao!;
      const dados = dto.validar(dto.reuniaoDadosSchema, r.dados);
      if (r.data > dataCivil(entrada.data_documento) || r.data > dataCivil(await hojeDaIgreja(tx, a.igreja_id))) throw new BadRequestException('Confira a data do ato e aguarde a realização da reunião para formalizar a ata.');
      if (entrada.data_documento > await hojeDaIgreja(tx, a.igreja_id)) throw new BadRequestException('A data da ata ainda é futura.');
      const consolidados = dadosConsolidadosAta(dados, entrada.conteudo, r.instalacao_formal);
      validarResolucoes(entrada, config, consolidados, r.itens_pauta, m.tipo);
      if (
        !isDeepStrictEqual(consolidados.participantes, dados.participantes) &&
        (await tx.documento_versao.count({
          where: { igreja_id: a.igreja_id, reuniao_id: r.id, congelado_em: { not: null }, documento: { tipo: 'ATA' } },
        }))
      )
        throw new ConflictException(
          'A mesa e as presenças já foram formalizadas em outra ata desta reunião. Confira os participantes registrados.',
        );
      const encerramento = Date.parse(consolidados.fim!);
      if (encerramento > Date.now()) {
        const configuracao = await tx.configuracao_fuso_igreja.findUnique({ where: { igreja_id: a.igreja_id }, select: { fuso_iana: true } });
        const fuso = configuracao?.fuso_iana ?? 'UTC';
        const dataHora = new Intl.DateTimeFormat('pt-BR', { timeZone: fuso, dateStyle: 'short', timeStyle: 'short' }).format(encerramento);
        throw new BadRequestException({
          destino: 'encerramento-ata',
          message: `O encerramento informado para ${dataHora} (${fuso}) ainda está no futuro. Aguarde esse horário ou corrija a data e a hora para refletir o encerramento da reunião.`,
        });
      }
      await this.cadastros.conferirConvocacao(tx,a,r.contexto_id,consolidados,r.id,dados);
      const pendencias = pendenciasMesa(consolidados, consolidados.participantes, vinculo || dados.situacao ? entrada.conteudo : undefined);
      pendencias.push(...pendenciasAssinaturasReuniao(config.assinaturas_reuniao, r.participantes, entrada.conteudo));
      if (pendencias.length) throw new BadRequestException({ message: pendencias[0].mensagem, destino: pendencias[0].destino });
    }
    return competenciaTermo;
  }

  async conferencia(a: AtorSecretaria, id: string, dados: unknown) {
    const pedido = dto.validar(z.strictObject({ ...dto.revisao, acao: z.enum(['aprovar', 'deliberar', 'aprovar-leitura', 'coletar-ata', 'expedir-convocacao']) }), dados);
    const { fonte, conferencia, anexos } = await this.base.prisma.$transaction(async tx => {
      const d = await this.base.documento(tx, a, id);
      const fluxoAta = pedido.acao === 'aprovar-leitura' || pedido.acao === 'coletar-ata';
      const expedicaoDireta = pedido.acao === 'expedir-convocacao';
      if (expedicaoDireta) {
        exigirAssinaturas();
        await this.base.autorizarExpedicaoConvocacao(tx, a, d);
      } else if (fluxoAta) await this.base.autorizarRedacaoAta(tx, a, d);
      else await this.base.competente(tx, a, d.contexto_id, pedido.acao === 'aprovar' ? 'pode_aprovar' : 'pode_deliberar');
      this.base.conferirRevisao(d.revisao, pedido.revisao);
      if (d.estado !== 'EM_EDICAO' || (pedido.acao === 'deliberar' && d.tipo !== 'ATA')) throw new ConflictException('A revisão já não está disponível para esta decisão.');
      const atual = d.versoes.find(v => v.numero === d.versao_atual)!;
      if (pedido.acao === 'aprovar-leitura' || expedicaoDireta) {
        const entrada = this.entradaSalva(atual);
        if (expedicaoDireta) await this.prepararNumeroConvocacao(tx, a, d, atual);
        else if (!d.numero) {
          const escolha = entrada.conteudo.numeracao_minuta ?? { modo: 'SEQUENCIAL', numero: null };
          d.numero = await numeroDaMinuta(tx, a.igreja_id, d.contexto_id, d.tipo, escolha);
          if (!d.numero) throw new BadRequestException('Informe o número da ata.');
          const c = await this.base.contexto(tx, a, d.contexto_id);
          if (atual.livro_id) {
            const livro = await this.livros.autorizado(tx, a, atual.livro_id);
            d.identificacao_livro = identificacaoAtaLivro(d.numero, livro, c.orgao?.nome ?? c.nome);
          } else {
            d.ano = atual.data_documento.getUTCFullYear();
            d.sigla = c.orgao?.sigla ?? c.sigla;
          }
        }
        const { fonteConferida } = await this.conferirAprovacao(tx, a, d, true);
        const fonte = await fonteConferida(identificacaoDocumento(d));
        return { fonte, conferencia: conferenciaDocumental(fonte.fonte, fonte.impressao.sha256, atual.anexos),
          anexos: atual.anexos.map(a => ({ nome: a.nome, sha256: a.arquivo.sha256 })) };
      }
      const entrada = this.entradaSalva(atual);
      const { fonteConferida, vinculo } = await this.validarVersao(tx, a, d.contexto_id, id, entrada, atual, d.restrito, d.numero);
      const fonte = await fonteConferida(identificacaoDocumento(d));
      const base = conferenciaDocumental(fonte.fonte, fonte.impressao.sha256, atual.anexos);
      this.conferirEncaminhamento(d, atual, base);
      if (pedido.acao === 'aprovar' || pedido.acao === 'coletar-ata') {
        this.conferirProntidao(d, atual);
        this.conferirTeorDeliberado(d, atual, base.sha256);
        if (vinculo) {
          const paginas = await this.artefatos.paginasMedidas(tx, d, atual, fonte);
          this.artefatos.fixarPaginacao(fonte, await this.livros.preverReserva(tx, vinculo, paginas), atual.anexos);
        }
      }
      return { fonte, conferencia: conferenciaDocumental(fonte.fonte, fonte.impressao.sha256, atual.anexos),
        anexos: atual.anexos.map(a => ({ nome: a.nome, sha256: a.arquivo.sha256 })) };
    }, { isolationLevel: 'RepeatableRead' });
    return { conferencia, numero: fonte.fonte.numero, anexos, pdf: await this.artefatos.pdfConferencia(fonte) };
  }

  private conferirEncaminhamento(d: { encaminhado_em: Date | null }, atual: { conferencia_encaminhada: Prisma.JsonValue }, presente: ReturnType<typeof conferenciaDocumental>) {
    if (!d.encaminhado_em || !atual.conferencia_encaminhada) return;
    const salva = dto.conferenciaDocumentoSchema.parse(atual.conferencia_encaminhada);
    exigirConferencia(salva, presente, 'Salve a minuta e encaminhe a revisão atualizada antes de decidir.');
  }

  private conferirTeorDeliberado(d: { tipo: string; contexto_id: string }, atual: { deliberacoes: { impressao_conferida: string | null }[] }, hash: string) {
    if (d.tipo === 'ATA' && atual.deliberacoes.at(-1)?.impressao_conferida !== hash) {
      registrarEventoDocumental('teor_deliberado_divergente', { contexto: d.contexto_id });
      throw new ConflictException('A ata exige deliberação sobre o teor atualmente apresentado. Confira e registre a decisão desta revisão.');
    }
  }

  private conferirProntidao(d: Awaited<ReturnType<SecretariaBaseService['documento']>>, atual: typeof d.versoes[number]) {
    if (!d.encaminhado_em || !d.numero) throw new BadRequestException('Encaminhe a versão antes de aprovar.');
    if (d.tipo === 'ATA' && (atual.deliberacoes.at(-1)?.resultado !== 'APROVADA' || atual.deliberacoes.at(-1)?.revisao_conteudo !== atual.revisao_conteudo)) {
      throw new BadRequestException('Registre a aprovação deliberativa desta versão da ata.');
    }
  }

  private async prepararNumeroConvocacao(tx: Tx, a: AtorSecretaria, d: Awaited<ReturnType<SecretariaBaseService['documento']>>,
    atual: typeof d.versoes[number]) {
    const dia = atual.data_documento.toISOString().slice(0, 10);
    if (dia > await hojeDaIgreja(tx, a.igreja_id)) throw new BadRequestException('Documento futuro não pode ser expedido.');
    if (d.numero === null) {
      const escolha = this.entradaSalva(atual).conteudo.numeracao_minuta ?? { modo: 'SEQUENCIAL', numero: null };
      d.numero = await numeroDaMinuta(tx, a.igreja_id, d.contexto_id, d.tipo, escolha);
      if (!d.numero) throw new BadRequestException('Informe o número da convocação.');
    }
    const c = await this.base.contexto(tx, a, d.contexto_id);
    d.ano ??= atual.data_documento.getUTCFullYear();
    d.sigla ??= c.orgao.sigla ?? c.sigla;
  }

  medir(a: AtorSecretaria, id: string, dados: unknown) {
    exigirLivros();
    const v = dto.validar(dto.medicaoLivroSchema, dados);
    return transacaoComRetentativa(this.base.prisma, async tx => {
      const d = await this.base.documento(tx, a, id);
      await this.base.preparar(tx, a, d.contexto_id);
      this.base.conferirRevisao(d.revisao, v.revisao);
      if (d.estado !== 'EM_EDICAO') throw new BadRequestException('A medição exige documento em edição.');
      exigirEscritaDocumental(d.contexto_id);
      const { atual, vinculo, fonteConferida } = await this.conferirAprovacao(tx, a, d);
      this.conferirProntidao(d, atual);
      if (!vinculo) throw new BadRequestException('A versão não está vinculada a um livro.');
      const fonte = await fonteConferida(identificacaoDocumento(d));
      return this.artefatos.enfileirarMedicao(tx, a, d, atual, fonte);
    }, Prisma.TransactionIsolationLevel.Serializable, erro => erro instanceof Prisma.PrismaClientKnownRequestError &&
      erro.code === 'P2002' && Array.isArray(erro.meta?.target) && erro.meta.target.includes('versao_id'));
  }

  executar(a: AtorSecretaria, id: string, acao: 'encaminhar' | 'aprovar' | 'cancelar' | 'anular' | 'aprovar-leitura' | 'coletar-ata' | 'expedir-convocacao', dados: unknown) {
    const leitura = acao === 'aprovar-leitura';
    const expedicaoDireta = acao === 'expedir-convocacao';
    const coleta = acao === 'coletar-ata' || expedicaoDireta;
    const operacao = leitura ? 'encaminhar' : coleta ? 'aprovar' : acao;
    const registro = leitura ? dto.validar(dto.comandoSchema.extend({ conferencia: dto.conferenciaDocumentoSchema }), dados) : null;
    const aprovacao = expedicaoDireta ? {
      ...dto.validar(dto.aprovacaoSchema.omit({ autoridade: true, evidencia: true }).required({ conferencia: true, modalidade: true }), dados),
      autoridade: 'Emissor autorizado pelo modelo da convocação',
      evidencia: 'Conferência da versão pelo emissor',
    } : operacao === 'aprovar' ? dto.validar(dto.aprovacaoSchema, dados) : null;
    const v = registro ?? aprovacao ?? dto.validar(dto.comandoSchema, dados);
    const modalidade = aprovacao?.modalidade;
    if (coleta && !modalidade) throw new BadRequestException('Selecione a modalidade de assinatura.');
    if (operacao === 'aprovar' && modalidade) exigirAssinaturas();
    if (operacao === 'aprovar' && assinaturasDisponiveis() && !modalidade) throw new BadRequestException('Selecione a modalidade de assinatura.');
    return this.base.comando(a, acao.toUpperCase(), id, v, async tx => {
      const d = await this.base.documento(tx, a, id);
      this.base.conferirRevisao(d.revisao, v.revisao);
      const emissor = expedicaoDireta ? await this.base.autorizarExpedicaoConvocacao(tx, a, d) : null;
      if (!emissor) {
        if (leitura || coleta) await this.base.autorizarRedacaoAta(tx, a, d);
        else if (operacao === 'encaminhar') await this.base.preparar(tx, a, d.contexto_id);
        else await this.base.competente(tx, a, d.contexto_id, 'pode_aprovar');
      }
      const versaoAtual = d.versoes.find(r => r.numero === d.versao_atual)!;
      if (!expedicaoDireta && (operacao === 'encaminhar' || operacao === 'aprovar') && versaoAtual.modelo?.finalidade === 'CONVOCACAO' &&
        (await this.base.contexto(tx, a, d.contexto_id)).orgao.tipo === 'CONSELHO')
        throw new BadRequestException('Use a expedição direta da convocação do Conselho.');
      if (!leitura && operacao === 'encaminhar' && versaoAtual.modelo) await this.base.autorizarModelo(tx, a, d.contexto_id, versaoAtual.modelo.configuracao, a.perfil === 'COMUM' ? 'editar' : 'criar', true);
      if (versaoAtual.livro_id) exigirLivros();
      if (operacao === 'cancelar' || operacao === 'anular') {
        if (operacao === 'anular' ? d.estado !== 'EXPEDIDO' : !['EM_EDICAO', 'APROVADO'].includes(d.estado)) throw new BadRequestException('Transição de estado inválida.');
        if (operacao === 'cancelar') await cancelarExpedicao(tx, versaoAtual.id);
        if (operacao === 'cancelar' && versaoAtual.livro_id) {
          await cancelarNumeroAta(tx, id, 'CANCELAMENTO');
          await this.livros.cancelarReserva(tx, versaoAtual.id);
          if (dto.finalidadeTermo(versaoAtual.modelo?.finalidade)) {
            await tx.livro_atas.update({ where: { id: versaoAtual.livro_id }, data: { revisao: { increment: 1 } } });
          }
        }
        if (operacao === 'anular' && versaoAtual.livro_id && dto.finalidadeTermo(versaoAtual.modelo?.finalidade)) {
          throw new BadRequestException('Termo efetivado integra o acervo e exige ato complementar.');
        }
        await tx.documento.update({ where: { id }, data: { estado: operacao === 'anular' ? 'ANULADO' : 'CANCELADO', revisao: { increment: 1 } } });
        return { id, revisao: d.revisao + 1 };
      }
      if (d.estado !== 'EM_EDICAO') throw new BadRequestException('Documento deve estar em edição.');
      exigirEscritaDocumental(d.contexto_id);
      const reservarProvisorio = d.numero_provisorio !== null && d.numero_provisorio !== undefined ||
        d.numero === null && (leitura || !!(versaoAtual.conteudo as dto.VersaoInput['conteudo']).numeracao_minuta);
      const numeroAnterior = identificacaoDocumento(d);
      if (expedicaoDireta) await this.prepararNumeroConvocacao(tx, a, d, versaoAtual);
      // A reserva e as conferências estão na mesma transação. Uma pendência desfaz a reserva.
      const conteudoSalvo = dto.conteudoSchema.parse(versaoAtual.conteudo);
      const escolha = conteudoSalvo.numeracao_minuta ?? (leitura ? { modo: 'SEQUENCIAL', numero: null } : undefined);
      let escolhido: number | undefined;
      if (operacao === 'encaminhar' && d.numero === null && escolha) {
        const livre = await numeroDaMinuta(tx, a.igreja_id, d.contexto_id, d.tipo, escolha);
        if (!livre || escolha.numero !== null && livre !== escolha.numero) throw new ConflictException('Confira o número atualizado da minuta e salve antes de aprovar.');
        escolhido = livre;
      }
      if (operacao === 'encaminhar' && d.numero === null && d.tipo === 'ATA' && versaoAtual.livro_id) {
        const contexto = await this.base.contexto(tx, a, d.contexto_id);
        const livro = await this.livros.autorizado(tx, a, versaoAtual.livro_id);
        const nomeContexto = contexto.orgao?.nome ?? contexto.nome;
        if (escolhido !== undefined) {
          d.numero = escolhido;
          d.identificacao_livro = identificacaoAtaLivro(escolhido, livro, nomeContexto);
        } else await numerarAta(tx, d, { conteudo: conteudoSalvo }, livro, nomeContexto);
      }
      if (operacao === 'encaminhar' && d.numero === null) {
        const ano = versaoAtual.data_documento.getUTCFullYear();
        const serie = { igreja_id: a.igreja_id, contexto_id: d.contexto_id, tipo: d.tipo, perfil: d.perfil, ano };
        if (escolhido !== undefined) {
          await tx.$executeRaw`INSERT INTO contador_documento (igreja_id, contexto_id, tipo, perfil, ano, ultimo)
            VALUES (${a.igreja_id}, ${d.contexto_id}, ${d.tipo}::documento_tipo, ${d.perfil}, ${ano}, ${escolhido})
            ON CONFLICT (igreja_id, contexto_id, tipo, perfil, ano) DO UPDATE SET ultimo = GREATEST(contador_documento.ultimo, EXCLUDED.ultimo)`;
          d.numero = escolhido;
        } else {
          const contador = await tx.contador_documento.upsert({ where: { igreja_id_contexto_id_tipo_perfil_ano: serie }, create: { ...serie, ultimo: 1 }, update: { ultimo: { increment: 1 } } });
          d.numero = contador.ultimo;
        }
        d.ano = ano;
      }
      const { atual, entrada, c, vinculo, competenciaTermo, fonteConferida, retratos, pautaResolucoes } = await this.conferirAprovacao(tx, a, d, operacao === 'encaminhar' || expedicaoDireta);
      // Uma mudança de valor visível, inclusive a primeira numeração, altera a revisão lida.
      const salvos = (atual.conteudo as dto.VersaoInput['conteudo']).valores;
      if (operacao === 'encaminhar' && !d.identificacao_livro) d.sigla ??= c.orgao?.sigla ?? c.sigla;
      const fonte = await fonteConferida(identificacaoDocumento(d));
      const conferencia = conferenciaDocumental(fonte.fonte, fonte.impressao.sha256, atual.anexos);
      const ultimaDecisao = atual.deliberacoes.at(-1);
      const encaminhada = d.encaminhado_em && atual.conferencia_encaminhada && dto.conferenciaDocumentoSchema.parse(atual.conferencia_encaminhada);
      const mudouTeor = !!encaminhada && encaminhada.sha256 !== conferencia.sha256 ||
        numeroAnterior !== identificacaoDocumento(d) ||
        !!ultimaDecisao && ultimaDecisao.revisao_conteudo === atual.revisao_conteudo && ultimaDecisao.impressao_conferida !== conferencia.sha256 ||
        ocorrencias(entrada.conteudo.composicao).some(uso =>
        !isDeepStrictEqual(itensCampo(uso, salvos), itensCampo(uso, entrada.conteudo.valores)));
      if (operacao === 'aprovar' && !expedicaoDireta) this.conferirEncaminhamento(d, atual, conferencia);
      if (mudouTeor && operacao === 'aprovar' && !expedicaoDireta) throw new ConflictException(d.tipo === 'ATA'
        ? 'Os campos da ata mudaram. Salve a minuta e delibere sobre a revisão atualizada.'
        : 'Os campos do documento mudaram. Confira a minuta e encaminhe a revisão atualizada.');
      if (operacao === 'encaminhar') {
        if (registro) {
          exigirConferencia(registro.conferencia, conferencia);
          const reuniao = await this.cadastros.reuniao(tx, a, atual.reuniao_id!);
          const mesa = reuniao.instalacao_formal ? await mesaVigente(tx, reuniao) : null;
          if (reuniao.instalacao_formal && !mesa) throw new BadRequestException('Instale a mesa antes de registrar a aprovação.');
          const efetivos = dadosConsolidadosAta(
            dto.reuniaoDadosSchema.parse(reuniao.dados),
            entrada.conteudo,
            reuniao.instalacao_formal,
          );
          await tx.deliberacao_ata.create({ data: { igreja_id: a.igreja_id, contexto_id: d.contexto_id, versao_id: atual.id,
            reuniao_id: reuniao.id, mesa_id: mesa?.id, data: dataCivil(entrada.data_documento), resultado: 'APROVADA',
            autoridade: registro.autoridade, evidencia: registro.evidencia, revisao_conteudo: atual.revisao_conteudo + (mudouTeor ? 1 : 0),
            impressao_conferida: conferencia.sha256, ...(mesa && { conferencia_votacao: json(conferirVotacao(mesa, reuniao.participantes, efetivos.quorum_minimo, true)) }) } });
        }
        await tx.documento_versao.update({ where: { id: atual.id }, data: { conferencia_encaminhada: json(conferencia), conteudo: json(entrada.conteudo), ...(mudouTeor && { revisao_conteudo: { increment: 1 } }) } });
        await tx.documento.update({ where: { id }, data: { ...(reservarProvisorio ? { numero: null, numero_provisorio: d.numero } : { numero: d.numero }), identificacao_livro: d.identificacao_livro, ano: d.ano, sigla: d.identificacao_livro ? null : d.sigla ?? c.orgao?.sigla ?? c.sigla, encaminhado_em: new Date(), revisao: { increment: 1 } } });
      } else {
        if (entrada.data_documento > await hojeDaIgreja(tx, a.igreja_id)) throw new BadRequestException('Documento futuro não pode ser aprovado.');
        if (!expedicaoDireta) this.conferirProntidao(d, atual);
        this.conferirTeorDeliberado(d, atual, conferencia.sha256);
        const aprovador = emissor ?? (coleta ? await this.base.operador(tx, a) : await this.base.competente(tx, a, d.contexto_id, 'pode_aprovar'));
        const competenciasAprovador = (await this.base.concessoes(tx, a, d.contexto_id)).filter(c => c.pode_aprovar).map(c => c.id);
        const igreja = await tx.igreja.findUniqueOrThrow({ where: { id: a.igreja_id }, select: igrejaSelect });
        // Atualiza retratos sem trocar os arrolados usados pelas resoluções.
        const arrolados: typeof atual.arrolados = [];
        const porPessoa = new Map(atual.arrolados.map(p => [p.pessoa_id, p.id]));
        for (const p of entrada.conteudo.arrolados) {
          const retrato = retratos.get(p.pessoa_id)!;
          arrolados.push(await tx.arrolado_documento.update({
            where: { id: porPessoa.get(p.pessoa_id)! }, data: { retrato: json(retrato) },
          }));
        }
        if (coleta && modalidade === 'ELETRONICA') await this.artefatos.assinaturas.conferirCanaisAta(tx, a.igreja_id, arrolados);
        if (d.tipo === 'ATA' && atual.reuniao_id) {
          const origem = await this.cadastros.reuniao(tx,a,atual.reuniao_id);
          const dados = dto.reuniaoDadosSchema.parse(origem.dados);
          const consolidado = dadosConsolidadosAta(dados, entrada.conteudo, origem.instalacao_formal);
          // A ata pode ter sua própria mesa e lista nominal sem expor os nomes na reunião pública.
          if (d.restrito && !origem.restrito) consolidado.participantes = dados.participantes;
          else if (!isDeepStrictEqual(consolidado.participantes, dados.participantes))
            await sincronizarParticipantesAta(tx, origem, consolidado.participantes, entrada.conteudo);
          const endereco=origem.local_efetivo_retrato as {descritivo?:string} | null;
          const mudouLocal=endereco && endereco.descritivo!==consolidado.local_efetivo;
          await tx.reuniao.update({where:{id:origem.id},data:{dados:json(consolidado),revisao:{increment:1},
            ...(mudouLocal && {local_efetivo_id:null,local_efetivo_retrato:Prisma.DbNull})}});
        }
        const reuniao = atual.reuniao_id ? await this.cadastros.reuniao(tx, a, atual.reuniao_id) : null;
        const numero = identificacaoDocumento(d);
        const nomeContexto = c.orgao?.nome ?? c.nome;
        // A minuta pode ser reaberta. A reserva permanente no volume começa com a coleta.
        if (d.tipo === 'ATA' && vinculo && d.numero_provisorio) {
          await reservarNumeroNoLivro(tx, d, vinculo.livro, d.numero_provisorio);
        }
        const reserva = vinculo ? await this.livros.reservar(tx, vinculo, atual, await this.artefatos.paginasMedidas(tx, d, atual, fonte)) : null;
        const paginacao = reserva && vinculo ? {
          ...reserva, numero_livro: vinculo.livro.numero, serie_livro: vinculo.livro.serie,
        } : null;
        if (reserva) this.artefatos.fixarPaginacao(fonte, reserva, atual.anexos);
        exigirConferencia(aprovacao?.conferencia, conferenciaDocumental(fonte.fonte, fonte.impressao.sha256, atual.anexos));
        await this.artefatos.incorporarImagens(fonte);
        const fuso = await tx.configuracao_fuso_igreja.findUnique({ where: { igreja_id: a.igreja_id }, select: { fuso_iana: true } });
        const fonteCongelada = {
          ...(pautaResolucoes && { pauta_resolucoes: pautaResolucoes }),
          impressao: fonte.impressao, fuso_iana: fuso?.fuso_iana ?? 'UTC', renderizacao: fonte,
          igreja, contexto: {
            id: c.id, tipo: c.tipo, nome: nomeContexto, sigla: d.sigla ?? c.orgao?.sigla ?? c.sigla,
            orgao: c.orgao ? { tipo: c.orgao.tipo, constituicao: c.orgao.constituicao } : null,
          },
          modelo: atual.modelo, titulo_modelo: fonte.fonte.titulo, numero, arrolados, anexos: atual.anexos, reuniao,
          ...(entrada.resolucoes.length ? { resolucoes: entrada.resolucoes, resolucoes_somente_deliberado: true } : {}),
          ...(paginacao ? { registro_livro: paginacao } : {}),
          ...(competenciaTermo ? { competencia_termo: competenciaTermo } : {}),
          deliberacao: atual.deliberacoes.at(-1) ?? null,
          [coleta ? 'encaminhamento_assinaturas' : 'aprovacao_tecnica']: {
            usuario_id: a.sub, pessoa_id: aprovador.pessoa_id, nome: aprovador.nome_usuario, perfil: aprovador.perfil,
            competencias_ids: competenciasAprovador, autoridade: v.autoridade, evidencia: v.evidencia, data: new Date().toISOString(),
          },
        };
        await tx.documento_versao.update({ where: { id: atual.id }, data: {
          conteudo: json(entrada.conteudo), congelado_em: new Date(), fonte_congelada: json(fonteCongelada),
        } });
        if (modalidade) {
          await tx.expedicao_documento.create({ data: {
            versao_id: atual.id, igreja_id: a.igreja_id, contexto_id: d.contexto_id, operador_id: a.sub,
            modalidade, fuso_iana: fuso?.fuso_iana ?? 'UTC', codigo_verificacao: randomBytes(16).toString('hex'),
          } });
        }
        await this.artefatos.enfileirarMatriz(tx, a, d, atual, fonte);
        if (expedicaoDireta && d.numero) {
          await tx.$executeRaw`INSERT INTO contador_documento (igreja_id, contexto_id, tipo, perfil, ano, ultimo)
            VALUES (${a.igreja_id}, ${d.contexto_id}, ${d.tipo}::documento_tipo, ${d.perfil}, ${d.ano}, ${d.numero})
            ON CONFLICT (igreja_id, contexto_id, tipo, perfil, ano) DO UPDATE SET ultimo = GREATEST(contador_documento.ultimo, EXCLUDED.ultimo)`;
        }
        await tx.documento.update({ where: { id }, data: { estado: 'APROVADO', revisao: { increment: 1 },
          ...(expedicaoDireta && { numero: null, numero_provisorio: d.numero, ano: d.ano, sigla: d.sigla, encaminhado_em: new Date() }),
        } });
      }
      return { id, revisao: d.revisao + 1 };
    });
  }

  retomarLeitura(a: AtorSecretaria, id: string, dados: unknown) {
    const v = dto.validar(z.strictObject({ ...dto.chave, ...dto.revisao }), dados);
    return this.base.comando(a, 'RETOMAR-ATA', id, v, async tx => {
      const d = await this.base.documento(tx, a, id);
      await this.base.autorizarRedacaoAta(tx, a, d);
      this.base.conferirRevisao(d.revisao, v.revisao);
      const atual = d.versoes.find(r => r.numero === d.versao_atual)!;
      if (d.estado !== 'EM_EDICAO' || atual.congelado_em) throw new ConflictException('A coleta de assinaturas já foi iniciada.');
      this.conferirProntidao(d, atual);
      await tx.documento_versao.update({ where: { id: atual.id }, data: { conferencia_encaminhada: Prisma.DbNull, revisao_conteudo: { increment: 1 } } });
      if (d.numero_provisorio && atual.livro_id) await cancelarNumeroAta(tx, id, 'RETOMADA_EDICAO');
      return tx.documento.update({ where: { id }, data: { encaminhado_em: null, ...(d.numero_provisorio && { numero_provisorio: null, identificacao_livro: null, ano: null, sigla: null }), revisao: { increment: 1 } }, select: { id: true, revisao: true } });
    });
  }

  deliberar(a: AtorSecretaria, id: string, dados: unknown) {
    const v = dto.validar(dto.deliberacaoSchema, dados);
    return this.base.comando(a, 'DELIBERAR_ATA', id, v, async tx => {
      const d = await this.base.documento(tx, a, id);
      this.base.conferirRevisao(d.revisao, v.revisao);
      await this.base.competente(tx, a, d.contexto_id, 'pode_deliberar');
      if (d.tipo !== 'ATA' || d.estado !== 'EM_EDICAO') throw new BadRequestException('Deliberação exige ata em edição.');
      exigirEscritaDocumental(d.contexto_id);
      if (v.data > await hojeDaIgreja(tx, a.igreja_id)) throw new BadRequestException('Deliberação futura não pode ser registrada.');
      const atual = d.versoes.find(r => r.numero === d.versao_atual)!;
      const r = await this.cadastros.reuniao(tx, a, v.reuniao_id);
      const origem = await this.cadastros.reuniao(tx, a, atual.reuniao_id!);
      const registro = dto.validar(dto.reuniaoDadosSchema, r.dados);
      const rd =
        r.id === origem.id
          ? dadosConsolidadosAta(registro, dto.conteudoSchema.parse(atual.conteudo), r.instalacao_formal)
          : registro;
      await this.cadastros.conferirConvocacao(tx,a,r.contexto_id,rd,r.id,registro);
      if (rd.situacao && !['EM_ANDAMENTO', 'ENCERRADA'].includes(rd.situacao))
        throw new BadRequestException('A reunião deliberativa exige realização registrada.');
      if (r.contexto_id !== d.contexto_id || r.data < origem.data || dataCivil(v.data).getTime() !== r.data.getTime() || (r.restrito && !d.restrito) || !rd.quorum_conferido || (rd.total_presentes ?? r.participantes.filter(p => p.presente).length) < rd.quorum_minimo) throw new BadRequestException('Reunião deliberativa, data, sigilo ou quórum incompatíveis.');
      for (const papel of ['PRESIDENTE', 'SECRETARIO']) if (!rd.participantes.some(p => p.presente && p.papeis.includes(papel))) throw new BadRequestException('Mesa deliberativa incompleta.');
      const mesa = r.instalacao_formal ? await mesaVigente(tx, r) : null;
      if (r.instalacao_formal && !mesa) throw new BadRequestException('Instale a mesa da assembleia antes de registrar a deliberação.');
      const entrada = this.entradaSalva(atual);
      const { fonteConferida } = await this.validarVersao(tx, a, d.contexto_id, id, entrada, atual, d.restrito, d.numero);
      const fonte = await fonteConferida(identificacaoDocumento(d));
      const conferencia = conferenciaDocumental(fonte.fonte, fonte.impressao.sha256, atual.anexos);
      exigirConferencia(v.conferencia, conferencia);
      this.conferirEncaminhamento(d, atual, conferencia);
      const anterior = atual.deliberacoes.at(-1);
      const novaRevisao = anterior?.revisao_conteudo === atual.revisao_conteudo && anterior.impressao_conferida !== conferencia.sha256;
      const revisaoConteudo = atual.revisao_conteudo + (novaRevisao ? 1 : 0);
      await tx.documento_versao.update({ where: { id: atual.id }, data: { conteudo: json(entrada.conteudo), revisao_conteudo: revisaoConteudo } });
      await tx.deliberacao_ata.create({ data: { ...(mesa && { conferencia_votacao: json(conferirVotacao(mesa, r.participantes, rd.quorum_minimo, true)) }), mesa_id: mesa?.id, igreja_id: a.igreja_id, contexto_id: d.contexto_id, versao_id: atual.id, impressao_conferida: conferencia.sha256, revisao_conteudo: revisaoConteudo, reuniao_id: r.id, data: dataCivil(v.data), resultado: v.resultado, autoridade: v.autoridade, evidencia: v.evidencia } });
      await tx.documento.update({ where: { id }, data: { revisao: { increment: 1 } } });
      return { id, revisao: d.revisao + 1 };
    });
  }

  retificar(a: AtorSecretaria, id: string, dados: unknown) {
    const v = dto.validar(dto.retificarSchema, dados);
    return this.base.comando(a, 'RETIFICAR_DOCUMENTO', id, v, async tx => {
      const d = await this.base.documento(tx, a, id);
      await this.base.competente(tx, a, d.contexto_id, 'pode_aprovar');
      this.base.conferirRevisao(d.revisao, v.revisao);
      if (!['APROVADO', 'EXPEDIDO', 'ANULADO'].includes(d.estado)) throw new BadRequestException('Retificação exige versão aprovada ou expedida.');
      const atual = d.versoes.find(r => r.numero === d.versao_atual)!;
      if (atual.livro_id) exigirLivros();
      if (dto.finalidadeTermo(atual.modelo?.finalidade)) throw new BadRequestException('Cancele o termo pendente e crie um novo termo, ou vincule um ato complementar ao livro encerrado.');
      const versao = { ...v.versao, conteudo: structuredClone(v.versao.conteudo), resolucoes: v.versao.resolucoes ?? entradaResolucoes(atual.resolucoes) };
      const novoDocumento = d.estado === 'EXPEDIDO' || d.estado === 'ANULADO';
      const { m, config, vinculo, c, retratos } = await this.validarVersao(tx, a, d.contexto_id, id, versao, atual, d.restrito, novoDocumento ? null : d.numero, novoDocumento);
      if (m.finalidade === 'CONVOCACAO' && versao.reuniao_id) {
        const aberto = await this.cadastros.convocacaoEmCurso(tx, a, d.contexto_id, versao.reuniao_id);
        if (aberto && aberto.documento.id !== d.id) throw new ConflictException('Já existe uma convocação em andamento para esta reunião.');
      }
      if (novoDocumento || m.id !== atual.modelo_versao_id) await this.base.autorizarModelo(tx, a, d.contexto_id, m.configuracao, 'criar');
      if ((novoDocumento || !(atual.conteudo as dto.VersaoInput['conteudo']).composicao) &&
          (versao.conteudo.composicao || config.composicao_padrao)) exigirEditorPagina(d.contexto_id);
      if (dto.finalidadeTermo(m.finalidade)) throw new BadRequestException('Termo de livro deve ser criado como novo documento.');
      if (m.tipo !== d.tipo || (d.tipo === 'ATA' && config.perfil !== d.perfil)) throw new BadRequestException('Tipo e perfil devem ser preservados.');
      if (d.estado === 'EXPEDIDO' || d.estado === 'ANULADO') {
        const novo = await tx.documento.create({ data: { igreja_id: a.igreja_id, contexto_id: d.contexto_id, tipo: d.tipo, perfil: d.perfil, restrito: d.restrito } });
        await numerarAta(tx, novo, versao, vinculo?.livro, c.orgao?.nome ?? c.nome);
        const nova = await this.novaVersao(tx, a, novo.id, d.contexto_id, 1, versao, atual.id, retratos);
        if (d.tipo === 'ATA') await this.referencias.reatribuirNaEdicao(tx, a, id, novo.id, nova.id, v.reatribuicao_atos);
        return { id: novo.id, revisao: 1 };
      }
      if (d.ano && d.ano !== Number(v.versao.data_documento.slice(0, 4))) throw new BadRequestException('Ano reservado não pode mudar.');
      if (d.numero !== null && atual.livro_id !== (versao.livro_id ?? null)) throw new BadRequestException('Preserve o livro ao retificar a versão. Transfira a minuta após a retificação.');
      await cancelarExpedicao(tx, atual.id);
      if (atual.livro_id) await this.livros.cancelarReserva(tx, atual.id);
      const nova = await this.novaVersao(tx, a, id, d.contexto_id, d.versao_atual + 1, versao, atual.id, retratos);
      if (d.tipo === 'ATA') await this.referencias.reatribuirNaEdicao(tx, a, id, id, nova.id, v.reatribuicao_atos);
      await tx.documento.update({ where: { id }, data: { versao_atual: { increment: 1 }, revisao: { increment: 1 }, estado: 'EM_EDICAO', encaminhado_em: null } });
      return { id, revisao: d.revisao + 1 };
    });
  }

  private async modeloDestino(tx: Tx, a: AtorSecretaria, id: string, restrito: boolean) {
    const m = await tx.modelo_documento_versao.findFirst({ where: { id, igreja_id: a.igreja_id }, select: { contexto_id: true, configuracao: true, tipo: true } });
    if (!m) throw new BadRequestException('Modelo de destino indisponível.');
    await this.base.autorizarModelo(tx, a, m.contexto_id, m.configuracao, 'editar', true);
    if (restrito) {
      if (m.tipo === 'ATA') {
        if (!(await permissoesAtasDaConta(tx, a.igreja_id, a.sub)).get(m.contexto_id)?.ler)
          throw new ForbiddenException('Ata restrita indisponível neste contexto.');
      } else await this.base.competente(tx, a, m.contexto_id, 'pode_consultar_restritos');
    }
    return { contexto: m.contexto_id, tipo: m.tipo, config: dto.validar(dto.configuracaoSchema, m.configuracao) };
  }

  previaOrigem(a: AtorSecretaria, dados: unknown) {
    const v = dto.validar(z.strictObject({ modelo_versao_id: z.uuid(), origem_id: z.uuid(), reuniao_id: z.uuid().optional(), restrito: z.boolean(), excluir: z.uuid().optional() }), dados);
    return this.base.prisma.$transaction(async tx => {
      const { contexto, tipo, config } = await this.modeloDestino(tx, a, v.modelo_versao_id, v.restrito);
      await this.base.conferirMotivador(tx, a, v.origem_id, v.excluir ?? '');
      if (tipo === 'ATA') {
        if (!v.reuniao_id) throw new BadRequestException('Selecione a reunião da ata.');
        const reuniao = await this.cadastros.reuniao(tx, a, v.reuniao_id);
        if (reuniao.contexto_id !== contexto || (reuniao.restrito && !v.restrito)) throw new BadRequestException('Reunião incompatível com a ata.');
      }
      return copiarOrigem(tx, this.base, a, contexto, v.restrito, config, v.origem_id, false, tipo === 'ATA' ? v.reuniao_id : undefined);
    }, { isolationLevel: 'RepeatableRead' });
  }

  motivadores(a: AtorSecretaria, consulta: Record<string, string>) {
    const { excluir, restrito, modelo_destino, reuniao_id, ...filtros } = dto.validar(z.object({
      modelo_destino: z.uuid().optional(), reuniao_id: z.uuid().optional(), excluir: z.uuid().optional(), restrito: z.enum(['true', 'false']).optional(),
    }).catchall(z.string()), consulta);
    return this.base.prisma.$transaction(async tx => {
      const conta = await this.base.operador(tx, a);
      const juvenisRestritos = await orgaosJuvenisRestritos(tx, conta, await hojeDaIgreja(tx, a.igreja_id));
      const contextos = conta.perfil === 'COMUM' ? await tx.contexto_secretaria.findMany({ where: { igreja_id: a.igreja_id }, include: { orgao: true } }) : null;
      const visiveis = contextos && (await Promise.all(contextos.map(async c => ({ id: c.id, pode: await this.base.contextoVisivel(tx, c, conta) }))))
        .filter(c => c.pode).map(c => c.id);
      const autorizados = restrito === 'true' ? (await this.base.concessoes(tx, a)).filter(c => c.pode_consultar_restritos).map(c => c.contexto_id) : [];
      let encadeamento = Prisma.empty;
      let convocatorias = false;
      if (modelo_destino) {
        const { contexto, tipo, config } = await this.modeloDestino(tx, a, modelo_destino, restrito === 'true');
        const ids = await versoesElegiveis(tx, a.igreja_id, contexto, config);
        encadeamento = ids.length ? Prisma.sql`AND d.contexto_id = ${contexto} AND d.estado = 'EXPEDIDO' AND v.modelo_versao_id IN (${Prisma.join(ids)})` : Prisma.sql`AND false`;
        convocatorias = tipo === 'ATA';
        if (convocatorias) encadeamento = reuniao_id ? Prisma.sql`${encadeamento} AND v.reuniao_id = ${reuniao_id}
          AND EXISTS (SELECT 1 FROM reuniao r WHERE r.id = v.reuniao_id AND r.igreja_id = d.igreja_id AND r.contexto_id = d.contexto_id AND (NOT r.restrito OR ${autorizados.includes(contexto)}))
          AND EXISTS (SELECT 1 FROM modelo_documento_versao mv WHERE mv.id = v.modelo_versao_id AND mv.finalidade = 'CONVOCACAO')` : Prisma.sql`AND false`;
      }
      const atasRestritas = restrito === 'true' ? await contextosDasAtasRestritas(tx, a.igreja_id, a.sub) : [];
      return selecionarDocumentos(tx, Prisma.sql`${tabelasDocumentais}
        WHERE d.igreja_id = ${a.igreja_id} AND v.numero = d.versao_atual ${encadeamento}
        ${juvenisRestritos.length ? Prisma.sql`AND c.orgao_id NOT IN (${Prisma.join(juvenisRestritos)})` : Prisma.empty}
        ${visiveis ? visiveis.length ? Prisma.sql`AND c.id IN (${Prisma.join(visiveis)})` : Prisma.sql`AND false` : Prisma.empty}
        AND ${visibilidadeDocumentosSql(autorizados, atasRestritas)}
        ${excluir ? Prisma.sql`AND d.id <> ${excluir}` : Prisma.empty}`, filtros, convocatorias, autorizados);
    }, { isolationLevel: 'RepeatableRead' });
  }

  async listar(a: AtorSecretaria, contexto: string, pagina: number) {
    return (await this.consultar(a, { contexto, pagina, visao: 'todos' })).itens;
  }

  consultar(a: AtorSecretaria, parametros: unknown) {
    const { contexto, pagina, tipo, visao, modelo, reuniao, estado, busca, de, ate } = dto.validar(dto.consultaDocumentosSchema, parametros);
    return this.base.prisma.$transaction(async tx => {
      const operador = await this.base.operador(tx, a, true);
      const { somenteAtas, somenteConsultaDocumental } = await this.base.contextoDeAtas(tx, a, contexto, true);
      if (reuniao) {
        const encontro = await this.cadastros.reuniao(tx, a, reuniao);
        if (encontro.contexto_id !== contexto) throw new NotFoundException('Reunião indisponível neste contexto.');
      }
      const atasRestritas = await contextosDasAtasRestritas(tx, a.igreja_id, a.sub);
      const restritos = (await this.base.concessoes(tx, a, contexto)).some(g => g.pode_consultar_restritos);
      const podeConsultarLivros = livrosDisponiveis() && !somenteAtas && !somenteConsultaDocumental;
      const linhas = await tx.$queryRaw<LinhaDocumento[]>`
        SELECT d.id, d.estado, d.revisao, d.versao_atual, d.tipo, coalesce(d.numero, d.numero_provisorio) AS numero, d.ano, d.sigla, d.identificacao_livro, d.criado_em,
               (d.estado = 'EM_EDICAO' AND d.encaminhado_em IS NOT NULL AND COALESCE(deliberacao.aprovada, false)) AS aprovada_pelos_presentes,
               mv.configuracao->'atuacao' AS regra_edicao,
               (d.estado = 'EM_EDICAO' AND d.versao_atual = 1 AND d.encaminhado_em IS NULL AND v.congelado_em IS NULL
                AND NOT (${a.perfil === 'COMUM'} AND d.tipo = 'ATA' AND EXISTS (
                  SELECT 1 FROM mesa_assembleia mesa WHERE mesa.reuniao_id = v.reuniao_id AND mesa.igreja_id = d.igreja_id
                    AND mesa.contexto_id = d.contexto_id AND mesa.vigente_desde <= CURRENT_TIMESTAMP
                ))) AS candidata_exclusao,
               ${numeroFormatado} AS numero_formatado,
               CASE WHEN l.id IS NOT NULL THEN jsonb_build_object('numero', l.numero, 'serie', l.serie) END AS livro,
               d.restrito, d.encaminhado_em, CASE WHEN v.congelado_em IS NOT NULL THEN ${tituloModeloHistorico} ELSE m.nome END AS modelo_nome, v.id AS versao_id, v.numero_original, v.assunto, v.data_documento
        FROM documento d
        JOIN contexto_secretaria c ON c.id = d.contexto_id AND c.igreja_id = d.igreja_id
        LEFT JOIN documento_versao v ON v.documento_id = d.id AND v.numero = d.versao_atual
          AND v.igreja_id = d.igreja_id AND v.contexto_id = d.contexto_id
        LEFT JOIN livro_atas l ON l.id = v.livro_id AND l.igreja_id = d.igreja_id AND l.contexto_id = d.contexto_id
          AND d.tipo = 'ATA' AND ${podeConsultarLivros} AND (NOT l.restrito OR ${restritos})
        LEFT JOIN LATERAL (
          SELECT da.resultado = 'APROVADA' AND da.impressao_conferida IS NOT NULL AND da.revisao_conteudo = v.revisao_conteudo AS aprovada
          FROM deliberacao_ata da WHERE da.versao_id = v.id AND d.tipo = 'ATA'
          ORDER BY da.criado_em DESC, da.id DESC LIMIT 1
        ) deliberacao ON true
        LEFT JOIN modelo_documento_versao mv ON mv.id = v.modelo_versao_id AND mv.igreja_id = d.igreja_id AND mv.contexto_id = d.contexto_id
        LEFT JOIN modelo_documento m ON m.id = mv.modelo_id AND m.igreja_id = mv.igreja_id AND m.contexto_id = mv.contexto_id
        WHERE d.igreja_id = ${a.igreja_id} AND d.contexto_id = ${contexto} AND d.excluido_em IS NULL
          ${reuniao ? Prisma.sql`AND v.reuniao_id = ${reuniao}` : Prisma.empty}
          ${tipo ? Prisma.sql`AND d.tipo = ${tipo}::documento_tipo` : Prisma.empty}
          ${visao === 'expedidos' ? Prisma.sql`AND d.estado = 'EXPEDIDO'` : visao === 'andamento' ? Prisma.sql`AND d.estado IN ('EM_EDICAO', 'APROVADO')` : Prisma.empty}
          ${estado === 'ENCAMINHADO' ? Prisma.sql`AND d.estado = 'EM_EDICAO' AND d.encaminhado_em IS NOT NULL AND NOT COALESCE(deliberacao.aprovada, false)` :
            estado === 'APROVADO' ? Prisma.sql`AND (d.estado = 'APROVADO' OR (d.estado = 'EM_EDICAO' AND d.encaminhado_em IS NOT NULL AND deliberacao.aprovada))` :
            estado === 'EM_EDICAO' ? Prisma.sql`AND d.estado = 'EM_EDICAO' AND d.encaminhado_em IS NULL` :
            estado ? Prisma.sql`AND d.estado::text = ${estado}` : Prisma.empty}
          ${busca ? Prisma.sql`AND (strpos(lower(v.assunto), lower(${busca})) > 0 OR ${buscaNumero(busca)}
            OR strpos(lower(${contextoDocumental}), lower(${busca})) > 0
            OR strpos(lower(${pautaDocumental(restritos ? [contexto] : [])}), lower(${busca})) > 0)` : Prisma.empty}
          ${modelo ? Prisma.sql`AND m.id = ${modelo}` : Prisma.empty}
          ${de ? Prisma.sql`AND v.data_documento >= ${de}::date` : Prisma.empty}
          ${ate ? Prisma.sql`AND v.data_documento <= ${ate}::date` : Prisma.empty}
          ${somenteAtas ? Prisma.sql`AND d.tipo = 'ATA'` : Prisma.empty}
          ${somenteConsultaDocumental ? Prisma.sql`AND d.estado::text IN (${Prisma.join(estadosConsultaDocumental)}) AND v.congelado_em IS NOT NULL` : Prisma.empty}
          AND ${visibilidadeDocumentosSql(restritos ? [contexto] : [], atasRestritas)}
        ORDER BY v.data_documento DESC NULLS LAST, d.id ASC
        LIMIT 31 OFFSET ${pagina * 30}
      `;
      const paginaAtual = linhas.slice(0, 30);
      let papeis = new Set<string>();
      let comumAssembleia = false;
      if (!somenteConsultaDocumental && !somenteAtas && paginaAtual.some(d => d.candidata_exclusao) && await this.base.podePreparar(tx, a, contexto, operador)) {
        const c = await this.base.contexto(tx, a, contexto);
        if (c.orgao.ativo) papeis = operador.perfil === 'COMUM' ? await this.base.papeisContextuais(tx, c, operador) : await this.base.atuacao.papeis(tx, c, operador.pessoa_id);
        comumAssembleia = operador.perfil === 'COMUM' && c.orgao.tipo === 'ASSEMBLEIA_GERAL';
      }
      const itens = paginaAtual.map(({ versao_id, numero_original, assunto, data_documento, regra_edicao, candidata_exclusao, ...doc }) => ({
        pode_excluir: candidata_exclusao && !!regra_edicao && (regra_edicao.preparar.some(id => papeis.has(id)) ||
          !comumAssembleia && regra_edicao.criar.some(id => papeis.has(id))),
        ...doc,
        versoes: versao_id === null ? [] : [{ id: versao_id, numero: doc.versao_atual, numero_original, assunto, data_documento }],
      }));
      return { itens, tem_proxima: linhas.length > 30 };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async historico(a: AtorSecretaria, id: string, pagina: number) {
    return this.base.prisma.$transaction(async tx => {
      await this.base.operador(tx, a, true);
      const d = await this.base.documento(tx, a, id, true);
      if ((await this.base.contextoDeAtas(tx, a, d.contexto_id, true)).somenteConsultaDocumental) return [];
      const comandos = await tx.comando_secretaria.findMany({ where: { igreja_id: a.igreja_id, OR: [{ alvo_id: id }, { resultado: { path: ['id'], equals: id } }] }, select: { id: true, operacao: true, criado_em: true, dados: true, usuario: { select: { nome_usuario: true } } }, orderBy: [{ criado_em: 'desc' }, { id: 'asc' }], take: 30, skip: pagina * 30 });
      return comandos.map(c => {
        const dados = c.dados as Record<string, unknown>;
        return { id: c.id, operacao: c.operacao, criado_em: c.criado_em, operador: c.usuario.nome_usuario, autoridade: typeof dados.autoridade === 'string' ? dados.autoridade : null, evidencia: typeof dados.evidencia === 'string' ? dados.evidencia : null };
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async detalhe(a: AtorSecretaria, id: string) {
    return this.base.prisma.$transaction(async tx => {
      await this.base.operador(tx, a, true);
      const d = await this.base.documento(tx, a, id, true);
      const { somenteAtas, somenteConsultaDocumental } = await this.base.contextoDeAtas(tx, a, d.contexto_id, true);
      await tx.logs_atividades.create({ data: { igreja_id: a.igreja_id, usuario_id: a.sub, acao: 'CONSULTA', tabela_afetada: 'documento', registro_id: id } });
      const atual = d.versoes.find(v => v.numero === d.versao_atual);
      if (atual) await this.artefatos.autorizarFontesSalvas(tx, a, d, atual);
      const pendencias: PendenciaTramitacao[] = [];
      let atuacao: { criar: boolean; preparar: boolean } | undefined = a.perfil === 'COMUM' ? { criar: false, preparar: false } : undefined;
      let sugestoes_arrolados: dto.VersaoInput['conteudo']['arrolados'] | undefined;
      let ordemMinuta: string[] | undefined;
      let dataFutura = false;
      let podeExpedirConvocacao = false;
      if (!somenteAtas && !somenteConsultaDocumental && d.estado === 'EM_EDICAO' && atual?.modelo) {
        dataFutura = atual.data_documento.toISOString().slice(0, 10) > await hojeDaIgreja(tx, a.igreja_id);
        const config = dto.configuracaoSchema.safeParse(atual.modelo.configuracao);
        const conteudo = dto.conteudoSchema.safeParse(atual.conteudo);
        if (config.success && conteudo.success) {
          if (config.data.atuacao) {
            const c = await this.base.contexto(tx, a, d.contexto_id);
            const u = await this.base.operador(tx, a);
            const pode = await this.base.podePreparar(tx, a, d.contexto_id, u);
            const papeis = u.perfil === 'COMUM' ? await this.base.papeisContextuais(tx, c, u) : await this.base.atuacao.papeis(tx, c, pode ? u.pessoa_id : null);
            atuacao = permissoesModelo(config.data.atuacao, papeis);
            if (pode && c.orgao.ativo && c.orgao.tipo === 'CONSELHO' && d.tipo === 'OUTRO' &&
              atual.modelo.finalidade === 'CONVOCACAO' && !atual.livro_id) {
              podeExpedirConvocacao = config.data.atuacao.criar.some(id => papeis.has(id) && config.data.atuacao!.assinar.includes(id));
            }
            if (u.perfil === 'COMUM' && c.orgao.tipo === 'ASSEMBLEIA_GERAL') {
              const sessao = atual.reuniao_id ? { id: atual.reuniao_id, igreja_id: d.igreja_id, contexto_id: d.contexto_id } : null;
              atuacao = { criar: false, preparar: d.tipo === 'ATA' && atuacao.preparar && !(sessao && await mesaVigente(tx, sessao)) };
            }
            try {
              await this.base.atuacao.conferirAssinaturas(tx, c, config.data.atuacao, { data_documento: atual.data_documento.toISOString().slice(0, 10), reuniao_id: atual.reuniao_id, conteudo: conteudo.data }, config.data, {
                ata: d.tipo === 'ATA', termoDeLivro: !!atual.livro_id && !!dto.finalidadeTermo(atual.modelo.finalidade),
              });
            } catch (erro) {
              if (!(erro instanceof BadRequestException)) throw erro;
              pendencias.push({ destino: 'arrolados', mensagem: erro.message });
            }
          }
          pendencias.push(...pendenciasConteudo(config.data, conteudo.data, atual.motivador_id, atual.resolucoes.length, { ata: d.tipo === 'ATA', aguardandoNumero: d.numero === null }));
          if (livrosDisponiveis() && atual.modelo.finalidade === 'TERMO_ABERTURA' && atual.livro_id && config.data.papeis_obrigatorios.includes('SECRETARIO')) {
            const livro = await this.livros.autorizado(tx, a, atual.livro_id);
            const responsaveis = await this.livros.responsaveisAbertura(tx, await this.base.contexto(tx, a, d.contexto_id), livro,
              atual.data_documento.toISOString().slice(0, 10), config.data, conteudo.data.autores_origem?.preparador);
            try {
              this.livros.conferirSecretarioAbertura(responsaveis, conteudo.data.arrolados);
            } catch (erro) {
              if (!(erro instanceof BadRequestException)) throw erro;
              pendencias.push({ destino: 'arrolados', mensagem: erro.message });
            }
          }
          if (livrosDisponiveis() && atual.livro?.perfil === 'CONCILIO_IPB_2025' && dto.finalidadeTermo(atual.modelo.finalidade)) {
            try {
              await this.livros.conferirPresidenciaTermo(tx, a.igreja_id, atual.data_documento.toISOString().slice(0, 10), conteudo.data.arrolados);
            } catch (erro) {
              if (!(erro instanceof BadRequestException)) throw erro;
              pendencias.push({ destino: 'arrolados', mensagem: erro.message });
            }
          }
          if (livrosDisponiveis() && !atual.livro_id && (dto.finalidadeTermo(atual.modelo.finalidade) || dto.politicaLivro(config.data) === 'OBRIGATORIO')) {
            pendencias.push({ destino: 'livro', mensagem: 'Selecione um livro compatível.' });
          }
        }
        if (d.tipo === 'ATA' && atual.reuniao_id && conteudo.success && config.success) {
          try {
            const r = await this.cadastros.reuniao(tx, a, atual.reuniao_id);
            const dados = dto.reuniaoDadosSchema.safeParse(r.dados);
            ordemMinuta = signatariosOrdenados(atual.arrolados, conteudo.data, r.participantes).map((p) => p.pessoa_id);
            pendencias.push(...pendenciasAssinaturasReuniao(config.data.assinaturas_reuniao, r.participantes, conteudo.data));
            const comparecentes = new Set(Object.values(conteudo.data.comparecimento?.listas ?? {}).flat());
            const presencas = mesaComRetratos(r.participantes, conteudo.data).filter(p => p.presente).map(p => ({ pessoa_id: p.pessoa_id, presente: true, papeis: p.papeis }));
            for (const p of presencas) comparecentes.delete(p.pessoa_id);
            for (const id of comparecentes) presencas.push({ pessoa_id: id, presente: true, papeis: ['PARTICIPANTE'] });
            sugestoes_arrolados = await this.base.atuacao.sugerirArrolados(tx, await this.base.contexto(tx, a, d.contexto_id),
              config.data, atual.data_documento.toISOString().slice(0,10), presencas);
            if (dados.success) {
              const consolidados = dadosConsolidadosAta(dados.data, conteudo.data, r.instalacao_formal);
              pendencias.push(...pendenciasMesa(consolidados, consolidados.participantes, d.identificacao_livro || dados.data.situacao ? conteudo.data : undefined));
            }
          } catch (erro) {
            if (erro instanceof BadRequestException) {
              const detalhe = erro.getResponse();
              const destino = typeof detalhe === 'object' && 'destino' in detalhe && typeof detalhe.destino === 'string' ? detalhe.destino : 'efetivos';
              pendencias.push({ destino, mensagem: erro.message });
            }
            else if (erro instanceof NotFoundException) pendencias.push({destino:'reuniao',mensagem:'Selecione uma reunião disponível.'});
            else throw erro;
          }
        }
      }
      const expedicoes = await tx.expedicao_documento.findMany({
        where: { igreja_id: a.igreja_id, versao_id: { in: d.versoes.filter(v => v.congelado_em).map(v => v.id) } },
        select: {
          versao_id: true, fuso_iana: true, arquivo_final_id: true, final_sha256: true, estado: true, modalidade: true,
          conferencia: { select: { arquivo_id: true } },
          assinaturas: { where: { metodo: 'ELETRONICA' }, select: { arrolado_id: true, registrada_em: true } },
        },
      });
      const porVersao = new Map(expedicoes.map(e => [e.versao_id, e]));
      const titulos = await tx.$queryRaw<{ id: string; titulo: string | null }[]>`
        SELECT v.id, ${tituloModeloHistorico} AS titulo FROM documento_versao v
        WHERE v.documento_id = ${id} AND v.igreja_id = ${a.igreja_id} AND v.congelado_em IS NOT NULL`;
      const tituloPorVersao = new Map(titulos.map(v => [v.id, v.titulo]));
      const versoes = d.versoes.map(({ conferencia_encaminhada: _, ...versao }) => {
        const descritores = versao.modelo ? descreverCampos(dto.validar(dto.configuracaoSchema, versao.modelo.configuracao),
          dto.validar(dto.conteudoSchema, versao.conteudo), versao.motivador_id, { tipo: 'consulta' }, versao.modelo.finalidade) : {};
        const fonte = versao.fonte_congelada;
        const expedicao = porVersao.get(versao.id);
        const evidencias = expedicao && {
          fuso_iana: expedicao.fuso_iana, via_final: !!expedicao.arquivo_final_id,
          manifesto: !!expedicao.arquivo_final_id && !!expedicao.final_sha256,
          digitalizacao: !!expedicao.conferencia?.arquivo_id,
          ...(expedicao.estado === 'CONCLUIDA' && expedicao.arquivo_final_id && expedicao.modalidade === 'ELETRONICA'
            ? { assinaturas_eletronicas: expedicao.assinaturas } : {}),
        };
        const ordem_signatarios = fonte ? ordemCongelada(fonte) : versao.id === atual?.id ? ordemMinuta : undefined;
        const leitura = { ...versao, descritores, evidencias, ordem_signatarios };
        if (!fonte || typeof fonte !== 'object' || Array.isArray(fonte)) return leitura;
        const { renderizacao: _renderizacao, ...metadados } = fonte;
        return {
          ...leitura,
          fonte_congelada: { ...metadados, titulo_modelo: tituloPorVersao.get(versao.id) ?? undefined },
        };
      });
      return { ...d, versoes, atuacao, sugestoes_arrolados, tramitacao: { pendencias, data_futura: dataFutura, livros: livrosDisponiveis(), assinaturas: assinaturasDisponiveis(), pode_expedir_convocacao: podeExpedirConvocacao } };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }
}
