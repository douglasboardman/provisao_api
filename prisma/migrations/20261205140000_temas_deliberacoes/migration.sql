-- CreateTable
CREATE TABLE "tema_deliberacao" (
    "id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "nome" VARCHAR(120) NOT NULL,
    "nome_normalizado" VARCHAR(120) NOT NULL,
    "sinonimos" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "revisao" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "tema_deliberacao_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tema_resolucao" (
    "resolucao_id" TEXT NOT NULL,
    "tema_id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "contexto_id" TEXT NOT NULL,
    "versao_id" TEXT NOT NULL,
    "atribuido_por_id" TEXT NOT NULL,
    "atribuido_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tema_resolucao_pkey" PRIMARY KEY ("resolucao_id","tema_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tema_deliberacao_id_igreja_id_key" ON "tema_deliberacao"("id", "igreja_id");

-- CreateIndex
CREATE UNIQUE INDEX "tema_deliberacao_igreja_id_nome_normalizado_key" ON "tema_deliberacao"("igreja_id", "nome_normalizado");

-- CreateIndex
CREATE INDEX "tema_resolucao_igreja_id_tema_id_resolucao_id_idx" ON "tema_resolucao"("igreja_id", "tema_id", "resolucao_id");

-- AddForeignKey
ALTER TABLE "tema_deliberacao" ADD CONSTRAINT "tema_deliberacao_igreja_id_fkey" FOREIGN KEY ("igreja_id") REFERENCES "igreja"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "tema_resolucao" ADD CONSTRAINT "tema_resolucao_resolucao_id_igreja_id_contexto_id_versao_i_fkey" FOREIGN KEY ("resolucao_id", "igreja_id", "contexto_id", "versao_id") REFERENCES "resolucao"("id", "igreja_id", "contexto_id", "versao_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "tema_resolucao" ADD CONSTRAINT "tema_resolucao_tema_id_igreja_id_fkey" FOREIGN KEY ("tema_id", "igreja_id") REFERENCES "tema_deliberacao"("id", "igreja_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "tema_resolucao" ADD CONSTRAINT "tema_resolucao_atribuido_por_id_igreja_id_fkey" FOREIGN KEY ("atribuido_por_id", "igreja_id") REFERENCES "usuarios"("id", "igreja_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

