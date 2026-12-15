/**
 * T-039 — a agenda como habilidade do agente, vista do `run()`.
 *
 * Duas coisas: o prompt passa a dizer QUE DIA É HOJE (o agente não sabia — e
 * "amanhã" sem referência vira reunião no dia errado), e com a agenda ligada
 * as seis ferramentas entram sozinhas, sem passar pela whitelist `tools`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
}));
vi.mock('./agenda.service', () => ({ agendaService: agendaMock }));

import { aiAgentService, formatConsultaMarcada, TETO_DE_FERRAMENTAS, PRAZO_DO_TURNO_MS } from './ai-agent.service';
import { calendarioSombra } from './agenda/sombra';

const ACC = 'acc-1';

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
  agenda: null,
  raciocinio: null,
  active: true,
  knowledgeBase: null,
  ...over,
});

const respostaChat = (over: Record<string, unknown> = {}) => ({
  text: 'ok',
  toolCalls: [],
  model: 'gpt-4o-mini',
  provider: 'openai',
  usage: { inputTokens: 10, outputTokens: 5, usdEstimate: 0.0001, priced: true },
  finishReason: 'stop',
  ...over,
});

const catalogo = () => ({
  timezone: 'America/Sao_Paulo',
  configuracao: { antecedenciaMinimaMinutos: 120, janelaMaximaDias: 30, passoMinutos: 30, holdMinutos: 5, etapaAoAgendar: null },
  profissionais: [{ userId: 'u-marina', nome: 'Dra. Marina', horarios: {}, intervaloMinutos: 0, google: { conectado: true, email: null, podeEscrever: true, precisaReconectar: false, motivo: null } }],
  servicos: [{ id: 'p-botox', nome: 'Botox', duracaoMinutos: 30 }],
});

const AGENDA_LIGADA = { ativo: true, profissionalIds: ['u-marina'], produtoIds: ['p-botox'] };

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
  prismaMock.aiAgent.findMany.mockResolvedValue([]);
  prismaMock.aiAgent.update.mockImplementation(async (q: { data: Record<string, unknown> }) => ({ ...agente(), ...q.data }));
  prismaMock.account.findUnique.mockResolvedValue({ timezone: 'America/Sao_Paulo' });
  agendaMock.catalogoDoAgente.mockResolvedValue(catalogo());
  agendaMock.reservaPendente.mockResolvedValue(null);
  agendaMock.consultasMarcadas.mockResolvedValue([]);
  calendarioSombra.__limparTudo();
  exigirModeloMock.mockResolvedValue({ ok: true, model: 'x', verificado: true });
  chatMock.mockResolvedValue(respostaChat());
});

const toolsEnviadas = (n = 0) => (chatMock.mock.calls[n][0].tools ?? []) as { name: string }[];
const systemEnviado = (n = 0) => chatMock.mock.calls[n][0].system as string;

describe('que dia é hoje', () => {
  it('o prompt ganha o bloco AGORA no fuso da conta, sempre', async () => {
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi' });
    const system = systemEnviado();
    expect(system).toMatch(/AGORA\n\nHoje é [a-zç-]+-feira|AGORA\n\nHoje é (sábado|domingo)/);
    expect(system).toContain('(America/Sao_Paulo)');
    expect(system).toContain('Nunca invente data');
  });

  it('conta sem fuso gravado cai em São Paulo', async () => {
    prismaMock.account.findUnique.mockResolvedValue(null);
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi' });
    expect(systemEnviado()).toContain('(America/Sao_Paulo)');
  });
});

describe('a agenda como habilidade', () => {
  it('desligada: nenhuma ferramenta de agenda, e o catálogo nem é consultado', async () => {
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi' });
    expect(toolsEnviadas().map((t) => t.name)).toEqual(['lembrar']);
    expect(agendaMock.catalogoDoAgente).not.toHaveBeenCalled();
  });

  it('ligada: as seis entram sozinhas, sem passar pela whitelist tools', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'quero marcar botox' });
    expect(toolsEnviadas().map((t) => t.name)).toEqual([
      'lembrar',
      'consultar_horarios',
      'reservar',
      'agendar',
      'minha_reuniao',
      'remarcar',
      'cancelar',
    ]);
    expect(agendaMock.catalogoDoAgente).toHaveBeenCalledWith(ACC, AGENDA_LIGADA);
  });

  it('o modelo chama agendar: o efeito volta no resultado, com o shadow do run', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.agendar.mockResolvedValue({
      ok: true,
      reuniao: { eventoId: 'ev-1', rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina', servico: 'Botox', etapa: null },
      avisos: [],
    });
    chatMock
      .mockResolvedValueOnce(respostaChat({ text: '', toolCalls: [{ id: 't1', name: 'agendar', arguments: { id: 'h1' } }] }))
      .mockResolvedValueOnce(respostaChat({ text: 'Fechado, quinta às 14h!' }));

    const r = await aiAgentService.run({
      accountId: ACC,
      agentId: 'ag-1',
      userMessage: 'sim, confirmo',
      contactId: 'c-1',
      conversationId: 'conv-1',
      shadow: true,
    });

    expect(agendaMock.agendar.mock.calls[0][0]).toMatchObject({ ref: 'h1', contactId: 'c-1', conversationId: 'conv-1', shadow: true });
    expect(r.efeitos.agendou).toMatchObject({ eventoId: 'ev-1' });
    expect(r.text).toBe('Fechado, quinta às 14h!');
    // O modelo recebeu a frase da ferramenta na segunda rodada.
    const mensagens = chatMock.mock.calls[1][0].messages as { role: string; content: string }[];
    expect(mensagens.find((m) => m.role === 'tool')?.content).toContain('Marcado: quinta-feira, 01/10 às 14:00');
  });

  it('a ferramenta lançou: o modelo recebe uma frase, não um stack — e não há efeito', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.agendar.mockRejectedValue(new Error('Google Calendar indisponível agora'));
    chatMock
      .mockResolvedValueOnce(respostaChat({ text: '', toolCalls: [{ id: 't1', name: 'agendar', arguments: { id: 'h1' } }] }))
      .mockResolvedValueOnce(respostaChat({ text: 'Um instante.' }));

    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sim' });
    expect(r.efeitos.agendou).toBeUndefined();
    const mensagens = chatMock.mock.calls[1][0].messages as { role: string; content: string }[];
    expect(mensagens.find((m) => m.role === 'tool')?.content).toMatch(/Não consegui agora .*Não diga ao lead que está feito/);
  });

  it('o catálogo falhou ao montar: o agente segue sem agenda, em vez de derrubar o atendimento', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.catalogoDoAgente.mockRejectedValue(new Error('banco'));
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi' });
    expect(r.text).toBe('ok');
    expect(toolsEnviadas().map((t) => t.name)).toEqual(['lembrar']);
  });
});

describe('gravar a habilidade', () => {
  it('update valida a agenda antes de gravar', async () => {
    await expect(
      aiAgentService.update(ACC, 'ag-1', { agenda: { ativo: true, profissionalIds: [], produtoIds: ['p'] } })
    ).rejects.toThrow(/ao menos um profissional/);
  });
});

/*
  ETAPA G — A RESERVA PENDENTE ENTRA NO PROMPT A CADA MENSAGEM.

  O modelo reservava num turno e no seguinte não lembrava o que tinha
  reservado. Agora o bloco AGORA diz: "reserva pendente: terça às 15h — se o
  lead confirmar, chame agendar (sem id)".
*/
describe('a reserva pendente no bloco AGORA', () => {
  const pendente = (over: Record<string, unknown> = {}) => ({
    reservaId: 'res-1',
    profissionalId: 'u-carlos',
    produtoId: 'p-consulta',
    criadaEm: new Date('2026-10-14T13:37:00Z'),
    inicio: new Date('2026-10-14T18:00:00Z'),
    fim: new Date('2026-10-14T18:30:00Z'),
    rotulo: 'terça-feira, 14/10 às 15:00',
    profissional: 'Dr. Carlos',
    servico: 'Consulta clínica',
    expiraEm: new Date('2026-10-14T13:42:00Z'), // 10:42 em São Paulo
    vencida: false,
    ...over,
  });

  it('viva: o prompt diz o horário, até quando segura e manda chamar agendar sem id', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.reservaPendente.mockResolvedValue(pendente());
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sim', conversationId: 'conv-1' });
    const system = systemEnviado();
    expect(system).toContain('AGORA\n\nHoje é');
    expect(system).toContain('RESERVA PENDENTE nesta conversa: terça-feira, 14/10 às 15:00 com Dr. Carlos (Consulta clínica), segura até às 10:42.');
    expect(system).toContain('chame agendar (sem id)');
    expect(agendaMock.reservaPendente).toHaveBeenCalledWith({ accountId: ACC, conversationId: 'conv-1', chaveDeSombra: null, shadow: false });
  });

  it('vencida: o prompt diz que venceu e que ainda vale tentar', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.reservaPendente.mockResolvedValue(pendente({ vencida: true }));
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sim', conversationId: 'conv-1' });
    expect(systemEnviado()).toContain('havia uma reserva de terça-feira, 14/10 às 15:00 com Dr. Carlos (Consulta clínica) que venceu às 10:42');
    expect(systemEnviado()).toContain('chame agendar mesmo assim (sem id)');
  });

  it('sem conversa nem chave de sombra, nem consulta; em sombra a chave vai junto', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi' });
    expect(agendaMock.reservaPendente).not.toHaveBeenCalled();
    expect(systemEnviado()).not.toContain('RESERVA PENDENTE');

    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', shadow: true, chaveDeSombra: 'sim:c1' });
    expect(agendaMock.reservaPendente).toHaveBeenCalledWith({ accountId: ACC, conversationId: null, chaveDeSombra: 'sim:c1', shadow: true });
  });

  it('a leitura falhou: o atendimento segue sem o bloco', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.reservaPendente.mockRejectedValue(new Error('banco'));
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sim', conversationId: 'conv-1' });
    expect(r.text).toBe('ok');
  });
});

