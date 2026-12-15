/** E1.7 (verbosidade) e E5.3 (complemento das ferramentas): corpo da chamada, 400 no provisionamento, descrição enviada. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ZodError } from 'zod';

const responsesCreate = vi.hoisted(() => vi.fn());
const completionsCreate = vi.hoisted(() => vi.fn());
const getOpenAIMock = vi.hoisted(() => vi.fn());

vi.mock('./client-factory', () => ({ getAnthropic: vi.fn(), getOpenAI: getOpenAIMock, resolveKey: vi.fn() }));
vi.mock('../../utils/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { chat } from './chat';
import { exigirVerbosidadeValida } from './modelos';
import { invalidarCacheDeCapacidades } from './capacidades';
import { validarSpec } from '../provisionar/spec';
import { aplicarComplementos, lerVerbosidadeDoSpec } from '../provisionar/ajustes-do-spec';
import { SPEC_MINIMO } from '../provisionar/fixtures.test-util';

const ACCOUNT = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const msgs = [{ role: 'user' as const, content: 'oi' }];

beforeEach(() => {
  vi.clearAllMocks();
  invalidarCacheDeCapacidades();
  getOpenAIMock.mockResolvedValue({
    responses: { create: responsesCreate },
    chat: { completions: { create: completionsCreate } },
  });
  completionsCreate.mockResolvedValue({
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
  responsesCreate.mockResolvedValue({
    id: 'r1',
    status: 'completed',
    output_text: 'ok',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
});

describe('E1.7 — verbosity no corpo da chamada', () => {
  it('Responses: text.verbosity quando o modelo aceita; junto do json_schema sem perder o formato', async () => {
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.4-mini', motor: 'responses', verbosity: 'low', messages: msgs });
    expect(responsesCreate.mock.calls[0][0].text).toEqual({ verbosity: 'low' });

    responsesCreate.mockClear();
    await chat({
      accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.4-mini', motor: 'responses', verbosity: 'high', messages: msgs,
      jsonSchema: { name: 's', schema: { type: 'object', properties: {}, additionalProperties: false } },
    });
    const t = responsesCreate.mock.calls[0][0].text;
    expect(t.verbosity).toBe('high');
    expect(t.format.type).toBe('json_schema');
  });

  it('Chat Completions: verbosity no corpo quando o modelo aceita', async () => {
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.2', motor: 'chat', verbosity: 'medium', messages: msgs });
    expect(completionsCreate.mock.calls[0][0].verbosity).toBe('medium');
  });

  it('modelo que não aceita (gpt-4.1) e pedido sem o campo: nada vai', async () => {
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-4.1', motor: 'chat', verbosity: 'low', messages: msgs });
    expect(completionsCreate.mock.calls[0][0].verbosity).toBeUndefined();
    completionsCreate.mockClear();
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.2', motor: 'chat', messages: msgs });
    expect(completionsCreate.mock.calls[0][0].verbosity).toBeUndefined();
    await chat({ accountId: ACCOUNT, provider: 'openai', model: 'gpt-5.4-mini', motor: 'responses', messages: msgs });
    expect(responsesCreate.mock.calls[0][0].text).toBeUndefined();
  });
});

describe('E1.7 — 400 no provisionamento', () => {
  it('modelo que não aceita verbosity: 400 com o campo; modelo que aceita e campo ausente passam', async () => {
    await expect(
      exigirVerbosidadeValida({ provider: 'openai', model: 'gpt-4.1', verbosidade: 'low', campo: 'agente.verbosidade' })
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('agente.verbosidade') });
    await expect(exigirVerbosidadeValida({ provider: 'openai', model: 'gpt-9-inventado', verbosidade: 'low' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(exigirVerbosidadeValida({ provider: 'openai', model: 'gpt-5.2', verbosidade: 'low' })).resolves.toBeUndefined();
    await expect(exigirVerbosidadeValida({ provider: 'openai', model: 'gpt-4.1', verbosidade: null })).resolves.toBeUndefined();
  });

  it('o spec só aceita low | medium | high', () => {
    expect(validarSpec({ ...SPEC_MINIMO, agente: { ...SPEC_MINIMO.agente, verbosidade: 'low' } }).agente.verbosidade).toBe('low');
    expect(() => validarSpec({ ...SPEC_MINIMO, agente: { ...SPEC_MINIMO.agente, verbosidade: 'curta' } })).toThrow(ZodError);
    expect(lerVerbosidadeDoSpec(validarSpec(SPEC_MINIMO))).toBeNull();
  });
});

describe('E5.3 — complemento da descrição das ferramentas', () => {
  const tools = [
    { name: 'consultar_horarios', description: 'Consulta horários.', parameters: {} },
    { name: 'cancelar', description: 'Cancela.', parameters: {} },
  ];

  it('o complemento é acrescentado à descrição da ferramenta certa e só dela', () => {
    const spec = validarSpec({ ...SPEC_MINIMO, ferramentas: { consultar_horarios: { complemento: 'Sábado só de manhã.' } } });
    const r = aplicarComplementos(tools, spec);
    expect(r[0].description).toBe('Consulta horários.\nSábado só de manhã.');
    expect(r[1]).toBe(tools[1]);
    expect(tools[0].description).toBe('Consulta horários.');
  });

  it('spec sem o campo não muda nada (mesma lista)', () => {
    expect(aplicarComplementos(tools, validarSpec(SPEC_MINIMO))).toBe(tools);
    expect(aplicarComplementos(tools, null)).toBe(tools);
  });

  it('valida: passa de 300 caracteres e ferramenta desconhecida são recusados', () => {
    expect(() => validarSpec({ ...SPEC_MINIMO, ferramentas: { cancelar: { complemento: 'x'.repeat(301) } } })).toThrow(ZodError);
    expect(() => validarSpec({ ...SPEC_MINIMO, ferramentas: { inventada: { complemento: 'x' } } })).toThrow(/não é uma ferramenta/);
  });
});
