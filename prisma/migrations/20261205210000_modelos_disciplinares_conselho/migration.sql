BEGIN;

LOCK TABLE contexto_secretaria, modelo_reuniao, reuniao IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE reuniao DROP CONSTRAINT reuniao_modalidade_valida;

CREATE FUNCTION pg_temp.renomear_classificacao(config jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT config
    || CASE WHEN config->>'tipo' = 'Especial' THEN '{"tipo":"Excepcional"}'::jsonb ELSE '{}'::jsonb END
    || CASE WHEN config->>'natureza' = 'Judicial' THEN '{"natureza":"Disciplinar"}'::jsonb ELSE '{}'::jsonb END;
$$;

UPDATE modelo_reuniao SET configuracao = pg_temp.renomear_classificacao(configuracao), revisao = revisao + 1
WHERE configuracao->>'tipo' = 'Especial' OR configuracao->>'natureza' = 'Judicial';

CREATE OR REPLACE FUNCTION instalar_modelos_conselho(ctx contexto_secretaria) RETURNS void LANGUAGE sql AS $$
  INSERT INTO modelo_reuniao (contexto_id, igreja_id, finalidade, configuracao)
  SELECT ctx.id, ctx.igreja_id, m.finalidade, jsonb_build_object(
    'tipo', CASE WHEN m.natureza = 'Disciplinar' THEN 'Excepcional' ELSE 'Regular ou Periódica' END,
    'natureza', m.natureza, 'obrigatoria', false, 'periodicidade', 'Conforme a necessidade',
    'referencia', 'Integrantes do órgão/unidade', 'orgaos_participantes', '[]'::jsonb,
    'primeira', m.primeira, 'segunda', 'Não prevista', 'antecedencia_dias', NULL,
    'intervalo_minutos', NULL, 'minimo_anual', NULL, 'colegiado', m.colegiado,
    'fundamentacao', m.fundamentacao, 'observacao', m.observacao)
  FROM (VALUES
    ('Tratativas administrativas e eclesiásticas', 'Eclesiástica/Administrativa', 'Por matéria', 'Conselho',
      'CI/IPB, arts. 76 e 77.', 'Conferir a maioria dos membros para deliberar sobre cada assunto administrativo.'),
    ('Tratativas administrativas, eclesiásticas e eleitorais', 'Mista', 'Por matéria', 'Conselho',
      'CI/IPB, arts. 76 e 77.', 'Conferir o quórum aplicável a cada matéria e os requisitos da eleição.'),
    ('Eleição de cargos internos', 'Eleitoral', 'Composição do Conselho', 'Conselho',
      'CI/IPB, arts. 76 e 84.', 'Conferir os requisitos do cargo em eleição.'),
    ('Tratativas administrativas, eclesiásticas e disciplinares', 'Mista', 'Por matéria', 'Conselho',
      'CI/IPB, arts. 76 e 77. Código de Disciplina da IPB.', 'Conferir o quórum aplicável a cada matéria da pauta.'),
    ('Tratativas de ordem disciplinar', 'Disciplinar', 'Composição do Conselho', 'Conselho',
      'CI/IPB, art. 76. Código de Disciplina da IPB.', 'Conferir a composição do Conselho e os impedimentos aplicáveis.'),
    ('Tribunal eclesiástico', 'Disciplinar', 'Composição do Conselho', 'Tribunal eclesiástico',
      'CI/IPB, art. 76. Código de Disciplina, arts. 18, 19 e 27.', 'Conferir os impedimentos e as suspeições dos julgadores.')
  ) m(finalidade, natureza, primeira, colegiado, fundamentacao, observacao)
  ON CONFLICT (contexto_id, finalidade) DO UPDATE SET
    configuracao = modelo_reuniao.configuracao || jsonb_build_object(
      'tipo', EXCLUDED.configuracao->>'tipo', 'natureza', EXCLUDED.configuracao->>'natureza'),
    revisao = modelo_reuniao.revisao + 1
  WHERE modelo_reuniao.configuracao->>'tipo' IS DISTINCT FROM EXCLUDED.configuracao->>'tipo'
     OR modelo_reuniao.configuracao->>'natureza' IS DISTINCT FROM EXCLUDED.configuracao->>'natureza';
$$;

SELECT instalar_modelos_conselho(c)
FROM contexto_secretaria c JOIN orgao_interno o ON o.id = c.orgao_id AND o.igreja_id = c.igreja_id
WHERE o.tipo = 'CONSELHO';

-- Preservar as demais propriedades do retrato histórico, inclusive em modelos personalizados.
WITH retratos AS (
  SELECT r.id, r.dados,
    CASE WHEN r.modalidade = 'ESPECIAL' THEN 'EXCEPCIONAL' ELSE r.modalidade END AS modalidade,
    r.dados->'modelo_reuniao' AS retrato, m.id AS modelo_id, m.configuracao, m.revisao AS revisao_modelo
  FROM reuniao r LEFT JOIN modelo_reuniao m ON m.id = r.dados->>'modelo_reuniao_id'
    AND m.contexto_id = r.contexto_id AND m.igreja_id = r.igreja_id
  WHERE r.modalidade = 'ESPECIAL' OR r.dados->>'modalidade' = 'ESPECIAL'
    OR r.dados #>> '{modelo_reuniao,configuracao,tipo}' = 'Especial'
    OR r.dados #>> '{modelo_reuniao,configuracao,natureza}' = 'Judicial'
), atualizados AS (
  SELECT *, pg_temp.renomear_classificacao(retrato->'configuracao') AS config FROM retratos
)
UPDATE reuniao r SET modalidade = a.modalidade, revisao = r.revisao + 1,
  dados = a.dados || jsonb_build_object('modalidade', a.modalidade)
    || CASE WHEN a.config IS DISTINCT FROM a.retrato->'configuracao'
       THEN jsonb_build_object('modelo_reuniao', a.retrato || jsonb_build_object('configuracao', a.config)
         || CASE WHEN a.config = a.configuracao AND (a.retrato->>'revisao')::int = a.revisao_modelo - 1
            THEN jsonb_build_object('revisao',a.revisao_modelo) ELSE '{}'::jsonb END)
       ELSE '{}'::jsonb END
FROM atualizados a WHERE r.id = a.id;

ALTER TABLE reuniao ADD CONSTRAINT reuniao_modalidade_valida CHECK
  (modalidade IN ('AGO','AGE','ORDINARIA','EXTRAORDINARIA','REGULAR','EXCEPCIONAL'));
COMMIT;
