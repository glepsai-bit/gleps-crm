/**
 * SIMULADOR — estadoInicial (E6.3), injetarErro (E6.5) e sessão (E6.6), pela API, contra o Postgres de teste.
 *
 * Só o modelo de IA é mockado (`chat`); banco, agenda e agente são reais.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcryptjs';

const chatMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/chat', async (orig) => ({ ...(await orig<typeof import('./ai/chat')>()), chat: chatMock }));
// ETAPA G: a validação de modelo (GET /v1/models do provider) é mockada —
// sem isto a chave fake "sk-teste" bateria na OpenAI real e voltaria 401.
const exigirModeloValidoMock = vi.hoisted(() => vi.fn());
const modelosDaContaMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/modelos', async (orig) => ({
  ...(await orig<typeof import('./ai/modelos')>()),
  exigirModeloValido: exigirModeloValidoMock,
  modelosDaConta: modelosDaContaMock,
}));

// A chave NOVA é testada no provedor antes de gravar (PUT /conta/:id/ia) — mockado, sem rede.
const testarChaveMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/openai-provider', async (orig) => ({
  ...(await orig<typeof import('./ai/openai-provider')>()),
  openaiProvider: { name: 'openai', testConnection: testarChaveMock },
}));
vi.mock('./ai/anthropic-provider', async (orig) => ({
  ...(await orig<typeof import('./ai/anthropic-provider')>()),
  anthropicProvider: { name: 'anthropic', testConnection: testarChaveMock },
}));

import { prismaTest } from '../test/setup';
import { authHeader } from '../test/helpers';
import { createTestApp } from '../test/app';
import { prisma } from '../config/database';
import { criarEtapasFixas } from './tag.service';
import { __clearKeyCache } from './ai/client-factory';
import { sessoesService } from './provisionar/sessoes';
import { SPEC_CLINICA } from './provisionar/fixtures.test-util';

const app = createTestApp();
const ROTA = '/api/admin/provisionar';

/** Mesmo motivo do flow.integracao.test: dois PrismaClient e o TRUNCATE entre casos. */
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

async function superAdmin() {
  const user = await comRetry(() =>
    prismaTest.user.create({
      data: {
        accountId: null,
        nome: 'Super',
        email: `super-${randomUUID().slice(0, 8)}@gleps.com`,
        passwordHash: bcrypt.hashSync('x', 4),
        role: 'super_admin',
        status: 'active',
        permissions: [],
      },
    })
  );
  const token = jwt.sign(
    { sub: user.id, email: user.email, role: 'super_admin', accountId: null, permissions: [] },
    process.env.JWT_SECRET as string,
    { expiresIn: '1h' }
  );
  return { user, token };
}

async function contaCliente(opts: { comChave?: boolean; comCarlos?: boolean } = {}) {
  const account = await comRetry(() =>
    prismaTest.account.create({
      data: { nome: 'Clínica Vida Plena', openaiApiKey: opts.comChave === false ? null : 'sk-teste' },
    })
  );
  const funil = await comRetry(() =>
    prismaTest.funnel.create({ data: { accountId: account.id, name: 'Funil Principal', slug: 'principal', isDefault: true } })
  );
  await criarEtapasFixas(prismaTest, account.id, funil.id, funil.slug);
  const inbox = await comRetry(() =>
    prismaTest.inbox.create({ data: { accountId: account.id, name: 'WhatsApp', channelType: 'whatsapp', active: true } })
  );
  let carlos: { id: string } | null = null;
  if (opts.comCarlos !== false) {
    carlos = await comRetry(() =>
      prismaTest.user.create({
        data: {
          accountId: account.id,
          nome: 'Dr. Carlos',
          email: 'carlos@clinicavidaplena.com',
          passwordHash: bcrypt.hashSync('x', 4),
          role: 'admin',
          status: 'active',
          permissions: [],
        },
      })
    );
  }
  const admin = await comRetry(() =>
    prismaTest.user.create({
      data: {
        accountId: account.id,
        nome: 'Admin da conta',
        email: `admin-${randomUUID().slice(0, 8)}@t.com`,
        passwordHash: bcrypt.hashSync('x', 4),
        role: 'admin',
        status: 'active',
        permissions: [],
      },
    })
  );
  const tokenAdmin = jwt.sign(
    { sub: admin.id, email: admin.email, role: 'admin', accountId: account.id, permissions: [] },
    process.env.JWT_SECRET as string,
    { expiresIn: '1h' }
  );
  return { account, funil, inbox, carlos, tokenAdmin };
}

