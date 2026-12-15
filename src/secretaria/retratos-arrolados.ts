import { BadRequestException } from '@nestjs/common';
import type { Tx } from './secretaria-base.service';
import * as dto from './secretaria.dto';

export async function retratosArrolados(tx: Tx, igreja_id: string, orgao: string | null, arrolados: dto.VersaoInput['conteudo']['arrolados'], exigirAtivos = true, papeis?: Map<string, Set<string>>) {
  const pessoas = arrolados.length ? await tx.pessoas.findMany({ where: { igreja_id, id: { in: arrolados.map(p => p.pessoa_id) } },
    select: { id: true, nome_completo: true, email: true } }) : [];
  const ids = [...new Set(arrolados.flatMap(dto.cargosDoArrolado))];
  const cargos =
    orgao && ids.length
      ? await tx.cargo_orgao.findMany({
          where: { igreja_id, orgao_id: orgao, ...(exigirAtivos && { ativo: true }), id: { in: ids } },
          select: { id: true, nome: true, codigo: true, funcao: true },
        })
      : [];
  const porPessoa = new Map(pessoas.map(p => [p.id, p]));
  const porCargo = new Map(cargos.map(c => [c.id, c]));
  if (ids.length !== porCargo.size) throw new BadRequestException('Cargo não existe neste contexto.');
  return new Map(arrolados.map(p => {
    const pessoa = porPessoa.get(p.pessoa_id);
    if (!pessoa) throw new BadRequestException('Arrolado de outra igreja.');
    const titulos = dto.cargosDoArrolado(p).sort().map(id => porCargo.get(id)!);
    return [p.pessoa_id, { nome: pessoa.nome_completo, email: pessoa.email, ...(papeis?.get(p.pessoa_id)?.has('PRESIDENCIA_CONSELHO') && { titulo_institucional: 'Presidente do Conselho' }), cargo: titulos[0] ?? null, cargos: titulos, fundamento: p.fundamento }] as const;
  }));
}

export function apresentacaoArrolados(retratos: Awaited<ReturnType<typeof retratosArrolados>>) {
  return Object.fromEntries([...retratos].map(([id, r]) => [id, { nome: r.nome, cargos: [...new Set([...(r.titulo_institucional ? [r.titulo_institucional] : []), ...r.cargos.map(c => c.nome)])] }]));
}
