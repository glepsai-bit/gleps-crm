/**
 * E3.2–E3.4 — o verificador de saída no `run`, de ponta a ponta (o modelo e a
 * agenda são dublês; as regras letra a letra estão em
 * ai/checagem-de-saida.verificador.test.ts).
 *
 * Contrato do turno: UMA regeneração no máximo, somando todas as regras; com
 * regra de efeito ela roda COM ferramentas (o modelo pode precisar chamar
 * `agendar`); na 2ª falha o código decide — a mensagem não sai (transfere com o
 * motivo interno `verificador`), a frase some, ou vale a mensagem fixa do spec.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  account: { findUnique: vi.fn(async () => ({ timezone: 'America/Sao_Paulo' })) },
  aiAgent: { findFirst: vi.fn(), findMany: vi.fn() },
  conversation: { findFirst: vi.fn() },
  message: { findMany: vi.fn(), count: vi.fn() },
}));
vi.mock('../config/database', () => ({ prisma: prismaMock }));
const loggerMock = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../utils/logger', () => ({ logger: loggerMock }));
vi.mock('./ai/knowledge-index', () => ({ search: vi.fn(async () => []), formatHitsForPrompt: vi.fn(() => '') }));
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
  ofertaDaConversa: vi.fn(),
  valorJaDito: vi.fn(),
}));
vi.mock('./agenda.service', () => ({ agendaService: agendaMock }));

import { aiAgentService, DEVOLUCAO_AGENDAR_CONFIRMADO } from './ai-agent.service';
import { calendarioSombra } from './agenda/sombra';
import { schemaDeSaida } from './provisionar/prompt';

const ACC = 'acc-1';
const FIXA = 'Vou chamar alguém da equipe para te ajudar, um instante.';
const SCHEMA = schemaDeSaida({ regras: { sempreTransferir: ['Cobrança'] } } as never);
const AGENDA_LIGADA = { ativo: true, profissionalIds: ['u-marina'], produtoIds: ['p-botox'] };

const saida = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    intencao: 'agendar',
    rota: 'respondeu',
    motivo_transferencia: null,
    motivo_encerramento: null,
    mensagem_de_resposta: 'Qual horário fica melhor?',
    resumo: 'x',
    ...over,
  });

const agente = (over: Record<string, unknown> = {}) => ({
  id: 'ag-1',
  accountId: ACC,
  name: 'Sofia',
  description: null,
  role: 'responder',
  systemPrompt: 'Você é a Sofia.',
  provider: 'openai',
  model: null,
  temperature: 0.5,
  maxTokens: 1024,
  historyLimit: 0,
  knowledgeBaseId: null,
  tools: [],
  outputSchema: SCHEMA,
  subAgentIds: null,
  httpTools: null,
  memoryFields: [],
  agenda: AGENDA_LIGADA,
  raciocinio: null,
  active: true,
  knowledgeBase: null,
  spec: {
    regras: { nuncaDizer: ['sem compromisso'] },
    servicos: [{ nome: 'Botox', valorPadrao: 150 }],
    transferencia: { mensagemAoCliente: FIXA },
  },
  ...over,
});

const respostaChat = (text: string, toolCalls: unknown[] = []) => ({
  text,
  toolCalls,
  model: 'gpt-4.1',
  provider: 'openai',
  usage: { inputTokens: 10, outputTokens: 5, usdEstimate: 0.0001, priced: true },
  finishReason: toolCalls.length ? 'tool_calls' : 'stop',
});

type Chamada = { messages: { role: string; content: string }[]; toolChoice?: string | { nome: string }; tools?: unknown[] };
const chamada = (n: number) => chatMock.mock.calls[n][0] as Chamada;

const rodar = (over: Record<string, unknown> = {}) =>
  aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'pode ser quinta às 14h', conversationId: 'conv-1', ...over });

const pendente = () => ({
  reservaId: 'res-1',
  profissionalId: 'u-marina',
  produtoId: 'p-botox',
  criadaEm: new Date(),
  inicio: new Date(Date.now() + 86_400_000),
  fim: new Date(Date.now() + 86_400_000 + 1_800_000),
  rotulo: 'quinta-feira, 14h',
  profissional: 'Dra. Marina',
  servico: 'Botox',
  expiraEm: new Date(Date.now() + 300_000),
  vencida: false,
});
/** A última fala do agente antes do turno: reservou e pediu a confirmação (PLT-04). */
const RESERVOU_E_PERGUNTOU = [
  { role: 'user' as const, content: 'quero quinta às 14h' },
  { role: 'assistant' as const, content: 'Reservei quinta às 14h com a Dra. Marina. O valor é R$ 150,00. Posso marcar?' },
];

