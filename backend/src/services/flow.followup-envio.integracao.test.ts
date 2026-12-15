/**
 * E7.4 — a política de envio do follow-up contra o Postgres de verdade, com o
 * relógio controlado (só `Date`).
 *
 * O toque é um run dormindo apontando para `fu1_envia` do grafo provisionado
 * (o que o worker acordaria depois das esperas e da guarda). Só o envio no
 * WhatsApp e a IA são mockados. Aceite do backlog: nenhum toque fora da janela
 * de horário nem acima do teto; provisionar com inbox Evolution e follow-up
 * devolve o aviso.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sendMock = vi.hoisted(() => vi.fn());
vi.mock('./whatsapp-send.service', () => ({ whatsappSendService: { send: sendMock } }));
vi.mock('./ai-agent.service', () => ({ aiAgentService: { run: vi.fn() }, AVAILABLE_TOOLS: {} }));

import { prisma } from '../config/database';

/** O relógio anda (ver beforeEach): compara instantes com tolerância de 1 min. */
const quase = (d: Date | null | undefined, iso: string) => Math.abs(d!.getTime() - new Date(iso).getTime()) < 60_000;
import { flowService } from './flow.service';
import { followupPolitica } from './flow/followup-politica';
import { montarGrafo } from './provisionar/template-fluxo';
import { validarSpec } from './provisionar/spec';
import { SPEC_CLINICA } from './provisionar/fixtures.test-util';

const AGENT = '11111111-1111-4111-8111-111111111111';
const ETAPAS = { atender: 'em-atendimento', agendar: 'agendado', transferir: 'com-humano', terminais: ['fechado', 'perdido'] };
// Quarta-feira 10/06/2026, 12:00 em São Paulo (UTC-3).
const MEIO_DIA = new Date('2026-06-10T15:00:00Z');
const horas = (n: number) => n * 3_600_000;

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

/** Conta + conversa + fluxo provisionado + um toque 1 pronto para acordar. */
async function cenario(opcoes: { leadEscreveuHaHoras?: number; politica?: object } = {}) {
  const graph = montarGrafo({ agentId: AGENT, spec: validarSpec(SPEC_CLINICA), etapas: ETAPAS });
  const account = await comRetry(() =>
    prisma.account.create({
      data: { nome: 'Clínica Teste', timezone: 'America/Sao_Paulo', ...(opcoes.politica ? { followupPolitica: opcoes.politica } : {}) },
    })
  );
  const inbox = await comRetry(() =>
    prisma.inbox.create({ data: { accountId: account.id, name: 'WhatsApp', channelType: 'whatsapp', active: true } })
  );
  const contact = await comRetry(() =>
    prisma.contact.create({ data: { accountId: account.id, nome: 'Lead', telefone: '5511999990000' } })
  );
  const conversation = await comRetry(() =>
    prisma.conversation.create({ data: { accountId: account.id, inboxId: inbox.id, contactId: contact.id, status: 'open' } })
  );
  const flow = await comRetry(() =>
    prisma.flow.create({ data: { accountId: account.id, name: 'Atendimento', status: 'active', graph: graph as never } })
  );
  const escreveu = opcoes.leadEscreveuHaHoras ?? 6;
  await comRetry(() =>
    prisma.message.create({
      data: {
        conversationId: conversation.id,
        senderType: 'customer',
        content: 'quanto custa?',
        contentType: 'text',
        createdAt: new Date(MEIO_DIA.getTime() - horas(escreveu)),
      },
    })
  );
  return { account, inbox, contact, conversation, flow };
}

async function toqueDormindo(c: Awaited<ReturnType<typeof cenario>>, extra: Record<string, unknown> = {}) {
  return comRetry(() =>
    prisma.flowRun.create({
      data: {
        accountId: c.account.id,
        flowId: c.flow.id,
        conversationId: c.conversation.id,
        status: 'sleeping',
        runAfter: new Date(MEIO_DIA.getTime() - 1000),
        resumeNodeId: 'fu1_envia',
        context: { agente: { mensagem_de_resposta: 'Oi! Conseguiu ver o valor?' }, ...extra } as never,
      },
    })
  );
}

