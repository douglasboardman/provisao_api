BEGIN;

LOCK TABLE contexto_secretaria IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE modelo_reuniao ADD COLUMN arquivado boolean NOT NULL DEFAULT false;
ALTER TABLE reuniao DROP CONSTRAINT reuniao_modalidade_valida,
  ADD CONSTRAINT reuniao_modalidade_valida CHECK (modalidade IN ('AGO', 'AGE', 'ORDINARIA', 'EXTRAORDINARIA', 'REGULAR', 'ESPECIAL'));

-- Conservar os IDs e as configurações antigas para as reuniões que já os referenciam.
UPDATE modelo_reuniao m SET arquivado = true, revisao = m.revisao + 1
FROM contexto_secretaria c JOIN orgao_interno o ON o.id = c.orgao_id AND o.igreja_id = c.igreja_id
WHERE m.contexto_id = c.id AND m.igreja_id = c.igreja_id AND o.tipo = 'CONSELHO'
  AND (m.finalidade ~ '^(Assuntos eclesiásticos|Assuntos administrativos|Assuntos eclesiásticos e administrativos|Administração civil) \((ordinária|extraordinária)\)$'
    OR m.finalidade IN ('Instrução processual', 'Julgamento',
      'Outros assuntos eclesiásticos, administrativos, processuais, sobre mandato de oficiais e exonerações'));

-- Manter as configurações locais de quórum, periodicidade e observações.
UPDATE modelo_reuniao m SET configuracao = m.configuracao || jsonb_build_object(
    'tipo', CASE WHEN m.configuracao->>'natureza' = 'Judicial' THEN 'Especial' ELSE 'Regular ou Periódica' END,
    'natureza', CASE WHEN m.configuracao->>'natureza' IN ('Administrativa','Eclesiástica')
      THEN 'Eclesiástica/Administrativa' ELSE m.configuracao->>'natureza' END),
  revisao = m.revisao + 1
FROM contexto_secretaria c JOIN orgao_interno o ON o.id = c.orgao_id AND o.igreja_id = c.igreja_id
WHERE m.contexto_id = c.id AND m.igreja_id = c.igreja_id AND o.tipo = 'CONSELHO' AND NOT m.arquivado;

CREATE FUNCTION instalar_modelos_conselho(ctx contexto_secretaria) RETURNS void LANGUAGE sql AS $$
  INSERT INTO modelo_reuniao (contexto_id, igreja_id, finalidade, configuracao)
  SELECT ctx.id, ctx.igreja_id, m.finalidade, jsonb_build_object(
    'tipo', CASE WHEN m.natureza = 'Judicial' THEN 'Especial' ELSE 'Regular ou Periódica' END,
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
    ('Tribunal eclesiástico', 'Judicial', 'Composição do Conselho', 'Tribunal eclesiástico',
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

-- A criação de igreja instala os órgãos e dispara este gatilho para cada contexto.
CREATE OR REPLACE FUNCTION novos_modelos_reuniao() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM orgao_interno WHERE id = NEW.orgao_id AND igreja_id = NEW.igreja_id AND tipo = 'CONSELHO') THEN
    PERFORM instalar_modelos_conselho(NEW);
  ELSE
    PERFORM instalar_modelos_reuniao(NEW);
    PERFORM instalar_modelos_reuniao_assuntos_diversos(NEW);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER novos_modelos_reuniao_assuntos_diversos ON contexto_secretaria;

COMMIT;
