/**
 * Item 5 (spec 16/12) — no fluxo, a oferta do turno fecha com o que CHEGOU ao lead.
 *
 * "Atender com IA" envia no próprio passo: fecha depois do envio, com o texto entregue — vazio quando o
 * envio não saiu (humano assumiu, falhou) ou o bloco caiu. "Agente de IA" só escreve: volta a oferta de
 * antes e deixa a descrição do turno nas variáveis; o "Responder no WhatsApp" que envia é quem fecha. E o
 * relatório (item 4): `saiuPor` explícito, `parouPor` quando a resposta não saiu, `toque` no follow-up.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  conversation: { findFirst: vi.fn() },
  contact: { findFirst: vi.fn(), update: vi.fn() },
  tag: { findFirst: vi.fn() },
  team: { findFirst: vi.fn() },
  flowRunStep: { create: vi.fn(), count: vi.fn() },
}));
vi.mock('../../config/database', () => ({ prisma: prismaMock }));
vi.mock('../../utils/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const runAgentMock = vi.hoisted(() => vi.fn());
vi.mock('../ai-agent.service', () => ({ aiAgentService: { run: runAgentMock }, AVAILABLE_TOOLS: {} }));

const fecharMock = vi.hoisted(() => vi.fn());
const trocarMock = vi.hoisted(() => vi.fn());
vi.mock('../agenda.service', () => ({
  agendaService: { estadoDaReuniao: vi.fn(), fecharOfertaDoTurno: fecharMock, trocarOfertaSe: trocarMock },
}));

const sendMock = vi.hoisted(() => vi.fn());
vi.mock('../whatsapp-send.service', () => ({ whatsappSendService: { send: sendMock } }));
vi.mock('../conversation.service', () => ({
  conversationService: { addLabel: vi.fn(), assign: vi.fn(), assignToTeam: vi.fn(), updateStatus: vi.fn(), resolve: vi.fn() },
}));
vi.mock('../agent-availability.service', () => ({ agentAvailabilityService: { listOnline: vi.fn(async () => []) } }));
vi.mock('../team.service', () => ({ teamService: { pickAssignee: vi.fn() } }));
vi.mock('../attachment-storage.service', () => ({ attachmentStorageService: {} }));
vi.mock('../ai/transcription', () => ({ transcribe: vi.fn() }));
const avaliarMock = vi.hoisted(() => vi.fn());
vi.mock('./followup-politica', () => ({ followupPolitica: { avaliar: avaliarMock } }));

import { NODE_CATALOG } from './nodes';
import type { NodeContext } from './types';
import type { OfertaDaConversa } from '../agenda/oferta';
import type { OfertaDoTurno } from '../agenda/oferta-do-turno';

const atender = NODE_CATALOG['ai.atender'];
const agenteDeIa = NODE_CATALOG['ai.agent'];
const responder = NODE_CATALOG['chat.reply'];

const ctx = (over: Partial<NodeContext> = {}): NodeContext =>
  ({
    accountId: 'acc-1',
    runId: 'run-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    shadow: false,
    actorId: 'flow:flow-1',
    vars: { mensagens: [{ content: 'tem horário na quinta?' }] },
    ...over,
  }) as NodeContext;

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

const TURNO: OfertaDoTurno = {
  lugar: { accountId: 'acc-1', conversationId: 'conv-1', chaveDeSombra: null, shadow: false },
  tz: 'America/Sao_Paulo',
  antes: oferta('2026-12-16T10:00:00Z', ['a-1']),
  consultada: oferta('2026-12-16T12:00:00Z', ['c-1', 'c-2']),
};

const resultado = (structured: Record<string, unknown> | null, over: Record<string, unknown> = {}) => ({
  text: typeof structured?.mensagem_de_resposta === 'string' ? structured.mensagem_de_resposta : 'texto',
  structured,
  efeitos: {},
  toolCalls: [{ id: 't1', name: 'consultar_horarios', arguments: {} }],
  execucoesDeFerramentas: [],
  hits: [],
  attempts: 1,
  model: 'gpt-4o-mini',
  usage: { inputTokens: 10, outputTokens: 5, usdEstimate: 0.0002, priced: true },
  ...over,
});

const saida = (r: { output?: unknown }) => r.output as Record<string, unknown>;
/** A descrição como o run a guarda (JSON), com a fala do "Agente de IA" que consultou. */
const guardada = (t: OfertaDoTurno = TURNO, fala = 'Tenho quinta às 9h.') => JSON.parse(JSON.stringify({ ...t, fala }));
const turnoDe = (r: { output?: unknown }) => saida(r).turno as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.conversation.findFirst.mockResolvedValue({ assigneeId: null });
  prismaMock.flowRunStep.create.mockResolvedValue({});
  prismaMock.flowRunStep.count.mockResolvedValue(0);
  prismaMock.tag.findFirst.mockResolvedValue(null);
  sendMock.mockResolvedValue({ messageId: 'm1', status: 'sent' });
  fecharMock.mockResolvedValue({ leitura: { tipo: 'vistos', horarios: [] }, trocou: true });
  trocarMock.mockResolvedValue(true);
  avaliarMock.mockResolvedValue({ veredito: { ok: true }, canal: 'whatsapp', enviadosHoje: 0, tetoDiario: 100 });
});

