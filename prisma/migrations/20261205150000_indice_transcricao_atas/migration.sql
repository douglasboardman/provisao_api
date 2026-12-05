CREATE INDEX "documento_versao_busca_teor_congelado_idx"
  ON "documento_versao" USING GIN (
    to_tsvector('public.provisao_portugues'::regconfig, coalesce(conteudo->>'teor', ''))
  )
  WHERE congelado_em IS NOT NULL AND btrim(coalesce(conteudo->>'teor', '')) <> '';
