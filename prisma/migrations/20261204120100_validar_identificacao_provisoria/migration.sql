ALTER TABLE documento DROP CONSTRAINT documento_numero_check,
  ADD CONSTRAINT documento_numero_check CHECK (
    (identificacao_livro IS NULL AND (
      num_nonnulls(numero, numero_provisorio, ano, sigla) = 0 OR
      (num_nonnulls(coalesce(numero, numero_provisorio), ano, sigla) = 3
       AND coalesce(numero, numero_provisorio) > 0 AND ano BETWEEN 1 AND 9999)))
    OR (identificacao_livro IS NOT NULL AND tipo = 'ATA'
        AND coalesce(numero, numero_provisorio) IS NOT NULL AND coalesce(numero, numero_provisorio) > 0
        AND ano IS NULL AND sigla IS NULL)
  );
