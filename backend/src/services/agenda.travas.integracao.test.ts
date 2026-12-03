/**
 * 02/12 — AS TRAVAS DA AGENDA, contra o Postgres de teste e pela camada que o
 * MODELO usa (`executarFerramentaDeAgenda`): o que cada chamada devolve como
 * texto e o que fica (ou não fica) gravado.
 *
 * Um teste por critério de aceite do pedido da medição de 26/11–02/12:
 *   A — id com o horário alterado é recusado mesmo com o horário alterado livre;
 *   B — com `agenda.exigirReserva`: `agendar {id}` sem reserva pendente é
 *       recusado; `agendar` com reserva mas sem o valor em mensagem do agente
 *       também;
 *   C — a segunda chamada de `agendar` na mesma conversa devolve "JÁ ESTÁ
 *       MARCADO" e não cria reunião;
 *       (revisão) agente de DOIS serviços: a trava é por serviço, e `agendar`
 *       sem alvo responde com as duas saídas; `remarcar` muda a consulta do
 *       serviço do horário novo e, com `exigirReserva`, não troca de serviço;
 *   F.1 — em sombra, o ciclo inteiro (reservar → agendar → minha_reuniao →
 *       remarcar → cancelar) enxerga a reunião do calendário em memória.
 *
 * Só o Google é mockado (profissional sem Google); banco e regras são reais.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcryptjs';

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
import { calendarioSombra } from './agenda/sombra';
import { definicoesDasFerramentasDeAgenda, executarFerramentaDeAgenda, type AgendaDoAgente } from './agenda/ferramentas';

/** Dois PrismaClient e o TRUNCATE entre casos: mesma defesa dos outros testes de integração. */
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

async function cenario() {
  const account = await comRetry(() => prismaTest.account.create({ data: { nome: 'Clínica', timezone: 'America/Sao_Paulo' } }));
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
        // Todos os dias: o teste não pode depender de que dia é hoje.
        horarios: { '0': EXPEDIENTE, '1': EXPEDIENTE, '2': EXPEDIENTE, '3': EXPEDIENTE, '4': EXPEDIENTE, '5': EXPEDIENTE, '6': EXPEDIENTE },
      },
    })
  );
  await comRetry(() =>
    prismaTest.agendaConfiguracao.create({
      data: { accountId: account.id, antecedenciaMinimaMinutos: 120, janelaMaximaDias: 30, passoMinutos: 30, holdMinutos: 5, etapaAoAgendar: 'agendado' },
    })
  );
  // A consulta TEM valor (R$ 250,00) — é o que a trava do valor confere.
  const produto = await comRetry(() =>
    prismaTest.product.create({ data: { accountId: account.id, nome: 'Consulta', valorPadrao: 250, duracaoMinutos: 30, ativo: true } })
  );
  const inbox = await comRetry(() => prismaTest.inbox.create({ data: { accountId: account.id, name: 'WhatsApp', channelType: 'whatsapp', active: true } }));
  const contato = await comRetry(() => prismaTest.contact.create({ data: { accountId: account.id, nome: 'Ana', telefone: '+5511999990000' } }));
  const novaConversa = () =>
    comRetry(() => prismaTest.conversation.create({ data: { accountId: account.id, inboxId: inbox.id, contactId: contato.id, status: 'open' } }));

  return { account, prof, produto, contato, novaConversa };
}
type Cenario = Awaited<ReturnType<typeof cenario>>;

/** Um segundo serviço da mesma clínica, com outro valor — para os casos de agente que marca mais de um. */
const servicoDeLimpeza = (c: Cenario) =>
  comRetry(() => prismaTest.product.create({ data: { accountId: c.account.id, nome: 'Limpeza', valorPadrao: 180, duracaoMinutos: 30, ativo: true } }));

/**
 * Um TURNO do agente nesta conversa: as ferramentas como o modelo as chama, e
 * a bolsa de efeitos que o fluxo lê (`agendou` é o que move o lead de etapa).
 */