const marcada = () => ({
  eventoId: 'ev-1',
  profissionalId: 'u-marina',
  produtoId: 'p-botox',
  inicio: new Date(Date.now() + 86_400_000),
  fim: new Date(Date.now() + 86_400_000 + 1_800_000),
  rotulo: 'quinta-feira, 14h',
  profissional: 'Dra. Marina',
  servico: 'Botox',
});

beforeEach(() => {
  vi.clearAllMocks();
  chatMock.mockReset();
  prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
  prismaMock.aiAgent.findMany.mockResolvedValue([]);
  prismaMock.message.findMany.mockResolvedValue([]);
  prismaMock.message.count.mockResolvedValue(0);
  agendaMock.catalogoDoAgente.mockResolvedValue({
    timezone: 'America/Sao_Paulo',
    configuracao: { antecedenciaMinimaMinutos: 120, janelaMaximaDias: 30, passoMinutos: 30, holdMinutos: 5, etapaAoAgendar: null },
    profissionais: [{ userId: 'u-marina', nome: 'Dra. Marina', horarios: {}, intervaloMinutos: 0, google: { conectado: true, email: null, podeEscrever: true, precisaReconectar: false, motivo: null } }],
    servicos: [{ id: 'p-botox', nome: 'Botox', duracaoMinutos: 30, valorPadrao: 150 }],
  });
  agendaMock.reservaPendente.mockResolvedValue(null);
  agendaMock.consultasMarcadas.mockResolvedValue([]);
  agendaMock.ofertaDaConversa.mockResolvedValue(null);
  agendaMock.valorJaDito.mockResolvedValue(false);
  calendarioSombra.__limparTudo();
});

