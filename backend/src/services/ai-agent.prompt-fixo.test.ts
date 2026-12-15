/**
 * E4.2 + E4.3 — o `system` é a parte FIXA do agente; o que muda por turno vai
 * depois do histórico; `negocio.sobre` entra uma vez; o follow-up só aparece
 * no nó de follow-up.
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
import { montarPrompt } from './provisionar/prompt';
import { validarSpec } from './provisionar/spec';
import { SPEC_CLINICA } from './provisionar/fixtures.test-util';

const ACC = 'acc-1';
const spec = validarSpec(SPEC_CLINICA);
const PROMPT = montarPrompt(spec);

const agente = (over: Record<string, unknown> = {}) => ({
  id: 'ag-1',
  accountId: ACC,
  name: 'Bia',
  description: null,
  role: 'responder',
  systemPrompt: PROMPT,
  provider: 'openai',
  model: null,
  temperature: 0.7,
  maxTokens: 1024,
  historyLimit: 0,
  knowledgeBaseId: 'base-1',
  tools: [],
  outputSchema: null,
  subAgentIds: null,
  active: true,
  knowledgeBase: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
  prismaMock.aiAgent.findMany.mockResolvedValue([]);
  prismaMock.message.count.mockResolvedValue(0);
  prismaMock.message.findMany.mockResolvedValue([]);
  prismaMock.conversation.findFirst.mockResolvedValue({ id: 'conv-1', customAttributes: {} });
  prismaMock.tag.findMany.mockResolvedValue([]);
  searchMock.mockResolvedValue([]);
  overviewMock.mockResolvedValue({
    // O que o provisionamento grava como businessContext: sobre + endereço + contato.
    businessContext: `${SPEC_CLINICA.negocio.sobre}\nEndereço: ${SPEC_CLINICA.negocio.endereco}\nContato: ${SPEC_CLINICA.negocio.contato}`,
    docs: [{ title: 'Sobre o negócio', summary: 'resumo' }],
  });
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

describe('E4.3 — system fixo, dinâmico depois do histórico', () => {
  it('o system é igual entre turnos e entre pessoas; data, memória e quem é a pessoa ficam fora dele', async () => {
    await rodar({ memory: { nome: 'Ana' }, session: { etapa: 'fase-alfa' } });
    await rodar({ memory: { nome: 'Bruno' }, session: { etapa: 'fase-beta' } });
    expect(sistema(0)).toBe(sistema(1));
    expect(sistema(0)).toContain(PROMPT);
    for (const dinamicoNoFixo of ['AGORA', 'Ana', 'Bruno', 'fase-alfa', 'fase-beta', 'O QUE SABEMOS']) {
      expect(sistema(0)).not.toContain(dinamicoNoFixo);
    }
  });

  it('o bloco dinâmico (data/hora, memória, trechos) vai depois da fala do lead', async () => {
    searchMock.mockResolvedValue([
      { chunkId: 'c1', docId: 'd1', docTitle: 'Convênios', content: 'Aceitamos Unimed.', score: 0.8 },
    ]);
    await rodar({ memory: { nome: 'Ana' } });
    const msgs = mensagens();
    const iUser = msgs.findIndex((m) => m.role === 'user');
    const iDin = msgs.findIndex((m) => m.role === 'system');
    expect(iDin).toBeGreaterThan(iUser);
    const d = dinamico();
    expect(d).toContain('AGORA');
    expect(d).toContain('Hoje é');
    expect(d).toContain('Ana');
    expect(d).toContain('Aceitamos Unimed.');
  });
});

describe('E4.2 — negocio.sobre uma vez', () => {
  it('prompt provisionado + businessContext da base: o texto do negócio aparece uma vez no que o modelo recebe', async () => {
    await rodar();
    const tudo = `${sistema()}\n${dinamico()}`;
    const marca = 'Clínica médica com foco em atenção primária';
    expect(tudo.split(marca).length - 1).toBe(1);
  });

  it('agente antigo (prompt sem o negócio): o businessContext da base continua entrando', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ systemPrompt: 'Você é a Bia.' }));
    await rodar();
    expect(sistema()).toContain('SOBRE O NEGÓCIO');
    expect(sistema()).toContain('Clínica médica com foco em atenção primária');
  });
});

describe('E4.2 — follow-up só no nó de follow-up', () => {
  it('atendimento normal: nenhuma instrução de follow-up', async () => {
    await rodar();
    expect(`${sistema()}\n${dinamico()}`).not.toContain('OBJETIVO DESTE PASSO');
  });

  it('com objetivo_do_passo: a instrução entra no bloco dinâmico, com o objetivo do toque', async () => {
    await rodar({ variables: { objetivo_do_passo: 'FOLLOW-UP, toque 1 — RETOMAR. Volte ao ponto onde parou.' } });
    expect(sistema()).not.toContain('OBJETIVO DESTE PASSO');
    const d = dinamico();
    expect(d).toContain('OBJETIVO DESTE PASSO');
    expect(d).toContain('FOLLOW-UP, toque 1 — RETOMAR.');
    expect(d).not.toContain('{{objetivo_do_passo}}');
  });
});
