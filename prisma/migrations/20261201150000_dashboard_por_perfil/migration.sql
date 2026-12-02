BEGIN;
CREATE TYPE modelo_dashboard AS ENUM ('padrao', 'pastoral', 'financeiro', 'institucional');
ALTER TABLE modelo_atribuicoes ADD COLUMN dashboard modelo_dashboard NOT NULL DEFAULT 'padrao';

-- Configuração inicial dos perfis institucionais já cadastrados.
UPDATE modelo_atribuicoes SET dashboard = 'institucional' WHERE nome_normalizado IN ('secretário conselho', 'secretário do conselho');
UPDATE modelo_atribuicoes SET dashboard = 'pastoral' WHERE nome_normalizado IN ('presidente da igreja', 'vice-presidente conselho', 'vice-presidente da igreja', 'pastor auxiliar');
UPDATE modelo_atribuicoes SET dashboard = 'financeiro' WHERE nome_normalizado IN ('tesoureiro conselho', 'tesoureiro do conselho');
COMMIT;