async function turno(
  c: Cenario,
  conversa: { id: string } | null,
  opcoes: { exigirReserva?: boolean; shadow?: boolean; chaveDeSombra?: string | null; produtoIds?: string[] } = {}
) {
  const agenda: AgendaDoAgente = {
    ativo: true,
    profissionalIds: [c.prof.id],
    // Por padrão o agente marca UM serviço (a Consulta), como a Sofia medida.
    produtoIds: opcoes.produtoIds ?? [c.produto.id],
    ...(opcoes.exigirReserva ? { exigirReserva: true } : {}),
  };
  const { tools, catalogo } = await definicoesDasFerramentasDeAgenda(c.account.id, agenda);
  const efeitos: Record<string, unknown> = {};
  const chamar = (nome: string, args: Record<string, unknown> = {}) =>
    executarFerramentaDeAgenda(
      nome,
      args,
      {
        accountId: c.account.id,
        // A simulação do provisionamento não tem contato nem conversa: só a chave.
        contactId: conversa ? c.contato.id : null,
        conversationId: conversa?.id ?? null,
        shadow: opcoes.shadow === true,
        chaveDeSombra: opcoes.chaveDeSombra ?? null,
        efeitos,
      },
      agenda,
      catalogo
    );
  return { chamar, efeitos, tools, agenda };
}

/** As ofertas como o modelo as lê no resultado de `consultar_horarios`. */
function lerOfertas(saida: string): { id: string; rotulo: string; profissional: string }[] {
  return [...saida.matchAll(/^- id (\S+) \| (.+?) \| com (.+)$/gm)].map((m) => ({ id: m[1], rotulo: m[2], profissional: m[3] }));
}

const eventos = (c: Cenario, status?: 'held' | 'scheduled' | 'cancelled') =>
  prismaTest.calendarEvent.count({ where: { accountId: c.account.id, ...(status ? { status } : {}) } });

/** Uma mensagem na conversa, com hora escolhida — a trava do valor compara com a hora da reserva. */
const mensagem = (
  conversationId: string,
  senderType: 'ai_bot' | 'agent' | 'customer',
  content: string,
  createdAt: Date,
  extra: { isPrivate?: boolean; status?: string } = {}
) => comRetry(() => prismaTest.message.create({ data: { conversationId, senderType, content, createdAt, ...extra } }));

const JA_MARCADO = (rotulo: string, servico = 'Consulta') =>
  `JÁ ESTÁ MARCADO: ${rotulo} com Dr. Carlos (${servico}). Não marque de novo; confirme ao lead o dia e a hora. Se o lead quer MUDAR o horário desta consulta, use remarcar.`;
/** `agendar` sem alvo em agente de mais de um serviço: a mesma resposta, com a saída para o outro serviço. */
const JA_MARCADO_SEM_ALVO = (rotulo: string, servico = 'Consulta') =>
  `${JA_MARCADO(rotulo, servico)} Se ele quer marcar OUTRO SERVIÇO, consulte os horários desse serviço e chame reservar.`;
const ID_DESCONHECIDO = 'NÃO reservei: esse id não veio da última consulta. Consulte os horários de novo e use o id exatamente como veio.';
const SEM_RESERVA = 'NÃO marquei: reserve o horário e confirme com o lead antes de marcar. Não diga ao lead que está marcado.';
const SEM_VALOR =
  'NÃO marquei: informe o valor ao lead e peça a confirmação antes de marcar. ' +
  'O valor de Consulta é R$ 250,00 — escreva assim, em reais. ' +
  'A reserva continua guardada; não diga ao lead que está marcado.';

beforeEach(() => calendarioSombra.__limparTudo());

