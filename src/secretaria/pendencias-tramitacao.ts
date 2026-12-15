import { avaliarExigencias } from './exigencias-campos';
import { BadRequestException } from '@nestjs/common';
import { comporMesaAta, listaCompletaAta, mesaComRetratos, papeisMesaAta } from './mesa-da-ata';
import { quorumDaAta, efetivosAta } from './regras-modelo-reuniao';
import { ehCampoNumeracao } from './numeracao-campos';
import { itensCampo, notasSemAtribuicao, ocorrencias, paragrafos, textosPagina } from './composicao-pagina';
import { reuniaoDadosSchema, validar, cargosDoArrolado, type ConfiguracaoModelo, type ReuniaoInput, type VersaoInput } from './secretaria.dto';

export interface PendenciaTramitacao { destino: string; mensagem: string }

export function pendenciasConteudo(config: ConfiguracaoModelo, conteudo: VersaoInput['conteudo'], motivador: string | null, totalResolucoes: number, { ata = false, aguardandoNumero = false } = {}) {
  const pendencias: PendenciaTramitacao[] = [];
  const mensagens = new Set<string>();
  function incluir(destino: string, mensagem: string) {
    const chave = destino + '/' + mensagem;
    if (!mensagens.has(chave)) pendencias.push({ destino, mensagem });
    mensagens.add(chave);
  }
  if (conteudo.numeracao_minuta?.modo === 'MANUAL' && !conteudo.numeracao_minuta.numero)
    incluir('numero-minuta', 'Informe o número da minuta ou selecione a numeração sequencial.');
  if (notasSemAtribuicao(conteudo.composicao).length)
    incluir('teor', 'Atribua todas as notas de rodapé no corpo do documento antes de encaminhar ou aprovar.');
  if (conteudo.comparecimento && !Object.values(conteudo.comparecimento.listas).some(ids => ids.length)) incluir('comparecentes', 'Inclua os comparecentes da ata.');
  const textos = Object.values(conteudo.estrutura ?? {}).flat().flatMap(b =>
    b.tipo === 'TEXTO' ? [b.texto] : b.tipo === 'LISTA' ? b.itens : b.tipo === 'TABELA' ? b.linhas.flat() : []);
  textos.push(conteudo.teor, ...textosPagina(conteudo.composicao));
  const seraNumerado = (id: string) => aguardandoNumero && ehCampoNumeracao(config.definicoes?.[id]?.origem);
  const pagina = conteudo.composicao;
  if (pagina && Object.keys(pagina.notas).length) {
    let numeroReferencia = 0;
    const visivel = (t: ReturnType<typeof ocorrencias>[number]) => seraNumerado(t.campo_id) || itensCampo(t, conteudo.valores).length > 0;
    for (const bloco of paragrafos(pagina.corpo)) {
      let ancora: typeof bloco.trechos[number] | undefined;
      for (const trecho of bloco.trechos) {
        if (trecho.tipo !== 'referencia_nota') { ancora = trecho; continue; }
        const numero = pagina.ordem_notas ? pagina.ordem_notas.indexOf(trecho.nota_id) + 1 : ++numeroReferencia;
        const campoPerdido = trecho.campo_ancora_id && (ancora?.tipo !== 'campo' || ancora.campo_id !== trecho.campo_ancora_id);
        if (campoPerdido || !ancora || (ancora.tipo === 'campo' && !visivel(ancora)) ||
            (ancora.tipo === 'texto' && !ancora.texto.trim())) {
          const idCampo = trecho.campo_ancora_id ?? (ancora?.tipo === 'campo' ? ancora.campo_id : undefined);
          const campo = idCampo && config.definicoes?.[idCampo]?.nome;
          incluir('teor', 'Nota ' + numero + (campo ? ' · ' + campo : '') + ': preencha ou reatribua a referência no corpo.');
        }
        const nota = pagina.notas[trecho.nota_id];
        if (nota?.trechos && !nota.trechos.some(t => t.tipo === 'campo' ? visivel(t) : t.texto.trim()))
          incluir('teor', 'Preencha o texto ou os campos da nota ' + numero + '.');
      }
    }
  }
  const temCampo = ocorrencias(conteudo.composicao).some(c => seraNumerado(c.campo_id) || itensCampo(c, conteudo.valores).length);
  if (!temCampo && !totalResolucoes && !textos.some(t => t.trim())) incluir('teor', 'Teor obrigatório para encaminhar/aprovar.');
  pendencias.push(...avaliarExigencias(config, conteudo, ata, aguardandoNumero));
  const campos = new Set(config.campos_obrigatorios);
  for (const texto of textos) {
    const padrao = /\{\{([^{}]*)\}\}/g;
    if (/\{\{|\}\}/.test(texto.replace(padrao, ''))) incluir('teor', 'Use {{CODIGO}} para inserir um campo.');
    for (const m of texto.matchAll(padrao)) {
      if (/^[A-Z][A-Z0-9_]{0,79}$/.test(m[1])) campos.add(m[1]);
      else incluir('teor', 'Marcador inválido: ' + m[1].slice(0, 80) + '.');
    }
  }
  for (const k of campos) if (!conteudo.campos[k]?.trim()) incluir('campo-' + k, 'Campo obrigatório: ' + k + '.');
  if (config.motivador === 'OBRIGATORIO' && !motivador) incluir('motivador', 'Motivador obrigatório.');
  if (config.resolucoes === 'OBRIGATORIO' && !totalResolucoes) incluir('resolucoes', 'Modelo exige ao menos uma resolução.');
  const obrigatorios = conteudo.arrolados.filter(p => p.assina && p.obrigatorio);
  if (ata) {
    const redator = conteudo.redator_ata;
    if (!redator) incluir('redator-ata', 'Selecione o redator da ata.');
    else if (!obrigatorios.some((p) => p.pessoa_id === redator.pessoa_id))
      incluir('arrolados', 'Inclua o redator da ata como signatário obrigatório.');
  }
  if (!obrigatorios.length) incluir('arrolados', 'Indique ao menos um signatário obrigatório.');
  if (!conteudo.arrolados.some(p => p.responsavel)) incluir('arrolados', 'Indique o responsável pelo documento.');
  for (const papel of config.papeis_obrigatorios) if (!obrigatorios.some(p => p.papeis.includes(papel))) incluir('arrolados', 'Signatário obrigatório para papel ' + papel + '.');
  if (config.cargos_obrigatorios.some(id => !obrigatorios.some(p => cargosDoArrolado(p).includes(id)))) incluir('arrolados', 'Signatário de cargo exigido ausente.');
  return pendencias;
}

