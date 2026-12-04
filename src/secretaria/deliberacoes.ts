import type { ResolucaoInput } from './resolucoes.dto'

// A mesma composição textual é usada no editor e no retrato congelado da ata.
export function textosDeliberacoes(rs: readonly ResolucaoInput[]) {
  return [...rs].sort((a, b) => a.ordem - b.ordem).map(r => r.texto_deliberado || r.texto_proposta || '')
}