describe('A — id de horário só vale se foi oferecido nesta conversa', () => {
  it('id com o horário ALTERADO é recusado mesmo com o horário alterado livre; o id como veio, reserva', async () => {
    const c = await cenario();
    const conversa = await c.novaConversa();
    const t = await turno(c, conversa);

    const ofertas = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    expect(ofertas.length).toBeGreaterThanOrEqual(2);
    // Opaco e curto: nada de base64 com a hora dentro.
    for (const o of ofertas) expect(o.id).toMatch(/^[a-z2-7]{20}$/);

    // Os mesmos horários, com a hora de cada um (o texto da ferramenta só traz o rótulo).
    const { horarios } = await agendaService.consultarHorarios({
      accountId: c.account.id,
      agenda: t.agenda,
      produtoId: c.produto.id,
      conversationId: conversa.id,
    });
    expect(horarios.map((h) => h.id)).toEqual(ofertas.map((o) => o.id));
    const [oferecido, outroLivre] = horarios;

    // 1. O que foi medido: o modelo reescreve o id para "a hora certa". No
    //    formato antigo (legível), o id alterado descrevia OUTRO horário livre
    //    e a plataforma reservava esse outro.
    const antigoAlterado = Buffer.from(`${c.prof.id}|${c.produto.id}|${outroLivre.inicio.toISOString()}`, 'utf8').toString('base64url');
    expect(await t.chamar('reservar', { horario_id: antigoAlterado })).toBe(ID_DESCONHECIDO);

    // 2. O id entregue, com um caractere trocado.
    const trocado = oferecido.id.slice(0, 7) + (oferecido.id[7] === 'q' ? 'r' : 'q') + oferecido.id.slice(8);
    expect(await t.chamar('reservar', { horario_id: trocado })).toBe(ID_DESCONHECIDO);

    // 3. O id que OUTRA conversa receberia para o outro horário livre: válido lá, não aqui.
    const deOutraConversa = codificarHorario(
      { profissionalId: c.prof.id, produtoId: c.produto.id, inicio: outroLivre.inicio },
      { accountId: c.account.id, conversa: (await c.novaConversa()).id }
    );
    expect(await t.chamar('reservar', { horario_id: deOutraConversa })).toBe(ID_DESCONHECIDO);

    // `agendar` com id alterado também não marca.
    const agendou = await t.chamar('agendar', { id: deOutraConversa });
    expect(agendou).toMatch(/^NÃO marquei: Não reconheci esse horário/);
    expect(t.efeitos.agendou).toBeUndefined();

    // Nada foi gravado em nenhuma das tentativas.
    expect(await eventos(c)).toBe(0);

    // Controle: o horário "alterado" estava mesmo LIVRE — com o id que a
    // consulta entregou a esta conversa, ele reserva.
    const reservou = await t.chamar('reservar', { horario_id: outroLivre.id });
    expect(reservou).toMatch(/^Reservado por 5 min: /);
    expect(reservou).toContain(`${outroLivre.rotulo} com Dr. Carlos (Consulta)`);
    expect(await eventos(c, 'held')).toBe(1);
  });
});

