ALTER TABLE documento ADD COLUMN excluido_em TIMESTAMP(3);
ALTER TABLE documento ADD CONSTRAINT documento_excluido_minuta CHECK
  (excluido_em IS NULL OR (estado = 'CANCELADO' AND versao_atual = 1 AND encaminhado_em IS NULL));

CREATE TABLE sessao_editor_documento (
  documento_id TEXT NOT NULL REFERENCES documento(id) ON DELETE CASCADE,
  operador TEXT NOT NULL,
  aba UUID NOT NULL,
  expira_em TIMESTAMPTZ(3) NOT NULL,
  PRIMARY KEY (documento_id, operador, aba)
);
