BEGIN;

LOCK TABLE "tema_deliberacao", "tema_resolucao" IN ACCESS EXCLUSIVE MODE;

-- Guarda eventuais classificações anteriores fora do esquema usado pela aplicação.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM "tema_deliberacao") THEN
        CREATE SCHEMA IF NOT EXISTS "arquivo_provisao";
        CREATE TABLE "arquivo_provisao"."tema_deliberacao_20261205" AS TABLE "public"."tema_deliberacao";
        CREATE TABLE "arquivo_provisao"."tema_resolucao_20261205" AS TABLE "public"."tema_resolucao";
    END IF;
END $$;

DROP TABLE "tema_resolucao";
DROP TABLE "tema_deliberacao";

COMMIT;