/*
  02/12 — C. A CONSULTA JÁ MARCADA ENTRA NO BLOCO AGORA.

  O resultado de `agendar` não chega ao turno seguinte: o histórico só leva as
  falas. O "confirmo sim" de quem já estava marcado virava `agendar` de novo —
  13 de 33 execuções marcaram duas vezes. O estado passa a estar no prompt.
*/
describe('a consulta marcada no bloco AGORA', () => {
  const marcada = (over: Record<string, unknown> = {}) => ({
    eventoId: 'ev-1',
    profissionalId: 'u-carlos',
    produtoId: 'p-consulta',
    inicio: new Date('2026-10-14T18:00:00Z'),
    fim: new Date('2026-10-14T18:30:00Z'),
    rotulo: 'terça-feira, 14/10 às 15:00',
    profissional: 'Dr. Carlos',
    servico: 'Consulta clínica',
    ...over,
  });
  const TEXTO =
    'CONSULTA MARCADA nesta conversa: terça-feira, 14/10 às 15:00 com Dr. Carlos (Consulta clínica). ' +
    'Não marque de novo. Se o lead confirmar outra vez ou agradecer, só repita dia e hora. ' +
    'Se ele pedir para mudar ou desmarcar, use remarcar ou cancelar.';

  it('depois de agendar, o prompt diz o que está marcado e manda não marcar de novo', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.consultasMarcadas.mockResolvedValue([marcada()]);
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'confirmo sim', conversationId: 'conv-1' });
    const system = systemEnviado();
    expect(system).toContain(TEXTO);
    // Dentro do bloco AGORA — é onde o modelo olha quando o lead diz "sim".
    expect(system.indexOf('AGORA\n\nHoje é')).toBeGreaterThanOrEqual(0);
    expect(system.indexOf(TEXTO)).toBeGreaterThan(system.indexOf('AGORA\n\nHoje é'));
    expect(agendaMock.consultasMarcadas).toHaveBeenCalledWith({ accountId: ACC, conversationId: 'conv-1', chaveDeSombra: null, shadow: false });
  });

  it('em sombra o estado vem do calendário em memória da conversa simulada (a chave vai junto)', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.consultasMarcadas.mockResolvedValue([marcada()]);
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'confirmo sim', shadow: true, chaveDeSombra: 'sim:c1' });
    expect(systemEnviado()).toContain(TEXTO);
    expect(agendaMock.consultasMarcadas).toHaveBeenCalledWith({ accountId: ACC, conversationId: null, chaveDeSombra: 'sim:c1', shadow: true });
  });

  it('nada marcado: o bloco não aparece; sem conversa nem chave, nem consulta; agenda desligada, idem', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', conversationId: 'conv-1' });
    expect(systemEnviado()).not.toContain('CONSULTA MARCADA');
    expect(agendaMock.consultasMarcadas).toHaveBeenCalledTimes(1);

    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi' });
    expect(agendaMock.consultasMarcadas).toHaveBeenCalledTimes(1);

    prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', conversationId: 'conv-1' });
    expect(agendaMock.consultasMarcadas).toHaveBeenCalledTimes(1);
  });

  it('reserva pendente (de outro serviço) e consulta marcada convivem no mesmo bloco', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.consultasMarcadas.mockResolvedValue([marcada()]);
    agendaMock.reservaPendente.mockResolvedValue({
      reservaId: 'res-1',
      profissionalId: 'u-carlos',
      produtoId: 'p-limpeza',
      inicio: new Date('2026-10-15T18:00:00Z'),
      fim: new Date('2026-10-15T18:30:00Z'),
      rotulo: 'quarta-feira, 15/10 às 15:00',
      profissional: 'Dr. Carlos',
      servico: 'Limpeza',
      expiraEm: new Date('2026-10-14T13:42:00Z'),
      vencida: false,
      criadaEm: new Date('2026-10-14T13:37:00Z'),
    });
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sim', conversationId: 'conv-1' });
    const system = systemEnviado();
    expect(system).toContain('RESERVA PENDENTE nesta conversa: quarta-feira, 15/10 às 15:00 com Dr. Carlos (Limpeza)');
    expect(system).toContain(TEXTO);
  });

  it('a leitura falhou: o atendimento segue sem o bloco', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    agendaMock.consultasMarcadas.mockRejectedValue(new Error('banco'));
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sim', conversationId: 'conv-1' });
    expect(r.text).toBe('ok');
    expect(systemEnviado()).not.toContain('CONSULTA MARCADA');
  });

  it('agente que marca MAIS DE UM serviço: o bloco diz que a trava é por serviço — outro pode ser marcado', async () => {
    // "Não marque de novo" sozinho seria lido como "não marque mais nada" por
    // quem pede um segundo serviço. Com um serviço só o texto é o de sempre.
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: { ...AGENDA_LIGADA, produtoIds: ['p-botox', 'p-limpeza'] } }));
    agendaMock.catalogoDoAgente.mockResolvedValue({
      ...catalogo(),
      servicos: [
        { id: 'p-botox', nome: 'Botox', duracaoMinutos: 30 },
        { id: 'p-limpeza', nome: 'Limpeza', duracaoMinutos: 30 },
      ],
    });
    agendaMock.consultasMarcadas.mockResolvedValue([marcada()]);
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'quero marcar também a limpeza', conversationId: 'conv-1' });
    expect(systemEnviado()).toContain(`${TEXTO} Outro serviço, se o lead pedir, pode ser marcado normalmente.`);

    // Dois ids no agente, mas só um serviço ATIVO no catálogo: vale o que ele marca de fato.
    chatMock.mockClear();
    agendaMock.catalogoDoAgente.mockResolvedValue(catalogo());
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'confirmo sim', conversationId: 'conv-1' });
    expect(systemEnviado()).toContain(TEXTO);
    expect(systemEnviado()).not.toContain('Outro serviço');
  });

  it('formatConsultaMarcada: nenhuma, uma e mais de uma', () => {
    expect(formatConsultaMarcada([marcada()], true)).toBe(`${TEXTO} Outro serviço, se o lead pedir, pode ser marcado normalmente.`);
    expect(formatConsultaMarcada([], true)).toBeNull();
    expect(formatConsultaMarcada([])).toBeNull();
    expect(formatConsultaMarcada([marcada()])).toBe(TEXTO);
    expect(formatConsultaMarcada([marcada(), marcada({ rotulo: 'sexta-feira, 17/10 às 09:00', servico: 'Limpeza' })])).toBe(
      'CONSULTAS MARCADAS nesta conversa: terça-feira, 14/10 às 15:00 com Dr. Carlos (Consulta clínica); sexta-feira, 17/10 às 09:00 com Dr. Carlos (Limpeza). ' +
        'Não marque de novo. Se o lead confirmar outra vez ou agradecer, só repita dia e hora. ' +
        'Se ele pedir para mudar ou desmarcar, use remarcar ou cancelar.'
    );
  });
});

