/**
 * T-027 — regressões da camada de chat.
 *
 * Os três casos aqui foram achados numa revisão adversarial antes do primeiro
 * uso real, e todos quebravam SÓ no caminho Anthropic — o tipo de defeito que
 * só aparece na conta que escolheu Claude, dias depois.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const createMock = vi.hoisted(() => vi.fn());
const getAnthropicMock = vi.hoisted(() => vi.fn());
const getOpenAIMock = vi.hoisted(() => vi.fn());

vi.mock('./client-factory', () => ({
  getAnthropic: getAnthropicMock,
  getOpenAI: getOpenAIMock,
  resolveKey: vi.fn(),
}));

vi.mock('../../utils/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { chat, sanitizeSchemaForStrictOutput } from './chat';
import { capacidadesDe, custoDe, invalidarCacheDeCapacidades } from './capacidades';

const ACCOUNT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

const okResponse = (text = 'ok') => ({
  content: [{ type: 'text', text }],
  model: 'claude-haiku-4-5-20251001',
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 5 },
});

beforeEach(() => {
  vi.clearAllMocks();
  getAnthropicMock.mockResolvedValue({ messages: { create: createMock } });
  createMock.mockResolvedValue(okResponse());
});

const bodyEnviado = () => createMock.mock.calls[0][0];

/** Nó de JSON Schema. Evita espalhar cast pelas asserções. */
type No = Record<string, unknown>;
const prop = (schema: No, nome: string): No => (schema.properties as Record<string, No>)[nome];

