BEGIN;

LOCK TABLE igreja IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO origem_campo_secretaria (chave, cadastro, propriedade, transformacao)
VALUES ('data_encerramento_reuniao', 'reuniao', 'fim', 'data_local');

CREATE FUNCTION instalar_campo_data_encerramento(destino text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO campo_secretaria (id, igreja_id, codigo, nome, tipo, multiplo, origem)
  SELECT gen_random_uuid()::text, destino,
    CASE WHEN NOT EXISTS (
      SELECT 1 FROM campo_secretaria WHERE igreja_id = destino AND codigo = 'DATA_ENCERRAMENTO_REUNIAO'
    ) THEN 'DATA_ENCERRAMENTO_REUNIAO' END,
    'Data efetiva de encerramento da reunião', 'data', false, 'data_encerramento_reuniao'
$$;

CREATE OR REPLACE FUNCTION instalar_origens_nova_igreja() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM instalar_campos_convocacao(NEW.id);
  PERFORM instalar_campo_secretario_livro(NEW.id);
  PERFORM instalar_campo_deliberacoes(NEW.id);
  PERFORM instalar_campos_contexto(NEW.id);
  PERFORM instalar_campo_data_encerramento(NEW.id);
  RETURN NEW;
END $$;

SELECT instalar_campo_data_encerramento(id) FROM igreja;

COMMIT;
