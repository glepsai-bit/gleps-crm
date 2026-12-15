-- 0081 — POLÍTICA DE ENVIO DO FOLLOW-UP POR CONTA (E7.4) e NOME DE EXIBIÇÃO
-- DO PROFISSIONAL (E7.3).
--
-- accounts.followup_politica: JSON com { janela:{inicio,fim,dias}, tetoDiario,
-- bloquearForaDe24h }. NULL = padrão (08:00–20:00 seg–sáb no fuso da conta,
-- 50 toques/dia, bloqueia fora da janela de 24 h). Validado no código
-- (flow/followup-politica.ts), não no banco.
--
-- agenda_profissionais.nome_exibicao: "Dra. Natiele". NULL = nome do usuário.
--
-- Idempotente: o start.sh reaplica as migrations recentes a cada boot.

ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "followup_politica" JSONB;
ALTER TABLE "agenda_profissionais" ADD COLUMN IF NOT EXISTS "nome_exibicao" VARCHAR(120);
