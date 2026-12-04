BEGIN;

LOCK TABLE igreja IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO origem_campo_secretaria (chave, cadastro, propriedade) VALUES
  ('local_previsto_reuniao', 'reuniao', 'local_previsto'),
  ('modalidade_reuniao', 'reuniao', 'formato');

CREATE FUNCTION instalar_campos_local_previsto_modalidade(destino text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO campo_secretaria (id, igreja_id, codigo, nome, tipo, multiplo, origem)
  SELECT gen_random_uuid()::text, destino,
    CASE WHEN NOT EXISTS (
      SELECT 1 FROM campo_secretaria WHERE igreja_id = destino AND codigo = upper(c.chave)
    ) THEN upper(c.chave) END,
    c.nome, 'texto', false, c.chave
  FROM (VALUES
    ('local_previsto_reuniao', 'Local previsto da reunião'),
    ('modalidade_reuniao', 'Modalidade da reunião')
  ) AS c(chave, nome)
$$;

CREATE OR REPLACE FUNCTION instalar_origens_nova_igreja() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM instalar_campos_convocacao(NEW.id);
  PERFORM instalar_campo_secretario_livro(NEW.id);
  PERFORM instalar_campo_deliberacoes(NEW.id);
  PERFORM instalar_campos_contexto(NEW.id);
  PERFORM instalar_campo_data_encerramento(NEW.id);
  PERFORM instalar_campos_datas_reuniao_por_extenso(NEW.id);
  PERFORM instalar_campos_local_previsto_modalidade(NEW.id);
  RETURN NEW;
END $$;

SELECT instalar_campos_local_previsto_modalidade(id) FROM igreja;

COMMIT;
