/**
 * Item 4 (spec da plataforma, 16/12/2026) — `GET /admin/provisionar/agente/:agentId/conversas`.
 *
 * A conversa passa pelo motor de fluxo de verdade (banco, motor, nó `ai.atender`); só o envio no
 * WhatsApp e a chamada do agente são mockados. A rota tem de devolver o turno com os MESMOS campos do
 * relatório do simulador, sem o telefone do contato.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcryptjs';
import type { Prisma } from '@prisma/client';

const sendMock = vi.hoisted(() => vi.fn());
vi.mock('./whatsapp-send.service', () => ({ whatsappSendService: { send: sendMock } }));

const runAgentMock = vi.hoisted(() => vi.fn());
vi.mock('./ai-agent.service', () => ({ aiAgentService: { run: runAgentMock }, AVAILABLE_TOOLS: {} }));

import { prisma } from '../config/database';
import { authHeader } from '../test/helpers';
import { createTestApp } from '../test/app';
import { flowService } from './flow.service';
import { criarEtapasFixas } from './tag.service';
import type { FlowGraph } from './flow/types';
import { semTelefone } from './provisionar/conversas-reais';

const app = createTestApp();
const ROTA = '/api/admin/provisionar';
const TELEFONE = '5511988887777';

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

function token(role: 'super_admin' | 'admin', sub: string, accountId: string | null) {
  return jwt.sign({ sub, email: `${sub}@t.com`, role, accountId, permissions: [] }, process.env.JWT_SECRET as string, {
    expiresIn: '1h',
  });
}

async function superAdmin() {
  const user = await comRetry(() =>
    prisma.user.create({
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
  return token('super_admin', user.id, null);
}

async function montarCenario(opts: { fuso?: string } = {}) {
  const account = await comRetry(() =>
    prisma.account.create({ data: { nome: 'Clínica Real', ...(opts.fuso ? { timezone: opts.fuso } : {}) } })
  );
  const funil = await comRetry(() =>
    prisma.funnel.create({ data: { accountId: account.id, name: 'Funil', slug: 'principal', isDefault: true } })
  );
  await criarEtapasFixas(prisma, account.id, funil.id, funil.slug);
  const inbox = await comRetry(() =>
    prisma.inbox.create({ data: { accountId: account.id, name: 'WhatsApp', channelType: 'whatsapp', active: true } })
  );
  const agente = await comRetry(() =>
    prisma.aiAgent.create({ data: { accountId: account.id, name: 'Sofia', systemPrompt: 'Você é a Sofia.' } })
  );
  const graph: FlowGraph = {
    nodes: [
      { id: 'gatilho', type: 'trigger.message_received' },
      { id: 'atender', type: 'ai.atender', config: { agentId: agente.id } },
    ],
    edges: [{ id: 'e1', source: 'gatilho', target: 'atender' }],
  };
  const fluxo = await comRetry(() =>
    prisma.flow.create({ data: { accountId: account.id, name: 'Atendimento', status: 'active', graph: graph as never } })
  );
  return { account, inbox, agente, funil, fluxo };
}

async function novaConversa(c: Awaited<ReturnType<typeof montarCenario>>, telefone = TELEFONE) {
  const contact = await comRetry(() => prisma.contact.create({ data: { accountId: c.account.id, nome: 'Lead', telefone } }));
  const conversation = await comRetry(() =>
    prisma.conversation.create({ data: { accountId: c.account.id, inboxId: c.inbox.id, contactId: contact.id, status: 'open' } })
  );
  return { contact, conversation };
}

async function leadEscreve(
  c: Awaited<ReturnType<typeof montarCenario>>,
  conversa: Awaited<ReturnType<typeof novaConversa>>,
  texto: string
) {
  const msg = await comRetry(() =>
    prisma.message.create({
      data: { conversationId: conversa.conversation.id, senderType: 'customer', content: texto, contentType: 'text' },
    })
  );
  await flowService.onInboundMessage({
    accountId: c.account.id,
    conversationId: conversa.conversation.id,
    inboxId: c.inbox.id,
    messageId: msg.id,
    content: texto,
    contentType: 'text',
  });
  await prisma.flowRun.updateMany({
    where: { conversationId: conversa.conversation.id, status: 'buffering' },
    data: { runAfter: new Date(Date.now() - 1000) },
  });
  await flowService.processDueRuns();
}

/** O resultado do motor de IA, como o `aiAgentService.run` devolve. */
function resultadoDoAgente(resposta: string) {
  return {
    structured: { mensagem_de_resposta: resposta, rota: 'continuar', intencao: 'agendar' },
    text: resposta,
    toolCalls: [{ name: 'consultar_horarios', arguments: { servico: 'Limpeza' } }],
    hits: [],
    attempts: 1,
    execucoesDeFerramentas: [
      {
        nome: 'consultar_horarios',
        argumentos: { servico: 'Limpeza' },
        resultado: 'Horários livres:\n1. qui 18/12 às 09:00 com Dr. Carlos',
      },
    ],
    efeitos: {},
    estado: '<estado>\noferta: 1. qui 18/12 09:00\n</estado>',
    usage: { inputTokens: 1200, outputTokens: 80, totalTokens: 1280, usdEstimate: 0.00042 },
    verificador: [],
  };
}

// ============================================
// Passos gravados DIRETO no banco, no formato que o motor grava (flow/engine.ts `gravarPasso`): o leitor é
// testado contra o que está no banco, sem depender do código dos blocos.
// ============================================

type Cenario = Awaited<ReturnType<typeof montarCenario>>;
type Conversa = Awaited<ReturnType<typeof novaConversa>>;
type Lido = Record<string, unknown>;

const minutosAtras = (n: number) => new Date(Date.now() - n * 60_000);
const daquiA = (minutos: number) => new Date(Date.now() + minutos * 60_000);

