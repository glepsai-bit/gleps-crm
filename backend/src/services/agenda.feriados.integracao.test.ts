/**
 * Correções de 17/12 (teste de 10 conversas da Lia, conta Dr Natiele), pela camada que o MODELO usa
 * (`executarFerramentaDeAgenda`), contra o Postgres de teste. Relógio fixo: quinta, 17/12/2026, 14:00.
 *
 *   item 1 — "amanhã às 9h30" devolve 09:30, 09:00 e 10:00 (o pedido é a opção 1); ocupado, a linha
 *            "09:30 não está livre em 18/12.";
 *   item 2 — "dia 25/12 de manhã" devolve opções em 28/12 e "dia 01/01" em 04/01/2027, com a linha do
 *            feriado; bloqueio do spec fecha o dia; reservar recusa horário em dia fechado;
 *   item 4 — as ferramentas mostram `nomeExibicao` ("Dra. Natiele"), nunca o nome do usuário; `remarcar`
 *            aceita `opcao`.
 *
 * Só o Google é mockado (profissional sem Google); banco e regras são reais.
 */

import { describe, it, expect, vi } from 'vitest';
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
import { codificarHorario } from './agenda/horario-id';
import { instanteNoFuso } from './agenda/horarios';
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

const TZ = 'America/Sao_Paulo';
const AGORA = new Date('2026-12-17T14:00:00-03:00'); // quinta
const UTIL = [
  { inicio: '08:00', fim: '12:00' },
  { inicio: '13:00', fim: '18:00' },
];

/** Profissional com nome de usuário "Nattielle diniz silva" e `nomeExibicao` "Dra. Natiele". */
async function cenario(opcoes: { todosOsDias?: boolean } = {}) {
  const account = await comRetry(() => prismaTest.account.create({ data: { nome: 'Dr Natiele', timezone: TZ } }));
  const prof = await comRetry(() =>
    prismaTest.user.create({
      data: {
        accountId: account.id,
        nome: 'Nattielle diniz silva',
        email: `natiele-${randomUUID().slice(0, 8)}@t.com`,
        passwordHash: bcrypt.hashSync('x', 4),
        role: 'admin',
        status: 'active',
        permissions: [],
      },
    })
  );
  const dias = opcoes.todosOsDias ? ['0', '1', '2', '3', '4', '5', '6'] : ['1', '2', '3', '4', '5'];
  await comRetry(() =>
    prismaTest.agendaProfissional.create({
      data: {
        accountId: account.id,
        userId: prof.id,
        ativo: true,
        nomeExibicao: 'Dra. Natiele',
        horarios: Object.fromEntries(dias.map((d) => [d, UTIL])),
      },
    })
  );
  await comRetry(() =>
    prismaTest.agendaConfiguracao.create({
      data: { accountId: account.id, antecedenciaMinimaMinutos: 120, janelaMaximaDias: 60, passoMinutos: 30, holdMinutos: 5, etapaAoAgendar: null },
    })
  );
  const produto = await comRetry(() =>
    prismaTest.product.create({ data: { accountId: account.id, nome: 'Consulta', valorPadrao: 0, duracaoMinutos: 30, ativo: true } })
  );
  const inbox = await comRetry(() => prismaTest.inbox.create({ data: { accountId: account.id, name: 'WhatsApp', channelType: 'whatsapp', active: true } }));
  const contato = await comRetry(() => prismaTest.contact.create({ data: { accountId: account.id, nome: 'Ana', telefone: '+5511999990000' } }));
  const conversa = await comRetry(() =>
    prismaTest.conversation.create({ data: { accountId: account.id, inboxId: inbox.id, contactId: contato.id, status: 'open' } })
  );
  return { account, prof, produto, contato, conversa };
}
type Cenario = Awaited<ReturnType<typeof cenario>>;

async function ferramentas(c: Cenario, extra: Partial<AgendaDoAgente> = {}, agora: Date | undefined = AGORA) {
  const agenda: AgendaDoAgente = { ativo: true, profissionalIds: [c.prof.id], produtoIds: [c.produto.id], ...extra };
  const { tools, catalogo } = await definicoesDasFerramentasDeAgenda(c.account.id, agenda);
  const chamar = (nome: string, args: Record<string, unknown> = {}) =>
    executarFerramentaDeAgenda(
      nome,
      args,
      { accountId: c.account.id, contactId: c.contato.id, conversationId: c.conversa.id, shadow: false, efeitos: {}, ...(agora ? { agora } : {}) },
      agenda,
      catalogo
    );
  return { chamar, tools, agenda };
}

