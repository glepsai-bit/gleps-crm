/**
 * E7.2 / E7.3 — o lembrete de consulta: quando sai e o que diz.
 *
 * Relógio controlado (só `Date`). Os três casos do backlog passam pelo MOTOR
 * (executeRun) com o grafo montado pelo template, não só pelo nó: o aceite é
 * "consulta para daqui a 5 h recebe o lembrete 2 h antes, não na hora; para
 * daqui a 2 h não recebe lembrete".
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  conversation: { findFirst: vi.fn() },
  agendaProfissional: { findFirst: vi.fn() },
  flowRunStep: { create: vi.fn(), count: vi.fn() },
}));
vi.mock('../../config/database', () => ({ prisma: prismaMock }));
vi.mock('../../utils/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../ai-agent.service', () => ({ aiAgentService: { run: vi.fn() }, AVAILABLE_TOOLS: {} }));
const estadoDaReuniaoMock = vi.hoisted(() => vi.fn());
vi.mock('../agenda.service', () => ({ agendaService: { estadoDaReuniao: estadoDaReuniaoMock } }));
const sendMock = vi.hoisted(() => vi.fn());
vi.mock('../whatsapp-send.service', () => ({ whatsappSendService: { send: sendMock } }));
vi.mock('../conversation.service', () => ({ conversationService: {} }));
vi.mock('../agent-availability.service', () => ({ agentAvailabilityService: {} }));
vi.mock('../team.service', () => ({ teamService: {} }));
vi.mock('../attachment-storage.service', () => ({ attachmentStorageService: {} }));
vi.mock('../ai/transcription', () => ({ transcribe: vi.fn() }));
vi.mock('./followup-politica', () => ({ followupPolitica: { avaliar: vi.fn() } }));

import { executeRun } from './engine';
import { planejarLembrete } from './lembrete';
import { montarGrafo, NOS, TEXTO_DO_LEMBRETE } from '../provisionar/template-fluxo';
import { validarSpec } from '../provisionar/spec';
import { SPEC_CLINICA } from '../provisionar/fixtures.test-util';
import type { FlowGraph } from './types';

const ETAPAS = { atender: 'em-atendimento', agendar: 'agendado', transferir: 'com-humano', terminais: ['fechado', 'perdido'] };
const AGENT = '11111111-1111-4111-8111-111111111111';
const H = 3_600_000;
const AGORA = new Date('2026-06-10T15:00:00Z');

const grafo = (spec = validarSpec(SPEC_CLINICA)): FlowGraph => montarGrafo({ agentId: AGENT, spec, etapas: ETAPAS });

/** O recorte do fluxo que importa: da espera até o lembrete (o resto é a conversa). */
function recorte(g: FlowGraph): FlowGraph {
  const ids = new Set<string>([NOS.aguardarReuniao, NOS.lembrete]);
  return { nodes: g.nodes.filter((n) => ids.has(n.id)), edges: g.edges.filter((e) => ids.has(e.source) && ids.has(e.target)) };
}

const reuniao = (inicio: Date, over: Record<string, unknown> = {}) => ({
  eventoId: 'ev-1',
  inicio: inicio.toISOString(),
  fim: new Date(inicio.getTime() + 30 * 60_000).toISOString(),
  data: '10/06',
  hora: '20:00',
  diaDaSemana: 'quarta-feira',
  rotulo: 'quarta-feira, 10/06 às 20:00',
  profissionalId: 'u-nat',
  profissional: 'Natiele Souza',
  servico: 'Avaliação',
  googleEventId: null,
  etapa: null,
  ...over,
});

const rodar = (g: FlowGraph, vars: Record<string, unknown>, resumeNodeId?: string | null) =>
  executeRun({
    runId: 'run-1',
    accountId: 'acc-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    shadow: false,
    graph: g,
    vars,
    // O recorte não tem gatilho: a primeira passagem entra direto na espera.
    resumeNodeId: resumeNodeId ?? NOS.aguardarReuniao,
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AGORA);
  prismaMock.flowRunStep.create.mockResolvedValue({});
  prismaMock.flowRunStep.count.mockResolvedValue(0);
  prismaMock.conversation.findFirst.mockResolvedValue({ assigneeId: null, status: 'open' });
  prismaMock.agendaProfissional.findFirst.mockResolvedValue({ nomeExibicao: 'Dra. Natiele' });
  sendMock.mockResolvedValue({ messageId: 'm1', status: 'sent' });
});
afterEach(() => vi.useRealTimers());