const acordar = async () => {
  await flowService.processDueRuns();
};

beforeEach(() => {
  vi.clearAllMocks();
  // shouldAdvanceTime: com o relógio congelado o Prisma/pg nunca vence os próprios prazos e o teste trava.
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  vi.setSystemTime(MEIO_DIA);
  sendMock.mockResolvedValue({ messageId: 'm1', status: 'sent' });
});
afterEach(() => vi.useRealTimers());

describe('E7.4 — envio do toque de follow-up', () => {
  it('dentro da janela de horário, de 24 h e do teto: envia, e a mensagem sai marcada como follow-up', async () => {
    const c = await cenario();
    const run = await toqueDormindo(c);
    await acordar();

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1].content).toBe('Oi! Conseguiu ver o valor?');
    expect(sendMock.mock.calls[0][1].metadata).toMatchObject({ followup: true });
    // Enviou o toque 1 e o run segue para a espera do toque 2 (a clínica tem 2 toques).
    const depois = await prisma.flowRun.findUnique({ where: { id: run.id } });
    expect(depois!.status).toBe('sleeping');
    expect(depois!.resumeNodeId).toBe('fu2_guarda');
  });

  it('fora da janela de horário (22:00 local): NÃO envia, dorme até 08:00 do dia seguinte e então envia', async () => {
    const c = await cenario({ leadEscreveuHaHoras: 1 });
    vi.setSystemTime(new Date('2026-06-11T01:00:00Z')); // quarta 22:00 local; o lead escreveu há ~13 h
    await prisma.message.updateMany({
      where: { conversationId: c.conversation.id },
      data: { createdAt: new Date('2026-06-10T23:00:00Z') },
    });
    const run = await toqueDormindo(c);
    await prisma.flowRun.update({ where: { id: run.id }, data: { runAfter: new Date('2026-06-11T00:59:00Z') } });
    await acordar();

    expect(sendMock).not.toHaveBeenCalled();
    const dormindo = await prisma.flowRun.findUnique({ where: { id: run.id } });
    expect(dormindo!.status).toBe('sleeping');
    expect(dormindo!.resumeNodeId).toBe('fu1_envia');
    expect(quase(dormindo!.runAfter, '2026-06-11T11:00:00Z')).toBe(true); // quinta 08:00 local
    const passo = await prisma.flowRunStep.findFirst({ where: { runId: run.id, nodeId: 'fu1_envia' } });
    expect(passo!.output).toMatchObject({ barrado: 'fora_da_janela_de_horario' });

    // Chega a hora: o lead escreveu quarta 20:00 local, então ainda está nas 24 h.
    vi.setSystemTime(new Date('2026-06-11T11:01:00Z'));
    await acordar();
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect((await prisma.flowRun.findUnique({ where: { id: run.id } }))!.resumeNodeId).toBe('fu2_guarda');
  });

  it('teto diário da conta: com o teto atingido o toque não sai, e vai para a primeira janela do dia seguinte', async () => {
    const c = await cenario({ politica: { tetoDiario: 2 } });
    // Dois toques de follow-up já enviados hoje (de outras conversas da mesma conta).
    const outra = await comRetry(() =>
      prisma.conversation.create({ data: { accountId: c.account.id, inboxId: c.inbox.id, contactId: c.contact.id, status: 'open' } })
    );
    for (let i = 0; i < 2; i++) {
      await comRetry(() =>
        prisma.message.create({
          data: {
            conversationId: outra.id,
            senderType: 'ai_bot',
            content: 'toque',
            contentType: 'text',
            metadata: { followup: true },
            createdAt: new Date(MEIO_DIA.getTime() - horas(1 + i)),
          },
        })
      );
    }
    // Uma resposta comum do agente hoje NÃO conta como toque.
    await comRetry(() =>
      prisma.message.create({
        data: { conversationId: outra.id, senderType: 'ai_bot', content: 'resposta', contentType: 'text', createdAt: new Date(MEIO_DIA.getTime() - horas(2)) },
      })
    );
    const run = await toqueDormindo(c);
    await acordar();

    expect(sendMock).not.toHaveBeenCalled();
    const dormindo = await prisma.flowRun.findUnique({ where: { id: run.id } });
    expect(dormindo!.status).toBe('sleeping');
    expect(quase(dormindo!.runAfter, '2026-06-11T11:00:00Z')).toBe(true);
    const passo = await prisma.flowRunStep.findFirst({ where: { runId: run.id, nodeId: 'fu1_envia' } });
    expect(passo!.output).toMatchObject({ barrado: 'teto_diario', enviadosHoje: 2, tetoDiario: 2 });
  });

  it('janela de 24 h: o lead escreveu há 30 h, no canal não oficial o toque NÃO sai e fica registrado (sem adiar)', async () => {
    const c = await cenario({ leadEscreveuHaHoras: 30 });
    const run = await toqueDormindo(c);
    await acordar();

    expect(sendMock).not.toHaveBeenCalled();
    const depois = await prisma.flowRun.findUnique({ where: { id: run.id } });
    expect(depois!.status).toBe('done');
    expect(depois!.stopReason).toBe('followup_fora_da_janela_24h');
    const passo = await prisma.flowRunStep.findFirst({ where: { runId: run.id, nodeId: 'fu1_envia' } });
    expect(passo!.output).toMatchObject({ barrado: 'fora_da_janela_24h', canal: 'nao_oficial' });
  });

  it('a conta pode liberar a janela de 24 h: o mesmo toque sai', async () => {
    const c = await cenario({ leadEscreveuHaHoras: 30, politica: { bloquearForaDe24h: false } });
    await toqueDormindo(c);
    await acordar();
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it('agente provisionado antes da regra (grafo sem nada novo) também é barrado: a regra está no envio', async () => {
    const c = await cenario({ leadEscreveuHaHoras: 30 });
    // O grafo já é o do template; o ponto é que NADA no desenho do toque carrega a regra.
    const fu = (c.flow.graph as { nodes: { id: string; config: object }[] }).nodes.find((n) => n.id === 'fu1_envia')!;
    expect(fu.config).toEqual({ texto: '{{agente.mensagem_de_resposta}}' });
    await toqueDormindo(c);
    await acordar();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('GET/PUT da política: padrão, gravação parcial e validação', async () => {
    const c = await cenario();
    expect((await followupPolitica.obter(c.account.id)).personalizada).toBe(false);
    const salvo = await followupPolitica.salvar(c.account.id, { tetoDiario: 20, janela: { inicio: '09:00', fim: '18:00' } });
    expect(salvo.politica).toMatchObject({ tetoDiario: 20, janela: { inicio: '09:00', fim: '18:00' }, bloquearForaDe24h: true });
    await expect(followupPolitica.salvar(c.account.id, { tetoDiario: -1 })).rejects.toThrow(/tetoDiario/);
    expect((await followupPolitica.obter(c.account.id)).politica.tetoDiario).toBe(20);
  });

  it('aviso de canal não oficial: conta com inbox WhatsApp (Evolution) devolve o aviso; sem inbox, nada', async () => {
    const c = await cenario();
    const aviso = await followupPolitica.avisoDeCanal(c.account.id);
    expect(aviso).toMatch(/Evolution/);
    expect(aviso).toMatch(/NÃO oficial/);
    expect(aviso).toMatch(/08:00–20:00/);
    await prisma.inbox.update({ where: { id: c.inbox.id }, data: { active: false } });
    expect(await followupPolitica.avisoDeCanal(c.account.id)).toBeNull();
  });
});
