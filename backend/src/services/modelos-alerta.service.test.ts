/**
 * E1.5 — job de alerta de modelo. Prisma, capacidades, validação de modelo,
 * auditoria e push mockados: o que se testa é a REGRA.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  flow: { findMany: vi.fn() },
  aiAgent: { findMany: vi.fn() },
  alertaModelo: { findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
  user: { findMany: vi.fn() },
  $executeRaw: vi.fn(),
}));
vi.mock('../config/database', () => ({ prisma: prismaMock }));
vi.mock('../utils/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const eventMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('./event.service', () => ({ eventService: eventMock }));
const pushMock = vi.hoisted(() => ({ sendToUser: vi.fn() }));
vi.mock('./push.service', () => ({ pushService: pushMock }));
const capMock = vi.hoisted(() => ({ capacidadesDe: vi.fn() }));
vi.mock('./ai/capacidades', () => ({ capacidadesDe: capMock.capacidadesDe, DEFAULT_MODEL: { openai: 'gpt-4o-mini', anthropic: 'claude-haiku-4-5' } }));
const modelosMock = vi.hoisted(() => ({ validarModelo: vi.fn() }));
vi.mock('./ai/modelos', () => ({ validarModelo: modelosMock.validarModelo }));

import {
  verificarModelos,
  rodarJobDeModelos,
  alertasDaConta,
  agentesDoGrafo,
  registrarFalhaDeModelo,
  __limparAvisosDeFalha,
} from './modelos-alerta.service';

const HOJE = new Date('2026-12-15T12:00:00Z');
const grafo = (agentId: string) => ({ nodes: [{ id: 'a', type: 'ai.atender', config: { agentId } }], edges: [] });
const agente = (id: string, model: string | null) => ({ id, accountId: 'c1', name: `Ag-${id}`, provider: 'openai', model });

beforeEach(() => {
  vi.clearAllMocks();
  __limparAvisosDeFalha();
  prismaMock.alertaModelo.findMany.mockResolvedValue([]);
  prismaMock.user.findMany.mockResolvedValue([{ id: 'u1' }]);
  modelosMock.validarModelo.mockResolvedValue({ ok: true, model: 'x', verificado: true });
  capMock.capacidadesDe.mockResolvedValue({ descontinuaEm: null });
});

describe('agentesDoGrafo', () => {
  it('pega agentes de ai.agent e ai.atender, ignora o resto', () => {
    const g = { nodes: [{ type: 'ai.agent', config: { agentId: 'a' } }, { type: 'ai.atender', config: { agentId: 'b' } }, { type: 'chat.reply', config: { agentId: 'z' } }, { type: 'ai.agent', config: {} }] };
    expect(agentesDoGrafo(g).sort()).toEqual(['a', 'b']);
    expect(agentesDoGrafo(null)).toEqual([]);
  });
});

describe('verificarModelos', () => {
  it('gpt-4.1 saindo em 14/01/2027 aparece como sai_em_breve (30 dias) com data e audita + avisa o admin', async () => {
    prismaMock.flow.findMany.mockResolvedValue([{ accountId: 'c1', graph: grafo('a1') }]);
    prismaMock.aiAgent.findMany.mockResolvedValue([agente('a1', 'gpt-4.1')]);
    capMock.capacidadesDe.mockResolvedValue({ descontinuaEm: new Date('2027-01-14') });
    const r = await verificarModelos(HOJE);
    expect(r).toMatchObject({ agentes: 1, alertas: 1, novos: 1 });
    expect(prismaMock.alertaModelo.upsert.mock.calls[0][0].create).toMatchObject({ agentId: 'a1', model: 'gpt-4.1', situacao: 'sai_em_breve' });
    expect(eventMock.create).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'agente.alerta_modelo', entityId: 'a1' }));
    expect(pushMock.sendToUser).toHaveBeenCalledTimes(1);
  });

  it('data a mais de 30 dias: sem alerta', async () => {
    prismaMock.flow.findMany.mockResolvedValue([{ accountId: 'c1', graph: grafo('a1') }]);
    prismaMock.aiAgent.findMany.mockResolvedValue([agente('a1', 'gpt-5.1')]);
    capMock.capacidadesDe.mockResolvedValue({ descontinuaEm: new Date('2027-04-01') });
    expect((await verificarModelos(HOJE)).alertas).toBe(0);
    expect(prismaMock.alertaModelo.upsert).not.toHaveBeenCalled();
  });

  it('modelo que a chave não lista = indisponivel (Sofia em gpt-5-mini)', async () => {
    prismaMock.flow.findMany.mockResolvedValue([{ accountId: 'c1', graph: grafo('a1') }]);
    prismaMock.aiAgent.findMany.mockResolvedValue([agente('a1', 'gpt-5-mini')]);
    modelosMock.validarModelo.mockResolvedValue({ ok: false, codigo: 'MODELO_INEXISTENTE', motivo: 'x' });
    await verificarModelos(HOJE);
    expect(prismaMock.alertaModelo.upsert.mock.calls[0][0].create.situacao).toBe('indisponivel');
  });

  it('data já vencida = indisponivel; sem conseguir conferir (verificado:false) não inventa alerta', async () => {
    prismaMock.flow.findMany.mockResolvedValue([{ accountId: 'c1', graph: grafo('a1') }]);
    prismaMock.aiAgent.findMany.mockResolvedValue([agente('a1', 'gpt-4o-mini')]);
    capMock.capacidadesDe.mockResolvedValue({ descontinuaEm: new Date('2026-12-01') });
    await verificarModelos(HOJE);
    expect(prismaMock.alertaModelo.upsert.mock.calls[0][0].create.situacao).toBe('indisponivel');

    prismaMock.alertaModelo.upsert.mockClear();
    capMock.capacidadesDe.mockResolvedValue({ descontinuaEm: null });
    modelosMock.validarModelo.mockResolvedValue({ ok: true, model: 'x', verificado: false, aviso: 'rede' });
    expect((await verificarModelos(HOJE)).alertas).toBe(0);
  });

  it('retorno 15/12: data vencida dá alerta mesmo se a consulta ao provedor falhar (Sofia em gpt-5-mini)', async () => {
    prismaMock.flow.findMany.mockResolvedValue([{ accountId: 'c1', graph: grafo('a1') }]);
    prismaMock.aiAgent.findMany.mockResolvedValue([agente('a1', 'gpt-5-mini')]);
    capMock.capacidadesDe.mockResolvedValue({ descontinuaEm: new Date('2026-12-11') });
    modelosMock.validarModelo.mockRejectedValue(new Error('provedor fora'));
    expect((await verificarModelos(HOJE)).alertas).toBe(1);
    expect(prismaMock.alertaModelo.upsert.mock.calls[0][0].create).toMatchObject({ model: 'gpt-5-mini', situacao: 'indisponivel' });

    // "sai em breve" também não depende do provedor responder.
    prismaMock.alertaModelo.upsert.mockClear();
    capMock.capacidadesDe.mockResolvedValue({ descontinuaEm: new Date('2027-01-05') });
    expect((await verificarModelos(HOJE)).alertas).toBe(1);
    expect(prismaMock.alertaModelo.upsert.mock.calls[0][0].create.situacao).toBe('sai_em_breve');
  });

  it('modelo null usa o padrão do provedor', async () => {
    prismaMock.flow.findMany.mockResolvedValue([{ accountId: 'c1', graph: grafo('a1') }]);
    prismaMock.aiAgent.findMany.mockResolvedValue([agente('a1', null)]);
    await verificarModelos(HOJE);
    expect(capMock.capacidadesDe).toHaveBeenCalledWith('gpt-4o-mini', 'openai');
  });

  it('alerta que já existia igual não audita nem avisa de novo; o que sumiu é apagado', async () => {
    prismaMock.flow.findMany.mockResolvedValue([{ accountId: 'c1', graph: grafo('a1') }]);
    prismaMock.aiAgent.findMany.mockResolvedValue([agente('a1', 'gpt-4.1')]);
    capMock.capacidadesDe.mockResolvedValue({ descontinuaEm: new Date('2027-01-14') });
    prismaMock.alertaModelo.findMany.mockResolvedValue([
      { agentId: 'a1', model: 'gpt-4.1', situacao: 'sai_em_breve' },
      { agentId: 'velho', model: 'gpt-5-mini', situacao: 'indisponivel' },
    ]);
    const r = await verificarModelos(HOJE);
    expect(r.novos).toBe(0);
    expect(eventMock.create).not.toHaveBeenCalled();
    expect(pushMock.sendToUser).not.toHaveBeenCalled();
    expect(prismaMock.alertaModelo.deleteMany).toHaveBeenCalledWith({ where: { agentId: { in: ['velho'] } } });
  });
});

describe('rodarJobDeModelos (lease)', () => {
  it('quem não pega a vez pula', async () => {
    prismaMock.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect(await rodarJobDeModelos(HOJE)).toEqual({ pulado: true });
    expect(prismaMock.flow.findMany).not.toHaveBeenCalled();
  });
  it('no boot a vez do dia não bloqueia: só não repete o que outra réplica rodou há menos de 10 min', async () => {
    prismaMock.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    prismaMock.flow.findMany.mockResolvedValue([]);
    expect(await rodarJobDeModelos(HOJE, { boot: true })).toMatchObject({ agentes: 0 });
    const sql = (prismaMock.$executeRaw.mock.calls[1][0] as TemplateStringsArray).join('?');
    expect(sql).toContain("interval '10 minutes'");
    // Fora do boot continua a regra diária.
    prismaMock.$executeRaw.mockClear();
    prismaMock.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect(await rodarJobDeModelos(HOJE)).toEqual({ pulado: true });
    expect((prismaMock.$executeRaw.mock.calls[1][0] as TemplateStringsArray).join('?')).not.toContain('10 minutes');
  });
  it('quem pega a vez roda', async () => {
    prismaMock.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    prismaMock.flow.findMany.mockResolvedValue([]);
    expect(await rodarJobDeModelos(HOJE)).toMatchObject({ agentes: 0 });
  });
});

describe('alertasDaConta', () => {
  it('devolve agentId, model, situacao, data e dias', async () => {
    prismaMock.alertaModelo.findMany.mockResolvedValue([{ agentId: 'a1', model: 'gpt-4.1', situacao: 'sai_em_breve', data: new Date('2027-01-14') }]);
    prismaMock.aiAgent.findMany.mockResolvedValue([{ id: 'a1', name: 'Sofia' }]);
    const [a] = await alertasDaConta('c1');
    expect(a).toMatchObject({ agentId: 'a1', agente: 'Sofia', model: 'gpt-4.1', situacao: 'sai_em_breve', data: '2027-01-14' });
    expect(typeof a.diasRestantes).toBe('number');
  });
});

describe('registrarFalhaDeModelo', () => {
  const base = { accountId: 'c1', agentId: 'a1', agente: 'Sofia', model: 'gpt-5-mini', motivo: 'modelo_indisponivel' as const, erro: '404' };
  it('audita sempre, avisa o admin no máximo 1x por hora e nunca em sombra', async () => {
    await registrarFalhaDeModelo(base);
    await registrarFalhaDeModelo(base);
    expect(eventMock.create).toHaveBeenCalledTimes(2);
    expect(pushMock.sendToUser).toHaveBeenCalledTimes(1);
    await registrarFalhaDeModelo({ ...base, agentId: 'a2', avisar: false });
    expect(pushMock.sendToUser).toHaveBeenCalledTimes(1);
  });
});
