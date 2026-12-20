import { limiteHistoricoTransicao, termosEmTransicao } from './transicao-mandatos';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { modelo_dashboard, oficio_tipo, Prisma } from '@prisma/client';
import { z } from 'zod';
import { presidenciaSociedades } from '../orgaos/acesso-sociedades';
import { hashAto, transacaoSerializavel } from '../orgaos/idempotencia';
import { PrismaService } from '../prisma/prisma.service';
import { areasServico, codigosServico, rotulosServico } from './catalogo-servicos';
import { Ator, camposConta, compativel, Conta, contaDaSessao, fundamento, servicos, Tx } from './politica';
import { calendarioPerfis, concessaoValida, concessoesVigentes, qualificarPerfil, RequisitoModelo } from './validade-modelo';

const cargosElegiveis = { ativo: true, orgao: { ativo: true, tipo: { in: ['CONSELHO', 'JUNTA'] } } } satisfies Prisma.cargo_orgaoWhereInput;
const oficioNome: Record<oficio_tipo, string> = {
  PRESBITERO_DOCENTE: 'Vínculo pastoral em exercício',
  PRESBITERO_REGENTE: 'Mandato de presbítero regente',
  DIACONO: 'Mandato de diácono',
};
const acoesPermitidas = codigosServico.filter(acao => compativel('COMUM', acao));
const requisitoSchema = z.discriminatedUnion('tipo', [
  z.strictObject({ tipo: z.literal('cargo'), id: z.uuid() }),
  z.strictObject({ tipo: z.literal('oficio'), oficio: z.enum(oficio_tipo) }),
]);
const dashboardSchema = z.strictObject({ dashboard: z.enum(modelo_dashboard) });
const modeloBase = z.strictObject({
  dashboard: dashboardSchema.shape.dashboard.default('padrao'),
  nome: z.string().transform(v => v.normalize('NFC').trim().replace(/\s+/g, ' ')).pipe(z.string().min(1).max(100)),
  acoes: z.array(servicos).min(1).max(acoesPermitidas.length).refine(acoes =>
    new Set(acoes).size === acoes.length && acoes.every(acao => acoesPermitidas.includes(acao))),
  fundamento: fundamento.optional(),
});
const requisitosSchema = z.array(requisitoSchema).min(1).refine(requisitos =>
  new Set(requisitos.map(r => r.tipo === 'cargo' ? r.id : r.oficio)).size === requisitos.length);
const modeloSchema = z.union([
  modeloBase.extend({ requisitos: requisitosSchema }),
  modeloBase.extend({ requisito: requisitoSchema }).transform(({ requisito, ...base }) => ({ ...base, requisitos: [requisito] })),
]);
const edicaoSchema = modeloBase.extend({
  dashboard: dashboardSchema.shape.dashboard,
  requisitos: requisitosSchema,
  revisao: z.string().regex(/^[a-f0-9]{64}$/),
});
const previaSchema = z.strictObject({ usuario_id: z.uuid() });
const confirmarSchema = previaSchema.extend({ previa: z.string().regex(/^[a-f0-9]{64}$/), fundamento: fundamento.optional() });
const revogarSchema = z.strictObject({ fundamento: fundamento.optional() });
const cargoNome = { select: { nome: true, orgao: { select: { nome: true } } } } as const;
const incluirRequisitos = {
  cargo: cargoNome,
  requisitos_adicionais: { orderBy: { ordem: 'asc' }, include: { cargo: cargoNome } },
} satisfies Prisma.modelo_atribuicoesInclude;

function rotuloRequisito({ cargo, oficio }: { cargo: { nome: string; orgao: { nome: string } } | null; oficio: oficio_tipo | null }) {
  return cargo ? `${cargo.nome} · ${cargo.orgao.nome}` : oficioNome[oficio!];
}

function requisitosDoModelo(modelo: RequisitoModelo & { requisitos_adicionais: RequisitoModelo[] }) {
  return [modelo, ...modelo.requisitos_adicionais].map(({ cargo_id, oficio }) => ({ cargo_id, oficio }));
}

