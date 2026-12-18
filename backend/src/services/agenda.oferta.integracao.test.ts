/**
 * Onda 2 / 2B — A OFERTA DA CONVERSA, `opcao` e a troca de horário, contra o
 * Postgres de teste e pela camada que o MODELO usa (`executarFerramentaDeAgenda`).
 *
 *   E2.1 — cada consultar_horarios grava a oferta da conversa (uma linha, a
 *          nova substitui a anterior); em sombra, no calendário em memória;
 *   E2.2 — reservar(opcao=2) reserva o SEGUNDO horário sem id escrito pelo
 *          modelo; opcao=4 numa oferta de 3 é recusada;
 *   E2.6 — reservar A, consultar um período que não tem A, agendar sem id:
 *          recusa; reservando o horário novo (ou consultando A de novo), marca.
 *
 * Só o Google é mockado (profissional sem Google); banco e regras são reais.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcryptjs';
import { formatInTimeZone } from 'date-fns-tz';

vi.mock('./agenda-google.service', () => ({
  agendaGoogleService: {
    estado: vi.fn(async () => ({ conectado: false, email: null, podeEscrever: false, precisaReconectar: false, motivo: null })),
    listarOcupados: vi.fn(async () => []),
    criarEvento: vi.fn(),
    atualizarEvento: vi.fn(),
    cancelarEvento: vi.fn(),
    obterEvento: vi.fn(),
  },
}));

import { prismaTest } from '../test/setup';
import { agendaService } from './agenda.service';
import { calendarioSombra } from './agenda/sombra';
import { lerOferta, formatarEstado } from './agenda/oferta';
import { definicoesDasFerramentasDeAgenda, executarFerramentaDeAgenda, type AgendaDoAgente } from './agenda/ferramentas';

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

const EXPEDIENTE = [{ inicio: '08:00', fim: '18:00' }];
const TZ = 'America/Sao_Paulo';

async function cenario() {
  const account = await comRetry(() => prismaTest.account.create({ data: { nome: 'Clínica', timezone: TZ } }));
  const prof = await comRetry(() =>
    prismaTest.user.create({
      data: {
        accountId: account.id,
        nome: 'Dr. Carlos',
        email: `carlos-${randomUUID().slice(0, 8)}@t.com`,
        passwordHash: bcrypt.hashSync('x', 4),
        role: 'admin',
        status: 'active',
        permissions: [],
      },
    })
  );
  await comRetry(() =>
    prismaTest.agendaProfissional.create({
      data: {
        accountId: account.id,
        userId: prof.id,
        ativo: true,
        horarios: { '0': EXPEDIENTE, '1': EXPEDIENTE, '2': EXPEDIENTE, '3': EXPEDIENTE, '4': EXPEDIENTE, '5': EXPEDIENTE, '6': EXPEDIENTE },
      },
    })
  );
  await comRetry(() =>
    prismaTest.agendaConfiguracao.create({
      data: { accountId: account.id, antecedenciaMinimaMinutos: 120, janelaMaximaDias: 30, passoMinutos: 30, holdMinutos: 5, etapaAoAgendar: 'agendado' },
    })
  );
  const produto = await comRetry(() =>
    prismaTest.product.create({ data: { accountId: account.id, nome: 'Consulta', valorPadrao: 250, duracaoMinutos: 30, ativo: true } })
  );
  const inbox = await comRetry(() => prismaTest.inbox.create({ data: { accountId: account.id, name: 'WhatsApp', channelType: 'whatsapp', active: true } }));
  const contato = await comRetry(() => prismaTest.contact.create({ data: { accountId: account.id, nome: 'Ana', telefone: '+5511999990000' } }));
  const conversa = () => comRetry(() => prismaTest.conversation.create({ data: { accountId: account.id, inboxId: inbox.id, contactId: contato.id, status: 'open' } }));
  return { account, prof, produto, contato, conversa };
}
type Cenario = Awaited<ReturnType<typeof cenario>>;

async function turno(c: Cenario, conversa: { id: string } | null, opcoes: { shadow?: boolean; chaveDeSombra?: string | null } = {}) {
  const agenda: AgendaDoAgente = { ativo: true, profissionalIds: [c.prof.id], produtoIds: [c.produto.id] };
  const { catalogo } = await definicoesDasFerramentasDeAgenda(c.account.id, agenda);
  const efeitos: Record<string, unknown> = {};
  const chamar = (nome: string, args: Record<string, unknown> = {}) =>
    executarFerramentaDeAgenda(
      nome,
      args,
      {
        accountId: c.account.id,
        contactId: conversa ? c.contato.id : null,
        conversationId: conversa?.id ?? null,
        shadow: opcoes.shadow === true,
        chaveDeSombra: opcoes.chaveDeSombra ?? null,
        efeitos,
      },
      agenda,
      catalogo
    );
  return { chamar, efeitos };
}

/** "AAAA-MM-DD" daqui a N dias, no fuso da conta. */
const diaDaquiA = (n: number) => formatInTimeZone(new Date(Date.now() + n * 24 * 3600_000), TZ, 'yyyy-MM-dd');

