import type { VersaoInput } from './secretaria.dto';

type Conteudo = VersaoInput['conteudo'];
type Participante = { pessoa_id: string; papeis: string[]; presente: boolean };
export const papeisMesaAta = ['PRESIDENTE', 'SECRETARIO'] as const;

/** Aplica somente as funções confirmadas na minuta, preservando as demais presenças e papéis. */
export function comporMesaAta<T extends Participante>(participantes: T[], mesa: Conteudo['mesa_ata'], novo: (id: string) => T): T[] {
  if (!mesa) return participantes;
  const porPessoa = new Map(participantes.map(p => [p.pessoa_id, p]));
  for (const papel of papeisMesaAta) {
    const titular = mesa[papel];
    if (titular === undefined) continue;
    for (const p of porPessoa.values()) {
      if (p.presente && p.pessoa_id !== titular && p.papeis.includes(papel)) {
        const papeis = p.papeis.filter(atual => atual !== papel);
        porPessoa.set(p.pessoa_id, { ...p, papeis: papeis.length ? papeis : ['PARTICIPANTE'] });
      }
    }
    if (titular) {
      const p = porPessoa.get(titular) ?? novo(titular);
      porPessoa.set(titular, { ...p, presente: true, papeis: [...new Set([...p.papeis, papel])] });
    }
  }
  return [...porPessoa.values()];
}

export function mesaComRetratos(participantes: (Participante & { retrato: unknown })[], conteudo: Conteudo) {
  return comporMesaAta(participantes, conteudo.mesa_ata, id => ({
    pessoa_id: id, presente: true, papeis: [], retrato: { nome: conteudo.comparecimento?.nomes?.[id] },
  }));
}
