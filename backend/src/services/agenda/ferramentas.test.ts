/**
 * T-039 — as ferramentas de agenda como o modelo as vê.
 *
 * O que importa aqui é o CONTRATO com o modelo: os enums saem do que o agente
 * pode marcar, as recusas são frases que ele consegue repassar, e a marcação
 * bem-sucedida deixa o efeito que o fluxo lê. A aritmética de horários tem
 * teste próprio (horarios.test.ts); o serviço, também (agenda.service.test.ts).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const agendaMock = vi.hoisted(() => ({
  catalogoDoAgente: vi.fn(),
  consultarHorarios: vi.fn(),
  reservar: vi.fn(),
  agendar: vi.fn(),
  minhaReuniao: vi.fn(),
  remarcar: vi.fn(),
  cancelar: vi.fn(),
}));
vi.mock('../agenda.service', () => ({ agendaService: agendaMock }));

import {
  lerAgendaDoAgente,
  validarAgendaDoAgente,
  definicoesDasFerramentasDeAgenda,
  executarFerramentaDeAgenda,
  ehFerramentaDeAgenda,
  type ContextoDeAgenda,
} from './ferramentas';
import { resolverDia } from './horarios';
import { calendarioSombra } from './sombra';

const AGENDA = { ativo: true as const, profissionalIds: ['u-marina', 'u-ana'], produtoIds: ['p-botox'] };
/** O mesmo agente com a trava para marcar ligada (spec: `agenda.exigirReserva`). */
const COM_TRAVA = { ...AGENDA, exigirReserva: true };

const catalogo = () => ({
  timezone: 'America/Sao_Paulo',
  configuracao: { antecedenciaMinimaMinutos: 120, janelaMaximaDias: 30, passoMinutos: 30, holdMinutos: 5, etapaAoAgendar: null },
  profissionais: [
    { userId: 'u-marina', nome: 'Dra. Marina', horarios: {}, intervaloMinutos: 0, google: { conectado: true, email: 'm@x', podeEscrever: true, precisaReconectar: false, motivo: null } },
    { userId: 'u-ana', nome: 'Ana Paula', horarios: {}, intervaloMinutos: 0, google: { conectado: false, email: null, podeEscrever: false, precisaReconectar: false, motivo: null } },
  ],
  servicos: [{ id: 'p-botox', nome: 'Botox', duracaoMinutos: 30 }],
});

const ctx = (over: Partial<ContextoDeAgenda> = {}): ContextoDeAgenda => ({
  accountId: 'acc-1',
  contactId: 'c-1',
  conversationId: 'conv-1',
  shadow: false,
  efeitos: {},
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  calendarioSombra.__limparTudo();
  agendaMock.catalogoDoAgente.mockResolvedValue(catalogo());
});

describe('a config do agente', () => {
  it('lê tolerante: desligada ou torta vira null, ligada vira ids limpos', () => {
    expect(lerAgendaDoAgente(null)).toBeNull();
    expect(lerAgendaDoAgente({ ativo: false, profissionalIds: ['x'] })).toBeNull();
    expect(lerAgendaDoAgente('lixo')).toBeNull();
    expect(lerAgendaDoAgente({ ativo: true, profissionalIds: ['a', 3, ''], produtoIds: ['p'] })).toEqual({
      ativo: true,
      profissionalIds: ['a'],
      produtoIds: ['p'],
    });
  });

  it('valida estrito o que a tela grava', () => {
    expect(validarAgendaDoAgente(null)).toEqual({ agenda: null, erros: [] });
    expect(validarAgendaDoAgente({ ativo: true, profissionalIds: [], produtoIds: ['p'] }).erros[0]).toMatch(/ao menos um profissional/);
    expect(validarAgendaDoAgente({ ativo: true, profissionalIds: ['u'], produtoIds: [] }).erros[0]).toMatch(/ao menos um serviço/);
    expect(validarAgendaDoAgente({ ativo: 'sim' }).erros[0]).toMatch(/true ou false/);
    // Desligada pode ficar com listas vazias — é o estado "ainda não configurei".
    expect(validarAgendaDoAgente({ ativo: false }).agenda).toEqual({ ativo: false, profissionalIds: [], produtoIds: [] });
    expect(validarAgendaDoAgente({ ativo: true, profissionalIds: ['u', 'u'], produtoIds: ['p'] }).agenda?.profissionalIds).toEqual(['u']);
  });

  it('exigirReserva: true e false gravados são preservados; ausente (agente antigo) fica ausente = desligada', () => {
    const base = { ativo: true, profissionalIds: ['u'], produtoIds: ['p'] };
    expect(lerAgendaDoAgente({ ...base, exigirReserva: true })).toEqual({ ...base, exigirReserva: true });
    expect(lerAgendaDoAgente({ ...base, exigirReserva: false })).toEqual({ ...base, exigirReserva: false });
    expect(lerAgendaDoAgente(base)).toEqual(base);
    // Leitura tolerante: só boolean vale. "sim", 1 ou lixo não ligam uma trava por engano.
    expect(lerAgendaDoAgente({ ...base, exigirReserva: 'sim' })).toEqual(base);

    expect(validarAgendaDoAgente({ ...base, exigirReserva: true })).toEqual({ agenda: { ...base, exigirReserva: true }, erros: [] });
    // Salvar pela tela devolve o `false` que o provisionamento gravou: não pode virar "ausente".
    expect(validarAgendaDoAgente({ ...base, exigirReserva: false })).toEqual({ agenda: { ...base, exigirReserva: false }, erros: [] });
    expect(validarAgendaDoAgente({ ...base, exigirReserva: 'sim' }).erros).toEqual(['agenda.exigirReserva precisa ser true ou false']);
  });
});

