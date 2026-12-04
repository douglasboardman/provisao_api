ALTER TABLE "resolucao" ADD COLUMN "referencia_texto_id" UUID;

CREATE UNIQUE INDEX "resolucao_referencia_texto_key"
  ON "resolucao" ("versao_id", "referencia_texto_id");