describe('aceitaTemperature (tabela modelos_ia)', () => {
  it('modelos que aceitam sampling', async () => {
    expect((await capacidadesDe('claude-haiku-4-5-20251001', 'anthropic')).aceitaTemperature).toBe(true);
    expect((await capacidadesDe('gpt-4o-mini', 'openai')).aceitaTemperature).toBe(true);
  });

  it('família 5 e Opus 4.7+ rejeitam — mandar temperature é 400', async () => {
    for (const m of ['claude-opus-5', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-fable-5']) {
      expect((await capacidadesDe(m, 'anthropic')).aceitaTemperature, m).toBe(false);
    }
  });
});

/*
  ETAPA G — modelos de raciocínio da OpenAI (gpt-5*, o1*, o3*, o4*).

  Três diferenças de contrato, cada uma 400 se ignorada: max_tokens virou
  max_completion_tokens, temperature não existe, reasoning_effort é aceito.
  O piloto com gpt-5 quebrava na primeira mensagem do lead.
*/
describe('OpenAI — modelos de raciocínio', () => {
  const openaiCreate = vi.fn();
  const respostaOpenAI = (model: string) => ({
    choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }],
    model,
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });

  beforeEach(() => {
    openaiCreate.mockReset();
    getOpenAIMock.mockResolvedValue({ chat: { completions: { create: openaiCreate } } });
  });

  const corpo = () => openaiCreate.mock.calls[0][0];

  it('capacidadesDe: gpt-4.1, gpt-5.2, gpt-5.4-mini, gpt-6-luna, gpt-6.1-terra, carimbo de versão e nome inventado', async () => {
    const g41 = await capacidadesDe('gpt-4.1', 'openai');
    expect(g41).toMatchObject({ aceitaTemperature: true, parametroLimite: 'max_tokens', niveisRaciocinio: [], cadastrado: true, descontinuaEm: '2027-01-14', precoEntrada: 2, precoEntradaCache: 0.5, precoSaida: 8 });
    const g52 = await capacidadesDe('gpt-5.2', 'openai');
    expect(g52).toMatchObject({ aceitaTemperature: false, parametroLimite: 'max_completion_tokens', raciocinioComFerramentas: 'chat' });
    expect(g52.niveisRaciocinio).toContain('low');
    const g54 = await capacidadesDe('gpt-5.4-mini', 'openai');
    expect(g54).toMatchObject({ raciocinioComFerramentas: 'responses', precoEntrada: 0.75, precoEntradaCache: 0.075, precoSaida: 4.5 });
    const luna = await capacidadesDe('gpt-6-luna', 'openai');
    expect(luna).toMatchObject({ aceitaTemperature: false, parametroLimite: 'max_completion_tokens', precoEntrada: 0.1, precoSaida: 0.5 });
    expect(luna.niveisRaciocinio).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    // Retorno 15/12: a OpenAI só aceita ferramentas + raciocínio no gpt-6* pela Responses.
    expect(luna.raciocinioComFerramentas).toBe('responses');
    expect(await capacidadesDe('gpt-6.1-terra', 'openai')).toMatchObject({ raciocinioComFerramentas: 'responses' });
    expect(await capacidadesDe('gpt-6.1-terra', 'openai')).toMatchObject({ precoEntrada: 1, precoSaida: 5, cadastrado: true });
    // carimbo de versão casa com o nome base; sufixo que não é versão NÃO casa
    expect(await capacidadesDe('gpt-5-mini-2025-08-07', 'openai')).toMatchObject({ precoEntrada: 0.25, cadastrado: true });
    expect(await capacidadesDe('gpt-4.1-mini-2025-04-14', 'openai')).toMatchObject({ precoEntrada: 0.4 });
    expect(await capacidadesDe('gpt-5.1-mini', 'openai')).toMatchObject({ cadastrado: false, precoEntrada: null });
    // fora da tabela: padrão seguro de raciocínio, sem preço
    expect(await capacidadesDe('gpt-9-inventado', 'openai')).toMatchObject({
      cadastrado: false,
      aceitaTemperature: false,
      parametroLimite: 'max_completion_tokens',
      precoEntrada: null,
      raciocinioComFerramentas: 'responses',
    });
  });

  it('modelo novo na tabela vale sem deploy (invalida o cache)', async () => {
    const { prismaTest } = await import('../../test/setup');
    await prismaTest.modeloIa.create({ data: { model: 'gpt-7-teste', parametroLimite: 'max_tokens', aceitaTemperature: true, precoEntrada: 1, precoSaida: 2 } });
    try {
      invalidarCacheDeCapacidades();
      expect(await capacidadesDe('gpt-7-teste', 'openai')).toMatchObject({ cadastrado: true, aceitaTemperature: true });
    } finally {
      await prismaTest.modeloIa.delete({ where: { model: 'gpt-7-teste' } });
      invalidarCacheDeCapacidades();
    }
  });

  it('gpt-6-luna: max_completion_tokens, sem temperature, reasoning_effort "low" e "max" passam', async () => {
    for (const nivel of ['low', 'max'] as const) {
      openaiCreate.mockReset();
      openaiCreate.mockResolvedValue(respostaOpenAI('gpt-6-luna'));
      await chat({ accountId: ACCOUNT, provider: 'openai', motor: 'chat', model: 'gpt-6-luna', temperature: 0.7, maxTokens: 1024, reasoningEffort: nivel, messages: [{ role: 'user', content: 'oi' }] });
      const b = corpo();
      expect(b.max_completion_tokens).toBe(8192);
      expect(b.max_tokens).toBeUndefined();
      expect(b.temperature).toBeUndefined();
      expect(b.reasoning_effort).toBe(nivel);
    }
  });

  it('nome inventado: padrão seguro (max_completion_tokens, sem temperature, sem reasoning_effort se o spec não pediu)', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-9-inventado'));
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-9-inventado', temperature: 0.7, messages: [{ role: 'user', content: 'oi' }] });
    const b = corpo();
    expect(b.max_completion_tokens).toBe(8192);
    expect(b.max_tokens).toBeUndefined();
    expect(b.temperature).toBeUndefined();
    expect(b.reasoning_effort).toBeUndefined();
  });

  it('gpt-5.4-mini com "none": reasoning_effort none vai no corpo; sem o campo, não vai', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-5.4-mini'));
    await chat({ accountId: ACCOUNT, provider: 'openai', motor: 'chat', model: 'gpt-5.4-mini', reasoningEffort: 'none', messages: [{ role: 'user', content: 'oi' }] });
    expect(corpo().reasoning_effort).toBe('none');
    openaiCreate.mockReset();
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-5.4-mini'));
    await chat({ accountId: ACCOUNT, provider: 'openai', motor: 'chat', model: 'gpt-5.4-mini', messages: [{ role: 'user', content: 'oi' }] });
    expect(corpo().reasoning_effort).toBeUndefined();
  });

  it('usage: lê cached_tokens, separa entrada/cache/saída e calcula o custo com os três preços', async () => {
    openaiCreate.mockResolvedValue({
      choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }],
      model: 'gpt-4.1',
      usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 600 } },
    });
    const r = await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-4.1', messages: [{ role: 'user', content: 'oi' }] });
    expect(r.usage).toMatchObject({ entrada: 400, entradaCache: 600, saida: 200, inputTokens: 1000, outputTokens: 200, priced: true });
    expect(r.usage.custo!.entrada).toBeCloseTo(0.0008, 8);
    expect(r.usage.custo!.entradaCache).toBeCloseTo(0.0003, 8);
    expect(r.usage.custo!.saida).toBeCloseTo(0.0016, 8);
    expect(r.usage.custo!.total).toBeCloseTo(0.0027, 8);
    expect(r.usage.usdEstimate).toBeCloseTo(0.0027, 8);
  });

  it('gpt-5-mini recebe max_completion_tokens (piso 8192) e reasoning_effort, e NÃO recebe temperature', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-5-mini'));
    await chat({
      accountId: ACCOUNT,
      provider: 'openai',
      model: 'gpt-5-mini',
      temperature: 0.7,
      maxTokens: 1024,
      reasoningEffort: 'minimal',
      messages: [{ role: 'user', content: 'oi' }],
    });
    const b = corpo();
    expect(b.max_completion_tokens).toBe(8192);
    expect(b.max_tokens).toBeUndefined();
    expect(b.temperature).toBeUndefined();
    expect(b.reasoning_effort).toBe('minimal');
  });

  it('o limite do agente vira 4x pro raciocínio (piso 8192); sem reasoningEffort o campo não vai', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-5'));
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5', maxTokens: 4000, messages: [{ role: 'user', content: 'oi' }] });
    expect(corpo().max_completion_tokens).toBe(16000);
    expect(corpo().reasoning_effort).toBeUndefined();
  });

  it('gpt-5.2 e gpt-5.4-mini (fora da lista antiga) também vão como raciocínio: max_completion_tokens, sem temperature', async () => {
    for (const m of ['gpt-5.2', 'gpt-5.4-mini']) {
      openaiCreate.mockReset();
      openaiCreate.mockResolvedValue(respostaOpenAI(m));
      await chat({ accountId: ACCOUNT, provider: 'openai', motor: 'chat', model: m, temperature: 0.7, maxTokens: 1024, reasoningEffort: 'minimal', messages: [{ role: 'user', content: 'oi' }] });
      const b = corpo();
      expect(b.max_completion_tokens, m).toBe(8192);
      expect(b.max_tokens, m).toBeUndefined();
      expect(b.temperature, m).toBeUndefined();
      // 'minimal' só existe no gpt-5 original: nível fora da tabela do modelo não vai (a recusa é da validação).
      expect(b.reasoning_effort, m).toBeUndefined();
    }
  });

  it('gpt-5-chat-latest: raciocínio no contrato de tokens, mas SEM reasoning_effort (recusa o campo)', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-5-chat-latest'));
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5-chat-latest', temperature: 0.7, reasoningEffort: 'high', messages: [{ role: 'user', content: 'oi' }] });
    const b = corpo();
    expect(b.max_completion_tokens).toBe(8192);
    expect(b.temperature).toBeUndefined();
    expect(b.reasoning_effort).toBeUndefined();
  });

  it('length com texto vazio (raciocínio gastou tudo): repete UMA vez com effort low e o dobro do limite; soma o custo das duas', async () => {
    openaiCreate
      .mockResolvedValueOnce({ choices: [{ message: { content: '', tool_calls: [] }, finish_reason: 'length' }], model: 'gpt-5-mini', usage: { prompt_tokens: 100, completion_tokens: 8192 } })
      .mockResolvedValueOnce({ choices: [{ message: { content: 'Oi! Como posso ajudar?', tool_calls: [] }, finish_reason: 'stop' }], model: 'gpt-5-mini', usage: { prompt_tokens: 100, completion_tokens: 300 } });
    const r = await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5-mini', maxTokens: 1024, reasoningEffort: 'high', messages: [{ role: 'user', content: 'oi' }] });
    expect(openaiCreate).toHaveBeenCalledTimes(2);
    expect(openaiCreate.mock.calls[0][0]).toMatchObject({ max_completion_tokens: 8192, reasoning_effort: 'high' });
    expect(openaiCreate.mock.calls[1][0]).toMatchObject({ max_completion_tokens: 16384, reasoning_effort: 'low' });
    expect(r.text).toBe('Oi! Como posso ajudar?');
    expect(r.finishReason).toBe('stop');
    expect(r.usage.inputTokens).toBe(200);
    expect(r.usage.outputTokens).toBe(8492);
  });

  it('a nova tentativa é UMA só: se a segunda também estourar, devolve o que veio (sem terceira chamada)', async () => {
    const estourou = { choices: [{ message: { content: '', tool_calls: [] }, finish_reason: 'length' }], model: 'gpt-5', usage: { prompt_tokens: 10, completion_tokens: 8192 } };
    openaiCreate.mockResolvedValue(estourou);
    const r = await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5', messages: [{ role: 'user', content: 'oi' }] });
    expect(openaiCreate).toHaveBeenCalledTimes(2);
    expect(r.text).toBe('');
    expect(r.finishReason).toBe('length');
  });

  it('length COM texto (resposta cortada no meio) e modelo comum não repetem a chamada', async () => {
    openaiCreate.mockResolvedValue({ choices: [{ message: { content: 'Resposta longa cort', tool_calls: [] }, finish_reason: 'length' }], model: 'gpt-5', usage: { prompt_tokens: 10, completion_tokens: 50 } });
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5', messages: [{ role: 'user', content: 'oi' }] });
    expect(openaiCreate).toHaveBeenCalledTimes(1);

    openaiCreate.mockReset();
    openaiCreate.mockResolvedValue({ choices: [{ message: { content: '', tool_calls: [] }, finish_reason: 'length' }], model: 'gpt-4.1', usage: { prompt_tokens: 10, completion_tokens: 50 } });
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-4.1', messages: [{ role: 'user', content: 'oi' }] });
    expect(openaiCreate).toHaveBeenCalledTimes(1);
  });

  it('série o*: nível fora da tabela ("minimal" no o4-mini) não vai — sem conversão silenciosa para "low"', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('o4-mini'));
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'o4-mini', reasoningEffort: 'minimal', messages: [{ role: 'user', content: 'oi' }] });
    expect(corpo().reasoning_effort).toBeUndefined();
  });

  it('gpt-4.1 continua com max_tokens + temperature, e ignora reasoningEffort', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-4.1'));
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-4.1', temperature: 0.5, maxTokens: 800, reasoningEffort: 'high', messages: [{ role: 'user', content: 'oi' }] });
    const b = corpo();
    expect(b.max_tokens).toBe(800);
    expect(b.temperature).toBe(0.5);
    expect(b.max_completion_tokens).toBeUndefined();
    expect(b.reasoning_effort).toBeUndefined();
  });

  it('toolChoice none vai como tool_choice: "none" (ferramentas continuam declaradas)', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-4.1'));
    await chat({
      accountId: ACCOUNT,
      provider: 'openai',
      model: 'gpt-4.1',
      tools: [{ name: 'x', description: 'x', parameters: { type: 'object', properties: {} } }],
      toolChoice: 'none',
      messages: [{ role: 'user', content: 'oi' }],
    });
    expect(corpo().tool_choice).toBe('none');
    expect(corpo().tools).toHaveLength(1);
  });

  const UMA_TOOL = [{ name: 'agendar', description: 'x', parameters: { type: 'object', properties: {} } }];

  it('retorno 15/12: gpt-6-luna COM ferramentas no Chat Completions vai com reasoning_effort "none" explícito (pedido low ou sem pedido)', async () => {
    for (const pedido of ['low', null] as const) {
      openaiCreate.mockReset();
      openaiCreate.mockResolvedValue(respostaOpenAI('gpt-6-luna'));
      await chat({ accountId: ACCOUNT, provider: 'openai', motor: 'chat', model: 'gpt-6-luna', tools: UMA_TOOL, reasoningEffort: pedido, messages: [{ role: 'user', content: 'oi' }] });
      expect(corpo().reasoning_effort).toBe('none');
    }
  });

  it('gpt-5.2 (raciocina com ferramentas no chat) mantém o nível pedido; modelo fora da tabela sem pedido não recebe o campo', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-5.2'));
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.2', tools: UMA_TOOL, reasoningEffort: 'low', messages: [{ role: 'user', content: 'oi' }] });
    expect(corpo().reasoning_effort).toBe('low');
    openaiCreate.mockReset();
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-9-inventado'));
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-9-inventado', tools: UMA_TOOL, messages: [{ role: 'user', content: 'oi' }] });
    expect(corpo().reasoning_effort).toBeUndefined();
  });

  it('toolChoice { nome } força a ferramenta: tool_choice function', async () => {
    openaiCreate.mockResolvedValue(respostaOpenAI('gpt-4.1'));
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-4.1', tools: UMA_TOOL, toolChoice: { nome: 'agendar' }, messages: [{ role: 'user', content: 'oi' }] });
    expect(corpo().tool_choice).toEqual({ type: 'function', function: { name: 'agendar' } });
  });
});