/*
  02/12 — B. EM SOMBRA, O QUE O AGENTE DISSE FICA ANOTADO NA CONVERSA SIMULADA.

  A trava do valor (`agenda.exigirReserva`) lê, fora da sombra, as mensagens
  gravadas pelo envio. Em sombra nada é enviado nem gravado: o `run` anota a
  fala do turno no calendário em memória — só depois de haver reserva, e só a
  de quem fala com o lead.
*/
describe('em sombra, a fala do turno fica anotada para a trava do valor', () => {
  const reservaFingida = () => ({
    horarioId: 'h1',
    profissionalId: 'u-marina',
    produtoId: 'p-botox',
    inicio: new Date('2026-10-14T18:00:00Z'),
    fim: new Date('2026-10-14T18:30:00Z'),
    rotulo: 'terça-feira, 14/10 às 15:00',
    profissional: 'Dra. Marina',
    servico: 'Botox',
    expiraEm: new Date(Date.now() + 5 * 60_000),
    criadaEm: new Date(),
  });
  const falas = (chave: string) => calendarioSombra.falasDesdeAReserva(chave, 'p-botox');

  it('sem schema, o texto; com schema, o campo mensagem_de_resposta — que é o que vai ao lead', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    calendarioSombra.reservar('sim:c1', reservaFingida());

    chatMock.mockResolvedValue(respostaChat({ text: 'Reservei terça às 15:00. O Botox é R$ 150,00. Posso confirmar?' }));
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'pode ser', shadow: true, chaveDeSombra: 'sim:c1' });
    expect(falas('sim:c1')).toEqual(['Reservei terça às 15:00. O Botox é R$ 150,00. Posso confirmar?']);

    prismaMock.aiAgent.findFirst.mockResolvedValue(
      agente({
        agenda: AGENDA_LIGADA,
        outputSchema: { type: 'object', properties: { mensagem_de_resposta: { type: 'string' }, rota: { type: 'string' } }, required: ['mensagem_de_resposta', 'rota'] },
      })
    );
    chatMock.mockResolvedValue(respostaChat({ text: JSON.stringify({ mensagem_de_resposta: 'São R$ 150,00, tudo bem?', rota: 'continua' }) }));
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'quanto é?', shadow: true, chaveDeSombra: 'sim:c1' });
    expect(falas('sim:c1')).toEqual(['Reservei terça às 15:00. O Botox é R$ 150,00. Posso confirmar?', 'São R$ 150,00, tudo bem?']);
  });

  it('sem chave de sombra vale a conversa; fora da sombra nada é anotado (lá a prova é a mensagem gravada)', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    calendarioSombra.reservar('conv-1', reservaFingida());
    chatMock.mockResolvedValue(respostaChat({ text: 'O Botox é R$ 150,00.' }));

    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', conversationId: 'conv-1' });
    expect(falas('conv-1')).toEqual([]);

    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi', conversationId: 'conv-1', shadow: true });
    expect(falas('conv-1')).toEqual(['O Botox é R$ 150,00.']);
  });

  it('conversa que ainda não reservou não guarda nada', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
    chatMock.mockResolvedValue(respostaChat({ text: 'O Botox é R$ 150,00.' }));
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'quanto é?', shadow: true, chaveDeSombra: 'sim:c2' });
    expect(falas('sim:c2')).toEqual([]);
  });

  it('a resposta do ESPECIALISTA vai ao coordenador, não ao lead: só a fala do coordenador é anotada', async () => {
    prismaMock.aiAgent.findFirst
      .mockResolvedValueOnce(agente({ id: 'coord-1', name: 'Coord', subAgentIds: ['esp-1'] }))
      .mockResolvedValueOnce(agente({ id: 'esp-1', name: 'Agenda', agenda: AGENDA_LIGADA }));
    prismaMock.aiAgent.findMany.mockResolvedValue([{ id: 'esp-1', name: 'Agenda', description: 'marca horários' }]);
    calendarioSombra.reservar('sim:conv-1', reservaFingida());
    chatMock
      .mockResolvedValueOnce(respostaChat({ text: '', toolCalls: [{ id: 'c1', name: 'consultar_especialista', arguments: { especialista: 'Agenda', pergunta: 'quanto custa?' } }] }))
      .mockResolvedValueOnce(respostaChat({ text: 'Custa R$ 150,00 (resposta interna).' }))
      .mockResolvedValueOnce(respostaChat({ text: 'Fica R$ 150,00. Posso confirmar?' }));

    await aiAgentService.run({ accountId: ACC, agentId: 'coord-1', userMessage: 'quanto é?', conversationId: 'conv-1', shadow: true, chaveDeSombra: 'sim:conv-1' });
    expect(falas('sim:conv-1')).toEqual(['Fica R$ 150,00. Posso confirmar?']);
  });
});