// ============================================
describe('Atender com IA — fecha a oferta com o que chegou ao lead', () => {
  const no = { id: 'a', type: 'ai.atender', config: { agentId: 'ag-1' } };

  it('pede ao motor para adiar o fechamento; fecha DEPOIS do envio, com o texto enviado', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h ou às 10h.', rota: 'respondeu' }, { ofertaDoTurno: TURNO }));
    const r = await atender.execute(no, ctx());
    expect(runAgentMock.mock.calls[0][0].adiarOferta).toBe(true);
    expect(fecharMock).toHaveBeenCalledWith(TURNO, 'Tenho quinta às 9h ou às 10h.', 'consultada');
    expect(sendMock.mock.invocationCallOrder[0]).toBeLessThan(fecharMock.mock.invocationCallOrder[0]);
    expect(saida(r).saiuPor).toBe('respondeu');
  });

  it('humano assumiu antes do envio: nada chegou ao lead — fecha com texto vazio; saiuPor null, parouPor', async () => {
    prismaMock.conversation.findFirst.mockResolvedValue({ assigneeId: 'u-1' });
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h.', rota: 'respondeu' }, { ofertaDoTurno: TURNO }));
    const r = await atender.execute(no, ctx());
    expect(r.stop).toBe(true);
    expect(fecharMock).toHaveBeenCalledWith(TURNO, '', 'consultada');
    expect(saida(r)).toMatchObject({ saiuPor: null, parouPor: 'humano_assumiu_durante_o_fluxo' });
    expect(turnoDe(r).resposta).toBeNull();
  });

  it('o envio falhou: fecha com texto vazio', async () => {
    sendMock.mockResolvedValue({ messageId: null, status: 'failed', error: { code: 'sem_sessao' } });
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h.', rota: 'respondeu' }, { ofertaDoTurno: TURNO }));
    const r = await atender.execute(no, ctx());
    expect(fecharMock).toHaveBeenCalledWith(TURNO, '', 'consultada');
    expect(saida(r).parouPor).toBe('envio_falhou:sem_sessao');
  });

  it('o bloco caiu no meio (exceção no envio): fecha com texto vazio e a exceção sobe', async () => {
    sendMock.mockRejectedValue(new Error('evolution fora'));
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h.', rota: 'respondeu' }, { ofertaDoTurno: TURNO }));
    await expect(atender.execute(no, ctx())).rejects.toThrow('evolution fora');
    expect(fecharMock).toHaveBeenCalledWith(TURNO, '', 'consultada');
  });

  it('assunto sempre-humano: fecha com o aviso que saiu (sem horário: volta a de antes); saiuPor humano', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h.', rota: 'financeiro' }, { ofertaDoTurno: TURNO }));
    const r = await atender.execute(
      { ...no, config: { agentId: 'ag-1', rotasSempreHumano: ['financeiro'], mensagemAoTransferir: 'Vou te passar para a equipe.' } },
      ctx()
    );
    expect(r.branch).toBe('humano');
    expect(fecharMock).toHaveBeenCalledWith(TURNO, 'Vou te passar para a equipe.', 'consultada');
    expect(saida(r).saiuPor).toBe('humano');
    expect(saida(r).parouPor).toBeUndefined();
    expect(turnoDe(r).resposta).toBe('Vou te passar para a equipe.');
  });

  it('assunto sempre-humano com o envio barrado: resposta do turno null e o porquê em parouPor', async () => {
    prismaMock.conversation.findFirst.mockResolvedValue({ assigneeId: 'u-1' });
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'x', rota: 'financeiro' }, { ofertaDoTurno: TURNO }));
    const r = await atender.execute(
      { ...no, config: { agentId: 'ag-1', rotasSempreHumano: ['financeiro'], mensagemAoTransferir: 'Vou te passar para a equipe.' } },
      ctx()
    );
    expect(r.branch).toBe('humano');
    expect(fecharMock).toHaveBeenCalledWith(TURNO, '', 'consultada');
    expect(saida(r)).toMatchObject({ saiuPor: 'humano', parouPor: 'humano_assumiu_durante_o_fluxo' });
    expect(turnoDe(r).resposta).toBeNull();
  });

  it('modelo fora do ar: o motor já voltou a oferta (sem ofertaDoTurno); saiuPor humano', async () => {
    runAgentMock.mockResolvedValue(
      resultado(
        { rota: 'humano', transferir_para_humano: true, mensagem_de_resposta: '' },
        { text: '', motivoTransferencia: 'modelo_indisponivel', erroDoModelo: '404', toolCalls: [] }
      )
    );
    const r = await atender.execute({ ...no, config: { agentId: 'ag-1', mensagemAoTransferir: 'Um instante.' } }, ctx());
    expect(fecharMock).not.toHaveBeenCalled();
    expect(saida(r).saiuPor).toBe('humano');
    expect(turnoDe(r).resposta).toBe('Um instante.');
  });

  it('em sombra o envio é simulado: fecha com o texto (no calendário da simulação)', async () => {
    const emSombra = { ...TURNO, lugar: { ...TURNO.lugar, shadow: true } };
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h.', rota: 'respondeu' }, { ofertaDoTurno: emSombra }));
    await atender.execute(no, ctx({ shadow: true }));
    expect(sendMock).not.toHaveBeenCalled();
    expect(fecharMock).toHaveBeenCalledWith(emSombra, 'Tenho quinta às 9h.', 'consultada');
  });

  it('turno sem consulta: nada a fechar', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Oi!', rota: 'respondeu' }));
    await atender.execute(no, ctx());
    expect(fecharMock).not.toHaveBeenCalled();
  });

  it('o fechamento falhou: o atendimento segue (best-effort)', async () => {
    fecharMock.mockRejectedValue(new Error('banco'));
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h.', rota: 'respondeu' }, { ofertaDoTurno: TURNO }));
    const r = await atender.execute(no, ctx());
    expect(r.branch).toBe('respondeu');
  });
});

