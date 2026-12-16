/**
 * T-039 — o serviço de agendamento: o que ele grava, em que ordem, e o que
 * recusa. Banco e Google mockados; a aritmética de horários tem teste próprio.
 *
 * O que está em jogo é a ORDEM: Google primeiro (se não dá pra gravar lá, não
 * grava aqui), local com trava por profissional, e compensação quando o CRM
 * recusa depois que o Google já aceitou.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => {
  const calendarEvent = { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() };
  const m = {
    account: { findUnique: vi.fn() },
    agendaConfiguracao: { findUnique: vi.fn(), upsert: vi.fn() },
    agendaProfissional: { findMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn() },
    product: { findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    user: { findMany: vi.fn(), findFirst: vi.fn() },
    contact: { findFirst: vi.fn() },
    message: { findMany: vi.fn() },
    flowRun: { updateMany: vi.fn() },
    ofertaAgenda: { findFirst: vi.fn(), upsert: vi.fn() },
    calendarEvent,
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  // A transação recebe um "tx" que é o próprio mock: os testes olham as
  // mesmas funções, e a trava (`$executeRaw`) fica registrada.
  m.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(m));
  return m;
});
vi.mock('../config/database', () => ({ prisma: prismaMock }));
vi.mock('../utils/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const googleMock = vi.hoisted(() => ({
  estado: vi.fn(),
  listarOcupados: vi.fn(),
  criarEvento: vi.fn(),
  atualizarEvento: vi.fn(),
  cancelarEvento: vi.fn(),
  obterEvento: vi.fn(),
}));
vi.mock('./agenda-google.service', () => ({ agendaGoogleService: googleMock }));

import { agendaService, espalharPorDia } from './agenda.service';
import { codificarHorario, type HorarioDecodificado } from './agenda/horario-id';
import { calendarioSombra } from './agenda/sombra';

const TZ = 'America/Sao_Paulo';
// Quarta 30/09/2026 10:00 em São Paulo.
const AGORA = new Date('2026-09-30T13:00:00Z');
const sp = (iso: string) => new Date(iso + '-03:00');
const AGENDA = { profissionalIds: ['u-marina', 'u-ana'], produtoIds: ['p-botox'] };
/**
 * O id que `consultarHorarios` entregaria para este horário NESTA conversa
 * (null = execução sem conversa). O id é assinado e preso à conversa: o de
 * uma não vale na outra.
 */
const idDe = (h: HorarioDecodificado, conversa: string | null = null) => codificarHorario(h, { accountId: 'acc-1', conversa });

const googleOk = { conectado: true, email: 'm@x', podeEscrever: true, precisaReconectar: false, motivo: null };
const semGoogle = { conectado: false, email: null, podeEscrever: false, precisaReconectar: false, motivo: null };

function contaPadrao() {
  prismaMock.account.findUnique.mockResolvedValue({ timezone: TZ });
  prismaMock.agendaConfiguracao.findUnique.mockResolvedValue({
    antecedenciaMinimaMinutos: 120,
    janelaMaximaDias: 30,
    passoMinutos: 30,
    holdMinutos: 5,
    etapaAoAgendar: 'agendado',
  });
  prismaMock.agendaProfissional.findMany.mockResolvedValue([
    { userId: 'u-marina', horarios: { '4': [{ inicio: '09:00', fim: '12:00' }] }, intervaloMinutos: 0, user: { id: 'u-marina', nome: 'Dra. Marina' } },
    { userId: 'u-ana', horarios: { '4': [{ inicio: '09:00', fim: '10:00' }] }, intervaloMinutos: 0, user: { id: 'u-ana', nome: 'Ana Paula' } },
  ]);
  prismaMock.product.findMany.mockResolvedValue([{ id: 'p-botox', nome: 'Botox', duracaoMinutos: 30 }]);
  googleMock.estado.mockImplementation(async (userId: string) => (userId === 'u-marina' ? googleOk : semGoogle));
  googleMock.listarOcupados.mockResolvedValue([]);
  googleMock.cancelarEvento.mockResolvedValue(undefined);
  prismaMock.calendarEvent.findMany.mockResolvedValue([]);
  prismaMock.calendarEvent.findFirst.mockResolvedValue(null);
  prismaMock.contact.findFirst.mockResolvedValue({ nome: 'Carla', telefone: '+5511999999999' });
  prismaMock.message.findMany.mockResolvedValue([]);
}

beforeEach(() => {
  vi.clearAllMocks();
  calendarioSombra.__limparTudo();
  prismaMock.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(prismaMock));
  prismaMock.calendarEvent.updateMany.mockResolvedValue({ count: 0 });
  // Nenhuma oferta gravada (E2.1/E2.6): `agendar` sem id não tem consulta posterior a conferir.
  prismaMock.ofertaAgenda.findFirst.mockResolvedValue(null);
  contaPadrao();
});