/*
  ETAPA G — TETO DE FERRAMENTAS: 8 CONTADAS, NÃO 3 RODADAS.

  Um agendamento normal gasta consultar + reservar + lembrar + agendar; com 3
  rodadas o piloto respondia sem marcar. `lembrar` e consultas com parâmetros
  novos não contam. No teto, o modelo recebe o aviso e responde SEM
  ferramentas — antes devolvia outra chamada e o lead recebia texto vazio.
*/
describe('teto de ferramentas', () => {
  const chamada = (name: string, args: Record<string, unknown> = {}) =>
    respostaChat({ text: '', toolCalls: [{ id: `t-${Math.random().toString(36).slice(2, 8)}`, name, arguments: args }] });

  beforeEach(() => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
  });

  it('a ferramenta falha 8 vezes, o modelo tenta de novo 8 vezes; na nona recebe o aviso e responde sem ferramentas', async () => {
    agendaMock.agendar.mockResolvedValue({ ok: false, motivo: 'esse horário acabou de ser ocupado' });
    chatMock.mockImplementation(async (req: { toolChoice?: string }) =>
      req.toolChoice === 'none' ? respostaChat({ text: 'Esse horário foi ocupado — te passo outro.' }) : chamada('agendar', { id: 'h1' })
    );

    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sim', conversationId: 'conv-1' });

    expect(TETO_DE_FERRAMENTAS).toBe(8);
    expect(agendaMock.agendar).toHaveBeenCalledTimes(8);
    expect(r.toolCalls).toHaveLength(8);
    expect(r.execucoesDeFerramentas).toHaveLength(8);
    expect(r.execucoesDeFerramentas[0]).toMatchObject({ nome: 'agendar', argumentos: { id: 'h1' }, resultado: expect.stringContaining('NÃO marquei: esse horário acabou de ser ocupado') });
    expect(r.text).toBe('Esse horário foi ocupado — te passo outro.');
    // 1 inicial + 8 depois de cada rodada + 1 final sem ferramentas.
    expect(chatMock).toHaveBeenCalledTimes(10);
    const ultima = chatMock.mock.calls.at(-1)![0] as { toolChoice?: string; tools?: unknown[]; messages: { role: string; content: string }[] };
    expect(ultima.toolChoice).toBe('none');
    expect(ultima.tools?.length).toBeGreaterThan(0); // as definições continuam (a Anthropic exige)
    expect(ultima.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('Limite de ferramentas desta mensagem atingido') });
  });

  it('lembrar não conta no teto', async () => {
    let n = 0;
    chatMock.mockImplementation(async () => (n++ < 10 ? chamada('lembrar', { campo: 'nome', valor: 'Ana' }) : respostaChat({ text: 'Prazer, Ana!' })));
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sou a Ana' });
    expect(r.text).toBe('Prazer, Ana!');
    expect(r.toolCalls).toHaveLength(10);
    const avisos = chatMock.mock.calls.flatMap((c) => (c[0] as { messages: { content: string }[] }).messages).filter((m) => m.content?.includes('Limite de ferramentas'));
    expect(avisos).toHaveLength(0);
  });

  it('consultar_horarios com parâmetros NOVOS não conta; a mesma consulta repetida conta', async () => {
    agendaMock.consultarHorarios.mockResolvedValue({ horarios: [], avisos: [] });
    const sequencia = [
      chamada('consultar_horarios', { servico: 'Botox', periodo: 'manha' }),
      chamada('consultar_horarios', { servico: 'Botox', periodo: 'tarde' }),
      ...Array.from({ length: 9 }, () => chamada('consultar_horarios', { periodo: 'tarde', servico: 'Botox' })),
    ];
    let n = 0;
    chatMock.mockImplementation(async (req: { toolChoice?: string }) =>
      req.toolChoice === 'none' ? respostaChat({ text: 'Não achei horário à tarde.' }) : sequencia[n++]
    );
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'de tarde' });
    // 2 novas (não contam) + 8 repetidas (contam) = 10 executadas; a 11ª bate no teto.
    expect(agendaMock.consultarHorarios).toHaveBeenCalledTimes(10);
    expect(r.text).toBe('Não achei horário à tarde.');
  });
});

