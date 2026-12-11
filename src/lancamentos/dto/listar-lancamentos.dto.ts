import { lancamentos_tipo_transacao as Tipo } from '@prisma/client';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const inteiroPositivo = z.coerce.number().int().positive();
const ListarLancamentosSchema = z.object({
  tipo: z.enum(Tipo).optional(),
  conta_id: z.uuid().optional(),
  pessoa_id: z.uuid().optional(),
  cat_receita_id: inteiroPositivo.max(2147483647).optional(),
  cat_despesa_id: inteiroPositivo.max(2147483647).optional(),
  de: z.iso.date('Informe uma data inicial válida.').optional(),
  ate: z.iso.date('Informe uma data final válida.').optional(),
  page: inteiroPositivo.optional(),
  per_page: inteiroPositivo.max(100).optional(),
  mes: inteiroPositivo.max(12).optional(),
  ano: inteiroPositivo.min(100).max(9999).optional(),
}).refine(({ de, ate }) => !de || !ate || de <= ate, {
  path: ['ate'], message: 'A data final deve ser igual ou posterior à inicial.',
}).refine(({ tipo, cat_receita_id, cat_despesa_id }) =>
  (!cat_receita_id || (!cat_despesa_id && (!tipo || tipo === Tipo.RECEITA))) &&
  (!cat_despesa_id || !tipo || tipo === Tipo.DESPESA), {
  message: 'Selecione uma categoria compatível com o tipo de lançamento.',
});

export class ListarLancamentosDto extends createZodDto(ListarLancamentosSchema) {}