function requisitoPersistido(requisito: z.infer<typeof requisitoSchema>): RequisitoModelo {
  return requisito.tipo === 'cargo' ? { cargo_id: requisito.id, oficio: null } : { cargo_id: null, oficio: requisito.oficio };
}

function configuracaoPerfil(modelo: Prisma.modelo_atribuicoesGetPayload<{ include: typeof incluirRequisitos }>) {
  return { nome: modelo.nome, dashboard: modelo.dashboard, acoes: [...modelo.acoes].sort(), requisitos: requisitosDoModelo(modelo) };
}

function validar<T>(schema: z.ZodType<T>, body: unknown, mensagem = 'Confira os dados informados.'): T {
  const dados = schema.safeParse(body);
  if (!dados.success) throw new BadRequestException(mensagem);
  return dados.data;
}

@Injectable()
export class ModelosAtuacaoService {
  constructor(private readonly db: PrismaService) {}

  private async operador(tx: Tx, ator: Ator, dia: string, somenteAdmin = false) {
    const conta = await contaDaSessao(tx, ator);
    if (conta.pessoa_id && (conta.perfil === 'ADMINISTRADOR' || (!somenteAdmin && await presidenciaSociedades(tx, conta, dia))))
      return conta;
    throw new ForbiddenException(somenteAdmin ? 'A configuração de perfis exige administrador identificado.' :
      'A decisão exige um administrador identificado ou a presidência institucional em exercício.');
  }

  private async buscar(tx: Tx, igreja_id: string, id: string) {
    const modelo = await tx.modelo_atribuicoes.findFirst({ where: { id, igreja_id }, include: incluirRequisitos });
    if (!modelo) throw new NotFoundException('Perfil de acesso não encontrado.');
    return modelo;
  }

  private auditar(tx: Tx, operador: Conta, acao: string, recurso_id: string, fundamento: string, dados: Prisma.InputJsonObject,
    destino?: { pessoa_id: string; usuario_id: string }) {
    return tx.evento_autorizacao.create({ data: { igreja_id: operador.igreja_id, operador_id: operador.id,
      operador_pessoa_id: operador.pessoa_id, acao, recurso_id, fundamento, dados,
      pessoa_id: destino?.pessoa_id, destinatario_id: destino?.usuario_id } });
  }

  private async validarCargos(tx: Tx, igreja_id: string, cargos: string[]) {
    if (cargos.length && await tx.cargo_orgao.count({ where: { id: { in: cargos }, igreja_id, ...cargosElegiveis } }) !== cargos.length)
      throw new NotFoundException('Cargo indisponível para esta igreja.');
  }

  listar(ator: Ator) {
    return this.db.$transaction(async tx => {
      const { dia } = await calendarioPerfis(tx, ator.igreja_id, new Date());
      const operador = await this.operador(tx, ator, dia);
      const modelos = await tx.modelo_atribuicoes.findMany({ where: { igreja_id: operador.igreja_id },
        include: incluirRequisitos, orderBy: { nome_normalizado: 'asc' } });
      const administrar = operador.perfil === 'ADMINISTRADOR';
      return { pode_criar: administrar, modelos: modelos.map(m => ({
        id: m.id, nome: m.nome, dashboard: m.dashboard, requisito: rotuloRequisito(m),
        requisitos: [m, ...m.requisitos_adicionais].map(rotuloRequisito),
        acoes: m.acoes.map(acao => ({ acao, rotulo: rotulosServico[acao] })),
        ...(administrar && { edicao: {
          revisao: hashAto(configuracaoPerfil(m)),
          requisitos: [m, ...m.requisitos_adicionais].map(r => ({ nome: rotuloRequisito(r), requisito: r.cargo_id
            ? { tipo: 'cargo', id: r.cargo_id } : { tipo: 'oficio', oficio: r.oficio! } })),
        } }),
      })) };
    }, { isolationLevel: 'RepeatableRead' });
  }

