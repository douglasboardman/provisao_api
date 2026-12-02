import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type modelo_cabecalho_rodape } from '@prisma/client';
import { SecretariaBaseService, type AtorSecretaria, type Tx, json } from './secretaria-base.service';
import { arquivoSemVinculoDeExpedicao, PrivateStorageService } from '../private-storage/private-storage.service';
import { conferirCargaDeImagem } from './imagens-documentais';
import { ocorrencias } from './composicao-pagina';
import { definicaoCampo, imagensDaEstrutura, validar } from './secretaria.dto';
import { exigirEditorPagina } from './liberacao-editor';
import * as dto from './cabecalhos-rodapes.dto';

@Injectable()
export class CabecalhosRodapesService {
  constructor(private readonly base: SecretariaBaseService, private readonly storage: PrivateStorageService) {}

  private async gestao(tx: Tx, a: AtorSecretaria, contexto: string) {
    const u = await this.base.operador(tx, a);
    const c = await this.base.contextoAtivo(tx, a, contexto);
    if (u.perfil !== 'ADMINISTRADOR' && !await this.base.podeEditarAtaLegada(tx, c, u))
      throw new ForbiddenException('Gestão de modelos reservada à administração ou à secretaria em exercício neste contexto.');
  }

  private async modelo(tx: Tx, a: AtorSecretaria, id: string) {
    const m = await tx.modelo_cabecalho_rodape.findFirst({ where: { id, igreja_id: a.igreja_id } });
    if (!m) throw new NotFoundException('Modelo de cabeçalho e rodapé não encontrado.');
    return m;
  }

  private async autorizarGestao(tx: Tx, a: AtorSecretaria, id: string) {
    const m = await this.modelo(tx, a, id);
    await this.gestao(tx, a, m.contexto_id);
    return m;
  }

  private conferirEdicao(m: modelo_cabecalho_rodape, revisao: number) {
    this.base.conferirRevisao(m.revisao, revisao);
    if (m.arquivado) throw new ConflictException('Modelo arquivado não pode ser editado.');
  }

  private async contextoParaConsulta(tx: Tx, a: AtorSecretaria, contexto: string) {
    if ((await this.base.contextoDeAtas(tx, a, contexto, true)).somenteConsultaDocumental) return false;
    await this.gestao(tx, a, contexto);
    return true;
  }

  private async acesso(tx: Tx, a: AtorSecretaria, m: modelo_cabecalho_rodape, contexto: string, paraUso = false) {
    if (paraUso) await this.gestao(tx, a, contexto);
    const gestor = paraUso || await this.contextoParaConsulta(tx, a, contexto);
    if (m.arquivado && !gestor) throw new NotFoundException('Modelo indisponível neste contexto.');
    if (contexto === m.contexto_id) return gestor;
    const compartilhado = !m.arquivado && await tx.compartilhamento_cabecalho_rodape.findFirst({
      where: { modelo_id: m.id, igreja_id: a.igreja_id, contexto_id: contexto, modelo: { contexto: { orgao: { ativo: true } } } },
    });
    if (!compartilhado) throw new NotFoundException('Modelo indisponível neste contexto.');
    return false;
  }

  private async definicoes(tx: Tx, a: AtorSecretaria, conteudo: dto.ConteudoCabecalhoRodape) {
    const usos = ocorrencias(dto.paginaDoConjunto(conteudo));
    const ids = [...new Set(usos.map(c => c.campo_id))];
    if (ids.length > 100) throw new BadRequestException('O conjunto deve usar no máximo 100 campos.');
    const campos = await tx.campo_secretaria.findMany({ where: { igreja_id: a.igreja_id, ativo: true, id: { in: ids } },
      include: { mapeamento: { select: { cadastro: true, propriedade: true, transformacao: true } } } });
    if (campos.length !== ids.length) throw new BadRequestException('O conjunto contém campo indisponível na biblioteca da igreja.');
    const defs = Object.fromEntries(campos.map(c => [c.id, { ...definicaoCampo.parse({ nome: c.nome, tipo: c.tipo, multiplo: c.multiplo, origem: c.origem }), mapeamento: c.mapeamento }]));
    for (const uso of usos) if (!defs[uso.campo_id].multiplo && (uso.apresentacao !== 'individual' || uso.indice !== undefined && uso.indice !== 0))
      throw new BadRequestException('Apresentação incompatível com o campo.');
    return defs;
  }

