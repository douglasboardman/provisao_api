import { BadRequestException } from '@nestjs/common';
import { comporMesaAta, mesaComRetratos } from './mesa-da-ata';
import { quorumDoModelo, efetivosAta } from './regras-modelo-reuniao';
import { ehCampoNumeracao } from './numeracao-campos';
import { itensCampo, notasSemAtribuicao, ocorrencias, paragrafos, textosPagina } from './composicao-pagina';
import { reuniaoDadosSchema, validar, cargosDoArrolado, type ConfiguracaoModelo, type ReuniaoInput, type VersaoInput } from './secretaria.dto';

export interface PendenciaTramitacao { destino: string; mensagem: string }

export function pendenciasConteudo(config: ConfiguracaoModelo, conteudo: VersaoInput['conteudo'], motivador: string | null, totalResolucoes: number, aguardandoNumero = false) {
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
  for (const id of config.obrigatorios_biblioteca ?? []) {
    if (!seraNumerado(id) && !itensCampo({ tipo: 'campo', campo_id: id, apresentacao: 'em_linha' }, conteudo.valores).length) {
      const origem = config.definicoes?.[id]?.origem;
      const destinos: Record<string, string> = { redator_ata: 'redator-ata', nome_presidente_mesa: 'mesa-PRESIDENTE', nome_secretario_mesa: 'mesa-SECRETARIO' };
      incluir(destinos[origem ?? ''] ?? 'valor-' + id, 'Campo obrigatório: ' + config.definicoes?.[id]?.nome + '.');
    }
  }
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
  if (!obrigatorios.length) incluir('arrolados', 'Indique ao menos um signatário obrigatório.');
  if (!conteudo.arrolados.some(p => p.responsavel)) incluir('arrolados', 'Indique o responsável pelo documento.');
  for (const papel of config.papeis_obrigatorios) if (!obrigatorios.some(p => p.papeis.includes(papel))) incluir('arrolados', 'Signatário obrigatório para papel ' + papel + '.');
  if (config.cargos_obrigatorios.some(id => !obrigatorios.some(p => cargosDoArrolado(p).includes(id)))) incluir('arrolados', 'Signatário de cargo exigido ausente.');
  if (conteudo.arrolados.some(p => (p.assina || p.responsavel) && !p.fundamento)) incluir('arrolados', 'Documente o fundamento de cada signatário e responsável.');
  return pendencias;
}

export function dadosConsolidadosAta(dados: ReuniaoInput, conteudo: VersaoInput['conteudo']): ReuniaoInput {
  const e = efetivosAta.safeParse(conteudo.efetivos);
  if (!e.success) throw new BadRequestException('Complete na ata a abertura, o encerramento, o local e as contagens de presença e quórum.');
  const efetivos = e.data;
  const participantes = comporMesaAta(dados.participantes, conteudo.mesa_ata, id => ({ pessoa_id: id, presente: true, papeis: [], pode_propor: false }));
  const modelo = dados.modelo_reuniao;
  const regra = dados.convocacao==='Segunda' ? modelo?.configuracao.segunda : modelo?.configuracao.primeira;
  const minimo = efetivos.minimo_declarado ?? dados.quorum_minimo;
  const quorum = modelo && regra!=='Pendente' ? quorumDoModelo(dados, efetivos) :
    { minimo, atingido: minimo > 0 && efetivos.habilitados_presentes >= minimo };
  if (conteudo.comparecimento) {
    const ids = new Set(Object.values(conteudo.comparecimento.listas).flat());
    if (ids.size > efetivos.presentes) throw new BadRequestException('A contagem de presentes precisa incluir todos os comparecentes da ata.');
    if (participantes.some(p => p.presente && !ids.has(p.pessoa_id)))
      throw new BadRequestException('Inclua nas listas da ata os participantes registrados como presentes na reunião.');
  }
  if (efetivos.presentes < participantes.filter(p=>p.presente).length)
    throw new BadRequestException('O total da lista precisa incluir os participantes registrados como presentes.');
  if (!quorum?.atingido) throw new BadRequestException('Confira o universo, a composição e o quórum mínimo da convocação.');
  if (['CANCELADA','ADIADA','NAO_INSTALADA'].includes(dados.situacao ?? ''))
    throw new BadRequestException('A situação da reunião é incompatível com a realização registrada na ata.');
  const consolidado: ReuniaoInput = { ...dados, participantes, situacao:'ENCERRADA', inicio: efetivos.inicio, fim: efetivos.fim, total_presentes: efetivos.presentes,
    local_efetivo: efetivos.local, quorum_minimo: quorum.minimo, quorum_conferido: true,
    universo_informado: efetivos.universo,
    competencia: modelo?.finalidade ?? dados.competencia, fundamento_quorum: modelo?.configuracao.fundamentacao ?? dados.fundamento_quorum };
  return conteudo.mesa_ata ? validar(reuniaoDadosSchema, consolidado) : consolidado;
}

export function pendenciasMesa(dados: ReuniaoInput, participantes: { presente: boolean; papeis: string[] }[], minuta?: VersaoInput['conteudo']): PendenciaTramitacao[] {
  const presentes = participantes.filter(p => p.presente);
  const mensagens: string[] = [];
  if (dados.situacao && !['EM_ANDAMENTO', 'ENCERRADA'].includes(dados.situacao))
    mensagens.push('Registre a realização da reunião antes de formalizar a ata.');
  if (!dados.quorum_conferido || (dados.total_presentes ?? presentes.length) < dados.quorum_minimo) mensagens.push('Quórum da reunião deve ser conferido e atendido.');
  for (const papel of ['PRESIDENTE', 'SECRETARIO']) if (!presentes.some(p => p.papeis.includes(papel))) mensagens.push('Indique em Presença e mesa ' + (papel === 'PRESIDENTE' ? 'quem presidiu' : 'quem secretariou') + ' a reunião.');
  if (minuta && !dados.fim) mensagens.push('Informe o horário efetivo de encerramento da reunião.');
  const pendencias = mensagens.map(mensagem => ({ destino: 'mesa', mensagem }));
  if (minuta && !minuta.redator_ata) pendencias.push({ destino: 'redator-ata', mensagem: 'Selecione o redator da ata.' });
  return pendencias;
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
