import { SecretariaCadastrosService } from './secretaria-cadastros.service';
import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Patch, Post, Query, Request, Res, UseGuards } from '@nestjs/common';
import { usuarios_perfil as Perfil } from '@prisma/client';
import type { Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RolesGuard } from '../auth/guards/roles/roles.guard';
import { ContaComum } from '../autorizacao/politica';
import { SecretariaGuard } from './secretaria.guard';
import type { AtorSecretaria } from './secretaria-base.service';
import { CabecalhosRodapesService } from './cabecalhos-rodapes.service';
import { tipoImagemDocumental } from './imagens-documentais';

type Requisicao = { user: AtorSecretaria };
@ContaComum()
@Roles(Perfil.ADMINISTRADOR, Perfil.COMUM)
@UseGuards(AuthGuard, RolesGuard, SecretariaGuard)
@Controller('secretaria/cabecalhos-rodapes')
export class CabecalhosRodapesController {
  constructor(private readonly service: CabecalhosRodapesService, private readonly cadastros: SecretariaCadastrosService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  listar(@Request() req: Requisicao, @Query() query: unknown) { return this.service.listar(req.user, query); }

  @Post()
  criar(@Request() req: Requisicao, @Body() body: unknown) { return this.service.criar(req.user, body); }

  @Post('versoes/:versao/aplicar')
  preparar(@Request() req: Requisicao, @Param('versao', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.cadastros.prepararConjunto(req.user, id, body);
  }

  @Get('versoes/:versao')
  @Header('Cache-Control', 'private, no-store')
  versao(@Request() req: Requisicao, @Param('versao', ParseUUIDPipe) id: string, @Query('contexto', ParseUUIDPipe) contexto: string) {
    return this.service.versao(req.user, id, contexto);
  }

  @Get('versoes/:versao/imagens/:arquivo')
  async imagemVersao(@Request() req: Requisicao, @Param('versao', ParseUUIDPipe) id: string, @Param('arquivo', ParseUUIDPipe) arquivo: string,
    @Query('contexto', ParseUUIDPipe) contexto: string, @Res() res: Response) {
    this.enviarImagem(res, await this.service.imagem(req.user, id, arquivo, contexto));
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  consultar(@Request() req: Requisicao, @Param('id', ParseUUIDPipe) id: string, @Query('contexto', ParseUUIDPipe) contexto: string) {
    return this.service.consultar(req.user, id, contexto);
  }

  @Post(':id/editar')
  editar(@Request() req: Requisicao, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) { return this.service.iniciarEdicao(req.user, id, body); }

  @Patch(':id/rascunho')
  salvar(@Request() req: Requisicao, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) { return this.service.salvar(req.user, id, body, false); }

  @Post(':id/publicar')
  publicar(@Request() req: Requisicao, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) { return this.service.salvar(req.user, id, body, true); }

  @Post(':id/arquivar')
  arquivar(@Request() req: Requisicao, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) { return this.service.arquivar(req.user, id, body); }

  @Patch(':id/compartilhamento')
  compartilhar(@Request() req: Requisicao, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) { return this.service.compartilhar(req.user, id, body); }

  @Get(':id/rascunho/imagens/:arquivo')
  async imagemRascunho(@Request() req: Requisicao, @Param('id', ParseUUIDPipe) id: string, @Param('arquivo', ParseUUIDPipe) arquivo: string, @Res() res: Response) {
    this.enviarImagem(res, await this.service.imagem(req.user, id, arquivo));
  }

  private enviarImagem(res: Response, bytes: Buffer) {
    res.set({ 'Content-Type': tipoImagemDocumental(bytes).mime, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).send(bytes);
  }
}
