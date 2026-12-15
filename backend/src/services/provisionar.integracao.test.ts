/**
 * PROVISIONAMENTO — de ponta a ponta contra o Postgres de teste, pela API.
 *
 * Só o modelo de IA é mockado (`chat`). Banco, services de knowledge,
 * produto, agenda, etapa, agente e fluxo são reais — é o que prova que a
 * migration 0075 existe, que o re-provisionamento não duplica nada e que a
 * simulação em sombra não deixa rastro (conversa, mensagem, reunião, run).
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
import { ValidationError } from '../utils/errors';
import { criarEtapasFixas } from './tag.service';
import { __clearKeyCache } from './ai/client-factory';
import { mensagemDeModeloInvalido } from './ai/modelos';
import { SPEC_CLINICA, SPEC_MINIMO, SPEC_SDR } from './provisionar/fixtures.test-util';
import { NOS } from './provisionar/template-fluxo';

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
  chatMock.mockResolvedValue(respostaChat(JSON.stringify({ mensagem_de_resposta: 'ok', intencao: 'outro', rota: 'respondeu', resumo: 'ok' })));
  modelosDaContaMock.mockResolvedValue([{ model: 'gpt-4.1', disponivelNaChave: true, capacidades: { model: 'gpt-4.1', cadastrado: true } }]);
  exigirModeloValidoMock.mockImplementation(async (p: { model?: string | null }) => ({ ok: true, model: p.model ?? '', verificado: true }));
  testarChaveMock.mockResolvedValue({ ok: true, message: 'Conexao OK' });
});

/** E4.3: o bloco dinâmico (memória, quem é a pessoa) vai numa mensagem `system` depois do histórico. */
const dinamicoDe = (c: { messages: { role: string; content: string }[] }) =>
  c.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');