describe('custo (tabela modelos_ia)', () => {
  it('custoDe usa os três preços; sem preço de entrada/saída devolve null (nunca 0)', async () => {
    const g = await capacidadesDe('gpt-5.4-mini', 'openai');
    const c = custoDe(g, { entrada: 1_000_000, entradaCache: 1_000_000, saida: 1_000_000 })!;
    expect(c.entrada).toBeCloseTo(0.75, 8);
    expect(c.entradaCache).toBeCloseTo(0.075, 8);
    expect(c.saida).toBeCloseTo(4.5, 8);
    expect(c.total).toBeCloseTo(5.325, 8);
    expect(custoDe(await capacidadesDe('gpt-9-inventado', 'openai'), { entrada: 10, entradaCache: 0, saida: 10 })).toBeNull();
    // gpt-5.4-nano ganhou preço (0082): 0,20 / 0,02 / 1,25 por 1M.
    const nano = custoDe(await capacidadesDe('gpt-5.4-nano', 'openai'), { entrada: 1_000_000, entradaCache: 1_000_000, saida: 1_000_000 })!;
    expect(nano.total).toBeCloseTo(1.47, 8);
  });

  it('o prefixo precisa de FRONTEIRA: o mini não é cobrado como o grande; gpt-5.1-mini não é o gpt-5', async () => {
    expect((await capacidadesDe('gpt-4.1-mini-2025-04-14', 'openai')).precoEntrada).toBe(0.4);
    expect((await capacidadesDe('gpt-4.1-2025-04-14', 'openai')).precoEntrada).toBe(2);
    expect((await capacidadesDe('gpt-4o-2024-08-06', 'openai')).precoEntrada).toBe(2.5);
    expect((await capacidadesDe('claude-haiku-4-5-20251001', 'anthropic')).precoSaida).toBe(5);
    for (const m of ['gpt-5.1-mini', 'gpt-5-pro', 'gpt-4o-audio-preview', 'o4-mini-deep-research']) {
      expect((await capacidadesDe(m, 'openai')).cadastrado, m).toBe(false);
    }
  });

  it('modelo de versão não listada volta priced:false com custo 0 (não vira cobrança)', async () => {
    getOpenAIMock.mockResolvedValue({
      chat: { completions: { create: vi.fn().mockResolvedValue({ choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }], model: 'gpt-5.1-mini', usage: { prompt_tokens: 1000, completion_tokens: 500 } }) } },
    });
    const r = await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.1-mini', messages: [{ role: 'user', content: 'oi' }] });
    expect(r.usage).toMatchObject({ priced: false, usdEstimate: 0, custo: null, inputTokens: 1000, outputTokens: 500, entrada: 1000, entradaCache: 0, saida: 500 });
  });

  it('toolChoice none na Anthropic vai como { type: "none" }', async () => {
    await chat({
      accountId: ACCOUNT,
      provider: 'anthropic',
      tools: [{ name: 'x', description: 'x', parameters: { type: 'object', properties: {} } }],
      toolChoice: 'none',
      messages: [{ role: 'user', content: 'oi' }],
    });
    expect(bodyEnviado().tool_choice).toEqual({ type: 'none' });
  });
});