  opcoes(ator: Ator) {
    return this.db.$transaction(async tx => {
      const operador = await this.operador(tx, ator, '', true);
      const cargos = await tx.cargo_orgao.findMany({ where: { igreja_id: operador.igreja_id, ...cargosElegiveis },
        select: { id: true, ...cargoNome.select }, orderBy: [{ orgao: { nome: 'asc' } }, { nome: 'asc' }] });
      return {
        cargos: cargos.map(c => ({ id: c.id, nome: `${c.nome} · ${c.orgao.nome}` })),
        oficios: Object.entries(oficioNome).map(([oficio, nome]) => ({ oficio, nome })),
        catalogo: acoesPermitidas.map(acao => ({ acao, rotulo: rotulosServico[acao], area: areasServico[acao] })),
      };
    });
  }

  salvar(ator: Ator, body: unknown) {
    const v = validar(modeloSchema, body, 'Confira o nome, as atribuições e as permissões do perfil.');
    return transacaoSerializavel(this.db, async tx => {
      const operador = await this.operador(tx, ator, '', true);
      const igreja_id = operador.igreja_id;
      const requisitos = v.requisitos.map(requisitoPersistido);
      await this.validarCargos(tx, igreja_id, requisitos.flatMap(r => r.cargo_id ? [r.cargo_id] : []));
      const [primeiro, ...adicionais] = requisitos;
      const modelo = await tx.modelo_atribuicoes.create({ data: { igreja_id, nome: v.nome, dashboard: v.dashboard,
        nome_normalizado: v.nome.toLocaleLowerCase('pt-BR'), acoes: [...v.acoes].sort(), ...primeiro,
        ...(adicionais.length && { requisitos_adicionais: { createMany: {
          data: adicionais.map((r, indice) => ({ ...r, ordem: indice + 1 })),
        } } }) },
        select: { id: true, nome: true } });
      await this.auditar(tx, operador, 'SALVAR_MODELO_ATUACAO', modelo.id, v.fundamento ?? 'Criação de perfil de acesso', {
        nome: modelo.nome, dashboard: v.dashboard, acoes: v.acoes, ...primeiro, requisitos,
      });
      return modelo;
    }).catch(erro => {
      if (erro instanceof Prisma.PrismaClientKnownRequestError && erro.code === 'P2002')
        throw new ConflictException('Já existe um perfil de acesso com esse nome nesta igreja.');
      throw erro;
    });
  }

  editar(ator: Ator, id: string, body: unknown) {
    const v = validar(edicaoSchema, body, 'Confira o nome, as atribuições e as permissões do perfil.');
    return transacaoSerializavel(this.db, async tx => {
      const operador = await this.operador(tx, ator, '', true);
      const igreja_id = operador.igreja_id;
      const anterior = configuracaoPerfil(await this.buscar(tx, igreja_id, id));
      const requisitos = v.requisitos.map(requisitoPersistido);
      const atual = { nome: v.nome, dashboard: v.dashboard, acoes: [...v.acoes].sort(), requisitos };
      const revisao = hashAto(anterior);
      if (hashAto(atual) === revisao) return { id, nome: atual.nome };
      if (v.revisao !== revisao) throw new ConflictException('O perfil mudou desde a abertura do formulário. Reabra a edição e confira os dados.');

      const chave = (r: RequisitoModelo) => r.cargo_id ?? r.oficio;
      const existentes = new Set(anterior.requisitos.map(chave));
      const mantidos = new Set(requisitos.map(chave));
      await this.validarCargos(tx, igreja_id, requisitos.flatMap(r => r.cargo_id && !existentes.has(r.cargo_id) ? [r.cargo_id] : []));

      const [primeiro, ...adicionais] = requisitos;
      const requisitosMudaram = hashAto({ requisitos: anterior.requisitos }) !== hashAto({ requisitos });
      if (requisitosMudaram) await tx.requisito_adicional_modelo_atuacao.deleteMany({ where: { igreja_id, modelo_id: id } });
      const modelo = await tx.modelo_atribuicoes.update({
        where: { id_igreja_id: { id, igreja_id } },
        data: { nome: atual.nome, nome_normalizado: atual.nome.toLocaleLowerCase('pt-BR'), dashboard: atual.dashboard,
          acoes: atual.acoes, ...primeiro,
          ...(requisitosMudaram && adicionais.length > 0 && { requisitos_adicionais: { createMany: {
            data: adicionais.map((r, indice) => ({ ...r, ordem: indice + 1 })),
          } } }),
        },
        select: { id: true, nome: true },
      });

      const agora = new Date();
      const removidos = anterior.requisitos.filter(r => !mantidos.has(chave(r)));
      const revogadas = removidos.length ? await this.revogarConcessoesDosRequisitos(tx, igreja_id, id, removidos, agora) : [];
      const acoesMantidas = new Set<string>(atual.acoes);
      const acoesRemovidas = anterior.acoes.filter(acao => !acoesMantidas.has(acao));
      if (revogadas.length || acoesRemovidas.length) await tx.atribuicao_servico.updateMany({
        where: { igreja_id, revogado_em: null, concessao_modelo: { modelo_id: id }, AND: [
          { OR: [{ fim: null }, { fim: { gt: limiteHistoricoTransicao(agora) } }] },
          { OR: [{ concessao_modelo_id: { in: revogadas } }, { acao: { in: acoesRemovidas } }] },
        ] }, data: { revogado_em: agora },
      });
      await this.auditar(tx, operador, 'EDITAR_MODELO_ATUACAO', id, v.fundamento ?? 'Edição de perfil de acesso.', {
        anterior, atual, concessoes_revogadas: revogadas,
      });
      return modelo;
    }).catch(erro => {
      if (erro instanceof Prisma.PrismaClientKnownRequestError && erro.code === 'P2002')
        throw new ConflictException('Já existe um perfil de acesso com esse nome nesta igreja.');
      throw erro;
    });
  }