const estado = (inicio: Date) => estadoDaReuniaoMock.mockResolvedValue({ status: 'scheduled', inicio, fim: null });

describe('E7.2 — planejarLembrete (pura)', () => {
  const p = (faltamHoras: number) =>
    planejarLembrete({
      inicio: new Date(AGORA.getTime() + faltamHoras * H),
      agora: AGORA,
      antesHoras: 24,
      curtoHoras: 2,
      minimoHoras: 3,
      eventoId: 'ev-1',
    });

  it('a 24 h ou mais: 24 h antes (como sempre)', () => {
    expect(p(24)).toMatchObject({ regra: 'normal' });
    expect(p(72).alvo!.getTime()).toBe(AGORA.getTime() + 48 * H);
  });
  it('entre 3 h e 24 h: 2 h antes', () => {
    expect(p(5)).toMatchObject({ regra: 'curto' });
    expect(p(5).alvo!.getTime()).toBe(AGORA.getTime() + 3 * H);
    expect(p(23.9).regra).toBe('curto');
    expect(p(3).regra).toBe('curto');
  });
  it('a menos de 3 h: sem lembrete', () => {
    expect(p(2.9)).toEqual({ alvo: null, regra: 'sem_lembrete' });
    expect(p(0.5).alvo).toBeNull();
  });
  it('retomada no próprio alvo mantém o plano (não vira "2 h antes" só porque agora falta menos de 24 h)', () => {
    const inicio = new Date(AGORA.getTime() + 23.99 * H);
    const alvo = new Date(inicio.getTime() - 24 * H);
    const r = planejarLembrete({
      inicio,
      agora: AGORA,
      antesHoras: 24,
      curtoHoras: 2,
      minimoHoras: 3,
      eventoId: 'ev-1',
      guardado: { eventoId: 'ev-1', inicio: inicio.toISOString(), alvo: alvo.toISOString() },
    });
    expect(r).toEqual({ alvo, regra: 'retomada' });
  });
  it('reunião remarcada (hora diferente da guardada): decide de novo', () => {
    const inicio = new Date(AGORA.getTime() + 5 * H);
    const r = planejarLembrete({
      inicio,
      agora: AGORA,
      antesHoras: 24,
      curtoHoras: 2,
      minimoHoras: 3,
      eventoId: 'ev-1',
      guardado: { eventoId: 'ev-1', inicio: new Date(AGORA.getTime() + 72 * H).toISOString(), alvo: AGORA.toISOString() },
    });
    expect(r.regra).toBe('curto');
  });
});

