ALTER TYPE "lancamentos_tipo_transacao" ADD VALUE 'TRANSFERENCIA';

CREATE TABLE "comprovante_lancamento" (
    "id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "nome" VARCHAR(255) NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "comprovante_lancamento_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "comprovante_lancamento_arquivo_fkey" FOREIGN KEY ("id", "igreja_id")
        REFERENCES "arquivo_privado" ("id", "igreja_id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX "comprovante_lancamento_id_igreja_key" ON "comprovante_lancamento" ("id", "igreja_id");
CREATE UNIQUE INDEX "comprovante_lancamento_igreja_sha_key" ON "comprovante_lancamento" ("igreja_id", "sha256");
CREATE INDEX "comprovante_lancamento_acervo_idx" ON "comprovante_lancamento" ("igreja_id", "created_at", "id");

ALTER TABLE "lancamentos"
    ADD COLUMN "conta_destino_id" TEXT,
    ADD COLUMN "comprovante_id" TEXT,
    ADD CONSTRAINT "lancamentos_conta_destino_fkey" FOREIGN KEY ("conta_destino_id", "igreja_id")
        REFERENCES "contas" ("id", "igreja_id") ON DELETE RESTRICT ON UPDATE NO ACTION,
    ADD CONSTRAINT "lancamentos_comprovante_fkey" FOREIGN KEY ("comprovante_id", "igreja_id")
        REFERENCES "comprovante_lancamento" ("id", "igreja_id") ON DELETE RESTRICT ON UPDATE NO ACTION,
    ADD CONSTRAINT "lancamentos_formato_transferencia_check" CHECK (
        CASE WHEN "tipo_transacao"::text = 'TRANSFERENCIA' THEN
            "conta_destino_id" IS NOT NULL AND "conta_destino_id" <> "conta_id"
            AND "receita_id" IS NULL AND "despesa_id" IS NULL AND "pessoa_id" IS NULL AND "acao_id" IS NULL
        ELSE "conta_destino_id" IS NULL END
    );

CREATE INDEX "lancamentos_conta_destino_idx" ON "lancamentos" ("conta_destino_id", "igreja_id");
CREATE INDEX "lancamentos_comprovante_idx" ON "lancamentos" ("comprovante_id", "igreja_id");
