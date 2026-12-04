import { z } from 'zod';
import { createZodDto } from 'nestjs-zod';
import { pessoas_sexo as Sexo, pessoas_estado_civil as EstadoCivil, estados_brasil as Estado } from '@prisma/client';
import { CpfSchema } from 'src/core/schemas/cpf.schema';

const telefone = z.string().trim()
  .refine(valor => !valor || (/^[\d\s().-]+$/.test(valor) && /^\d{10,11}$/.test(valor.replace(/\D/g, ''))),
    'Informe um telefone com DDD e 10 ou 11 dígitos.')
  .transform(valor => valor.replace(/\D/g, '') || null)
  .nullish();

export const CreatePessoaSchema = z.object({
  nome_completo: z.string().min(1, 'O nome da pessoa não pode estar vazio.'),
  url_foto: z.string().url('A URL da foto é inválida.').optional(),
  cpf: CpfSchema.optional(),
  data_nascimento: z.string().date('A data de nascimento precisa estar no formato de data (YYYY-MM-DD).'),
  sexo: z.nativeEnum(Sexo, { error: 'O sexo informado é inválido.' }),
  estado_civil: z.nativeEnum(EstadoCivil, { error: 'O estado civil informado é inválido.' }).optional(),
  email: z.string().email('O email informado é inválido.').optional(),
  telefone_celular: telefone,
  cep: z.string().optional(),
  logradouro: z.string().optional(),
  numero: z.string().optional(),
  complemento: z.string().optional(),
  bairro: z.string().optional(),
  cidade: z.string().optional(),
  estado: z.nativeEnum(Estado, { error: 'O estado informado é inválido.' }).optional(),
  grupo_familiar_id: z.string().uuid('O grupo familiar precisa ser um UUID válido.').optional(),
  tratamento_id: z.number().int().positive().optional(),
  profissao_id: z.uuid('A profissão precisa ser um UUID válido.').nullish(),
  conjuge_id: z.string().uuid('O cônjuge precisa ser um UUID válido.').optional(),
});

export class CreatePessoaDto extends createZodDto(CreatePessoaSchema) {}