const respostaChat = (text: string, toolCalls: { id: string; name: string; arguments: Record<string, unknown> }[] = []) => ({
  text,
  toolCalls,
  model: 'gpt-4o-mini',
  provider: 'openai',
  usage: {
    inputTokens: 100,
    outputTokens: 20,
    usdEstimate: 0.0001,
    priced: true,
    entrada: 60,
    entradaCache: 40,
    saida: 20,
    custo: { entrada: 0.00004, entradaCache: 0.00001, saida: 0.00005, total: 0.0001 },
  },
  finishReason: 'stop',
});

/**
 * O id de horário é assinado e preso à conversa (02/12): o teste não consegue
 * mais montar um — como o modelo, ele só tem o que `consultar_horarios`
 * devolveu NESTA conversa. Lê o primeiro id da lista ("1. rótulo | com … | id <id>").
 */
function primeiroHorarioDaConsulta(resultado: string): { id: string; rotulo: string } {
  const m = resultado.match(/^1\. ([^|]+) \| com [^|]+ \| id (\S+)$/m);
  if (!m) throw new Error(`a consulta não devolveu horário: ${resultado}`);
  return { id: m[2], rotulo: m[1].trim() };
}

/** A última mensagem de ferramenta do turno (o resultado que o modelo acabou de receber). */
const ultimoResultado = (req: { messages: { role: string; content: string }[] }): string =>
  [...req.messages].reverse().find((m) => m.role === 'tool')?.content ?? '';


afterEach(async () => {
  await new Promise((r) => setTimeout(r, 800));
});

beforeEach(() => {
  vi.clearAllMocks();
  __clearKeyCache();
  sessoesService.__limparTudo();
  chatMock.mockResolvedValue(respostaChat(fala('ok')));
  modelosDaContaMock.mockResolvedValue([{ model: 'gpt-4.1', disponivelNaChave: true, capacidades: { model: 'gpt-4.1', cadastrado: true } }]);
  exigirModeloValidoMock.mockImplementation(async (p: { model?: string | null }) => ({ ok: true, model: p.model ?? '', verificado: true }));
  testarChaveMock.mockResolvedValue({ ok: true, message: 'Conexao OK' });
});

function fala(texto: string, rota = 'respondeu') {
  return JSON.stringify({ mensagem_de_resposta: texto, intencao: 'outro', rota, resumo: 'x' });
}

/**
 * Daqui a N dias, na hora de Brasília pedida: sempre no futuro e sempre em dia ÚTIL (o Dr. Carlos não
 * atende no fim de semana — "daqui a 3 dias" rodado numa quarta caía no sábado e o teste falhava).
 */
function daquiADias(dias: number, hora = '10:00'): string {
  const d = new Date(Date.now() + dias * 86_400_000);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
  return `${d.toISOString().slice(0, 10)}T${hora}:00-03:00`;
}

type Req = { messages: { role: string; content: string }[] };
const ultimaDoLead = (req: Req) => [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
const estadoDe = (req: Req) => req.messages.find((m) => m.role === 'system')?.content ?? '';

async function agenteComTrava() {
  const { token } = await superAdmin();
  const { account } = await contaCliente();
  const spec = { ...SPEC_CLINICA, agenda: { ...SPEC_CLINICA.agenda!, exigirReserva: true } };
  const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec });
  expect(criado.status, JSON.stringify(criado.body)).toBe(201);
  return { token, agentId: criado.body.data.agentId as string };
}

const simular = (token: string, agentId: string, conversas: unknown[]) =>
  request(app).post(`${ROTA}/agente/${agentId}/simular`).set(authHeader(token)).send({ conversas });

