BEGIN;
ALTER TABLE trabalho_renderizacao ADD COLUMN chave_fonte varchar(72) NOT NULL DEFAULT '';
ALTER TABLE trabalho_renderizacao ADD CONSTRAINT trabalho_renderizacao_chave_fonte_check CHECK (
  chave_fonte = '' OR (finalidade = 'RASCUNHO' AND fonte #>> '{impressao,sha256}' IS NOT NULL
    AND chave_fonte = concat(fonte #>> '{impressao,regra}', ':', fonte #>> '{impressao,sha256}'))
);
CREATE UNIQUE INDEX trabalho_renderizacao_revisao_fonte_key ON trabalho_renderizacao (versao_id, revisao_documento, chave_fonte);
DROP INDEX trabalho_renderizacao_versao_id_revisao_documento_key;
COMMIT;