describe('chatAnthropic — primeira mensagem precisa ser do usuário', () => {
  it('descarta assistant do início do histórico', async () => {
    await chat({
      accountId: ACCOUNT,
      provider: 'anthropic',
      messages: [
        // Conversa aberta por disparo: o bot falou primeiro.
        { role: 'assistant', content: 'Oi! Tudo bem?' },
        { role: 'assistant', content: 'Vi que você tem interesse.' },
        { role: 'user', content: 'quero saber o preço' },
      ],
    });

    const msgs = bodyEnviado().messages;
    expect(msgs[0].role).toBe('user');
    expect(msgs).toHaveLength(1);
  });

  it('histórico que já começa com user é preservado inteiro', async () => {
    await chat({
      accountId: ACCOUNT,
      provider: 'anthropic',
      messages: [
        { role: 'user', content: 'oi' },
        { role: 'assistant', content: 'olá' },
        { role: 'user', content: 'preço?' },
      ],
    });

    expect(bodyEnviado().messages).toHaveLength(3);
    expect(bodyEnviado().messages[0].role).toBe('user');
  });

  it('só assistant vira erro claro, não 400 cru da API', async () => {
    await expect(
      chat({
        accountId: ACCOUNT,
        provider: 'anthropic',
        messages: [{ role: 'assistant', content: 'oi' }],
      })
    ).rejects.toThrow(/Nenhuma mensagem de usuário/);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('temperature não é enviada pros modelos que a rejeitam', async () => {
    await chat({
      accountId: ACCOUNT,
      provider: 'anthropic',
      model: 'claude-opus-5',
      temperature: 0.7,
      messages: [{ role: 'user', content: 'oi' }],
    });

    expect(bodyEnviado().temperature).toBeUndefined();
  });
});

describe('sanitizeSchemaForStrictOutput', () => {
  it('fecha todo objeto com additionalProperties: false', () => {
    const out = sanitizeSchemaForStrictOutput({
      type: 'object',
      properties: {
        etapa: { type: 'string' },
        meta: { type: 'object', properties: { origem: { type: 'string' } } },
      },
    });

    expect(out.additionalProperties).toBe(false);
    expect(prop(out, 'meta').additionalProperties).toBe(false);
  });

  it('remove restrições numéricas — a causa mais comum de 400', () => {
    const out = sanitizeSchemaForStrictOutput({
      type: 'object',
      properties: { confianca: { type: 'number', minimum: 0, maximum: 1 } },
      required: ['confianca'],
    });

    const campo = prop(out, 'confianca');
    expect(campo.minimum).toBeUndefined();
    expect(campo.maximum).toBeUndefined();
    expect(campo.type).toBe('number');
    expect(out.required).toEqual(['confianca']); // required é suportado, fica
  });

  it('preserva enum — é o que impede etapa inventada no kanban', () => {
    const out = sanitizeSchemaForStrictOutput({
      type: 'object',
      properties: { etapa: { type: 'string', enum: ['novo-lead', 'agendado'] } },
    });
    expect(prop(out, 'etapa').enum).toEqual(['novo-lead', 'agendado']);
  });

  it('não altera o schema original — o validador interno usa a versão completa', () => {
    const original = {
      type: 'object',
      properties: { n: { type: 'number', minimum: 0 } },
    };
    sanitizeSchemaForStrictOutput(original);
    expect(prop(original, 'n').minimum).toBe(0);
  });

  it('desce em items de array', () => {
    const out = sanitizeSchemaForStrictOutput({
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'object', properties: { v: { type: 'string' } }, minItems: 2 } },
      },
    });
    const items = prop(out, 'tags').items as No;
    expect(items.additionalProperties).toBe(false);
    expect(items.minItems).toBeUndefined();
  });
});

