-- Retorno da medição de 15/12/2026 (kit, conta Dr Natiele).
-- Idempotente e só corrige o que ainda está errado: o start.sh reaplica a cada boot,
-- e uma edição posterior do admin pela tela não pode ser desfeita aqui.

-- 1) GPT-6: a OpenAI só aceita ferramentas + reasoning_effort pela API Responses
--    ("Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions").
UPDATE "modelos_ia"
   SET "raciocinio_com_ferramentas" = 'responses'
 WHERE "model" IN ('gpt-6-luna', 'gpt-6.1-terra')
   AND "raciocinio_com_ferramentas" = 'chat';

-- 2) gpt-5.4-nano estava sem preço (custo null no relatório). Página de preços da OpenAI:
--    US$ 0,20 entrada / 0,02 entrada em cache / 1,25 saída por 1M tokens.
UPDATE "modelos_ia"
   SET "preco_entrada" = 0.2, "preco_entrada_cache" = 0.02, "preco_saida" = 1.25
 WHERE "model" = 'gpt-5.4-nano'
   AND "preco_entrada" IS NULL;
