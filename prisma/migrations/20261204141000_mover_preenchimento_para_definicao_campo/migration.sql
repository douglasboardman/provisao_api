BEGIN;

CREATE FUNCTION pg_temp.limpar_marcador_preenchimento(valor jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
  CASE jsonb_typeof(valor)
    WHEN 'array' THEN
      RETURN (SELECT coalesce(jsonb_agg(pg_temp.limpar_marcador_preenchimento(item) ORDER BY ordem), '[]'::jsonb)
              FROM jsonb_array_elements(valor) WITH ORDINALITY AS elementos(item, ordem));
    WHEN 'object' THEN
      RETURN (SELECT coalesce(jsonb_object_agg(chave, pg_temp.limpar_marcador_preenchimento(item)), '{}'::jsonb)
              FROM jsonb_each(valor) AS propriedades(chave, item)
              WHERE chave <> 'preenchimento_manual' OR valor->>'tipo' IS DISTINCT FROM 'campo');
    ELSE
      RETURN valor;
  END CASE;
END;
$$;

CREATE FUNCTION pg_temp.mover_preenchimento(config jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  id_campo text;
BEGIN
  FOR id_campo IN
    SELECT DISTINCT ocorrencia->>'campo_id'
    FROM jsonb_path_query(config->'composicao_padrao',
      'strict $.** ? (@.type() == "object")') AS ocorrencia
    WHERE ocorrencia->>'tipo' = 'campo' AND ocorrencia->'preenchimento_manual' = 'true'::jsonb
  LOOP
    -- Campos exclusivos já são editáveis. Nas listas, a seleção vem do comparecimento.
    IF config #>> ARRAY['definicoes', id_campo, 'origem'] = 'manual'
       AND config #> ARRAY['definicoes', id_campo, 'manual_do_modelo'] IS DISTINCT FROM 'true'::jsonb
       AND NOT coalesce((config->'listas_comparecentes') @> jsonb_build_array(jsonb_build_object('id', id_campo)), false)
    THEN
      config := jsonb_set(config, ARRAY['definicoes', id_campo, 'preenchimento_manual'], 'true'::jsonb);
    END IF;
  END LOOP;
  RETURN jsonb_set(config, '{composicao_padrao}', pg_temp.limpar_marcador_preenchimento(config->'composicao_padrao'));
END;
$$;

LOCK TABLE modelo_documento_versao, modelo_documento_rascunho, documento_versao IN ACCESS EXCLUSIVE MODE;
ALTER TABLE modelo_documento_versao DISABLE TRIGGER e04_modelo_imutavel;
ALTER TABLE documento_versao DISABLE TRIGGER e04_preservar_versao;

UPDATE modelo_documento_versao
SET configuracao = pg_temp.mover_preenchimento(configuracao)
WHERE configuracao->'composicao_padrao' <> pg_temp.limpar_marcador_preenchimento(configuracao->'composicao_padrao');

UPDATE modelo_documento_rascunho
SET configuracao = pg_temp.mover_preenchimento(configuracao)
WHERE configuracao->'composicao_padrao' <> pg_temp.limpar_marcador_preenchimento(configuracao->'composicao_padrao');

UPDATE documento_versao
SET conteudo = jsonb_set(conteudo, '{composicao}', pg_temp.limpar_marcador_preenchimento(conteudo->'composicao'))
WHERE conteudo->'composicao' <> pg_temp.limpar_marcador_preenchimento(conteudo->'composicao');

SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE modelo_documento_versao ENABLE TRIGGER e04_modelo_imutavel;
ALTER TABLE documento_versao ENABLE TRIGGER e04_preservar_versao;

COMMIT;
