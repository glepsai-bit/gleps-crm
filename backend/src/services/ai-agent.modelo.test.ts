/**
 * E1.5 + E8.1 no ai-agent.service:
 *  - erro do modelo vira resultado (rota humano + motivo) quando o nó pede;
 *  - PATCH manual não troca modelo/raciocínio por campo vazio e audita a
 *    mudança explícita em agente provisionado.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  account: { findUnique: vi.fn(async () => ({ timezone: 'America/Sao_Paulo' })) },
  aiAgent: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  conversation: { findFirst: vi.fn() },
  message: { findMany: vi.fn(), count: vi.fn() },
}));
vi.mock('../config/database', () => ({ prisma: prismaMock }));
vi.mock('../utils/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('./ai/knowledge-index', () => ({ search: vi.fn(async () => []), formatHitsForPrompt: vi.fn(() => '') }));
const chatMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/chat', () => ({ chat: chatMock }));
const eventMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('./event.service', () => ({ eventService: eventMock }));
const modelosMock = vi.hoisted(() => ({ exigirModeloValido: vi.fn(async () => ({ ok: true })), exigirRaciocinioValido: vi.fn(async () => undefined) }));
vi.mock('./ai/modelos', () => modelosMock);
const falhaMock = vi.hoisted(() => ({ registrarFalhaDeModelo: vi.fn() }));
vi.mock('./modelos-alerta.service', () => ({ registrarFalhaDeModelo: falhaMock.registrarFalhaDeModelo }));

import { aiAgentService } from './ai-agent.service';

const agente = (over: Record<string, unknown> = {}) => ({
  id: 'ag-1', accountId: 'acc-1', name: 'Sofia', description: null, role: 'responder', systemPrompt: 'Você é a Sofia.',
  provider: 'openai', model: 'gpt-5-mini', raciocinio: 'low', temperature: 0.7, maxTokens: 1024, historyLimit: 0,
  knowledgeBaseId: null, tools: [], outputSchema: null, subAgentIds: null, active: true, knowledgeBase: null,
  specVersao: 0, ...over,
});
const erroSdk = (status: number, message: string) => Object.assign(new Error(message), { status });

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
  prismaMock.aiAgent.findMany.mockResolvedValue([]);
  prismaMock.aiAgent.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...agente(), ...data }));
});

describe('run com tratarErroDeModelo', () => {
  const entrada = { accountId: 'acc-1', agentId: 'ag-1', userMessage: 'oi' };

  it('404 do provedor vira rota humano + modelo_indisponivel, avisa e registra', async () => {
    chatMock.mockRejectedValue(erroSdk(404, "The model 'gpt-5-mini' has been deprecated"));
    const r = await aiAgentService.run({ ...entrada, tratarErroDeModelo: true, conversationId: 'c1' });
    expect(r).toMatchObject({ rota: 'humano', motivoTransferencia: 'modelo_indisponivel', model: 'gpt-5-mini' });
    expect(r.structured).toMatchObject({ rota: 'humano', transferir_para_humano: true });
    expect(falhaMock.registrarFalhaDeModelo).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'ag-1', motivo: 'modelo_indisponivel', avisar: true })
    );
  });

  it('400 de parâmetro vira erro_modelo; em sombra o push não sai', async () => {
    chatMock.mockRejectedValue(erroSdk(400, "Unsupported parameter: 'temperature'"));
    const r = await aiAgentService.run({ ...entrada, tratarErroDeModelo: true, shadow: true });
    expect(r.motivoTransferencia).toBe('erro_modelo');
    expect(falhaMock.registrarFalhaDeModelo).toHaveBeenCalledWith(expect.objectContaining({ avisar: false }));
  });

  it('erro que não é do modelo (429) continua lançando', async () => {
    chatMock.mockRejectedValue(erroSdk(429, 'rate limit'));
    await expect(aiAgentService.run({ ...entrada, tratarErroDeModelo: true })).rejects.toThrow('rate limit');
  });

  it('sem a flag (playground, especialista) o erro segue lançando', async () => {
    chatMock.mockRejectedValue(erroSdk(404, 'model not found'));
    await expect(aiAgentService.run(entrada)).rejects.toThrow('model not found');
  });
});

describe('updateManual (E8.1)', () => {
  it('modelo vazio NUNCA vira padrão do provedor, em qualquer agente', async () => {
    await aiAgentService.updateManual('acc-1', 'ag-1', { description: 'a', model: '' });
    expect(prismaMock.aiAgent.update.mock.calls[0][0].data).not.toHaveProperty('model');
    prismaMock.aiAgent.update.mockClear();
    await aiAgentService.updateManual('acc-1', 'ag-1', { description: 'b', model: null });
    expect(prismaMock.aiAgent.update.mock.calls[0][0].data).not.toHaveProperty('model');
  });

  it('agente provisionado: model/raciocinio vazios ou ausentes não mudam nada e não geram auditoria', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ specVersao: 4 }));
    await aiAgentService.updateManual('acc-1', 'ag-1', { description: 'x', model: '', raciocinio: null });
    const data = prismaMock.aiAgent.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('model');
    expect(data).not.toHaveProperty('raciocinio');
    expect(eventMock.create).not.toHaveBeenCalled();
  });

  it('agente manual: raciocinio null explícito ainda limpa (é escolha, não campo esquecido)', async () => {
    await aiAgentService.updateManual('acc-1', 'ag-1', { raciocinio: null });
    expect(prismaMock.aiAgent.update.mock.calls[0][0].data).toHaveProperty('raciocinio', null);
  });

  it('mudança EXPLÍCITA de modelo em agente provisionado passa e audita antes/depois', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ specVersao: 4 }));
    await aiAgentService.updateManual('acc-1', 'ag-1', { model: 'gpt-5.2' }, 'user-9');
    expect(prismaMock.aiAgent.update.mock.calls[0][0].data.model).toBe('gpt-5.2');
    expect(eventMock.create).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'agente.modelo_alterado_na_tela',
        actorId: 'user-9',
        payload: expect.objectContaining({
          antes: { model: 'gpt-5-mini', raciocinio: 'low' },
          depois: expect.objectContaining({ model: 'gpt-5.2' }),
        }),
      })
    );
  });

  it('trocar o provedor reinicia o modelo: o vazio passa', async () => {
    await aiAgentService.updateManual('acc-1', 'ag-1', { provider: 'anthropic', model: '' });
    expect(prismaMock.aiAgent.update.mock.calls[0][0].data).toMatchObject({ provider: 'anthropic', model: null });
  });
});
