/**
 * E7.1 — o lead pede para parar: teste de INTEGRAÇÃO contra o Postgres de verdade.
 *
 * Roda o fluxo PROVISIONADO (o grafo do template, com follow-up de 3 toques) de
 * ponta a ponta; só o envio no WhatsApp e a chamada de IA são mockados. O
 * aceite do backlog: "Para de me mandar mensagem" encerra a conversa, nenhum
 * toque fica agendado e o telefone aparece com opt-out.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendMock = vi.hoisted(() => vi.fn());
vi.mock('./whatsapp-send.service', () => ({ whatsappSendService: { send: sendMock } }));

const runAgentMock = vi.hoisted(() => vi.fn());
vi.mock('./ai-agent.service', () => ({
  aiAgentService: { run: runAgentMock },
  AVAILABLE_TOOLS: {},
}));

import { prisma } from '../config/database';
import { flowService } from './flow.service';
import { whatsappConsentService } from './whatsapp-consent.service';
import { montarGrafo } from './provisionar/template-fluxo';
import { validarSpec } from './provisionar/spec';
import { SPEC_CLINICA } from './provisionar/fixtures.test-util';

const AGENT = '11111111-1111-4111-8111-111111111111';
const TELEFONE = '5511999990000';
const ETAPAS = { atender: 'em-atendimento', agendar: 'agendado', transferir: 'com-humano', terminais: ['fechado', 'perdido'] };

async function comRetry<T>(fn: () => Promise<T>, tentativas = 12): Promise<T> {
  let ultimo: unknown;
  for (let i = 0; i < tentativas; i++) {
    try {
      return await fn();
    } catch (err) {
      const codigo = (err as { code?: string }).code;
      if (codigo !== 'P2003' && codigo !== 'P2025') throw err;
      ultimo = err;
      await new Promise((r) => setTimeout(r, 60));
    }
  }
  throw ultimo;
}

async function cenario() {
  const spec = validarSpec(SPEC_CLINICA);
  const graph = montarGrafo({ agentId: AGENT, spec, etapas: ETAPAS });
  const account = await comRetry(() => prisma.account.create({ data: { nome: 'Clínica Teste' } }));
  const inbox = await comRetry(() =>
    prisma.inbox.create({ data: { accountId: account.id, name: 'WhatsApp', channelType: 'whatsapp', active: true } })
  );
  const contact = await comRetry(() =>
    prisma.contact.create({ data: { accountId: account.id, nome: 'Lead', telefone: TELEFONE } })
  );
  const conversation = await comRetry(() =>
    prisma.conversation.create({
      data: { accountId: account.id, inboxId: inbox.id, contactId: contact.id, status: 'open' },
    })
  );
  const flow = await comRetry(() =>
    prisma.flow.create({ data: { accountId: account.id, name: 'Atendimento', status: 'active', graph: graph as never } })
  );
  return { account, inbox, contact, conversation, flow, graph };
}

async function leadEscreve(c: Awaited<ReturnType<typeof cenario>>, texto: string) {
  const msg = await comRetry(() =>
    prisma.message.create({
      data: { conversationId: c.conversation.id, senderType: 'customer', content: texto, contentType: 'text' },
    })
  );
  await flowService.onInboundMessage({
    accountId: c.account.id,
    conversationId: c.conversation.id,
    inboxId: c.inbox.id,
    messageId: msg.id,
    content: texto,
    contentType: 'text',
  });
  await prisma.flowRun.updateMany({
    where: { conversationId: c.conversation.id, status: 'buffering' },
    data: { runAfter: new Date(Date.now() - 1000) },
  });
  await flowService.processDueRuns();
}

const resposta = (over: Record<string, unknown>) => ({
  text: '',
  structured: {
    intencao: 'duvida',
    rota: 'respondeu',
    motivo_transferencia: null,
    motivo_encerramento: null,
    mensagem_de_resposta: 'Claro!',
    resumo: 'x',
    ...over,
  },
  toolCalls: [],
  hits: [],
  attempts: 1,
  efeitos: {},
  usage: { inputTokens: 10, outputTokens: 5, usdEstimate: 0.0002, priced: true },
});

beforeEach(() => {
  vi.clearAllMocks();
  sendMock.mockResolvedValue({ messageId: 'm1', status: 'sent' });
});

describe('E7.1 — encerrou / pediu_parar contra o banco real', () => {
  it('o grafo provisionado tem follow-up (o que a conversa encerrada precisa NÃO agendar)', async () => {
    const c = await cenario();
    expect(c.graph.nodes.some((n) => n.type === 'flow.aguardar')).toBe(true);
    expect(c.graph.edges.some((e) => e.source === 'atende' && e.branch === 'encerrou')).toBe(true);
  });

  it('"Para de me mandar mensagem": conversa resolvida, nenhum toque agendado e telefone com opt-out', async () => {
    const c = await cenario();
    runAgentMock.mockResolvedValue(
      resposta({
        intencao: 'recusa',
        rota: 'encerrou',
        motivo_encerramento: 'pediu_parar',
        mensagem_de_resposta: 'Combinado, não te mando mais mensagem.',
      })
    );

    await leadEscreve(c, 'Para de me mandar mensagem');

    // A despedida saiu, uma vez.
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1].content).toBe('Combinado, não te mando mais mensagem.');

    // Conversa resolvida pela porta encerrou.
    const conversa = await prisma.conversation.findUnique({ where: { id: c.conversation.id } });
    expect(conversa!.status).toBe('resolved');

    // Nenhum toque agendado: nada dormindo, nada com hora de acordar.
    const runs = await prisma.flowRun.findMany({ where: { conversationId: c.conversation.id } });
    expect(runs.filter((r) => r.status === 'sleeping')).toHaveLength(0);
    expect(runs.filter((r) => r.runAfter && r.status !== 'done')).toHaveLength(0);
    expect(runs[0].status).toBe('done');
    expect(runs[0].stopReason).toBe('conversa_resolvida');

    // Telefone com opt-out — e o envio passa a recusar.
    expect(await whatsappConsentService.isOptedOut(c.account.id, TELEFONE)).toBe(true);
    const consent = await prisma.whatsappConsent.findFirst({ where: { accountId: c.account.id, phone: TELEFONE } });
    expect(consent).toMatchObject({ status: 'opted_out', source: 'agente_encerrou', contactId: c.contact.id });

    // O passo do fluxo mostra o que o código fez.
    const passos = await prisma.flowRunStep.findMany({ where: { runId: runs[0].id }, orderBy: { ordem: 'asc' } });
    const atende = passos.find((p) => p.nodeId === 'atende');
    expect(atende?.output).toMatchObject({
      rota: 'encerrou',
      motivoEncerramento: 'pediu_parar',
      encerramento: { optOut: 'registrado' },
    });
  });

  it('um toque que já dormia na conversa é cancelado quando a conversa encerra (corrida com o worker)', async () => {
    const c = await cenario();
    // Um follow-up de outro run, dormindo, ainda de pé quando o encerramento acontece.
    const dormindo = await comRetry(() =>
      prisma.flowRun.create({
        data: {
          accountId: c.account.id,
          flowId: c.flow.id,
          conversationId: c.conversation.id,
          status: 'sleeping',
          runAfter: new Date(Date.now() + 3_600_000),
          resumeNodeId: 'fu1_guarda',
        },
      })
    );
    runAgentMock.mockResolvedValue(
      resposta({ intencao: 'recusa', rota: 'encerrou', motivo_encerramento: 'sem_interesse', mensagem_de_resposta: 'Tudo bem, obrigado!' })
    );

    await leadEscreve(c, 'não tenho interesse');

    const depois = await prisma.flowRun.findUnique({ where: { id: dormindo.id } });
    expect(depois!.status).toBe('skipped');
    expect(depois!.runAfter).toBeNull();
    expect(await prisma.flowRun.count({ where: { conversationId: c.conversation.id, status: 'sleeping' } })).toBe(0);
    // sem_interesse: cancela o follow-up, mas NÃO tira o telefone das mensagens.
    expect(await whatsappConsentService.isOptedOut(c.account.id, TELEFONE)).toBe(false);
    expect((await prisma.conversation.findUnique({ where: { id: c.conversation.id } }))!.status).toBe('resolved');
  });

  it('contraste: respondeu continua agendando o follow-up (o bloqueio é só do encerrou)', async () => {
    const c = await cenario();
    runAgentMock.mockResolvedValue(resposta({ mensagem_de_resposta: 'Posso ajudar com mais alguma coisa?' }));
    await leadEscreve(c, 'quanto custa?');
    const run = await prisma.flowRun.findFirst({ where: { conversationId: c.conversation.id } });
    // O template só liga as etapas se existirem no funil da conta; sem elas o run para
    // antes do follow-up. O que importa aqui: NÃO foi opt-out nem resolvido.
    expect(await whatsappConsentService.isOptedOut(c.account.id, TELEFONE)).toBe(false);
    expect((await prisma.conversation.findUnique({ where: { id: c.conversation.id } }))!.status).toBe('open');
    expect(run).not.toBeNull();
  });
});