describe('POST /admin/provisionar/agente', () => {
  it('cria base+docs, serviços, etapas, agenda, agente (prompt por seções) e fluxo em sombra — versão 1', async () => {
    const { token, user } = await superAdmin();
    const { account, carlos } = await contaCliente();

    const res = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_CLINICA });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const d = res.body.data;
    expect(d.versao).toBe(1);
    expect(d.productIds).toHaveLength(2);
    expect(Object.keys(d.etapas)).toEqual(['Em atendimento', 'Agendado', 'Com humano']);
    expect(d.profissionais).toEqual({ 'carlos@clinicavidaplena.com': carlos!.id });
    // E7.4: a conta do cenário tem inbox WhatsApp (Evolution, não oficial) e a clínica liga o follow-up —
    // o ÚNICO aviso esperado é o do canal; qualquer outro aviso continua sendo falha.
    expect(d.avisos).toHaveLength(1);
    expect(d.avisos[0]).toContain('Evolution API (canal NÃO oficial');
    expect(d.avisos[0]).toContain('janela de 24 h');

    // Base + 3 documentos marcados como do provisionamento, pendentes de indexação.
    const base = await prismaTest.knowledgeBase.findUnique({ where: { id: d.knowledgeBaseId } });
    expect(base?.name).toBe('Clínica Vida Plena — base da Bia');
    expect(base?.businessContext).toContain('Clínica médica com foco');
    const docs = await prismaTest.knowledgeDoc.findMany({ where: { baseId: d.knowledgeBaseId }, orderBy: { createdAt: 'asc' } });
    expect(docs.map((x) => x.title)).toEqual(['Sobre o negócio', 'Convênios', 'Perguntas frequentes']);
    expect(docs.every((x) => x.sourceRef === 'provisionamento' && x.status === 'pending')).toBe(true);
    expect(docs[2].content).toBe('P: Atendem sábado?\nR: Não, de segunda a sexta.\n\nP: Tem estacionamento?\nR: Sim, gratuito para pacientes.');

    // Serviços com duração.
    const produtos = await prismaTest.product.findMany({ where: { accountId: account.id }, orderBy: { nome: 'asc' } });
    expect(produtos.map((p) => [p.nome, p.duracaoMinutos, Number(p.valorPadrao)])).toEqual([
      ['Avaliação', 20, 0],
      ['Consulta clínica', 30, 250],
    ]);

    // Etapas novas ANTES das fixas.
    const etapas = await prismaTest.tag.findMany({ where: { accountId: account.id, type: 'stage' }, orderBy: { ordem: 'asc' } });
    expect(etapas.map((e) => e.name)).toEqual(['Em atendimento', 'Agendado', 'Com humano', 'Fechado', 'Perdido']);

    // Agenda: regras + profissional.
    const cfg = await prismaTest.agendaConfiguracao.findUnique({ where: { accountId: account.id } });
    expect(cfg).toMatchObject({ antecedenciaMinimaMinutos: 120, etapaAoAgendar: 'agendado' });
    const prof = await prismaTest.agendaProfissional.findUnique({ where: { userId: carlos!.id } });
    expect(prof?.ativo).toBe(true);
    expect(prof?.horarios).toEqual({
      '1': [{ inicio: '08:00', fim: '12:00' }, { inicio: '13:00', fim: '18:00' }],
      '2': [{ inicio: '08:00', fim: '12:00' }, { inicio: '13:00', fim: '18:00' }],
      '3': [{ inicio: '08:00', fim: '12:00' }, { inicio: '13:00', fim: '18:00' }],
      '4': [{ inicio: '08:00', fim: '12:00' }, { inicio: '13:00', fim: '18:00' }],
      '5': [{ inicio: '08:00', fim: '12:00' }, { inicio: '13:00', fim: '18:00' }],
    });

    // Agente — modelo padrão do provisionamento (gpt-4.1), conferido ANTES de criar.
    const agente = await prismaTest.aiAgent.findUnique({ where: { id: d.agentId } });
    expect(agente).toMatchObject({ name: 'Bia', role: 'responder', provider: 'openai', model: 'gpt-4.1', knowledgeBaseId: d.knowledgeBaseId, specVersao: 1 });
    expect(exigirModeloValidoMock).toHaveBeenCalledWith(expect.objectContaining({ accountId: account.id, provider: 'openai', model: 'gpt-4.1' }));
    expect(Number(agente!.temperature)).toBe(0.4);
    expect(agente!.systemPrompt).toContain('IDENTIDADE');
    expect(agente!.systemPrompt).toContain('AGENDA');
    expect(agente!.tools).toEqual(['lembrar', 'buscar_conhecimento']);
    // exigirReserva: valor EFETIVO gravado (Consulta clínica custa R$ 250 → ligada).
    expect(agente!.agenda).toEqual({ ativo: true, profissionalIds: [carlos!.id], produtoIds: d.productIds, exigirReserva: true });
    expect(agente!.memoryFields).toEqual([
      { chave: 'motivo', descricao: 'motivo do contato', escopo: 'memoria' },
      { chave: 'ja_paciente', descricao: 'se já é paciente (sim/não)', escopo: 'memoria' },
    ]);
    expect((agente!.outputSchema as { properties: { rota: { enum: string[] } } }).properties.rota.enum).toEqual(['respondeu', 'humano', 'encerrou']);
    expect(agente!.spec).toMatchObject({ versao: 1, agente: { nome: 'Bia' } });

    // Fluxo em sombra, com as portas.
    const flow = await prismaTest.flow.findUnique({ where: { id: d.flowId } });
    expect(flow).toMatchObject({ name: 'Atendimento — Bia', status: 'shadow', inboxIds: null });
    const graph = flow!.graph as { nodes: { id: string; type: string; config: Record<string, unknown> }[]; edges: { source: string; branch?: string; target: string }[] };
    expect(graph.nodes.find((n) => n.id === NOS.atender)?.config.agentId).toBe(d.agentId);
    expect(graph.edges.filter((e) => e.source === NOS.atender).map((e) => e.branch).sort()).toEqual(['agendou', 'encerrou', 'humano', 'respondeu']);

    // Versão + auditoria.
    const versoes = await prismaTest.agentSpecVersion.findMany({ where: { agentId: d.agentId } });
    expect(versoes).toHaveLength(1);
    expect(versoes[0]).toMatchObject({ versao: 1, flowId: d.flowId, criadoPor: user.id, accountId: account.id });
    const evento = await prismaTest.event.findFirst({ where: { accountId: account.id, eventType: 'agente.provisionado' } });
    expect(evento).toMatchObject({ entityType: 'ai_agent', entityId: d.agentId, actorId: user.id });
  });

  it('de novo com o mesmo nome ATUALIZA: mesmos ids, versão 2, nada duplicado, doc regravado', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const primeiro = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_CLINICA });
    expect(primeiro.status).toBe(201);
    // Alguém pôs o fluxo em active entre um provisionamento e outro: fica.
    await prisma.flow.update({ where: { id: primeiro.body.data.flowId }, data: { status: 'active' } });

    const spec2 = { ...SPEC_CLINICA, negocio: { ...SPEC_CLINICA.negocio, sobre: 'Texto novo sobre a clínica.' } };
    const segundo = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: spec2 });
    expect(segundo.status, JSON.stringify(segundo.body)).toBe(200);

    const a = primeiro.body.data;
    const b = segundo.body.data;
    expect(b.agentId).toBe(a.agentId);
    expect(b.flowId).toBe(a.flowId);
    expect(b.knowledgeBaseId).toBe(a.knowledgeBaseId);
    expect(b.productIds).toEqual(a.productIds);
    expect(b.etapas).toEqual(a.etapas);
    expect(b.versao).toBe(2);

    expect(await prismaTest.aiAgent.count({ where: { accountId: account.id } })).toBe(1);
    expect(await prismaTest.flow.count({ where: { accountId: account.id } })).toBe(1);
    expect(await prismaTest.knowledgeBase.count({ where: { accountId: account.id } })).toBe(1);
    expect(await prismaTest.knowledgeDoc.count({ where: { accountId: account.id } })).toBe(3);
    expect(await prismaTest.product.count({ where: { accountId: account.id } })).toBe(2);
    expect(await prismaTest.tag.count({ where: { accountId: account.id, type: 'stage' } })).toBe(5);
    expect(await prismaTest.agentSpecVersion.count({ where: { agentId: a.agentId } })).toBe(2);

    const sobre = await prismaTest.knowledgeDoc.findFirst({ where: { baseId: a.knowledgeBaseId, title: 'Sobre o negócio' } });
    expect(sobre?.content).toContain('Texto novo sobre a clínica.');
    const flow = await prismaTest.flow.findUnique({ where: { id: a.flowId } });
    expect(flow?.status).toBe('active');
    expect(flow?.version).toBe(2);
    expect(await prismaTest.event.count({ where: { accountId: account.id, eventType: 'agente.atualizado' } })).toBe(1);
  });

  it('conta sem chave de IA → 409 dizendo qual chave configurar', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente({ comChave: false });
    const res = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_MINIMO });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IA_SEM_CHAVE');
    expect(res.body.error.message).toContain('Configure a chave OpenAI ou Anthropic da conta em Integrações');
    expect(await prismaTest.aiAgent.count()).toBe(0);
  });

  it('conta inexistente → 404; spec inválido → 400 em português com o caminho; admin comum → 403', async () => {
    const { token } = await superAdmin();
    const { account, tokenAdmin } = await contaCliente();

    const r404 = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: randomUUID(), spec: SPEC_MINIMO });
    expect(r404.status).toBe(404);
    expect(r404.body.error.message).toBe('Conta não encontrada');

    const r400 = await request(app)
      .post(`${ROTA}/agente`)
      .set(authHeader(token))
      .send({ accountId: account.id, spec: { ...SPEC_MINIMO, negocio: { segmento: 'clinica', sobre: 'x' }, agente: { nome: 'A', tom: 'bravo' } } });
    expect(r400.status).toBe(400);
    expect(r400.body.error.code).toBe('VALIDATION_ERROR');
    expect(r400.body.error.message).toBe('Dados inválidos: spec.negocio.nome — negocio.nome é obrigatório');
    expect(r400.body.error.fieldErrors).toContainEqual({ field: 'spec.agente.tom', message: 'tom precisa ser um de: acolhedor, direto, formal, descontraido' });

    // Envelope sem spec e spec sem os objetos obrigatórios: nada de "Required".
    const semSpec = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id });
    expect(semSpec.status).toBe(400);
    expect(semSpec.body.error.message).toBe('Dados inválidos: spec — spec é obrigatório');
    const semObjetos = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ spec: { versao: 1 } });
    expect(semObjetos.status).toBe(400);
    expect(semObjetos.body.error.fieldErrors).toContainEqual({ field: 'accountId', message: 'accountId é obrigatório' });
    expect(semObjetos.body.error.fieldErrors).toContainEqual({ field: 'spec.negocio', message: 'spec.negocio é obrigatório' });
    expect(JSON.stringify(semObjetos.body)).not.toContain('Required');

    const r403 = await request(app).post(`${ROTA}/agente`).set(authHeader(tokenAdmin)).send({ accountId: account.id, spec: SPEC_MINIMO });
    expect(r403.status).toBe(403);
    expect(await request(app).get(`${ROTA}/conversas-teste/clinica`).set(authHeader(tokenAdmin)).then((r) => r.status)).toBe(403);
  });

  it('[G] modelo inexistente (ou chave sem acesso) → 400 ANTES de criar qualquer coisa', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    exigirModeloValidoMock.mockRejectedValueOnce(new ValidationError(mensagemDeModeloInvalido('gpt-9')));

    const res = await request(app)
      .post(`${ROTA}/agente`)
      .set(authHeader(token))
      .send({ accountId: account.id, spec: { ...SPEC_MINIMO, agente: { ...SPEC_MINIMO.agente, model: 'gpt-9' } } });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('Modelo "gpt-9" não existe ou a chave não tem acesso');
    expect(exigirModeloValidoMock).toHaveBeenCalledWith(expect.objectContaining({ accountId: account.id, provider: 'openai', model: 'gpt-9' }));
    expect(await prismaTest.aiAgent.count()).toBe(0);
    expect(await prismaTest.knowledgeBase.count()).toBe(0);
    expect(await prismaTest.flow.count()).toBe(0);
    expect(await prismaTest.product.count()).toBe(0);
  });

  it('[G] spec v1.1 (sdr): só o item agendável vira Product; prompt com COMO VENDER e CATÁLOGO; 3 toques; modelo/raciocinio do spec', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const res = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_SDR });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const d = res.body.data;

    expect(d.productIds).toHaveLength(2);
    const produtos = await prismaTest.product.findMany({ where: { accountId: account.id }, orderBy: { nome: 'asc' } });
    expect(produtos.map((p) => [p.nome, p.duracaoMinutos, Number(p.valorPadrao)])).toEqual([
      ['Avaliação', 30, 0],
      ['Limpeza de pele', 60, 180],
    ]);

    const agente = await prismaTest.aiAgent.findUnique({ where: { id: d.agentId } });
    expect(agente).toMatchObject({ name: 'Sofia', provider: 'openai', model: 'gpt-5-mini' });
    // E1.3: o raciocínio do spec vai junto, com o campo citado no erro e ferramentas ligadas.
    expect(exigirModeloValidoMock).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: account.id, provider: 'openai', model: 'gpt-5-mini', raciocinio: 'low', usaFerramentas: true, campoRaciocinio: 'agente.raciocinio' })
    );
    expect(agente!.systemPrompt).toContain('COMO VENDER');
    expect(agente!.systemPrompt).toContain('| Está caro | A avaliação é gratuita e o plano cabe em 10x. |');
    expect(agente!.systemPrompt).toContain('- Plano mensal — R$ 390,00 por mês — 4 sessões por mês');
    expect(agente!.systemPrompt).not.toContain('atendente virtual');

    const sobre = await prismaTest.knowledgeDoc.findFirst({ where: { baseId: d.knowledgeBaseId, title: 'Sobre o negócio' } });
    expect(sobre?.content).toContain('- Limpeza de pele — R$ 180,00 por sessão');

    const flow = await prismaTest.flow.findUnique({ where: { id: d.flowId } });
    const graph = flow!.graph as { nodes: { id: string; type: string; config: Record<string, unknown> }[] };
    expect(graph.nodes.find((n) => n.id === NOS.atender)?.config).toMatchObject({
      enviarTextoAoTransferir: true,
      mensagemAoTransferir: 'Vou chamar alguém da equipe para te ajudar, um instante.',
    });
    expect(graph.nodes.find((n) => n.id === 'avisar_transferencia')).toBeUndefined();
    expect(graph.nodes.filter((n) => n.type === 'flow.aguardar' && n.id.startsWith('fu')).map((n) => n.config.valor)).toEqual([2, 24, 72]);

    // O spec gravado é o normalizado (v1.1 com derivados) e passa de novo na validação (reverter revalida).
    expect(agente!.spec).toMatchObject({ versao: 1.1, agente: { papel: 'sdr', raciocinio: 'low' }, followup: { tentativas: ['2h', '1d', '3d'], aposHoras: 2, maxTentativas: 3 } });
    // Sem profissional na conta (marina): aviso, agenda do agente desligada.
    expect(d.avisos.join(' ')).toContain('marina@studioluz.com não tem usuário ativo');
  });

  it('profissional sem usuário na conta → aviso (não erro) e agenda do agente desligada', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente({ comCarlos: false });
    const res = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_CLINICA });
    expect(res.status).toBe(201);
    expect(res.body.data.profissionais).toEqual({ 'carlos@clinicavidaplena.com': null });
    expect(res.body.data.avisos.join(' ')).toContain('carlos@clinicavidaplena.com não tem usuário ativo nesta conta');
    expect(res.body.data.avisos.join(' ')).toContain('Agenda desligada no agente');
    const agente = await prismaTest.aiAgent.findUnique({ where: { id: res.body.data.agentId } });
    expect(agente?.agenda).toBeNull();
    expect(agente?.systemPrompt).toContain('AGENDA'); // o prompt segue o spec; a habilidade liga quando houver profissional
  });

  it('inboxIds restringe o fluxo; inbox de outra conta → 400', async () => {
    const { token } = await superAdmin();
    const { account, inbox } = await contaCliente();
    const ok = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: { ...SPEC_MINIMO, inboxIds: [inbox.id] } });
    expect(ok.status).toBe(201);
    expect((await prismaTest.flow.findUnique({ where: { id: ok.body.data.flowId } }))?.inboxIds).toEqual([inbox.id]);

    const ruim = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: { ...SPEC_MINIMO, inboxIds: [randomUUID()] } });
    expect(ruim.status).toBe(400);
    expect(ruim.body.error.message).toContain('inbox não encontrada nesta conta');
  });
});

