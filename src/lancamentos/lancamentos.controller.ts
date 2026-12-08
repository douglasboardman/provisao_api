import { ServicoDaRota, type Ator } from '../autorizacao/politica';
import { Controller, Get, Post, Body, Patch, Param, Delete, UseGuards, Request, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { PeriodoRelatorioDto } from './relatorio-financeiro';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { LancamentosService } from './lancamentos.service';
import { CreateLancamentoDto } from './dto/create-lancamento.dto';
import { UpdateLancamentoDto } from './dto/update-lancamento.dto';
import { ListarLancamentosDto } from './dto/listar-lancamentos.dto';
import { AuthGuard } from 'src/auth/auth.guard';
import { RolesGuard, ALL_ROLES } from 'src/auth/guards/roles/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { usuarios_perfil as Perfil } from '@prisma/client';
import { ComprovantesService, LIMITE_COMPROVANTE } from './comprovantes.service';

@UseGuards(AuthGuard, RolesGuard)
@Roles(...ALL_ROLES)
@Controller('lancamentos')
export class LancamentosController {
  constructor(private readonly lancamentosService: LancamentosService, private readonly comprovantes: ComprovantesService) {}

  @ServicoDaRota('LANCAMENTOS_REGISTRAR')
  @Post()
  @Roles(Perfil.ADMINISTRADOR, Perfil.COMUM)
  create(@Request() req: { user: Ator }, @Body() dto: CreateLancamentoDto) {
    return this.lancamentosService.create(req.user.igreja_id, req.user.sub, dto, req.user);
  }

  @ServicoDaRota('LANCAMENTOS_REGISTRAR')
  @Post('comprovantes')
  @Roles(Perfil.ADMINISTRADOR, Perfil.COMUM)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: LIMITE_COMPROVANTE, files: 1, parts: 2 } }))
  incluirComprovante(@Request() req: { user: Ator }, @UploadedFile() file?: Express.Multer.File) {
    return this.comprovantes.incluir(req.user, file);
  }

  @ServicoDaRota('LANCAMENTOS_EDITAR')
  @Post(':id/comprovantes')
  @Roles(Perfil.ADMINISTRADOR, Perfil.COMUM)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: LIMITE_COMPROVANTE, files: 1, parts: 2 } }))
  incluirComprovanteNaEdicao(@Request() req: { user: Ator }, @Param('id') id: string, @UploadedFile() file?: Express.Multer.File) {
    return this.comprovantes.incluir(req.user, file, id);
  }

  @ServicoDaRota('LANCAMENTOS_CONSULTAR')
  @Get('comprovantes')
  listarComprovantes(@Request() req: { user: Ator }, @Query('busca') busca?: string, @Query('page') page?: string) {
    const pagina = Math.min(10000, Math.max(1, Number.parseInt(page ?? '1', 10) || 1));
    return this.comprovantes.listar(req.user.igreja_id, busca ?? '', pagina);
  }

  @ServicoDaRota('LANCAMENTOS_CONSULTAR')
  @Get('comprovantes/:id')
  async baixarComprovante(@Request() req: { user: Ator }, @Param('id') id: string, @Res() res: Response) {
    const comprovante = await this.comprovantes.baixar(req.user, id);
    res.attachment(comprovante.nome).set({
      'Content-Type': 'application/pdf',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }).send(comprovante.bytes);
  }

  @ServicoDaRota('LANCAMENTOS_CONSULTAR')
  @Get()
  findAll(@Request() req: { user: Ator }, @Query() filtros: ListarLancamentosDto) {
    return this.lancamentosService.findAll(req.user.igreja_id, filtros);
  }

  @ServicoDaRota('LANCAMENTOS_CONSULTAR')
  @Get('filtros')
  opcoesDeFiltro(@Request() req: { user: Ator }) {
    return this.lancamentosService.opcoesDeFiltro(req.user.igreja_id);
  }

  @ServicoDaRota('BALANCO_CONSULTAR')
  @Get('relatorios/anos')
  anosRelatorios(@Request() req: { user: Ator }) {
    return this.lancamentosService.anosRelatorios(req.user.igreja_id);
  }

  @ServicoDaRota('BALANCO_CONSULTAR')
  @Get('relatorios')
  relatorio(@Request() req: { user: Ator }, @Query() periodo: PeriodoRelatorioDto) {
    return this.lancamentosService.relatorio(req.user.igreja_id, periodo);
  }

  @ServicoDaRota('BALANCO_CONSULTAR')
  @Get('balanco')
  balanco(
    @Request() req: { user: Ator },
    @Query('mes') mes: string,
    @Query('ano') ano: string,
  ) {
    const mesNum = parseInt(mes) || new Date().getMonth() + 1;
    const anoNum = parseInt(ano) || new Date().getFullYear();
    return this.lancamentosService.balanco(req.user.igreja_id, mesNum, anoNum);
  }

  @ServicoDaRota('LANCAMENTOS_CONSULTAR')
  @Get(':id')
  findOne(@Request() req: { user: Ator }, @Param('id') id: string) {
    return this.lancamentosService.findOne(id, req.user.igreja_id);
  }

  @ServicoDaRota('LANCAMENTOS_EDITAR')
  @Patch(':id')
  @Roles(Perfil.ADMINISTRADOR, Perfil.COMUM)
  update(@Request() req: { user: Ator }, @Param('id') id: string, @Body() dto: UpdateLancamentoDto) {
    return this.lancamentosService.update(id, req.user.igreja_id, dto, req.user);
  }

  @ServicoDaRota('LANCAMENTOS_EXCLUIR')
  @Delete(':id')
  @Roles(Perfil.ADMINISTRADOR, Perfil.COMUM)
  remove(@Request() req: { user: Ator }, @Param('id') id: string) {
    return this.lancamentosService.remove(id, req.user.igreja_id, req.user);
  }
}