describe('E3.2 — efeito anunciado sem ferramenta com sucesso', () => {
  it('1ª falha: refaz o turno COM ferramentas, com a nota do backlog; o modelo chama agendar e a fala nova sai', async () => {
    agendaMock.agendar.mockResolvedValue({
      ok: true,
      reuniao: { eventoId: 'ev-1', rotulo: 'quinta-feira, 14h', profissional: 'Dra. Marina', servico: 'Botox', etapa: null },
      avisos: [],
    });
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Pronto! Sua consulta está marcada para quinta às 14h.' })))
      .mockResolvedValueOnce(respostaChat('', [{ id: 't1', name: 'agendar', arguments: {} }]))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Marcado para quinta às 14h. Você recebe um lembrete.' })));

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(3);
    // A regeneração tem ferramentas (nada de toolChoice 'none') e a nota do backlog no fim.
    expect(chamada(1).toolChoice).toBeUndefined();
    // `messages` é o mesmo array nas três idas: a nota é a mensagem do lead logo depois da fala descartada.
    const mensagens = chamada(2).messages;
    const i = mensagens.findIndex((m) => m.role === 'user' && m.content.startsWith('Você disse que marcou'));
    expect(mensagens[i - 1].role).toBe('assistant');
    expect(mensagens[i]).toEqual({
      role: 'user',
      content:
        'Você disse que marcou, mas agendar não foi chamado com sucesso neste turno. Reescreva: se há reserva pendente, ' +
        'informe dia, hora e valor e pergunte se pode marcar.',
    });
    expect(agendaMock.agendar).toHaveBeenCalledTimes(1);
    expect(r.efeitos.agendou).toMatchObject({ eventoId: 'ev-1' });
    expect(r.structured).toMatchObject({ rota: 'respondeu', mensagem_de_resposta: 'Marcado para quinta às 14h. Você recebe um lembrete.' });
    expect(r.motivoInternoDeTransferencia).toBeUndefined();
    expect(r.verificador).toEqual([
      { regra: 'marcado_sem_agendar', trecho: 'Sua consulta está marcada para quinta às 14h.', acao: 'refez' },
    ]);
    // O custo das três idas entra no turno.
    expect(r.usage.inputTokens).toBe(30);
  });

  it('retorno 15/12: lead confirma a reserva pendente e o modelo diz "Marcado" sem agendar — o refazer FORÇA agendar', async () => {
    agendaMock.reservaPendente.mockResolvedValue(pendente());
    agendaMock.agendar.mockResolvedValue({
      ok: true,
      reuniao: { eventoId: 'ev-1', rotulo: 'quinta-feira, 14h', profissional: 'Dra. Marina', servico: 'Botox', etapa: null },
      avisos: [],
    });
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Marcado: quinta às 14h com a Dra. Marina.' })))
      .mockResolvedValueOnce(respostaChat('', [{ id: 't1', name: 'agendar', arguments: {} }]))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Marcado para quinta às 14h. Você recebe um lembrete.' })));

    const r = await rodar({ userMessage: 'sim, pode confirmar esse horário', preloadedHistory: RESERVOU_E_PERGUNTOU });

    expect(chamada(0).toolChoice).toBeUndefined();
    expect(chamada(1).toolChoice).toEqual({ nome: 'agendar' });
    // Depois da ferramenta, a ida seguinte volta ao normal (o modelo escreve a resposta).
    expect(chamada(2).toolChoice).toBeUndefined();
    expect(chamada(2).messages.some((m) => m.role === 'user' && m.content === DEVOLUCAO_AGENDAR_CONFIRMADO)).toBe(true);
    expect(agendaMock.agendar).toHaveBeenCalledTimes(1);
    expect(r.efeitos.agendou).toMatchObject({ eventoId: 'ev-1' });
    expect(r.verificador).toEqual([{ regra: 'marcado_sem_agendar', trecho: 'Marcado: quinta às 14h com a Dra. Marina.', acao: 'refez' }]);
  });

  it('PLT-04: "sim" a "quer ver outro dia?" e "na verdade prefiro à tarde" NÃO forçam agendar; "sim" ao "Posso marcar?" força', async () => {
    // Reserva de amanhã às 09:00 em Brasília (manhã): "à tarde" é outro período.
    const amanha = new Date(Date.now() + 86_400_000);
    const inicio = new Date(Date.UTC(amanha.getUTCFullYear(), amanha.getUTCMonth(), amanha.getUTCDate(), 12, 0));
    agendaMock.reservaPendente.mockResolvedValue({ ...pendente(), inicio });
    agendaMock.agendar.mockResolvedValue({
      ok: true,
      reuniao: { eventoId: 'ev-1', rotulo: 'amanhã 9h', profissional: 'Dra. Marina', servico: 'Botox', etapa: null },
      avisos: [],
    });
    const caso = async (ultimaDoAgente: string, lead: string) => {
      chatMock.mockReset();
      chatMock
        .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Marcado: amanhã às 9h com a Dra. Marina.' })))
        .mockResolvedValueOnce(respostaChat('', [{ id: 't1', name: 'agendar', arguments: {} }]))
        .mockResolvedValue(respostaChat(saida({ mensagem_de_resposta: 'Tudo certo.' })));
      await rodar({
        userMessage: lead,
        preloadedHistory: [
          { role: 'user', content: 'quero marcar botox' },
          { role: 'assistant', content: ultimaDoAgente },
        ],
      });
      return chamada(1).toolChoice;
    };
    // (a) a última fala pediu a confirmação da reserva + "sim" → força
    expect(await caso('Reservei amanhã às 9h com a Dra. Marina. O valor é R$ 150,00. Posso marcar?', 'sim')).toEqual({ nome: 'agendar' });
    // (b) a última fala ofereceu outro dia + "sim" → não força
    expect(await caso('Esse horário não serve? Quer ver outro dia?', 'sim')).toBeUndefined();
    // (c) o lead pede outro período → não força
    expect(await caso('Reservei amanhã às 9h com a Dra. Marina. O valor é R$ 150,00. Posso marcar?', 'na verdade prefiro à tarde')).toBeUndefined();
    // e outro dia/hora dito pelo lead também não
    expect(await caso('Reservei amanhã às 9h. Posso marcar?', 'pode ser às 15h?')).toBeUndefined();
  });

  it('sem reserva pendente, ou intenção que não é agendar, o refazer NÃO força ferramenta', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Sua consulta está marcada para quinta.' })))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Qual horário fica melhor?' })));
    await rodar();
    expect(chamada(1).toolChoice).toBeUndefined();

    chatMock.mockReset();
    agendaMock.reservaPendente.mockResolvedValue(pendente());
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ intencao: 'duvida', mensagem_de_resposta: 'Sua consulta está marcada para quinta.' })))
      .mockResolvedValueOnce(respostaChat(saida({ intencao: 'duvida', mensagem_de_resposta: 'Segue reservada a quinta. Posso marcar?' })));
    await rodar({ userMessage: 'quanto tempo dura?' });
    expect(chamada(1).toolChoice).toBeUndefined();
  });

  it('2ª falha: a mensagem não sai; humano com motivo interno verificador e a mensagem fixa do spec — e SÓ uma regeneração', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Segue reservada para quinta. Você recebe um lembrete.' })))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Está marcada para quinta às 14h!' })));

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(r.structured).toMatchObject({
      rota: 'humano',
      motivo_transferencia: 'verificador',
      transferir_para_humano: true,
      mensagem_de_resposta: FIXA,
    });
    expect(r.motivoInternoDeTransferencia).toBe('verificador');
    // "reservada" saiu na refeita (refez); "marcada" continuou (transferiu).
    expect(r.verificador).toHaveLength(2);
    expect(r.verificador).toEqual(
      expect.arrayContaining([
        { regra: 'marcado_sem_agendar', trecho: 'Está marcada para quinta às 14h!', acao: 'transferiu' },
        { regra: 'reservei_sem_reserva', trecho: 'Segue reservada para quinta.', acao: 'refez' },
      ])
    );
    expect(loggerMock.warn).toHaveBeenCalledWith('[verificador] segunda falha; o código corrigiu a resposta', expect.objectContaining({ acao: 'transferiu' }));
    // PLT-03: as duas respostas do modelo, em ordem, com as regras de cada uma; a última não saiu (transferiu).
    expect(r.tentativas).toEqual([
      { texto: 'Segue reservada para quinta. Você recebe um lembrete.', toolCalls: [], regras: ['reservei_sem_reserva', 'marcado_sem_agendar'] },
      { texto: 'Está marcada para quinta às 14h!', toolCalls: [], regras: ['marcado_sem_agendar'] },
    ]);
  });

  it('PLT-01: "Remarcar" sem consulta — a fala da evidência (negação no meio da frase) não refaz nem transfere', async () => {
    chatMock.mockResolvedValueOnce(
      respostaChat(saida({ mensagem_de_resposta: 'Consultei aqui e não encontrei uma consulta marcada para remarcar.' }))
    );
    const r = await rodar({ userMessage: 'preciso remarcar minha consulta de quinta' });
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.verificador).toEqual([]);
    expect(r.motivoInternoDeTransferencia).toBeUndefined();
    expect(r.structured).toMatchObject({ rota: 'respondeu' });
    expect(r.tentativas).toBeUndefined();
  });

  it('sem prazo: não refaz — vai direto para a 2ª falha', async () => {
    chatMock.mockResolvedValue(respostaChat(saida({ mensagem_de_resposta: 'Sua consulta está marcada.' })));
    const r = await rodar({ prazoEm: Date.now() - 1000 });
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.structured).toMatchObject({ rota: 'humano', mensagem_de_resposta: FIXA });
    expect(r.motivoInternoDeTransferencia).toBe('verificador');
  });

  it('a frase que só repete o que existe passa: reserva pendente ("segue reservada") e agendamento marcado', async () => {
    agendaMock.reservaPendente.mockResolvedValue(pendente());
    chatMock.mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Segue reservada a quinta às 14h. Posso marcar?' })));
    let r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.verificador).toEqual([]);

    chatMock.mockReset();
    agendaMock.reservaPendente.mockResolvedValue(null);
    agendaMock.consultasMarcadas.mockResolvedValue([marcada()]);
    chatMock.mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Sua consulta segue marcada para quinta às 14h.' })));
    r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.verificador).toEqual([]);
  });

  it('"reservei" depois de reservar com sucesso neste turno passa', async () => {
    agendaMock.reservar.mockResolvedValue({
      ok: true,
      reservaId: 'r1',
      rotulo: 'quinta-feira, 14h',
      profissional: 'Dra. Marina',
      servico: 'Botox',
      valor: 150,
      expiraEm: new Date(Date.now() + 300_000),
      simulado: false,
    });
    chatMock
      .mockResolvedValueOnce(respostaChat('', [{ id: 't1', name: 'reservar', arguments: { horario_id: 'h1' } }]))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Reservei quinta às 14h. A avaliação é R$ 150. Posso marcar?' })));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(r.verificador).toEqual([]);
  });

  it('agente SEM agenda ligada não passa pela regra de efeito', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ agenda: null }));
    chatMock.mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Sua matrícula está marcada.' })));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.verificador).toEqual([]);
  });

  it('sem schema (agente feito à mão, com agenda): a 2ª falha devolve uma saída que transfere', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ outputSchema: null, spec: null }));
    chatMock.mockResolvedValue(respostaChat('Pronto, está marcado!'));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(r.structured).toMatchObject({ rota: 'humano', transferir_para_humano: true, mensagem_de_resposta: '' });
    expect(r.motivoInternoDeTransferencia).toBe('verificador');
  });
});