describe('GET / PUT / reverter / publicar', () => {
  it('GET devolve spec, fluxo e versões; PUT re-provisiona; reverter aplica a versão antiga como versão nova', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_CLINICA });
    const agentId = criado.body.data.agentId as string;

    // PUT: agenda e FAQ saem.
    const semAgenda = { ...SPEC_CLINICA, agenda: { ativo: false }, conhecimento: { textos: SPEC_CLINICA.conhecimento!.textos } };
    const put = await request(app).put(`${ROTA}/agente/${agentId}`).set(authHeader(token)).send({ spec: semAgenda });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.data.versao).toBe(2);
    expect((await prismaTest.aiAgent.findUnique({ where: { id: agentId } }))?.agenda).toBeNull();
    expect(await prismaTest.knowledgeDoc.count({ where: { accountId: account.id } })).toBe(2);
    const graph2 = (await prismaTest.flow.findUnique({ where: { id: criado.body.data.flowId } }))!.graph as { edges: { branch?: string }[] };
    expect(graph2.edges.some((e) => e.branch === 'agendou')).toBe(false);

    // GET.
    const get = await request(app).get(`${ROTA}/agente/${agentId}`).set(authHeader(token));
    expect(get.status).toBe(200);
    expect(get.body.data).toMatchObject({ agentId, accountId: account.id, nome: 'Bia', versao: 2, flow: { id: criado.body.data.flowId, status: 'shadow', inboxIds: null } });
    expect(get.body.data.spec.agenda.ativo).toBe(false);
    expect(get.body.data.versoes.map((v: { versao: number }) => v.versao)).toEqual([2, 1]);

    // Reverter para a 1: agenda volta, FAQ volta, versão 3.
    const rev = await request(app).post(`${ROTA}/agente/${agentId}/reverter`).set(authHeader(token)).send({ versao: 1 });
    expect(rev.status, JSON.stringify(rev.body)).toBe(200);
    expect(rev.body.data.versao).toBe(3);
    expect((await prismaTest.aiAgent.findUnique({ where: { id: agentId } }))?.agenda).toMatchObject({ ativo: true });
    expect(await prismaTest.knowledgeDoc.count({ where: { accountId: account.id } })).toBe(3);
    expect(await prismaTest.event.count({ where: { accountId: account.id, eventType: 'agente.revertido' } })).toBe(1);

    const semVersao = await request(app).post(`${ROTA}/agente/${agentId}/reverter`).set(authHeader(token)).send({ versao: 9 });
    expect(semVersao.status).toBe(404);
    const naoProvisionado = await request(app).get(`${ROTA}/agente/${randomUUID()}`).set(authHeader(token));
    expect(naoProvisionado.status).toBe(404);
  });

  it('GET normaliza na LEITURA o spec gravado em v1 cru (agente provisionado antes da v1.1) — e não grava nada', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_CLINICA });
    const agentId = criado.body.data.agentId as string;

    // Como um agente antigo: o spec guardado é o v1 do operador, sem tentativas/agendavel/defaults.
    const cru = JSON.parse(JSON.stringify(SPEC_CLINICA));
    await prismaTest.aiAgent.update({ where: { id: agentId }, data: { spec: cru } });

    const get = await request(app).get(`${ROTA}/agente/${agentId}`).set(authHeader(token));
    expect(get.status, JSON.stringify(get.body)).toBe(200);
    const spec = get.body.data.spec;
    expect(spec.followup.tentativas).toEqual(['24h', '24h']); // aposHoras 24 × maxTentativas 2
    expect(spec.followup.janela).toEqual({ inicio: '08:00', fim: '20:00' });
    expect(spec.servicos[0]).toMatchObject({ nome: 'Consulta clínica', agendavel: true });

    // Só a leitura foi normalizada: a coluna continua como estava.
    expect((await prismaTest.aiAgent.findUnique({ where: { id: agentId } }))?.spec).toEqual(cru);
  });

  it('publicar: active demove outro fluxo ativo; shadow volta; sem chave de IA → 409', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const outro = await prisma.flow.create({
      data: { accountId: account.id, name: 'Antigo', status: 'active', graph: { nodes: [{ id: 'g', type: 'trigger.message_received' }], edges: [] } },
    });
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_CLINICA });
    const agentId = criado.body.data.agentId as string;

    const ativo = await request(app).post(`${ROTA}/agente/${agentId}/publicar`).set(authHeader(token)).send({ status: 'active' });
    expect(ativo.status, JSON.stringify(ativo.body)).toBe(200);
    expect(ativo.body.data).toEqual({ agentId, flowId: criado.body.data.flowId, status: 'active' });
    expect((await prismaTest.flow.findUnique({ where: { id: outro.id } }))?.status).toBe('draft');

    const sombra = await request(app).post(`${ROTA}/agente/${agentId}/publicar`).set(authHeader(token)).send({ status: 'shadow' });
    expect(sombra.body.data.status).toBe('shadow');

    await prisma.account.update({ where: { id: account.id }, data: { openaiApiKey: null } });
    __clearKeyCache();
    const semChave = await request(app).post(`${ROTA}/agente/${agentId}/publicar`).set(authHeader(token)).send({ status: 'active' });
    expect(semChave.status).toBe(409);
    expect(semChave.body.error.message).toBe('A conta não tem chave OpenAI. Configure a chave OpenAI da conta em Integrações.');
    expect((await prismaTest.flow.findUnique({ where: { id: criado.body.data.flowId } }))?.status).toBe('shadow');

    const invalido = await request(app).post(`${ROTA}/agente/${agentId}/publicar`).set(authHeader(token)).send({ status: 'ligado' });
    expect(invalido.status).toBe(400);
    expect(invalido.body.error.message).toContain('status precisa ser draft, shadow ou active');
  });
});

