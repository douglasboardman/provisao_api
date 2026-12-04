import { estados_brasil, type local_reuniao } from '@prisma/client';
import { z } from 'zod';

export const camposEndereco = ['endereco_logradouro', 'endereco_numero', 'endereco_complemento', 'endereco_bairro', 'endereco_cep', 'endereco_cidade', 'endereco_uf', 'endereco_extenso', 'endereco_declarativo'] as const;
const estados: Record<estados_brasil, string> = {
  AC: 'Acre', AL: 'Alagoas', AP: 'Amapá', AM: 'Amazonas', BA: 'Bahia', CE: 'Ceará',
  DF: 'Distrito Federal', ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MT: 'Mato Grosso',
  MS: 'Mato Grosso do Sul', MG: 'Minas Gerais', PA: 'Pará', PB: 'Paraíba', PR: 'Paraná',
  PE: 'Pernambuco', PI: 'Piauí', RJ: 'Rio de Janeiro', RN: 'Rio Grande do Norte', RS: 'Rio Grande do Sul',
  RO: 'Rondônia', RR: 'Roraima', SC: 'Santa Catarina', SP: 'São Paulo', SE: 'Sergipe', TO: 'Tocantins',
};
const opcional = (max: number) => z.string().trim().max(max).default('');
export const localSchema = z.strictObject({
  descritivo: z.string().trim().min(1).max(255),
  endereco_logradouro: opcional(255), endereco_numero: opcional(30), endereco_complemento: opcional(120),
  endereco_bairro: opcional(120), endereco_cidade: opcional(120),
  endereco_cep: z.string().trim().regex(/^(?:\d{5}-?\d{3})?$/, 'CEP inválido.')
    .transform(v => v.replace(/^(\d{5})-?(\d{3})$/, '$1-$2')).default(''),
  endereco_uf: z.union([z.enum(estados_brasil), z.literal('')]).default(''),
  extenso_personalizado: opcional(1500), declarativo_personalizado: opcional(1500),
});

export function retratoLocal(local: local_reuniao) {
  const { descritivo, endereco_logradouro, endereco_numero, endereco_complemento, endereco_bairro,
    endereco_cep, endereco_cidade, endereco_uf } = local;
  const bairro = endereco_bairro && 'Bairro ' + endereco_bairro;
  const cep = endereco_cep && 'CEP ' + endereco_cep;
  const rua = [endereco_logradouro, endereco_numero, endereco_complemento].filter(Boolean).join(', ');
  const municipio = [endereco_cidade, endereco_uf].filter(Boolean).join('/');
  const regiao = [bairro, cep, municipio].filter(Boolean).join(', ');
  const endereco_extenso = local.extenso_personalizado || [rua, regiao].filter(Boolean).join(' - ');
  const estado = estados[endereco_uf as estados_brasil];
  const lugar = [endereco_cidade, estado].filter(Boolean).join(', ');
  const prefixo = /^(rua|avenida|alameda|estrada|rodovia|travessa|praça)\b/i.test(endereco_logradouro) ? 'sito à ' : 'sito em ';
  const endereco_declarativo = local.declarativo_personalizado || [
    endereco_logradouro && prefixo + endereco_logradouro, endereco_numero && 'número ' + endereco_numero,
    endereco_complemento, bairro, cep, lugar && 'em ' + lugar,
  ].filter(Boolean).join(', ');
  return { descritivo, endereco_logradouro, endereco_numero, endereco_complemento, endereco_bairro,
    endereco_cep, endereco_cidade, endereco_uf, endereco_extenso, endereco_declarativo };
}

type RetratoLocal = ReturnType<typeof retratoLocal>;
export type LocalDocumental = {
  nome: string;
  endereco: RetratoLocal | null;
  origem: 'cadastro_previsto' | 'texto_previsto' | 'registro_efetivo' | 'texto_efetivo' | 'registro_historico';
  registro_id: string | null;
  revisao?: number;
};

export function localDeclarado(texto: string | undefined, registrado: LocalDocumental | null): LocalDocumental | null {
  const nome = texto?.trim();
  if (!nome || nome === registrado?.nome) return registrado;
  return { nome, endereco: null, origem: 'texto_efetivo', registro_id: null };
}

export function locaisDaReuniao(r: {
  local_cadastrado: local_reuniao | null; local_id: string | null; local_retrato: unknown;
  local_efetivo_id: string | null; local_efetivo_retrato: unknown; dados: unknown;
}) {
  const dados = r.dados as { local: string; local_efetivo?: string; inicio?: string; situacao?: string };
  const cadastro = r.local_cadastrado;
  const local_previsto: LocalDocumental = cadastro
    ? { nome: cadastro.descritivo, endereco: retratoLocal(cadastro), origem: 'cadastro_previsto', registro_id: cadastro.id, revisao: cadastro.revisao }
    : { nome: dados.local, endereco: null, origem: 'texto_previsto', registro_id: null };
  const efetivo = r.local_efetivo_retrato as RetratoLocal | null;
  let local_da_sessao: LocalDocumental | null = efetivo && {
    nome: efetivo.descritivo, endereco: efetivo, origem: 'registro_efetivo', registro_id: r.local_efetivo_id,
  };
  local_da_sessao = localDeclarado(dados.local_efetivo, local_da_sessao);
  // Nas reuniões anteriores ao agendamento, o local e a abertura eram registrados juntos.
  if (!local_da_sessao && !dados.situacao && dados.inicio && dados.local) {
    const historico = r.local_retrato as RetratoLocal | null;
    const endereco = historico?.descritivo === dados.local ? historico : null;
    local_da_sessao = { nome: dados.local, endereco, origem: 'registro_historico', registro_id: endereco ? r.local_id : null };
  }
  return { local_previsto, local_da_sessao };
}

export function localDoDocumento(reuniao: ReturnType<typeof locaisDaReuniao> | undefined, previsto: boolean, efetivo?: string) {
  const local = reuniao?.local_da_sessao ?? (efetivo && efetivo.trim() === reuniao?.local_previsto?.nome ? reuniao.local_previsto : null);
  return previsto ? reuniao?.local_previsto : localDeclarado(efetivo, local);
}