// ============================================
describe('Agente de IA + Responder no WhatsApp — o toque fecha no envio', () => {
  const no = { id: 'fu1_agente', type: 'ai.agent', config: { agentId: 'ag-1' } };
  const envia = { id: 'fu1_envia', type: 'chat.reply', config: {} };

  it('o agente consultou: volta a oferta de antes até o envio e guarda a descrição (JSON) nas variáveis', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h.' }, { ofertaDoTurno: TURNO }));
    const r = await agenteDeIa.execute(no, ctx());
    expect(runAgentMock.mock.calls[0][0].adiarOferta).toBe(true);
    expect(trocarMock).toHaveBeenCalledWith({ lugar: TURNO.lugar, esperado: TURNO.consultada.consultadoEm, nova: TURNO.antes });
    const descricao = (r.vars as Record<string, unknown>).__ofertaDoToque as Record<string, unknown>;
    expect(JSON.parse(JSON.stringify(descricao))).toEqual(descricao);
    expect((descricao.consultada as Record<string, unknown>).consultadoEm).toBe('2026-12-16T12:00:00.000Z');
    // Só o envio que entregar ESTA fala fecha a oferta.
    expect(descricao.fala).toBe('Tenho quinta às 9h.');
    expect(saida(r).saiuPor).toBeNull();
  });

  it('o envio do texto fecha a oferta com o texto que saiu (modo "antes") e limpa a variável', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h.' }, { ofertaDoTurno: TURNO }));
    const c = ctx();
    const r1 = await agenteDeIa.execute(no, c);
    // Como o run guarda: JSON (datas em ISO).
    Object.assign(c.vars, JSON.parse(JSON.stringify(r1.vars)));
    const r2 = await responder.execute(envia, c);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(fecharMock).toHaveBeenCalledWith(TURNO, 'Tenho quinta às 9h.', 'antes');
    expect(r2.vars).toEqual({ __ofertaDoToque: null });
  });

  it('um envio que não leva a fala do agente (aviso fixo) não fecha nem consome a descrição; o que leva, fecha', async () => {
    const c = ctx({ vars: { mensagens: [], __ofertaDoToque: guardada() } });
    const r1 = await responder.execute({ id: 'aviso', type: 'chat.reply', config: { texto: 'Oi de novo!' } }, c);
    expect(fecharMock).not.toHaveBeenCalled();
    expect(r1.vars).toBeUndefined();
    // A interpolação pode pôr texto em volta da fala (e quebrar linha diferente): ainda é a fala.
    const r2 = await responder.execute({ id: 'resposta', type: 'chat.reply', config: { texto: 'Oi, Ana!\n\nTenho   quinta às 9h.' } }, c);
    expect(fecharMock).toHaveBeenCalledWith(TURNO, 'Oi, Ana!\n\nTenho   quinta às 9h.', 'antes');
    expect(r2.vars).toEqual({ __ofertaDoToque: null });
  });

  it('a fala saiu sem horário da oferta: o turno fecha (fica a de antes) e a descrição é limpa; falha ao gravar: fica para o próximo envio', async () => {
    fecharMock.mockResolvedValueOnce({ leitura: { tipo: 'sem_horario' }, trocou: false });
    const c = ctx({ vars: { mensagens: [], agente: { mensagem_de_resposta: 'Tenho quinta às 9h.' }, __ofertaDoToque: guardada() } });
    expect((await responder.execute(envia, c)).vars).toEqual({ __ofertaDoToque: null });
    fecharMock.mockRejectedValueOnce(new Error('banco'));
    expect((await responder.execute(envia, c)).vars).toBeUndefined();
  });

  it('dois "Agente de IA" no mesmo toque: o segundo (que não consultou) não apaga a descrição do primeiro', async () => {
    const c = ctx();
    runAgentMock.mockResolvedValueOnce(resultado({ mensagem_de_resposta: 'Tenho quinta às 9h.' }, { ofertaDoTurno: TURNO }));
    const r1 = await agenteDeIa.execute(no, c);
    Object.assign(c.vars, JSON.parse(JSON.stringify(r1.vars)));
    runAgentMock.mockResolvedValueOnce(resultado({ classe: 'quente' }, { toolCalls: [] }));
    const r2 = await agenteDeIa.execute({ id: 'classifica', type: 'ai.agent', config: { agentId: 'ag-2', salvarEm: 'classe' } }, c);
    expect(r2.vars).not.toHaveProperty('__ofertaDoToque');
    Object.assign(c.vars, JSON.parse(JSON.stringify(r2.vars)));
    await responder.execute(envia, c);
    expect(fecharMock).toHaveBeenCalledWith(TURNO, 'Tenho quinta às 9h.', 'antes');
  });

  it('descrição de outra conversa (ou outra conta, ou outro modo) nas variáveis: ignorada e limpa — nunca troca a oferta alheia', async () => {
    for (const lugar of [
      { ...TURNO.lugar, conversationId: 'conv-de-outro' },
      { ...TURNO.lugar, accountId: 'acc-de-outro' },
      { ...TURNO.lugar, shadow: true },
    ]) {
      fecharMock.mockClear();
      const c = ctx({ vars: { mensagens: [], agente: { mensagem_de_resposta: 'Tenho quinta às 9h.' }, __ofertaDoToque: guardada({ ...TURNO, lugar }) } });
      const r = await responder.execute(envia, c);
      expect(fecharMock).not.toHaveBeenCalled();
      expect(r.vars).toEqual({ __ofertaDoToque: null });
    }
  });

  it('toque barrado pela política (adiado): nada sai, nada fecha — a oferta segue a de antes', async () => {
    const amanha = new Date(Date.now() + 86_400_000);
    avaliarMock.mockResolvedValue({
      veredito: { ok: false, motivo: 'fora_do_horario', detalhe: 'x', retomarEm: amanha },
      canal: 'whatsapp',
      enviadosHoje: 0,
      tetoDiario: 100,
    });
    const c = ctx({ vars: { mensagens: [], agente: { mensagem_de_resposta: 'Tenho quinta às 9h.' }, __ofertaDoToque: guardada() } });
    const r = await responder.execute(envia, c);
    expect(r.sleep).toBeTruthy();
    expect(sendMock).not.toHaveBeenCalled();
    expect(fecharMock).not.toHaveBeenCalled();
  });

  it('envio que falhou não fecha', async () => {
    sendMock.mockResolvedValue({ messageId: null, status: 'failed', error: { code: 'x' } });
    const c = ctx({ vars: { mensagens: [], agente: { mensagem_de_resposta: 'Tenho quinta às 9h.' }, __ofertaDoToque: guardada() } });
    await responder.execute(envia, c);
    expect(fecharMock).not.toHaveBeenCalled();
  });

  it('em sombra: o envio simulado fecha', async () => {
    const emSombra = { ...TURNO, lugar: { ...TURNO.lugar, shadow: true } };
    const c = ctx({ shadow: true, vars: { mensagens: [], agente: { mensagem_de_resposta: 'Tenho quinta às 9h.' }, __ofertaDoToque: guardada(emSombra) } });
    await responder.execute(envia, c);
    expect(fecharMock).toHaveBeenCalledWith(emSombra, 'Tenho quinta às 9h.', 'antes');
  });

  it('variável adulterada ou ausente: o envio não mexe na oferta', async () => {
    const c = ctx({ vars: { mensagens: [], agente: { mensagem_de_resposta: 'oi' }, __ofertaDoToque: { lugar: 'x' } } });
    await responder.execute(envia, c);
    expect(fecharMock).not.toHaveBeenCalled();
  });

  it('toque seguinte sem consulta: a descrição do toque anterior fica, mas o envio do texto novo não a fecha', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Ainda tem interesse?' }));
    const c = ctx({ vars: { mensagens: [{ content: 'oi' }], __toque: 2, __ofertaDoToque: guardada() } });
    const r = await agenteDeIa.execute(no, c);
    expect(r.vars).not.toHaveProperty('__ofertaDoToque');
    expect(trocarMock).not.toHaveBeenCalled();
    Object.assign(c.vars, JSON.parse(JSON.stringify(r.vars)));
    await responder.execute(envia, c);
    expect(sendMock.mock.calls[0][1].content).toBe('Ainda tem interesse?');
    expect(fecharMock).not.toHaveBeenCalled();
  });

  it('encerrou: o texto não sai — volta a de antes, sem descrição; saiuPor encerrou, resposta null', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Tudo bem, até mais!', rota: 'encerrou' }, { ofertaDoTurno: TURNO }));
    const r = await agenteDeIa.execute(no, ctx());
    expect(r.stop).toBe(true);
    expect(trocarMock).toHaveBeenCalledWith({ lugar: TURNO.lugar, esperado: TURNO.consultada.consultadoEm, nova: TURNO.antes });
    expect(r.vars).not.toHaveProperty('__ofertaDoToque');
    expect(saida(r).saiuPor).toBe('encerrou');
    expect(turnoDe(r).resposta).toBeNull();
  });
});

