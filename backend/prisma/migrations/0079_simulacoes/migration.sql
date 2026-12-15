-- 0079 — SIMULAÇÕES ASSÍNCRONAS (E6.1): job da bateria do simulador.
--
-- POST /admin/provisionar/agente/:id/simular com { assincrono: true } grava uma
-- linha aqui e devolve o jobId na hora; o worker em processo roda uma simulação
-- por vez por conta e atualiza `feitas`/`status`. O relatório fica no banco
-- (jsonb) por pelo menos 7 dias (limpeza a partir de 14).
--
-- Idempotente: o start.sh reaplica as migrations recentes a cada boot.

CREATE TABLE IF NOT EXISTS "simulacoes" (
  "id"            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "account_id"    UUID NOT NULL,
  "agent_id"      UUID NOT NULL,
  "status"        VARCHAR(12) NOT NULL DEFAULT 'na_fila',
  "feitas"        INTEGER NOT NULL DEFAULT 0,
  "total"         INTEGER NOT NULL DEFAULT 0,
  "conversas"     JSONB NOT NULL,
  "max_turnos"    INTEGER NOT NULL DEFAULT 12,
  "relatorio"     JSONB,
  "erro"          TEXT,
  "criado_por"    UUID,
  "created_at"    TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at"    TIMESTAMPTZ NOT NULL DEFAULT now(),
  "terminado_em"  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS "simulacoes_account_id_status_idx" ON "simulacoes" ("account_id", "status");
CREATE INDEX IF NOT EXISTS "simulacoes_agent_id_idx" ON "simulacoes" ("agent_id");
CREATE INDEX IF NOT EXISTS "simulacoes_created_at_idx" ON "simulacoes" ("created_at");