  private async arquivos(tx: Tx, a: AtorSecretaria, conteudo: dto.ConteudoCabecalhoRodape, modeloId?: string) {
    const usos = imagensDaEstrutura(undefined, dto.paginaDoConjunto(conteudo));
    const ids = [...new Set(usos.map(i => i.arquivo_id))];
    if (!ids.length) return [];
    const arquivos = await tx.arquivo_privado.findMany({ where: {
      igreja_id: a.igreja_id, id: { in: ids }, artefatos_documento: { none: {} }, livros_historicos: { none: {} },
      registros_livro: { none: {} }, matrizes_assinadas: { none: {} }, ...arquivoSemVinculoDeExpedicao,
      anexos_documento: { none: { versao: { documento: { tipo: 'ATA', restrito: true } } } },
      OR: [{ usuario_id: a.sub }, ...(modeloId ? [
        { imagens_cabecalho_rodape_rascunho: { some: { modelo_id: modeloId } } },
        { imagens_cabecalho_rodape: { some: { versao: { modelo_id: modeloId } } } },
      ] : [])],
    } });
    if (arquivos.length !== ids.length) throw new BadRequestException('Imagem indisponível para este conjunto.');
    const total = { bytes: 0, pixels: 0 };
    for (const arquivo of arquivos) {
      try {
        await conferirCargaDeImagem(total, arquivo.tamanho, usos.filter(i => i.arquivo_id === arquivo.id).length, () => this.storage.readVerified(arquivo));
      } catch (erro) {
        if (erro instanceof BadRequestException) throw erro;
        throw new BadRequestException('Imagem indisponível ou com integridade inválida.');
      }
    }
    return ids;
  }

  private async gravar(tx: Tx, a: AtorSecretaria, m: modelo_cabecalho_rodape, dados: Pick<dto.DadosConjunto, 'nome' | 'descricao' | 'conteudo'>, publicar: boolean) {
    if (publicar && !dto.temConteudoVisual(dados.conteudo)) throw new BadRequestException('Preencha pelo menos o cabeçalho ou o rodapé antes de publicar.');
    const definicoes = json(await this.definicoes(tx, a, dados.conteudo));
    const arquivos = await this.arquivos(tx, a, dados.conteudo, m.id);
    const campos = { nome: dados.nome, descricao: dados.descricao, conteudo: json(dados.conteudo), definicoes };
    const vinculo = { modelo_id: m.id, igreja_id: a.igreja_id, contexto_id: m.contexto_id };
    if (!publicar) {
      await tx.modelo_cabecalho_rodape_rascunho.upsert({ where: { modelo_id: m.id },
        create: { ...vinculo, ...campos, editado_por_id: a.sub }, update: { ...campos, editado_por_id: a.sub } });
      await tx.imagem_cabecalho_rodape_rascunho.deleteMany({ where: { modelo_id: m.id, arquivo_id: { notIn: arquivos } } });
      if (arquivos.length) await tx.imagem_cabecalho_rodape_rascunho.createMany({ skipDuplicates: true,
        data: arquivos.map(arquivo_id => ({ ...vinculo, arquivo_id })) });
      return undefined;
    }
    const ultima = await tx.modelo_cabecalho_rodape_versao.findFirst({ where: { modelo_id: m.id }, orderBy: { numero: 'desc' }, select: { numero: true } });
    const v = await tx.modelo_cabecalho_rodape_versao.create({ data: { ...vinculo, ...campos, criado_por_id: a.sub, numero: (ultima?.numero ?? 0) + 1 } });
    if (arquivos.length) await tx.imagem_cabecalho_rodape_versao.createMany({ data: arquivos.map(arquivo_id => ({ versao_id: v.id, igreja_id: a.igreja_id, contexto_id: m.contexto_id, arquivo_id })) });
    await tx.modelo_cabecalho_rodape_rascunho.deleteMany({ where: { modelo_id: m.id } });
    await tx.modelo_cabecalho_rodape.update({ where: { id: m.id }, data: { nome: dados.nome, descricao: dados.descricao } });
    return v.id;
  }