describe('E3.3 — termo vetado e valor', () => {
  it('valor fora da lista: 1ª falha refaz sem ferramentas; 2ª tira a frase com o valor', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'A avaliação custa R$ 200. Qual dia fica bom?' })))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Fica por R$ 250 hoje. Qual dia fica bom?' })));

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chamada(1).toolChoice).toBe('none');
    expect(chamada(1).messages.slice(-1)[0].content).toContain('R$ 200,00');
    expect(r.structured).toMatchObject({ rota: 'respondeu', mensagem_de_resposta: 'Qual dia fica bom?' });
    expect(r.verificador).toEqual([{ regra: 'valor_nao_permitido', trecho: 'Fica por R$ 250 hoje.', acao: 'frase_removida' }]);
  });

  it('o valor do serviço e o que o lead trouxe passam', async () => {
    chatMock.mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'A avaliação custa R$ 150. Com R$ 100 de entrada, fechamos.' })));
    const r = await rodar({ userMessage: 'consigo dar R$ 100 de entrada' });
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.verificador).toEqual([]);
  });

  it('valor que está no prompt de sistema (ou no resultado de uma ferramenta) passa: só valor inventado quebra', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ systemPrompt: 'Você é a Sofia. O plano mensal custa R$ 89,90.' }));
    chatMock.mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'O plano mensal custa R$ 89,90.' })));
    let r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.verificador).toEqual([]);

    chatMock.mockReset();
    chatMock.mockResolvedValue(respostaChat(saida({ mensagem_de_resposta: 'O plano custa R$ 77.' })));
    r = await rodar();
    expect(r.verificador?.map((v) => v.regra)).toEqual(['valor_nao_permitido']);
  });

  it('a mensagem inteira é o valor errado: nada sobra e a conversa vai para humano (verificador)', async () => {
    chatMock.mockResolvedValue(respostaChat(saida({ mensagem_de_resposta: 'Custa R$ 999.' })));
    const r = await rodar();
    expect(r.structured).toMatchObject({ rota: 'humano', mensagem_de_resposta: FIXA });
    expect(r.motivoInternoDeTransferencia).toBe('verificador');
    expect(r.verificador).toEqual([{ regra: 'valor_nao_permitido', trecho: 'Custa R$ 999.', acao: 'transferiu' }]);
  });

  it('agente sem spec: a regra de valor não existe', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ spec: null }));
    chatMock.mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Custa R$ 999.' })));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.verificador).toEqual([]);
  });
});