// ============================================
describe('Agente de IA — o turno do relatório (item 4)', () => {
  const no = { id: 'fu2_agente', type: 'ai.agent', config: { agentId: 'ag-1' } };

  it('num toque de follow-up (o run acordou) o lead não disse nada novo: lead vazio e o número do toque', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Conseguiu ver?' }));
    const r = await agenteDeIa.execute(no, ctx({ vars: { mensagens: [{ content: 'fala antiga do lead' }], __toque: 2 } }));
    expect(turnoDe(r).lead).toBe('');
    expect(saida(r).toque).toBe(2);
    // O motor continua recebendo a mensagem agrupada (o contexto do toque não muda aqui).
    expect(runAgentMock.mock.calls[0][0].userMessage).toBe('fala antiga do lead');
  });

  it('fora de toque (o run não dormiu): o lead é a mensagem agrupada, sem `toque`', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Oi!' }));
    const r = await agenteDeIa.execute(no, ctx());
    expect(turnoDe(r).lead).toBe('tem horário na quinta?');
    expect(saida(r).toque).toBeUndefined();
  });

  it('modelo fora do ar: ninguém transfere aqui — rota null, saiuPor null, parouPor falha_do_modelo', async () => {
    runAgentMock.mockResolvedValue(
      resultado(
        { rota: 'humano', transferir_para_humano: true, mensagem_de_resposta: '' },
        { text: '', motivoTransferencia: 'modelo_indisponivel', erroDoModelo: '404', toolCalls: [] }
      )
    );
    const r = await agenteDeIa.execute(no, ctx());
    expect(r.stop).toBe(true);
    expect(saida(r)).toMatchObject({ saiuPor: null, parouPor: 'falha_do_modelo' });
    expect(turnoDe(r).rota).toBeNull();
    expect(turnoDe(r).resposta).toBeNull();
  });

  it('o número do toque desconta os despertares do envio adiado (E7.4)', async () => {
    runAgentMock.mockResolvedValue(resultado({ mensagem_de_resposta: 'Conseguiu ver?' }));
    // 2º toque depois de um adiamento no 1º: o run acordou 3 vezes, uma delas só para reenviar.
    const r = await agenteDeIa.execute(no, ctx({ vars: { mensagens: [{ content: 'x' }], __toque: 3, __fuAdiado: 1 } }));
    expect(saida(r).toque).toBe(2);
  });
});