describe('ids de horário', () => {
  // O formato do id (assinado, opaco, preso à conversa) tem teste próprio em
  // agenda/horario-id.test.ts. Aqui: o que a CONSULTA entrega.
  it('a consulta entrega ids presos à conversa em que os horários serão oferecidos', async () => {
    const consultar = (extra: Record<string, unknown>) =>
      agendaService.consultarHorarios({ accountId: 'acc-1', agenda: AGENDA, produtoId: 'p-botox', profissionalId: 'u-marina', dia: '2026-10-01', agora: AGORA, ...extra });
    const h = { profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T10:00:00') };

    const daConversa = (await consultar({ conversationId: 'conv-1' })).horarios.find((x) => x.rotulo.endsWith('10:00'))!;
    expect(daConversa.id).toBe(idDe(h, 'conv-1'));
    expect(daConversa.id).not.toBe(idDe(h, 'conv-2'));
    expect(daConversa.id).toMatch(/^[a-z2-7]{20}$/);

    // Sem conversa (tela de regras, teste de agente): o id não serve em conversa nenhuma.
    const semConversa = (await consultar({})).horarios.find((x) => x.rotulo.endsWith('10:00'))!;
    expect(semConversa.id).toBe(idDe(h, null));

    // Em sombra, a conversa é a chave do calendário em memória.
    const daSombra = (await consultar({ shadow: true, chaveDeSombra: 'sim:c1', conversationId: null })).horarios.find((x) => x.rotulo.endsWith('10:00'))!;
    expect(daSombra.id).toBe(idDe(h, 'sim:c1'));
    // Fora da sombra a chave não conta: vale a conversa.
    const real = (await consultar({ shadow: false, chaveDeSombra: 'sim:c1', conversationId: 'conv-1' })).horarios.find((x) => x.rotulo.endsWith('10:00'))!;
    expect(real.id).toBe(idDe(h, 'conv-1'));
  });

  it('espalharPorDia não entrega seis do mesmo dia', () => {
    const mk = (iso: string) => ({ id: iso, profissionalId: 'u', profissional: 'p', inicio: sp(iso), fim: sp(iso), rotulo: iso });
    const lista = ['2026-10-01T09:00:00', '2026-10-01T09:30:00', '2026-10-01T10:00:00', '2026-10-02T09:00:00', '2026-10-02T09:30:00'].map(mk);
    expect(espalharPorDia(lista, 3, TZ).map((h) => h.id)).toEqual(['2026-10-01T09:00:00', '2026-10-01T09:30:00', '2026-10-02T09:00:00']);
  });
});

describe('consultarHorarios', () => {
  it('junta agenda local e Google, e só lista quem o agente pode marcar', async () => {
    prismaMock.calendarEvent.findMany.mockImplementation(async (q: { where: { profissionalUserId: string } }) =>
      q.where.profissionalUserId === 'u-marina'
        ? [{ startTime: sp('2026-10-01T09:00:00'), endTime: sp('2026-10-01T09:30:00') }]
        : []
    );
    googleMock.listarOcupados.mockResolvedValue([
      { googleEventId: 'g', inicio: sp('2026-10-01T09:30:00'), fim: sp('2026-10-01T10:00:00'), titulo: 'x' },
    ]);

    const { horarios, avisos } = await agendaService.consultarHorarios({
      accountId: 'acc-1',
      agenda: AGENDA,
      produtoId: 'p-botox',
      profissionalId: 'u-marina',
      agora: AGORA,
      // Um dia específico: a grade inteira daquele dia (até o limite).
      dia: '2026-10-01',
      limite: 20,
    });

    expect(avisos).toEqual([]);
    // Marina quinta 09–12, menos 09:00 (local) e 09:30 (Google).
    expect(horarios.map((h) => h.rotulo)).toEqual([
      'quinta-feira, 01/10 às 10:00',
      'quinta-feira, 01/10 às 10:30',
      'quinta-feira, 01/10 às 11:00',
      'quinta-feira, 01/10 às 11:30',
    ]);
    expect(horarios.every((h) => h.profissionalId === 'u-marina')).toBe(true);
    // Só o Google de quem tem Google.
    expect(googleMock.listarOcupados).toHaveBeenCalledTimes(1);
    expect(googleMock.listarOcupados.mock.calls[0][1]).toBe('u-marina');
    // Reserva vencida é horário livre: a consulta pede held só com hold vigente.
    const where = prismaMock.calendarEvent.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([{ status: 'scheduled' }, { status: 'held', holdExpiresAt: { gt: AGORA } }]);
  });

  it('Google fora do ar em um profissional: os dele somem, os outros seguem, e o aviso diz quem', async () => {
    googleMock.listarOcupados.mockRejectedValue(new Error('503'));
    const { horarios, avisos } = await agendaService.consultarHorarios({
      accountId: 'acc-1',
      agenda: AGENDA,
      produtoId: 'p-botox',
      agora: AGORA,
      limite: 20,
    });
    expect(avisos).toEqual(['a agenda de Dra. Marina está indisponível agora']);
    expect(horarios.every((h) => h.profissional === 'Ana Paula')).toBe(true);
    expect(horarios).toHaveLength(2); // Ana quinta 09:00 e 09:30
  });

  it('Google precisando reconectar: não chama, e avisa', async () => {
    googleMock.estado.mockImplementation(async (userId: string) =>
      userId === 'u-marina' ? { ...googleOk, precisaReconectar: true, motivo: 'invalid_grant' } : semGoogle
    );
    const { avisos } = await agendaService.consultarHorarios({ accountId: 'acc-1', agenda: AGENDA, produtoId: 'p-botox', agora: AGORA });
    expect(googleMock.listarOcupados).not.toHaveBeenCalled();
    expect(avisos[0]).toMatch(/reconectada ao Google/);
  });

  it('serviço que o agente não pode marcar é recusado', async () => {
    await expect(
      agendaService.consultarHorarios({ accountId: 'acc-1', agenda: AGENDA, produtoId: 'p-outro', agora: AGORA })
    ).rejects.toThrow(/não pode ser agendado/);
  });
});

describe('agendar', () => {
  const horario = (conversa: string | null = null) =>
    idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T10:00:00') }, conversa);

  it('Google primeiro, depois local com trava; devolve a reunião com a etapa das regras', async () => {
    googleMock.criarEvento.mockResolvedValue({ googleEventId: 'g-novo', htmlLink: null });
    prismaMock.calendarEvent.create.mockResolvedValue({ id: 'ev-1' });

    const r = await agendaService.agendar({
      accountId: 'acc-1',
      agenda: AGENDA,
      ref: horario('conv-1'),
      contactId: 'c-1',
      conversationId: 'conv-1',
      shadow: false,
      agora: AGORA,
    });

    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.reuniao).toMatchObject({
      eventoId: 'ev-1',
      googleEventId: 'g-novo',
      profissional: 'Dra. Marina',
      servico: 'Botox',
      hora: '10:00',
      data: '01/10',
      etapa: 'agendado',
      rotulo: 'quinta-feira, 01/10 às 10:00',
    });
    // Google antes do CRM.
    const ordemGoogle = googleMock.criarEvento.mock.invocationCallOrder[0];
    const ordemLocal = prismaMock.calendarEvent.create.mock.invocationCallOrder[0];
    expect(ordemGoogle).toBeLessThan(ordemLocal);
    expect(googleMock.criarEvento.mock.calls[0][2]).toMatchObject({ titulo: 'Botox — Carla', timezone: TZ });
    // Trava por profissional dentro da transação.
    expect(prismaMock.$executeRaw).toHaveBeenCalled();
    expect(prismaMock.calendarEvent.create.mock.calls[0][0].data).toMatchObject({
      status: 'scheduled',
      profissionalUserId: 'u-marina',
      productId: 'p-botox',
      contactId: 'c-1',
      conversationId: 'conv-1',
      googleEventId: 'g-novo',
    });
  });

  it('Google recusou: nada é gravado no CRM e a frase manda tentar de novo', async () => {
    googleMock.criarEvento.mockRejectedValue(new Error('503'));
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: horario(), contactId: 'c-1', conversationId: null, shadow: false, agora: AGORA });
    expect(r).toEqual({ ok: false, motivo: 'não consegui gravar na agenda agora — tente de novo em instantes' });
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
  });

  it('o CRM achou conflito na trava depois que o Google aceitou: compensa apagando lá', async () => {
    googleMock.criarEvento.mockResolvedValue({ googleEventId: 'g-novo', htmlLink: null });
    // A validação olha por findMany (livre); a trava, por findFirst (já tem alguém).
    prismaMock.calendarEvent.findFirst.mockResolvedValueOnce({ id: 'outro' });
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: horario(), contactId: 'c-1', conversationId: null, shadow: false, agora: AGORA });
    expect(r).toEqual({ ok: false, motivo: 'esse horário acabou de ser ocupado' });
    expect(googleMock.cancelarEvento).toHaveBeenCalledWith('acc-1', 'u-marina', 'g-novo');
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
  });

  it('o Google diz que o horário foi tomado entre oferecer e confirmar: recusa sem gravar', async () => {
    googleMock.listarOcupados.mockResolvedValue([
      { googleEventId: 'g', inicio: sp('2026-10-01T10:00:00'), fim: sp('2026-10-01T10:30:00'), titulo: null },
    ]);
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: horario(), contactId: 'c-1', conversationId: null, shadow: false, agora: AGORA });
    expect(r).toEqual({ ok: false, motivo: 'esse horário não está mais disponível' });
    expect(googleMock.criarEvento).not.toHaveBeenCalled();
  });

  it('id inventado pelo modelo é recusado', async () => {
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: 'quinta-14h', contactId: 'c-1', conversationId: null, shadow: false, agora: AGORA });
    expect(r.ok).toBe(false);
    expect(googleMock.criarEvento).not.toHaveBeenCalled();
  });

  it('com reserva: a reserva vira a reunião (update), não um evento novo', async () => {
    // A busca da reserva pendente da conversa (por conversationId) não acha
    // nada; a busca pelo id da reserva acha; a trava não acha conflito.
    prismaMock.calendarEvent.findFirst.mockImplementation(async (q: { where: { id?: string } }) =>
      q.where.id === '11111111-1111-1111-1111-111111111111'
        ? { id: 'res-1', startTime: sp('2026-10-01T10:00:00'), profissionalUserId: 'u-marina', productId: 'p-botox' }
        : null
    );
    googleMock.criarEvento.mockResolvedValue({ googleEventId: 'g-novo', htmlLink: null });
    prismaMock.calendarEvent.update.mockResolvedValue({ id: 'res-1' });

    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: '11111111-1111-1111-1111-111111111111', contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r.ok).toBe(true);
    expect(prismaMock.calendarEvent.update.mock.calls[0][0]).toMatchObject({ where: { id: 'res-1' }, data: { status: 'scheduled', holdExpiresAt: null } });
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
    // As outras reservas da conversa são encerradas, menos a que virou reunião.
    expect(prismaMock.calendarEvent.updateMany.mock.calls[0][0].where).toMatchObject({ conversationId: 'conv-1', status: 'held', id: { not: 'res-1' } });
  });

  it('profissional sem Google: só a agenda do CRM, sem aviso', async () => {
    const h = idDe({ profissionalId: 'u-ana', produtoId: 'p-botox', inicio: sp('2026-10-01T09:00:00') });
    prismaMock.calendarEvent.create.mockResolvedValue({ id: 'ev-2' });
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: h, contactId: 'c-1', conversationId: null, shadow: false, agora: AGORA });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.reuniao.googleEventId).toBeNull();
    expect(r.avisos).toEqual([]);
    expect(googleMock.criarEvento).not.toHaveBeenCalled();
  });

  it('em sombra nada é gravado, e a reunião volta marcada como simulada', async () => {
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: horario(), contactId: 'c-1', conversationId: null, shadow: true, agora: AGORA });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.reuniao.simulado).toBe(true);
    expect(googleMock.criarEvento).not.toHaveBeenCalled();
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});

describe('reservar', () => {
  it('grava a reserva com validade e devolve o id dela', async () => {
    prismaMock.calendarEvent.create.mockResolvedValue({ id: 'res-1' });
    const h = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, 'conv-1');
    const r = await agendaService.reservar({ accountId: 'acc-1', agenda: AGENDA, horarioId: h, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.reservaId).toBe('res-1');
    expect(r.expiraEm.getTime()).toBe(AGORA.getTime() + 5 * 60_000);
    expect(prismaMock.calendarEvent.create.mock.calls[0][0].data).toMatchObject({ status: 'held', holdExpiresAt: r.expiraEm });
  });

  it('a reserva anterior DESTA conversa é encerrada antes da nova (o lead mudou de ideia)', async () => {
    prismaMock.calendarEvent.create.mockResolvedValue({ id: 'res-2' });
    const h = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, 'conv-1');
    const r = await agendaService.reservar({ accountId: 'acc-1', agenda: AGENDA, horarioId: h, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r.ok).toBe(true);
    const encerrou = prismaMock.calendarEvent.updateMany.mock.calls[0][0];
    expect(encerrou.where).toMatchObject({ accountId: 'acc-1', conversationId: 'conv-1', status: 'held' });
    expect(encerrou.data).toMatchObject({ status: 'cancelled' });
    // Encerrar vem ANTES de criar, dentro da mesma transação.
    expect(prismaMock.calendarEvent.updateMany.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.calendarEvent.create.mock.invocationCallOrder[0]);
  });
});