describe('as definições', () => {
  it('seis ferramentas, com os enums saindo do catálogo', async () => {
    const { tools } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    expect(tools.map((t) => t.name)).toEqual(['consultar_horarios', 'reservar', 'agendar', 'minha_reuniao', 'remarcar', 'cancelar']);
    const consultar = tools[0].parameters as { properties: Record<string, { enum?: string[] }> };
    expect(consultar.properties.servico.enum).toEqual(['Botox']);
    expect(consultar.properties.profissional.enum).toEqual(['Dra. Marina', 'Ana Paula']);
    expect(tools[0].description.startsWith('Consulta horários livres. Use antes de citar qualquer horário ao lead.')).toBe(true);
    expect(tools[0].description).not.toContain('SEMPRE');
    expect(tools[2].description).toContain('depois de o lead confirmar');
    expect(ehFerramentaDeAgenda('agendar')).toBe(true);
    expect(ehFerramentaDeAgenda('lembrar')).toBe(false);
  });

  it('ETAPA G: consultar_horarios pede dia/período/horário desejado; agendar não exige id e explica a reserva pendente', async () => {
    const { tools } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const consultar = tools[0].parameters as { properties: Record<string, { enum?: string[] }>; required: string[] };
    expect(Object.keys(consultar.properties)).toEqual(['servico', 'profissional', 'dia', 'periodo', 'horario_desejado', 'a_partir_de', 'quantidade']);
    expect(consultar.properties.quantidade).toMatchObject({ type: 'integer', minimum: 1, maximum: 3 });
    expect(consultar.properties.periodo.enum).toEqual(['manha', 'tarde', 'noite', 'qualquer']);
    expect(consultar.required).toEqual(['servico']);

    const agendar = tools[2].parameters as { properties: Record<string, unknown>; required?: string[] };
    expect(agendar.required).toBeUndefined();
    expect(tools[2].description).toContain('SEM id, marca a reserva pendente desta conversa');
    expect(tools[1].description).toContain('fica guardada NESTA CONVERSA');
  });

  it('SEM a trava: nenhum texto sugere o atalho nem manda a conversa; agendar ainda aceita id (agente antigo)', async () => {
    const { tools } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    for (const t of tools) {
      expect(t.description).not.toMatch(/Ofereça|ofereça|reserve esse sem listar|numa chamada só|chame SEMPRE|Diga ao lead|Confirme/);
    }
    expect(tools[2].description).not.toContain('reserva e marca');
    expect(Object.keys((tools[2].parameters as { properties: Record<string, unknown> }).properties)).toEqual(['id']);
  });

  it('COM a trava (exigirReserva): o atalho some da descrição de agendar, que deixa de receber id; a oferta manda reservar o horário já apontado', async () => {
    const { tools } = await definicoesDasFerramentasDeAgenda('acc-1', COM_TRAVA);
    expect(tools.map((t) => t.name)).toEqual(['consultar_horarios', 'reservar', 'agendar', 'minha_reuniao', 'remarcar', 'cancelar']);

    // E — a descrição de consultar é a mesma com e sem a trava, e sem instrução de conversa.
    expect(tools[0].description).toBe((await definicoesDasFerramentasDeAgenda('acc-1', AGENDA)).tools[0].description);
    expect(tools[0].description).not.toMatch(/Ofereça|ofereça|reserve esse sem listar/);

    // B.1 — o atalho.
    const agendar = tools[2];
    expect(agendar.description).not.toContain('numa chamada só');
    expect(agendar.description).not.toContain('Com o id de um horário');
    expect(agendar.description).toContain('sem reserva, não marca: reserve antes');
    expect(agendar.description).toContain('depois de o lead confirmar');
    expect(agendar.parameters).toEqual({ type: 'object', properties: {} });
  });

  it('sem profissional ou serviço ativo nas regras, nenhuma ferramenta entra', async () => {
    agendaMock.catalogoDoAgente.mockResolvedValue({ ...catalogo(), profissionais: [] });
    const { tools } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    expect(tools).toEqual([]);
  });
});