/** `stopReason`: o motor grava no run o `stopReason` do passo que parou (o passo `skipped` é o último do run). */
async function novoRun(c: Cenario, conversa: Conversa, opts: { shadow?: boolean; stopReason?: string } = {}) {
  return comRetry(() =>
    prisma.flowRun.create({
      data: {
        accountId: c.account.id,
        flowId: c.fluxo.id,
        conversationId: conversa.conversation.id,
        status: 'done',
        shadow: opts.shadow ?? false,
        stopReason: opts.stopReason ?? null,
      },
    })
  );
}

interface Passo {
  ordem: number;
  tipo: 'ai.atender' | 'ai.agent' | 'chat.reply';
  em: Date;
  status?: 'ok' | 'skipped' | 'error';
  /** Ausente = NULL no banco, como o motor grava o passo sem output. */
  output?: Record<string, unknown>;
  erro?: string;
  /** Bloco de IA de outro agente (padrão: o do cenário). */
  agentId?: string;
}

async function gravar(c: Cenario, runId: string, p: Passo) {
  const config = p.tipo === 'chat.reply' ? { texto: '{{agente.mensagem_de_resposta}}' } : { agentId: p.agentId ?? c.agente.id };
  await comRetry(() =>
    prisma.flowRunStep.create({
      data: {
        runId,
        nodeId: `${p.tipo}-${p.ordem}`,
        nodeType: p.tipo,
        status: p.status ?? 'ok',
        input: { type: p.tipo, label: null, config },
        ...(p.output ? { output: p.output as Prisma.InputJsonValue } : {}),
        error: p.erro ?? null,
        ordem: p.ordem,
        createdAt: p.em,
      },
    })
  );
}

/** O turno como o bloco grava em `output.turno` desde a v1.7 (provisionar/turno.ts). */
function turnoGravado(extra: Record<string, unknown> = {}) {
  return {
    lead: 'quero marcar uma limpeza',
    resposta: 'Tenho quinta às 09:00. Serve?',
    rota: 'continuar',
    intencao: 'agendar',
    motivo_transferencia: null,
    motivo_encerramento: null,
    resumo: null,
    toolCalls: [],
    efeitos: {},
    tokens: { entrada: 100, entradaCache: 0, saida: 20 },
    custoUsd: { entrada: 0.0001, entradaCache: 0, saida: 0.00002, total: 0.00012 },
    checagemDeSaida: null,
    checagemDaDecisao: null,
    verificador: [],
    estado: null,
    ...extra,
  };
}

async function ler(agentId: string, query = '') {
  return request(app)
    .get(`${ROTA}/agente/${agentId}/conversas${query}`)
    .set(authHeader(await superAdmin()));
}

const idsDaPagina = (res: { body: { data: { conversas: Lido[] } } }) => res.body.data.conversas.map((x) => x.conversationId);
const daConversa = (res: { body: { data: { conversas: Lido[] } } }, id: string) =>
  res.body.data.conversas.find((x) => x.conversationId === id) as Lido & { turnos: Lido[] };

