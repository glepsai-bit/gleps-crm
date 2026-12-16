/**
 * Item 5 (spec 16/12) — o fim do turno que consultou horários, visto do `run()`.
 *
 * A consulta grava a lista inteira durante o turno; quem fecha o turno (fica só o que o lead viu) é quem
 * ENTREGA o texto. Sob teste: sem `adiarOferta` (simulador, playground) o `run` fecha com a fala final;
 * com `adiarOferta` (o bloco do fluxo) devolve `ofertaDoTurno` e não mexe; a consulta de um especialista
 * também conta; o turno que cai depois de consultar volta a oferta de antes.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  aiAgent: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  account: { findUnique: vi.fn() },
  conversation: { findFirst: vi.fn() },
  message: { findMany: vi.fn(), count: vi.fn() },
}));
const exigirModeloMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/modelos', () => ({ exigirModeloValido: exigirModeloMock, exigirRaciocinioValido: vi.fn() }));
vi.mock('../config/database', () => ({ prisma: prismaMock }));
vi.mock('../utils/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('./ai/knowledge-index', () => ({
  search: vi.fn(async () => []),
  formatHitsForPrompt: vi.fn(() => ''),
}));
vi.mock('./modelos-alerta.service', () => ({ registrarFalhaDeModelo: vi.fn(async () => undefined) }));

const chatMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/chat', () => ({ chat: chatMock }));

const agendaMock = vi.hoisted(() => ({
  catalogoDoAgente: vi.fn(),
  consultarHorarios: vi.fn(),
  reservar: vi.fn(),
  agendar: vi.fn(),
  minhaReuniao: vi.fn(),
  remarcar: vi.fn(),
  cancelar: vi.fn(),
  reservaPendente: vi.fn(),
  consultasMarcadas: vi.fn(),
  ofertaDaConversa: vi.fn(),
  valorJaDito: vi.fn(),
  fecharOfertaDoTurno: vi.fn(),
  trocarOfertaSe: vi.fn(),
}));
vi.mock('./agenda.service', () => ({ agendaService: agendaMock }));

import { aiAgentService } from './ai-agent.service';
import { calendarioSombra } from './agenda/sombra';
import type { OfertaDaConversa } from './agenda/oferta';

const ACC = 'acc-1';
const TZ = 'America/Sao_Paulo';
const AGENDA_LIGADA = { ativo: true, profissionalIds: ['u-marina'], produtoIds: ['p-botox'] };
const LUGAR = { accountId: ACC, conversationId: 'conv-1', chaveDeSombra: null, shadow: false };

const agente = (over: Record<string, unknown> = {}) => ({
  id: 'ag-1',
  accountId: ACC,
  name: 'Bia',
  description: null,
  role: 'responder',
  systemPrompt: 'Você é a Bia.',
  provider: 'openai',
  model: null,
  temperature: 0.7,
  maxTokens: 1024,
  historyLimit: 0,
  knowledgeBaseId: null,
  tools: [],
  outputSchema: null,
  subAgentIds: null,
  httpTools: null,
  memoryFields: [],
  agenda: AGENDA_LIGADA,
  raciocinio: null,
  active: true,
  knowledgeBase: null,
  ...over,
});

const respostaChat = (over: Record<string, unknown> = {}) => ({
  text: 'Tenho quinta às 9h. Pode ser?',
  toolCalls: [],
  model: 'gpt-4o-mini',
  provider: 'openai',
  usage: { inputTokens: 10, outputTokens: 5, usdEstimate: 0.0001, priced: true },
  finishReason: 'stop',
  ...over,
});

const catalogo = () => ({
  timezone: TZ,
  configuracao: { antecedenciaMinimaMinutos: 120, janelaMaximaDias: 30, passoMinutos: 30, holdMinutos: 5, etapaAoAgendar: null },
  profissionais: [{ userId: 'u-marina', nome: 'Dra. Marina', horarios: {}, intervaloMinutos: 0, google: { conectado: true, email: null, podeEscrever: true, precisaReconectar: false, motivo: null } }],
  servicos: [{ id: 'p-botox', nome: 'Botox', duracaoMinutos: 30 }],
});

const oferta = (consultadoEm: string, ids: string[]): OfertaDaConversa => ({
  horarios: ids.map((id, i) => ({
    n: i + 1,
    id,
    profissionalId: 'u-marina',
    profissional: 'Dra. Marina',
    produtoId: 'p-botox',
    servico: 'Botox',
    inicio: new Date(Date.parse('2026-12-17T12:00:00Z') + i * 3600_000).toISOString(),
  })),
  consultadoEm: new Date(consultadoEm),
  validaAte: new Date('2026-12-18T02:59:59.999Z'),
});

const ANTES = oferta('2026-12-16T10:00:00Z', ['a-1', 'a-2']);
const CONSULTADA = oferta('2026-12-16T12:00:00Z', ['c-1', 'c-2', 'c-3']);

/** A oferta gravada muda no meio do turno: a 1ª leitura é a de antes, as seguintes a da consulta. */
const consultaNoMeioDoTurno = () => {
  agendaMock.ofertaDaConversa.mockReset();
  agendaMock.ofertaDaConversa.mockResolvedValueOnce(ANTES).mockResolvedValue(CONSULTADA);
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
  prismaMock.aiAgent.findMany.mockResolvedValue([]);
  prismaMock.account.findUnique.mockResolvedValue({ timezone: TZ });
  agendaMock.catalogoDoAgente.mockResolvedValue(catalogo());
  agendaMock.reservaPendente.mockResolvedValue(null);
  agendaMock.consultasMarcadas.mockResolvedValue([]);
  agendaMock.ofertaDaConversa.mockResolvedValue(null);
  agendaMock.valorJaDito.mockResolvedValue(false);
  agendaMock.fecharOfertaDoTurno.mockResolvedValue({ leitura: { tipo: 'vistos', horarios: [] }, trocou: true });
  agendaMock.trocarOfertaSe.mockResolvedValue(true);
  calendarioSombra.__limparTudo();
  exigirModeloMock.mockResolvedValue({ ok: true, model: 'x', verificado: true });
  chatMock.mockResolvedValue(respostaChat());
});