/*
  ETAPA G (revisão) — ESPECIALISTA EM SOMBRA.

  O coordenador em sombra consultava o especialista com shadow=false e sem a
  chave do calendário fingido: a reserva/agenda do especialista saía DE VERDADE
  no meio da simulação.
*/
describe('especialista consultado em sombra', () => {
  const consulta = () =>
    respostaChat({ text: '', toolCalls: [{ id: 'c1', name: 'consultar_especialista', arguments: { especialista: 'Agenda', pergunta: 'reserve o horário h1' } }] });

  beforeEach(() => {
    prismaMock.aiAgent.findFirst
      .mockResolvedValueOnce(agente({ id: 'coord-1', name: 'Coord', subAgentIds: ['esp-1'] }))
      .mockResolvedValueOnce(agente({ id: 'esp-1', name: 'Agenda', agenda: AGENDA_LIGADA }));
    prismaMock.aiAgent.findMany.mockResolvedValue([{ id: 'esp-1', name: 'Agenda', description: 'marca horários' }]);
    agendaMock.reservar.mockResolvedValue({ ok: true, reservaId: 'sim:h1', rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina', servico: 'Botox', expiraEm: new Date(Date.now() + 5 * 60_000), simulado: true });
    chatMock
      .mockResolvedValueOnce(consulta()) // coordenador
      .mockResolvedValueOnce(respostaChat({ text: '', toolCalls: [{ id: 'e1', name: 'reservar', arguments: { horario_id: 'h1' } }] })) // especialista pede reservar
      .mockResolvedValueOnce(respostaChat({ text: 'Reservado.' })) // especialista, final
      .mockResolvedValueOnce(respostaChat({ text: 'Reservei pra você!' })); // coordenador, final
  });

  it('em sombra, o especialista herda shadow e a chave do calendário: a reserva dele é de mentira', async () => {
    await aiAgentService.run({ accountId: ACC, agentId: 'coord-1', userMessage: 'quero às 14h', conversationId: 'conv-1', shadow: true, chaveDeSombra: 'sim:conv-1' });
    expect(agendaMock.reservar).toHaveBeenCalledTimes(1);
    expect(agendaMock.reservar.mock.calls[0][0]).toMatchObject({ shadow: true, chaveDeSombra: 'sim:conv-1', conversationId: 'conv-1' });
  });

  it('fora da sombra continua real (shadow false, sem chave)', async () => {
    await aiAgentService.run({ accountId: ACC, agentId: 'coord-1', userMessage: 'quero às 14h', conversationId: 'conv-1' });
    expect(agendaMock.reservar.mock.calls[0][0]).toMatchObject({ shadow: false, chaveDeSombra: null });
  });
});

/*
  ETAPA G (revisão) — PRAZO DO TURNO.

  O nó do fluxo desiste aos 120 s mas não cancela: o turno órfão enviava e
  agendava depois de o run ser marcado como falho. Aos 100 s `run` não inicia
  ferramenta nem rodada com ferramentas — a rodada final vai sem ferramentas.
  Relógio controlado: só `Date` é falsificado, e o avanço acontece DENTRO do
  mock (a ferramenta ou o modelo "demora" 101 s).
*/
describe('prazo do turno', () => {
  const T0 = new Date('2026-10-14T15:00:00Z');
  const andar = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const reuniao = { eventoId: 'ev-1', rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina', servico: 'Botox', etapa: null };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: AGENDA_LIGADA }));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('o prazo é de 100 s', () => {
    expect(PRAZO_DO_TURNO_MS).toBe(100_000);
  });

  it('acabou no MEIO da rodada (ferramenta lenta): a que faltava não começa, e a rodada final vai sem ferramentas', async () => {
    agendaMock.reservar.mockImplementation(async () => {
      andar(101_000);
      return { ok: true, reservaId: 'r1', rotulo: 'quinta-feira, 01/10 às 14:00', profissional: 'Dra. Marina', servico: 'Botox', expiraEm: new Date(Date.now() + 5 * 60_000) };
    });
    chatMock
      .mockResolvedValueOnce(
        respostaChat({
          text: '',
          toolCalls: [
            { id: 't1', name: 'reservar', arguments: { horario_id: 'h1' } },
            { id: 't2', name: 'agendar', arguments: { id: 'h1' } },
          ],
        })
      )
      .mockResolvedValueOnce(respostaChat({ text: 'Reservei — me confirma?' }));

    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'quero', conversationId: 'conv-1' });

    expect(agendaMock.reservar).toHaveBeenCalledTimes(1);
    expect(agendaMock.agendar).not.toHaveBeenCalled(); // não iniciou ferramenta nova depois do prazo
    expect(r.toolCalls.map((t) => t.name)).toEqual(['reservar']);
    expect(r.execucoesDeFerramentas).toHaveLength(1);
    expect(r.text).toBe('Reservei — me confirma?');
    expect(chatMock).toHaveBeenCalledTimes(2);
    const final = chatMock.mock.calls[1][0] as { toolChoice?: string; messages: { role: string; content: string }[] };
    expect(final.toolChoice).toBe('none');
    const resultados = final.messages.filter((m) => m.role === 'tool');
    expect(resultados).toHaveLength(2); // toda chamada tem o seu resultado (a API exige)
    expect(resultados[1].content).toContain('O tempo desta mensagem acabou');
  });

  it('acabou DURANTE o modelo: a rodada seguinte não executa a ferramenta pedida — vai direto à resposta final', async () => {
    chatMock.mockImplementation(async (req: { toolChoice?: string }) => {
      if (req.toolChoice === 'none') return respostaChat({ text: 'Confirmo na próxima mensagem.' });
      andar(101_000); // o modelo demorou
      return respostaChat({ text: '', toolCalls: [{ id: 't1', name: 'agendar', arguments: { id: 'h1' } }] });
    });

    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sim', conversationId: 'conv-1' });

    expect(agendaMock.agendar).not.toHaveBeenCalled();
    expect(r.toolCalls).toHaveLength(0);
    expect(r.efeitos.agendou).toBeUndefined();
    expect(r.text).toBe('Confirmo na próxima mensagem.');
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chatMock.mock.calls[1][0].toolChoice).toBe('none');
  });

  it('dentro do prazo nada muda: a ferramenta roda e a rodada seguinte ainda pode usar ferramentas', async () => {
    agendaMock.agendar.mockResolvedValue({ ok: true, reuniao, avisos: [] });
    chatMock
      .mockResolvedValueOnce(respostaChat({ text: '', toolCalls: [{ id: 't1', name: 'agendar', arguments: { id: 'h1' } }] }))
      .mockResolvedValueOnce(respostaChat({ text: 'Fechado!' }));
    const r = await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'sim', conversationId: 'conv-1' });
    expect(agendaMock.agendar).toHaveBeenCalledTimes(1);
    expect(r.text).toBe('Fechado!');
    expect(chatMock.mock.calls[1][0].toolChoice).toBeUndefined();
  });

  it('o prazo é do TURNO: o especialista consultado herda o do coordenador', async () => {
    prismaMock.aiAgent.findFirst.mockReset();
    prismaMock.aiAgent.findFirst
      .mockResolvedValueOnce(agente({ id: 'coord-1', name: 'Coord', subAgentIds: ['esp-1'] }))
      .mockResolvedValueOnce(agente({ id: 'esp-1', name: 'Agenda', agenda: AGENDA_LIGADA }));
    prismaMock.aiAgent.findMany.mockResolvedValue([{ id: 'esp-1', name: 'Agenda', description: 'marca horários' }]);
    chatMock
      .mockResolvedValueOnce(respostaChat({ text: '', toolCalls: [{ id: 'c1', name: 'consultar_especialista', arguments: { especialista: 'Agenda', pergunta: 'marque o h1' } }] }))
      // O especialista demora 101 s e pede para agendar: com o prazo do coordenador, não começa.
      .mockImplementationOnce(async () => {
        andar(101_000);
        return respostaChat({ text: '', toolCalls: [{ id: 'e1', name: 'agendar', arguments: { id: 'h1' } }] });
      })
      .mockResolvedValueOnce(respostaChat({ text: 'Não consegui marcar agora.' })) // especialista, final
      .mockResolvedValueOnce(respostaChat({ text: 'Já te confirmo.' })); // coordenador, final

    const r = await aiAgentService.run({ accountId: ACC, agentId: 'coord-1', userMessage: 'marque', conversationId: 'conv-1' });

    expect(agendaMock.agendar).not.toHaveBeenCalled();
    expect(chatMock.mock.calls[2][0].toolChoice).toBe('none'); // o especialista fechou sem ferramentas
    expect(chatMock.mock.calls[3][0].toolChoice).toBe('none'); // e o coordenador também
    expect(r.text).toBe('Já te confirmo.');
  });
});

