import { Logger, ServiceUnavailableException } from '@nestjs/common';

const logger = new Logger('OperacaoDocumental');
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

type Evento = 'consulta_deliberacoes' | 'escrita_pausada' | 'conferencia_ausente' | 'conferencia_divergente' |
  'teor_deliberado_divergente' | 'previa' | 'campo_indisponivel' | 'arquivo_ausente' | 'arquivo_integridade_invalida';

export function registrarEventoDocumental(evento: Evento, dados: {
  contexto?: string; origem?: string; motivo?: string; quantidade?: number; duracao_ms?: number;
} = {}) {
  logger.log(JSON.stringify({ evento, ...dados }));
}

export function exigirEscritaDocumental(contexto: string) {
  const modo = (process.env.SECRETARIA_CAMPOS_DINAMICOS_ESCRITA ??
    (process.env.NODE_ENV === 'production' ? 'pausada' : 'todos')).trim().toLowerCase();
  if (modo === 'todos') return;
  const contextos = modo.split(',').map(id => id.trim());
  if (contextos.every(id => uuid.test(id)) && contextos.includes(contexto.toLowerCase())) return;
  registrarEventoDocumental('escrita_pausada', { contexto });
  throw new ServiceUnavailableException('A edição e a formalização de documentos estão temporariamente pausadas neste contexto. Guarde as alterações e tente novamente.');
}