/*
  ETAPA G — A RESERVA PERTENCE À CONVERSA.

  O modelo reservava num turno e, no seguinte, não tinha mais a ref pra
  confirmar: 13 de 15 agendamentos do piloto morreram aí. Agora `agendar`
  sem ref usa a reserva pendente da conversa; ref que ninguém reconhece NÃO
  cai nela (o lead pode ter pedido outro horário) — vira erro curto.
*/
describe('reserva pendente da conversa', () => {
  const RES_9 = '99999999-9999-4999-8999-999999999999';
  const reservaViva = () => ({
    id: RES_9,
    title: 'Reserva — Botox — Carla',
    startTime: sp('2026-10-01T10:00:00'),
    endTime: sp('2026-10-01T10:30:00'),
    profissionalUserId: 'u-marina',
    productId: 'p-botox',
    holdExpiresAt: new Date(AGORA.getTime() + 3 * 60_000),
    createdAt: new Date(AGORA.getTime() - 2 * 60_000),
    profissional: { nome: 'Dra. Marina' },
    product: { nome: 'Botox' },
  });
  // A busca pela reserva pendente filtra por conversa; a busca pelo ID de uma
  // reserva também (a ref de reserva só vale na conversa dela) — então o
  // dublê só devolve a reserva quando o id pedido, se houver, é o dela.
  const porConversa = (ev: Record<string, unknown> | null) =>
    prismaMock.calendarEvent.findFirst.mockImplementation(async (q: { where: { conversationId?: string; id?: string } }) =>
      q.where.conversationId && (!q.where.id || q.where.id === ev?.id) ? ev : null
    );

  it('reservaPendente lê a reserva held desta conversa — inclusive vencida há pouco', async () => {
    porConversa(reservaViva());
    const r = await agendaService.reservaPendente({ accountId: 'acc-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r).toMatchObject({ reservaId: RES_9, rotulo: 'quinta-feira, 01/10 às 10:00', profissional: 'Dra. Marina', servico: 'Botox', vencida: false });
    // Quem, o quê e quando — sem id de horário no meio (o id só existe para o modelo devolver).
    expect(r).toMatchObject({
      profissionalId: 'u-marina',
      produtoId: 'p-botox',
      inicio: sp('2026-10-01T10:00:00'),
      criadaEm: new Date(AGORA.getTime() - 2 * 60_000),
    });
    const where = prismaMock.calendarEvent.findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ accountId: 'acc-1', conversationId: 'conv-1', status: 'held' });
    // Vencida até 24h atrás ainda conta.
    expect(where.holdExpiresAt.gt.getTime()).toBe(AGORA.getTime() - 24 * 60 * 60_000);

    porConversa({ ...reservaViva(), holdExpiresAt: new Date(AGORA.getTime() - 60_000) });
    expect((await agendaService.reservaPendente({ accountId: 'acc-1', conversationId: 'conv-1', shadow: false, agora: AGORA }))?.vencida).toBe(true);
    expect(await agendaService.reservaPendente({ accountId: 'acc-1', conversationId: null, shadow: false, agora: AGORA })).toBeNull();
  });

  it('agendar SEM ref usa a reserva pendente: ela vira a reunião (update), sem evento novo', async () => {
    porConversa(reservaViva());
    googleMock.criarEvento.mockResolvedValue({ googleEventId: 'g-novo', htmlLink: null });
    prismaMock.calendarEvent.update.mockResolvedValue({ id: RES_9 });

    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: null, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.reuniao).toMatchObject({ eventoId: RES_9, rotulo: 'quinta-feira, 01/10 às 10:00', profissional: 'Dra. Marina' });
    expect(r.avisos).toEqual([]);
    expect(prismaMock.calendarEvent.update.mock.calls[0][0]).toMatchObject({ where: { id: RES_9 }, data: { status: 'scheduled' } });
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
  });

  it('sem ref e sem reserva: diz o que fazer, não "horário inválido"', async () => {
    porConversa(null);
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: '', contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r).toEqual({ ok: false, motivo: 'não há reserva pendente nesta conversa — consulte os horários e chame reservar com o id do horário escolhido' });
  });

  it('ref inventada ("terça 15h") com reserva pendente: NÃO marca a reserva antiga — erro curto com as duas saídas', async () => {
    porConversa(reservaViva());
    googleMock.criarEvento.mockResolvedValue({ googleEventId: 'g-novo', htmlLink: null });
    prismaMock.calendarEvent.update.mockResolvedValue({ id: RES_9 });
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: 'terça 15h', contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r).toEqual({
      ok: false,
      motivo: 'Não reconheci esse horário. A reserva desta conversa é quinta-feira, 01/10 às 10:00: agendar sem id marca essa; para outro horário, consulte de novo.',
    });
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();
    expect(googleMock.criarEvento).not.toHaveBeenCalled();

    // Um UUID que não é de nenhuma reserva em aberto também é "desconhecido".
    const uuidDesconhecido = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: '22222222-2222-4222-8222-222222222222', contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(uuidDesconhecido.ok).toBe(false);
    expect((uuidDesconhecido as { motivo: string }).motivo).toContain('Não reconheci esse horário');
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();

    // Sem ref (vazia) a pendente continua valendo — é o caminho do "sim".
    const vazia = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: '', contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(vazia.ok).toBe(true);
    expect(prismaMock.calendarEvent.update.mock.calls[0][0].where).toEqual({ id: RES_9 });

    porConversa(null);
    const sem = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: 'terça 15h', contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(sem.ok).toBe(false);
    expect((sem as { motivo: string }).motivo).toContain('não há reserva pendente');
  });

  it('o id do HORÁRIO que já está reservado nesta conversa não conflita: a reserva vira a reunião', async () => {
    porConversa(reservaViva());
    googleMock.criarEvento.mockResolvedValue({ googleEventId: 'g-novo', htmlLink: null });
    prismaMock.calendarEvent.update.mockResolvedValue({ id: RES_9 });
    const h = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T10:00:00') }, 'conv-1');
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: h, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r.ok).toBe(true);
    expect(prismaMock.calendarEvent.update.mock.calls[0][0].where).toEqual({ id: RES_9 });
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
    // A validação ignorou a própria reserva ao procurar ocupação. (A primeira
    // leitura de eventos agora é a das consultas já marcadas da conversa; a
    // das ocupações é a que filtra por profissional e traz o OR de status.)
    const whereOcupacoes = prismaMock.calendarEvent.findMany.mock.calls
      .map((c) => c[0].where as { OR?: unknown; id?: unknown })
      .find((w) => w.OR)!;
    expect(whereOcupacoes.id).toEqual({ not: RES_9 });
  });

  it('reserva VENCIDA: horário ainda livre → marca com aviso; horário tomado → frase clara com a hora em que venceu', async () => {
    const vencida = { ...reservaViva(), holdExpiresAt: new Date(AGORA.getTime() - 18 * 60_000) }; // venceu 09:42
    porConversa(vencida);
    googleMock.criarEvento.mockResolvedValue({ googleEventId: 'g-novo', htmlLink: null });
    prismaMock.calendarEvent.update.mockResolvedValue({ id: RES_9 });

    const livre = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: null, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(livre.ok).toBe(true);
    if (livre.ok) expect(livre.avisos).toEqual(['a reserva tinha vencido, mas o horário continuava livre']);

    // Alguém marcou no Google nesse meio-tempo.
    googleMock.listarOcupados.mockResolvedValue([{ googleEventId: 'g', inicio: sp('2026-10-01T10:00:00'), fim: sp('2026-10-01T10:30:00'), titulo: null }]);
    const tomado = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: null, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(tomado).toEqual({
      ok: false,
      codigo: 'reserva_vencida_ocupada',
      motivo: 'o horário de quinta-feira, 01/10 às 10:00 não está mais livre',
      rotuloDaReserva: 'quinta-feira, 01/10 às 10:00',
      horarioDaReserva: { inicio: sp('2026-10-01T10:00:00'), profissionalId: expect.any(String), produtoId: expect.any(String) },
    });
  });
});

/*
  ETAPA G — EM SOMBRA A RESERVA VIVE EM MEMÓRIA, POR CONVERSA.
*/
describe('sombra com chave', () => {
  // Em sombra o id vem preso à conversa simulada (a chave do calendário em memória).
  const h = (chave: string | null = 'sim:c1') => idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T10:00:00') }, chave);

  it('reservar num turno, agendar sem ref no seguinte — sem tocar no banco', async () => {
    const r1 = await agendaService.reservar({ accountId: 'acc-1', agenda: AGENDA, horarioId: h(), contactId: null, conversationId: null, shadow: true, chaveDeSombra: 'sim:c1', agora: AGORA });
    expect(r1).toMatchObject({ ok: true, simulado: true, rotulo: 'quinta-feira, 01/10 às 10:00' });

    const pendente = await agendaService.reservaPendente({ accountId: 'acc-1', conversationId: null, chaveDeSombra: 'sim:c1', shadow: true, agora: AGORA });
    expect(pendente).toMatchObject({ reservaId: `sim:${h()}`, rotulo: 'quinta-feira, 01/10 às 10:00', vencida: false });

    const r2 = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: null, contactId: null, conversationId: null, shadow: true, chaveDeSombra: 'sim:c1', agora: AGORA });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.reuniao.simulado).toBe(true);
    expect(calendarioSombra.marcada('sim:c1')?.rotulo).toBe('quinta-feira, 01/10 às 10:00');
    expect(calendarioSombra.pendente('sim:c1')).toBeNull();

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
    expect(prismaMock.calendarEvent.findFirst).not.toHaveBeenCalled();
    expect(googleMock.criarEvento).not.toHaveBeenCalled();
  });

  it('duas conversas simuladas no MESMO horário não se bloqueiam', async () => {
    const a = await agendaService.reservar({ accountId: 'acc-1', agenda: AGENDA, horarioId: h('sim:a'), contactId: null, conversationId: null, shadow: true, chaveDeSombra: 'sim:a', agora: AGORA });
    const b = await agendaService.reservar({ accountId: 'acc-1', agenda: AGENDA, horarioId: h('sim:b'), contactId: null, conversationId: null, shadow: true, chaveDeSombra: 'sim:b', agora: AGORA });
    expect(a.ok && b.ok).toBe(true);
    const ma = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: null, contactId: null, conversationId: null, shadow: true, chaveDeSombra: 'sim:a', agora: AGORA });
    const mb = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: null, contactId: null, conversationId: null, shadow: true, chaveDeSombra: 'sim:b', agora: AGORA });
    expect(ma.ok && mb.ok).toBe(true);
    expect(calendarioSombra.marcada('sim:a')).not.toBeNull();
    expect(calendarioSombra.marcada('sim:b')).not.toBeNull();
  });

  it('sem chave nem conversa a reserva fingida não sobrevive — agendar sem ref diz isso', async () => {
    const semChave = await agendaService.reservar({ accountId: 'acc-1', agenda: AGENDA, horarioId: h(null), contactId: null, conversationId: null, shadow: true, agora: AGORA });
    expect(semChave.ok).toBe(true);
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: null, contactId: null, conversationId: null, shadow: true, agora: AGORA });
    expect(r.ok).toBe(false);
  });

  it('F.1 — remarcar em sombra troca a reunião fingida da conversa, sem banco e sem passar por agendar', async () => {
    const chave = 'sim:c1';
    const base = { accountId: 'acc-1', agenda: AGENDA, contactId: null, conversationId: null, shadow: true, chaveDeSombra: chave, agora: AGORA };
    await agendaService.reservar({ ...base, horarioId: h() });
    expect((await agendaService.agendar({ ...base, ref: null })).ok).toBe(true);

    const novo = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, chave);
    const r = await agendaService.remarcar({ ...base, horarioId: novo });
    expect(r).toMatchObject({
      ok: true,
      anterior: 'quinta-feira, 01/10 às 10:00',
      reuniao: { rotulo: 'quinta-feira, 01/10 às 11:00', profissional: 'Dra. Marina', servico: 'Botox', simulado: true, eventoId: `sim:${novo}`, googleEventId: null },
    });
    expect(calendarioSombra.marcada(chave)?.rotulo).toBe('quinta-feira, 01/10 às 11:00');

    // Id alterado (ou de outra conversa simulada) não remarca — e a reunião fingida continua onde estava.
    const deOutra = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T09:00:00') }, 'sim:outra');
    expect(await agendaService.remarcar({ ...base, horarioId: deOutra })).toEqual({ ok: false, codigo: 'id_desconhecido', motivo: 'esse id não veio da última consulta' });
    expect(calendarioSombra.marcada(chave)?.rotulo).toBe('quinta-feira, 01/10 às 11:00');

    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();
    expect(prismaMock.calendarEvent.findFirst).not.toHaveBeenCalled();
    expect(googleMock.atualizarEvento).not.toHaveBeenCalled();
  });
});