  private async revogarConcessoesDosRequisitos(tx: Tx, igreja: string, modelo: string, requisitos: RequisitoModelo[], agora: Date) {
    const cargos = requisitos.flatMap(r => r.cargo_id ? [r.cargo_id] : []);
    const oficios = requisitos.flatMap(r => r.oficio ? [r.oficio] : []);
    // A concessão guarda o ID da ocupação, do mandato ou do vínculo que a fundamentou.
    const registros = await tx.$queryRaw<{ id: string }[]>`
      UPDATE concessao_modelo_atuacao c SET revogado_em = ${agora}
      WHERE c.igreja_id = ${igreja} AND c.modelo_id = ${modelo} AND c.revogado_em IS NULL
        AND (c.fim IS NULL OR c.fim > ${limiteHistoricoTransicao(agora)}) AND (
          EXISTS (SELECT 1 FROM ocupacao_cargo oc WHERE oc.id = c.qualificacao_id AND oc.igreja_id = c.igreja_id
            AND oc.cargo_id = ANY(${cargos}::text[]))
          OR EXISTS (SELECT 1 FROM mandato_oficial m JOIN oficial o ON o.id = m.oficial_id
            WHERE m.id = c.qualificacao_id AND m.igreja_id = c.igreja_id AND o.tipo::text = ANY(${oficios}::text[]))
          OR (${oficios.includes('PRESBITERO_DOCENTE')} AND EXISTS (SELECT 1 FROM vinculo_pastoral v
            WHERE v.id = c.qualificacao_id AND v.igreja_id = c.igreja_id))
        )
      RETURNING c.id
    `;
    return registros.map(r => r.id);
  }

  alterarDashboard(ator: Ator, id: string, body: unknown) {
    const { dashboard } = validar(dashboardSchema, body);
    return transacaoSerializavel(this.db, async tx => {
      const operador = await this.operador(tx, ator, '', true);
      const perfil = await this.buscar(tx, operador.igreja_id, id);
      if (perfil.dashboard !== dashboard) {
        await tx.modelo_atribuicoes.update({ where: { id_igreja_id: { id, igreja_id: operador.igreja_id } }, data: { dashboard } });
        await this.auditar(tx, operador, 'ALTERAR_DASHBOARD_PERFIL', id, 'Alteração da página inicial do perfil.', {
          anterior: perfil.dashboard, dashboard,
        });
      }
      return { dashboard };
    });
  }

