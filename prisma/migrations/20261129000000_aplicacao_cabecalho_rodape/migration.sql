-- CreateTable
CREATE TABLE "aplicacao_cabecalho_rodape" (
    "modelo_id" TEXT NOT NULL,
    "aplicacao_id" TEXT NOT NULL,
    "igreja_id" TEXT NOT NULL,
    "contexto_id" TEXT NOT NULL,
    "versao_id" TEXT NOT NULL,
    "contexto_origem_id" TEXT NOT NULL,
    "criado_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "aplicacao_cabecalho_rodape_pkey" PRIMARY KEY ("modelo_id","aplicacao_id")
);

-- AddForeignKey
ALTER TABLE "aplicacao_cabecalho_rodape" ADD CONSTRAINT "aplicacao_cr_modelo_fkey" FOREIGN KEY ("modelo_id", "igreja_id", "contexto_id") REFERENCES "modelo_documento"("id", "igreja_id", "contexto_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "aplicacao_cabecalho_rodape" ADD CONSTRAINT "aplicacao_cr_versao_fkey" FOREIGN KEY ("versao_id", "igreja_id", "contexto_origem_id") REFERENCES "modelo_cabecalho_rodape_versao"("id", "igreja_id", "contexto_id") ON DELETE RESTRICT ON UPDATE RESTRICT;


CREATE TRIGGER aplicacao_cr_imutavel BEFORE UPDATE OR DELETE ON aplicacao_cabecalho_rodape
FOR EACH ROW EXECUTE FUNCTION cabecalho_rodape_imutavel();