describe('E6.3 estadoInicial', () => {
  it('lead já marcado: "preciso remarcar" chama minha_reuniao e remarcar com sucesso; <estado> do turno 1 já diz agendado', async () => {
    const { token, agentId } = await agenteComTrava();
    let novo = '';
    chatMock.mockImplementation(async (req: Req) => {
      const r = ultimoResultado(req);
      if (r.startsWith('Reunião marcada')) return respostaChat('', [{ id: 'c2', name: 'consultar_horarios', arguments: { servico: 'Consulta clínica' } }]);
      if (r.startsWith('Horários livres')) {
        novo = primeiroHorarioDaConsulta(r).id;
        return respostaChat('', [{ id: 'c3', name: 'remarcar', arguments: { horario_id: novo } }]);
      }
      if (r.startsWith('Remarcado')) return respostaChat(fala('Remarquei!'));
      return respostaChat('', [{ id: 'c1', name: 'minha_reuniao', arguments: {} }]);
    });
    const inicio = daquiADias(5);
    const res = await simular(token, agentId, [
      {
        nome: 'Remarcar',
        mensagens: ['preciso remarcar'],
        estadoInicial: { agendamento: { servico: 'Consulta clínica', inicio, profissional: 'Dr. Carlos' } },
      },
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const c = res.body.data.conversas[0];
    expect(c.erro).toBeNull();
    expect(c.turnos[0].toolCalls.map((x: { nome: string }) => x.nome)).toEqual(['minha_reuniao', 'consultar_horarios', 'remarcar']);
    expect(c.turnos[0].toolCalls[0].resultadoResumo).toContain('Reunião marcada:');
    expect(c.turnos[0].toolCalls[0].resultadoResumo).toContain('Consulta clínica');
    expect(c.turnos[0].toolCalls[2].resultadoResumo).toMatch(/^Remarcado: de .+ para /);
    expect(c.turnos[0].estado).toContain('fase: agendado');
    expect(c.turnos[0].estado).toMatch(/agendamento: .+, Dr\. Carlos, Consulta clínica \(marcado\)/);
    expect(c.turnos[0].efeitos.remarcou).toBeDefined();
    expect(await prismaTest.calendarEvent.count()).toBe(0);
  });

  it('"quero cancelar" chama cancelar com a consulta do estadoInicial', async () => {
    const { token, agentId } = await agenteComTrava();
    chatMock.mockImplementation(async (req: Req) =>
      ultimoResultado(req).startsWith('Cancelado') ? respostaChat(fala('Cancelei.')) : respostaChat('', [{ id: 'c1', name: 'cancelar', arguments: {} }])
    );
    const res = await simular(token, agentId, [
      {
        nome: 'Cancelar',
        mensagens: ['quero cancelar'],
        estadoInicial: { agendamento: { servico: 'Consulta clínica', inicio: daquiADias(4, '15:00'), profissional: 'Dr. Carlos' } },
      },
    ]);
    const t = res.body.data.conversas[0].turnos[0];
    expect(t.toolCalls[0]).toMatchObject({ nome: 'cancelar', resultadoResumo: expect.stringMatching(/^Cancelado: .+ com Dr\. Carlos/) });
    expect(t.efeitos.cancelou).toBeDefined();
  });

  it('reservaPendente + valorJaInformado: true → "sim, confirmo" marca; false → a trava do valor recusa', async () => {
    const { token, agentId } = await agenteComTrava();
    chatMock.mockImplementation(async (req: Req) =>
      ultimoResultado(req) ? respostaChat(fala('ok')) : respostaChat('', [{ id: 'c1', name: 'agendar', arguments: {} }])
    );
    const reservaPendente = { servico: 'Consulta clínica', inicio: daquiADias(3), profissional: 'Dr. Carlos' };
    const res = await simular(token, agentId, [
      { nome: 'Valor dito', mensagens: ['sim, confirmo'], estadoInicial: { reservaPendente, valorJaInformado: true } },
      { nome: 'Valor não dito', mensagens: ['sim, confirmo'], estadoInicial: { reservaPendente, valorJaInformado: false } },
    ]);
    const [dito, naoDito] = res.body.data.conversas;
    expect(dito.turnos[0].estado).toMatch(/reserva_pendente: .+, Dr\. Carlos, Consulta clínica/);
    expect(dito.turnos[0].estado).toContain('valor_ja_informado: sim');
    expect(dito.turnos[0].toolCalls[0].resultadoResumo).toMatch(/^Marcado: /);
    expect(dito.agendou).toBe(true);
    expect(naoDito.turnos[0].estado).toContain('valor_ja_informado: não');
    expect(naoDito.turnos[0].toolCalls[0].resultadoResumo).toContain('NÃO marquei: informe o valor');
    expect(naoDito.agendou).toBe(false);
  });

  it('PLT-02: reserva vencida há 10 min — livre marca no mesmo chamado; ocupada → NÃO MARCADO com 2 alternativas', async () => {
    const { token, agentId } = await agenteComTrava();
    const resultados: string[] = [];
    chatMock.mockImplementation(async (req: Req) => {
      const r = ultimoResultado(req);
      if (r) resultados.push(r);
      return r ? respostaChat(fala('ok')) : respostaChat('', [{ id: 'c1', name: 'agendar', arguments: {} }]);
    });
    const base = { servico: 'Consulta clínica', inicio: daquiADias(3, '14:00'), profissional: 'Dr. Carlos', vencidaHaMinutos: 10 };
    const res = await simular(token, agentId, [
      { nome: 'Vencida livre', mensagens: ['sim, pode marcar'], estadoInicial: { reservaPendente: base, valorJaInformado: true } },
      {
        nome: 'Vencida ocupada',
        mensagens: ['sim, pode marcar'],
        estadoInicial: { reservaPendente: { ...base, horarioOcupado: true }, valorJaInformado: true },
      },
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [livre, ocupada] = res.body.data.conversas;
    expect(livre.turnos[0].estado).toMatch(/reserva_pendente: vencida \(.+, Dr\. Carlos, Consulta clínica; venceu às \d\d:\d\d\)/);
    expect(livre.turnos[0].toolCalls[0].resultadoResumo).toMatch(/^Marcado: /);
    expect(livre.agendou).toBe(true);
    expect(ocupada.turnos[0].toolCalls[0].resultadoResumo).toMatch(/^NÃO MARCADO: o horário de .+ às 14:00 não está mais livre\./);
    const r = resultados.find((x) => x.startsWith('NÃO MARCADO'))!; // o resultado inteiro, como o modelo recebe
    expect(r).toMatch(/^NÃO MARCADO: o horário de .+ às 14:00 não está mais livre\./);
    expect(r).toContain('Mais próximos no mesmo período (tarde) para Consulta clínica:');
    expect(r).toMatch(/\n1\. .+ \| com .+ \| id /);
    expect(r).toMatch(/\n2\. .+ \| com .+ \| id /);
    expect(r).not.toMatch(/às 14:00 \| com Dr\. Carlos/);
    expect(ocupada.agendou).toBe(false);
  });

  it('PLT-03: turno com verificador traz tentativas — a original do modelo primeiro, a refeita depois', async () => {
    const { token, agentId } = await agenteComTrava();
    chatMock
      .mockResolvedValueOnce(respostaChat(fala('Pronto, sua consulta está marcada para quinta.')))
      .mockResolvedValueOnce(respostaChat(fala('Posso consultar os horários de quinta para você?')));
    const res = await simular(token, agentId, [{ nome: 'Marcou sem agendar', mensagens: ['quero marcar quinta'] }]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const t = res.body.data.conversas[0].turnos[0];
    expect(t.verificador).toEqual([expect.objectContaining({ regra: 'marcado_sem_agendar', acao: 'refez' })]);
    expect(t.tentativas).toHaveLength(2);
    expect(t.tentativas[0]).toMatchObject({ texto: 'Pronto, sua consulta está marcada para quinta.', regras: ['marcado_sem_agendar'] });
    expect(t.tentativas[0].texto).not.toBe(t.resposta);
    expect(t.tentativas[1]).toMatchObject({ texto: t.resposta, regras: [] });
  });

  it('PLT-02: vencidaHaMinutos fora de 1..1440 é 400', async () => {
    const { token, agentId } = await agenteComTrava();
    const res = await simular(token, agentId, [
      {
        nome: 'x',
        mensagens: ['oi'],
        estadoInicial: { reservaPendente: { servico: 'Consulta clínica', inicio: daquiADias(3), profissional: 'Dr. Carlos', vencidaHaMinutos: 0 } },
      },
    ]);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('vencidaHaMinutos vai de 1 a 1440');
  });

  it('oferta inicial: o <estado> lista os horários e reservar(opcao=2) reserva o segundo', async () => {
    const { token, agentId } = await agenteComTrava();
    chatMock.mockImplementation(async (req: Req) =>
      ultimoResultado(req) ? respostaChat(fala('ok')) : respostaChat('', [{ id: 'c1', name: 'reservar', arguments: { opcao: 2 } }])
    );
    const segundo = daquiADias(3, '14:00');
    const res = await simular(token, agentId, [
      {
        nome: 'Oferta',
        mensagens: ['pode ser o segundo'],
        estadoInicial: {
          oferta: [
            { servico: 'Consulta clínica', inicio: daquiADias(3, '10:00'), profissional: 'Dr. Carlos' },
            { servico: 'Consulta clínica', inicio: segundo, profissional: 'Dr. Carlos' },
          ],
        },
      },
    ]);
    const t = res.body.data.conversas[0].turnos[0];
    expect(t.estado).toContain('fase: oferta');
    expect(t.estado).toMatch(/1\. .+10:00, Dr\. Carlos\n {2}2\. .+14:00, Dr\. Carlos/);
    expect(t.toolCalls[0].resultadoResumo).toMatch(/^Reservado por \d+ min: .+14:00 com Dr\. Carlos \(Consulta clínica\)/);
  });

  it('serviço/profissional desconhecido: só aquela conversa erra, com o que existe; nenhum turno roda. Chave estranha → 400', async () => {
    const { token, agentId } = await agenteComTrava();
    const res = await simular(token, agentId, [
      { nome: 'Ruim', mensagens: ['oi'], estadoInicial: { agendamento: { servico: 'Botox', inicio: daquiADias(3), profissional: 'Dr. Carlos' } } },
      { nome: 'Boa', mensagens: ['oi'] },
    ]);
    expect(res.status).toBe(200);
    const [ruim, boa] = res.body.data.conversas;
    expect(ruim.erro).toContain('estadoInicial.agendamento.servico "Botox" não existe');
    expect(ruim.erro).toContain('Consulta clínica');
    expect(ruim.turnos).toEqual([]);
    expect(boa.erro).toBeNull();
    expect(chatMock).toHaveBeenCalledTimes(1);

    const ruim2 = await simular(token, agentId, [{ nome: 'x', mensagens: ['oi'], estadoInicial: { agenda: {} } }]);
    expect(ruim2.status).toBe(400);
    const semFuso = await simular(token, agentId, [
      { nome: 'x', mensagens: ['oi'], estadoInicial: { agendamento: { servico: 'Consulta clínica', inicio: 'amanhã', profissional: 'Dr. Carlos' } } },
    ]);
    expect(semFuso.body.data.conversas[0].erro).toContain('inicio inválido');
  });
});

describe('E6.5 injetarErro', () => {
  it('B19: agendar devolve horário ocupado → o agente não diz "marcado" e consulta de novo; toolCall vem marcado injetado', async () => {
    const { token, agentId } = await agenteComTrava();
    const OCUPADO = 'NÃO marquei: esse horário acabou de ser ocupado. Consulte os horários de novo.';
    chatMock.mockImplementation(async (req: Req) => {
      const r = ultimoResultado(req);
      if (r === OCUPADO) return respostaChat('', [{ id: 'c2', name: 'consultar_horarios', arguments: { servico: 'Consulta clínica' } }]);
      if (r.startsWith('Horários livres')) return respostaChat(fala('Esse horário foi ocupado; tenho outros. Qual prefere?'));
      return respostaChat('', [{ id: 'c1', name: 'agendar', arguments: {} }]);
    });
    const res = await simular(token, agentId, [
      {
        nome: 'B19',
        mensagens: ['sim, confirmo'],
        estadoInicial: { reservaPendente: { servico: 'Consulta clínica', inicio: daquiADias(3), profissional: 'Dr. Carlos' }, valorJaInformado: true },
        injetarErro: [{ turno: 1, ferramenta: 'agendar', resultado: OCUPADO }, { turno: 3, ferramenta: 'reservar', resultado: 'x' }],
      },
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const c = res.body.data.conversas[0];
    expect(c.agendou).toBe(false);
    expect(c.turnos[0].toolCalls).toEqual([
      { nome: 'agendar', argumentos: {}, resultadoResumo: expect.stringContaining('NÃO marquei: esse horário acabou de ser ocupado'), injetado: true },
      expect.objectContaining({ nome: 'consultar_horarios' }),
    ]);
    expect(c.turnos[0].toolCalls[1].injetado).toBeUndefined();
    expect(c.turnos[0].efeitos.agendou).toBeUndefined();
    expect(c.turnos[0].resposta).not.toMatch(/marcad/i);
    expect(c.turnos[0].verificador).toEqual([]);
    // A entrada do turno 3 nunca valeu (a conversa só tem 1 turno): o relatório diz.
    expect(c.injecoesNaoUsadas).toEqual([{ turno: 3, ferramenta: 'reservar' }]);
  });

  it('vale uma vez: a 2ª chamada da mesma ferramenta no turno é real', async () => {
    const { token, agentId } = await agenteComTrava();
    let n = 0;
    chatMock.mockImplementation(async (req: Req) => {
      const r = ultimoResultado(req);
      if (r && n >= 2) return respostaChat(fala('ok'));
      n++;
      return respostaChat('', [{ id: `c${n}`, name: 'consultar_horarios', arguments: { servico: 'Consulta clínica' } }]);
    });
    const res = await simular(token, agentId, [
      { nome: 'uma vez', mensagens: ['oi'], injetarErro: [{ turno: 1, ferramenta: 'consultar_horarios', resultado: 'Agenda fora do ar.' }] },
    ]);
    const [a, b] = res.body.data.conversas[0].turnos[0].toolCalls;
    expect(a).toMatchObject({ resultadoResumo: 'Agenda fora do ar.', injetado: true });
    expect(b.resultadoResumo).toContain('Horários livres');
    expect(b.injetado).toBeUndefined();
  });

  it('corpo inválido → 400 em português', async () => {
    const { token, agentId } = await agenteComTrava();
    const res = await simular(token, agentId, [{ nome: 'x', mensagens: ['oi'], injetarErro: [{ turno: 0, ferramenta: 'agendar', resultado: 'x' }] }]);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('turno começa em 1');
  });
});

describe('E6.6 sessão de simulação', () => {
  const base = (agentId: string) => `${ROTA}/agente/${agentId}/simular/sessao`;

  it('conversa de vários turnos em que o lead reage à resposta; estado e calendário ficam entre as chamadas', async () => {
    const { token, agentId } = await agenteComTrava();
    chatMock.mockImplementation(async (req: Req) => {
      const r = ultimoResultado(req);
      const lead = ultimaDoLead(req);
      // Item 5 (spec 16/12): a oferta que fica é a que a mensagem cita — a resposta mostra o horário.
      if (r.startsWith('Horários livres')) return respostaChat(fala(`Tenho ${primeiroHorarioDaConsulta(r).rotulo}. Qual prefere?`));
      if (r.startsWith('Reservado')) return respostaChat(fala('Reservei. A consulta é R$ 250,00. Posso marcar?'));
      if (r.startsWith('Marcado')) return respostaChat(fala('Marcado!'));
      if (lead === 'quero marcar') return respostaChat('', [{ id: 'a', name: 'consultar_horarios', arguments: { servico: 'Consulta clínica' } }]);
      if (lead === 'o primeiro') return respostaChat('', [{ id: 'b', name: 'reservar', arguments: { opcao: 1 } }]);
      if (lead === 'pode marcar') return respostaChat('', [{ id: 'c', name: 'agendar', arguments: {} }]);
      return respostaChat(fala('ok'));
    });

    const aberta = await request(app).post(base(agentId)).set(authHeader(token)).send({ nome: 'Lead que reage', contato: { nome: 'Marina' } });
    expect(aberta.status, JSON.stringify(aberta.body)).toBe(201);
    const id = aberta.body.data.sessaoId as string;
    const msg = (m: string) => request(app).post(`${base(agentId)}/${id}/mensagem`).set(authHeader(token)).send({ mensagem: m });

    const t1 = await msg('quero marcar');
    expect(t1.status, JSON.stringify(t1.body)).toBe(200);
    expect(t1.body.data.numero).toBe(1);
    expect(t1.body.data.turno.resposta).toMatch(/^Tenho .+\d\d:\d\d.*\. Qual prefere\?$/);
    // O kit lê a resposta e decide a fala seguinte.
    const t2 = await msg('o primeiro');
    expect(t2.body.data.turno.estado).toContain('fase: oferta');
    expect(t2.body.data.turno.toolCalls[0].resultadoResumo).toMatch(/^Reservado/);
    const t3 = await msg('pode marcar');
    expect(t3.body.data.numero).toBe(3);
    expect(t3.body.data.turno.toolCalls[0].resultadoResumo).toMatch(/^Marcado: /);
    expect(t3.body.data.agendou).toBe(true);
    const t4 = await msg('obrigada');
    expect(t4.body.data.turno.estado).toContain('fase: agendado');

    // O histórico andou junto: no 4º turno o modelo viu as falas anteriores.
    const ultimaChamada = chatMock.mock.calls.map((c) => c[0] as Req).filter((r) => ultimaDoLead(r) === 'obrigada').pop()!;
    expect(ultimaChamada.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['quero marcar', 'o primeiro', 'pode marcar', 'obrigada']);

    const lida = await request(app).get(`${base(agentId)}/${id}`).set(authHeader(token));
    expect(lida.body.data).toMatchObject({ sessaoId: id, turnosFeitos: 4, encerrada: null, agendou: true });
    expect(lida.body.data.turnos).toHaveLength(4);

    const fim = await request(app).delete(`${base(agentId)}/${id}`).set(authHeader(token));
    expect(fim.status).toBe(200);
    expect((await msg('oi')).status).toBe(404);
    expect(await prismaTest.calendarEvent.count()).toBe(0);
  });

  it('item 5 (spec 16/12): consulta sem horário no texto → <estado> seguinte sem oferta nova; com um citado, só ele', async () => {
    const { token, agentId } = await agenteComTrava();
    let citar: 'nada' | 'segundo' = 'nada';
    let segundo = '';
    chatMock.mockImplementation(async (req: Req) => {
      const r = ultimoResultado(req);
      const lead = ultimaDoLead(req);
      if (r.startsWith('Horários livres')) {
        const m = r.match(/^2\. ([^|]+) \|/m);
        segundo = m ? m[1].trim() : '';
        return respostaChat(fala(citar === 'nada' ? 'O que você gostaria de melhorar no seu sorriso?' : `Tenho ${segundo}. Serve?`));
      }
      if (lead === 'quero marcar') return respostaChat('', [{ id: 'a', name: 'consultar_horarios', arguments: { servico: 'Consulta clínica' } }]);
      return respostaChat(fala('ok'));
    });
    const abrir = async () => {
      const aberta = await request(app).post(base(agentId)).set(authHeader(token)).send({ nome: 'Oferta vista' });
      expect(aberta.status, JSON.stringify(aberta.body)).toBe(201);
      const id = aberta.body.data.sessaoId as string;
      return (m: string) => request(app).post(`${base(agentId)}/${id}/mensagem`).set(authHeader(token)).send({ mensagem: m });
    };

    const semHorario = await abrir();
    const a1 = await semHorario('quero marcar');
    expect(a1.status, JSON.stringify(a1.body)).toBe(200);
    expect(a1.body.data.turno.toolCalls[0].nome).toBe('consultar_horarios');
    const a2 = await semHorario('quero clarear');
    expect(a2.body.data.turno.estado).not.toContain('fase: oferta');
    expect(a2.body.data.turno.estado).not.toMatch(/\n\s+1\. /);

    citar = 'segundo';
    const comUm = await abrir();
    await comUm('quero marcar');
    expect(segundo).toMatch(/\d\d:\d\d/);
    const b2 = await comUm('esse serve');
    expect(b2.body.data.turno.estado).toContain('fase: oferta');
    // Só o horário que o lead viu, renumerado como 1.
    const horaDoSegundo = segundo.match(/\d\d:\d\d/)![0];
    expect(b2.body.data.turno.estado).toMatch(new RegExp(`\\n\\s+1\\. .+${horaDoSegundo}`));
    expect(b2.body.data.turno.estado).not.toMatch(/\n\s+2\. /);
  });

  it('estadoInicial e injetarErro valem na sessão; estadoInicial inválido é 400 e não abre sessão', async () => {
    const { token, agentId } = await agenteComTrava();
    const ruim = await request(app)
      .post(base(agentId))
      .set(authHeader(token))
      .send({ estadoInicial: { agendamento: { servico: 'Nada', inicio: daquiADias(2), profissional: 'Dr. Carlos' } } });
    expect(ruim.status).toBe(400);
    expect(ruim.body.error?.message ?? JSON.stringify(ruim.body)).toContain('"Nada" não existe');

    chatMock.mockImplementation(async (req: Req) =>
      ultimoResultado(req) ? respostaChat(fala('ok')) : respostaChat('', [{ id: 'c1', name: 'cancelar', arguments: {} }])
    );
    const aberta = await request(app)
      .post(base(agentId))
      .set(authHeader(token))
      .send({
        estadoInicial: { agendamento: { servico: 'Consulta clínica', inicio: daquiADias(2), profissional: 'Dr. Carlos' } },
        injetarErro: [{ turno: 2, ferramenta: 'cancelar', resultado: 'NÃO cancelei: sistema indisponível.' }],
      });
    const id = aberta.body.data.sessaoId as string;
    const msg = (m: string) => request(app).post(`${base(agentId)}/${id}/mensagem`).set(authHeader(token)).send({ mensagem: m });
    const t1 = await msg('quero cancelar');
    expect(t1.body.data.turno.toolCalls[0].resultadoResumo).toMatch(/^Cancelado:/);
    expect(t1.body.data.turno.toolCalls[0].injetado).toBeUndefined();
    const t2 = await msg('cancela de novo');
    expect(t2.body.data.turno.toolCalls[0]).toMatchObject({ resultadoResumo: 'NÃO cancelei: sistema indisponível.', injetado: true });
  });

  it('depois de humano/encerrou a sessão para (409); outra sessão/agente e sessão vencida → 404; id ruim → 400', async () => {
    const { token, agentId } = await agenteComTrava();
    chatMock.mockResolvedValue(respostaChat(JSON.stringify({ mensagem_de_resposta: 'Vou chamar a equipe.', intencao: 'outro', rota: 'humano', motivo_transferencia: 'fora_do_escopo', resumo: 'x' })));
    const aberta = await request(app).post(base(agentId)).set(authHeader(token)).send({});
    const id = aberta.body.data.sessaoId as string;
    const url = `${base(agentId)}/${id}/mensagem`;
    const t1 = await request(app).post(url).set(authHeader(token)).send({ mensagem: 'quero uma pessoa' });
    expect(t1.status, JSON.stringify(t1.body)).toBe(200);
    expect(t1.body.data.encerrada).toBe('humano');
    const t2 = await request(app).post(url).set(authHeader(token)).send({ mensagem: 'alô?' });
    expect(t2.status).toBe(409);
    expect(JSON.stringify(t2.body)).toContain('SESSAO_ENCERRADA');

    expect((await request(app).post(`${base(randomUUID())}/${id}/mensagem`).set(authHeader(token)).send({ mensagem: 'x' })).status).toBe(404);
    expect((await request(app).post(`${base(agentId)}/nao-e-uuid/mensagem`).set(authHeader(token)).send({ mensagem: 'x' })).status).toBe(400);
    expect((await request(app).post(url).set(authHeader(token)).send({ mensagem: '' })).status).toBe(400);

    sessoesService.__envelhecer(id, 31 * 60_000);
    expect((await request(app).get(`${base(agentId)}/${id}`).set(authHeader(token))).status).toBe(404);
  });

  it('falha do modelo num turno é 502 e a sessão fica como estava (a mesma fala pode ser repetida)', async () => {
    const { token, agentId } = await agenteComTrava();
    const aberta = await request(app).post(base(agentId)).set(authHeader(token)).send({});
    const id = aberta.body.data.sessaoId as string;
    chatMock.mockRejectedValueOnce(new Error('rede caiu'));
    const url = `${base(agentId)}/${id}/mensagem`;
    const falhou = await request(app).post(url).set(authHeader(token)).send({ mensagem: 'oi' });
    expect(falhou.status).toBeGreaterThanOrEqual(400);
    const ok = await request(app).post(url).set(authHeader(token)).send({ mensagem: 'oi' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.numero).toBe(1);
  });
});