  consultarConcessoes(ator: Ator, modelo_id: string) {
    return this.db.$transaction(async tx => {
      const agora = new Date();
      const { dia } = await calendarioPerfis(tx, ator.igreja_id, agora);
      const operador = await this.operador(tx, ator, dia);
      const igreja_id = operador.igreja_id;
      const modelo = await this.buscar(tx, igreja_id, modelo_id);
      const requisitos = [modelo, ...modelo.requisitos_adicionais];
      const cargos = requisitos.flatMap(r => r.cargo_id ? [r.cargo_id] : []);
      const oficios = requisitos.flatMap(r => r.oficio ? [r.oficio] : []);
      const data = new Date(dia + 'T00:00:00Z');
      const candidatos = await tx.usuarios.findMany({ where: {
        igreja_id, ativo: true, conta_atuacao: true, perfil: 'COMUM', pessoa_id: { not: operador.pessoa_id },
        pessoa: { OR: [
          { ocupacoes_orgao: { some: { cargo_id: { in: cargos }, inicio: { lte: data }, OR: [{ fim: null }, { fim: { gt: data } }] } } },
          { oficiais: { some: { tipo: { in: oficios } } } },
        ] },
      }, select: { id: true, nome_usuario: true, email_login: true, pessoa_id: true }, orderBy: [{ nome_usuario: 'asc' }, { id: 'asc' }] });
      const disponiveis = await Promise.all(candidatos.map(async ({ pessoa_id, ...conta }) =>
        await qualificarPerfil(tx, requisitos, igreja_id, pessoa_id!, dia) ? conta : null));
      const registros = await tx.concessao_modelo_atuacao.findMany({ where: {
        igreja_id, modelo_id, revogado_em: null, pessoa_id: { not: operador.pessoa_id! },
      }, include: { usuario: { select: { ...camposConta, nome_usuario: true, email_login: true } } },
        orderBy: [{ inicio: 'desc' }, { id: 'asc' }] });
      const limite = limiteHistoricoTransicao(agora);
      const qualificacoes = await Promise.all(registros.map(async c => {
        const termos = c.fim && c.fim <= limite ? [] : await termosEmTransicao(tx, igreja_id, c.pessoa_id, dia);
        const vigente = await concessaoValida(tx, c.usuario, c, requisitos, agora, dia, termos);
        return {
          id: c.id, usuario_id: c.usuario_id, nome_usuario: c.usuario.nome_usuario, email_login: c.usuario.email_login,
          inicio: c.inicio, fim: c.fim, vigente, em_transicao: vigente && termos.some(t => t.id === c.qualificacao_id),
        };
      }));
      return { contas: disponiveis.filter(conta => conta !== null), concessoes: qualificacoes };
    }, { isolationLevel: 'RepeatableRead' });
  }