describe('E3.4 — a mensagem da transferência', () => {
  const humano = (mensagem: string, motivo: string | null = 'item_1') =>
    respostaChat(saida({ rota: 'humano', motivo_transferencia: motivo, mensagem_de_resposta: mensagem }));

  it('com pergunta ou pedido de dado: refaz uma vez; a segunda boa sai', async () => {
    chatMock
      .mockResolvedValueOnce(humano('Vou te passar para a equipe. Qual o seu nome completo?'))
      .mockResolvedValueOnce(humano('Vou te passar para a equipe, um instante.'));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chamada(1).toolChoice).toBe('none');
    expect(r.structured).toMatchObject({ rota: 'humano', mensagem_de_resposta: 'Vou te passar para a equipe, um instante.' });
    expect(r.verificador).toEqual([
      { regra: 'transferencia_mal_formada', trecho: 'Qual o seu nome completo?', acao: 'refez' },
    ]);
    expect(r.motivoInternoDeTransferencia).toBeUndefined();
  });

  it('2ª falha: vale transferencia.mensagemAoCliente; o motivo que o modelo deu fica', async () => {
    chatMock.mockResolvedValue(humano('Vou transferir. Me envie o comprovante, por favor.', 'fora_do_escopo'));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(r.structured).toMatchObject({ rota: 'humano', motivo_transferencia: 'fora_do_escopo', mensagem_de_resposta: FIXA });
    expect(r.motivoInternoDeTransferencia).toBeUndefined();
    expect(r.verificador).toEqual([
      { regra: 'transferencia_mal_formada', trecho: 'Me envie o comprovante, por favor.', acao: 'mensagem_fixa' },
    ]);
  });

  it('mensagem de urgência curta e sem pergunta passa direto', async () => {
    chatMock.mockResolvedValueOnce(humano('Isso é urgente: procure o pronto-socorro agora. Já avisei a equipe.', 'item_1'));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.verificador).toEqual([]);
  });
});