describe('B — trava para marcar (agenda.exigirReserva)', () => {
  it('agendar {id} SEM reserva pendente é recusado e nada é marcado — sem o campo, o mesmo id marca direto', async () => {
    const c = await cenario();
    const conversa = await c.novaConversa();
    const t = await turno(c, conversa, { exigirReserva: true });

    // Os três textos deixam de citar o atalho; a oferta manda reservar o horário já apontado.
    const consulta = await t.chamar('consultar_horarios', { servico: 'Consulta' });
    expect(consulta).toContain(
      'Se o lead já apontou um horário (o primeiro, o mais cedo, uma hora exata), reserve esse sem listar opções. Senão, ofereça até 3. Se o lead escolher um, chame reservar com o id:'
    );
    expect(consulta).not.toContain('agendar com o id direto');
    const agendar = t.tools.find((x) => x.name === 'agendar')!;
    expect(agendar.description).not.toContain('numa chamada só');
    expect(agendar.parameters).toEqual({ type: 'object', properties: {} });

    // O id é bom, o horário está livre, o lead disse "sim" — e mesmo assim não marca sem reservar.
    const [oferta] = lerOfertas(consulta);
    expect(await t.chamar('agendar', { id: oferta.id })).toBe(SEM_RESERVA);
    expect(await t.chamar('agendar')).toBe(SEM_RESERVA);
    expect(t.efeitos.agendou).toBeUndefined();
    expect(await eventos(c)).toBe(0);

    // Controle: sem o campo, é o atalho de sempre.
    const semTrava = await turno(c, conversa);
    expect(await semTrava.chamar('consultar_horarios', { servico: 'Consulta' })).toContain('se ele já disser "sim" a um deles, chame agendar com o id direto');
    expect(await semTrava.chamar('agendar', { id: oferta.id })).toMatch(/^Marcado: /);
    expect(await eventos(c, 'scheduled')).toBe(1);
  });

  it('agendar COM reserva mas sem o valor em mensagem do agente depois da reserva é recusado; informado o valor, marca', async () => {
    const c = await cenario();
    const conversa = await c.novaConversa();
    const t = await turno(c, conversa, { exigirReserva: true });

    const [oferta] = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    // A reserva já diz ao modelo qual valor informar, escrito como a conferência reconhece.
    const reservou = await t.chamar('reservar', { horario_id: oferta.id });
    expect(reservou).toMatch(/^Reservado por 5 min: /);
    expect(reservou).toContain('Diga ao lead o valor (R$ 250,00) e pergunte se confirma. A reserva fica guardada nesta conversa: quando ele confirmar, chame agendar.');

    const reserva = await prismaTest.calendarEvent.findFirstOrThrow({ where: { accountId: c.account.id, status: 'held' } });
    const depois = (segundos: number) => new Date(reserva.createdAt.getTime() + segundos * 1000);

    // Nada disto é "o agente informou o valor depois de reservar":
    await mensagem(conversa.id, 'ai_bot', 'A consulta é R$ 250,00. Quer ver os horários?', depois(-60)); // antes da reserva
    await mensagem(conversa.id, 'ai_bot', `Reservei ${oferta.rotulo} com o Dr. Carlos. Posso confirmar?`, depois(1)); // sem o valor
    await mensagem(conversa.id, 'customer', 'são R$ 250,00, né? pode confirmar', depois(2)); // quem disse foi o lead
    await mensagem(conversa.id, 'agent', 'nota: cobrar R$ 250,00 na recepção', depois(3), { isPrivate: true }); // nota interna
    await mensagem(conversa.id, 'ai_bot', 'A consulta é R$ 250,00.', depois(4), { status: 'failed' }); // não saiu
    await mensagem(conversa.id, 'ai_bot', 'O retorno custa R$ 120,00.', depois(5)); // outro valor

    expect(await t.chamar('agendar')).toBe(SEM_VALOR);
    expect(t.efeitos.agendou).toBeUndefined();
    expect(await eventos(c, 'scheduled')).toBe(0);
    // A reserva continua de pé para o "sim" de verdade.
    expect(await eventos(c, 'held')).toBe(1);

    // O agente informa o valor e pede a confirmação; o lead confirma.
    await mensagem(conversa.id, 'ai_bot', 'A consulta é R$ 250,00, paga no dia. Posso confirmar?', depois(6));
    const marcou = await t.chamar('agendar');
    expect(marcou).toMatch(/^Marcado: /);
    expect(marcou).toContain(`${oferta.rotulo} com Dr. Carlos — Consulta`);
    expect(t.efeitos.agendou).toMatchObject({ eventoId: reserva.id, rotulo: oferta.rotulo });
    expect(await eventos(c, 'scheduled')).toBe(1);
    expect(await eventos(c, 'held')).toBe(0);
  });

  it('quem trocou de horário depois de ouvir o valor não precisa ouvir de novo; serviço sem valor marca só com a reserva', async () => {
    const c = await cenario();
    const conversa = await c.novaConversa();
    const t = await turno(c, conversa, { exigirReserva: true });
    const ofertas = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));

    // Reservou o primeiro há 10 min, ouviu o valor há 5, e agora pediu outro horário.
    await t.chamar('reservar', { horario_id: ofertas[0].id });
    const primeira = await prismaTest.calendarEvent.findFirstOrThrow({ where: { accountId: c.account.id, status: 'held' } });
    const ha = (minutos: number) => new Date(Date.now() - minutos * 60_000);
    await prismaTest.calendarEvent.update({ where: { id: primeira.id }, data: { createdAt: ha(10) } });
    await mensagem(conversa.id, 'ai_bot', 'Reservei. A consulta é R$ 250,00. Posso confirmar?', ha(5));

    expect(await t.chamar('reservar', { horario_id: ofertas[1].id })).toMatch(/^Reservado por 5 min: /);
    expect((await prismaTest.calendarEvent.findUniqueOrThrow({ where: { id: primeira.id } })).status).toBe('cancelled');

    // Nenhuma mensagem depois da SEGUNDA reserva — e marca, porque o valor foi dito depois da primeira.
    const marcou = await t.chamar('agendar');
    expect(marcou).toMatch(/^Marcado: /);
    expect(marcou).toContain(ofertas[1].rotulo);

    // Outra conversa, serviço gratuito: a reserva basta.
    await prismaTest.product.update({ where: { id: c.produto.id }, data: { valorPadrao: 0 } });
    const outra = await c.novaConversa();
    const t2 = await turno(c, outra, { exigirReserva: true });
    const [livre] = lerOfertas(await t2.chamar('consultar_horarios', { servico: 'Consulta' }));
    const semValor = await t2.chamar('reservar', { horario_id: livre.id });
    expect(semValor).toContain('Pergunte ao lead se confirma. A reserva fica guardada nesta conversa: quando ele confirmar, chame agendar.');
    expect(semValor).not.toContain('R$');
    expect(await t2.chamar('agendar')).toMatch(/^Marcado: /);
  });
});