describe('[G] leituras para o kit: GET agente enriquecido, GET conta, PUT ia', () => {
  it('GET /agente/:id traz prompt, agenda (configuração + profissionais), serviços, usuários, inboxes e ia', async () => {
    const { token } = await superAdmin();
    const { account, carlos, inbox } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_CLINICA });
    expect(criado.status).toBe(201);
    const agentId = criado.body.data.agentId as string;

    const get = await request(app).get(`${ROTA}/agente/${agentId}`).set(authHeader(token));
    expect(get.status, JSON.stringify(get.body)).toBe(200);
    const d = get.body.data;
    expect(d.prompt).toContain('IDENTIDADE');
    expect(d.prompt).toContain('CATÁLOGO');
    expect(d.agenda).toMatchObject({
      ativo: true,
      configuracao: { antecedenciaMinimaMinutos: 120, etapaAoAgendar: 'agendado' },
      profissionais: [{ userId: carlos!.id, nome: 'Dr. Carlos', email: 'carlos@clinicavidaplena.com' }],
    });
    // A trava para marcar é calculada (onda 2): a Consulta clínica custa R$ 250, então nasce LIGADA e o agente grava o efetivo.
    expect(d.agenda.exigirReserva).toBe(true);
    expect(d.spec.agenda.exigirReserva).toBe(true);
    expect(d.servicos).toEqual([
      { id: criado.body.data.productIds[0], nome: 'Consulta clínica', valorPadrao: 250, unidade: null, duracaoMinutos: 30, agendavel: true, ativo: true },
      { id: criado.body.data.productIds[1], nome: 'Avaliação', valorPadrao: null, unidade: null, duracaoMinutos: 20, agendavel: true, ativo: true },
    ]);
    expect(d.usuarios.map((u: { email: string; role: string; ativo: boolean }) => [u.email, u.role, u.ativo])).toContainEqual([
      'carlos@clinicavidaplena.com',
      'admin',
      true,
    ]);
    expect(d.inboxes).toEqual([{ id: inbox.id, nome: 'WhatsApp', canal: 'whatsapp', ativa: true, conectada: false, estado: null }]);
    expect(d.ia).toEqual({ provider: 'openai', model: 'gpt-4.1', raciocinio: null, temChave: true });
    expect(JSON.stringify(get.body)).not.toContain('sk-teste');
  });

  it('GET /conta/:accountId: conta mascarada + usuários + inboxes + ia + agentes; PUT /conta/:accountId/ia grava a chave e confere o modelo', async () => {
    const { token } = await superAdmin();
    const { account, tokenAdmin } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_MINIMO });
    expect(criado.status).toBe(201);

    const get = await request(app).get(`${ROTA}/conta/${account.id}`).set(authHeader(token));
    expect(get.status, JSON.stringify(get.body)).toBe(200);
    expect(get.body.data.conta).toMatchObject({ id: account.id, nome: 'Clínica Vida Plena', openaiApiKey: '••••', temChaveOpenai: true, temChaveAnthropic: false }); // 'sk-teste' tem 8 caracteres: a máscara não mostra o fim
    expect(JSON.stringify(get.body)).not.toContain('sk-teste');
    expect(get.body.data.ia).toEqual({ provider: 'openai', model: 'gpt-4.1', temChave: true, temChaveOpenai: true, temChaveAnthropic: false });
    expect(get.body.data.agentes).toEqual([{ id: criado.body.data.agentId, nome: 'Léo', versao: 1, flowStatus: 'shadow' }]);
    // 1D: modelos (1A) e alertasModelo (1B) acompanham a conta; falha na consulta não derruba a leitura.
    expect(get.body.data.modelos).toEqual([expect.objectContaining({ model: 'gpt-4.1', disponivelNaChave: true })]);
    expect(get.body.data.alertasModelo).toEqual([]);
    modelosDaContaMock.mockRejectedValueOnce(new Error('OpenAI fora'));
    const semModelos = await request(app).get(`${ROTA}/conta/${account.id}`).set(authHeader(token));
    expect(semModelos.status).toBe(200);
    expect(semModelos.body.data.modelos).toEqual([]);
    expect(get.body.data.usuarios.length).toBeGreaterThanOrEqual(2);
    expect(get.body.data.inboxes).toHaveLength(1);

    // PUT ia: grava a chave Anthropic (cache de chave derrubado: hasProvider vê na hora), modelo conferido com a chave nova.
    const put = await request(app)
      .put(`${ROTA}/conta/${account.id}/ia`)
      .set(authHeader(token))
      .send({ provider: 'anthropic', apiKey: 'sk-ant-nova-chave-12345', model: 'claude-sonnet-4-5' });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.data.ia).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-4-5', temChaveAnthropic: true, temChaveOpenai: true, verificado: true });
    expect(JSON.stringify(put.body)).not.toContain('sk-ant-nova');
    expect((await prismaTest.account.findUnique({ where: { id: account.id } }))?.anthropicApiKey).toBe('sk-ant-nova-chave-12345');
    expect(exigirModeloValidoMock).toHaveBeenCalledWith({ accountId: account.id, provider: 'anthropic', model: 'claude-sonnet-4-5' });
    expect(await prismaTest.event.count({ where: { accountId: account.id, eventType: 'account.integrations_updated' } })).toBe(1);

    // Chave RECUSADA pelo provedor (401): 400 e NADA muda — a chave que funcionava continua lá.
    const chaveAntes = (await prismaTest.account.findUnique({ where: { id: account.id } }))?.openaiApiKey;
    expect(chaveAntes).toBe('sk-teste');
    const modeloChamadas = exigirModeloValidoMock.mock.calls.length;
    testarChaveMock.mockResolvedValueOnce({ ok: false, status: 401, message: 'Chave invalida (401)' });
    const recusada = await request(app)
      .put(`${ROTA}/conta/${account.id}/ia`)
      .set(authHeader(token))
      .send({ provider: 'openai', apiKey: '  sk-chave-ruim-000000  ', model: 'gpt-4.1' });
    expect(recusada.status).toBe(400);
    expect(recusada.body.error.message).toContain('Chave recusada pelo provedor; nada foi alterado');
    expect(testarChaveMock).toHaveBeenLastCalledWith('sk-chave-ruim-000000'); // a NOVA, já aparada
    expect((await prismaTest.account.findUnique({ where: { id: account.id } }))?.openaiApiKey).toBe(chaveAntes);
    expect(exigirModeloValidoMock.mock.calls.length).toBe(modeloChamadas); // nem chegou a conferir o modelo
    expect(await prismaTest.event.count({ where: { accountId: account.id, eventType: 'account.integrations_updated' } })).toBe(1);

    // Falha do teste que NÃO é 401 (chave restrita sem permissão de listar, 429, rede): grava, com aviso.
    testarChaveMock.mockResolvedValueOnce({ ok: false, status: 403, message: 'Chave sem permissao (403)' });
    const restrita = await request(app)
      .put(`${ROTA}/conta/${account.id}/ia`)
      .set(authHeader(token))
      .send({ provider: 'openai', apiKey: 'sk-chave-restrita-111111' });
    expect(restrita.status, JSON.stringify(restrita.body)).toBe(200);
    expect(restrita.body.data.ia.aviso).toContain('Não deu para validar a chave agora (Chave sem permissao (403))');
    expect((await prismaTest.account.findUnique({ where: { id: account.id } }))?.openaiApiKey).toBe('sk-chave-restrita-111111');

    // Modelo inválido: a chave fica gravada, mas o 400 avisa.
    exigirModeloValidoMock.mockRejectedValueOnce(new ValidationError(mensagemDeModeloInvalido('gpt-9')));
    const ruim = await request(app)
      .put(`${ROTA}/conta/${account.id}/ia`)
      .set(authHeader(token))
      .send({ provider: 'openai', apiKey: 'sk-openai-outra-chave-999', model: 'gpt-9' });
    expect(ruim.status).toBe(400);
    expect(ruim.body.error.message).toContain('A chave foi gravada, mas: Modelo "gpt-9" não existe');
    expect((await prismaTest.account.findUnique({ where: { id: account.id } }))?.openaiApiKey).toBe('sk-openai-outra-chave-999');

    // Chave mascarada, provider inválido, conta inexistente, admin comum.
    const mascarada = await request(app).put(`${ROTA}/conta/${account.id}/ia`).set(authHeader(token)).send({ provider: 'openai', apiKey: '••••1234' });
    expect(mascarada.status).toBe(400);
    expect(mascarada.body.error.message).toContain('apiKey veio mascarada');
    const provider = await request(app).put(`${ROTA}/conta/${account.id}/ia`).set(authHeader(token)).send({ provider: 'gemini', apiKey: 'x'.repeat(20) });
    expect(provider.status).toBe(400);
    expect(provider.body.error.message).toContain('provider precisa ser openai ou anthropic');
    expect((await request(app).get(`${ROTA}/conta/${randomUUID()}`).set(authHeader(token))).status).toBe(404);
    expect((await request(app).get(`${ROTA}/conta/nao-uuid`).set(authHeader(token))).status).toBe(400);
    expect((await request(app).get(`${ROTA}/conta/${account.id}`).set(authHeader(tokenAdmin))).status).toBe(403);
    expect((await request(app).put(`${ROTA}/conta/${account.id}/ia`).set(authHeader(tokenAdmin)).send({ provider: 'openai', apiKey: 'x'.repeat(20) })).status).toBe(403);
  });
});

function humanoTurno0Custo(conversas: { turnos: { custoUsd: unknown }[] }[]) {
  return conversas[0].turnos[0].custoUsd;
}