export function dadosConsolidadosAta(
  dados: ReuniaoInput,
  conteudo: VersaoInput['conteudo'],
  instalacaoFormal = false,
): ReuniaoInput {
  const e = efetivosAta.safeParse(conteudo.efetivos);
  if (!e.success) {
    const dadosDaSessao = e.error.issues.some(i => !i.path.length || ['inicio', 'fim', 'local'].includes(String(i.path[0])));
    throw new BadRequestException(dadosDaSessao
      ? { destino: 'efetivos', message: 'Confira a abertura, o encerramento e o local efetivo da ata.' }
      : { destino: 'quorum-ata', message: 'Confira as contagens de presença e quórum da ata.' });
  }
  const efetivos = e.data;
  const modelo = dados.modelo_reuniao;
  const quorum = quorumDaAta(dados, efetivos);
  let participantes = dados.participantes;
  if (conteudo.comparecimento) {
    const ids = new Set(Object.values(conteudo.comparecimento.listas).flat());
    if (ids.size > efetivos.presentes) throw new BadRequestException({ destino: 'quorum-ata', message: 'A contagem de presentes precisa incluir todos os comparecentes da ata.' });
    if (Object.values(conteudo.mesa_ata ?? {}).some((id) => id && !ids.has(id)))
      throw new BadRequestException({
        destino: 'mesa',
        message: 'Escolha os titulares da mesa entre os comparecentes da ata.',
      });
    if (!instalacaoFormal && listaCompletaAta(conteudo)) {
      const novos = new Set(ids);
      participantes = participantes.map((p) => {
        novos.delete(p.pessoa_id);
        if (!ids.has(p.pessoa_id)) return { ...p, presente: false };
        if (p.presente) return p;
        // A confirmação de presença, por si só, não instala um antigo titular na mesa.
        const papeis = p.papeis.filter((papel) => !papeisMesaAta.some((m) => m === papel));
        return { ...p, presente: true, papeis: papeis.length ? papeis : ['PARTICIPANTE'] };
      });
      for (const pessoa_id of novos) {
        participantes.push({ pessoa_id, presente: true, papeis: ['PARTICIPANTE'], pode_propor: false });
      }
    } else if (participantes.some((p) => p.presente && !ids.has(p.pessoa_id))) {
      throw new BadRequestException({ destino: 'comparecentes', message: 'Inclua nas listas da ata os participantes registrados como presentes na reunião.' });
    }
  }
  participantes = comporMesaAta(participantes, conteudo.mesa_ata, (id) => ({
    pessoa_id: id,
    presente: true,
    papeis: [],
    pode_propor: false,
  }));
  if (efetivos.presentes < participantes.filter(p=>p.presente).length)
    throw new BadRequestException({ destino: 'quorum-ata', message: 'O total da lista precisa incluir os participantes registrados como presentes.' });
  if (!quorum?.atingido) throw new BadRequestException({ destino: 'quorum-ata', message: 'Confira o universo, a composição e o quórum mínimo da convocação.' });
  if (['CANCELADA','ADIADA','NAO_INSTALADA'].includes(dados.situacao ?? ''))
    throw new BadRequestException('A situação da reunião é incompatível com a realização registrada na ata.');
  const consolidado: ReuniaoInput = { ...dados, participantes, situacao:'ENCERRADA', inicio: efetivos.inicio, fim: efetivos.fim, total_presentes: efetivos.presentes,
    local_efetivo: efetivos.local, quorum_minimo: quorum.minimo, quorum_conferido: true,
    universo_informado: efetivos.universo,
    competencia: modelo?.finalidade ?? dados.competencia, fundamento_quorum: modelo?.configuracao.fundamentacao ?? dados.fundamento_quorum };
  delete consolidado.quorum_automatico;
  return validar(reuniaoDadosSchema, consolidado);
}

