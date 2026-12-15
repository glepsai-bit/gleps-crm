-- 0077 — TABELA DE CAPACIDADES POR MODELO (E1.2).
--
-- Os parâmetros da chamada ao modelo (temperature, max_tokens x
-- max_completion_tokens, reasoning_effort) e o preço saem desta tabela, não do
-- prefixo do nome. Modelo novo da OpenAI = uma linha (PUT /api/admin/modelos/:model),
-- sem deploy. Fora da tabela, o motor usa o padrão seguro de modelo de raciocínio.
--
-- preco_*: US$ por 1M de tokens; NULL = sem preço conhecido (custo vira null,
-- nunca 0). Carga inicial: Anexo A do backlog de 15/12/2026 + a tabela antiga
-- do chat.ts. ON CONFLICT DO NOTHING: edição feita pelo super admin sobrevive
-- ao reboot (o start.sh reaplica as migrations recentes).

CREATE TABLE IF NOT EXISTS "modelos_ia" (
  "model"                      VARCHAR(120) NOT NULL,
  "provider"                   VARCHAR(20)  NOT NULL DEFAULT 'openai',
  "aceita_temperature"         BOOLEAN      NOT NULL DEFAULT false,
  "parametro_limite"           VARCHAR(30)  NOT NULL DEFAULT 'max_completion_tokens',
  "niveis_raciocinio"          TEXT[]       NOT NULL DEFAULT ARRAY[]::TEXT[],
  "raciocinio_com_ferramentas" VARCHAR(12)  NOT NULL DEFAULT 'responses',
  "aceita_verbosity"           BOOLEAN      NOT NULL DEFAULT false,
  "preco_entrada"              DECIMAL(10,4),
  "preco_entrada_cache"        DECIMAL(10,4),
  "preco_saida"                DECIMAL(10,4),
  "descontinua_em"             DATE,
  "atualizado_em"              TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT "modelos_ia_pkey" PRIMARY KEY ("model")
);

INSERT INTO "modelos_ia"
  ("model","provider","aceita_temperature","parametro_limite","niveis_raciocinio","raciocinio_com_ferramentas","aceita_verbosity","preco_entrada","preco_entrada_cache","preco_saida","descontinua_em")
VALUES
  -- OpenAI clássicos (sem raciocínio)
  ('gpt-4o-mini',  'openai', true, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, 0.15, 0.075, 0.6, DATE '2027-01-14'),
  ('gpt-4o',       'openai', true, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, 2.5, 1.25, 10, NULL),
  ('gpt-4.1',      'openai', true, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, 2, 0.5, 8, DATE '2027-01-14'),
  ('gpt-4.1-mini', 'openai', true, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, 0.4, 0.1, 1.6, DATE '2027-01-14'),
  ('gpt-4.1-nano', 'openai', true, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, 0.1, 0.025, 0.4, NULL),
  -- OpenAI raciocínio, Chat Completions aceita ferramentas + reasoning_effort
  ('gpt-5',            'openai', false, 'max_completion_tokens', ARRAY['minimal','low','medium','high'], 'chat', true, 1.25, 0.125, 10, NULL),
  ('gpt-5-mini',       'openai', false, 'max_completion_tokens', ARRAY['minimal','low','medium','high'], 'chat', true, 0.25, 0.025, 2, DATE '2026-12-11'),
  ('gpt-5-nano',       'openai', false, 'max_completion_tokens', ARRAY['minimal','low','medium','high'], 'chat', true, 0.05, 0.005, 0.4, NULL),
  ('gpt-5-chat-latest','openai', false, 'max_completion_tokens', ARRAY[]::TEXT[], 'nao', false, 1.25, 0.125, 10, NULL),
  ('gpt-5.1',          'openai', false, 'max_completion_tokens', ARRAY['none','low','medium','high'], 'chat', true, 1.25, 0.125, 10, DATE '2027-04-01'),
  ('gpt-5.2',          'openai', false, 'max_completion_tokens', ARRAY['none','low','medium','high','xhigh'], 'chat', true, 1.75, 0.175, 14, NULL),
  ('o3',               'openai', false, 'max_completion_tokens', ARRAY['low','medium','high'], 'chat', false, 2, 0.5, 8, NULL),
  ('o3-mini',          'openai', false, 'max_completion_tokens', ARRAY['low','medium','high'], 'chat', false, 1.1, 0.55, 4.4, NULL),
  ('o4-mini',          'openai', false, 'max_completion_tokens', ARRAY['low','medium','high'], 'chat', false, 1.1, 0.275, 4.4, NULL),
  -- OpenAI: ferramentas com raciocínio só pela API Responses (Chat Completions recusa; 'none' passa)
  ('gpt-5.4-mini',     'openai', false, 'max_completion_tokens', ARRAY['none','low','medium','high','xhigh'], 'responses', true, 0.75, 0.075, 4.5, NULL),
  ('gpt-5.4-nano',     'openai', false, 'max_completion_tokens', ARRAY['none','low','medium','high','xhigh'], 'responses', true, 0.2, 0.02, 1.25, DATE '2027-04-01'),
  -- Família GPT-6 (ferramentas + raciocínio só pela Responses; no Chat Completions só com 'none')
  ('gpt-6-luna',       'openai', false, 'max_completion_tokens', ARRAY['none','minimal','low','medium','high','xhigh','max'], 'responses', true, 0.1, 0.01, 0.5, NULL),
  ('gpt-6.1-terra',    'openai', false, 'max_completion_tokens', ARRAY['none','minimal','low','medium','high','xhigh','max'], 'responses', true, 1, 0.05, 5, NULL),
  -- Anthropic (cache de leitura = 10% da entrada)
  ('claude-opus-5',     'anthropic', false, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, 5, 0.5, 25, NULL),
  ('claude-opus-4-8',   'anthropic', false, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, 5, 0.5, 25, NULL),
  ('claude-opus-4-7',   'anthropic', false, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, NULL, NULL, NULL, NULL),
  ('claude-sonnet-5',   'anthropic', false, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, 3, 0.3, 15, NULL),
  ('claude-fable-5',    'anthropic', false, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, NULL, NULL, NULL, NULL),
  ('claude-mythos-5',   'anthropic', false, 'max_tokens', ARRAY[]::TEXT[], 'nao', false, NULL, NULL, NULL, NULL),
  ('claude-haiku-4-5',  'anthropic', true,  'max_tokens', ARRAY[]::TEXT[], 'nao', false, 1, 0.1, 5, NULL),
  ('claude-sonnet-4',   'anthropic', true,  'max_tokens', ARRAY[]::TEXT[], 'nao', false, 3, 0.3, 15, NULL),
  ('claude-opus-4',     'anthropic', true,  'max_tokens', ARRAY[]::TEXT[], 'nao', false, 15, 1.5, 75, NULL),
  ('claude-3-7-sonnet', 'anthropic', true,  'max_tokens', ARRAY[]::TEXT[], 'nao', false, 3, 0.3, 15, NULL),
  ('claude-3-5-sonnet', 'anthropic', true,  'max_tokens', ARRAY[]::TEXT[], 'nao', false, 3, 0.3, 15, NULL),
  ('claude-3-5-haiku',  'anthropic', true,  'max_tokens', ARRAY[]::TEXT[], 'nao', false, 0.8, 0.08, 4, NULL)
ON CONFLICT ("model") DO NOTHING;