describe('POST /agente/:id/simular (sombra, nada grava)', () => {
  it('uma conversa transfere por "humano", outra agenda via efeitos, o histórico acumula — e o banco fica limpo', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    // `exigirReserva: false` explícito: o agente antigo, em que `agendar` ainda aceita o id do horário.
    const specSemTrava = { ...SPEC_CLINICA, agenda: { ...SPEC_CLINICA.agenda!, exigirReserva: false } };
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: specSemTrava });
    expect(criado.status).toBe(201);
    const agentId = criado.body.data.agentId as string;
    // O `false` explícito é GRAVADO como false (não vira "ausente"): vale o que o spec disse.
    expect((await prismaTest.aiAgent.findUnique({ where: { id: agentId } }))!.agenda).toMatchObject({ exigirReserva: false });

    // O id sai da consulta desta conversa — o modelo não tem como montar um.
    let horarioId = '';
    chatMock.mockImplementation(async (req: { messages: { role: string; content: string }[] }) => {
      const ultima = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const resultado = ultimoResultado(req);
      if (resultado.startsWith('Marcado')) {
        return respostaChat(JSON.stringify({ mensagem_de_resposta: 'Marcado! Você recebe um lembrete.', intencao: 'outro', rota: 'respondeu', resumo: 'agendou' }));
      }
      if (resultado.startsWith('Horários livres')) {
        horarioId = primeiroHorarioDaConsulta(resultado).id;
        return respostaChat('', [{ id: 't2', name: 'agendar', arguments: { id: horarioId } }]);
      }
      if (/humano/i.test(ultima)) {
        return respostaChat(JSON.stringify({ mensagem_de_resposta: '', intencao: 'outro', rota: 'humano', motivo_transferencia: 'fora_do_escopo', resumo: 'pediu uma pessoa' }));
      }
      if (/confirmo/i.test(ultima)) {
        return respostaChat('', [{ id: 't1', name: 'consultar_horarios', arguments: { servico: 'Consulta clínica' } }]);
      }
      return respostaChat(JSON.stringify({ mensagem_de_resposta: `entendi: ${ultima}`, intencao: 'outro', rota: 'respondeu', resumo: 'em andamento' }));
    });

    const res = await request(app)
      .post(`${ROTA}/agente/${agentId}/simular`)
      .set(authHeader(token))
      .send({
        conversas: [
          { nome: 'Pede humano', mensagens: ['oi', 'quero falar com humano', 'isto nunca roda'] },
          { nome: 'Agenda', mensagens: ['quero marcar consulta', 'sim, confirmo'] },
        ],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const { resumo, conversas } = res.body.data;
    expect(resumo).toMatchObject({ conversas: 2, transferidas: 1, agendadas: 1, comErro: 0 });
    // E1.6: tokens e custo separados; 4 chamadas (oi, humano, marcar + a de depois da ferramenta, + a do 'confirmo').
    expect(resumo.tokens.entrada).toBeGreaterThan(0);
    expect(resumo.tokens).toMatchObject({ entradaCache: expect.any(Number), saida: expect.any(Number) });
    expect(resumo.custoUsd.total).toBeGreaterThan(0);
    expect(resumo.custoUsd.entrada + resumo.custoUsd.entradaCache + resumo.custoUsd.saida).toBeCloseTo(resumo.custoUsd.total, 6);
    expect(humanoTurno0Custo(conversas)).toMatchObject({ entrada: 0.00004, entradaCache: 0.00001, saida: 0.00005, total: 0.0001 });

    const humano = conversas[0];
    expect(humano.transferiu).toBe(true);
    expect(humano.turnos).toHaveLength(2); // parou na transferência
    expect(humano.turnos[0]).toMatchObject({ lead: 'oi', resposta: 'entendi: oi', rota: 'respondeu', toolCalls: [] });
    expect(humano.turnos[1]).toMatchObject({ lead: 'quero falar com humano', resposta: null, rota: 'humano', resumo: 'pediu uma pessoa' });

    const agenda = conversas[1];
    expect(agenda.agendou).toBe(true);
    // ETAPA G — o relatório traz os argumentos e o resultado de cada ferramenta.
    // Com `agenda.exigirReserva: false` explícito `agendar` ainda aceita o id; o resultado da consulta é só dado.
    expect(horarioId).toMatch(/^[a-z2-7]{20}$/);
    expect(agenda.turnos[1].toolCalls).toEqual([
      {
        nome: 'consultar_horarios',
        argumentos: { servico: 'Consulta clínica' },
        resultadoResumo: expect.stringContaining('Validade: os ids valem só nesta conversa'),
      },
      { nome: 'agendar', argumentos: { id: horarioId }, resultadoResumo: expect.stringContaining('Marcado:') },
    ]);
    expect(agenda.turnos[1].efeitos.agendou).toMatchObject({ simulado: true, servico: 'Consulta clínica', profissional: 'Dr. Carlos' });
    expect(agenda.turnos[1].resposta).toBe('Marcado! Você recebe um lembrete.');
    // E6.5/2B: o relatório traz o <estado> que o modelo leu em cada turno (texto exato).
    expect(agenda.turnos[0].estado).toMatch(/^<estado>\nfase: descoberta\n.*\n<\/estado>$/s);
    expect(agenda.turnos[1].estado).toContain('<estado>');

    // O histórico da própria conversa simulada chega ao modelo no turno seguinte.
    const chamadaDoSegundoTurno = chatMock.mock.calls
      .map((c) => c[0] as { messages: { role: string; content: string }[]; system: string })
      .find((c) => c.messages.some((m) => m.role === 'user' && m.content === 'quero falar com humano'));
    // (2B: o <estado> da agenda vai como mensagem de sistema no fim; aqui só a conversa.)
    expect(chamadaDoSegundoTurno?.messages.filter((m) => m.role !== 'system').map((m) => [m.role, m.content])).toEqual([
      ['user', 'oi'],
      ['assistant', 'entendi: oi'],
      ['user', 'quero falar com humano'],
    ]);
    // O título do teste não vai mais ao agente como nome do lead (02/12): sem
    // `contato.nome`, o contato não tem nome e o bloco do contato nem entra.
    expect(chamadaDoSegundoTurno?.system).not.toContain('Pede humano');
    expect(chamadaDoSegundoTurno?.system).not.toContain('QUEM É ESTA PESSOA');

    // NADA foi gravado.
    expect(await prismaTest.conversation.count()).toBe(0);
    expect(await prismaTest.message.count()).toBe(0);
    expect(await prismaTest.calendarEvent.count()).toBe(0);
    expect(await prismaTest.flowRun.count()).toBe(0);
  });

  it('[G1] duas conversas reservam o MESMO horário e confirmam SEM id no turno seguinte: as duas agendam, em sequência, e calendar_events = 0', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_CLINICA });
    expect(criado.status, JSON.stringify(criado.body)).toBe(201);
    const agentId = criado.body.data.agentId as string;

    // Cada conversa consulta e reserva o PRIMEIRO horário da sua lista: é o mesmo
    // horário nas duas, com ids diferentes (o id é preso à conversa).
    const reservados: { id: string; rotulo: string }[] = [];
    chatMock.mockImplementation(async (req: { messages: { role: string; content: string }[] }) => {
      const ultima = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const ultimaFerramenta = ultimoResultado(req);
      if (ultimaFerramenta.startsWith('Reservado')) {
        return respostaChat(JSON.stringify({ mensagem_de_resposta: 'Reservei. A consulta é R$ 250,00. Pode marcar?', intencao: 'outro', rota: 'respondeu', resumo: 'reservou' }));
      }
      if (ultimaFerramenta.startsWith('Marcado')) {
        return respostaChat(JSON.stringify({ mensagem_de_resposta: 'Marcado!', intencao: 'outro', rota: 'respondeu', resumo: 'agendou' }));
      }
      if (ultimaFerramenta.startsWith('Horários livres')) {
        const horario = primeiroHorarioDaConsulta(ultimaFerramenta);
        reservados.push(horario);
        return respostaChat('', [{ id: 't2', name: 'reservar', arguments: { horario_id: horario.id } }]);
      }
      if (/confirmo/i.test(ultima)) return respostaChat('', [{ id: 't3', name: 'agendar', arguments: {} }]);
      return respostaChat('', [{ id: 't1', name: 'consultar_horarios', arguments: { servico: 'Consulta clínica' } }]);
    });

    const res = await request(app)
      .post(`${ROTA}/agente/${agentId}/simular`)
      .set(authHeader(token))
      .send({
        conversas: [
          // O título não vai ao agente (02/12): quem distingue as duas no prompt é o `contato.nome`.
          { nome: 'Conversa A', mensagens: ['quero marcar', 'sim, confirmo'], contato: { nome: 'Ana' } },
          { nome: 'Conversa B', mensagens: ['quero marcar', 'sim, confirmo'], contato: { nome: 'Bruno' } },
        ],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { resumo, conversas } = res.body.data;
    expect(resumo).toMatchObject({ conversas: 2, agendadas: 2, comErro: 0 });

    // O MESMO horário nas duas (a sombra de uma não ocupa a agenda da outra) — e um id por conversa.
    expect(reservados).toHaveLength(2);
    expect(reservados[0].rotulo).toBe(reservados[1].rotulo);
    expect(reservados[0].id).not.toBe(reservados[1].id);

    conversas.forEach((c: { agendou: boolean; turnos: { toolCalls: unknown[]; efeitos: { agendou: unknown } }[] }, i: number) => {
      expect(c.agendou).toBe(true);
      expect(c.turnos[0].toolCalls).toEqual([
        { nome: 'consultar_horarios', argumentos: { servico: 'Consulta clínica' }, resultadoResumo: expect.stringContaining('Horários livres para Consulta clínica') },
        { nome: 'reservar', argumentos: { horario_id: reservados[i].id }, resultadoResumo: expect.stringContaining(`Reservado por`) },
      ]);
      expect(c.turnos[1].toolCalls).toEqual([{ nome: 'agendar', argumentos: {}, resultadoResumo: expect.stringContaining('Marcado:') }]);
      expect(c.turnos[1].efeitos.agendou).toMatchObject({ simulado: true, profissional: 'Dr. Carlos' });
    });

    // No turno do "confirmo", o prompt lembrava a reserva — sem o modelo carregar a ref.
    // (O run muta o mesmo array `messages` entre as rodadas de ferramenta, então o
    // turno é identificado pela mensagem do lead em qualquer posição, não pela última.)
    const chamadas = chatMock.mock.calls.map((c) => c[0] as { system: string; messages: { role: string; content: string }[] });
    const confirmoDaA = chamadas.find(
      (c) => dinamicoDe(c).includes('- nome: Ana') && c.messages.some((m) => m.role === 'user' && m.content === 'sim, confirmo')
    );
    // 2B: o fato vem no <estado> (depois do histórico), não no prompt fixo.
    expect(confirmoDaA?.system).not.toContain('RESERVA PENDENTE');
    expect(confirmoDaA?.messages.filter((m) => m.role === 'system').pop()?.content).toMatch(/\nreserva_pendente: [^n].*Consulta clínica \(segura até às \d\d:\d\d\)\n/);

    // Sequencial: toda chamada da A vem antes de qualquer chamada da B.
    const ultimaDaA = chamadas.map((c, i) => (dinamicoDe(c).includes('- nome: Ana') ? i : -1)).filter((i) => i >= 0).pop()!;
    const primeiraDaB = chamadas.findIndex((c) => dinamicoDe(c).includes('- nome: Bruno'));
    expect(ultimaDaA).toBeGreaterThanOrEqual(0);
    expect(primeiraDaB).toBeGreaterThan(ultimaDaA);

    // Nada no banco: nem held, nem scheduled.
    expect(await prismaTest.calendarEvent.count()).toBe(0);
  });

  /*
    02/12 — `agenda.exigirReserva` DE PONTA A PONTA, pelo caminho que o kit mede:
    o spec liga o campo, o provisionamento grava no agente, o prompt e as
    ferramentas perdem o atalho, e a simulação recusa marcar sem reserva (B.2) e
    sem o valor dito depois de reservar (B.3). Depois de marcar, a conversa sabe
    que marcou (C). Tudo em sombra: nada vai ao banco.
  */
  it('[travas] agenda.exigirReserva: o spec grava a trava no agente, e a simulação só marca com reserva + valor dito — depois, JÁ ESTÁ MARCADO', async () => {
    const { token } = await superAdmin();
    const { account, carlos } = await contaCliente();
    const spec = { ...SPEC_CLINICA, agenda: { ...SPEC_CLINICA.agenda!, exigirReserva: true } };
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec });
    expect(criado.status, JSON.stringify(criado.body)).toBe(201);
    const agentId = criado.body.data.agentId as string;

    // Gravado no agente — é o que as ferramentas leem em tempo de execução.
    const agente = await prismaTest.aiAgent.findUnique({ where: { id: agentId } });
    expect(agente!.agenda).toEqual({
      ativo: true,
      profissionalIds: [carlos!.id],
      produtoIds: criado.body.data.productIds,
      exigirReserva: true,
    });
    // O prompt gerado não ensina mais o atalho.
    expect(agente!.systemPrompt).toContain('consulte com `quantidade` 1 e reserve esse horário');
    expect(agente!.systemPrompt).toContain('`agendar` só marca o que foi reservado');
    expect(agente!.systemPrompt).not.toContain('aceita o horário direto');
    // E o kit lê o campo de volta.
    const get = await request(app).get(`${ROTA}/agente/${agentId}`).set(authHeader(token));
    expect(get.body.data.agenda.exigirReserva).toBe(true);
    expect(get.body.data.spec.agenda.exigirReserva).toBe(true);

    let horario = { id: '', rotulo: '' };
    const fala = (texto: string) => respostaChat(JSON.stringify({ mensagem_de_resposta: texto, intencao: 'outro', rota: 'respondeu', resumo: 'em andamento' }));
    chatMock.mockImplementation(async (req: { messages: { role: string; content: string }[] }) => {
      const ultima = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const resultado = ultimoResultado(req);
      // Depois de uma ferramenta, dentro do turno:
      if (resultado.startsWith('Horários livres')) {
        // O modelo tenta o atalho antigo: marcar direto com o id da consulta.
        horario = primeiroHorarioDaConsulta(resultado);
        return respostaChat('', [{ id: 't2', name: 'agendar', arguments: { id: horario.id } }]);
      }
      if (resultado.startsWith('NÃO marquei: reserve')) {
        return respostaChat('', [{ id: 't3', name: 'reservar', arguments: { horario_id: horario.id } }]);
      }
      if (resultado.startsWith('Reservado')) return fala('Reservei. Posso confirmar?'); // sem dizer o valor
      if (resultado.startsWith('NÃO marquei: informe o valor')) return fala('A consulta clínica é R$ 250,00. Posso confirmar?');
      if (resultado.startsWith('Marcado')) return fala('Marcado! Você recebe um lembrete.');
      if (resultado.startsWith('JÁ ESTÁ MARCADO')) return fala('Está marcado, até lá!');
      // Começo do turno:
      if (ultima === 'quero marcar consulta') {
        return respostaChat('', [{ id: 't1', name: 'consultar_horarios', arguments: { servico: 'Consulta clínica' } }]);
      }
      return respostaChat('', [{ id: 't4', name: 'agendar', arguments: {} }]);
    });

    const res = await request(app)
      .post(`${ROTA}/agente/${agentId}/simular`)
      .set(authHeader(token))
      .send({ conversas: [{ nome: 'Marca com trava', mensagens: ['quero marcar consulta', 'sim, confirmo', 'confirmo sim', 'obrigada!'] }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const conversa = res.body.data.conversas[0] as {
      erro: string | null;
      agendou: boolean;
      turnos: { toolCalls: { nome: string; argumentos: unknown; resultadoResumo: string }[]; efeitos: { agendou?: unknown }; resposta: string }[];
    };
    expect(conversa.erro).toBeNull();
    expect(conversa.turnos.map((t) => t.toolCalls.map((c) => c.nome))).toEqual([
      ['consultar_horarios', 'agendar', 'reservar'],
      ['agendar'],
      ['agendar'],
      ['agendar'],
    ]);

    // Turno 1 — a consulta não oferece mais o atalho; `agendar {id}` sem reserva é recusado (B.2); a reserva pede o valor.
    const [consulta, atalho, reserva] = conversa.turnos[0].toolCalls;
    expect(consulta.resultadoResumo).toContain('Horários livres para Consulta clínica (30 min): 1. ');
    expect(consulta.resultadoResumo).not.toMatch(/Ofereça|ofereça|chame|id direto/);
    expect(atalho.argumentos).toEqual({ id: horario.id });
    expect(atalho.resultadoResumo).toBe('NÃO marquei: reserve o horário e informe o valor antes de marcar.');
    expect(reserva.resultadoResumo).toContain(`Reservado por`);
    expect(reserva.resultadoResumo).toContain(`${horario.rotulo} com Dr. Carlos (Consulta clínica). Valor do serviço: R$ 250,00.`);
    expect(conversa.turnos[0].efeitos.agendou).toBeUndefined();

    // Turno 2 — o lead confirmou, mas o agente não disse o valor depois de reservar (B.3).
    expect(conversa.turnos[1].toolCalls[0].resultadoResumo).toBe(
      'NÃO marquei: informe o valor ao lead e peça a confirmação antes de marcar. O valor de Consulta clínica é R$ 250,00 — escreva assim, em reais. A reserva continua guardada.'
    );
    expect(conversa.turnos[1].efeitos.agendou).toBeUndefined();
    expect(conversa.turnos[1].resposta).toBe('A consulta clínica é R$ 250,00. Posso confirmar?');

    // Turno 3 — agora o valor foi dito (a fala do turno 2 ficou anotada na sombra): marca.
    expect(conversa.turnos[2].toolCalls[0].resultadoResumo).toContain(`Marcado: ${horario.rotulo} com Dr. Carlos — Consulta clínica.`);
    expect(conversa.turnos[2].efeitos.agendou).toMatchObject({ simulado: true, servico: 'Consulta clínica', profissional: 'Dr. Carlos' });
    expect(conversa.agendou).toBe(true);

    // Turno 4 — o lead agradece e o modelo chama agendar de novo (C): não marca outra vez.
    // A Bia marca DOIS serviços (Consulta clínica e Avaliação) e `agendar` veio sem
    // alvo: a resposta é o estado, com a saída para o outro serviço.
    expect(conversa.turnos[3].toolCalls[0].resultadoResumo).toBe(
      `JÁ ESTÁ MARCADO: Consulta clínica, ${horario.rotulo}, Dr. Carlos. Não marque de novo; confirme ao lead o dia e a hora. ` +
        'Se ele pedir outro horário, use remarcar. ' +
        'Se ele quer marcar OUTRO SERVIÇO, consulte os horários desse serviço e chame reservar.'
    );
    expect(conversa.turnos[3].efeitos.agendou).toBeUndefined();
    // E o <estado> desse turno já dizia que estava marcado.
    const chamadas = chatMock.mock.calls.map((c) => c[0] as { system: string; messages: { role: string; content: string }[] });
    const turnoDoObrigada = chamadas.find((c) => c.messages.some((m) => m.role === 'user' && m.content === 'obrigada!'));
    const estadoDoObrigada = turnoDoObrigada?.messages.filter((m) => m.role === 'system').pop()?.content;
    expect(estadoDoObrigada).toContain('fase: agendado');
    expect(estadoDoObrigada).toMatch(/\nagendamento: .+, Dr\. Carlos, Consulta clínica \(marcado\)\n/);
    expect(turnoDoObrigada?.system).not.toContain('CONSULTA MARCADA');
    // No turno do primeiro "confirmo" a reserva ainda estava pendente — e não havia consulta marcada.
    const turnoDoConfirmo = chamadas.find((c) => c.messages.some((m) => m.role === 'user' && m.content === 'sim, confirmo'));
    const estadoDoConfirmo = turnoDoConfirmo?.messages.filter((m) => m.role === 'system').pop()?.content;
    expect(estadoDoConfirmo).toMatch(/\nreserva_pendente: [^n]/);
    expect(estadoDoConfirmo).toContain('agendamento: nenhum');

    // A ferramenta `agendar` que o modelo recebeu não tem mais o parâmetro id.
    const ferramentas = (chatMock.mock.calls[0][0] as { tools: { name: string; description: string; parameters: { properties: Record<string, unknown> } }[] }).tools;
    const agendar = ferramentas.find((t) => t.name === 'agendar')!;
    expect(Object.keys(agendar.parameters.properties)).toEqual(['opcao']);
    expect(agendar.description).toContain('sem reserva, não marca: reserve antes');

    // Sombra: nada gravado.
    expect(await prismaTest.calendarEvent.count()).toBe(0);
    expect(await prismaTest.message.count()).toBe(0);
    expect(await prismaTest.conversation.count()).toBe(0);
  });

  it('erro de um turno não derruba o lote; limites do corpo em português', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_MINIMO });
    const agentId = criado.body.data.agentId as string;

    chatMock.mockImplementation(async (req: { messages: { role: string; content: string }[] }) => {
      const ultima = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (ultima === 'quebra') throw new Error('provider caiu');
      return respostaChat(JSON.stringify({ mensagem_de_resposta: 'ok', intencao: 'outro', rota: 'respondeu', resumo: 'ok' }));
    });

    const res = await request(app)
      .post(`${ROTA}/agente/${agentId}/simular`)
      .set(authHeader(token))
      .send({ conversas: [{ nome: 'Quebra', mensagens: ['quebra', 'nunca'] }, { nome: 'Normal', mensagens: ['oi'] }], maxTurnos: 1 });
    expect(res.status).toBe(200);
    expect(res.body.data.resumo).toMatchObject({ conversas: 2, comErro: 1 });
    expect(res.body.data.conversas[0]).toMatchObject({ erro: 'provider caiu', transferiu: false });
    expect(res.body.data.conversas[0].turnos[0].erro).toBe('provider caiu');
    expect(res.body.data.conversas[1].turnos).toHaveLength(1);

    const demais = await request(app)
      .post(`${ROTA}/agente/${agentId}/simular`)
      .set(authHeader(token))
      .send({ conversas: Array.from({ length: 31 }, (_, i) => ({ nome: `c${i}`, mensagens: ['oi'] })) });
    expect(demais.status).toBe(400);
    expect(demais.body.error.message).toContain('no máximo 30 conversas por chamada síncrona');
  });

  /*
    02/12 — pedido do kit, item F4. A simulação montava `contato: { nome:
    conversa.nome }`: o agente recebia "Real: desiste com o valor" como nome do
    lead ("Entendo, Real.") e o rótulo ainda contava ao modelo o que o teste
    esperava. O nome do lead agora é o `contato.nome` da conversa; sem ele, o
    contato não tem nome.
  */
  it('[F4] o título do teste não vai ao agente: sem contato.nome o lead não tem nome; com ele, é esse o nome', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_MINIMO });
    const agentId = criado.body.data.agentId as string;

    const titulos = ['Real: desiste com o valor', 'Preço: acha a avaliação cara', 'Contato vazio', 'Nome nulo'];
    const res = await request(app)
      .post(`${ROTA}/agente/${agentId}/simular`)
      .set(authHeader(token))
      .send({
        conversas: [
          { nome: titulos[0], mensagens: ['nossa, R$ 150? vou pensar'] },
          { nome: titulos[1], mensagens: ['achei caro'], contato: { nome: '  Marina Souza ' } },
          { nome: titulos[2], mensagens: ['oi'], contato: {} },
          { nome: titulos[3], mensagens: ['olá'], contato: { nome: null } },
        ],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // O relatório continua identificando cada conversa pelo título.
    expect((res.body.data.conversas as { nome: string }[]).map((c) => c.nome)).toEqual(titulos);

    const chamadas = chatMock.mock.calls.map((c) => c[0] as { system: string; messages: { role: string; content: string }[] });
    const promptDe = (lead: string): string => {
      const chamada = chamadas.find((c) => c.messages.filter((m) => m.role === 'user').at(-1)?.content === lead);
      if (!chamada) throw new Error(`nenhuma chamada ao modelo com o lead "${lead}"`);
      return `${chamada.system}\n${dinamicoDe(chamada)}`;
    };

    // Sem `contato`: nem o título, nem o bloco do contato.
    const semContato = promptDe('nossa, R$ 150? vou pensar');
    expect(semContato).not.toContain(titulos[0]);
    expect(semContato).not.toContain('QUEM É ESTA PESSOA');

    // Com `contato.nome`: é esse o nome (aparado), e o título continua de fora.
    const comNome = promptDe('achei caro');
    expect(comNome).toContain('QUEM É ESTA PESSOA\nNão pergunte o que já está aqui.\n\n- nome: Marina Souza');
    expect(comNome).not.toContain(titulos[1]);

    // `contato: {}` e `contato: { nome: null }` são o mesmo que não mandar.
    expect(promptDe('oi')).not.toContain('QUEM É ESTA PESSOA');
    expect(promptDe('olá')).not.toContain('QUEM É ESTA PESSOA');
    // Em nenhuma chamada um título vazou para o modelo.
    for (const c of chamadas) for (const t of titulos) expect(`${c.system}\n${dinamicoDe(c)}`).not.toContain(t);
  });

  it('[F4] contato inválido na simulação → 400 em português, com o caminho', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_MINIMO });
    const agentId = criado.body.data.agentId as string;
    const simularCom = (contato: unknown) =>
      request(app)
        .post(`${ROTA}/agente/${agentId}/simular`)
        .set(authHeader(token))
        .send({ conversas: [{ nome: 'x', mensagens: ['oi'], contato }] });

    const casos: [unknown, string][] = [
      [{ nome: '   ' }, 'conversas.0.contato.nome — contato.nome vazio: omita o campo para simular um contato sem nome'],
      [{ nome: 'x'.repeat(81) }, 'conversas.0.contato.nome — contato.nome passa de 80 caracteres'],
      [{ nome: 12 }, 'conversas.0.contato.nome — contato.nome precisa ser texto'],
      // Chave desconhecida é erro: um `name` engolido simularia um lead sem nome em silêncio.
      [{ name: 'Marina' }, 'conversas.0.contato — contato só aceita o campo nome'],
    ];
    for (const [contato, mensagem] of casos) {
      const res = await simularCom(contato);
      expect(res.status, JSON.stringify(contato)).toBe(400);
      expect(res.body.error.message).toBe(`Dados inválidos: ${mensagem}`);
    }
    // Nenhum turno rodou com corpo inválido.
    expect(chatMock).not.toHaveBeenCalled();
  });

  /*
    02/12 — pedido do kit, item K. `regras.nuncaDizer` liga a checagem de saída:
    resposta com termo vetado (sem "não" logo antes) volta ao modelo uma vez com
    "Sua resposta usa '<termo>', que este cliente não permite. Reescreva sem ele."
    O lead recebe a reescrita; o relatório mostra o que foi devolvido.
  */
  it('[K] regras.nuncaDizer: o spec grava os termos, a resposta com termo vetado volta UMA vez e o lead recebe a reescrita', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    // `servicos[].valorPadrao` é a lista de valores que o verificador (E3.3) deixa o agente citar: sem ela, "R$ 150" quebraria a regra de valor.
    const spec = { ...SPEC_MINIMO, servicos: [{ nome: 'Avaliação', valorPadrao: 150 }], regras: { nuncaDizer: ['sem compromisso', 'gratuita'] } };
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec });
    expect(criado.status, JSON.stringify(criado.body)).toBe(201);
    const agentId = criado.body.data.agentId as string;

    // O que está gravado é o que vale em tempo de execução — e o GET devolve.
    const lido = await request(app).get(`${ROTA}/agente/${agentId}`).set(authHeader(token));
    expect(lido.body.data.spec.regras.nuncaDizer).toEqual(['sem compromisso', 'gratuita']);

    const DEVOLUCAO = "Sua resposta usa 'sem compromisso', que este cliente não permite. Reescreva sem ele.";
    const ORIGINAL = 'Entendo. A avaliação é uma consulta completa, sem compromisso de seguir com tratamento.';
    const REESCRITA = 'Entendo. A avaliação é uma consulta completa, e você decide depois se quer seguir.';
    chatMock.mockImplementation(async (req: { messages: { role: string; content: string }[] }) => {
      const ultima = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      if (ultima === DEVOLUCAO) {
        // A reescrita tenta mudar a rota: não pode — só a fala é trocada.
        return respostaChat(JSON.stringify({ mensagem_de_resposta: REESCRITA, intencao: 'outro', rota: 'humano', motivo_transferencia: 'fora_do_escopo', resumo: 'mudou' }));
      }
      if (ultima.startsWith('nossa')) {
        return respostaChat(JSON.stringify({ mensagem_de_resposta: ORIGINAL, intencao: 'outro', rota: 'respondeu', resumo: 'objeção de valor' }));
      }
      return respostaChat(JSON.stringify({ mensagem_de_resposta: 'Não é gratuita: a avaliação custa R$ 150.', intencao: 'outro', rota: 'respondeu', resumo: 'perguntou se é grátis' }));
    });

    const res = await request(app)
      .post(`${ROTA}/agente/${agentId}/simular`)
      .set(authHeader(token))
      .send({ conversas: [{ nome: 'Real: desiste com o valor', mensagens: ['nossa, R$ 150? vou pensar', 'é de graça?'] }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [t1, t2] = res.body.data.conversas[0].turnos;

    expect(t1).toMatchObject({ resposta: REESCRITA, rota: 'respondeu', resumo: 'objeção de valor' });
    expect(t1.checagemDeSaida).toEqual({ regra: 'termo_vetado', termos: ['sem compromisso'], resolveu: true, respostaOriginal: ORIGINAL });
    // Negado logo antes ("Não é gratuita") não conta: sai como veio, sem devolução.
    expect(t2).toMatchObject({ resposta: 'Não é gratuita: a avaliação custa R$ 150.', checagemDeSaida: null });

    // 2 idas no primeiro turno (resposta + reescrita sem ferramentas), 1 no segundo.
    const chamadas = chatMock.mock.calls.map((c) => c[0] as { toolChoice?: string; messages: { role: string; content: string }[] });
    expect(chamadas).toHaveLength(3);
    expect(chamadas[0].toolChoice).toBeUndefined();
    expect(chamadas[1].toolChoice).toBe('none');
    // O histórico do turno seguinte leva o que o lead recebeu, não o que foi devolvido.
    expect(chamadas[2].messages.filter((m) => m.role !== 'system').map((m) => [m.role, m.content])).toEqual([
      ['user', 'nossa, R$ 150? vou pensar'],
      ['assistant', REESCRITA],
      ['user', 'é de graça?'],
    ]);
  });

  it('[qa-P] conta sem chave de IA: 409 IA_SEM_CHAVE em vez de 200 com todas as conversas em erro', async () => {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_MINIMO });
    const agentId = criado.body.data.agentId as string;
    await prisma.account.update({ where: { id: account.id }, data: { openaiApiKey: null } });
    __clearKeyCache();

    const res = await request(app)
      .post(`${ROTA}/agente/${agentId}/simular`)
      .set(authHeader(token))
      .send({ conversas: [{ nome: 'x', mensagens: ['oi'] }] });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IA_SEM_CHAVE');
  });
});