/** Os horários de `consultar_horarios` como o modelo os lê (o número é o da linha). */
const linhas = (saida: string) => [...saida.matchAll(/^(\d+)\. (.+?) \| com (.+?) \| id (\S+)$/gm)].map((m) => ({ n: Number(m[1]), rotulo: m[2], id: m[4] }));

const reservasHeld = (c: Cenario) => prismaTest.calendarEvent.findMany({ where: { accountId: c.account.id, status: 'held' } });

beforeEach(() => calendarioSombra.__limparTudo());

describe('E2.1 — a consulta grava a oferta da conversa', () => {
  it('uma linha por conversa; a consulta nova substitui a anterior; a leitura devolve a mesma lista numerada', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);

    const primeira = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    expect(primeira.length).toBe(3);
    const lida = await agendaService.ofertaDaConversa({ accountId: c.account.id, conversationId: conv.id, shadow: false });
    expect(lida?.horarios.map((h) => h.n)).toEqual([1, 2, 3]);
    expect(lida?.horarios.map((h) => h.id)).toEqual(primeira.map((p) => p.id));
    expect(lida?.horarios[0]).toMatchObject({ profissional: 'Dr. Carlos', servico: 'Consulta', produtoId: c.produto.id });
    // A validade é o fim do dia seguinte, e a leitura no instante da consulta vale.
    expect(lerOferta(lida, new Date()).situacao).toBe('valida');

    const segunda = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(5), quantidade: 2 }));
    expect(segunda.length).toBe(2);
    expect(await prismaTest.ofertaAgenda.count({ where: { conversationId: conv.id } })).toBe(1);
    const nova = await agendaService.ofertaDaConversa({ accountId: c.account.id, conversationId: conv.id, shadow: false });
    expect(nova?.horarios.map((h) => h.id)).toEqual(segunda.map((p) => p.id));

    // O <estado> calculado a partir dela: numerado, sem id.
    const estado = formatarEstado({ tz: TZ, agora: new Date(), oferta: lerOferta(nova, new Date()), pendente: null, marcadas: [], valorJaInformado: 'não se aplica' });
    expect(estado).toContain('fase: oferta');
    expect(estado).toMatch(/\n {2}1\. .+, Dr\. Carlos\n {2}2\. .+, Dr\. Carlos\n/);
    for (const p of segunda) expect(estado).not.toContain(p.id);
  });

  it('consulta sem horário livre não apaga a oferta anterior; a oferta de uma conversa não aparece em outra', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const outra = await c.conversa();
    const t = await turno(c, conv);
    const ofertados = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    // Fora da janela de 30 dias: nada livre (e não grava).
    await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(200) });
    const lida = await agendaService.ofertaDaConversa({ accountId: c.account.id, conversationId: conv.id, shadow: false });
    expect(lida?.horarios.map((h) => h.id)).toEqual(ofertados.map((o) => o.id));
    expect(await agendaService.ofertaDaConversa({ accountId: c.account.id, conversationId: outra.id, shadow: false })).toBeNull();
  });

  it('em sombra a oferta vive no calendário em memória da simulação, e nada vai ao banco', async () => {
    const c = await cenario();
    const chave = `sim:${randomUUID()}`;
    const t = await turno(c, null, { shadow: true, chaveDeSombra: chave });
    const ofertados = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    const lida = await agendaService.ofertaDaConversa({ accountId: c.account.id, conversationId: null, chaveDeSombra: chave, shadow: true });
    expect(lida?.horarios.map((h) => h.id)).toEqual(ofertados.map((o) => o.id));
    expect(await prismaTest.ofertaAgenda.count()).toBe(0);
    calendarioSombra.limpar(chave);
    expect(await agendaService.ofertaDaConversa({ accountId: c.account.id, conversationId: null, chaveDeSombra: chave, shadow: true })).toBeNull();
  });
});