describe('consultar_horarios', () => {
  it('traduz nomes em ids, passa período e data mínima, e devolve linhas com id', async () => {
    agendaMock.consultarHorarios.mockResolvedValue({
      horarios: [
        { id: 'h1', profissionalId: 'u-marina', profissional: 'Dra. Marina', inicio: new Date(), fim: new Date(), rotulo: 'quinta-feira, 01/10 às 14:00' },
      ],
      avisos: ['a agenda de Ana Paula está indisponível agora'],
    });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const saida = await executarFerramentaDeAgenda(
      'consultar_horarios',
      { servico: 'botox', profissional: 'dra. marina', periodo: 'tarde', a_partir_de: '2026-10-05' },
      ctx(),
      AGENDA,
      cat
    );
    const chamada = agendaMock.consultarHorarios.mock.calls[0][0];
    expect(chamada).toMatchObject({ produtoId: 'p-botox', profissionalId: 'u-marina', periodo: 'tarde' });
    // A conversa vai junto: os ids saem presos a ela (só ela reserva com eles).
    expect(chamada).toMatchObject({ conversationId: 'conv-1', chaveDeSombra: null, shadow: false });
    // 2026-10-05 00:00 em São Paulo = 03:00Z.
    expect(chamada.de.toISOString()).toBe('2026-10-05T03:00:00.000Z');
    expect(saida).toContain('1. quinta-feira, 01/10 às 14:00 | com Dra. Marina | id h1');
    expect(saida).toContain('Aviso: a agenda de Ana Paula está indisponível agora.');
  });

  it('serviço ou profissional desconhecido: diz quais existem, sem consultar', async () => {
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    expect(await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Peeling' }, ctx(), AGENDA, cat)).toContain('Botox');
    expect(await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Botox', profissional: 'Dr. Pedro' }, ctx(), AGENDA, cat)).toContain('Dra. Marina');
    expect(agendaMock.consultarHorarios).not.toHaveBeenCalled();
  });

  it('nada livre no período pedido: diz o que faltou e como consultar de novo, sem mandar na conversa', async () => {
    agendaMock.consultarHorarios.mockResolvedValue({ horarios: [], avisos: [] });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const saida = await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Botox', periodo: 'manha' }, ctx(), AGENDA, cat);
    expect(saida).toMatch(/Nenhum horário livre à manhã/);
    expect(saida).not.toMatch(/Pergunte|pergunte/);
  });

  it('ETAPA G: "amanhã" vira data civil; dia que não entende devolve frase sem consultar', async () => {
    agendaMock.consultarHorarios.mockResolvedValue({ horarios: [], avisos: [] });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Botox', dia: 'amanhã' }, ctx(), AGENDA, cat);
    expect(agendaMock.consultarHorarios.mock.calls[0][0].dia).toBe(resolverDia('amanhã', new Date(), 'America/Sao_Paulo'));

    const saida = await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Botox', dia: 'quando der' }, ctx(), AGENDA, cat);
    expect(saida).toMatch(/Não entendi o dia "quando der"/);
    expect(agendaMock.consultarHorarios).toHaveBeenCalledTimes(1);
  });

  it('ETAPA G: "15h" vira 15:00, "qualquer" vira sem período, e a_partir_de é ignorado quando há dia', async () => {
    agendaMock.consultarHorarios.mockResolvedValue({
      horarios: [{ id: 'h1', profissionalId: 'u-marina', profissional: 'Dra. Marina', inicio: new Date(), fim: new Date(), rotulo: 'terça-feira, 20/10 às 15:00' }],
      avisos: [],
    });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const saida = await executarFerramentaDeAgenda(
      'consultar_horarios',
      { servico: 'Botox', periodo: 'qualquer', horario_desejado: '15h', dia: '2026-10-20', a_partir_de: '2026-10-05' },
      ctx(),
      AGENDA,
      cat
    );
    expect(agendaMock.consultarHorarios.mock.calls[0][0]).toMatchObject({ periodo: null, horarioDesejado: '15:00', dia: '2026-10-20', de: null });
    expect(saida).toContain('pedido: dia 2026-10-20, perto das 15:00');
    expect(saida).not.toContain('id direto');

    const ruim = await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Botox', horario_desejado: 'de tardinha' }, ctx(), AGENDA, cat);
    expect(ruim).toMatch(/Não entendi o horário/);
  });

  it('em sombra, os ids saem presos à conversa simulada (a chave do calendário em memória)', async () => {
    agendaMock.consultarHorarios.mockResolvedValue({ horarios: [], avisos: [] });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Botox' }, ctx({ shadow: true, chaveDeSombra: 'sim:c1', conversationId: null }), AGENDA, cat);
    expect(agendaMock.consultarHorarios.mock.calls[0][0]).toMatchObject({ conversationId: null, chaveDeSombra: 'sim:c1', shadow: true });
  });

  it('E2.5: o resultado é só dado — lista numerada com id, validade — e igual com e sem a trava', async () => {
    const horarios = ['terça-feira, 20/10 às 15:00', 'terça-feira, 20/10 às 16:00', 'quarta-feira, 21/10 às 09:00', 'quarta-feira, 21/10 às 10:00'].map((rotulo, n) => ({
      id: `h${n + 1}`,
      profissionalId: 'u-marina',
      profissional: 'Dra. Marina',
      inicio: new Date(),
      fim: new Date(),
      rotulo,
    }));
    agendaMock.consultarHorarios.mockResolvedValue({ horarios, avisos: [] });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', COM_TRAVA);
    const com = await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Botox' }, ctx(), COM_TRAVA, cat);
    const sem = await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Botox' }, ctx(), AGENDA, cat);
    expect(com).toBe(sem);
    // Padrão: no máximo 3, mesmo que o serviço devolva mais.
    expect(com).toBe(
      [
        'Horários livres para Botox (30 min):',
        '1. terça-feira, 20/10 às 15:00 | com Dra. Marina | id h1',
        '2. terça-feira, 20/10 às 16:00 | com Dra. Marina | id h2',
        '3. quarta-feira, 21/10 às 09:00 | com Dra. Marina | id h3',
        'Validade: os ids valem só nesta conversa; o horário é conferido de novo ao reservar.',
      ].join('\n')
    );
    expect(com).not.toMatch(/Ofereça|ofereça|chame|Pergunte|lead/);
  });

  it('E2.5: `quantidade` 1..3 limita a lista; fora da faixa ou lixo é ajustado (padrão 3)', async () => {
    const horarios = [1, 2, 3, 4, 5].map((n) => ({
      id: `h${n}`,
      profissionalId: 'u-marina',
      profissional: 'Dra. Marina',
      inicio: new Date(),
      fim: new Date(),
      rotulo: `dia ${n}`,
    }));
    agendaMock.consultarHorarios.mockResolvedValue({ horarios, avisos: [] });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const linhas = async (quantidade: unknown) =>
      (await executarFerramentaDeAgenda('consultar_horarios', { servico: 'Botox', quantidade }, ctx(), AGENDA, cat))
        .split('\n')
        .filter((l) => /^\d+\. /.test(l)).length;
    expect(await linhas(1)).toBe(1);
    expect(await linhas(2)).toBe(2);
    expect(await linhas(3)).toBe(3);
    expect(await linhas(9)).toBe(3);
    expect(await linhas(0)).toBe(1);
    expect(await linhas('2')).toBe(2);
    expect(await linhas('muitos')).toBe(3);
    expect(await linhas(undefined)).toBe(3);
  });
});

describe('agendar', () => {
  it('marcou: o efeito fica na bolsa e a frase traz só o dado', async () => {
    agendaMock.agendar.mockResolvedValue({
      ok: true,
      reuniao: { eventoId: 'ev-1', rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina', servico: 'Botox' },
      avisos: [],
    });
    const c = ctx();
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const saida = await executarFerramentaDeAgenda('agendar', { id: 'h1' }, c, AGENDA, cat);
    expect(agendaMock.agendar.mock.calls[0][0]).toMatchObject({ ref: 'h1', contactId: 'c-1', conversationId: 'conv-1', shadow: false });
    expect(c.efeitos.agendou).toMatchObject({ eventoId: 'ev-1' });
    expect(saida).toContain('Marcado: quinta-feira, 01/10 às 14:00 com Dra. Marina');
  });

  it('recusa: diz em maiúsculas que NÃO marcou e não deixa efeito', async () => {
    agendaMock.agendar.mockResolvedValue({ ok: false, motivo: 'esse horário acabou de ser ocupado' });
    const c = ctx();
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const saida = await executarFerramentaDeAgenda('agendar', { id: 'h1' }, c, AGENDA, cat);
    expect(saida).toMatch(/NÃO marquei: esse horário acabou de ser ocupado/);
    expect(c.efeitos.agendou).toBeUndefined();
  });

  it('em sombra o shadow vai junto e a frase avisa que é simulação', async () => {
    agendaMock.agendar.mockResolvedValue({
      ok: true,
      reuniao: { eventoId: 'sim:x', rotulo: 'r', profissional: 'p', servico: 's', simulado: true },
      avisos: [],
    });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const saida = await executarFerramentaDeAgenda('agendar', { id: 'h1' }, ctx({ shadow: true, chaveDeSombra: 'sim:c1' }), AGENDA, cat);
    expect(agendaMock.agendar.mock.calls[0][0]).toMatchObject({ shadow: true, chaveDeSombra: 'sim:c1' });
    expect(saida).toContain('[simulação');
  });

  it('ETAPA G: sem id, a ref vai vazia — é a reserva pendente da conversa que marca', async () => {
    agendaMock.agendar.mockResolvedValue({
      ok: true,
      reuniao: { eventoId: 'ev-1', rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina', servico: 'Botox' },
      avisos: ['a reserva tinha vencido, mas o horário continuava livre'],
    });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const saida = await executarFerramentaDeAgenda('agendar', {}, ctx(), AGENDA, cat);
    expect(agendaMock.agendar.mock.calls[0][0]).toMatchObject({ ref: null, conversationId: 'conv-1' });
    expect(saida).toContain('Aviso interno: a reserva tinha vencido');
  });

  it('a trava do agente vai ao serviço dentro da agenda', async () => {
    agendaMock.agendar.mockResolvedValue({ ok: false, motivo: 'x' });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', COM_TRAVA);
    await executarFerramentaDeAgenda('agendar', {}, ctx(), COM_TRAVA, cat);
    expect(agendaMock.agendar.mock.calls[0][0].agenda).toMatchObject({ exigirReserva: true });
  });

  it('C/E2.4 — a conversa já tem consulta marcada: "JÁ ESTÁ MARCADO" com serviço, dia, data, hora e profissional, sem mandar consultar nem oferecer outro', async () => {
    const marcada = { eventoId: 'ev-1', profissionalId: 'u-marina', produtoId: 'p-botox', inicio: new Date(), fim: new Date(), rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina', servico: 'Botox' };
    agendaMock.agendar.mockResolvedValue({ ok: false, codigo: 'ja_marcado', motivo: 'já está marcado: …', marcada });
    const c = ctx();
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const saida = await executarFerramentaDeAgenda('agendar', {}, c, AGENDA, cat);
    expect(saida).toBe(
      'JÁ ESTÁ MARCADO: Botox, quinta-feira, 01/10 às 14:00, Dra. Marina. ' +
        'Não marque de novo; confirme ao lead o dia e a hora. Se ele pedir outro horário, use remarcar.'
    );
    expect(saida).not.toContain('ofereça outro');
    // Não é marcação nova: o fluxo não vê `agendou` de novo.
    expect(c.efeitos.agendou).toBeUndefined();

    // `reservar` na mesma situação responde igual.
    agendaMock.reservar.mockResolvedValue({ ok: false, codigo: 'ja_marcado', motivo: 'já está marcado: …', marcada });
    expect(await executarFerramentaDeAgenda('reservar', { horario_id: 'h2' }, c, AGENDA, cat)).toBe(saida);
  });

  it('C — `agendar` sem alvo em agente de mais de um serviço: o mesmo "JÁ ESTÁ MARCADO", mais a saída para o OUTRO serviço', async () => {
    // O serviço marca `semAlvo` quando não dá para saber de qual serviço era a
    // chamada. Sem a frase a mais, quem negocia o segundo serviço ouviria "já
    // está marcado" sobre o primeiro — e pararia aí, ou remarcaria o primeiro.
    const marcada = { eventoId: 'ev-1', profissionalId: 'u-marina', produtoId: 'p-botox', inicio: new Date(), fim: new Date(), rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina', servico: 'Botox' };
    agendaMock.agendar.mockResolvedValue({ ok: false, codigo: 'ja_marcado', motivo: 'já está marcado: …', marcada, semAlvo: true });
    const c = ctx();
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    expect(await executarFerramentaDeAgenda('agendar', {}, c, AGENDA, cat)).toBe(
      'JÁ ESTÁ MARCADO: Botox, quinta-feira, 01/10 às 14:00, Dra. Marina. ' +
        'Não marque de novo; confirme ao lead o dia e a hora. Se ele pedir outro horário, use remarcar. ' +
        'Se ele quer marcar OUTRO SERVIÇO, consulte os horários desse serviço e chame reservar.'
    );
    expect(c.efeitos.agendou).toBeUndefined();
  });

  it('B — com a trava: sem reserva pendente, e reserva sem o valor dito ao lead', async () => {
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', COM_TRAVA);

    agendaMock.agendar.mockResolvedValue({ ok: false, codigo: 'sem_reserva', motivo: 'reserve o horário e informe o valor antes de marcar' });
    const c1 = ctx();
    const semReserva = await executarFerramentaDeAgenda('agendar', { id: 'h1' }, c1, COM_TRAVA, cat);
    expect(semReserva).toBe('NÃO marquei: reserve o horário e informe o valor antes de marcar.');
    expect(c1.efeitos.agendou).toBeUndefined();

    agendaMock.agendar.mockResolvedValue({
      ok: false,
      codigo: 'sem_valor',
      motivo: 'informe o valor ao lead e peça a confirmação antes de marcar',
      servico: 'Botox',
      valor: 1500,
    });
    const c2 = ctx();
    const semValor = await executarFerramentaDeAgenda('agendar', {}, c2, COM_TRAVA, cat);
    expect(semValor).toBe(
      'NÃO marquei: informe o valor ao lead e peça a confirmação antes de marcar. ' +
        'O valor de Botox é R$ 1.500,00 — escreva assim, em reais. ' +
        'A reserva continua guardada.'
    );
    expect(c2.efeitos.agendou).toBeUndefined();
  });
});

describe('ETAPA G — sombra com calendário em memória', () => {
  it('minha_reuniao, remarcar e cancelar leem a reunião fingida da conversa, sem ir ao banco', async () => {
    calendarioSombra.confirmar('sim:c1', {
      horarioId: 'h-old',
      profissionalId: 'u-marina',
      produtoId: 'p-botox',
      inicio: new Date(),
      fim: new Date(),
      rotulo: 'quinta-feira, 01/10 às 14:00',
      profissional: 'Dra. Marina',
      servico: 'Botox',
    });
    const c = ctx({ shadow: true, chaveDeSombra: 'sim:c1', contactId: null, conversationId: null });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);

    expect(await executarFerramentaDeAgenda('minha_reuniao', {}, c, AGENDA, cat)).toBe('Reunião marcada: quinta-feira, 01/10 às 14:00 com Dra. Marina — Botox. [simulação]');
    expect(agendaMock.minhaReuniao).not.toHaveBeenCalled();

    // Remarcar em sombra é do SERVIÇO (que troca a reunião fingida no
    // calendário em memória) — não passa mais por `agendar`, que recusa marcar
    // de novo o serviço que a conversa já marcou.
    agendaMock.remarcar.mockResolvedValue({
      ok: true,
      anterior: 'quinta-feira, 01/10 às 14:00',
      reuniao: { eventoId: 'sim:h2', rotulo: 'sexta-feira, 02/10 às 09:00', profissional: 'Dra. Marina', servico: 'Botox', simulado: true },
      avisos: [],
    });
    expect(await executarFerramentaDeAgenda('remarcar', { horario_id: 'h2' }, c, AGENDA, cat)).toBe(
      'Remarcado: de quinta-feira, 01/10 às 14:00 para sexta-feira, 02/10 às 09:00 com Dra. Marina. [simulação: nada foi gravado]'
    );
    expect(agendaMock.remarcar.mock.calls[0][0]).toMatchObject({ horarioId: 'h2', shadow: true, chaveDeSombra: 'sim:c1', conversationId: null });
    expect(agendaMock.agendar).not.toHaveBeenCalled();
    expect(c.efeitos.remarcou).toBeDefined();

    expect(await executarFerramentaDeAgenda('cancelar', {}, c, AGENDA, cat)).toContain('Cancelado:');
    expect(agendaMock.cancelar).not.toHaveBeenCalled();
    expect(calendarioSombra.marcada('sim:c1')).toBeNull();
  });
});

describe('reservar, minha_reuniao, remarcar, cancelar', () => {
  it('reservar devolve o id da reserva pra passar ao agendar', async () => {
    agendaMock.reservar.mockResolvedValue({
      ok: true,
      reservaId: 'res-1',
      rotulo: 'quinta-feira, 01/10 às 14:00',
      profissional: 'Dra. Marina',
      servico: 'Botox',
      expiraEm: new Date(Date.now() + 5 * 60_000),
    });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    const saida = await executarFerramentaDeAgenda('reservar', { horario_id: 'h1' }, ctx(), AGENDA, cat);
    expect(saida).toContain('Reservado por 5 min: quinta-feira, 01/10 às 14:00 com Dra. Marina (Botox)');
    // A ref não precisa mais ser carregada pelo modelo: a reserva é da conversa.
    expect(saida).toContain('agendar sem id marca esta reserva');
    expect(saida).not.toMatch(/Pergunte|Diga ao lead/);
  });

  it('A — id que não veio da consulta desta conversa: a recusa manda consultar de novo e usar o id como veio', async () => {
    agendaMock.reservar.mockResolvedValue({ ok: false, codigo: 'id_desconhecido', motivo: 'esse id não veio da última consulta' });
    agendaMock.remarcar.mockResolvedValue({ ok: false, codigo: 'id_desconhecido', motivo: 'esse id não veio da última consulta' });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    expect(await executarFerramentaDeAgenda('reservar', { horario_id: 'alterado' }, ctx(), AGENDA, cat)).toBe(
      'NÃO reservei: esse id não veio da última consulta. Consulte os horários de novo e use o id exatamente como veio.'
    );
    const c = ctx();
    expect(await executarFerramentaDeAgenda('remarcar', { horario_id: 'alterado' }, c, AGENDA, cat)).toBe(
      'NÃO remarquei: esse id não veio da última consulta. Consulte os horários de novo e use o id exatamente como veio.'
    );
    expect(c.efeitos.remarcou).toBeUndefined();
    // A conversa vai junto no remarcar: é nela que o id do novo horário vale.
    expect(agendaMock.remarcar.mock.calls[0][0]).toMatchObject({ conversationId: 'conv-1', chaveDeSombra: null, shadow: false });
  });

  it('as outras recusas de reservar continuam com a frase de sempre', async () => {
    agendaMock.reservar.mockResolvedValue({ ok: false, motivo: 'esse horário acabou de ser ocupado' });
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    expect(await executarFerramentaDeAgenda('reservar', { horario_id: 'h1' }, ctx(), AGENDA, cat)).toBe(
      'Não reservei: esse horário acabou de ser ocupado. Consulte os horários de novo.'
    );
  });

  it('B/E2.3 — a reserva traz o valor como dado (em reais), com ou sem a trava; sem valor, a linha não aparece', async () => {
    const reserva = {
      ok: true,
      reservaId: 'res-1',
      rotulo: 'quinta-feira, 01/10 às 14:00',
      profissional: 'Dra. Marina',
      servico: 'Botox',
      expiraEm: new Date(Date.now() + 5 * 60_000),
    };
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', COM_TRAVA);

    agendaMock.reservar.mockResolvedValue({ ...reserva, valor: 150 });
    const comValor = 'Reservado por 5 min: quinta-feira, 01/10 às 14:00 com Dra. Marina (Botox). Valor do serviço: R$ 150,00. A reserva fica guardada nesta conversa; agendar sem id marca esta reserva.';
    expect(await executarFerramentaDeAgenda('reservar', { horario_id: 'h1' }, ctx(), COM_TRAVA, cat)).toBe(comValor);
    expect(await executarFerramentaDeAgenda('reservar', { horario_id: 'h1' }, ctx(), AGENDA, cat)).toBe(comValor);

    agendaMock.reservar.mockResolvedValue({ ...reserva, valor: 0 });
    expect(await executarFerramentaDeAgenda('reservar', { horario_id: 'h1' }, ctx(), COM_TRAVA, cat)).toBe(
      'Reservado por 5 min: quinta-feira, 01/10 às 14:00 com Dra. Marina (Botox). A reserva fica guardada nesta conversa; agendar sem id marca esta reserva.'
    );
  });

  it('minha_reuniao confere no Google fora da sombra', async () => {
    agendaMock.minhaReuniao.mockResolvedValue(null);
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    expect(await executarFerramentaDeAgenda('minha_reuniao', {}, ctx(), AGENDA, cat)).toBe('Esta pessoa não tem reunião marcada.');
    expect(agendaMock.minhaReuniao.mock.calls[0][3]).toBe(true);
    await executarFerramentaDeAgenda('minha_reuniao', {}, ctx({ shadow: true }), AGENDA, cat);
    expect(agendaMock.minhaReuniao.mock.calls[1][3]).toBe(false);
  });

  it('B — com a trava, remarcar não troca de serviço: a recusa diz os dois caminhos e não deixa efeito', async () => {
    agendaMock.remarcar.mockResolvedValue({
      ok: false,
      codigo: 'outro_servico',
      motivo: 'remarcar só muda o dia e a hora da consulta marcada, e esse horário é de outro serviço',
      servico: 'Preenchimento',
      servicoMarcado: 'Botox',
    });
    const c = ctx();
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', COM_TRAVA);
    expect(await executarFerramentaDeAgenda('remarcar', { horario_id: 'h2' }, c, COM_TRAVA, cat)).toBe(
      'NÃO remarquei: a consulta marcada é de Botox e esse horário é de Preenchimento — remarcar só muda o dia e a hora. ' +
        'Para mudar o horário da consulta, consulte os horários de Botox. ' +
        'Para marcar Preenchimento, consulte os horários e chame reservar.'
    );
    expect(agendaMock.remarcar.mock.calls[0][0].agenda).toMatchObject({ exigirReserva: true });
    expect(c.efeitos.remarcou).toBeUndefined();
  });

  it('remarcar e cancelar deixam os efeitos e falam o que fizeram', async () => {
    agendaMock.remarcar.mockResolvedValue({
      ok: true,
      anterior: 'quarta-feira, 30/09 às 10:00',
      reuniao: { eventoId: 'ev-1', rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina', servico: 'Botox' },
      avisos: [],
    });
    agendaMock.cancelar.mockResolvedValue({ ok: true, rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina' });
    const c = ctx();
    const { catalogo: cat } = await definicoesDasFerramentasDeAgenda('acc-1', AGENDA);
    expect(await executarFerramentaDeAgenda('remarcar', { horario_id: 'h2' }, c, AGENDA, cat)).toContain('Remarcado: de quarta-feira, 30/09 às 10:00 para quinta-feira');
    expect(c.efeitos.remarcou).toBeDefined();
    expect(await executarFerramentaDeAgenda('cancelar', { motivo: 'viajou' }, c, AGENDA, cat)).toContain('Cancelado:');
    expect(agendaMock.cancelar.mock.calls[0][0]).toMatchObject({ motivo: 'viajou' });
    expect(c.efeitos.cancelou).toBeDefined();
  });
});