  criar(a: AtorSecretaria, entrada: unknown) {
    const v = validar(dto.criarConjuntoSchema, entrada);
    return this.base.comando(a, 'CR_CRIAR', v.contexto_id, v, async tx => {
      const m = await tx.modelo_cabecalho_rodape.create({ data: { igreja_id: a.igreja_id, contexto_id: v.contexto_id, nome: v.nome, descricao: v.descricao, criado_por_id: a.sub } });
      const versao_id = await this.gravar(tx, a, m, v, v.publicar);
      return { id: m.id, revisao: 1, estado: v.publicar ? 'PUBLICADO' : 'EM_EDICAO', versao_id };
    }, async tx => { await this.gestao(tx, a, v.contexto_id); exigirEditorPagina(v.contexto_id); });
  }

  salvar(a: AtorSecretaria, id: string, entrada: unknown, publicar: boolean) {
    const v = validar(dto.salvarConjuntoSchema, entrada);
    return this.base.comando(a, publicar ? 'CR_PUBLICAR' : 'CR_SALVAR', id, v, async tx => {
      const m = await this.modelo(tx, a, id);
      this.conferirEdicao(m, v.revisao);
      if (!await tx.modelo_cabecalho_rodape_rascunho.findUnique({ where: { modelo_id: id } })) throw new ConflictException('Abra o conjunto para edição antes de salvar ou publicar.');
      const versao_id = await this.gravar(tx, a, m, v, publicar);
      await tx.modelo_cabecalho_rodape.update({ where: { id }, data: { revisao: { increment: 1 } } });
      return { id, revisao: m.revisao + 1, estado: publicar ? 'PUBLICADO' : 'EM_EDICAO', versao_id };
    }, async tx => { await this.autorizarGestao(tx, a, id); });
  }

  iniciarEdicao(a: AtorSecretaria, id: string, entrada: unknown) {
    const v = validar(dto.comandoConjuntoSchema, entrada);
    return this.base.comando(a, 'CR_EDITAR', id, v, async tx => {
      const m = await this.modelo(tx, a, id);
      this.conferirEdicao(m, v.revisao);
      if (await tx.modelo_cabecalho_rodape_rascunho.findUnique({ where: { modelo_id: id } })) return { id, revisao: m.revisao, estado: 'EM_EDICAO' };
      const ultima = await tx.modelo_cabecalho_rodape_versao.findFirst({ where: { modelo_id: id }, orderBy: { numero: 'desc' }, include: { imagens: true } });
      if (!ultima) throw new ConflictException('Conjunto sem versão publicada.');
      const vinculo = { modelo_id: id, igreja_id: a.igreja_id, contexto_id: m.contexto_id };
      await tx.modelo_cabecalho_rodape_rascunho.create({ data: { ...vinculo, nome: ultima.nome, descricao: ultima.descricao,
        conteudo: json(ultima.conteudo), definicoes: json(ultima.definicoes), editado_por_id: a.sub } });
      if (ultima.imagens.length) await tx.imagem_cabecalho_rodape_rascunho.createMany({ data: ultima.imagens.map(i => ({ ...vinculo, arquivo_id: i.arquivo_id })) });
      await tx.modelo_cabecalho_rodape.update({ where: { id }, data: { revisao: { increment: 1 } } });
      return { id, revisao: m.revisao + 1, estado: 'EM_EDICAO' };
    }, async tx => { await this.autorizarGestao(tx, a, id); });
  }