describe('E2.2 — reservar(opcao=N)', () => {
  it('opcao=2 reserva o SEGUNDO horário da oferta, sem nova consulta e sem id; opcao=4 é recusada', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);
    const oferta = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    expect(oferta.length).toBe(3);

    expect(await t.chamar('reservar', { opcao: 4 })).toBe('NÃO reservei: a última oferta tem 3 opções; a opção 4 não está nela. Consulte os horários de novo.');
    expect(await reservasHeld(c)).toHaveLength(0);

    const saida = await t.chamar('reservar', { opcao: 2 });
    expect(saida).toMatch(/^Reservado por 5 min: /);
    expect(saida).toContain(oferta[1].rotulo);
    const [reserva] = await reservasHeld(c);
    expect(reserva.conversationId).toBe(conv.id);
    expect(formatInTimeZone(reserva.startTime, TZ, 'HH:mm')).toBe(oferta[1].rotulo.slice(-5));
  });

  it('oferta vencida: a recusa diz que venceu, e nada é reservado', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);
    await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) });
    await prismaTest.ofertaAgenda.update({ where: { conversationId: conv.id }, data: { validaAte: new Date(Date.now() - 60_000) } });
    expect(await t.chamar('reservar', { opcao: 1 })).toMatch(/^NÃO reservei: a última oferta tem 3 opções e venceu em \d\d\/\d\d \d\d:\d\d\. Consulte os horários de novo\.$/);
    expect(await reservasHeld(c)).toHaveLength(0);
  });

  it('agendar(opcao=N) marca o horário da oferta (sem a trava, é o atalho de antes por número)', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);
    const oferta = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    const marcou = await t.chamar('agendar', { opcao: 3 });
    expect(marcou).toContain(`Marcado: ${oferta[2].rotulo} com Dr. Carlos`);
    // Marcado: o segundo `agendar` (o "confirmo" do lead) devolve JÁ ESTÁ MARCADO e não cria nada.
    expect(await t.chamar('agendar')).toMatch(/^JÁ ESTÁ MARCADO: Consulta, /);
    expect(await prismaTest.calendarEvent.count({ where: { accountId: c.account.id, status: 'scheduled' } })).toBe(1);
    // O estado mostra a marcação.
    const marcadas = await agendaService.consultasMarcadas({ accountId: c.account.id, conversationId: conv.id, shadow: false });
    expect(formatarEstado({ tz: TZ, agora: new Date(), oferta: lerOferta(null, new Date()), pendente: null, marcadas, valorJaInformado: 'não se aplica' })).toMatch(
      /fase: agendado\n.*\nreserva_pendente: nenhuma\nagendamento: .+, Dr\. Carlos, Consulta \(marcado\)\n/s
    );
  });
});

