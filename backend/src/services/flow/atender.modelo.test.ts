/**
 * E1.5 — o modelo do agente saiu do ar: o lead NÃO fica no silêncio.
 * `ai.atender` manda a mensagem de transferência, sai pela porta `humano` e
 * deixa o motivo interno; `ai.agent` para com o motivo à vista.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  conversation: { findFirst: vi.fn() },
  contact: { findFirst: vi.fn(), update: vi.fn() },
  // A etapa é resolvida no FUNIL REAL da conta, e a transferência por time lê
  // o time com os membros ativos.
  tag: { findFirst: vi.fn() },
  team: { findFirst: vi.fn() },
  flowRunStep: { create: vi.fn(), count: vi.fn() },
}));

vi.mock('../../config/database', () => ({ prisma: prismaMock }));
vi.mock('../../utils/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const runAgentMock = vi.hoisted(() => vi.fn());
vi.mock('../ai-agent.service', () => ({
  aiAgentService: { run: runAgentMock },
  AVAILABLE_TOOLS: {},
}));

const sendMock = vi.hoisted(() => vi.fn());
vi.mock('../whatsapp-send.service', () => ({ whatsappSendService: { send: sendMock } }));

const addLabelMock = vi.hoisted(() => vi.fn());
const resolveTagMock = vi.hoisted(() => vi.fn());
const assignMock = vi.hoisted(() => vi.fn());
const assignToTeamMock = vi.hoisted(() => vi.fn());
const updateStatusMock = vi.hoisted(() => vi.fn());
const resolveMock = vi.hoisted(() => vi.fn());
vi.mock('../conversation.service', () => ({
  conversationService: {
    addLabel: addLabelMock,
    // Continua mockado de propósito: o teste prova que NÃO é mais chamado.
    resolveOrCreateTagByLabel: resolveTagMock,
    assign: assignMock,
    assignToTeam: assignToTeamMock,
    updateStatus: updateStatusMock,
    resolve: resolveMock,
  },
}));

const listOnlineMock = vi.hoisted(() => vi.fn());
vi.mock('../agent-availability.service', () => ({
  agentAvailabilityService: { listOnline: listOnlineMock },
}));
const pickAssigneeMock = vi.hoisted(() => vi.fn());
vi.mock('../team.service', () => ({ teamService: { pickAssignee: pickAssigneeMock } }));
vi.mock('../attachment-storage.service', () => ({ attachmentStorageService: {} }));
vi.mock('../ai/transcription', () => ({ transcribe: vi.fn() }));

import { NODE_CATALOG } from './nodes';
import type { NodeContext } from './types';

const atender = NODE_CATALOG['ai.atender'];
const agente = NODE_CATALOG['ai.agent'];

const ctx = (over: Partial<NodeContext> = {}): NodeContext =>
  ({
    accountId: 'acc-1', runId: 'run-1', flowId: 'flow-1', conversationId: 'conv-1',
    shadow: false, actorId: 'flow:flow-1', vars: { mensagens: [{ content: 'oi' }] }, ...over,
  }) as NodeContext;

const falhaDeModelo = (motivo: 'modelo_indisponivel' | 'erro_modelo') => ({
  text: '', efeitos: {}, structured: { rota: 'humano', transferir_para_humano: true, mensagem_de_resposta: '' },
  toolCalls: [], execucoesDeFerramentas: [], hits: [], attempts: 0, model: 'gpt-5-mini', provider: 'openai',
  usage: { inputTokens: 0, outputTokens: 0, usdEstimate: 0, priced: true },
  rota: 'humano', motivoTransferencia: motivo, erroDoModelo: "404 The model 'gpt-5-mini' has been deprecated",
});

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.conversation.findFirst.mockResolvedValue({ assigneeId: null });
  sendMock.mockResolvedValue({ messageId: 'm1', status: 'sent' });
});

describe('ai.atender com o modelo fora do ar', () => {
  const no = { id: 'at', type: 'ai.atender', config: { agentId: 'ag-1', mensagemAoTransferir: 'Vou chamar alguém da equipe.' } };

  it('manda a mensagem de transferência, sai por "humano" com motivo modelo_indisponivel', async () => {
    runAgentMock.mockResolvedValue(falhaDeModelo('modelo_indisponivel'));
    const r = await atender.execute(no, ctx());
    expect(runAgentMock.mock.calls[0][0].tratarErroDeModelo).toBe(true);
    expect(sendMock.mock.calls[0][1].content).toBe('Vou chamar alguém da equipe.');
    expect(r.branch).toBe('humano');
    expect(r.output).toMatchObject({ rota: 'humano', motivo: 'modelo_indisponivel', texto: 'Vou chamar alguém da equipe.' });
    expect((r.vars as Record<string, any>).transferencia).toMatchObject({ motivo: 'modelo_indisponivel' });
  });

  it('erro de parâmetro vira erro_modelo', async () => {
    runAgentMock.mockResolvedValue(falhaDeModelo('erro_modelo'));
    const r = await atender.execute(no, ctx());
    expect(r.output).toMatchObject({ motivo: 'erro_modelo' });
  });

  it('no simulador (sombra) não envia, mas devolve o mesmo caminho e o texto que o lead receberia', async () => {
    runAgentMock.mockResolvedValue(falhaDeModelo('modelo_indisponivel'));
    const r = await atender.execute(no, ctx({ shadow: true }));
    expect(sendMock).not.toHaveBeenCalled();
    expect(r.branch).toBe('humano');
    expect(r.output).toMatchObject({ motivo: 'modelo_indisponivel', texto: 'Vou chamar alguém da equipe.' });
  });
});

describe('ai.agent com o modelo fora do ar', () => {
  it('para o passo com o motivo, sem seguir com saída vazia', async () => {
    runAgentMock.mockResolvedValue(falhaDeModelo('modelo_indisponivel'));
    const r = await agente.execute({ id: 'ag', type: 'ai.agent', config: { agentId: 'ag-1' } }, ctx());
    expect(r.stop).toBe(true);
    expect(r.stopReason).toBe('modelo_indisponivel');
  });
});
