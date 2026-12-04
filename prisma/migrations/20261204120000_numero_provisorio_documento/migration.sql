ALTER TABLE documento ADD COLUMN numero_provisorio integer;
ALTER TABLE documento ADD CONSTRAINT numero_provisorio_positivo CHECK (numero_provisorio IS NULL OR (numero_provisorio > 0 AND numero IS NULL));
CREATE UNIQUE INDEX documento_numero_provisorio_key ON documento (igreja_id, contexto_id, tipo, numero_provisorio);
