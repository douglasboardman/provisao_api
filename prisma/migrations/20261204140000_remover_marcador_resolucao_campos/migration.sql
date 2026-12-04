BEGIN;

-- Inclui versões encerradas. O bloqueio conserva a proteção contra gravações
-- concorrentes durante a remoção do marcador do contrato de edição.
LOCK TABLE documento_versao IN ACCESS EXCLUSIVE MODE;
ALTER TABLE documento_versao DISABLE TRIGGER e04_preservar_versao;
UPDATE documento_versao
   SET conteudo = conteudo - 'regra_resolucao'
 WHERE jsonb_typeof(conteudo) = 'object' AND conteudo ? 'regra_resolucao';
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE documento_versao ENABLE TRIGGER e04_preservar_versao;

COMMIT;
