ALTER TABLE configuracao_fuso_igreja
  ADD COLUMN dias_transicao_mandato integer NOT NULL DEFAULT 60
  CONSTRAINT prazo_transicao_mandato_valido CHECK (dias_transicao_mandato IN (30, 60, 90, 120));