describe('GET /admin/provisionar/agente/:agentId/conversas (item 4)', () => {
  beforeEach(() => {
    sendMock.mockReset();
    sendMock.mockResolvedValue({ messageId: 'm1', status: 'sent' });
    runAgentMock.mockReset();
  });
  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 1000));
  });

  it('a conversa real aparece com os campos do relatório do simulador — e sem telefone', async () => {
    const c = await montarCenario();
    const conversa = await novaConversa(c);
    const etapa = await prisma.tag.findFirst({ where: { accountId: c.account.id, type: 'stage' }, orderBy: { ordem: 'asc' } });
    expect(etapa).toBeTruthy();
    await prisma.conversationLabel.create({ data: { conversationId: conversa.conversation.id, tagId: etapa!.id } });

    runAgentMock.mockResolvedValue(resultadoDoAgente('Tenho quinta às 09:00 com o Dr. Carlos. Serve?'));
    await leadEscreve(c, conversa, 'quero marcar uma limpeza');

    const passo = await prisma.flowRunStep.findFirst({ where: { nodeType: 'ai.atender' } });
    expect(passo, 'o nó ai.atender rodou').toBeTruthy();

    const tk = await superAdmin();
    const res = await request(app).get(`${ROTA}/agente/${c.agente.id}/conversas`).set(authHeader(tk));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(TELEFONE);

    const pagina = res.body.data;
    expect(pagina.agente).toMatchObject({ id: c.agente.id, nome: 'Sofia', accountId: c.account.id });
    expect(pagina.temMais).toBe(false);
    expect(pagina.conversas).toHaveLength(1);
    const conv = pagina.conversas[0];
    expect(conv).toMatchObject({
      conversationId: conversa.conversation.id,
      contato: { id: conversa.contact.id },
      encerrou: false,
      transferiu: false,
      agendou: false,
      etapa: etapa!.slug,
    });
    expect(conv.turnos).toHaveLength(1);
    const turno = conv.turnos[0];
    expect(turno).toMatchObject({
      lead: 'quero marcar uma limpeza',
      resposta: 'Tenho quinta às 09:00 com o Dr. Carlos. Serve?',
      rota: 'continuar',
      intencao: 'agendar',
      estado: expect.stringContaining('oferta'),
      completo: true,
      bloco: 'ai.atender',
      verificador: [],
    });
    expect(turno.toolCalls).toEqual([
      expect.objectContaining({
        nome: 'consultar_horarios',
        argumentos: { servico: 'Limpeza' },
        resultadoResumo: expect.stringContaining('qui 18/12 às 09:00'),
      }),
    ]);
    expect(turno.tokens.entrada).toBe(1200);
    expect(turno.tokens.saida).toBe(80);
    // As mesmas chaves de um turno do simulador.
    for (const chave of ['lead', 'resposta', 'rota', 'resumo', 'toolCalls', 'efeitos', 'tokens', 'custoUsd', 'checagemDeSaida', 'verificador']) {
      expect(turno).toHaveProperty(chave);
    }
    expect(conv.tokens.entrada).toBe(1200);
  });

  it('runs do simulador ficam de fora; paginação com temMais; agente sem conversa vem vazio', async () => {
    const c = await montarCenario();
    const a = await novaConversa(c, '5511900000001');
    const b = await novaConversa(c, '5511900000002');
    runAgentMock.mockResolvedValue(resultadoDoAgente('Oi! Como posso ajudar?'));
    await leadEscreve(c, a, 'oi');
    await leadEscreve(c, b, 'olá');

    // Uma das duas vira "simulação": some da leitura.
    const tk = await superAdmin();
    const todas = await request(app).get(`${ROTA}/agente/${c.agente.id}/conversas?limite=1`).set(authHeader(tk));
    expect(todas.status).toBe(200);
    expect(todas.body.data.conversas).toHaveLength(1);
    expect(todas.body.data.temMais).toBe(true);
    const segunda = await request(app).get(`${ROTA}/agente/${c.agente.id}/conversas?limite=1&pagina=2`).set(authHeader(tk));
    expect(segunda.body.data.conversas).toHaveLength(1);
    expect(segunda.body.data.temMais).toBe(false);
    expect(segunda.body.data.conversas[0].conversationId).not.toBe(todas.body.data.conversas[0].conversationId);

    await prisma.flowRun.updateMany({ where: { conversationId: a.conversation.id }, data: { simulador: true } });
    const semSimulacao = await request(app).get(`${ROTA}/agente/${c.agente.id}/conversas`).set(authHeader(tk));
    expect(semSimulacao.body.data.conversas.map((x: { conversationId: string }) => x.conversationId)).toEqual([b.conversation.id]);

    // Janela que não pega nada.
    const antiga = await request(app)
      .get(`${ROTA}/agente/${c.agente.id}/conversas?de=2020-01-01T00:00:00Z&ate=2020-01-02T00:00:00Z`)
      .set(authHeader(tk));
    expect(antiga.status).toBe(200);
    expect(antiga.body.data.conversas).toEqual([]);
  });

  it('404 para agente inexistente, 400 para parâmetro inválido, 403 para quem não é super admin', async () => {
    const c = await montarCenario();
    const tk = await superAdmin();
    const r404 = await request(app).get(`${ROTA}/agente/${randomUUID()}/conversas`).set(authHeader(tk));
    expect(r404.status).toBe(404);
    const rLimite = await request(app).get(`${ROTA}/agente/${c.agente.id}/conversas?limite=500`).set(authHeader(tk));
    expect(rLimite.status).toBe(400);
    const rData = await request(app).get(`${ROTA}/agente/${c.agente.id}/conversas?de=ontem`).set(authHeader(tk));
    expect(rData.status).toBe(400);
    const rOrdem = await request(app)
      .get(`${ROTA}/agente/${c.agente.id}/conversas?de=2026-12-10T00:00:00Z&ate=2026-12-01T00:00:00Z`)
      .set(authHeader(tk));
    expect(rOrdem.status).toBe(400);

    const admin = await comRetry(() =>
      prisma.user.create({
        data: {
          accountId: c.account.id,
          nome: 'Admin',
          email: `admin-${randomUUID().slice(0, 8)}@t.com`,
          passwordHash: bcrypt.hashSync('x', 4),
          role: 'admin',
          status: 'active',
          permissions: [],
        },
      })
    );
    const r403 = await request(app)
      .get(`${ROTA}/agente/${c.agente.id}/conversas`)
      .set(authHeader(token('admin', admin.id, c.account.id)));
    expect(r403.status).toBe(403);
  });
});

