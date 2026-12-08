import { Module } from '@nestjs/common';
import { LancamentosService } from './lancamentos.service';
import { LancamentosController } from './lancamentos.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrivateStorageModule } from '../private-storage/private-storage.module';
import { ComprovantesService } from './comprovantes.service';

@Module({
  imports: [PrismaModule, PrivateStorageModule],
  controllers: [LancamentosController],
  providers: [LancamentosService, ComprovantesService],
})
export class LancamentosModule {}