describe('C — estado depois de marcar', () => {
  it('a segunda chamada de agendar na mesma conversa devolve JÁ ESTÁ MARCADO e não cria reunião', async () => {
    const c = await cenario();
    const conversa = await c.novaConversa();

    // Turnos 1 e 2: consulta, reserva, "sim", marca.
    const t1 = await turno(c, conversa);
    const [oferta] = lerOfertas(await t1.chamar('consultar_horarios', { servico: 'Consulta' }));
    await t1.chamar('reservar', { horario_id: oferta.id });
    expect(await t1.chamar('agendar')).toMatch(/^Marcado: /);
    expect(t1.efeitos.agendou).toBeDefined();
    const marcada = await prismaTest.calendarEvent.findFirstOrThrow({ where: { accountId: c.account.id, status: 'scheduled' } });

    // O estado que o bloco AGORA passa a mostrar.
    const estado = await agendaService.consultasMarcadas({ accountId: c.account.id, conversationId: conversa.id, shadow: false });
    expect(estado).toMatchObject([{ eventoId: marcada.id, rotulo: oferta.rotulo, profissional: 'Dr. Carlos', servico: 'Consulta', produtoId: c.produto.id }]);

    // Turno 3: o lead escreve "confirmo sim" e o agente chama agendar de novo.
    const t3 = await turno(c, conversa);
    expect(await t3.chamar('agendar')).toBe(JA_MARCADO(oferta.rotulo));

    // A sequência medida: depois da recusa ele consultava e marcava/reservava pelo id.
    const novas = lerOfertas(await t3.chamar('consultar_horarios', { servico: 'Consulta' }));
    expect(novas.length).toBeGreaterThan(0);
    // (o horário da própria consulta não volta: em produção ele está ocupado)
    expect(novas.map((o) => o.rotulo)).not.toContain(oferta.rotulo);
    expect(await t3.chamar('agendar', { id: novas[0].id })).toBe(JA_MARCADO(oferta.rotulo));
    expect(await t3.chamar('reservar', { horario_id: novas[0].id })).toBe(JA_MARCADO(oferta.rotulo));

    // Nenhuma reunião nova, nenhuma reserva nova, e o fluxo não vê `agendou` de novo.
    expect(t3.efeitos.agendou).toBeUndefined();
    const todos = await prismaTest.calendarEvent.findMany({ where: { accountId: c.account.id } });
    expect(todos.map((e) => ({ id: e.id, status: e.status }))).toEqual([{ id: marcada.id, status: 'scheduled' }]);

    // Outra conversa (outro lead) não é afetada.
    const outra = await c.novaConversa();
    const tOutra = await turno(c, outra);
    expect(await agendaService.consultasMarcadas({ accountId: c.account.id, conversationId: outra.id, shadow: false })).toEqual([]);
    const [paraOutra] = lerOfertas(await tOutra.chamar('consultar_horarios', { servico: 'Consulta' }));
    expect(await tOutra.chamar('reservar', { horario_id: paraOutra.id })).toMatch(/^Reservado/);
  });

  it('mudar de horário é com remarcar; cancelada (ou passada) a consulta, a conversa volta a poder marcar', async () => {
    const c = await cenario();
    const conversa = await c.novaConversa();
    const t = await turno(c, conversa);
    const [oferta] = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    expect(await t.chamar('agendar', { id: oferta.id })).toMatch(/^Marcado: /);

    const novas = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    const remarcou = await t.chamar('remarcar', { horario_id: novas[0].id });
    expect(remarcou).toBe(`Remarcado: de ${oferta.rotulo} para ${novas[0].rotulo} com Dr. Carlos. Confirme o novo horário ao lead.`);
    // O estado acompanha a remarcação, e continua sendo UMA consulta.
    expect(await agendaService.consultasMarcadas({ accountId: c.account.id, conversationId: conversa.id, shadow: false })).toMatchObject([{ rotulo: novas[0].rotulo }]);
    expect(await eventos(c, 'scheduled')).toBe(1);

    // Id que não veio da consulta desta conversa não remarca.
    expect(await t.chamar('remarcar', { horario_id: 'aaaaaaaaaaaaaaaaaaaa' })).toBe(
      'NÃO remarquei: esse id não veio da última consulta. Consulte os horários de novo e use o id exatamente como veio. Não diga ao lead que mudou.'
    );

    // Cancelou: o estado some e reservar volta a funcionar.
    expect(await t.chamar('cancelar', { motivo: 'viagem' })).toMatch(/^Cancelado: /);
    expect(await agendaService.consultasMarcadas({ accountId: c.account.id, conversationId: conversa.id, shadow: false })).toEqual([]);
    const depois = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    expect(await t.chamar('reservar', { horario_id: depois[0].id })).toMatch(/^Reservado/);
    expect(await t.chamar('agendar')).toMatch(/^Marcado: /);

    // A consulta que JÁ ACONTECEU não impede a próxima (a conversa é reaberta meses depois).
    const agora = await prismaTest.calendarEvent.findFirstOrThrow({ where: { accountId: c.account.id, status: 'scheduled' } });
    await prismaTest.calendarEvent.update({
      where: { id: agora.id },
      data: { startTime: new Date(Date.now() - 3 * 60 * 60_000), endTime: new Date(Date.now() - 2.5 * 60 * 60_000) },
    });
    expect(await agendaService.consultasMarcadas({ accountId: c.account.id, conversationId: conversa.id, shadow: false })).toEqual([]);
    const maisTarde = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    expect(await t.chamar('reservar', { horario_id: maisTarde[0].id })).toMatch(/^Reservado/);
  });

  it('agente de DOIS serviços: a trava é por serviço — `agendar` sem alvo dá as duas saídas e o outro serviço segue podendo ser marcado', async () => {
    const c = await cenario();
    const limpeza = await servicoDeLimpeza(c);
    const conversa = await c.novaConversa();
    const t = await turno(c, conversa, { produtoIds: [c.produto.id, limpeza.id] });

    // Marca a Consulta.
    const [consulta] = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    await t.chamar('reservar', { horario_id: consulta.id });
    expect(await t.chamar('agendar')).toMatch(/^Marcado: /);

    // "confirmo sim" de novo: sem reserva pendente e sem id não há como saber de
    // qual serviço o agente fala. A resposta é o estado, com as DUAS saídas —
    // "já está marcado" sobre a Consulta não pode encerrar a venda da Limpeza.
    expect(await t.chamar('agendar')).toBe(JA_MARCADO_SEM_ALVO(consulta.rotulo));
    expect(await eventos(c, 'scheduled')).toBe(1);

    // O segundo serviço não é barrado pela consulta do primeiro.
    const paraLimpeza = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Limpeza' }));
    // (o horário da consulta está ocupado: é a mesma profissional)
    expect(paraLimpeza.map((o) => o.rotulo)).not.toContain(consulta.rotulo);
    expect(await t.chamar('reservar', { horario_id: paraLimpeza[0].id })).toMatch(/^Reservado por 5 min: /);
    const marcouLimpeza = await t.chamar('agendar');
    expect(marcouLimpeza).toMatch(/^Marcado: /);
    expect(marcouLimpeza).toContain(`${paraLimpeza[0].rotulo} com Dr. Carlos — Limpeza`);
    expect(await eventos(c, 'scheduled')).toBe(2);

    // Com alvo, a recusa é a do serviço do alvo, e sem a saída de "outro serviço".
    const maisConsulta = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    const maisLimpeza = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Limpeza' }));
    expect(await t.chamar('reservar', { horario_id: maisConsulta[0].id })).toBe(JA_MARCADO(consulta.rotulo));
    expect(await t.chamar('agendar', { id: maisLimpeza[0].id })).toBe(JA_MARCADO(paraLimpeza[0].rotulo, 'Limpeza'));
    expect(await eventos(c, 'scheduled')).toBe(2);
    expect(await eventos(c, 'held')).toBe(0);
  });
});

