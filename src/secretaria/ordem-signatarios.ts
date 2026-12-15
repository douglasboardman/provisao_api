import { mesaComRetratos } from './mesa-da-ata';
import type { VersaoInput } from './secretaria.dto';

type Conteudo = VersaoInput['conteudo'];
type Arrolado = { pessoa_id: string; assina: boolean; retrato: unknown };
type Cargo = { codigo?: string; funcao?: string };
export type ParticipantesDaMesa = Parameters<typeof mesaComRetratos>[0];

function presideOrgao(p: Arrolado) {
  const retrato = p.retrato as { titulo_institucional?: string; cargos?: Cargo[]; cargo?: Cargo };
  return (
    retrato.titulo_institucional === 'Presidente do Conselho' ||
    (retrato.cargos ?? (retrato.cargo ? [retrato.cargo] : [])).some(
      (c) => c.codigo === 'PRESIDENTE' || c.funcao === 'PRESIDENTE',
    )
  );
}

export function signatariosOrdenados<T extends Arrolado>(
  arrolados: T[],
  ata?: Conteudo,
  participantes: ParticipantesDaMesa = [],
) {
  const assinantes = arrolados.filter((p) => p.assina);
  const redator = ata?.redator_ata?.pessoa_id;
  let presidente: string | undefined;
  if (ata) {
    const mesa = mesaComRetratos(participantes, ata).filter((p) => p.presente && p.papeis.includes('PRESIDENTE'));
    const indicado = ata.arrolados.find((p) => p.assina && p.papeis.includes('PRESIDENTE'));
    const titular = mesa.length === 1 ? mesa[0].pessoa_id : indicado?.pessoa_id;
    presidente = assinantes.find((p) => p.pessoa_id === titular)?.pessoa_id ?? assinantes.find(presideOrgao)?.pessoa_id;
  }
  // Quem acumula as duas funções assina uma única vez, na primeira linha.
  const posicao = (id: string) => (id === redator ? 0 : id === presidente ? 2 : 1);
  return assinantes.sort(
    (a, b) => posicao(a.pessoa_id) - posicao(b.pessoa_id) || a.pessoa_id.localeCompare(b.pessoa_id),
  );
}

export function ordemCongelada(fonte: unknown): string[] | undefined {
  return (fonte as { renderizacao?: { fonte?: { ordem_signatarios?: string[] } } } | null)?.renderizacao?.fonte
    ?.ordem_signatarios;
}

export function signatariosDaMatriz<T extends { pessoa_id: string }>(versao: {
  arrolados: T[];
  fonte_congelada: unknown;
}) {
  const ordem = ordemCongelada(versao.fonte_congelada);
  // Matrizes anteriores ao registro da ordem sempre usavam o identificador da pessoa.
  if (!ordem) return [...versao.arrolados].sort((a, b) => a.pessoa_id.localeCompare(b.pessoa_id));
  const porPessoa = new Map(versao.arrolados.map((p) => [p.pessoa_id, p]));
  if (
    ordem.length !== versao.arrolados.length ||
    new Set(ordem).size !== ordem.length ||
    ordem.some((id) => !porPessoa.has(id))
  )
    throw new Error('Os signatários divergem das linhas de assinatura da matriz aprovada.');
  return ordem.map((id) => porPessoa.get(id)!);
}
