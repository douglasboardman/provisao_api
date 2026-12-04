const comuns = ['NUMERO_LIVRO', 'CAPACIDADE_FOLHAS', 'TITULAR', 'SERIE_LIVRO', 'MODALIDADE_LIVRO'] as const;
const abertura = ['TITULAR_LIVRO', 'CAPACIDADE_FOLHAS_LIVRO'] as const;
const responsaveis = ['NOME_PREPARADOR', 'NOME_SECRETARIO_LIVRO'] as const;
const encerramento = ['FOLHAS_UTILIZADAS', 'PAGINAS_UTILIZADAS', 'TOTAL_ATAS', 'SALDO_FOLHAS', 'SALDO_FACES',
  'INTERVALO_REGISTROS', 'MOTIVO_ENCERRAMENTO'] as const;

export type CamposAbertura = Record<(typeof comuns | typeof abertura)[number], string>;
export type CamposEncerramento = Record<(typeof comuns | typeof encerramento)[number], string>;
export type ResponsaveisAbertura = Record<typeof responsaveis[number], string>;

const porFinalidade: Record<string, ReadonlySet<string>> = {
  TERMO_ABERTURA: new Set([...comuns, ...abertura, ...responsaveis]),
  TERMO_ENCERRAMENTO: new Set([...comuns, ...encerramento]),
};
export function codigosAutomaticosDoTermo(finalidade?: string) {
  return finalidade ? porFinalidade[finalidade] : undefined;
}