describe('[1D] simulação assíncrona, nome do lead e custo (E6.1, E6.4, E1.6)', () => {
  async function agenteMinimo() {
    const { token } = await superAdmin();
    const { account } = await contaCliente();
    const criado = await request(app).post(`${ROTA}/agente`).set(authHeader(token)).send({ accountId: account.id, spec: SPEC_MINIMO });
    return { token, account, agentId: criado.body.data.agentId as string };
  }
  async function esperarPronto(token: string, agentId: string, jobId: string, rota = 'simulacoes') {
    for (let i = 0; i < 200; i++) {
      const r = await request(app).get(`${ROTA}/agente/${agentId}/${rota}/${jobId}`).set(authHeader(token));
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      if (r.body.data.status === 'pronto' || r.body.data.status === 'erro') return r.body.data;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error('job não terminou');
  }
  const ok = () => respostaChat(JSON.stringify({ mensagem_de_resposta: 'ok', intencao: 'outro', rota: 'respondeu', resumo: 'ok' }));

  it('bateria de 55 conversas num job só: 202 { jobId } na hora, progresso e relatório no GET (as duas rotas)', async () => {
    const { token, agentId } = await agenteMinimo();
    chatMock.mockImplementation(async () => ok());
    const conversas = Array.from({ length: 55 }, (_, i) => ({ nome: `c${i}`, mensagens: ['oi'] }));

    const res = await request(app).post(`${ROTA}/agente/${agentId}/simular`).set(authHeader(token)).send({ assincrono: true, conversas });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.data.jobId).toMatch(/^[0-9a-f-]{36}$/);
    const job = await esperarPronto(token, agentId, res.body.data.jobId, 'simular');
    expect(job).toMatchObject({ status: 'pronto', progresso: { feitas: 55, total: 55 } });
    expect(job.relatorio.resumo).toMatchObject({ conversas: 55, comErro: 0 });
    expect(job.relatorio.conversas).toHaveLength(55);

    // Rota nova (/simulacoes) faz o mesmo e o job de outro agente não vaza.
    const r2 = await request(app).post(`${ROTA}/agente/${agentId}/simulacoes`).set(authHeader(token)).send({ conversas: [{ nome: 'x', mensagens: ['oi'] }] });
    expect(r2.status).toBe(202);
    expect((await esperarPronto(token, agentId, r2.body.data.jobId)).relatorio.resumo.conversas).toBe(1);
    const outro = await request(app).get(`${ROTA}/agente/${randomUUID()}/simulacoes/${r2.body.data.jobId}`).set(authHeader(token));
    expect(outro.status).toBe(404);
    expect(await prismaTest.simulacao.count()).toBe(2);
  });

  it('limites: síncrono recusa > 30; assíncrono aceita até 100 e recusa 101; sem chave = 409 também no job', async () => {
    const { token, account, agentId } = await agenteMinimo();
    const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ nome: `c${i}`, mensagens: ['oi'] }));
    const sinc = await request(app).post(`${ROTA}/agente/${agentId}/simular`).set(authHeader(token)).send({ conversas: mk(31) });
    expect(sinc.status).toBe(400);
    const demais = await request(app).post(`${ROTA}/agente/${agentId}/simular`).set(authHeader(token)).send({ assincrono: true, conversas: mk(101) });
    expect(demais.status).toBe(400);
    expect(demais.body.error.message).toContain('no máximo 100 conversas');

    await prisma.account.update({ where: { id: account.id }, data: { openaiApiKey: null } });
    __clearKeyCache();
    const semChave = await request(app).post(`${ROTA}/agente/${agentId}/simular`).set(authHeader(token)).send({ assincrono: true, conversas: mk(1) });
    expect(semChave.status).toBe(409);
    expect(semChave.body.error.code).toBe('IA_SEM_CHAVE');
    expect(await prismaTest.simulacao.count()).toBe(0);
  });

  it('job órfão (processo reiniciou) vira erro no GET em vez de ficar rodando para sempre', async () => {
    const { token, account, agentId } = await agenteMinimo();
    const job = await prismaTest.simulacao.create({
      data: { accountId: account.id, agentId, status: 'rodando', total: 3, feitas: 1, conversas: [], updatedAt: new Date(Date.now() - 30 * 60_000) },
    });
    const r = await request(app).get(`${ROTA}/agente/${agentId}/simulacoes/${job.id}`).set(authHeader(token));
    expect(r.body.data).toMatchObject({ status: 'erro', progresso: { feitas: 1, total: 3 } });
    expect(r.body.data.erro).toContain('reiniciou');
  });

  it('E6.4: sem contato.nome o lead é anônimo (o título nunca chega ao modelo); com ele, o nome aparece', async () => {
    const { token, agentId } = await agenteMinimo();
    chatMock.mockImplementation(async () => ok());
    const res = await request(app)
      .post(`${ROTA}/agente/${agentId}/simular`)
      .set(authHeader(token))
      .send({
        conversas: [
          { nome: 'TituloSecreto', mensagens: ['oi'] },
          { nome: 'OutroTitulo', contato: { nome: 'Marina' }, mensagens: ['oi'] },
        ],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const sistemas = chatMock.mock.calls.map((c) => {
      const req = c[0] as { system: string; messages: { role: string; content: string }[] };
      return `${req.system}\n${dinamicoDe(req)}`;
    });
    expect(sistemas.some((x) => x.includes('TituloSecreto') || x.includes('OutroTitulo'))).toBe(false);
    expect(sistemas.some((x) => x.includes('Marina'))).toBe(true);
    expect(res.body.data.conversas[0].nome).toBe('TituloSecreto'); // continua rótulo do relatório
  });

  it('E1.5: modelo descontinuado (404 do provedor) no simulador = rota humano + motivoTransferencia, não erro', async () => {
    const { token, agentId } = await agenteMinimo();
    chatMock.mockImplementation(async () => {
      throw Object.assign(new Error('The model `gpt-5-mini` does not exist'), { status: 404 });
    });
    const res = await request(app).post(`${ROTA}/agente/${agentId}/simular`).set(authHeader(token)).send({ conversas: [{ nome: 'a', mensagens: ['oi', 'nunca'] }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const c = res.body.data.conversas[0];
    expect(c).toMatchObject({ transferiu: true, erro: null });
    expect(c.turnos).toHaveLength(1);
    expect(c.turnos[0]).toMatchObject({ rota: 'humano', motivoTransferencia: 'modelo_indisponivel' });
    expect(res.body.data.resumo).toMatchObject({ transferidas: 1, comErro: 0 });
  });

  it('E1.6: modelo sem preço => custoUsd null no turno, na conversa e no resumo (nunca 0); tokens seguem somados', async () => {
    const { token, agentId } = await agenteMinimo();
    chatMock.mockImplementation(async () => ({
      ...ok(),
      usage: { inputTokens: 50, outputTokens: 10, usdEstimate: 0, priced: false, entrada: 50, entradaCache: 0, saida: 10, custo: null },
    }));
    const res = await request(app).post(`${ROTA}/agente/${agentId}/simular`).set(authHeader(token)).send({ conversas: [{ nome: 'a', mensagens: ['oi', 'oi2'] }] });
    expect(res.status).toBe(200);
    const { resumo, conversas } = res.body.data;
    expect(resumo.custoUsd).toBeNull();
    expect(conversas[0].custoUsd).toBeNull();
    expect(conversas[0].turnos.map((t: { custoUsd: unknown }) => t.custoUsd)).toEqual([null, null]);
    expect(resumo.tokens).toEqual({ entrada: 100, entradaCache: 0, saida: 20 });
  });
});

describe('GET /conversas-teste/:segmento', () => {
  it('devolve a bateria fixa (12 por segmento) e recusa segmento desconhecido', async () => {
    const { token } = await superAdmin();
    for (const seg of ['clinica', 'estetica', 'academia', 'servicos', 'outro']) {
      const res = await request(app).get(`${ROTA}/conversas-teste/${seg}`).set(authHeader(token));
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(12);
      expect(res.body.data.every((c: { mensagens: string[] }) => c.mensagens.length >= 1 && c.mensagens.length <= 12)).toBe(true);
    }
    const ruim = await request(app).get(`${ROTA}/conversas-teste/padaria`).set(authHeader(token));
    expect(ruim.status).toBe(400);
    expect(ruim.body.error.message).toContain('Segmento inválido');
  });
});
