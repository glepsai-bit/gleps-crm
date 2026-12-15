/** E1.4 — motor pela API Responses: corpo da requisição, leitura da resposta, encadeamento e roteamento por flag. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const responsesCreate = vi.hoisted(() => vi.fn());
const completionsCreate = vi.hoisted(() => vi.fn());
const getOpenAIMock = vi.hoisted(() => vi.fn());

vi.mock('./client-factory', () => ({ getAnthropic: vi.fn(), getOpenAI: getOpenAIMock, resolveKey: vi.fn() }));
vi.mock('../../utils/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { chat } from './chat';
import { motorEfetivo } from './motor';
import { schemaEhEstrito, montarEntrada } from './responses';
import { exigirRaciocinioValido } from './modelos';
import { invalidarCacheDeCapacidades } from './capacidades';

const ACCOUNT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ferramenta = {
  name: 'consultar_horarios',
  description: 'Horários livres',
  parameters: { type: 'object', properties: { dia: { type: 'string' } }, required: ['dia'], additionalProperties: false },
};
const respostaTexto = (text = 'oi') => ({
  id: 'resp_1',
  status: 'completed',
  model: 'gpt-5.4-mini',
  output_text: text,
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 40 } },
});

const ENV_ORIGINAL = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  invalidarCacheDeCapacidades();
  process.env = { ...ENV_ORIGINAL };
  delete process.env.IA_MOTOR;
  delete process.env.IA_MOTOR_CONTAS;
  delete process.env.IA_RESPONSES_STORE;
  getOpenAIMock.mockResolvedValue({
    responses: { create: responsesCreate },
    chat: { completions: { create: completionsCreate } },
  });
  responsesCreate.mockResolvedValue(respostaTexto());
});
afterEach(() => {
  process.env = { ...ENV_ORIGINAL };
});

const corpo = (n = 0) => responsesCreate.mock.calls[n][0];

describe('motorEfetivo', () => {
  it('padrão chat; global, lista de contas e override', () => {
    expect(motorEfetivo({ accountId: ACCOUNT })).toBe('chat');
    process.env.IA_MOTOR_CONTAS = `x, ${ACCOUNT}`;
    expect(motorEfetivo({ accountId: ACCOUNT })).toBe('responses');
    expect(motorEfetivo({ accountId: 'outra' })).toBe('chat');
    expect(motorEfetivo({ accountId: ACCOUNT, motor: 'chat' })).toBe('chat');
    process.env.IA_MOTOR = 'responses';
    expect(motorEfetivo({ accountId: 'outra' })).toBe('responses');
  });
});

describe('roteamento em chat()', () => {
  it('flag desligada usa Chat Completions', async () => {
    completionsCreate.mockResolvedValue({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} });
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-4.1', messages: [{ role: 'user', content: 'oi' }] });
    expect(completionsCreate).toHaveBeenCalledTimes(1);
    expect(responsesCreate).not.toHaveBeenCalled();
  });

  it('sem flag: modelo que só raciocina com ferramentas pela Responses (gpt-5.4-*, gpt-6*) vai pra ela sozinho', async () => {
    for (const model of ['gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-6-luna', 'gpt-6.1-terra']) {
      responsesCreate.mockClear();
      completionsCreate.mockClear();
      await chat({ accountId: ACCOUNT, provider: 'openai', model, reasoningEffort: 'low', tools: [ferramenta], messages: [{ role: 'user', content: 'oi' }] });
      expect(responsesCreate, model).toHaveBeenCalledTimes(1);
      expect(completionsCreate, model).not.toHaveBeenCalled();
      expect(corpo().reasoning, model).toEqual({ effort: 'low' });
    }
    // gpt-5.2 raciocina com ferramentas no Chat Completions: fica lá.
    completionsCreate.mockResolvedValue({ choices: [{ message: { content: 'x' }, finish_reason: 'stop' }], usage: {} });
    responsesCreate.mockClear();
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.2', reasoningEffort: 'low', tools: [ferramenta], messages: [{ role: 'user', content: 'oi' }] });
    expect(responsesCreate).not.toHaveBeenCalled();
  });

  it('override por chamada liga o Responses', async () => {
    const r = await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.4-mini', motor: 'responses', messages: [{ role: 'user', content: 'oi' }] });
    expect(responsesCreate).toHaveBeenCalledTimes(1);
    expect(completionsCreate).not.toHaveBeenCalled();
    expect(r.text).toBe('oi');
  });
});

describe('corpo da requisição Responses', () => {
  it('gpt-5.4-mini com raciocínio low e ferramentas', async () => {
    await chat({
      accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.4-mini', motor: 'responses',
      system: 'Você é a Bia', temperature: 0.7, maxTokens: 1024, reasoningEffort: 'low',
      tools: [ferramenta, { name: 'livre', description: 'd', parameters: { type: 'object', properties: { a: { type: 'string' } } } }],
      jsonSchema: { name: 'resposta_do_agente', schema: { type: 'object', properties: { mensagem: { type: 'string' } } } },
      messages: [{ role: 'user', content: 'oi' }],
    });
    const b = corpo();
    expect(b.model).toBe('gpt-5.4-mini');
    expect(b.instructions).toBe('Você é a Bia');
    expect(b.store).toBe(false);
    expect(b.include).toEqual(['reasoning.encrypted_content']);
    expect(b.max_output_tokens).toBe(8192);
    expect(b.reasoning).toEqual({ effort: 'low' });
    expect(b.temperature).toBeUndefined();
    expect(b.input).toEqual([{ role: 'user', content: 'oi' }]);
    expect(b.tools[0]).toMatchObject({ type: 'function', name: 'consultar_horarios', strict: true });
    expect(b.tools[1].strict).toBe(false);
    expect(b.text.format).toMatchObject({ type: 'json_schema', name: 'resposta_do_agente', strict: false });
  });

  it('gpt-4.1: limite igual ao do agente, temperature, sem reasoning', async () => {
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-4.1', motor: 'responses', temperature: 0.3, maxTokens: 500, reasoningEffort: 'low', messages: [{ role: 'user', content: 'oi' }] });
    const b = corpo();
    expect(b.max_output_tokens).toBe(500);
    expect(b.temperature).toBe(0.3);
    expect(b.reasoning).toBeUndefined();
  });

  it('toolChoice none e store ligado', async () => {
    process.env.IA_RESPONSES_STORE = 'true';
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.4-mini', motor: 'responses', tools: [ferramenta], toolChoice: 'none', messages: [{ role: 'user', content: 'oi' }] });
    const b = corpo();
    expect(b.tool_choice).toBe('none');
    expect(b.store).toBe(true);
    expect(b.include).toBeUndefined();
  });
});

describe('resposta', () => {
  it('function_call vira toolCall; usage separa o cache; estado guarda os itens', async () => {
    responsesCreate.mockResolvedValue({
      id: 'resp_2', status: 'completed', model: 'gpt-5.4-mini', output_text: '',
      output: [
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'abc' },
        { type: 'function_call', call_id: 'call_1', name: 'consultar_horarios', arguments: '{"dia":"2026-12-16"}' },
      ],
      usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 400 } },
    });
    const r = await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.4-mini', motor: 'responses', tools: [ferramenta], messages: [{ role: 'user', content: 'oi' }] });
    expect(r.toolCalls).toEqual([{ id: 'call_1', name: 'consultar_horarios', arguments: { dia: '2026-12-16' } }]);
    expect(r.finishReason).toBe('tool_calls');
    expect(r.usage).toMatchObject({ entrada: 600, entradaCache: 400, saida: 50, inputTokens: 1000, outputTokens: 50 });
    expect((r.estado as { itens: unknown[] }).itens).toHaveLength(2);
  });

  it('incompleto sem texto repete uma vez com esforço baixo e soma o uso', async () => {
    responsesCreate
      .mockResolvedValueOnce({ id: 'a', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: '', output: [], usage: { input_tokens: 10, output_tokens: 8192 } })
      .mockResolvedValueOnce(respostaTexto('ok'));
    const r = await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.4-mini', motor: 'responses', reasoningEffort: 'high', messages: [{ role: 'user', content: 'oi' }] });
    expect(responsesCreate).toHaveBeenCalledTimes(2);
    expect(corpo(1).reasoning).toEqual({ effort: 'low' });
    expect(corpo(1).max_output_tokens).toBe(16384);
    expect(r.text).toBe('ok');
    expect(r.usage.saida).toBe(8192 + 20);
  });
});

describe('encadeamento dentro do turno', () => {
  const msgs = (estado?: unknown) => [
    { role: 'user' as const, content: 'oi' },
    { role: 'assistant' as const, content: '', toolCalls: [{ id: 'call_1', name: 'consultar_horarios', arguments: { dia: 'x' } }], estado },
    { role: 'tool' as const, content: '{"ok":true}', toolCallId: 'call_1' },
  ];

  it('store:false reenvia raciocínio e function_call do estado, depois a saída', () => {
    const itens = [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'abc' }, { type: 'function_call', call_id: 'call_1', name: 'consultar_horarios', arguments: '{}' }];
    const { input, previousResponseId } = montarEntrada(msgs({ itens }), false);
    expect(previousResponseId).toBeUndefined();
    expect(input).toEqual([
      { role: 'user', content: 'oi' },
      ...itens,
      { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
    ]);
  });

  it('sem estado reconstrói a function_call a partir das mensagens', () => {
    const { input } = montarEntrada(msgs(), false);
    expect(input[1]).toEqual({ type: 'function_call', call_id: 'call_1', name: 'consultar_horarios', arguments: '{"dia":"x"}' });
  });

  it('store:true usa previous_response_id e manda só o que veio depois', () => {
    const { input, previousResponseId } = montarEntrada(msgs({ responseId: 'resp_9', itens: [] }), true);
    expect(previousResponseId).toBe('resp_9');
    expect(input).toEqual([{ type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' }]);
  });
});

describe('schemaEhEstrito', () => {
  it('exige props obrigatórias e additionalProperties:false em todo nível', () => {
    expect(schemaEhEstrito(ferramenta.parameters)).toBe(true);
    expect(schemaEhEstrito({ type: 'object', properties: { a: { type: 'string' } }, required: [] , additionalProperties: false })).toBe(false);
    expect(schemaEhEstrito({ type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } }, required: ['a'], additionalProperties: false })).toBe(false);
  });
});

describe('validação de raciocínio com ferramentas segue o motor efetivo', () => {
  it('gpt-5.4-mini low: aceito sem flag (o modelo leva pra Responses); 400 só se forçar o chat', async () => {
    const p = { provider: 'openai' as const, model: 'gpt-5.4-mini', raciocinio: 'low', usaFerramentas: true, accountId: ACCOUNT };
    await expect(exigirRaciocinioValido(p)).resolves.toBeUndefined();
    await expect(exigirRaciocinioValido({ ...p, motor: 'chat' })).rejects.toThrow(/com ferramentas/);
  });
});