const opcoes = (saida: string) =>
  saida
    .split('\n')
    .filter((l) => /^\d+\. /.test(l))
    .map((l) => /(\d{2}\/\d{2}) às (\d{2}:\d{2})/.exec(l)!.slice(1).join(' '));

describe('item 1 — hora pedida', () => {
  it('"amanhã às 9h30" livre: 09:30 é a opção 1, depois 09:00 e 10:00', async () => {
    const c = await cenario();
    const { chamar } = await ferramentas(c);
    const saida = await chamar('consultar_horarios', { servico: 'Consulta', quando: 'amanhã às 9h30' });
    expect(opcoes(saida)).toEqual(['18/12 09:30', '18/12 09:00', '18/12 10:00']);
    expect(saida).not.toMatch(/não está livre/);
  });

  it('ocupado: a linha "09:30 não está livre em 18/12." e as mais próximas', async () => {
    const c = await cenario();
    const inicio = new Date('2026-12-18T09:30:00-03:00');
    await prismaTest.calendarEvent.create({
      data: {
        accountId: c.account.id,
        title: 'Outra pessoa',
        startTime: inicio,
        endTime: new Date(inicio.getTime() + 30 * 60_000),
        type: 'appointment',
        source: 'crm',
        status: 'scheduled',
        profissionalUserId: c.prof.id,
        productId: c.produto.id,
      },
    });
    const { chamar } = await ferramentas(c);
    const saida = await chamar('consultar_horarios', { servico: 'Consulta', quando: 'amanhã às 9h30' });
    expect(saida).toContain('09:30 não está livre em 18/12.');
    expect(opcoes(saida)).toEqual(['18/12 09:00', '18/12 10:00', '18/12 08:30']);
  });

  it('o fuso America/Sao_Paulo em dezembro é UTC−3 (sem horário de verão)', () => {
    expect(formatInTimeZone(new Date('2026-12-18T12:30:00Z'), TZ, 'HH:mm xxx')).toBe('09:30 -03:00');
  });
});