describe('uma regeneração só, somando as regras', () => {
  it('efeito + termo vetado + pedido de dado no mesmo turno: UMA devolução com todas as frases; a 2ª falha transfere', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Está marcada! É sem compromisso.' })))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Ficou marcada, sem compromisso.' })));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(2);
    const devolucao = chamada(1).messages.slice(-1)[0].content;
    expect(devolucao).toContain('Você disse que marcou');
    expect(devolucao).toContain("Sua resposta usa 'sem compromisso'");
    expect(r.verificador?.map((v) => v.regra).sort()).toEqual(['marcado_sem_agendar', 'termo_vetado']);
    expect(r.verificador?.every((v) => v.acao === 'transferiu')).toBe(true);
  });

  it('a devolução de humano_sem_motivo passa pelas outras regras: motivo veio, mas a mensagem tem pergunta', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ rota: 'humano', motivo_transferencia: null, mensagem_de_resposta: 'Vou chamar a equipe.' })))
      .mockResolvedValueOnce(respostaChat(saida({ rota: 'humano', motivo_transferencia: 'item_1', mensagem_de_resposta: 'Vou chamar a equipe. Qual seu telefone?' })));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(r.checagemDaDecisao).toMatchObject({ regra: 'humano_sem_motivo', resolveu: true });
    expect(r.structured).toMatchObject({ rota: 'humano', motivo_transferencia: 'item_1', mensagem_de_resposta: FIXA });
    expect(r.verificador).toEqual(
      expect.arrayContaining([
        { regra: 'humano_sem_motivo', trecho: 'rota humano sem motivo_transferencia', acao: 'refez' },
        { regra: 'transferencia_mal_formada', trecho: 'Qual seu telefone?', acao: 'mensagem_fixa' },
      ])
    );
  });

  it('nada quebrado: verificador é [] e é uma ida só', async () => {
    chatMock.mockResolvedValueOnce(respostaChat(saida()));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.verificador).toEqual([]);
  });
});

