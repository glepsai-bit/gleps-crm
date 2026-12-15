-- 0078 — ALERTAS DE MODELO (backlog E1.5): o agente com fluxo no ar cujo modelo
-- sai em breve ou já não responde.
--
-- Uma linha por agente (PK = agent_id): o job diário (modelos-alerta.service)
-- reescreve a linha a cada rodada e apaga quando o alerta some. `situacao`:
-- 'sai_em_breve' (<= 30 dias da data anunciada) | 'indisponivel'. `data` é a
-- data de descontinuação (NULL quando o provedor simplesmente não lista mais).
--
-- Idempotente: o start.sh reaplica as migrations recentes a cada boot.

CREATE TABLE IF NOT EXISTS "alertas_modelo" (
  "agent_id"     UUID         NOT NULL,
  "account_id"   UUID         NOT NULL,
  "model"        VARCHAR(80)  NOT NULL,
  "situacao"     VARCHAR(20)  NOT NULL,
  "data"         DATE,
  "detectado_em" TIMESTAMPTZ  NOT NULL DEFAULT now(),
  "atualizado_em" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "alertas_modelo_pkey" PRIMARY KEY ("agent_id"),
  CONSTRAINT "alertas_modelo_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "ai_agents"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "alertas_modelo_account_id_idx" ON "alertas_modelo"("account_id");