describe('remarcar — a consulta do serviço do horário novo; com a trava, sem trocar de serviço', () => {
  it('lead com DUAS consultas: remarcar com horário de Limpeza muda a Limpeza, não a consulta mais próxima', async () => {
    const c = await cenario();
    const limpeza = await servicoDeLimpeza(c);
    const conversa = await c.novaConversa();
    const t = await turno(c, conversa, { produtoIds: [c.produto.id, limpeza.id] });

    // A Consulta é a mais próxima; a Limpeza vem depois.
    const [consulta] = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    expect(await t.chamar('agendar', { id: consulta.id })).toMatch(/^Marcado: /);
    const paraLimpeza = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Limpeza' }));
    expect(await t.chamar('agendar', { id: paraLimpeza[0].id })).toMatch(/^Marcado: /);
    const antes = await prismaTest.calendarEvent.findMany({
      where: { accountId: c.account.id, status: 'scheduled' },
      orderBy: { startTime: 'asc' },
    });
    expect(antes.map((e) => e.productId)).toEqual([c.produto.id, limpeza.id]);

    // O lead pede para mudar a limpeza: o agente consulta Limpeza e remarca com o id.
    // (Antes mudava sempre a reunião mais próxima do contato — a Consulta — e a
    // convertia em Limpeza.)
    const novas = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Limpeza' }));
    expect(await t.chamar('remarcar', { horario_id: novas[0].id })).toBe(
      `Remarcado: de ${paraLimpeza[0].rotulo} para ${novas[0].rotulo} com Dr. Carlos. Confirme o novo horário ao lead.`
    );

    const depois = await prismaTest.calendarEvent.findMany({ where: { accountId: c.account.id, status: 'scheduled' } });
    expect(depois).toHaveLength(2);
    const consultaDepois = depois.find((e) => e.id === antes[0].id)!;
    const limpezaDepois = depois.find((e) => e.id === antes[1].id)!;
    // A Consulta não saiu do lugar nem virou Limpeza; a Limpeza mudou de hora.
    expect(consultaDepois).toMatchObject({ productId: c.produto.id, startTime: antes[0].startTime, endTime: antes[0].endTime });
    expect(limpezaDepois.productId).toBe(limpeza.id);
    expect(limpezaDepois.startTime.getTime()).toBeGreaterThan(antes[1].startTime.getTime());
    // E o estado da conversa acompanha: as duas, a Limpeza no horário novo.
    expect(await agendaService.consultasMarcadas({ accountId: c.account.id, conversationId: conversa.id, shadow: false })).toMatchObject([
      { rotulo: consulta.rotulo, servico: 'Consulta' },
      { rotulo: novas[0].rotulo, servico: 'Limpeza' },
    ]);
  });

  it('com a trava, remarcar com horário de OUTRO serviço é recusado e nada muda; do mesmo serviço, remarca', async () => {
    const c = await cenario();
    const limpeza = await servicoDeLimpeza(c);
    const conversa = await c.novaConversa();
    const t = await turno(c, conversa, { exigirReserva: true, produtoIds: [c.produto.id, limpeza.id] });

    // Marca a Consulta pelo caminho da trava: reserva, valor dito, confirmação.
    const [consulta] = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    await t.chamar('reservar', { horario_id: consulta.id });
    const reserva = await prismaTest.calendarEvent.findFirstOrThrow({ where: { accountId: c.account.id, status: 'held' } });
    await mensagem(conversa.id, 'ai_bot', 'A consulta é R$ 250,00. Posso confirmar?', new Date(reserva.createdAt.getTime() + 1000));
    expect(await t.chamar('agendar')).toMatch(/^Marcado: /);
    const marcada = await prismaTest.calendarEvent.findUniqueOrThrow({ where: { id: reserva.id } });
    expect(marcada.status).toBe('scheduled');

    // O atalho que a trava fecha: "remarcar" para um horário de Limpeza trocaria
    // o serviço sem reserva, sem o valor dito e sem o "confirmo?".
    const paraLimpeza = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Limpeza' }));
    expect(await t.chamar('remarcar', { horario_id: paraLimpeza[0].id })).toBe(
      'NÃO remarquei: a consulta marcada é de Consulta e esse horário é de Limpeza — remarcar só muda o dia e a hora. ' +
        'Para mudar o horário da consulta, consulte os horários de Consulta. ' +
        'Para marcar Limpeza, consulte os horários e chame reservar. Não diga ao lead que mudou.'
    );
    expect(t.efeitos.remarcou).toBeUndefined();
    const intacta = await prismaTest.calendarEvent.findUniqueOrThrow({ where: { id: marcada.id } });
    expect(intacta).toMatchObject({ status: 'scheduled', productId: c.produto.id, startTime: marcada.startTime, endTime: marcada.endTime });

    // A Limpeza continua podendo ser marcada — pelo caminho da trava.
    expect(await t.chamar('reservar', { horario_id: paraLimpeza[0].id })).toContain('Diga ao lead o valor (R$ 180,00) e pergunte se confirma.');

    // Do mesmo serviço a trava não atrapalha: muda dia e hora, e a reserva da Limpeza segue de pé.
    const novas = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    expect(await t.chamar('remarcar', { horario_id: novas[0].id })).toBe(
      `Remarcado: de ${consulta.rotulo} para ${novas[0].rotulo} com Dr. Carlos. Confirme o novo horário ao lead.`
    );
    expect(t.efeitos.remarcou).toMatchObject({ rotulo: novas[0].rotulo });
    expect(await eventos(c, 'scheduled')).toBe(1);
    expect(await eventos(c, 'held')).toBe(1);
  });
});

