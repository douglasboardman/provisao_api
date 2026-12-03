import { locaisDaReuniao } from './local-reuniao';

describe('locais de reuniões históricas', () => {
  const base = { local_cadastrado: null, local_id: null, local_retrato: null,
    local_efetivo_id: null, local_efetivo_retrato: null };

  it('mantém o texto livre previsto e aguarda a declaração da sessão', () => {
    const locais = locaisDaReuniao({ ...base, dados: { situacao: 'AGENDADA', local: 'Salão cedido' } });
    expect(locais.local_previsto).toEqual({ nome: 'Salão cedido', origem: 'texto_previsto', registro_id: null, endereco: null });
    expect(locais.local_da_sessao).toBeNull();
  });

  it('usa apenas o endereço que corresponde ao local registrado na abertura antiga', () => {
    const local_retrato = { descritivo: 'Templo', endereco_numero: '12' };
    const realizado = (local: string) => locaisDaReuniao({ ...base, local_retrato, local_id: 'templo',
      dados: { local, inicio: '2020-01-02T19:00:00Z' } }).local_da_sessao;
    expect(realizado('Templo')).toEqual({ nome: 'Templo', origem: 'registro_historico', registro_id: 'templo', endereco: local_retrato });
    expect(realizado('Remota')).toEqual({ nome: 'Remota', origem: 'registro_historico', registro_id: null, endereco: null });
  });
});
