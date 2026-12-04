BEGIN;

LOCK TABLE igreja IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO origem_campo_secretaria (chave, cadastro, propriedade, transformacao) VALUES
  ('data_reuniao_por_extenso', 'reuniao', 'data', 'por_extenso'),
  ('data_encerramento_reuniao_por_extenso', 'reuniao', 'fim', 'data_local_por_extenso');

CREATE FUNCTION instalar_campos_datas_reuniao_por_extenso(destino text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO campo_secretaria (id, igreja_id, codigo, nome, tipo, multiplo, origem)
  SELECT gen_random_uuid()::text, destino,
    CASE WHEN NOT EXISTS (
      SELECT 1 FROM campo_secretaria WHERE igreja_id = destino AND codigo = upper(c.chave)
    ) THEN upper(c.chave) END,
    c.nome, 'texto', false, c.chave
  FROM (VALUES
    ('data_reuniao_por_extenso', 'Data da reunião por extenso'),
    ('data_encerramento_reuniao_por_extenso', 'Data efetiva de encerramento da reunião por extenso')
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
  RETURN NEW;
END $$;

SELECT instalar_campos_datas_reuniao_por_extenso(id) FROM igreja;

COMMIT;