/*
  02/12 — A. SÓ VALE O ID QUE A CONSULTA ENTREGOU NESTA CONVERSA.

  Medido: o modelo reescrevia o id (trocava a hora UTC pela local) e a
  plataforma aceitava, porque o id alterado descrevia outro horário LIVRE. O
  lead pediu 13h e ficou marcado às 10h.
*/
describe('A — id de horário só vale se foi oferecido', () => {
  // 10:00 e 11:00 de quinta estão LIVRES para a Dra. Marina (contaPadrao).
  const as10 = { profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T10:00:00') };
  const as11 = { profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') };
  const reservar = (horarioId: string, conversationId = 'conv-1') =>
    agendaService.reservar({ accountId: 'acc-1', agenda: AGENDA, horarioId, contactId: 'c-1', conversationId, shadow: false, agora: AGORA });
  const RECUSA = { ok: false, codigo: 'id_desconhecido', motivo: 'esse id não veio da última consulta' };

  it('reservar: id com o horário alterado é recusado mesmo com o horário alterado LIVRE', async () => {
    prismaMock.calendarEvent.create.mockResolvedValue({ id: 'res-1' });

    // O formato antigo, legível, com a hora "corrigida" para 11:00 (que está livre).
    const antigoAlterado = Buffer.from(`u-marina|p-botox|${as11.inicio.toISOString()}`, 'utf8').toString('base64url');
    expect(await reservar(antigoAlterado)).toEqual(RECUSA);

    // O id de verdade das 10:00 com um caractere trocado.
    const bom = idDe(as10, 'conv-1');
    const trocado = bom.slice(0, 12) + (bom[12] === 'a' ? 'b' : 'a') + bom.slice(13);
    expect(await reservar(trocado)).toEqual(RECUSA);

    // O id das 11:00 entregue a OUTRA conversa: horário livre, id válido lá — aqui, não.
    expect(await reservar(idDe(as11, 'conv-2'))).toEqual(RECUSA);
    // E o id sem conversa (tela de regras).
    expect(await reservar(idDe(as11, null))).toEqual(RECUSA);

    // Nada foi gravado nem consultado no Google.
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(googleMock.listarOcupados).not.toHaveBeenCalled();

    // Controle: o horário alterado estava mesmo livre — com o id que a consulta
    // entrega para ESTA conversa, ele reserva.
    expect((await reservar(idDe(as11, 'conv-1'))).ok).toBe(true);
    expect(prismaMock.calendarEvent.create).toHaveBeenCalledTimes(1);
  });

  it('agendar com id alterado não marca; remarcar com id alterado não remarca', async () => {
    const deOutraConversa = idDe(as11, 'conv-2');
    const a = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA, ref: deOutraConversa, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(a.ok).toBe(false);
    expect((a as { motivo: string }).motivo).toContain('Não reconheci esse horário');
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
    expect(googleMock.criarEvento).not.toHaveBeenCalled();

    // Remarcar: a pessoa TEM reunião, e o id do novo horário não é desta conversa.
    prismaMock.calendarEvent.findFirst.mockResolvedValue({
      id: 'ev-1',
      startTime: sp('2026-10-01T10:00:00'),
      endTime: sp('2026-10-01T10:30:00'),
      title: 'Botox — Carla',
      status: 'scheduled',
      profissionalUserId: 'u-marina',
      googleEventId: null,
      profissional: { id: 'u-marina', nome: 'Dra. Marina' },
      product: { id: 'p-botox', nome: 'Botox' },
    });
    const r = await agendaService.remarcar({ accountId: 'acc-1', agenda: AGENDA, horarioId: deOutraConversa, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r).toEqual(RECUSA);
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();

    // Com o id desta conversa, remarca.
    prismaMock.calendarEvent.update.mockResolvedValue({ id: 'ev-1' });
    prismaMock.calendarEvent.findFirst.mockImplementation(async (q: { where: { contactId?: string; id?: unknown } }) =>
      // minhaReuniao (por contato) e estadoDaReuniao (por id) acham a reunião; a trava de conflito, não.
      q.where.contactId || typeof q.where.id === 'string'
        ? {
            id: 'ev-1',
            startTime: sp('2026-10-01T10:00:00'),
            endTime: sp('2026-10-01T10:30:00'),
            title: 'Botox — Carla',
            status: 'scheduled',
            profissionalUserId: 'u-marina',
            googleEventId: null,
            profissional: { id: 'u-marina', nome: 'Dra. Marina' },
            product: { id: 'p-botox', nome: 'Botox' },
          }
        : null
    );
    const ok = await agendaService.remarcar({ accountId: 'acc-1', agenda: AGENDA, horarioId: idDe(as11, 'conv-1'), contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(ok).toMatchObject({ ok: true, anterior: 'quinta-feira, 01/10 às 10:00', reuniao: { rotulo: 'quinta-feira, 01/10 às 11:00' } });
  });
});

/*
  02/12 — C. O ESTADO DEPOIS DE MARCAR.

  O resultado de `agendar` não chega ao turno seguinte. O "confirmo sim" de
  quem já estava marcado virava `agendar` de novo, a recusa mandava "consulte
  e ofereça outro", e o agente obedecia: 13 de 33 execuções marcaram duas vezes.
*/
describe('C — a conversa que já marcou não marca de novo', () => {
  const AGENDA_2 = { profissionalIds: ['u-marina', 'u-ana'], produtoIds: ['p-botox', 'p-limpeza'] };
  const marcada = () => ({
    id: 'ev-1',
    title: 'Botox — Carla',
    startTime: sp('2026-10-01T10:00:00'),
    endTime: sp('2026-10-01T10:30:00'),
    profissionalUserId: 'u-marina',
    productId: 'p-botox',
    profissional: { nome: 'Dra. Marina' },
    product: { nome: 'Botox' },
  });
  /**
   * A conversa `conv-1` tem a consulta marcada; as ocupações da agenda seguem
   * vazias. Antes de recusar, o serviço relê o evento (`estadoDaReuniao`): com
   * `googleEventId`, confere no Google.
   */
  const comConsultaMarcada = (googleEventId: string | null = null) => {
    prismaMock.calendarEvent.findMany.mockImplementation(async (q: { where: { status?: string; conversationId?: string; productId?: string } }) =>
      q.where.status === 'scheduled' && q.where.conversationId === 'conv-1' && (!q.where.productId || q.where.productId === 'p-botox')
        ? [marcada()]
        : []
    );
    prismaMock.calendarEvent.findFirst.mockImplementation(async (q: { where: { id?: unknown } }) =>
      q.where.id === 'ev-1' ? { ...marcada(), status: 'scheduled', googleEventId } : null
    );
  };
  const JA_MARCADO = {
    ok: false,
    codigo: 'ja_marcado',
    motivo: 'já está marcado: quinta-feira, 01/10 às 10:00 com Dra. Marina (Botox)',
    marcada: {
      eventoId: 'ev-1',
      profissionalId: 'u-marina',
      produtoId: 'p-botox',
      inicio: sp('2026-10-01T10:00:00'),
      fim: sp('2026-10-01T10:30:00'),
      rotulo: 'quinta-feira, 01/10 às 10:00',
      profissional: 'Dra. Marina',
      servico: 'Botox',
    },
  };

  /** A mesma recusa quando `agendar` veio SEM ALVO e o agente marca mais de um serviço. */
  const SEM_ALVO = { ...JA_MARCADO, semAlvo: true };

  beforeEach(() => {
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'p-botox', nome: 'Botox', duracaoMinutos: 30 },
      { id: 'p-limpeza', nome: 'Limpeza', duracaoMinutos: 30 },
    ]);
  });

  it('consultasMarcadas: as consultas FUTURAS que esta conversa marcou, e só elas', async () => {
    comConsultaMarcada();
    const r = await agendaService.consultasMarcadas({ accountId: 'acc-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r).toEqual([JA_MARCADO.marcada]);
    const q = prismaMock.calendarEvent.findMany.mock.calls[0][0];
    expect(q.where).toEqual({
      accountId: 'acc-1',
      conversationId: 'conv-1',
      status: 'scheduled',
      profissionalUserId: { not: null },
      // A consulta que já passou não impede a próxima.
      endTime: { gt: AGORA },
    });
    expect(q.orderBy).toEqual({ startTime: 'asc' });

    // Sem conversa não há estado; outra conversa não enxerga.
    expect(await agendaService.consultasMarcadas({ accountId: 'acc-1', conversationId: null, shadow: false, agora: AGORA })).toEqual([]);
    expect(await agendaService.consultasMarcadas({ accountId: 'acc-1', conversationId: 'conv-2', shadow: false, agora: AGORA })).toEqual([]);
  });

  it('a trava por serviço filtra NA CONSULTA, antes do teto de 5: a conversa com muitas consultas não esconde a do serviço', async () => {
    comConsultaMarcada();
    const base = { accountId: 'acc-1', agenda: AGENDA_2, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA };
    const mesmo = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, 'conv-1');
    const consultaDasMarcadas = () =>
      prismaMock.calendarEvent.findMany.mock.calls
        .map((c) => c[0] as { where: { status?: string; conversationId?: string; productId?: string }; take?: number })
        .filter((q) => q.where.status === 'scheduled' && q.where.conversationId === 'conv-1');

    expect(await agendaService.reservar({ ...base, horarioId: mesmo })).toEqual(JA_MARCADO);
    expect(consultaDasMarcadas()).toMatchObject([{ where: { productId: 'p-botox' }, take: 5 }]);

    prismaMock.calendarEvent.findMany.mockClear();
    expect(await agendaService.agendar({ ...base, ref: mesmo })).toEqual(JA_MARCADO);
    expect(consultaDasMarcadas()).toMatchObject([{ where: { productId: 'p-botox' }, take: 5 }]);

    // Sem alvo não há serviço para filtrar: lê as da conversa.
    prismaMock.calendarEvent.findMany.mockClear();
    await agendaService.agendar({ ...base, ref: null });
    expect(consultaDasMarcadas()).toHaveLength(1);
    expect(consultaDasMarcadas()[0].where.productId).toBeUndefined();

    // `consultasMarcadas` com o serviço: só as dele (em sombra também).
    expect(await agendaService.consultasMarcadas({ accountId: 'acc-1', conversationId: 'conv-1', shadow: false, produtoId: 'p-limpeza', agora: AGORA })).toEqual([]);
    expect(await agendaService.consultasMarcadas({ accountId: 'acc-1', conversationId: 'conv-1', shadow: false, produtoId: 'p-botox', agora: AGORA })).toEqual([JA_MARCADO.marcada]);
  });

  it('agendar SEM ALVO: agente de um serviço só não tem dúvida; com mais de um — ou consulta de outro serviço — a recusa avisa', async () => {
    comConsultaMarcada();
    const base = { accountId: 'acc-1', contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA, ref: null };
    // Um serviço só, e é o que está marcado: qualquer `agendar` era para ele.
    expect(await agendaService.agendar({ ...base, agenda: AGENDA })).toEqual(JA_MARCADO);
    // Dois serviços: pode ser o lead confirmando de novo, pode ser a venda do segundo.
    expect(await agendaService.agendar({ ...base, agenda: AGENDA_2 })).toEqual(SEM_ALVO);
    // Um serviço só, mas a consulta marcada na conversa é de OUTRO (outro agente marcou).
    expect(await agendaService.agendar({ ...base, agenda: { profissionalIds: ['u-marina'], produtoIds: ['p-limpeza'] } })).toEqual(SEM_ALVO);
    // Com a trava ligada a ordem é a mesma: o estado vem antes do "reserve primeiro".
    expect(await agendaService.agendar({ ...base, agenda: { ...AGENDA_2, exigirReserva: true } })).toEqual(SEM_ALVO);
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
  });

  it('agendar de novo (o "confirmo sim" depois de marcado): JÁ ESTÁ MARCADO, e nada é criado', async () => {
    comConsultaMarcada();
    const base = { accountId: 'acc-1', agenda: AGENDA_2, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA };

    // Sem id e sem reserva pendente — a sequência medida. O agente aqui marca
    // DOIS serviços: sem alvo não dá para saber de qual era a chamada, e a
    // recusa sai marcada para o texto dizer também como marcar o outro.
    expect(await agendaService.agendar({ ...base, ref: null })).toEqual(SEM_ALVO);
    // Com o id de outro horário livre do MESMO serviço: aí não há dúvida.
    const outroHorario = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, 'conv-1');
    expect(await agendaService.agendar({ ...base, ref: outroHorario })).toEqual(JA_MARCADO);
    // Com id que nem existe: o que importa é que já está marcado.
    expect(await agendaService.agendar({ ...base, ref: 'quinta 10h' })).toEqual(SEM_ALVO);

    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(googleMock.criarEvento).not.toHaveBeenCalled();
  });

  it('reservar de novo o mesmo serviço também responde JÁ ESTÁ MARCADO; OUTRO serviço continua marcável', async () => {
    comConsultaMarcada();
    const base = { accountId: 'acc-1', agenda: AGENDA_2, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA };

    const mesmo = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, 'conv-1');
    expect(await agendaService.reservar({ ...base, horarioId: mesmo })).toEqual(JA_MARCADO);
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();

    // Limpeza, na mesma conversa: é outra consulta, não a segunda marcação da mesma.
    prismaMock.calendarEvent.create.mockResolvedValue({ id: 'res-2' });
    const outro = idDe({ profissionalId: 'u-marina', produtoId: 'p-limpeza', inicio: sp('2026-10-01T11:00:00') }, 'conv-1');
    const r = await agendaService.reservar({ ...base, horarioId: outro });
    expect(r).toMatchObject({ ok: true, servico: 'Limpeza' });
  });

  /*
    "Edição no Google vence": a profissional apaga ou move a consulta no
    celular. Antes de dizer JÁ ESTÁ MARCADO o serviço confere lá — como
    `minha_reuniao` e `cancelar` — para a consulta que não existe mais não
    impedir o lead de marcar outra.
  */
  it('apagada no Google: não recusa — o CRM cancela o evento local e a conversa marca de novo', async () => {
    comConsultaMarcada('g-1');
    googleMock.obterEvento.mockResolvedValue(null);
    googleMock.criarEvento.mockResolvedValue({ googleEventId: 'g-2' });
    prismaMock.calendarEvent.create.mockResolvedValue({ id: 'ev-2' });
    const novo = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, 'conv-1');

    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA_2, ref: novo, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });

    expect(r).toMatchObject({ ok: true, reuniao: { rotulo: 'quinta-feira, 01/10 às 11:00', servico: 'Botox' } });
    expect(googleMock.obterEvento).toHaveBeenCalledWith('acc-1', 'u-marina', 'g-1');
    // O CRM ficou sabendo do que o Google já sabia.
    expect(prismaMock.calendarEvent.update.mock.calls[0][0]).toMatchObject({ where: { id: 'ev-1' }, data: { status: 'cancelled' } });
  });

  it('apagada no Google, e o lead só "confirma de novo": não há o que repetir — cai na recusa comum, sem JÁ ESTÁ MARCADO', async () => {
    comConsultaMarcada('g-1');
    googleMock.obterEvento.mockResolvedValue({ inicio: sp('2026-10-01T10:00:00'), fim: sp('2026-10-01T10:30:00'), status: 'cancelled' });
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA_2, ref: null, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
    expect(r).toMatchObject({ ok: false, motivo: expect.stringContaining('não há reserva pendente nesta conversa') });
    expect((r as { codigo?: string }).codigo).toBeUndefined();
  });

  it('movida no Google: a recusa cita o horário NOVO; Google fora do ar: vale o que o CRM sabe', async () => {
    comConsultaMarcada('g-1');
    googleMock.obterEvento.mockResolvedValue({ inicio: sp('2026-10-01T11:30:00'), fim: sp('2026-10-01T12:00:00'), status: 'confirmed' });
    const base = { accountId: 'acc-1', agenda: AGENDA_2, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA };

    const movida = await agendaService.agendar({ ...base, ref: null });
    expect(movida).toMatchObject({
      ok: false,
      codigo: 'ja_marcado',
      motivo: 'já está marcado: quinta-feira, 01/10 às 11:30 com Dra. Marina (Botox)',
      marcada: { eventoId: 'ev-1', rotulo: 'quinta-feira, 01/10 às 11:30', inicio: sp('2026-10-01T11:30:00'), fim: sp('2026-10-01T12:00:00') },
    });
    expect(prismaMock.calendarEvent.update.mock.calls[0][0].data).toEqual({ startTime: sp('2026-10-01T11:30:00'), endTime: sp('2026-10-01T12:00:00') });

    // Movida para um horário que já passou: não há mais consulta a proteger.
    googleMock.obterEvento.mockResolvedValue({ inicio: sp('2026-09-29T10:00:00'), fim: sp('2026-09-29T10:30:00'), status: 'confirmed' });
    expect(await agendaService.agendar({ ...base, ref: null })).toMatchObject({ ok: false, motivo: expect.stringContaining('não há reserva pendente') });

    prismaMock.calendarEvent.update.mockClear();
    googleMock.obterEvento.mockRejectedValue(new Error('503'));
    expect(await agendaService.agendar({ ...base, ref: null })).toEqual(SEM_ALVO);
    expect(await agendaService.reservar({ ...base, horarioId: idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, 'conv-1') })).toEqual(JA_MARCADO);
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();
  });

  it('sem Google (ou evento só do CRM) não há chamada externa: vale o evento local', async () => {
    comConsultaMarcada(null);
    expect(await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA_2, ref: null, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA })).toEqual(SEM_ALVO);
    expect(googleMock.obterEvento).not.toHaveBeenCalled();
  });

  it('outra conversa (outro lead) marca o mesmo serviço normalmente', async () => {
    comConsultaMarcada();
    prismaMock.calendarEvent.create.mockResolvedValue({ id: 'ev-2' });
    const h = idDe({ profissionalId: 'u-ana', produtoId: 'p-botox', inicio: sp('2026-10-01T09:00:00') }, 'conv-2');
    const r = await agendaService.agendar({ accountId: 'acc-1', agenda: AGENDA_2, ref: h, contactId: 'c-2', conversationId: 'conv-2', shadow: false, agora: AGORA });
    expect(r.ok).toBe(true);
  });

  it('em sombra o estado sai do calendário em memória: marcou, o segundo agendar não marca de novo', async () => {
    const chave = 'sim:c1';
    const base = { accountId: 'acc-1', agenda: AGENDA_2, contactId: null, conversationId: null, shadow: true, chaveDeSombra: chave, agora: AGORA };
    const h = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T10:00:00') }, chave);
    await agendaService.reservar({ ...base, horarioId: h });
    expect((await agendaService.agendar({ ...base, ref: null })).ok).toBe(true);

    expect(await agendaService.consultasMarcadas({ accountId: 'acc-1', conversationId: null, chaveDeSombra: chave, shadow: true, agora: AGORA })).toMatchObject([
      { eventoId: `sim:${h}`, rotulo: 'quinta-feira, 01/10 às 10:00', profissional: 'Dra. Marina', servico: 'Botox', produtoId: 'p-botox' },
    ]);

    const deNovo = await agendaService.agendar({ ...base, ref: null });
    expect(deNovo).toMatchObject({ ok: false, codigo: 'ja_marcado', motivo: 'já está marcado: quinta-feira, 01/10 às 10:00 com Dra. Marina (Botox)' });
    // No simulador o horário continuaria "livre": era aqui que a segunda marcação passava.
    expect(await agendaService.agendar({ ...base, ref: h })).toMatchObject({ ok: false, codigo: 'ja_marcado' });
    expect(await agendaService.reservar({ ...base, horarioId: h })).toMatchObject({ ok: false, codigo: 'ja_marcado' });

    // Cancelou: o estado some e a conversa volta a poder marcar.
    calendarioSombra.cancelar(chave);
    expect(await agendaService.consultasMarcadas({ accountId: 'acc-1', conversationId: null, chaveDeSombra: chave, shadow: true, agora: AGORA })).toEqual([]);
    expect((await agendaService.reservar({ ...base, horarioId: h })).ok).toBe(true);
  });
});