describe('E2.6 — troca de horário com reserva pendente', () => {
  it('reservar A, consultar um período que não tem A, agendar sem id: recusa; reservar o novo e agendar marca o NOVO', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);

    const ofertaA = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    await t.chamar('reservar', { opcao: 1 });
    // O lead mudou de ideia: outra consulta, outro dia (A não está nela).
    const ofertaB = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(5) }));
    expect(ofertaB.map((o) => o.rotulo)).not.toContain(ofertaA[0].rotulo);

    const recusa = await t.chamar('agendar');
    expect(recusa).toBe(
      `NÃO marquei: a reserva pendente (${ofertaA[0].rotulo}) é anterior à última consulta. Reserve o horário novo ou confirme com o lead qual dos dois ele quer.`
    );
    expect(t.efeitos.agendou).toBeUndefined();
    expect(await prismaTest.calendarEvent.count({ where: { accountId: c.account.id, status: 'scheduled' } })).toBe(0);

    // A resposta certa: reservar(opcao=N) do horário novo, e então agendar.
    await t.chamar('reservar', { opcao: 2 });
    const marcou = await t.chamar('agendar');
    expect(marcou).toContain(`Marcado: ${ofertaB[1].rotulo}`);
    expect(t.efeitos.agendou).toMatchObject({ rotulo: ofertaB[1].rotulo });
  });

  it('a consulta nova que cobre o horário reservado volta a listá-lo (a reserva da conversa não o ocupa para ela): agendar sem id marca a reserva', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);
    const ofertaA = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    await t.chamar('reservar', { opcao: 2 });
    const nova = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    expect(nova.map((o) => o.rotulo)).toContain(ofertaA[1].rotulo);
    expect(await t.chamar('agendar')).toContain(`Marcado: ${ofertaA[1].rotulo}`);
  });

  it('item 5: a mensagem que mostra só as alternativas não tira a reserva da oferta — o "mantém" do lead marca a reserva', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);
    const lugar = { accountId: c.account.id, conversationId: conv.id, chaveDeSombra: null, shadow: false };
    const ofertaA = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    await t.chamar('reservar', { opcao: 2 });
    const antes = await agendaService.ofertaDaConversa(lugar);
    const nova = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    const consultada = (await agendaService.ofertaDaConversa(lugar))!;
    const outra = nova.find((o) => o.rotulo !== ofertaA[1].rotulo)!;

    const r = await agendaService.fecharOfertaDoTurno({ lugar, tz: TZ, antes, consultada }, `Tenho também ${outra.rotulo}. Prefere trocar?`, 'consultada');
    expect(r.leitura).toMatchObject({ tipo: 'incerto' });
    expect(await t.chamar('agendar')).toContain(`Marcado: ${ofertaA[1].rotulo}`);
  });

  it('sem consulta depois da reserva, nada muda (o caminho normal)', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);
    const oferta = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    await t.chamar('reservar', { opcao: 1 });
    expect(await t.chamar('agendar')).toContain(`Marcado: ${oferta[0].rotulo}`);
  });

  it('em sombra, a mesma regra pelo calendário em memória', async () => {
    const c = await cenario();
    const chave = `sim:${randomUUID()}`;
    const t = await turno(c, null, { shadow: true, chaveDeSombra: chave });
    const ofertaA = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    expect(await t.chamar('reservar', { opcao: 1 })).toContain('[simulação');
    const ofertaB = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(5) }));
    expect(await t.chamar('agendar')).toBe(
      `NÃO marquei: a reserva pendente (${ofertaA[0].rotulo}) é anterior à última consulta. Reserve o horário novo ou confirme com o lead qual dos dois ele quer.`
    );
    expect(await t.chamar('reservar', { opcao: 3 })).toContain(ofertaB[2].rotulo);
    expect(await t.chamar('agendar')).toContain(`Marcado: ${ofertaB[2].rotulo}`);
    expect(await prismaTest.calendarEvent.count()).toBe(0);
  });
});