describe('E3.5 — promessa sem ação, nome de ferramenta e data inventada', () => {
  it('promessa sem ação: refaz COM ferramentas; a 2ª promessa transfere com verificador', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Vou consultar de novo e reservar para você.' })))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Vou verificar e te retorno.' })));

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chamada(1).toolChoice).toBeUndefined(); // refeita com ferramentas
    expect(r.structured).toMatchObject({ rota: 'humano', motivo_transferencia: 'verificador', mensagem_de_resposta: FIXA });
    expect(r.motivoInternoDeTransferencia).toBe('verificador');
    expect(r.verificador).toEqual([{ regra: 'promessa_sem_acao', trecho: 'Vou verificar e te retorno.', acao: 'transferiu' }]);
  });

  it('promessa na 1ª, fala concreta na 2ª: sai a nova, registrada como refez', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Vou verificar e te retorno.' })))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Não tenho vaga na quinta. Posso na sexta de manhã?' })));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(r.structured).toMatchObject({ rota: 'respondeu', mensagem_de_resposta: 'Não tenho vaga na quinta. Posso na sexta de manhã?' });
    expect(r.verificador).toEqual([{ regra: 'promessa_sem_acao', trecho: 'Vou verificar e te retorno.', acao: 'refez' }]);
  });

  it('nome de ferramenta: sai sem a frase, sem gastar regeneração, com alerta', async () => {
    chatMock.mockResolvedValueOnce(
      respostaChat(saida({ mensagem_de_resposta: 'Tenho quinta às 14h. Usei a consultar_horarios para conferir. Serve?' }))
    );
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.structured).toMatchObject({ rota: 'respondeu', mensagem_de_resposta: 'Tenho quinta às 14h. Serve?' });
    expect(r.verificador).toEqual([
      { regra: 'nome_de_ferramenta', trecho: 'Usei a consultar_horarios para conferir.', acao: 'frase_removida' },
    ]);
    // PLT-03: a original e a que o código montou (sem a frase).
    expect(r.tentativas).toEqual([
      { texto: 'Tenho quinta às 14h. Usei a consultar_horarios para conferir. Serve?', toolCalls: [], regras: ['nome_de_ferramenta'] },
      { texto: 'Tenho quinta às 14h. Serve?', toolCalls: [], regras: [], porCodigo: true },
    ]);
    expect(loggerMock.warn).toHaveBeenCalledWith('[verificador] segunda falha; o código corrigiu a resposta', expect.objectContaining({ regras: ['nome_de_ferramenta'] }));
  });

  it('data inventada: refaz com ferramentas; a data que o lead trouxe e a que a consulta devolveu passam', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Tenho vaga em 22/12 às 15h. Serve?' })))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Tenho vaga na quinta às 14h. Serve?' })));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chamada(1).toolChoice).toBeUndefined();
    expect(r.verificador).toEqual([{ regra: 'data_inventada', trecho: 'Tenho vaga em 22/12 às 15h.', acao: 'refez' }]);

    chatMock.mockReset();
    chatMock.mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Combinado, dia 22/12 às 15h. Serve?' })));
    const ok = await rodar({ userMessage: 'pode ser dia 22 às 15h' });
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(ok.verificador).toEqual([]);
  });

  it('PLT-05: "quinta" do lead → a quinta que `quando` resolve passa; outra quinta quebra', async () => {
    const { interpretarQuando } = await import('./agenda/quando');
    const dia = interpretarQuando('quinta', new Date(), 'America/Sao_Paulo')!.dia!; // a mesma função, o mesmo relógio
    const [, mes, d] = dia.split('-');
    chatMock.mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: `Não encontrei consulta para quinta-feira, ${d}/${mes}.` })));
    const ok = await rodar({ userMessage: 'preciso remarcar minha consulta de quinta' });
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(ok.verificador).toEqual([]);

    chatMock.mockReset();
    const outra = new Date(new Date(`${dia}T12:00:00Z`).getTime() + 7 * 86_400_000).toISOString().slice(0, 10);
    const [, mes2, d2] = outra.split('-');
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: `Tenho quinta-feira, ${d2}/${mes2} às 14h.` })))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Qual período fica melhor?' })));
    const quebra = await rodar({ userMessage: 'pode ser quinta' });
    expect(quebra.verificador).toEqual([expect.objectContaining({ regra: 'data_inventada', acao: 'refez' })]);
  });

  it('data inventada na 2ª vez: a mensagem não sai (verificador)', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Tenho vaga em 22/12 às 15h.' })))
      .mockResolvedValueOnce(respostaChat(saida({ mensagem_de_resposta: 'Então 23/12 às 10h.' })));
    const r = await rodar();
    expect(r.structured).toMatchObject({ rota: 'humano', motivo_transferencia: 'verificador', mensagem_de_resposta: FIXA });
    expect(r.verificador?.[0]).toMatchObject({ regra: 'data_inventada', acao: 'transferiu' });
  });
});