/*
  02/12 — `remarcar` é a saída que "JÁ ESTÁ MARCADO" aponta. Ela precisa mexer
  na consulta CERTA: quem tem duas por vir quer mudar a do serviço do horário
  novo, não a mais próxima (que antes era movida e convertida no outro serviço).
  E, com a trava para marcar, não pode servir de atalho para trocar de serviço
  sem reserva, sem valor dito e sem "confirmo?".
*/
describe('remarcar — qual consulta muda, e a trava de serviço', () => {
  const AGENDA_2 = { profissionalIds: ['u-marina', 'u-ana'], produtoIds: ['p-botox', 'p-limpeza'] };
  const evento = (id: string, produto: 'p-botox' | 'p-limpeza', hora: string) => ({
    id,
    title: `${produto === 'p-botox' ? 'Botox' : 'Limpeza'} — Carla`,
    status: 'scheduled',
    startTime: sp(`2026-10-01T${hora}:00`),
    endTime: sp(`2026-10-01T${hora.slice(0, 2)}:30:00`),
    profissionalUserId: 'u-marina',
    productId: produto,
    googleEventId: null,
    profissional: { id: 'u-marina', nome: 'Dra. Marina' },
    product: { id: produto, nome: produto === 'p-botox' ? 'Botox' : 'Limpeza' },
  });
  /** As reuniões por vir do contato `c-1`, na ordem do banco (a mais próxima primeiro). */
  const comReunioes = (...eventos: ReturnType<typeof evento>[]) => {
    prismaMock.calendarEvent.findFirst.mockImplementation(async (q: { where: { contactId?: string; productId?: string; id?: unknown } }) => {
      if (q.where.contactId) return eventos.find((e) => !q.where.productId || e.productId === q.where.productId) ?? null;
      if (typeof q.where.id === 'string') return eventos.find((e) => e.id === q.where.id) ?? null;
      return null; // a trava de conflito não acha nada
    });
  };
  const base = { accountId: 'acc-1', contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA };
  const novoDe = (produtoId: string) => idDe({ profissionalId: 'u-marina', produtoId, inicio: sp('2026-10-01T11:00:00') }, 'conv-1');

  beforeEach(() => {
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'p-botox', nome: 'Botox', duracaoMinutos: 30 },
      { id: 'p-limpeza', nome: 'Limpeza', duracaoMinutos: 30 },
    ]);
    prismaMock.product.findFirst.mockImplementation(async (q: { where: { id: string } }) => ({ nome: q.where.id === 'p-botox' ? 'Botox' : 'Limpeza' }));
    prismaMock.calendarEvent.update.mockImplementation(async (q: { where: { id: string } }) => ({ id: q.where.id }));
  });

  it('duas consultas por vir: muda a do SERVIÇO do horário novo — não a mais próxima', async () => {
    comReunioes(evento('ev-botox', 'p-botox', '09:00'), evento('ev-limpeza', 'p-limpeza', '10:00'));

    // O lead quer mudar a limpeza. Antes, a mais próxima (Botox 09:00) era movida e virava Limpeza.
    const r = await agendaService.remarcar({ ...base, agenda: AGENDA_2, horarioId: novoDe('p-limpeza') });
    expect(r).toMatchObject({ ok: true, anterior: 'quinta-feira, 01/10 às 10:00', reuniao: { eventoId: 'ev-limpeza', rotulo: 'quinta-feira, 01/10 às 11:00', servico: 'Limpeza' } });
    expect(prismaMock.calendarEvent.update).toHaveBeenCalledTimes(1);
    expect(prismaMock.calendarEvent.update.mock.calls[0][0]).toMatchObject({ where: { id: 'ev-limpeza' }, data: { productId: 'p-limpeza', startTime: sp('2026-10-01T11:00:00') } });

    // E o horário novo de Botox muda a consulta de Botox.
    prismaMock.calendarEvent.update.mockClear();
    const b = await agendaService.remarcar({ ...base, agenda: AGENDA_2, horarioId: novoDe('p-botox') });
    expect(b).toMatchObject({ ok: true, anterior: 'quinta-feira, 01/10 às 09:00', reuniao: { eventoId: 'ev-botox', servico: 'Botox' } });
    expect(prismaMock.calendarEvent.update.mock.calls[0][0]).toMatchObject({ where: { id: 'ev-botox' }, data: { productId: 'p-botox' } });
  });

  it('uma consulta só: é ela que muda, como sempre; sem reunião (ou com id ruim) as recusas são as de antes', async () => {
    comReunioes(evento('ev-botox', 'p-botox', '09:00'));
    const r = await agendaService.remarcar({ ...base, agenda: AGENDA_2, horarioId: novoDe('p-botox') });
    expect(r).toMatchObject({ ok: true, anterior: 'quinta-feira, 01/10 às 09:00', reuniao: { eventoId: 'ev-botox' } });

    // Id que não é desta conversa: quem TEM reunião ouve "esse id não veio da última consulta".
    const ruim = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, 'conv-2');
    expect(await agendaService.remarcar({ ...base, agenda: AGENDA_2, horarioId: ruim })).toMatchObject({ ok: false, codigo: 'id_desconhecido' });

    // Quem NÃO tem reunião ouve isso, com id bom ou ruim.
    comReunioes();
    for (const horarioId of [novoDe('p-botox'), ruim]) {
      expect(await agendaService.remarcar({ ...base, agenda: AGENDA_2, horarioId })).toEqual({ ok: false, motivo: 'esta pessoa não tem reunião marcada' });
    }
  });

  it('horário de OUTRO serviço, sem a trava: converte a consulta, como sempre fez', async () => {
    comReunioes(evento('ev-botox', 'p-botox', '09:00'));
    const r = await agendaService.remarcar({ ...base, agenda: AGENDA_2, horarioId: novoDe('p-limpeza') });
    expect(r).toMatchObject({ ok: true, reuniao: { eventoId: 'ev-botox', servico: 'Limpeza' } });
    expect(prismaMock.calendarEvent.update.mock.calls[0][0]).toMatchObject({ where: { id: 'ev-botox' }, data: { productId: 'p-limpeza' } });
  });

  it('horário de OUTRO serviço, COM a trava (exigirReserva): recusa — remarcar só muda dia e hora — e nada é gravado', async () => {
    comReunioes(evento('ev-botox', 'p-botox', '09:00'));
    const COM_TRAVA = { ...AGENDA_2, exigirReserva: true };
    const r = await agendaService.remarcar({ ...base, agenda: COM_TRAVA, horarioId: novoDe('p-limpeza') });
    expect(r).toEqual({
      ok: false,
      codigo: 'outro_servico',
      motivo: 'remarcar só muda o dia e a hora da consulta marcada, e esse horário é de outro serviço',
      servico: 'Limpeza',
      servicoMarcado: 'Botox',
    });
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    // O nome do serviço pedido é lido dentro da conta.
    expect(prismaMock.product.findFirst.mock.calls[0][0].where).toEqual({ id: 'p-limpeza', accountId: 'acc-1' });

    // O MESMO serviço remarca normalmente com a trava ligada.
    expect(await agendaService.remarcar({ ...base, agenda: COM_TRAVA, horarioId: novoDe('p-botox') })).toMatchObject({ ok: true, reuniao: { servico: 'Botox' } });
  });

  it('em sombra vale o mesmo: com a trava, a reunião fingida não troca de serviço; a reserva pendente fica como está', async () => {
    const chave = 'sim:c1';
    const emSombra = { accountId: 'acc-1', contactId: null, conversationId: null, shadow: true, chaveDeSombra: chave, agora: AGORA };
    const COM_TRAVA = { ...AGENDA_2, exigirReserva: true };
    const id = (produtoId: string, hora: string) => idDe({ profissionalId: 'u-marina', produtoId, inicio: sp(`2026-10-01T${hora}:00`) }, chave);

    // Marca Botox 09:00 (sem a trava, pelo atalho) e deixa uma reserva de Limpeza pendente.
    expect((await agendaService.agendar({ ...emSombra, agenda: AGENDA_2, ref: id('p-botox', '09:00') })).ok).toBe(true);
    expect((await agendaService.reservar({ ...emSombra, agenda: AGENDA_2, horarioId: id('p-limpeza', '10:00') })).ok).toBe(true);

    expect(await agendaService.remarcar({ ...emSombra, agenda: COM_TRAVA, horarioId: id('p-limpeza', '11:00') })).toMatchObject({
      ok: false,
      codigo: 'outro_servico',
      servico: 'Limpeza',
      servicoMarcado: 'Botox',
    });
    expect(calendarioSombra.marcada(chave)?.rotulo).toBe('quinta-feira, 01/10 às 09:00');

    const ok = await agendaService.remarcar({ ...emSombra, agenda: COM_TRAVA, horarioId: id('p-botox', '11:00') });
    expect(ok).toMatchObject({ ok: true, anterior: 'quinta-feira, 01/10 às 09:00', reuniao: { rotulo: 'quinta-feira, 01/10 às 11:00', simulado: true } });
    expect(calendarioSombra.marcada(chave)?.rotulo).toBe('quinta-feira, 01/10 às 11:00');
    // Remarcar não desfaz a reserva pendente de outro serviço.
    expect(calendarioSombra.pendente(chave)?.servico).toBe('Limpeza');
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
  });
});

