/**
 * E4.4 (+ lembrete da E4.3) — `agente.promptPorEtapa`: desligado, prompt e mensagens
 * são os de sempre; ligado, o system fixo não leva o roteiro e o bloco dinâmico
 * traz `<fase_ativa>` e o lembrete das regras.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  account: { findUnique: vi.fn(async () => ({ timezone: 'America/Sao_Paulo' })) },
  aiAgent: { findFirst: vi.fn(), findMany: vi.fn() },
  conversation: { findFirst: vi.fn(), update: vi.fn() },
  contact: { findFirst: vi.fn(), update: vi.fn() },
  message: { findMany: vi.fn(), count: vi.fn() },
  tag: { findMany: vi.fn() },
}));

vi.mock('../config/database', () => ({ prisma: prismaMock }));
vi.mock('../utils/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const searchMock = vi.hoisted(() => vi.fn());
const overviewMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/knowledge-index', async () => {
  const real = await vi.importActual<typeof import('./ai/knowledge-index')>('./ai/knowledge-index');
  return { ...real, search: searchMock, loadOverview: overviewMock };
});

const chatMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/chat', () => ({ chat: chatMock }));

import { aiAgentService } from './ai-agent.service';
import { montarPrompt, textoDaFaseAtiva, lembreteDasRegras, promptPorEtapaAtivo } from './provisionar/prompt';
import { validarSpec, avisosDoSpec } from './provisionar/spec';
import { SPEC_SDR, SPEC_CLINICA } from './provisionar/fixtures.test-util';

const ACC = 'acc-1';
const specOff = validarSpec(SPEC_SDR);
const specOn = validarSpec({ ...SPEC_SDR, agente: { ...SPEC_SDR.agente, promptPorEtapa: true } });
const PROMPT_OFF = montarPrompt(specOff);
const PROMPT_ON = montarPrompt(specOn);

const agente = (prompt: string, spec: unknown) => ({
  id: 'ag-1',
  accountId: ACC,
  name: 'Sofia',
  description: null,
  role: 'responder',
  systemPrompt: prompt,
  provider: 'openai',
  model: null,
  temperature: 0.7,
  maxTokens: 1024,
  historyLimit: 0,
  knowledgeBaseId: null,
  tools: [],
  outputSchema: null,
  subAgentIds: null,
  spec,
  active: true,
  knowledgeBase: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.aiAgent.findFirst.mockResolvedValue(agente(PROMPT_OFF, specOff));
  prismaMock.aiAgent.findMany.mockResolvedValue([]);
  prismaMock.message.count.mockResolvedValue(0);
  prismaMock.message.findMany.mockResolvedValue([]);
  prismaMock.conversation.findFirst.mockResolvedValue({ id: 'conv-1', customAttributes: {} });
  prismaMock.tag.findMany.mockResolvedValue([]);
  searchMock.mockResolvedValue([]);
  overviewMock.mockResolvedValue(null);
  chatMock.mockResolvedValue({
    text: 'ok',
    toolCalls: [],
    model: 'gpt-4o-mini',
    provider: 'openai',
    usage: { inputTokens: 10, outputTokens: 5, usdEstimate: 0.0001, priced: true },
    finishReason: 'stop',
  });
});

const rodar = (over: Record<string, unknown> = {}) =>
  aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', ...over });
const sistema = (n = 0) => chatMock.mock.calls[n][0].system as string;
const mensagens = (n = 0) => chatMock.mock.calls[n][0].messages as { role: string; content: string }[];
const dinamico = (n = 0) =>
  mensagens(n)
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');

describe('E4.4 — opção desligada: tudo como antes', () => {
  it('o prompt é o mesmo com a opção ausente ou false, e traz o roteiro no fixo', () => {
    const comFalse = validarSpec({ ...SPEC_SDR, agente: { ...SPEC_SDR.agente, promptPorEtapa: false } });
    expect(montarPrompt(comFalse)).toBe(PROMPT_OFF);
    expect(PROMPT_OFF).toContain('Roteiro (siga o roteiro');
    expect(PROMPT_OFF).toContain('Objeções — responda assim');
    expect(PROMPT_OFF).toContain('Fechamento: Proponha o horário mais próximo');
    expect(PROMPT_OFF).not.toContain('<fase_ativa>');
  });

  it('em tempo de execução: nem <fase_ativa> nem lembrete; o dinâmico é o de antes', async () => {
    await rodar();
    expect(sistema()).toBe(PROMPT_OFF);
    expect(dinamico()).not.toContain('<fase_ativa>');
    expect(dinamico()).not.toContain('LEMBRETE DAS REGRAS');
    // Agente antigo, sem spec nenhum: idem.
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente(PROMPT_OFF, null));
    await rodar();
    expect(mensagens(1)).toEqual(mensagens(0));
    expect(sistema(1)).toBe(sistema(0));
  });

  it('papel recepcao ou sem agenda: a opção é ignorada (prompt igual) e o provisionamento avisa', () => {
    const rec = validarSpec({ ...SPEC_CLINICA, agente: { ...SPEC_CLINICA.agente, promptPorEtapa: true } });
    expect(promptPorEtapaAtivo(rec)).toBe(false);
    expect(montarPrompt(rec)).toBe(montarPrompt(validarSpec(SPEC_CLINICA)));
    expect(avisosDoSpec(rec).join(' ')).toContain('promptPorEtapa');
    expect(avisosDoSpec(specOn).join(' ')).not.toContain('promptPorEtapa');
  });
});

describe('E4.4 — opção ligada', () => {
  beforeEach(() => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente(PROMPT_ON, specOn));
  });

  it('o fixo perde roteiro, objeções e fechamento, e fica menor', () => {
    expect(promptPorEtapaAtivo(specOn)).toBe(true);
    expect(PROMPT_ON).toContain('COMO VENDER');
    expect(PROMPT_ON).toContain('<fase_ativa>');
    for (const fora of ['Descobrir o que incomoda a pessoa', 'Está caro', 'Proponha o horário mais próximo', 'Perguntou preço']) {
      expect(PROMPT_ON).not.toContain(fora);
    }
    expect(PROMPT_ON.length).toBeLessThan(PROMPT_OFF.length);
  });

  it('o system continua idêntico entre turnos e pessoas; <fase_ativa> e lembrete vão no dinâmico, o lembrete por último', async () => {
    await rodar({ memory: { nome: 'Ana' } });
    await rodar({ memory: { nome: 'Bruno' } });
    expect(sistema(0)).toBe(sistema(1));
    expect(sistema(0)).toBe(PROMPT_ON);
    const d = dinamico();
    expect(d).toContain('<fase_ativa>');
    expect(d).toContain('fase: descoberta');
    expect(d).toContain('Descobrir o que incomoda a pessoa');
    expect(d).not.toContain('fase: oferta');
    expect(d).toContain('LEMBRETE DAS REGRAS');
    expect(d.indexOf('<fase_ativa>')).toBeLessThan(d.indexOf('LEMBRETE DAS REGRAS'));
    const msgs = mensagens();
    expect(msgs.findIndex((m) => m.role === 'system')).toBeGreaterThan(msgs.findIndex((m) => m.role === 'user'));
  });

  it('texto de cada fase: só o da ativa', () => {
    const desc = textoDaFaseAtiva(specOn, 'descoberta');
    const oferta = textoDaFaseAtiva(specOn, 'oferta');
    const agendado = textoDaFaseAtiva(specOn, 'agendado');
    expect(desc).toContain('Roteiro');
    expect(desc).not.toContain('Fechamento');
    expect(oferta).toContain('Fechamento: Proponha o horário mais próximo');
    expect(oferta).toContain('Está caro');
    expect(oferta).not.toContain('Roteiro');
    expect(agendado).toContain('não chame `agendar` de novo');
    expect(agendado).not.toContain('Está caro');
    for (const t of [desc, oferta, agendado]) {
      expect(t.startsWith('<fase_ativa>')).toBe(true);
      expect(t.endsWith('</fase_ativa>')).toBe(true);
    }
  });

  it('lembrete curto, gerado das regras do spec', () => {
    const spec = validarSpec({
      ...SPEC_SDR,
      agente: { ...SPEC_SDR.agente, promptPorEtapa: true },
      regras: { nuncaResponder: ['diagnóstico'], sempreTransferir: ['pediu reembolso'] },
    });
    const l = lembreteDasRegras(spec);
    expect(l).toContain('Nunca responda sobre: diagnóstico.');
    expect(l).toContain('pediu reembolso');
    expect(l.length).toBeLessThanOrEqual(700);
  });
});
