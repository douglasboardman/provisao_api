-- CreateTable
CREATE TABLE "modelo_cabecalho_rodape" (
    "id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "contexto_id" TEXT NOT NULL,
    "nome" VARCHAR(255) NOT NULL,
    "descricao" VARCHAR(1000) NOT NULL DEFAULT '',
    "revisao" INTEGER NOT NULL DEFAULT 1,
    "arquivado" BOOLEAN NOT NULL DEFAULT false,
    "criado_por_id" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "modelo_cabecalho_rodape_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "modelo_cabecalho_rodape_rascunho" (
    "modelo_id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "contexto_id" TEXT NOT NULL,
    "nome" VARCHAR(255) NOT NULL,
    "descricao" VARCHAR(1000) NOT NULL,
    "conteudo" JSONB NOT NULL,
    "definicoes" JSONB NOT NULL,
    "editado_por_id" TEXT NOT NULL,
    "atualizado_em" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "modelo_cabecalho_rodape_rascunho_pkey" PRIMARY KEY ("modelo_id")
);

-- CreateTable
CREATE TABLE "modelo_cabecalho_rodape_versao" (
    "id" TEXT NOT NULL,
    "modelo_id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "contexto_id" TEXT NOT NULL,
    "numero" INTEGER NOT NULL,
    "nome" VARCHAR(255) NOT NULL,
    "descricao" VARCHAR(1000) NOT NULL,
    "conteudo" JSONB NOT NULL,
    "definicoes" JSONB NOT NULL,
    "criado_por_id" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "modelo_cabecalho_rodape_versao_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compartilhamento_cabecalho_rodape" (
    "modelo_id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "contexto_origem_id" TEXT NOT NULL,
    "contexto_id" TEXT NOT NULL,

    CONSTRAINT "compartilhamento_cabecalho_rodape_pkey" PRIMARY KEY ("modelo_id","contexto_id")
);

-- CreateTable
CREATE TABLE "imagem_cabecalho_rodape_rascunho" (
    "modelo_id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "contexto_id" TEXT NOT NULL,
    "arquivo_id" TEXT NOT NULL,

    CONSTRAINT "imagem_cabecalho_rodape_rascunho_pkey" PRIMARY KEY ("modelo_id","arquivo_id")
);

-- CreateTable
CREATE TABLE "imagem_cabecalho_rodape_versao" (
    "versao_id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "contexto_id" TEXT NOT NULL,
    "arquivo_id" TEXT NOT NULL,

    CONSTRAINT "imagem_cabecalho_rodape_versao_pkey" PRIMARY KEY ("versao_id","arquivo_id")
);

-- CreateIndex
CREATE INDEX "modelo_cr_contexto_idx" ON "modelo_cabecalho_rodape"("igreja_id", "contexto_id", "arquivado");

-- CreateIndex
CREATE UNIQUE INDEX "modelo_cr_id_igreja_contexto_key" ON "modelo_cabecalho_rodape"("id", "igreja_id", "contexto_id");

-- CreateIndex
CREATE UNIQUE INDEX "rascunho_cr_igreja_contexto_key" ON "modelo_cabecalho_rodape_rascunho"("modelo_id", "igreja_id", "contexto_id");

-- CreateIndex
CREATE UNIQUE INDEX "versao_cr_igreja_contexto_key" ON "modelo_cabecalho_rodape_versao"("id", "igreja_id", "contexto_id");

-- CreateIndex
CREATE UNIQUE INDEX "versao_cr_numero_key" ON "modelo_cabecalho_rodape_versao"("modelo_id", "numero");

-- CreateIndex
CREATE INDEX "compartilhamento_cr_destino_idx" ON "compartilhamento_cabecalho_rodape"("igreja_id", "contexto_id");

-- AddForeignKey
ALTER TABLE "modelo_cabecalho_rodape" ADD CONSTRAINT "modelo_cabecalho_rodape_contexto_id_igreja_id_fkey" FOREIGN KEY ("contexto_id", "igreja_id") REFERENCES "contexto_secretaria"("id", "igreja_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "modelo_cabecalho_rodape" ADD CONSTRAINT "modelo_cabecalho_rodape_criado_por_id_igreja_id_fkey" FOREIGN KEY ("criado_por_id", "igreja_id") REFERENCES "usuarios"("id", "igreja_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "modelo_cabecalho_rodape_rascunho" ADD CONSTRAINT "rascunho_cr_modelo_fkey" FOREIGN KEY ("modelo_id", "igreja_id", "contexto_id") REFERENCES "modelo_cabecalho_rodape"("id", "igreja_id", "contexto_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "modelo_cabecalho_rodape_rascunho" ADD CONSTRAINT "rascunho_cr_autor_fkey" FOREIGN KEY ("editado_por_id", "igreja_id") REFERENCES "usuarios"("id", "igreja_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "modelo_cabecalho_rodape_versao" ADD CONSTRAINT "versao_cr_modelo_fkey" FOREIGN KEY ("modelo_id", "igreja_id", "contexto_id") REFERENCES "modelo_cabecalho_rodape"("id", "igreja_id", "contexto_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "modelo_cabecalho_rodape_versao" ADD CONSTRAINT "versao_cr_autor_fkey" FOREIGN KEY ("criado_por_id", "igreja_id") REFERENCES "usuarios"("id", "igreja_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "compartilhamento_cabecalho_rodape" ADD CONSTRAINT "compartilhamento_cr_modelo_fkey" FOREIGN KEY ("modelo_id", "igreja_id", "contexto_origem_id") REFERENCES "modelo_cabecalho_rodape"("id", "igreja_id", "contexto_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "compartilhamento_cabecalho_rodape" ADD CONSTRAINT "compartilhamento_cr_contexto_fkey" FOREIGN KEY ("contexto_id", "igreja_id") REFERENCES "contexto_secretaria"("id", "igreja_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "imagem_cabecalho_rodape_rascunho" ADD CONSTRAINT "imagem_cr_rascunho_fkey" FOREIGN KEY ("modelo_id", "igreja_id", "contexto_id") REFERENCES "modelo_cabecalho_rodape_rascunho"("modelo_id", "igreja_id", "contexto_id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "imagem_cabecalho_rodape_rascunho" ADD CONSTRAINT "imagem_cr_rascunho_arquivo_fkey" FOREIGN KEY ("arquivo_id", "igreja_id") REFERENCES "arquivo_privado"("id", "igreja_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "imagem_cabecalho_rodape_versao" ADD CONSTRAINT "imagem_cr_versao_fkey" FOREIGN KEY ("versao_id", "igreja_id", "contexto_id") REFERENCES "modelo_cabecalho_rodape_versao"("id", "igreja_id", "contexto_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "imagem_cabecalho_rodape_versao" ADD CONSTRAINT "imagem_cr_versao_arquivo_fkey" FOREIGN KEY ("arquivo_id", "igreja_id") REFERENCES "arquivo_privado"("id", "igreja_id") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Histórico publicado não pode ser reescrito nem apagado por caminhos alternativos.
CREATE FUNCTION cabecalho_rodape_imutavel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Versão publicada de cabeçalho e rodapé é imutável'; END;
$$;
CREATE TRIGGER versao_cr_imutavel BEFORE UPDATE OR DELETE ON modelo_cabecalho_rodape_versao
FOR EACH ROW EXECUTE FUNCTION cabecalho_rodape_imutavel();
CREATE TRIGGER imagem_cr_imutavel BEFORE UPDATE OR DELETE ON imagem_cabecalho_rodape_versao
FOR EACH ROW EXECUTE FUNCTION cabecalho_rodape_imutavel();
ALTER TABLE modelo_cabecalho_rodape ADD CONSTRAINT modelo_cr_revisao_positiva CHECK (revisao > 0);
ALTER TABLE modelo_cabecalho_rodape_versao ADD CONSTRAINT versao_cr_numero_positivo CHECK (numero > 0);
ALTER TABLE compartilhamento_cabecalho_rodape ADD CONSTRAINT compartilhamento_cr_outro_contexto CHECK (contexto_id <> contexto_origem_id);