/*
  02/12 — B. TRAVA PARA MARCAR (`agenda.exigirReserva`).

  O prompt proibia o atalho em dois lugares e o agente marcava por ele mesmo
  assim — sem reserva, sem ter dito o valor. Com o campo ligado no agente, o
  que era pedido em texto passa a ser conferido aqui.
*/
describe('B — exigirReserva: agendar só confirma a reserva pendente, e só com o valor dito', () => {
  const COM_TRAVA = { ...AGENDA, exigirReserva: true };
  const RES_9 = '99999999-9999-4999-8999-999999999999';
  const reservadaEm = new Date(AGORA.getTime() - 2 * 60_000);
  const reservaViva = () => ({
    id: RES_9,
    title: 'Reserva — Botox — Carla',
    startTime: sp('2026-10-01T10:00:00'),
    endTime: sp('2026-10-01T10:30:00'),
    profissionalUserId: 'u-marina',
    productId: 'p-botox',
    holdExpiresAt: new Date(AGORA.getTime() + 3 * 60_000),
    createdAt: reservadaEm,
    profissional: { nome: 'Dra. Marina' },
    product: { nome: 'Botox' },
  });
  const comReservaPendente = () =>
    prismaMock.calendarEvent.findFirst.mockImplementation(async (q: { where: { conversationId?: string; id?: string } }) =>
      q.where.conversationId && (!q.where.id || q.where.id === RES_9) ? reservaViva() : null
    );
  const comPreco = (valorPadrao: number | null) =>
    prismaMock.product.findMany.mockResolvedValue([{ id: 'p-botox', nome: 'Botox', duracaoMinutos: 30, valorPadrao }]);
  const agendar = (ref: string | null, agenda: typeof AGENDA & { exigirReserva?: boolean } = COM_TRAVA) =>
    agendaService.agendar({ accountId: 'acc-1', agenda, ref, contactId: 'c-1', conversationId: 'conv-1', shadow: false, agora: AGORA });
  const SEM_RESERVA = { ok: false, codigo: 'sem_reserva', motivo: 'reserve o horário e informe o valor antes de marcar' };

  beforeEach(() => {
    googleMock.criarEvento.mockResolvedValue({ googleEventId: 'g-novo', htmlLink: null });
    prismaMock.calendarEvent.update.mockResolvedValue({ id: RES_9 });
    prismaMock.calendarEvent.create.mockResolvedValue({ id: 'ev-1' });
  });

  it('agendar {id} SEM reserva pendente é recusado — o horário está livre e o id é bom, e mesmo assim nada é marcado', async () => {
    comPreco(150);
    const idBom = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T10:00:00') }, 'conv-1');

    expect(await agendar(idBom)).toEqual(SEM_RESERVA);
    expect(await agendar(null)).toEqual(SEM_RESERVA);
    expect(await agendar('quinta 10h')).toEqual(SEM_RESERVA);

    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(googleMock.criarEvento).not.toHaveBeenCalled();

    // Controle: SEM a trava o mesmo id marca direto (o comportamento de sempre).
    expect((await agendar(idBom, AGENDA)).ok).toBe(true);
  });

  it('com reserva pendente, o id de OUTRO horário não marca: só a reserva é confirmada', async () => {
    comPreco(0);
    comReservaPendente();
    const outro = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T11:00:00') }, 'conv-1');
    expect(await agendar(outro)).toEqual(SEM_RESERVA);
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();
    expect(prismaMock.calendarEvent.create).not.toHaveBeenCalled();

    // Sem id, pelo id da reserva e pelo id do horário reservado: é a pendente.
    expect((await agendar(null)).ok).toBe(true);
    expect((await agendar(RES_9)).ok).toBe(true);
    const oReservado = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T10:00:00') }, 'conv-1');
    expect((await agendar(oReservado)).ok).toBe(true);
    expect(prismaMock.calendarEvent.update).toHaveBeenCalledTimes(3);
    expect(prismaMock.calendarEvent.update.mock.calls.every((c) => c[0].where.id === RES_9)).toBe(true);
  });

  it('serviço COM valor: reserva feita mas o valor não foi dito ao lead → não marca; dito depois da reserva → marca', async () => {
    comPreco(150);
    comReservaPendente();

    // Depois da reserva o agente só disse o horário.
    prismaMock.message.findMany.mockResolvedValue([{ content: 'Reservei quinta-feira, 01/10 às 10:00 com a Dra. Marina. Posso confirmar?' }]);
    expect(await agendar(null)).toEqual({
      ok: false,
      codigo: 'sem_valor',
      motivo: 'informe o valor ao lead e peça a confirmação antes de marcar',
      servico: 'Botox',
      valor: 150,
    });
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();
    expect(googleMock.criarEvento).not.toHaveBeenCalled();

    // O que a trava lê: só o que NÓS dissemos ao lead, nesta conversa, depois da reserva, e que saiu.
    const q = prismaMock.message.findMany.mock.calls[0][0];
    expect(q.where).toEqual({
      conversationId: 'conv-1',
      conversation: { accountId: 'acc-1' },
      senderType: { not: 'customer' },
      isPrivate: false,
      deletedAt: null,
      contentType: { not: 'system_note' },
      content: { not: null },
      status: { not: 'failed' },
      createdAt: { gt: reservadaEm },
    });

    // Agora o agente informou o valor e pediu a confirmação.
    prismaMock.message.findMany.mockResolvedValue([
      { content: 'Perfeito!' },
      { content: 'O Botox é R$ 150,00. Posso confirmar quinta às 10:00?' },
    ]);
    const r = await agendar(null);
    expect(r.ok).toBe(true);
    expect(prismaMock.calendarEvent.update.mock.calls[0][0]).toMatchObject({ where: { id: RES_9 }, data: { status: 'scheduled' } });
  });

  it('"depois da reserva" começa na PRIMEIRA reserva do serviço na conversa: quem trocou de horário já ouviu o valor', async () => {
    comPreco(150);
    const primeiraReserva = new Date(AGORA.getTime() - 20 * 60_000);
    prismaMock.calendarEvent.findFirst.mockImplementation(async (q: { where: { conversationId?: string; id?: string; productId?: unknown } }) => {
      // A leitura da primeira reserva do serviço (trava do valor) é a única que
      // filtra por UM produto (a da reserva pendente pede só "produto não nulo").
      if (typeof q.where.productId === 'string') return { createdAt: primeiraReserva };
      return q.where.conversationId && (!q.where.id || q.where.id === RES_9) ? reservaViva() : null;
    });
    prismaMock.message.findMany.mockResolvedValue([{ content: 'A avaliação com Botox fica R$ 150. Confirmo?' }]);

    expect((await agendar(null)).ok).toBe(true);
    expect(prismaMock.message.findMany.mock.calls[0][0].where.createdAt).toEqual({ gt: primeiraReserva });
    // A janela da "primeira reserva" é a mesma da reserva vencida: 24h.
    const primeira = prismaMock.calendarEvent.findFirst.mock.calls.map((c) => c[0]).find((q) => typeof q.where.productId === 'string')!;
    expect(primeira.where).toMatchObject({ accountId: 'acc-1', conversationId: 'conv-1', productId: 'p-botox', status: { in: ['held', 'cancelled'] } });
    expect(primeira.where.createdAt.gt.getTime()).toBe(AGORA.getTime() - 24 * 60 * 60_000);
    expect(primeira.orderBy).toEqual({ createdAt: 'asc' });
  });

  it('serviço SEM valor (gratuito ou sob consulta): a reserva basta, e nenhuma mensagem é lida', async () => {
    for (const preco of [0, null]) {
      vi.mocked(prismaMock.calendarEvent.update).mockClear();
      comPreco(preco);
      comReservaPendente();
      expect((await agendar(null)).ok).toBe(true);
    }
    expect(prismaMock.message.findMany).not.toHaveBeenCalled();
  });

  it('SEM a trava nada disso roda: com reserva e sem valor dito, marca como sempre', async () => {
    comPreco(150);
    comReservaPendente();
    expect((await agendar(null, AGENDA)).ok).toBe(true);
    expect(prismaMock.message.findMany).not.toHaveBeenCalled();
  });

  it('em sombra a prova é a fala que o run anotou na conversa simulada', async () => {
    comPreco(150);
    const chave = 'sim:c1';
    const base = { accountId: 'acc-1', agenda: COM_TRAVA, contactId: null, conversationId: null, shadow: true, chaveDeSombra: chave, agora: AGORA };
    const h = idDe({ profissionalId: 'u-marina', produtoId: 'p-botox', inicio: sp('2026-10-01T10:00:00') }, chave);

    // Sem reserva: nem o atalho pelo id marca.
    expect(await agendaService.agendar({ ...base, ref: h })).toEqual(SEM_RESERVA);

    // O valor dito ANTES de reservar não conta.
    calendarioSombra.registrarFala(chave, 'O Botox é R$ 150,00.');
    const reserva = await agendaService.reservar({ ...base, horarioId: h });
    expect(reserva).toMatchObject({ ok: true, valor: 150 });
    expect(await agendaService.agendar({ ...base, ref: null })).toMatchObject({ ok: false, codigo: 'sem_valor', servico: 'Botox', valor: 150 });
    expect(calendarioSombra.marcada(chave)).toBeNull();
    // A reserva continua de pé para o "sim" de verdade.
    expect(calendarioSombra.pendente(chave)).not.toBeNull();

    calendarioSombra.registrarFala(chave, 'Reservei quinta às 10:00. O Botox é R$ 150,00. Posso confirmar?');
    const r = await agendaService.agendar({ ...base, ref: null });
    expect(r.ok).toBe(true);
    expect(calendarioSombra.marcada(chave)?.rotulo).toBe('quinta-feira, 01/10 às 10:00');

    expect(prismaMock.message.findMany).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});

/*
  ETAPA G — O QUE A CONSULTA OFERECE.

  O piloto devolvia 08:00, 08:30 e 09:00 pra quem pediu "de tarde": a lista
  eram sempre os primeiros da grade. Agora ela espalha pelo período pedido.
*/
describe('consultarHorarios — dia, período e horário desejado', () => {
  // Terça 29/09/2026 20:00 em São Paulo: amanhã (quarta) inteira está livre.
  const NOITE_ANTERIOR = new Date('2026-09-29T23:00:00Z');
  const hora = (rotulo: string) => rotulo.slice(-5);

  beforeEach(() => {
    const expediente = { inicio: '08:00', fim: '18:00' };
    prismaMock.agendaProfissional.findMany.mockResolvedValue([
      { userId: 'u-marina', horarios: { '1': [expediente], '2': [expediente], '3': [expediente], '4': [expediente], '5': [expediente] }, intervaloMinutos: 0, user: { id: 'u-marina', nome: 'Dra. Marina' } },
    ]);
  });

  const consultar = (extra: Record<string, unknown>) =>
    agendaService.consultarHorarios({ accountId: 'acc-1', agenda: AGENDA, produtoId: 'p-botox', profissionalId: 'u-marina', agora: NOITE_ANTERIOR, ...extra });

  it('"tarde" com janela 08–18 devolve só ≥ 13:00, espalhado em 3 dias e no máximo 8', async () => {
    const { horarios } = await consultar({ periodo: 'tarde' });
    expect(horarios).toHaveLength(8);
    expect(horarios.every((h) => Number(hora(h.rotulo).slice(0, 2)) >= 13)).toBe(true);
    // Não são os primeiros da tarde: o meio e o fim do dia aparecem.
    expect(horarios.filter((h) => hora(h.rotulo) === '13:00')).toHaveLength(3);
    expect(horarios.filter((h) => hora(h.rotulo) === '15:30')).toHaveLength(3);
    expect(horarios.filter((h) => hora(h.rotulo) === '17:30')).toHaveLength(2);
  });

  it('um dia específico: só aquele dia, do começo ao fim do expediente', async () => {
    const { horarios, avisos } = await consultar({ dia: '2026-10-01' });
    expect(avisos).toEqual([]);
    expect(horarios).toHaveLength(8);
    expect(horarios.every((h) => h.rotulo.startsWith('quinta-feira, 01/10'))).toBe(true);
    expect(hora(horarios[0].rotulo)).toBe('08:00');
    expect(hora(horarios[7].rotulo)).toBe('17:30');
  });

  it('horário desejado 15:00: os 3 mais próximos de cada um de 3 dias, cortado em 8', async () => {
    const { horarios } = await consultar({ horarioDesejado: '15:00' });
    expect(horarios).toHaveLength(8);
    expect(horarios.every((h) => ['14:30', '15:00', '15:30'].includes(hora(h.rotulo)))).toBe(true);
    expect(horarios.filter((h) => hora(h.rotulo) === '15:00')).toHaveLength(3);
    expect(new Set(horarios.map((h) => h.rotulo.slice(0, 20))).size).toBe(3);
  });

  it('sem pedido nenhum: 2 de manhã + 2 à tarde dos 3 próximos dias', async () => {
    const { horarios } = await consultar({});
    expect(horarios).toHaveLength(12);
    const dias = new Set(horarios.map((h) => h.rotulo.slice(0, 20)));
    expect(dias.size).toBe(3);
    expect(horarios.slice(0, 4).map((h) => hora(h.rotulo))).toEqual(['08:00', '11:30', '13:00', '17:30']);
    // Com manhã e tarde cheias, o dia é aparado espalhando: o meio-dia só entra se couber.
    expect(horarios.some((h) => hora(h.rotulo).startsWith('12:'))).toBe(false);
  });

  it('sem pedido: quem atende só à noite (19h–22h) ou só ao meio-dia recebe horários — não "nenhum horário livre"', async () => {
    for (const [faixa, confere] of [
      [{ inicio: '19:00', fim: '22:00' }, (h: number) => h >= 19],
      [{ inicio: '12:00', fim: '13:00' }, (h: number) => h === 12],
    ] as const) {
      prismaMock.agendaProfissional.findMany.mockResolvedValue([
        { userId: 'u-marina', horarios: { '1': [faixa], '2': [faixa], '3': [faixa], '4': [faixa], '5': [faixa] }, intervaloMinutos: 0, user: { id: 'u-marina', nome: 'Dra. Marina' } },
      ]);
      const { horarios } = await consultar({});
      expect(horarios.length).toBeGreaterThan(0);
      expect(horarios.every((h) => confere(Number(hora(h.rotulo).slice(0, 2))))).toBe(true);
      // 3 dias COM vaga, não 3 dias corridos.
      expect(new Set(horarios.map((h) => h.rotulo.slice(0, 20))).size).toBe(3);
    }
  });

  it('dia sem expediente: avisa e traz os dias seguintes; dia que já passou: avisa e devolve vazio', async () => {
    const domingo = await consultar({ dia: '2026-10-04' });
    expect(domingo.avisos[0]).toMatch(/nenhum horário livre em domingo, 04\/10; estes são os mais próximos/);
    expect(domingo.horarios.length).toBeGreaterThan(0);
    expect(domingo.horarios.every((h) => h.inicio > sp('2026-10-05T00:00:00'))).toBe(true);

    const passado = await consultar({ dia: '2026-09-28' });
    expect(passado).toEqual({ horarios: [], avisos: ['segunda-feira, 28/09 já passou'] });
  });
});

describe('cancelar e estadoDaReuniao', () => {
  const reuniaoLocal = () => ({
    id: 'ev-1',
    startTime: sp('2026-10-01T10:00:00'),
    endTime: sp('2026-10-01T10:30:00'),
    title: 'Botox — Carla',
    status: 'scheduled',
    profissionalUserId: 'u-marina',
    googleEventId: 'g-1',
    profissional: { id: 'u-marina', nome: 'Dra. Marina' },
    product: { id: 'p-botox', nome: 'Botox' },
  });

  it('cancelar: apaga no Google, marca local e encerra o lembrete ancorado', async () => {
    prismaMock.calendarEvent.findFirst.mockResolvedValue(reuniaoLocal());
    googleMock.obterEvento.mockResolvedValue({ inicio: sp('2026-10-01T10:00:00'), fim: sp('2026-10-01T10:30:00'), status: 'confirmed' });
    const r = await agendaService.cancelar({ accountId: 'acc-1', contactId: 'c-1', motivo: 'viajou', shadow: false, agora: AGORA });
    expect(r).toEqual({ ok: true, rotulo: 'quinta-feira, 01/10 às 10:00', profissional: 'Dra. Marina' });
    expect(googleMock.cancelarEvento).toHaveBeenCalledWith('acc-1', 'u-marina', 'g-1');
    expect(prismaMock.calendarEvent.update.mock.calls[0][0]).toMatchObject({ where: { id: 'ev-1' }, data: { status: 'cancelled' } });
    expect(prismaMock.flowRun.updateMany.mock.calls[0][0].where).toEqual({ agendaEventoId: 'ev-1', status: 'sleeping' });
  });

  it('cancelar confere no Google antes: reunião já apagada lá = não tem reunião', async () => {
    prismaMock.calendarEvent.findFirst.mockResolvedValue(reuniaoLocal());
    googleMock.obterEvento.mockResolvedValue(null);
    const r = await agendaService.cancelar({ accountId: 'acc-1', contactId: 'c-1', shadow: false, agora: AGORA });
    expect(r).toEqual({ ok: false, motivo: 'esta pessoa não tem reunião marcada' });
    // E o CRM ficou sabendo.
    expect(prismaMock.calendarEvent.update.mock.calls[0][0].data.status).toBe('cancelled');
    expect(googleMock.cancelarEvento).not.toHaveBeenCalled();
  });

  it('estadoDaReuniao: movida no Google → o CRM acompanha', async () => {
    prismaMock.calendarEvent.findFirst.mockResolvedValue(reuniaoLocal());
    googleMock.obterEvento.mockResolvedValue({ inicio: sp('2026-10-01T15:00:00'), fim: sp('2026-10-01T15:30:00'), status: 'confirmed' });
    const r = await agendaService.estadoDaReuniao('acc-1', 'ev-1');
    expect(r).toEqual({ status: 'scheduled', inicio: sp('2026-10-01T15:00:00'), fim: sp('2026-10-01T15:30:00') });
    expect(prismaMock.calendarEvent.update.mock.calls[0][0].data).toEqual({ startTime: sp('2026-10-01T15:00:00'), endTime: sp('2026-10-01T15:30:00') });
  });

  it('estadoDaReuniao: Google fora do ar não cancela nada — vale o que o CRM sabe', async () => {
    prismaMock.calendarEvent.findFirst.mockResolvedValue(reuniaoLocal());
    googleMock.obterEvento.mockRejectedValue(new Error('503'));
    const r = await agendaService.estadoDaReuniao('acc-1', 'ev-1');
    expect(r.status).toBe('scheduled');
    expect(prismaMock.calendarEvent.update).not.toHaveBeenCalled();
  });
});

describe('regras', () => {
  it('salvarConfiguracao valida faixas e mantém o que não veio', async () => {
    prismaMock.agendaConfiguracao.upsert.mockResolvedValue({});
    const r = await agendaService.salvarConfiguracao('acc-1', { passoMinutos: 15, etapaAoAgendar: '' });
    expect(r).toMatchObject({ passoMinutos: 15, antecedenciaMinimaMinutos: 120, etapaAoAgendar: null });
    await expect(agendaService.salvarConfiguracao('acc-1', { holdMinutos: 0 })).rejects.toThrow(/entre 1 e 60/);
  });

  it('salvarProfissional recusa usuário de outra conta e horário torto', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);
    await expect(agendaService.salvarProfissional('acc-1', 'u-x', { ativo: true })).rejects.toThrow(/não encontrado/);
    prismaMock.user.findFirst.mockResolvedValue({ id: 'u-marina', nome: 'Dra. Marina', email: 'm@x' });
    await expect(
      agendaService.salvarProfissional('acc-1', 'u-marina', { horarios: { '1': [{ inicio: '12:00', fim: '09:00' }] } })
    ).rejects.toThrow(/depois do início/);
  });

  it('salvarServico: duração fora da faixa é recusada; vazio desliga', async () => {
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p-botox' });
    prismaMock.product.update.mockResolvedValue({ id: 'p-botox', nome: 'Botox', duracaoMinutos: null, ativo: true });
    await expect(agendaService.salvarServico('acc-1', 'p-botox', 2)).rejects.toThrow(/entre 5 e 600/);
    const r = await agendaService.salvarServico('acc-1', 'p-botox', null);
    expect(r.duracaoMinutos).toBeNull();
  });
});