describe('Item 5 (spec 16/12) — o fim do turno: fica a oferta que o lead viu, com troca condicional', () => {
  const espera = () => new Promise((r) => setTimeout(r, 5));

  it('banco: sem horário na mensagem volta a de antes; o toque (modo "antes") fica só com o horário citado; outro turno no meio-tempo vence', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);
    const lugar = { accountId: c.account.id, conversationId: conv.id, chaveDeSombra: null, shadow: false };
    await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) });
    const antes = await agendaService.ofertaDaConversa(lugar);
    await espera();
    const segunda = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(5) }));
    const consultada = (await agendaService.ofertaDaConversa(lugar))!;
    expect(consultada.consultadoEm.getTime()).not.toBe(antes!.consultadoEm.getTime());
    const doTurno = { lugar, tz: TZ, antes, consultada };

    const semHorario = await agendaService.fecharOfertaDoTurno(doTurno, 'O que você gostaria de melhorar no seu sorriso?', 'consultada');
    expect(semHorario).toMatchObject({ leitura: { tipo: 'sem_horario' }, trocou: true });
    // A de antes volta como era: mesma consulta, mesmos números, mesma validade.
    expect(await agendaService.ofertaDaConversa(lugar)).toEqual(antes);

    const toque = await agendaService.fecharOfertaDoTurno(doTurno, `Tenho ${segunda[1].rotulo}. Pode ser?`, 'antes');
    expect(toque).toMatchObject({ leitura: { tipo: 'vistos' }, trocou: true });
    const vista = await agendaService.ofertaDaConversa(lugar);
    expect(vista?.horarios.map((h) => [h.n, h.id])).toEqual([[1, segunda[1].id]]);
    expect(vista?.consultadoEm).toEqual(consultada.consultadoEm);
    expect(vista?.validaAte).toEqual(consultada.validaAte);

    // Quem esperava a de antes perde para a que está gravada agora — nada muda.
    expect(await agendaService.trocarOfertaSe({ lugar, esperado: antes!.consultadoEm, nova: null })).toBe(false);
    expect((await agendaService.ofertaDaConversa(lugar))?.horarios.map((h) => h.id)).toEqual([segunda[1].id]);
    expect(await prismaTest.ofertaAgenda.count({ where: { conversationId: conv.id } })).toBe(1);
  });

  it('banco: a primeira consulta da conversa sem horário na mensagem apaga a oferta; criar onde já existe não troca', async () => {
    const c = await cenario();
    const conv = await c.conversa();
    const t = await turno(c, conv);
    const lugar = { accountId: c.account.id, conversationId: conv.id, chaveDeSombra: null, shadow: false };
    await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) });
    const consultada = (await agendaService.ofertaDaConversa(lugar))!;

    const r = await agendaService.fecharOfertaDoTurno({ lugar, tz: TZ, antes: null, consultada }, 'Posso ajudar em algo mais?', 'consultada');
    expect(r.trocou).toBe(true);
    expect(await agendaService.ofertaDaConversa(lugar)).toBeNull();

    expect(await agendaService.trocarOfertaSe({ lugar, esperado: null, nova: consultada })).toBe(true);
    expect(await agendaService.trocarOfertaSe({ lugar, esperado: null, nova: consultada })).toBe(false);
    // A oferta de uma conta nunca é trocada por outra conta.
    expect(await agendaService.trocarOfertaSe({ lugar: { ...lugar, accountId: randomUUID() }, esperado: consultada.consultadoEm, nova: null })).toBe(false);
    expect(await agendaService.ofertaDaConversa(lugar)).toEqual(consultada);
  });

  it('sombra: a mesma troca condicional no calendário da simulação, e nada vai ao banco', async () => {
    const c = await cenario();
    const chave = `sim:${randomUUID()}`;
    const t = await turno(c, null, { shadow: true, chaveDeSombra: chave });
    const lugar = { accountId: c.account.id, conversationId: null, chaveDeSombra: chave, shadow: true };
    const ofertados = linhas(await t.chamar('consultar_horarios', { servico: 'Consulta', dia: diaDaquiA(3) }));
    const consultada = (await agendaService.ofertaDaConversa(lugar))!;

    const r = await agendaService.fecharOfertaDoTurno(
      { lugar, tz: TZ, antes: null, consultada },
      `Posso ${ofertados[2].rotulo} ou ${ofertados[0].rotulo}?`,
      'consultada'
    );
    expect(r.leitura.tipo).toBe('vistos');
    expect((await agendaService.ofertaDaConversa(lugar))?.horarios.map((h) => [h.n, h.id])).toEqual([
      [1, ofertados[2].id],
      [2, ofertados[0].id],
    ]);
    expect(await agendaService.trocarOfertaSe({ lugar, esperado: new Date(0), nova: null })).toBe(false);
    expect(await prismaTest.ofertaAgenda.count()).toBe(0);
  });
});
