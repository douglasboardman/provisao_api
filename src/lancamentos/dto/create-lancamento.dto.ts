import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { lancamentos_tipo_transacao as TipoTransacao } from '@prisma/client';

export const CreateLancamentoSchema = z.object({
  data_transacao: z.iso.date('Formato: YYYY-MM-DD'),
  valor: z.number().positive('Valor deve ser positivo'),
  tipo_transacao: z.nativeEnum(TipoTransacao),
  conta_id: z.string().uuid('ID de conta inválido'),
  conta_destino_id: z.uuid().optional().nullable(),
  acao_id: z.string().uuid().optional().nullable(),
  receita_id: z.number().int().positive().optional().nullable(),
  despesa_id: z.number().int().positive().optional().nullable(),
  pessoa_id: z.string().uuid().optional().nullable(),
  observacao: z.string().max(1000).optional().nullable(),
  comprovante_url: z.string().url().max(255).optional().nullable(),
  comprovante_id: z.uuid().optional().nullable(),
});

export class CreateLancamentoDto extends createZodDto(CreateLancamentoSchema) {}