/*
  ETAPA G — RACIOCÍNIO E MODELO.
*/
describe('raciocínio e validação do modelo', () => {
  it('o esforço de raciocínio do agente vai na chamada; sem ele vai null', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ model: 'gpt-5-mini', raciocinio: 'low' }));
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi' });
    expect(chatMock.mock.calls[0][0]).toMatchObject({ model: 'gpt-5-mini', reasoningEffort: 'low' });

    prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
    await aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'oi' });
    expect(chatMock.mock.calls[1][0].reasoningEffort).toBeNull();
  });

  it('update: raciocinio fora da lista é recusado; válido ou null é gravado', async () => {
    await expect(aiAgentService.update(ACC, 'ag-1', { raciocinio: 'turbo' as 'low' })).rejects.toThrow(/raciocinio precisa ser um de: none, minimal, low, medium, high, xhigh, max/);
    await aiAgentService.update(ACC, 'ag-1', { raciocinio: 'high' });
    expect(prismaMock.aiAgent.update.mock.calls[0][0].data).toEqual({ raciocinio: 'high' });
    await aiAgentService.update(ACC, 'ag-1', { raciocinio: null });
    expect(prismaMock.aiAgent.update.mock.calls[1][0].data).toEqual({ raciocinio: null });
  });

  it('update: o modelo é conferido no provider quando MUDA, e recusado com 400 quando não existe', async () => {
    await aiAgentService.update(ACC, 'ag-1', { model: 'gpt-5-mini' });
    expect(exigirModeloMock).toHaveBeenCalledWith({ accountId: ACC, provider: 'openai', model: 'gpt-5-mini' });

    // Mesmo modelo de antes: não confere de novo.
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ model: 'gpt-5-mini' }));
    await aiAgentService.update(ACC, 'ag-1', { model: 'gpt-5-mini', systemPrompt: 'novo' });
    expect(exigirModeloMock).toHaveBeenCalledTimes(1);

    exigirModeloMock.mockRejectedValue(new Error('Modelo "gpt-9" não existe ou a chave não tem acesso'));
    await expect(aiAgentService.update(ACC, 'ag-1', { model: 'gpt-9' })).rejects.toThrow(/não existe ou a chave não tem acesso/);
    expect(prismaMock.aiAgent.update).toHaveBeenCalledTimes(2);
  });
});
