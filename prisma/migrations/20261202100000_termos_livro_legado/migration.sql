ALTER TABLE livro_atas DROP CONSTRAINT livro_formalizacao_check;
ALTER TABLE livro_atas ADD CONSTRAINT livro_formalizacao_check CHECK (
  (modalidade = 'FISICO_DIGITALIZADO' AND estado = 'ENCERRADO'
    AND aberto_em IS NULL AND encerrado_em IS NULL AND manifesto IS NULL AND manifesto_sha256 IS NULL)
  OR
  (modalidade <> 'FISICO_DIGITALIZADO' AND data_historica IS NULL AND arquivo_historico_id IS NULL
    AND (aberto_em IS NULL) = (estado = 'EM_PREPARACAO')
    AND (encerrado_em IS NOT NULL) = (estado = 'ENCERRADO')
    AND (manifesto IS NOT NULL) = (estado = 'ENCERRADO')
    AND (manifesto_sha256 IS NOT NULL) = (estado = 'ENCERRADO')
    AND (motivo_encerramento IS NOT NULL) = (estado IN ('EM_ENCERRAMENTO', 'ENCERRADO')))
);

CREATE TYPE termo_livro_legado_natureza AS ENUM ('ABERTURA', 'ENCERRAMENTO');
CREATE TABLE termo_livro_legado (
  livro_id TEXT NOT NULL,
  igreja_id TEXT NOT NULL,
  contexto_id TEXT NOT NULL,
  natureza termo_livro_legado_natureza NOT NULL,
  arquivo_id TEXT NOT NULL,
  data_original DATE,
  teor TEXT NOT NULL CHECK (length(btrim(teor)) BETWEEN 1 AND 200000),
  assinante VARCHAR(255) NOT NULL CHECK (length(btrim(assinante)) > 0),
  cargo_assinante VARCHAR(255),
  observacoes VARCHAR(1000),
  criado_em TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT termo_livro_legado_pkey PRIMARY KEY (livro_id, natureza),
  CONSTRAINT termo_livro_legado_livro_id_igreja_id_contexto_id_fkey
    FOREIGN KEY (livro_id, igreja_id, contexto_id) REFERENCES livro_atas (id, igreja_id, contexto_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT termo_livro_legado_arquivo_id_igreja_id_fkey
    FOREIGN KEY (arquivo_id, igreja_id) REFERENCES arquivo_privado (id, igreja_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX termo_livro_legado_arquivo_id_igreja_id_key ON termo_livro_legado (arquivo_id, igreja_id);

CREATE FUNCTION proteger_termo_livro_legado() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'O termo legado pertence ao acervo histórico' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM livro_atas
    WHERE (id, igreja_id, contexto_id) = (NEW.livro_id, NEW.igreja_id, NEW.contexto_id)
      AND modalidade = 'FISICO_DIGITALIZADO'
  ) THEN
    RAISE EXCEPTION 'Termo legado exige livro físico digitalizado' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER proteger_termo_livro_legado BEFORE INSERT OR UPDATE OR DELETE ON termo_livro_legado
  FOR EACH ROW EXECUTE FUNCTION proteger_termo_livro_legado();
