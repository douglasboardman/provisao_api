import { createZodDto } from 'nestjs-zod';
import { CreateLancamentoSchema } from './create-lancamento.dto';

export class UpdateLancamentoDto extends createZodDto(CreateLancamentoSchema.partial()) {}