  arquivar(a: AtorSecretaria, id: string, entrada: unknown) {
    const v = validar(dto.comandoConjuntoSchema, entrada);
    return this.base.comando(a, 'CR_ARQUIVAR', id, v, async tx => {
      const m = await this.modelo(tx, a, id);
      this.conferirEdicao(m, v.revisao);
      await tx.modelo_cabecalho_rodape.update({ where: { id }, data: { arquivado: true, revisao: { increment: 1 } } });
      return { id, revisao: m.revisao + 1, estado: 'ARQUIVADO' };
    }, async tx => { await this.autorizarGestao(tx, a, id); });
  }

  compartilhar(a: AtorSecretaria, id: string, entrada: unknown) {
    const v = validar(dto.compartilharConjuntoSchema, entrada);
    return this.base.comando(a, 'CR_COMPARTILHAR', id, v, async tx => {
      const m = await this.modelo(tx, a, id);
      this.conferirEdicao(m, v.revisao);
      if (v.contextos_ids.includes(m.contexto_id)) throw new BadRequestException('O contexto de origem já tem acesso ao conjunto.');
      for (const contexto of v.contextos_ids) await this.base.contextoAtivo(tx, a, contexto);
      await tx.compartilhamento_cabecalho_rodape.deleteMany({ where: { modelo_id: id } });
      if (v.contextos_ids.length) await tx.compartilhamento_cabecalho_rodape.createMany({ data: v.contextos_ids.map(contexto_id => ({ modelo_id: id, igreja_id: a.igreja_id, contexto_origem_id: m.contexto_id, contexto_id })) });
      await tx.modelo_cabecalho_rodape.update({ where: { id }, data: { revisao: { increment: 1 } } });
      return { id, revisao: m.revisao + 1, contextos_ids: v.contextos_ids };
    }, async tx => {
      await this.autorizarGestao(tx, a, id);
      if ((await this.base.operador(tx, a)).perfil !== 'ADMINISTRADOR') throw new ForbiddenException('Compartilhamento entre contextos reservado à administração.');
    });
  }

  listar(a: AtorSecretaria, entrada: unknown) {
    const v = validar(dto.listarConjuntosSchema, entrada);
    return this.base.prisma.$transaction(async tx => {
      const gestor = await this.contextoParaConsulta(tx, a, v.contexto);
      if (v.visao === 'uso' && v.arquivados === 'true') throw new BadRequestException('Modelos arquivados não estão disponíveis para aplicação.');
      if (!gestor && v.arquivados === 'true') throw new ForbiddenException('Consulta limitada a modelos publicados.');
      const proprio = { contexto_id: v.contexto };
      const publicado = { versoes: { some: {} }, contexto: { orgao: { ativo: true } } };
      const compartilhado = { ...publicado, compartilhamentos: { some: { contexto_id: v.contexto } } };
      const where: Prisma.modelo_cabecalho_rodapeWhereInput = { igreja_id: a.igreja_id, arquivado: v.arquivados === 'true',
        ...(v.arquivados === 'true' ? proprio : { OR: [v.visao === 'uso' ? { ...proprio, ...publicado } : !gestor ? { ...proprio, versoes: publicado.versoes } : proprio, compartilhado] }) };
      const modelos = await tx.modelo_cabecalho_rodape.findMany({ where, skip: v.pagina * 50, take: 51, orderBy: [{ nome: 'asc' }, { id: 'asc' }],
        include: { rascunho: gestor && v.visao === 'gestao' ? { select: { nome: true, descricao: true } } : false,
          versoes: { orderBy: { numero: 'desc' }, take: 1, select: { id: true, numero: true, nome: true, descricao: true } } } });
      return { itens: modelos.slice(0, 50).map(m => {
        const rascunho = m.contexto_id === v.contexto ? m.rascunho : null;
        return { id: m.id, contexto_id: m.contexto_id, revisao: m.revisao,
          nome: rascunho?.nome ?? m.nome, descricao: rascunho?.descricao ?? m.descricao,
          estado: m.arquivado ? 'ARQUIVADO' : rascunho ? 'EM_EDICAO' : 'PUBLICADO', ultima_versao: m.versoes[0] ?? null };
      }), tem_proxima: modelos.length > 50 };
    }, { isolationLevel: 'RepeatableRead' });
  }