// ============================================
describe('Só continuar se — o teto de toques não conta o envio adiado (E7.4)', () => {
  const guarda = NODE_CATALOG['guard.conditions'];
  const no = { id: 'fu3_guarda', type: 'guard.conditions', config: { maxToques: 3, humanoAssumiu: false, conversaResolvida: false } };
  const conversa = { status: 'open', assigneeId: null, customAttributes: {}, labels: [], messages: [{ senderType: 'ai_bot' }] };

  it('3º toque depois de um adiamento (o run acordou 4 vezes): segue; o 4º toque é barrado', async () => {
    prismaMock.conversation.findFirst.mockResolvedValue(conversa);
    const terceiro = await guarda.execute(no, ctx({ vars: { __toque: 4, __fuAdiado: 1 } }));
    expect(saida(terceiro)).toEqual({ bloqueado: false });
    const quarto = await guarda.execute(no, ctx({ vars: { __toque: 5, __fuAdiado: 1 } }));
    expect(saida(quarto)).toMatchObject({ bloqueado: true, motivos: ['teto_de_toques:4'] });
  });

  it('sem adiamento, como antes: o 3º segue, o 4º é barrado', async () => {
    prismaMock.conversation.findFirst.mockResolvedValue(conversa);
    expect(saida(await guarda.execute(no, ctx({ vars: { __toque: 3 } })))).toEqual({ bloqueado: false });
    expect(saida(await guarda.execute(no, ctx({ vars: { __toque: 4 } })))).toMatchObject({ motivos: ['teto_de_toques:4'] });
  });
});