describe('GET /admin/provisionar/agente/:agentId/conversas — o que está gravado no banco (item 4)', () => {
  it('passo pulado sem output (foto sem legenda) não vira turno — e a conversa que só tem isso não aparece', async () => {
    const c = await montarCenario();
    const real = await novaConversa(c, '5511900000011');
    const soFoto = await novaConversa(c, '5511900000012');

    const r1 = await novoRun(c, real);
    await gravar(c, r1.id, {
      ordem: 1,
      tipo: 'ai.atender',
      em: minutosAtras(30),
      output: { texto: 'Tenho quinta às 09:00. Serve?', saiuPor: 'respondeu', turno: turnoGravado() },
    });
    // Foto sem legenda: o bloco para antes do modelo (`mensagem_vazia`) e o motor grava NULL.
    const r2 = await novoRun(c, real);
    await gravar(c, r2.id, { ordem: 1, tipo: 'ai.atender', status: 'skipped', em: minutosAtras(20) });
    // Parado DEPOIS do modelo (um atendente assumiu antes do envio): isto é turno.
    const r3 = await novoRun(c, real);
    await gravar(c, r3.id, {
      ordem: 1,
      tipo: 'ai.atender',
      status: 'skipped',
      em: minutosAtras(10),
      output: { texto: 'Já te respondo', saiuPor: null, parouPor: 'humano_assumiu_durante_o_fluxo', turno: turnoGravado({ resposta: null }) },
    });

    // A conversa mais recente só tem passos sem output (figurinha no atendimento e no toque).
    const r4 = await novoRun(c, soFoto);
    await gravar(c, r4.id, { ordem: 1, tipo: 'ai.atender', status: 'skipped', em: minutosAtras(5) });
    const r5 = await novoRun(c, soFoto);
    await gravar(c, r5.id, { ordem: 4, tipo: 'ai.agent', status: 'skipped', em: minutosAtras(4) });

    // Com limite=1, a conversa fantasma seria a página inteira — e ainda empurraria a real para a página 2.
    const res = await ler(c.agente.id, '?limite=1');
    expect(res.status).toBe(200);
    expect(idsDaPagina(res)).toEqual([real.conversation.id]);
    expect(res.body.data.temMais).toBe(false);
    const turnos = res.body.data.conversas[0].turnos;
    expect(turnos).toHaveLength(2);
    expect(turnos[0]).toMatchObject({ saiuPor: 'respondeu', completo: true });
    expect(turnos[1]).toMatchObject({ resposta: null, saiuPor: null, parouPor: 'humano_assumiu_durante_o_fluxo', completo: true });
  });

  it('passo que falhou vira turno com o erro e custo zero; a conversa traz o primeiro erro — e nada de telefone', async () => {
    const c = await montarCenario();
    const conversa = await novaConversa(c, TELEFONE);
    const r1 = await novoRun(c, conversa);
    await gravar(c, r1.id, {
      ordem: 1,
      tipo: 'ai.atender',
      em: minutosAtras(30),
      output: { saiuPor: 'respondeu', turno: turnoGravado({ custoUsd: { entrada: 0.0008, entradaCache: 0, saida: 0.0002, total: 0.001 } }) },
    });
    const r2 = await novoRun(c, conversa);
    await gravar(c, r2.id, { ordem: 1, tipo: 'ai.atender', status: 'error', em: minutosAtras(20), erro: 'Nó "ai.atender" excedeu 120000ms' });
    // Erro do Prisma traz os argumentos da consulta — o telefone do contato inclusive.
    const r3 = await novoRun(c, conversa);
    await gravar(c, r3.id, {
      ordem: 1,
      tipo: 'ai.atender',
      status: 'error',
      em: minutosAtras(10),
      erro: `Invalid \`prisma.contact.update()\` invocation: { data: { telefone: "${TELEFONE}" } }`,
    });

    const res = await ler(c.agente.id);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(TELEFONE);
    const conv = res.body.data.conversas[0];
    expect(conv.turnos).toHaveLength(3);
    expect(conv.erro).toBe('Nó "ai.atender" excedeu 120000ms');
    expect(conv.turnos[1]).toMatchObject({
      erro: 'Nó "ai.atender" excedeu 120000ms',
      bloco: 'ai.atender',
      completo: false,
      saiuPor: null,
      lead: '',
      resposta: null,
      rota: null,
      toolCalls: [],
      verificador: [],
      tokens: { entrada: 0, entradaCache: 0, saida: 0 },
      custoUsd: { entrada: 0, entradaCache: 0, saida: 0, total: 0 },
    });
    expect(conv.turnos[2].erro).toContain('[número omitido]');
    // O turno com erro custa zero (como no simulador): o custo da conversa continua conhecido.
    expect(conv.custoUsd).not.toBeNull();
    expect(conv.custoUsd.total).toBeCloseTo(0.001, 6);
    expect(conv.transferiu).toBe(false);
  });

  it('saiuPor gravado vale como está: null com parouPor não é transferência nem encerramento, diga o modelo o que disser', async () => {
    const c = await montarCenario();
    const parou = await novaConversa(c, '5511900000031');
    // O modelo pediu humano, mas o envio falhou e o bloco parou: ninguém transferiu.
    const r1 = await novoRun(c, parou);
    await gravar(c, r1.id, {
      ordem: 1,
      tipo: 'ai.atender',
      status: 'skipped',
      em: minutosAtras(40),
      output: { texto: 'Vou te passar para a equipe', saiuPor: null, parouPor: 'envio_falhou:EVOLUTION_DOWN', turno: turnoGravado({ rota: 'humano' }) },
    });
    // Toque com o modelo fora do ar: a falha devolve rota "humano", e o toque não transfere.
    const r2 = await novoRun(c, parou);
    await gravar(c, r2.id, {
      ordem: 5,
      tipo: 'ai.agent',
      status: 'skipped',
      em: minutosAtras(30),
      output: { saiuPor: null, parouPor: 'falha_do_modelo', toque: 2, turno: turnoGravado({ rota: 'humano', resposta: null }) },
    });
    // A rota do modelo diz "encerrou"; a porta, não.
    const r3 = await novoRun(c, parou);
    await gravar(c, r3.id, {
      ordem: 1,
      tipo: 'ai.atender',
      status: 'skipped',
      em: minutosAtras(20),
      output: { saiuPor: null, parouPor: 'humano_assumiu_durante_o_fluxo', turno: turnoGravado({ rota: 'encerrou' }) },
    });

    // A porta vence a rota: a trava de assunto sai por `humano` com a rota própria do modelo.
    const transferida = await novaConversa(c, '5511900000032');
    const r4 = await novoRun(c, transferida);
    await gravar(c, r4.id, { ordem: 1, tipo: 'ai.atender', em: minutosAtras(15), output: { saiuPor: 'humano', turno: turnoGravado({ rota: 'cobranca' }) } });
    const encerrada = await novaConversa(c, '5511900000033');
    const r5 = await novoRun(c, encerrada);
    await gravar(c, r5.id, { ordem: 1, tipo: 'ai.atender', em: minutosAtras(14), output: { saiuPor: 'encerrou', turno: turnoGravado({ rota: 'encerrou' }) } });
    const agendada = await novaConversa(c, '5511900000034');
    const r6 = await novoRun(c, agendada);
    await gravar(c, r6.id, { ordem: 1, tipo: 'ai.atender', em: minutosAtras(13), output: { saiuPor: 'agendou', turno: turnoGravado() } });

    const res = await ler(c.agente.id);
    expect(res.status).toBe(200);
    const p = daConversa(res, parou.conversation.id);
    expect(p).toMatchObject({ transferiu: false, encerrou: false, agendou: false });
    expect(p.turnos[0]).toMatchObject({ rota: 'humano', saiuPor: null, parouPor: 'envio_falhou:EVOLUTION_DOWN' });
    expect(p.turnos[0]).not.toHaveProperty('toque');
    expect(p.turnos[1]).toMatchObject({ bloco: 'ai.agent', rota: 'humano', saiuPor: null, parouPor: 'falha_do_modelo', toque: 2 });
    expect(p.turnos[2]).toMatchObject({ rota: 'encerrou', saiuPor: null, parouPor: 'humano_assumiu_durante_o_fluxo' });

    expect(daConversa(res, transferida.conversation.id)).toMatchObject({ transferiu: true, encerrou: false, agendou: false });
    expect(daConversa(res, transferida.conversation.id).turnos[0]).toMatchObject({ rota: 'cobranca', saiuPor: 'humano' });
    expect(daConversa(res, encerrada.conversation.id)).toMatchObject({ transferiu: false, encerrou: true, agendou: false });
    expect(daConversa(res, agendada.conversation.id)).toMatchObject({ transferiu: false, encerrou: false, agendou: true });
  });

  it('passo antigo (sem turno): o toque lê do estruturado; a falha do modelo traz o motivo; a rota só conta onde era a porta', async () => {
    const c = await montarCenario();
    const toques = await novaConversa(c, '5511900000041');
    // Toque de agente com schema: `resposta` guardava o JSON CRU do modelo.
    const estruturado = {
      mensagem_de_resposta: 'Oi! Ainda quer marcar a limpeza?',
      rota: 'humano',
      intencao: 'agendar',
      resumo: 'Lead quer limpeza; não respondeu à oferta.',
    };
    const r1 = await novoRun(c, toques);
    await gravar(c, r1.id, {
      ordem: 3,
      tipo: 'ai.agent',
      em: minutosAtras(50),
      output: {
        agente: c.agente.id,
        modelo: 'gpt-4.1',
        tentativas: 1,
        trechosUsados: 0,
        consultasAEspecialistas: 0,
        custoUsd: 0.0002,
        tokens: 340,
        resposta: JSON.stringify(estruturado),
        estruturado,
      },
    });
    const enviadoEm = minutosAtras(49);
    await gravar(c, r1.id, {
      ordem: 4,
      tipo: 'chat.reply',
      em: enviadoEm,
      output: { texto: estruturado.mensagem_de_resposta, messageId: 'msg-1', status: 'sent', erro: null },
    });
    // Toque antigo em que o lead pediu para parar: encerrar é a porta que o toque tem.
    const r2 = await novoRun(c, toques);
    await gravar(c, r2.id, {
      ordem: 3,
      tipo: 'ai.agent',
      status: 'skipped',
      em: minutosAtras(40),
      output: { agente: c.agente.id, modelo: 'gpt-4.1', rota: 'encerrou', motivoEncerramento: 'pediu_parar' },
    });

    // Falha do modelo no "Atender com IA" antes da v1.7: saía por `humano` com o motivo em `motivo`.
    const falha = await novaConversa(c, '5511900000042');
    const r3 = await novoRun(c, falha);
    await gravar(c, r3.id, {
      ordem: 1,
      tipo: 'ai.atender',
      em: minutosAtras(30),
      output: {
        rota: 'humano',
        motivo: 'modelo_indisponivel',
        erro: 'The model `gpt-x` does not exist',
        modelo: 'gpt-x',
        texto: 'Vou chamar alguém da equipe.',
        textoDoAgenteEnviado: false,
        custoUsd: 0,
      },
    });

    const res = await ler(c.agente.id);
    expect(res.status).toBe(200);
    const t = daConversa(res, toques.conversation.id);
    // A rota "humano" que o modelo escreveu no toque não é transferência: o toque não tem essa porta.
    expect(t).toMatchObject({ transferiu: false, encerrou: true });
    expect(t.turnos[0]).toMatchObject({
      bloco: 'ai.agent',
      completo: false,
      lead: '',
      resposta: 'Oi! Ainda quer marcar a limpeza?',
      rota: 'humano',
      intencao: 'agendar',
      motivo_transferencia: null,
      resumo: 'Lead quer limpeza; não respondeu à oferta.',
      saiuPor: null,
      tokens: { entrada: 0, entradaCache: 0, saida: 0 },
      custoUsd: { entrada: 0, entradaCache: 0, saida: 0, total: 0.0002 },
      entrega: { enviado: true, em: enviadoEm.toISOString() },
    });
    expect(t.turnos[1]).toMatchObject({
      bloco: 'ai.agent',
      rota: 'encerrou',
      saiuPor: 'encerrou',
      motivo_encerramento: 'pediu_parar',
      entrega: { enviado: false, motivo: 'sem_envio' },
    });

    const f = daConversa(res, falha.conversation.id);
    expect(f).toMatchObject({ transferiu: true, encerrou: false });
    expect(f.turnos[0]).toMatchObject({
      completo: false,
      rota: 'humano',
      saiuPor: 'humano',
      motivo_transferencia: 'modelo_indisponivel',
      resposta: 'Vou chamar alguém da equipe.',
    });
    expect(f.turnos[0]).not.toHaveProperty('entrega');
  });

  it('passo antigo parado: o texto que não saiu não é resposta e o porquê vem do run; a falha do modelo no toque custa zero', async () => {
    const c = await montarCenario();
    // "Atender com IA" antes da v1.7 parado no envio: `texto` é o que ele TENTOU mandar (o único jeito de o
    // bloco parar com output), e o motivo ficou no run.
    const parado = await novaConversa(c, '5511900000071');
    const r1 = await novoRun(c, parado, { stopReason: 'humano_assumiu_durante_o_fluxo' });
    await gravar(c, r1.id, {
      ordem: 1,
      tipo: 'ai.atender',
      status: 'skipped',
      em: minutosAtras(60),
      output: { texto: 'Tenho quinta às 09:00. Serve?', etapa: 'em-atendimento', tagId: randomUUID() },
    });
    const r2 = await novoRun(c, parado, { stopReason: 'envio_falhou:EVOLUTION_DOWN' });
    await gravar(c, r2.id, { ordem: 1, tipo: 'ai.atender', status: 'skipped', em: minutosAtras(55), output: { texto: 'Posso ajudar em algo mais?' } });
    // Run que não guardou o motivo do envio (o processo caiu antes de fechar o run): sem `parouPor` inventado.
    const r3 = await novoRun(c, parado);
    await gravar(c, r3.id, { ordem: 1, tipo: 'ai.atender', status: 'skipped', em: minutosAtras(50), output: { texto: 'Oi?' } });

    // Toque antigo com o modelo fora do ar (o passo não gravava `custoUsd`), no run de um atendimento com custo.
    const falha = await novaConversa(c, '5511900000072');
    const r4 = await novoRun(c, falha, { stopReason: 'modelo_indisponivel' });
    await gravar(c, r4.id, {
      ordem: 1,
      tipo: 'ai.atender',
      em: minutosAtras(40),
      output: { saiuPor: 'respondeu', turno: turnoGravado({ custoUsd: { entrada: 0.0008, entradaCache: 0, saida: 0.0002, total: 0.001 } }) },
    });
    await gravar(c, r4.id, {
      ordem: 5,
      tipo: 'ai.agent',
      status: 'skipped',
      em: minutosAtras(30),
      output: { agente: c.agente.id, modelo: 'gpt-x', motivo: 'modelo_indisponivel', erro: 'The model `gpt-x` does not exist' },
    });

    // Transferência antiga com etapa desconhecida: o output do bloco espalha o `motivo` da ETAPA.
    const etapa = await novaConversa(c, '5511900000073');
    const r5 = await novoRun(c, etapa);
    await gravar(c, r5.id, {
      ordem: 1,
      tipo: 'ai.atender',
      em: minutosAtras(20),
      output: {
        texto: 'Vou te passar para a equipe.',
        intencao: 'duvida',
        motivoTransferencia: null,
        etapa: 'etapa-que-nao-existe',
        motivo: 'etapa_desconhecida',
        rota: 'humano',
        saiuPor: 'humano',
        custoUsd: 0.0003,
        tokens: 500,
      },
    });

    const res = await ler(c.agente.id);
    expect(res.status).toBe(200);

    const p = daConversa(res, parado.conversation.id);
    expect(p).toMatchObject({ transferiu: false, encerrou: false, erro: null });
    expect(p.turnos).toHaveLength(3);
    expect(p.turnos[0]).toMatchObject({
      bloco: 'ai.atender',
      completo: false,
      resposta: null,
      rota: null,
      saiuPor: null,
      parouPor: 'humano_assumiu_durante_o_fluxo',
    });
    expect(p.turnos[1]).toMatchObject({ resposta: null, saiuPor: null, parouPor: 'envio_falhou:EVOLUTION_DOWN' });
    expect(p.turnos[2]).toMatchObject({ resposta: null, saiuPor: null });
    expect(p.turnos[2]).not.toHaveProperty('parouPor');
    // O modelo rodou e o passo antigo não guardou quanto custou: desconhecido, não zero.
    expect(p.turnos[0].custoUsd).toBeNull();

    const f = daConversa(res, falha.conversation.id);
    expect(f.turnos[1]).toMatchObject({
      bloco: 'ai.agent',
      completo: false,
      resposta: null,
      rota: null,
      motivo_transferencia: null,
      saiuPor: null,
      parouPor: 'falha_do_modelo',
      tokens: { entrada: 0, entradaCache: 0, saida: 0 },
      custoUsd: { entrada: 0, entradaCache: 0, saida: 0, total: 0 },
      entrega: { enviado: false, motivo: 'sem_envio' },
    });
    // A falha custa zero (o motor devolve o custo zerado): o da conversa continua conhecido.
    expect(f).toMatchObject({ transferiu: false, encerrou: false, erro: null });
    expect(f.custoUsd).toEqual({ entrada: 0.0008, entradaCache: 0, saida: 0.0002, total: 0.001 });

    const e = daConversa(res, etapa.conversation.id);
    expect(e).toMatchObject({ transferiu: true });
    expect(e.turnos[0]).toMatchObject({ rota: 'humano', saiuPor: 'humano', motivo_transferencia: null, resposta: 'Vou te passar para a equipe.' });
    expect(e.turnos[0]).not.toHaveProperty('parouPor');
  });

  it('entrega do toque: o último chat.reply entre o ai.agent e o próximo bloco de IA do mesmo run', async () => {
    const c = await montarCenario();
    const outro = await comRetry(() =>
      prisma.aiAgent.create({ data: { accountId: c.account.id, name: 'Outro', systemPrompt: 'Outro agente.' } })
    );
    const conversa = await novaConversa(c, '5511900000051');
    const toque = (resposta: string, n = 1) => ({ saiuPor: null, toque: n, turno: turnoGravado({ lead: 'quero marcar', resposta }) });
    const politica = (barrado: string, extra: Record<string, unknown> = {}) => ({
      barrado,
      detalhe: '…',
      canal: 'whatsapp',
      enviadosHoje: 3,
      tetoDiario: 50,
      ...extra,
    });

    // 1. Enviado. O toque seguinte do run (amanhã, fora da janela) é dono do envio dele.
    const r1 = await novoRun(c, conversa);
    await gravar(c, r1.id, { ordem: 0, tipo: 'ai.atender', em: minutosAtras(200), output: { saiuPor: 'respondeu', turno: turnoGravado() } });
    await gravar(c, r1.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(190), output: toque('Toque enviado') });
    const enviadoEm = minutosAtras(189);
    await gravar(c, r1.id, { ordem: 4, tipo: 'chat.reply', em: enviadoEm, output: { texto: 'Toque enviado', messageId: 'msg-1', status: 'sent', erro: null } });
    await gravar(c, r1.id, { ordem: 8, tipo: 'ai.agent', em: daquiA(60), output: toque('Toque de amanhã', 2) });
    await gravar(c, r1.id, { ordem: 9, tipo: 'chat.reply', status: 'skipped', em: daquiA(61), output: { texto: 'Toque de amanhã', ...politica('teto_diario') } });

    // 2. Barrado pela janela de 24 h (descartado).
    const r2 = await novoRun(c, conversa);
    await gravar(c, r2.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(180), output: toque('Toque barrado') });
    await gravar(c, r2.id, {
      ordem: 4,
      tipo: 'chat.reply',
      status: 'skipped',
      em: minutosAtras(179),
      output: { texto: 'Toque barrado', ...politica('fora_da_janela_24h') },
    });

    // 3. Adiado (fora do horário) e enviado ao acordar: o run dorme no próprio envio e o roda de novo.
    const r3 = await novoRun(c, conversa);
    await gravar(c, r3.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(170), output: toque('Toque adiado e enviado') });
    const reenviadoEm = minutosAtras(150);
    await gravar(c, r3.id, {
      ordem: 4,
      tipo: 'chat.reply',
      em: minutosAtras(169),
      output: { texto: 'Toque adiado e enviado', ...politica('fora_da_janela_de_horario', { adiadoPara: reenviadoEm.toISOString() }) },
    });
    await gravar(c, r3.id, { ordem: 5, tipo: 'chat.reply', em: reenviadoEm, output: { texto: 'Toque adiado e enviado', messageId: 'msg-3', status: 'sent', erro: null } });

    // 4. Só adiado: ainda dorme.
    const r4 = await novoRun(c, conversa);
    await gravar(c, r4.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(140), output: toque('Toque adiado') });
    await gravar(c, r4.id, {
      ordem: 4,
      tipo: 'chat.reply',
      em: minutosAtras(139),
      output: { texto: 'Toque adiado', ...politica('teto_diario', { adiadoPara: daquiA(600).toISOString() }) },
    });

    // 5. Sem envio: o lead respondeu e o run foi cancelado (ou o fluxo não tem envio).
    const r5 = await novoRun(c, conversa);
    await gravar(c, r5.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(130), output: toque('Toque sem envio') });

    // 6. Sombra.
    const r6 = await novoRun(c, conversa, { shadow: true });
    await gravar(c, r6.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(120), output: toque('Toque em sombra') });
    await gravar(c, r6.id, { ordem: 4, tipo: 'chat.reply', em: minutosAtras(119), output: { simulado: true, texto: 'Toque em sombra' } });

    // 7. Humano assumiu; 8. envio falhou; 9. o envio lançou; 10. pulado.
    const r7 = await novoRun(c, conversa);
    await gravar(c, r7.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(110), output: toque('Toque com humano') });
    await gravar(c, r7.id, { ordem: 4, tipo: 'chat.reply', status: 'skipped', em: minutosAtras(109), output: { texto: 'Toque com humano' } });
    const r8 = await novoRun(c, conversa);
    await gravar(c, r8.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(100), output: toque('Toque que falhou') });
    await gravar(c, r8.id, {
      ordem: 4,
      tipo: 'chat.reply',
      status: 'skipped',
      em: minutosAtras(99),
      output: { texto: 'Toque que falhou', messageId: 'msg-8', status: 'failed', erro: { code: 'EVOLUTION_DOWN', message: 'fora do ar' } },
    });
    const r9 = await novoRun(c, conversa);
    await gravar(c, r9.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(90), output: toque('Toque com erro no envio') });
    await gravar(c, r9.id, { ordem: 4, tipo: 'chat.reply', status: 'error', em: minutosAtras(89), erro: 'Contato optou por não receber mensagens' });
    const r10 = await novoRun(c, conversa);
    await gravar(c, r10.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(80), output: toque('Toque vazio') });
    await gravar(c, r10.id, { ordem: 4, tipo: 'chat.reply', em: minutosAtras(79), output: { pulado: 'resposta_vazia' } });

    // 11. Outro agente escreveu entre o toque e o envio: o envio é dele.
    const r11 = await novoRun(c, conversa);
    await gravar(c, r11.id, { ordem: 3, tipo: 'ai.agent', em: minutosAtras(70), output: toque('Toque antes do outro agente') });
    await gravar(c, r11.id, { ordem: 4, tipo: 'ai.agent', em: minutosAtras(69), agentId: outro.id, output: toque('Fala do outro agente') });
    await gravar(c, r11.id, { ordem: 5, tipo: 'chat.reply', em: minutosAtras(68), output: { texto: 'Fala do outro agente', messageId: 'msg-11', status: 'sent', erro: null } });

    const res = await ler(c.agente.id);
    expect(res.status).toBe(200);
    const turnos = daConversa(res, conversa.conversation.id).turnos;
    const turno = (resposta: string) => turnos.find((x) => x.resposta === resposta);
    expect(turnos.find((x) => x.bloco === 'ai.atender')).not.toHaveProperty('entrega');
    expect(turno('Toque enviado')).toMatchObject({ toque: 1, entrega: { enviado: true, em: enviadoEm.toISOString() } });
    expect(turno('Toque de amanhã'), 'fora da janela').toBeUndefined();
    expect(turno('Toque barrado')?.entrega).toEqual({ enviado: false, motivo: 'fora_da_janela_24h' });
    expect(turno('Toque adiado e enviado')?.entrega).toEqual({ enviado: true, em: reenviadoEm.toISOString() });
    expect(turno('Toque adiado')?.entrega).toEqual({ enviado: false, motivo: 'adiado:teto_diario' });
    expect(turno('Toque sem envio')?.entrega).toEqual({ enviado: false, motivo: 'sem_envio' });
    expect(turno('Toque em sombra')).toMatchObject({ sombra: true, entrega: { enviado: false, motivo: 'sombra' } });
    expect(turno('Toque com humano')?.entrega).toEqual({ enviado: false, motivo: 'humano_assumiu' });
    expect(turno('Toque que falhou')?.entrega).toEqual({ enviado: false, motivo: 'envio_falhou' });
    expect(turno('Toque com erro no envio')?.entrega).toEqual({ enviado: false, motivo: 'erro' });
    expect(turno('Toque vazio')?.entrega).toEqual({ enviado: false, motivo: 'pulado:resposta_vazia' });
    expect(turno('Toque antes do outro agente')?.entrega).toEqual({ enviado: false, motivo: 'sem_envio' });
    expect(turno('Fala do outro agente'), 'é de outro agente').toBeUndefined();
  });

  it('dia solto = o dia inteiro no fuso da CONTA (de=D&ate=D inclusive); instantes só com fuso; janela e página inválidas → 400', async () => {
    // Tóquio (UTC+9, sem horário de verão): nem o fuso do servidor nem UTC dão as mesmas bordas.
    const c = await montarCenario({ fuso: 'Asia/Tokyo' });
    const D = '2026-11-10';
    const passoEm = async (telefone: string, iso: string) => {
      const conversa = await novaConversa(c, telefone);
      const run = await novoRun(c, conversa);
      await gravar(c, run.id, { ordem: 1, tipo: 'ai.atender', em: new Date(iso), output: { saiuPor: 'respondeu', turno: turnoGravado() } });
      return conversa.conversation.id;
    };
    const vespera = await passoEm('5511900000061', '2026-11-09T14:30:00Z'); // 23:30 de 09/11 em Tóquio
    const inicio = await passoEm('5511900000062', '2026-11-09T15:30:00Z'); // 00:30 de 10/11
    const fim = await passoEm('5511900000063', '2026-11-10T14:30:00Z'); // 23:30 de 10/11
    await passoEm('5511900000064', '2026-11-10T15:30:00Z'); // 00:30 de 11/11

    const dia = await ler(c.agente.id, `?de=${D}&ate=${D}`);
    expect(dia.status).toBe(200);
    expect(dia.body.data).toMatchObject({ de: '2026-11-09T15:00:00.000Z', ate: '2026-11-10T14:59:59.999Z' });
    expect(idsDaPagina(dia)).toEqual([fim, inicio]);

    // Só `ate`: os 7 dias antes dele — a véspera entra, o dia seguinte não.
    expect(idsDaPagina(await ler(c.agente.id, `?ate=${D}`))).toEqual([fim, inicio, vespera]);

    // Instantes com fuso (`Z`, `±hh:mm`, `±hhmm`), inclusivos nas duas pontas.
    for (const q of [
      '?de=2026-11-09T15:30:00Z&ate=2026-11-10T14:30:00Z',
      '?de=2026-11-09T12:30:00-03:00&ate=2026-11-10T11:30:00-0300',
      '?de=2026-11-10T00:30:00%2B09:00&ate=2026-11-11T00:29:59.999%2B09:00',
    ]) {
      const r = await ler(c.agente.id, q);
      expect(r.status, q).toBe(200);
      expect(idsDaPagina(r), q).toEqual([fim, inicio]);
    }

    // Formatos recusados: palavra, data brasileira, data e hora SEM fuso, dia que não existe, hora 25,
    // parâmetro repetido, vazio.
    for (const q of [
      '?de=ontem',
      '?de=01/12/2026',
      '?ate=2026-12-16T09:00:00',
      '?de=2026-02-30',
      '?de=2026-12-16T25:00:00Z',
      '?de=2026-12-16&de=2026-12-17',
      '?de=',
    ]) {
      const r = await ler(c.agente.id, q);
      expect(r.status, q).toBe(400);
      expect(r.body.error.code, q).toBe('VALIDATION_ERROR');
    }
    // O "+" do fuso escrito cru na URL chega como espaço: a mensagem diz o que fazer.
    const espaco = await ler(c.agente.id, '?ate=2026-11-10T09:00:00+09:00');
    expect(espaco.status).toBe(400);
    expect(espaco.body.error.message).toContain('%2B');

    // `de` precisa ser antes de `ate` — comparado depois de resolver o dia solto.
    for (const q of [`?de=${D}&ate=2026-11-09`, '?de=2026-11-10T00:00:00Z&ate=2026-11-10T00:00:00Z', '?de=2099-01-01']) {
      const r = await ler(c.agente.id, q);
      expect(r.status, q).toBe(400);
      expect(r.body.error.message, q).toBe('de precisa ser antes de ate');
    }

    // Página de 1 a 1000.
    for (const q of ['?pagina=1001', '?pagina=0', '?pagina=2.5', '?pagina=abc']) {
      expect((await ler(c.agente.id, q)).status, q).toBe(400);
    }
    const ultima = await ler(c.agente.id, `?de=${D}&ate=${D}&pagina=1000`);
    expect(ultima.status).toBe(200);
    expect(ultima.body.data).toMatchObject({ pagina: 1000, temMais: false, conversas: [] });

    // As pontas não derrubam a consulta (o Prisma só leva ao banco instantes dos anos 0000 a 9999): o `ate`
    // que passa para o ano 10000 em UTC e o `de` padrão que cai antes do ano 0 voltam aparados, sem 500.
    const semLimite = await ler(c.agente.id, '?ate=9999-12-31T23:59:59.999-03:00');
    expect(semLimite.status).toBe(200);
    expect(semLimite.body.data).toMatchObject({ ate: '9999-12-31T23:59:59.999Z', conversas: [] });
    const anoZero = await ler(c.agente.id, '?ate=0000-01-03T00:00:00Z');
    expect(anoZero.status).toBe(200);
    expect(anoZero.body.data).toMatchObject({ de: '0000-01-01T00:00:00.000Z', ate: '0000-01-03T00:00:00.000Z', conversas: [] });
  });
});

describe('avaliação de 17/12 — o telefone sai mascarado em qualquer formato', () => {
  it('com espaço, traço, parênteses, JID do WhatsApp e colado a um nome; UUID, data e hora ficam', () => {
    for (const t of ['+55 (11) 98888-7777', '55 11 98888 7777', '(11) 98888-7777', '988887777', '5511988887777@s.whatsapp.net', '5511988887777-1612345678@g.us']) {
      expect(semTelefone(`contato ${t} falhou`), t).toBe('contato [número omitido] falhou');
    }
    expect(semTelefone('tel_5511988887777')).toBe('tel_[número omitido]');
    const id = '123e4567-e89b-12d3-a456-426614174000 em 2026-12-17T10:00:00.000Z, R$ 1.234,56 às 14:00 de 17/12/2026';
    expect(semTelefone(id)).toBe(id);
  });
});
