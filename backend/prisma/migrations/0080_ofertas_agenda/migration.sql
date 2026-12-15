-- 0080 — OFERTA DE HORÁRIOS DA CONVERSA (E2.1): o que `consultar_horarios`
-- devolveu por último, para o bloco <estado> e para `reservar(opcao=N)`.
--
-- Uma linha por conversa: a consulta nova SUBSTITUI a anterior (upsert). Os
-- horários ficam na ordem em que foram numerados (1..N). `valida_ate` é o fim
-- do dia seguinte à consulta, no fuso da conta; horário que já passou sai da
-- oferta na leitura. Sem FK: a linha é pequena, e a conversa apagada leva a
-- oferta junto na limpeza por data.
--
-- Idempotente: o start.sh reaplica as migrations recentes a cada boot.

CREATE TABLE IF NOT EXISTS "ofertas_agenda" (
  "id"              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "account_id"      UUID NOT NULL,
  "conversation_id" UUID NOT NULL,
  "horarios"        JSONB NOT NULL,
  "consultado_em"   TIMESTAMPTZ NOT NULL,
  "valida_ate"      TIMESTAMPTZ NOT NULL,
  "created_at"      TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at"      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "ofertas_agenda_conversation_id_key" ON "ofertas_agenda" ("conversation_id");
CREATE INDEX IF NOT EXISTS "ofertas_agenda_account_id_idx" ON "ofertas_agenda" ("account_id");
CREATE INDEX IF NOT EXISTS "ofertas_agenda_updated_at_idx" ON "ofertas_agenda" ("updated_at");