describe('item 2 — feriados e bloqueios', () => {
  it('"dia 25/12 de manhã": a linha do Natal e opções em 28/12', async () => {
    const c = await cenario();
    const { chamar } = await ferramentas(c);
    const saida = await chamar('consultar_horarios', { servico: 'Consulta', quando: 'dia 25/12 de manhã' });
    expect(saida.split('\n')[0]).toBe('25/12 não tem atendimento (feriado: Natal).');
    const vistas = opcoes(saida);
    expect(vistas.length).toBeGreaterThan(0);
    for (const v of vistas) expect(v).toMatch(/^28\/12 (0\d|1[01]):/);
  });

  it('"dia 01/01": a linha do feriado e opções em 04/01/2027', async () => {
    const c = await cenario();
    const { chamar } = await ferramentas(c);
    const saida = await chamar('consultar_horarios', { servico: 'Consulta', quando: 'dia 01/01' });
    expect(saida.split('\n')[0]).toBe('01/01 não tem atendimento (feriado: Confraternização Universal).');
    const vistas = opcoes(saida);
    expect(vistas.length).toBeGreaterThan(0);
    for (const v of vistas) expect(v.startsWith('04/01')).toBe(true);
  });

  it('sem dia pedido, a consulta pula o feriado (25/12 nunca aparece)', async () => {
    const c = await cenario({ todosOsDias: true });
    const { chamar } = await ferramentas(c, {}, new Date('2026-12-24T14:00:00-03:00'));
    const saida = await chamar('consultar_horarios', { servico: 'Consulta', quantidade: 3 });
    expect(saida).not.toMatch(/25\/12/);
    expect(opcoes(saida).length).toBeGreaterThan(0);
  });

  it('feriadosNacionais: false devolve o Natal; bloqueio fecha o dia com o motivo', async () => {
    const c = await cenario({ todosOsDias: true });
    const aberto = await ferramentas(c, { feriadosNacionais: false });
    const natal = await aberto.chamar('consultar_horarios', { servico: 'Consulta', quando: 'dia 25/12 de manhã' });
    expect(opcoes(natal)[0]).toMatch(/^25\/12/);

    const recesso = await ferramentas(c, { bloqueios: [{ inicio: '2026-12-21', fim: '2026-12-23', motivo: 'recesso' }] });
    const saida = await recesso.chamar('consultar_horarios', { servico: 'Consulta', quando: 'dia 22/12 às 10h' });
    expect(saida.split('\n')[0]).toBe('22/12 não tem atendimento (recesso).');
    for (const v of opcoes(saida)) expect(v.startsWith('24/12')).toBe(true);
  });

  it('reservar recusa horário em dia fechado (bloqueio), mesmo com id válido', async () => {
    const c = await cenario({ todosOsDias: true });
    const dia = formatInTimeZone(new Date(Date.now() + 5 * 24 * 3600_000), TZ, 'yyyy-MM-dd');
    const inicio = instanteNoFuso(dia, 10 * 60, TZ);
    const id = codificarHorario({ profissionalId: c.prof.id, produtoId: c.produto.id, inicio }, { accountId: c.account.id, conversa: c.conversa.id });
    const r = await agendaService.reservar({
      accountId: c.account.id,
      agenda: { profissionalIds: [c.prof.id], produtoIds: [c.produto.id], feriadosNacionais: false, bloqueios: [{ inicio: dia, fim: dia, motivo: 'feriado municipal' }] },
      horarioId: id,
      contactId: c.contato.id,
      conversationId: c.conversa.id,
      shadow: false,
    });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.motivo).toBe(`${dia.slice(8, 10)}/${dia.slice(5, 7)} não tem atendimento (feriado municipal)`);
    // Sem o bloqueio, o mesmo id reserva.
    const livre = await agendaService.reservar({
      accountId: c.account.id,
      agenda: { profissionalIds: [c.prof.id], produtoIds: [c.produto.id], feriadosNacionais: false },
      horarioId: id,
      contactId: c.contato.id,
      conversationId: c.conversa.id,
      shadow: false,
    });
    expect(livre.ok).toBe(true);
  });
});

describe('item 4 — nome de exibição e remarcar com opcao', () => {
  it('as ferramentas mostram "Dra. Natiele" e nunca o nome do usuário', async () => {
    const c = await cenario();
    const { chamar, tools } = await ferramentas(c);
    expect(JSON.stringify(tools)).toContain('Dra. Natiele');
    expect(JSON.stringify(tools)).not.toContain('Nattielle');
    const saida = await chamar('consultar_horarios', { servico: 'Consulta', quando: 'amanhã às 9h30' });
    expect(saida).toContain('com Dra. Natiele');
    expect(saida).not.toContain('Nattielle');
  });

  it('remarcar(opcao=N) move a consulta para o horário N da oferta; reservar, agendar e minha_reuniao falam "Dra. Natiele"', async () => {
    const c = await cenario({ todosOsDias: true });
    // Relógio real: reservar/agendar conferem o horário com o relógio do serviço.
    const { chamar } = await ferramentas(c, { feriadosNacionais: false }, undefined);
    const d1 = formatInTimeZone(new Date(Date.now() + 3 * 24 * 3600_000), TZ, 'yyyy-MM-dd');
    const d2 = formatInTimeZone(new Date(Date.now() + 4 * 24 * 3600_000), TZ, 'yyyy-MM-dd');
    await chamar('consultar_horarios', { servico: 'Consulta', dia: d1, horario_desejado: '10:00' });
    expect(await chamar('reservar', { opcao: 1 })).toContain('com Dra. Natiele');
    expect(await chamar('agendar', {})).toContain('com Dra. Natiele');
    expect(await chamar('minha_reuniao')).toContain('com Dra. Natiele');

    const nova = await chamar('consultar_horarios', { servico: 'Consulta', dia: d2, horario_desejado: '15:00' });
    expect(opcoes(nova)[0]).toBe(`${d2.slice(8, 10)}/${d2.slice(5, 7)} 15:00`);
    const r = await chamar('remarcar', { opcao: 1 });
    expect(r).toMatch(/^Remarcado: de .* para .*15:00 com Dra\. Natiele\.$/);
    expect(await chamar('remarcar', { opcao: 9 })).toMatch(/^NÃO remarquei/);
  });
});