describe('F.1 — em sombra, o ciclo inteiro enxerga a reunião do calendário em memória', () => {
  it('reservar → agendar → minha_reuniao → agendar de novo → remarcar → cancelar, com as travas ligadas e sem gravar nada', async () => {
    const c = await cenario();
    // A simulação do provisionamento: sem conversa e sem contato, só a chave.
    const chave = `sim:${randomUUID()}`;
    const t = await turno(c, null, { exigirReserva: true, shadow: true, chaveDeSombra: chave });

    const ofertas = lerOfertas(await t.chamar('consultar_horarios', { servico: 'Consulta' }));
    expect(ofertas.length).toBeGreaterThanOrEqual(2);

    // B em sombra: sem reserva não marca; com reserva e sem o valor dito, também não.
    expect(await t.chamar('agendar', { id: ofertas[0].id })).toBe(SEM_RESERVA);
    const reservou = await t.chamar('reservar', { horario_id: ofertas[0].id });
    expect(reservou).toContain('Diga ao lead o valor (R$ 250,00) e pergunte se confirma.');
    expect(reservou).toContain('[simulação: nada foi gravado]');
    expect(await t.chamar('agendar')).toBe(SEM_VALOR);
    // O que o `run` anota ao fim do turno em sombra: a fala do agente ao lead.
    calendarioSombra.registrarFala(chave, `Reservei ${ofertas[0].rotulo}. A consulta é R$ 250,00. Posso confirmar?`);
    const marcou = await t.chamar('agendar');
    expect(marcou).toMatch(/^Marcado: /);
    expect(marcou).toContain('[simulação: nada foi gravado no Google]');
    expect(t.efeitos.agendou).toMatchObject({ rotulo: ofertas[0].rotulo, simulado: true });

    // F.1: a reunião fingida é visível para as três ferramentas.
    expect(await t.chamar('minha_reuniao')).toBe(`Reunião marcada: ${ofertas[0].rotulo} com Dr. Carlos — Consulta. [simulação]`);

    // C em sombra: o horário continua "livre" no simulador — era aqui que marcava de novo.
    expect(await t.chamar('agendar')).toBe(JA_MARCADO(ofertas[0].rotulo));
    expect(await t.chamar('reservar', { horario_id: ofertas[0].id })).toBe(JA_MARCADO(ofertas[0].rotulo));
    expect(await agendaService.consultasMarcadas({ accountId: c.account.id, conversationId: null, chaveDeSombra: chave, shadow: true })).toMatchObject([
      { rotulo: ofertas[0].rotulo, profissional: 'Dr. Carlos', servico: 'Consulta' },
    ]);

    // Remarcar: só com id desta conversa simulada.
    const deOutraSimulacao = codificarHorario(
      { profissionalId: c.prof.id, produtoId: c.produto.id, inicio: new Date(Date.now() + 3 * 24 * 60 * 60_000) },
      { accountId: c.account.id, conversa: 'sim:outra' }
    );
    expect(await t.chamar('remarcar', { horario_id: deOutraSimulacao })).toMatch(/^NÃO remarquei: esse id não veio da última consulta\./);
    expect(await t.chamar('remarcar', { horario_id: ofertas[1].id })).toBe(
      `Remarcado: de ${ofertas[0].rotulo} para ${ofertas[1].rotulo} com Dr. Carlos. Confirme o novo horário ao lead. [simulação: nada foi gravado]`
    );
    expect(t.efeitos.remarcou).toMatchObject({ rotulo: ofertas[1].rotulo, simulado: true });
    expect(await t.chamar('minha_reuniao')).toBe(`Reunião marcada: ${ofertas[1].rotulo} com Dr. Carlos — Consulta. [simulação]`);

    // Cancelar: some a reunião, some o estado.
    expect(await t.chamar('cancelar')).toBe(`Cancelado: ${ofertas[1].rotulo} com Dr. Carlos. Confirme ao lead e ofereça remarcar se fizer sentido. [simulação]`);
    expect(await t.chamar('minha_reuniao')).toBe('Esta pessoa não tem reunião marcada.');
    expect(await agendaService.consultasMarcadas({ accountId: c.account.id, conversationId: null, chaveDeSombra: chave, shadow: true })).toEqual([]);

    // Nada foi gravado: nem evento, nem mensagem.
    expect(await eventos(c)).toBe(0);
    expect(await prismaTest.message.count()).toBe(0);
  });
});