describe('saída estruturada rejeitada — cai pro modo instrução em vez de derrubar', () => {
  it('400 de schema vira segunda tentativa sem output_config', async () => {
    const erro = Object.assign(new Error('output_config.format: schema is invalid'), {
      status: 400,
    });
    createMock.mockRejectedValueOnce(erro).mockResolvedValueOnce(okResponse('{"etapa":"agendado"}'));

    const res = await chat({
      accountId: ACCOUNT,
      provider: 'anthropic',
      system: 'Você classifica.',
      messages: [{ role: 'user', content: 'oi' }],
      jsonSchema: { name: 'r', schema: { type: 'object', properties: { etapa: { type: 'string' } } } },
    });

    expect(createMock).toHaveBeenCalledTimes(2);
    const segunda = createMock.mock.calls[1][0];
    expect(segunda.output_config).toBeUndefined();
    // O schema vira instrução no system pra não perder o formato.
    expect(segunda.system).toContain('JSON Schema');
    expect(segunda.system).toContain('Você classifica.');
    expect(res.text).toContain('agendado');
  });

  it('erro que NÃO é de schema sobe — não mascara credencial/cota', async () => {
    const erro = Object.assign(new Error('rate limit exceeded'), { status: 429 });
    createMock.mockRejectedValueOnce(erro);

    await expect(
      chat({
        accountId: ACCOUNT,
        provider: 'anthropic',
        messages: [{ role: 'user', content: 'oi' }],
        jsonSchema: { name: 'r', schema: { type: 'object' } },
      })
    ).rejects.toThrow(/rate limit/);
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});

describe('recusa por política', () => {
  it('stop_reason refusal vira erro explicativo, não leitura de content vazio', async () => {
    createMock.mockResolvedValue({
      content: [],
      model: 'claude-opus-5',
      stop_reason: 'refusal',
      usage: { input_tokens: 5, output_tokens: 0 },
    });

    await expect(
      chat({
        accountId: ACCOUNT,
        provider: 'anthropic',
        messages: [{ role: 'user', content: 'oi' }],
      })
    ).rejects.toThrow(/recusou/i);
  });
});