describe('E7.2 — o fluxo provisionado, três casos do aceite', () => {
  it('consulta daqui a 5 h: NÃO sai na hora; dorme até 2 h antes e, ao acordar, o lembrete sai', async () => {
    const inicio = new Date(AGORA.getTime() + 5 * H);
    estado(inicio);
    const g = recorte(grafo());

    const r1 = await rodar(g, { agenda: reuniao(inicio) });
    expect(r1.status).toBe('sleeping');
    expect(r1.sleepUntil!.getTime()).toBe(inicio.getTime() - 2 * H);
    expect(r1.resumeNodeId).toBe(NOS.aguardarReuniao);
    expect(sendMock).not.toHaveBeenCalled();

    // O relógio chega no alvo (com o atraso normal do worker) e o run acorda no próprio bloco.
    vi.setSystemTime(new Date(r1.sleepUntil!.getTime() + 20_000));
    const r2 = await rodar(g, r1.vars, r1.resumeNodeId);
    expect(r2.status).toBe('done');
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][1].content).toContain('Avaliação');
  });

  it('consulta daqui a 2 h: nenhum lembrete', async () => {
    const inicio = new Date(AGORA.getTime() + 2 * H);
    estado(inicio);
    const r = await rodar(recorte(grafo()), { agenda: reuniao(inicio) });
    expect(r.status).toBe('done');
    expect(r.stopReason).toBe('sem_lembrete_antecedencia_curta');
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('consulta daqui a 3 dias: 24 h antes, e o lembrete sai ao acordar (a retomada não vira "2 h")', async () => {
    const inicio = new Date(AGORA.getTime() + 72 * H);
    estado(inicio);
    const g = recorte(grafo());
    const r1 = await rodar(g, { agenda: reuniao(inicio) });
    expect(r1.sleepUntil!.getTime()).toBe(inicio.getTime() - 24 * H);

    // Acorda 1 min depois do alvo: faltam 23 h 59 min — menos de 24 h, e AINDA assim sai (não é "2 h antes").
    vi.setSystemTime(new Date(r1.sleepUntil!.getTime() + 60_000));
    const r2 = await rodar(g, r1.vars, r1.resumeNodeId);
    expect(r2.status).toBe('done');
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it('agente já provisionado (config sem os campos novos): a regra vale igual, vem do código', async () => {
    const inicio = new Date(AGORA.getTime() + 5 * H);
    estado(inicio);
    const g = recorte(grafo());
    g.nodes = g.nodes.map((n) => (n.id === NOS.aguardarReuniao ? { ...n, config: { modo: 'antes_da_reuniao', antesHoras: 24 } } : n));
    const r = await rodar(g, { agenda: reuniao(inicio) });
    expect(r.status).toBe('sleeping');
    expect(r.sleepUntil!.getTime()).toBe(inicio.getTime() - 2 * H);
  });
});

describe('E7.3 — o texto do lembrete', () => {
  it('snapshot do texto do template (neutro quanto a gênero, com o nome de exibição)', () => {
    expect(TEXTO_DO_LEMBRETE).toMatchInlineSnapshot(
      `"Oi! Lembrete do seu horário: {{agenda.servico}}, {{agenda.rotulo}}, com {{agenda.profissionalExibicao}}. Se precisar remarcar, é só me avisar por aqui."`
    );
    expect(TEXTO_DO_LEMBRETE).not.toMatch(/marcad[oa]/);
  });

  it('a avaliação da Dra. Natiele sai com "Dra. Natiele" e sem erro de concordância', async () => {
    const inicio = new Date(AGORA.getTime() + 5 * H);
    estado(inicio);
    const g = recorte(grafo());
    const r1 = await rodar(g, { agenda: reuniao(inicio) });
    vi.setSystemTime(new Date(r1.sleepUntil!.getTime() + 1000));
    await rodar(g, r1.vars, r1.resumeNodeId);
    expect(sendMock.mock.calls[0][1].content).toBe(
      'Oi! Lembrete do seu horário: Avaliação, quarta-feira, 10/06 às 20:00, com Dra. Natiele. Se precisar remarcar, é só me avisar por aqui.'
    );
    expect(prismaMock.agendaProfissional.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'u-nat', accountId: 'acc-1' } })
    );
  });

  it('sem nome de exibição: o nome do usuário', async () => {
    prismaMock.agendaProfissional.findFirst.mockResolvedValue({ nomeExibicao: null });
    const inicio = new Date(AGORA.getTime() + 5 * H);
    estado(inicio);
    const g = recorte(grafo());
    const r1 = await rodar(g, { agenda: reuniao(inicio) });
    vi.setSystemTime(new Date(r1.sleepUntil!.getTime() + 1000));
    await rodar(g, r1.vars, r1.resumeNodeId);
    expect(sendMock.mock.calls[0][1].content).toContain('com Natiele Souza.');
  });

  it('falha ao ler o nome de exibição não derruba o lembrete: cai no nome do usuário', async () => {
    prismaMock.agendaProfissional.findFirst.mockRejectedValue(new Error('banco fora'));
    const inicio = new Date(AGORA.getTime() + 5 * H);
    estado(inicio);
    const g = recorte(grafo());
    const r1 = await rodar(g, { agenda: reuniao(inicio) });
    expect(r1.status).toBe('sleeping');
    expect((r1.vars.agenda as { profissionalExibicao: string }).profissionalExibicao).toBe('Natiele Souza');
  });
});