  atribuir(ator: Ator, modelo_id: string, body: unknown, gravar: boolean) {
    const confirmacao = gravar ? validar(confirmarSchema, body) : null;
    const { usuario_id } = confirmacao ?? validar(previaSchema, body);
    return transacaoSerializavel(this.db, async tx => {
      const agora = new Date();
      const { dia, fuso } = await calendarioPerfis(tx, ator.igreja_id, agora);
      const operador = await this.operador(tx, ator, dia);
      const igreja_id = operador.igreja_id;
      if (confirmacao) await tx.$queryRaw`SELECT id FROM usuarios WHERE igreja_id=${igreja_id} AND id=${usuario_id} FOR UPDATE`;
      if (confirmacao) await tx.$queryRaw`SELECT id FROM modelo_atribuicoes WHERE igreja_id=${igreja_id} AND id=${modelo_id} FOR SHARE`;
      const modelo = await this.buscar(tx, igreja_id, modelo_id);
      const alvo = await tx.usuarios.findFirst({ where: { id: usuario_id, igreja_id }, select: camposConta });
      if (!alvo) throw new NotFoundException('Conta indisponível.');
      if (alvo.id === operador.id || alvo.pessoa_id === operador.pessoa_id) throw new ForbiddenException('A concessão exige outro operador.');
      if (!alvo.ativo || !alvo.conta_atuacao || !alvo.pessoa_id || alvo.perfil !== 'COMUM')
        throw new BadRequestException('Selecione uma conta comum ativa, vinculada e marcada para atuação.');
      const origem = await qualificarPerfil(tx, [modelo, ...modelo.requisitos_adicionais], igreja_id, alvo.pessoa_id, dia);
      if (!origem) throw new BadRequestException('A pessoa vinculada precisa exercer o mandato ou cargo exigido pelo perfil.');
      if ((await concessoesVigentes(tx, alvo, agora, { modelo_id })).length)
        throw new ConflictException('Esta conta já tem uma concessão vigente deste perfil.');
      const fim = origem.fimCivil ? (await tx.$queryRaw<{ fim: Date }[]>`
        SELECT (${origem.fimCivil}::date::timestamp AT TIME ZONE ${fuso}) AS fim
      `)[0].fim : null;
      const existing = await tx.atribuicao_servico.findMany({ where: { igreja_id, usuario_id, geracao_vinculo: alvo.geracao_vinculo,
        acao: { in: modelo.acoes }, revogado_em: null, ...(fim && { inicio: { lt: fim } }),
        OR: [{ fim: null }, { fim: { gt: agora } }],
      }, select: { acao: true } });
      const itens = modelo.acoes.map(acao => ({ acao, rotulo: rotulosServico[acao], sobreposta: existing.some(r => r.acao === acao) }));
      const previa = hashAto({ modelo_id, alvo, qualificacao_id: origem.id, fim: fim?.toISOString() ?? null, itens });
      if (!confirmacao) return { previa, fim, itens, requisito: rotuloRequisito(origem.requisito) };
      if (confirmacao.previa !== previa) throw new ConflictException('O exercício ou as atribuições mudaram. Gere outra prévia.');
      const acoes = itens.filter(item => !item.sobreposta).map(item => item.acao);
      const escopo = { igreja_id, usuario_id, pessoa_id: alvo.pessoa_id, geracao_vinculo: alvo.geracao_vinculo, inicio: agora, fim };
      const concessao = await tx.concessao_modelo_atuacao.create({ data: { ...escopo, modelo_id, qualificacao_id: origem.id } });
      if (acoes.length)
        await tx.atribuicao_servico.createMany({ data: acoes.map(acao => ({ ...escopo, acao, concessao_modelo_id: concessao.id })) });
      await this.auditar(tx, operador, 'ATRIBUIR_MODELO_ATUACAO', concessao.id, confirmacao.fundamento ?? 'Concessão de perfil de acesso.', {
        modelo_id, acoes, qualificacao_id: origem.id, fim: fim?.toISOString() ?? null,
      }, escopo);
      return { id: concessao.id, atribuidas: acoes.length };
    }).catch(erro => {
      if (erro instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2004'].includes(erro.code))
        throw new ConflictException('As atribuições mudaram. Gere outra prévia.');
      throw erro;
    });
  }

  revogar(ator: Ator, id: string, body: unknown) {
    const v = validar(revogarSchema, body);
    return transacaoSerializavel(this.db, async tx => {
      const agora = new Date();
      const { dia } = await calendarioPerfis(tx, ator.igreja_id, agora);
      const operador = await this.operador(tx, ator, dia);
      const igreja_id = operador.igreja_id;
      const registro = await tx.concessao_modelo_atuacao.findFirst({ where: { igreja_id, id },
        include: { usuario: { select: { pessoa_id: true } } } });
      if (!registro) throw new NotFoundException('Concessão não encontrada.');
      if ([registro.pessoa_id, registro.usuario.pessoa_id].includes(operador.pessoa_id))
        throw new ForbiddenException('A revogação exige outro operador.');
      if (registro.revogado_em) return { id };
      await tx.concessao_modelo_atuacao.update({ where: { id }, data: { revogado_em: agora } });
      await tx.atribuicao_servico.updateMany({ where: { igreja_id, concessao_modelo_id: id, revogado_em: null }, data: { revogado_em: agora } });
      await this.auditar(tx, operador, 'REVOGAR_MODELO_ATUACAO', id, v.fundamento ?? 'Revogação de perfil de acesso.', { modelo_id: registro.modelo_id }, registro);
      return { id };
    });
  }
}
