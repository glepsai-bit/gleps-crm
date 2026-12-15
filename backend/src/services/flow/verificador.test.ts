/**
 * E3.4 / E3.2 / E7.1 — o que o NÓ faz com o resultado do verificador.
 *
 * - Rota `humano`: o lead recebe UMA mensagem — a do agente quando ela passou
 *   pelo verificador; a `transferencia.mensagemAoCliente` quando o motor a pôs
 *   no lugar (2ª falha) ou quando o agente não escreveu nada. Nunca as duas.
 * - O passo carrega `verificador` (o que foi refeito/cortado) para a tela de execuções.
 * - O toque de follow-up (`ai.agent`) que recebe a rota `encerrou` cancela o resto
 *   e, com `pediu_parar`, registra o opt-out — como o bloco "Atender".
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  conversation: { findFirst: vi.fn() },
  contact: { findFirst: vi.fn(), update: vi.fn() },
  tag: { findFirst: vi.fn() },
  flowRunStep: { create: vi.fn(), count: vi.fn() },
  flowRun: { updateMany: vi.fn() },
}));
vi.mock('../../config/database', () => ({ prisma: prismaMock }));
vi.mock('../../utils/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const runAgentMock = vi.hoisted(() => vi.fn());
vi.mock('../ai-agent.service', () => ({ aiAgentService: { run: runAgentMock }, AVAILABLE_TOOLS: {} }));
const consentMock = vi.hoisted(() => ({ isOptedOut: vi.fn(), optOut: vi.fn() }));
vi.mock('../whatsapp-consent.service', () => ({ whatsappConsentService: consentMock }));
const sendMock = vi.hoisted(() => vi.fn());
vi.mock('../whatsapp-send.service', () => ({ whatsappSendService: { send: sendMock } }));
vi.mock('../conversation.service', () => ({ conversationService: { addLabel: vi.fn(), assign: vi.fn(), resolve: vi.fn() } }));
vi.mock('../agent-availability.service', () => ({ agentAvailabilityService: { listOnline: vi.fn(async () => []) } }));
vi.mock('../team.service', () => ({ teamService: { pickAssignee: vi.fn() } }));
vi.mock('../attachment-storage.service', () => ({ attachmentStorageService: {} }));
vi.mock('../ai/transcription', () => ({ transcribe: vi.fn() }));

import { NODE_CATALOG } from './nodes';
import type { NodeContext } from './types';

const FIXA = 'Vou chamar alguém da equipe para te ajudar, um instante.';
const ctx = (over: Partial<NodeContext> = {}): NodeContext =>
  ({
    accountId: 'acc-1',
    runId: 'run-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    shadow: false,
    actorId: 'flow:flow-1',
    vars: { mensagens: [{ content: 'oi' }] },
    ...over,
  }) as NodeContext;

const resultado = (structured: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  text: 'texto cru',
  structured,
  toolCalls: [],
  hits: [],
  attempts: 1,
  model: 'gpt-4.1',
  usage: { inputTokens: 10, outputTokens: 5, usdEstimate: 0.0002, priced: true },
  ...extra,
});

const atender = NODE_CATALOG['ai.atender'];
const configTemplate = { agentId: 'ag-1', rotasSempreHumano: ['humano'], enviarTextoAoTransferir: true, mensagemAoTransferir: FIXA };
const no = (config: Record<string, unknown>) => ({ id: 'atende', type: 'ai.atender', config });

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.conversation.findFirst.mockResolvedValue({ assigneeId: null });
  prismaMock.flowRunStep.create.mockResolvedValue({});
  prismaMock.flowRunStep.count.mockResolvedValue(0);
  prismaMock.flowRun.updateMany.mockResolvedValue({ count: 0 });
  sendMock.mockResolvedValue({ messageId: 'm1', status: 'sent' });
  consentMock.isOptedOut.mockResolvedValue(false);
  consentMock.optOut.mockResolvedValue({});
});

describe('E3.4 — envio na rota humano: uma mensagem só', () => {
  it('a mensagem do agente (aprovada pelo verificador) sai; a fixa NÃO', async () => {
    runAgentMock.mockResolvedValue(
      resultado({ rota: 'humano', motivo_transferencia: 'urgencia', mensagem_de_resposta: 'Procure o pronto-socorro agora. Já avisei a equipe.' })
    );
    const r = await atender.execute(no(configTemplate), ctx());
    expect(r.branch).toBe('humano');
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1].content).toBe('Procure o pronto-socorro agora. Já avisei a equipe.');
    expect(r.output).toMatchObject({ textoDoAgenteEnviado: true });
  });

  it('o motor trocou pela mensagem fixa (2ª falha): ela sai uma vez, e o passo mostra o verificador', async () => {
    const verificador = [{ regra: 'transferencia_mal_formada', trecho: 'Qual seu nome?', acao: 'mensagem_fixa' }];
    runAgentMock.mockResolvedValue(
      resultado({ rota: 'humano', motivo_transferencia: 'item_1', mensagem_de_resposta: FIXA }, { verificador })
    );
    const r = await atender.execute(no(configTemplate), ctx());
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1].content).toBe(FIXA);
    expect((r.output as Record<string, unknown>).verificador).toEqual(verificador);
  });

  it('transferido pelo verificador (motivo interno): humano, mensagem fixa uma vez, motivo no passo', async () => {
    runAgentMock.mockResolvedValue(
      resultado(
        { rota: 'humano', motivo_transferencia: 'verificador', mensagem_de_resposta: FIXA },
        { motivoInternoDeTransferencia: 'verificador', verificador: [{ regra: 'marcado_sem_agendar', trecho: 'Está marcada.', acao: 'transferiu' }] }
      )
    );
    const r = await atender.execute(no(configTemplate), ctx());
    expect(r.branch).toBe('humano');
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(r.output).toMatchObject({ motivoTransferencia: 'verificador' });
  });

  it('agente sem mensagem: só a fixa do spec sai', async () => {
    runAgentMock.mockResolvedValue(resultado({ rota: 'humano', motivo_transferencia: 'item_1', mensagem_de_resposta: '' }));
    await atender.execute(no(configTemplate), ctx());
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1].content).toBe(FIXA);
  });
});

describe('E7.1 — toque de follow-up (ai.agent) que recebe encerrou', () => {
  const toque = NODE_CATALOG['ai.agent'];
  const noToque = { id: 'fu1_agente', type: 'ai.agent', config: { agentId: 'ag-1', objetivo: 'retomar' } };

  it('pediu_parar: para o fluxo, cancela o que dorme e registra o opt-out', async () => {
    runAgentMock.mockResolvedValue(
      resultado({ rota: 'encerrou', motivo_encerramento: 'pediu_parar', mensagem_de_resposta: 'Combinado!' })
    );
    prismaMock.flowRun.updateMany.mockResolvedValue({ count: 2 });
    prismaMock.conversation.findFirst.mockResolvedValue({ contact: { id: 'c-1', telefone: '5511999990000' } });

    const r = await toque.execute(noToque, ctx());

    expect(r.stop).toBe(true);
    expect(r.stopReason).toBe('conversa_encerrada_pelo_agente');
    expect(prismaMock.flowRun.updateMany).toHaveBeenCalledTimes(1);
    expect(consentMock.optOut).toHaveBeenCalledWith('acc-1', '5511999990000', expect.objectContaining({ source: 'agente_encerrou' }));
    expect(r.output).toMatchObject({ rota: 'encerrou', motivoEncerramento: 'pediu_parar', encerramento: { followupsCancelados: 2, optOut: 'registrado' } });
    // O texto desta rodada não vira variável: o "Responder" seguinte nem roda.
    expect((r.vars as Record<string, unknown>).agente_texto).toBe('');
  });

  it('sem_interesse: cancela, sem opt-out; em sombra nada é gravado', async () => {
    runAgentMock.mockResolvedValue(resultado({ rota: 'encerrou', motivo_encerramento: 'sem_interesse', mensagem_de_resposta: 'Tudo bem.' }));
    let r = await toque.execute(noToque, ctx());
    expect(r.stop).toBe(true);
    expect(consentMock.optOut).not.toHaveBeenCalled();
    expect(prismaMock.flowRun.updateMany).toHaveBeenCalledTimes(1);

    prismaMock.flowRun.updateMany.mockClear();
    runAgentMock.mockResolvedValue(resultado({ rota: 'encerrou', motivo_encerramento: 'pediu_parar', mensagem_de_resposta: 'ok' }));
    r = await toque.execute(noToque, ctx({ shadow: true }));
    expect(r.stop).toBe(true);
    expect(prismaMock.flowRun.updateMany).not.toHaveBeenCalled();
    expect(consentMock.optOut).not.toHaveBeenCalled();
    expect(r.output).toMatchObject({ encerramento: { optOut: 'simulado' } });
  });

  it('rota respondeu: o toque segue normal (texto vira variável)', async () => {
    runAgentMock.mockResolvedValue(resultado({ rota: 'respondeu', mensagem_de_resposta: 'Oi, conseguiu ver?' }));
    const r = await toque.execute(noToque, ctx());
    expect(r.stop).toBeUndefined();
    expect(prismaMock.flowRun.updateMany).not.toHaveBeenCalled();
    expect((r.vars as Record<string, unknown>).agente_texto).toBe('texto cru');
  });
});