describe('item 5 — quem entrega o texto fecha o turno', () => {
  it('sem adiarOferta (simulador, playground): o run fecha com a fala final, a lista da consulta gravada', async () => {
    consultaNoMeioDoTurno();
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1' });
    expect(agendaMock.fecharOfertaDoTurno).toHaveBeenCalledTimes(1);
    expect(agendaMock.fecharOfertaDoTurno).toHaveBeenCalledWith(
      { lugar: LUGAR, tz: TZ, antes: ANTES, consultada: CONSULTADA },
      'Tenho quinta às 9h. Pode ser?',
      'consultada'
    );
    expect(r.ofertaDoTurno).toBeUndefined();
  });

  it('com adiarOferta (o bloco do fluxo): devolve a descrição do turno e não mexe na oferta', async () => {
    consultaNoMeioDoTurno();
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1', adiarOferta: true });
    expect(r.ofertaDoTurno).toEqual({ lugar: LUGAR, tz: TZ, antes: ANTES, consultada: CONSULTADA });
    expect(agendaMock.fecharOfertaDoTurno).not.toHaveBeenCalled();
    expect(agendaMock.trocarOfertaSe).not.toHaveBeenCalled();
  });

  it('a oferta não mudou no turno (mesma consulta): nada a fechar', async () => {
    agendaMock.ofertaDaConversa.mockResolvedValue(ANTES);
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', conversationId: 'conv-1', adiarOferta: true });
    expect(r.ofertaDoTurno).toBeUndefined();
    const r2 = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', conversationId: 'conv-1' });
    expect(r2.ofertaDoTurno).toBeUndefined();
    expect(agendaMock.fecharOfertaDoTurno).not.toHaveBeenCalled();
  });

  it('a primeira consulta da conversa (antes: nenhuma) também fecha', async () => {
    agendaMock.ofertaDaConversa.mockReset();
    agendaMock.ofertaDaConversa.mockResolvedValueOnce(null).mockResolvedValue(CONSULTADA);
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1', adiarOferta: true });
    expect(r.ofertaDoTurno).toEqual({ lugar: LUGAR, tz: TZ, antes: null, consultada: CONSULTADA });
  });

  it('a leitura da oferta de antes falhou: o turno não mexe na oferta (não há o que devolver)', async () => {
    agendaMock.ofertaDaConversa.mockReset();
    agendaMock.ofertaDaConversa.mockRejectedValueOnce(new Error('banco')).mockResolvedValue(CONSULTADA);
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1' });
    expect(r.text).toBe('Tenho quinta às 9h. Pode ser?');
    expect(agendaMock.fecharOfertaDoTurno).not.toHaveBeenCalled();
  });

  it('com schema: fecha com mensagem_de_resposta, não com o JSON', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(
      agente({
        outputSchema: {
          type: 'object',
          properties: { mensagem_de_resposta: { type: 'string' }, rota: { type: 'string' } },
          required: ['mensagem_de_resposta', 'rota'],
        },
      })
    );
    chatMock.mockResolvedValue(respostaChat({ text: JSON.stringify({ mensagem_de_resposta: 'Quinta às 9h serve?', rota: 'respondeu' }) }));
    consultaNoMeioDoTurno();
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1' });
    expect(agendaMock.fecharOfertaDoTurno.mock.calls[0][1]).toBe('Quinta às 9h serve?');
  });

  it('em sombra: o lugar é o calendário da simulação', async () => {
    consultaNoMeioDoTurno();
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', shadow: true, chaveDeSombra: 'sim:1', adiarOferta: true });
    expect(r.ofertaDoTurno?.lugar).toEqual({ accountId: ACC, conversationId: null, chaveDeSombra: 'sim:1', shadow: true });
  });
});