  consultar(a: AtorSecretaria, id: string, contexto: string) {
    return this.base.prisma.$transaction(async tx => {
      const m = await this.modelo(tx, a, id);
      const gestor = await this.acesso(tx, a, m, contexto);
      const versoes = await tx.modelo_cabecalho_rodape_versao.findMany({ where: { modelo_id: id }, take: 21, orderBy: { numero: 'desc' },
        select: { id: true, numero: true, nome: true, descricao: true, criado_em: true } });
      if (!gestor && !versoes.length) throw new NotFoundException('Conjunto sem versão disponível.');
      return { ...m, versoes: versoes.slice(0, 20), tem_versoes_anteriores: versoes.length > 20,
        ...(gestor ? { rascunho: await tx.modelo_cabecalho_rodape_rascunho.findUnique({ where: { modelo_id: id } }),
          contextos_compartilhados: (await tx.compartilhamento_cabecalho_rodape.findMany({ where: { modelo_id: id }, select: { contexto_id: true } })).map(c => c.contexto_id) } : {}) };
    }, { isolationLevel: 'RepeatableRead' });
  }

  /** Reutilizável na futura aplicação ao documento, dentro da transação do destino. */
  async versaoAutorizada(tx: Tx, a: AtorSecretaria, id: string, contexto: string, paraUso = false) {
    const versao = await tx.modelo_cabecalho_rodape_versao.findFirst({ where: { id, igreja_id: a.igreja_id }, include: { modelo: true } });
    if (!versao) throw new NotFoundException('Versão não encontrada.');
    await this.acesso(tx, a, versao.modelo, contexto, paraUso);
    if (paraUso && versao.modelo.arquivado) throw new NotFoundException('Conjunto arquivado indisponível para novas aplicações.');
    const { modelo: _modelo, ...conteudo } = versao;
    return conteudo;
  }

  versao(a: AtorSecretaria, id: string, contexto: string) {
    return this.base.prisma.$transaction(tx => this.versaoAutorizada(tx, a, id, contexto), { isolationLevel: 'RepeatableRead' });
  }

  async imagem(a: AtorSecretaria, id: string, arquivoId: string, contexto?: string) {
    const arquivo = await this.base.prisma.$transaction(async tx => {
      if (contexto) {
        await this.versaoAutorizada(tx, a, id, contexto);
        const vinculo = await tx.imagem_cabecalho_rodape_versao.findFirst({ where: { versao_id: id, arquivo_id: arquivoId, igreja_id: a.igreja_id }, include: { arquivo: true } });
        if (!vinculo) throw new NotFoundException('Imagem não encontrada nesta versão.');
        return vinculo.arquivo;
      }
      await this.autorizarGestao(tx, a, id);
      const vinculo = await tx.imagem_cabecalho_rodape_rascunho.findFirst({ where: { modelo_id: id, arquivo_id: arquivoId, igreja_id: a.igreja_id }, include: { arquivo: true } });
      if (!vinculo) throw new NotFoundException('Imagem não encontrada no rascunho.');
      return vinculo.arquivo;
    }, { isolationLevel: 'RepeatableRead' });
    return this.storage.readAuthorized(a, arquivo);
  }
}
