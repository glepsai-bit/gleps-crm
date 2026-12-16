-- PLT-02 (spec 15/12/2026 rev. 2): a reserva segura o horário por 30 min (o prazo do contrato), não 5.
--
-- start.sh roda este arquivo em TODO boot. A troca 5 -> 30 das contas que estão no padrão antigo
-- precisa acontecer UMA vez só: depois dela, o admin que escolher 5 na tela da agenda continua com 5.
-- A marca de "já rodou" é o comentário da coluna.
DO $$
BEGIN
  IF COALESCE(col_description('"agenda_configuracao"'::regclass,
       (SELECT attnum FROM pg_attribute WHERE attrelid = '"agenda_configuracao"'::regclass AND attname = 'hold_minutos')), '')
     NOT LIKE '%[plt02]%' THEN
    UPDATE "agenda_configuracao" SET "hold_minutos" = 30 WHERE "hold_minutos" = 5;
    ALTER TABLE "agenda_configuracao" ALTER COLUMN "hold_minutos" SET DEFAULT 30;
    COMMENT ON COLUMN "agenda_configuracao"."hold_minutos" IS 'Minutos que a reserva segura o horário. [plt02]';
  END IF;
END $$;