export function pendenciasMesa(dados: ReuniaoInput, participantes: { presente: boolean; papeis: string[] }[], minuta?: VersaoInput['conteudo']): PendenciaTramitacao[] {
  const presentes = participantes.filter(p => p.presente);
  const mensagens: string[] = [];
  if (dados.situacao && !['EM_ANDAMENTO', 'ENCERRADA'].includes(dados.situacao))
    mensagens.push('Registre a realização da reunião antes de formalizar a ata.');
  if (!dados.quorum_conferido || (dados.total_presentes ?? presentes.length) < dados.quorum_minimo) mensagens.push('Quórum da reunião deve ser conferido e atendido.');
  for (const papel of ['PRESIDENTE', 'SECRETARIO']) if (!presentes.some(p => p.papeis.includes(papel))) mensagens.push('Indique em Presença e mesa ' + (papel === 'PRESIDENTE' ? 'quem presidiu' : 'quem secretariou') + ' a reunião.');
  if (minuta && !dados.fim) mensagens.push('Informe o horário efetivo de encerramento da reunião.');
  return mensagens.map((mensagem) => ({ destino: 'mesa', mensagem }));
}

type Presenca = { presente: boolean; pessoa_id: string; papeis: string[]; retrato: unknown };
export function pendenciasAssinaturasReuniao(politica: ConfiguracaoModelo['assinaturas_reuniao'], participantes: Presenca[], conteudo: VersaoInput['conteudo']) {
  const pendencias: PendenciaTramitacao[] = [];
  if (!politica || politica === 'CARGOS') return pendencias;
  const presentes = mesaComRetratos(participantes, conteudo).filter(p => p.presente);
  if (politica === 'PRESENTES' && conteudo.comparecimento) {
    const registrados = new Set(presentes.map(p => p.pessoa_id));
    for (const id of new Set(Object.values(conteudo.comparecimento.listas).flat())) {
      if (!registrados.has(id)) presentes.push({ pessoa_id: id, papeis: [], presente: true, retrato: { nome: conteudo.comparecimento.nomes?.[id] ?? 'Comparecente' } });
    }
  }
  const mesa = ['PRESIDENTE', 'SECRETARIO'];
  for (const papel of mesa) if (presentes.filter(p => p.papeis.includes(papel)).length !== 1)
    pendencias.push({ destino: 'mesa', mensagem: 'Confirme um único titular presente para ' + papel + ' da mesa.' });
  const porPessoa = new Map(conteudo.arrolados.map(p => [p.pessoa_id,p]));
  for (const p of presentes) {
    const papeisMesa = p.papeis.filter(papel => mesa.includes(papel));
    if (politica === 'MESA' && !papeisMesa.length) continue;
    const arrolado = porPessoa.get(p.pessoa_id);
    if (!arrolado?.assina || !arrolado.obrigatorio || papeisMesa.some(papel => !arrolado.papeis.includes(papel))) {
      pendencias.push({ destino: 'arrolados', mensagem: 'Inclua ' + (p.retrato as { nome: string }).nome + ' como signatário obrigatório' +
        (papeisMesa.length ? ' com o papel de ' + papeisMesa.join(' e ') : '') + '.' });
    }
  }
  return pendencias;
}