describe('item 5 — a consulta de um especialista também conta', () => {
  it('coordenador sem agenda, com especialista: lê a oferta de antes e fecha o turno no fim', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: null, subAgentIds: ['ag-2'] }));
    prismaMock.aiAgent.findMany.mockResolvedValue([{ id: 'ag-2', name: 'Agenda', description: 'marca consultas' }]);
    consultaNoMeioDoTurno();
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1', adiarOferta: true });
    expect(agendaMock.ofertaDaConversa).toHaveBeenNthCalledWith(1, LUGAR);
    expect(r.ofertaDoTurno).toEqual({ lugar: LUGAR, tz: TZ, antes: ANTES, consultada: CONSULTADA });
  });

  it('coordenador sem agenda e sem especialista: nenhuma leitura de oferta', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: null }));
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', conversationId: 'conv-1' });
    expect(agendaMock.ofertaDaConversa).not.toHaveBeenCalled();
  });

  it('o especialista (depth 1) não fecha nada: quem fala com o lead é o coordenador', async () => {
    consultaNoMeioDoTurno();
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1', depth: 1, adiarOferta: true });
    expect(r.ofertaDoTurno).toBeUndefined();
    expect(agendaMock.fecharOfertaDoTurno).not.toHaveBeenCalled();
  });
});

describe('item 5 — o turno caiu depois de consultar', () => {
  it('exceção no meio do turno: volta a oferta de antes (troca condicional) e a exceção sobe', async () => {
    consultaNoMeioDoTurno();
    chatMock.mockRejectedValue(new Error('rede caiu'));
    await expect(aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1' })).rejects.toThrow('rede caiu');
    expect(agendaMock.trocarOfertaSe).toHaveBeenCalledWith({ lugar: LUGAR, esperado: CONSULTADA.consultadoEm, nova: ANTES });
  });

  it('erro do modelo virando transferência (tratarErroDeModelo): também volta a de antes', async () => {
    consultaNoMeioDoTurno();
    chatMock.mockRejectedValue(Object.assign(new Error('The model does not exist'), { status: 404 }));
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1', tratarErroDeModelo: true, adiarOferta: true });
    expect(r.motivoTransferencia).toBe('modelo_indisponivel');
    expect(r.ofertaDoTurno).toBeUndefined();
    expect(agendaMock.trocarOfertaSe).toHaveBeenCalledWith({ lugar: LUGAR, esperado: CONSULTADA.consultadoEm, nova: ANTES });
  });

  it('exceção antes de qualquer mudança na oferta: nada a desfazer', async () => {
    agendaMock.ofertaDaConversa.mockResolvedValue(ANTES);
    chatMock.mockRejectedValue(new Error('rede caiu'));
    await expect(aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', conversationId: 'conv-1' })).rejects.toThrow('rede caiu');
    expect(agendaMock.trocarOfertaSe).not.toHaveBeenCalled();
  });

  it('a volta falhou: a exceção original é a que sobe', async () => {
    consultaNoMeioDoTurno();
    chatMock.mockRejectedValue(new Error('rede caiu'));
    agendaMock.trocarOfertaSe.mockRejectedValue(new Error('banco fora'));
    await expect(aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'tem quinta?', conversationId: 'conv-1' })).rejects.toThrow('rede caiu');
  });
});
