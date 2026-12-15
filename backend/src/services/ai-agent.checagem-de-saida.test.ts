/**
 * 02/12 — pedido do kit, item K: `regras.nuncaDizer` e a checagem de saída no `run`.
 *
 * A resposta que traz um termo vetado pelo cliente (sem "não" logo antes) volta
 * ao modelo UMA vez, numa rodada sem ferramentas, com a frase do pedido. Com
 * schema, só `mensagem_de_resposta` é trocada: rota e resumo ficam os da
 * primeira resposta. A regra do texto (acento, começo de palavra, negação) está
 * em ai/checagem-de-saida.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  // O run lê o fuso da conta pro bloco AGORA do prompt.
  account: { findUnique: vi.fn(async () => ({ timezone: 'America/Sao_Paulo' })) },
  aiAgent: { findFirst: vi.fn(), findMany: vi.fn() },
  conversation: { findFirst: vi.fn() },
  message: { findMany: vi.fn(), count: vi.fn() },
}));

vi.mock('../config/database', () => ({ prisma: prismaMock }));
const loggerMock = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../utils/logger', () => ({ logger: loggerMock }));
vi.mock('./ai/knowledge-index', () => ({
  search: vi.fn(async () => []),
  formatHitsForPrompt: vi.fn(() => ''),
}));

const chatMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/chat', () => ({ chat: chatMock }));

import { aiAgentService } from './ai-agent.service';

const ACC = 'acc-1';
const DEVOLUCAO = "Sua resposta usa 'sem compromisso', que este cliente não permite. Reescreva sem ele.";

const SCHEMA = {
  type: 'object',
  properties: {
    mensagem_de_resposta: { type: 'string' },
    rota: { type: 'string', enum: ['respondeu', 'humano'] },
    resumo: { type: 'string' },
  },
  required: ['mensagem_de_resposta', 'rota'],
};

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
  outputSchema: null,
  subAgentIds: null,
  active: true,
  knowledgeBase: null,
  // O spec gravado pelo provisionamento: é dele que a checagem lê os termos.
  spec: { regras: { nuncaDizer: ['sem compromisso', 'gratuita'] } },
  ...over,
});

const respostaChat = (text: string) => ({
  text,
  toolCalls: [],
  model: 'gpt-4.1',
  provider: 'openai',
  usage: { inputTokens: 10, outputTokens: 5, usdEstimate: 0.0001, priced: true },
  finishReason: 'stop',
});

type Chamada = { messages: { role: string; content: string }[]; toolChoice?: string };
/** O pedido da n-ésima ida ao modelo. `messages` é o MESMO array em todas as idas do turno. */
const chamada = (n: number) => chatMock.mock.calls[n][0] as Chamada;

const rodar = (over: Record<string, unknown> = {}) =>
  aiAgentService.run({ accountId: ACC, agentId: 'ag-1', userMessage: 'nossa, R$ 150? vou pensar', ...over });

beforeEach(() => {
  vi.clearAllMocks();
  chatMock.mockReset();
  prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
  prismaMock.aiAgent.findMany.mockResolvedValue([]);
  prismaMock.message.findMany.mockResolvedValue([]);
  prismaMock.message.count.mockResolvedValue(0);
});

describe('checagem de saída — regras.nuncaDizer', () => {
  it('sem schema: a resposta com termo vetado volta UMA vez, sem ferramentas, com a frase do pedido; sai a reescrita', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat('Entendo. A avaliação é sem compromisso de seguir com tratamento.'))
      .mockResolvedValueOnce(respostaChat('Entendo. A avaliação é uma consulta completa, e você decide depois.'));

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chamada(0).toolChoice).toBeUndefined();
    // A devolução: a resposta do modelo e, logo depois, a frase do pedido — numa rodada SEM ferramentas.
    expect(chamada(1).messages.slice(-2)).toEqual([
      { role: 'assistant', content: 'Entendo. A avaliação é sem compromisso de seguir com tratamento.' },
      { role: 'user', content: DEVOLUCAO },
    ]);
    expect(chamada(1).toolChoice).toBe('none');
    expect(r.text).toBe('Entendo. A avaliação é uma consulta completa, e você decide depois.');
    expect(r.checagemDeSaida).toEqual({
      regra: 'termo_vetado',
      termos: ['sem compromisso'],
      resolveu: true,
      respostaOriginal: 'Entendo. A avaliação é sem compromisso de seguir com tratamento.',
    });
    // As duas idas ao modelo entram no custo do turno.
    expect(r.usage.inputTokens).toBe(20);
  });

  it('com schema: só mensagem_de_resposta é trocada — rota e resumo ficam os da primeira resposta', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ outputSchema: SCHEMA }));
    const primeira = { mensagem_de_resposta: 'Pode vir sem compromisso: a avaliação é R$ 150.', rota: 'respondeu', resumo: 'objeção de valor' };
    chatMock
      .mockResolvedValueOnce(respostaChat(JSON.stringify(primeira)))
      // A reescrita tenta mudar a decisão também: não pode.
      .mockResolvedValueOnce(
        respostaChat(JSON.stringify({ mensagem_de_resposta: 'A avaliação é R$ 150, e você decide depois se segue.', rota: 'humano', resumo: 'outra' }))
      );

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chamada(1).messages.slice(-2)).toEqual([
      { role: 'assistant', content: JSON.stringify(primeira) },
      { role: 'user', content: DEVOLUCAO },
    ]);
    const esperado = { mensagem_de_resposta: 'A avaliação é R$ 150, e você decide depois se segue.', rota: 'respondeu', resumo: 'objeção de valor' };
    expect(r.structured).toEqual(esperado);
    expect(JSON.parse(r.text)).toEqual(esperado);
    expect(r.attempts).toBe(1);
    expect(r.checagemDeSaida).toEqual({
      regra: 'termo_vetado',
      termos: ['sem compromisso'],
      resolveu: true,
      respostaOriginal: primeira.mensagem_de_resposta,
    });
  });

  it('a reescrita ainda traz termo vetado (E3.3): não há segunda devolução — a frase com o termo sai, e a checagem diz que não resolveu', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat('É sem compromisso.'))
      .mockResolvedValueOnce(respostaChat('Posso te explicar a avaliação. É gratuita e sem compromisso. Qual dia fica bom?'));

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(r.text).toBe('Posso te explicar a avaliação. Qual dia fica bom?');
    expect(r.checagemDeSaida).toEqual({
      regra: 'termo_vetado',
      termos: ['sem compromisso'],
      resolveu: false,
      respostaOriginal: 'É sem compromisso.',
    });
    expect(r.verificador).toEqual([
      { regra: 'termo_vetado', trecho: 'É gratuita e sem compromisso.', acao: 'frase_removida' },
    ]);
  });

  it('2ª falha com a mensagem inteira vetada: a mensagem não sai, transfere com o motivo interno verificador e usa a mensagem fixa do spec', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(
      agente({ spec: { regras: { nuncaDizer: ['sem compromisso'] }, transferencia: { mensagemAoCliente: 'Vou chamar alguém da equipe.' } } })
    );
    chatMock.mockResolvedValue(respostaChat('É sem compromisso.'));

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(r.text).toBe('Vou chamar alguém da equipe.');
    expect(r.structured).toMatchObject({ rota: 'humano', transferir_para_humano: true, mensagem_de_resposta: 'Vou chamar alguém da equipe.' });
    expect(r.motivoInternoDeTransferencia).toBe('verificador');
    expect(r.verificador).toEqual([{ regra: 'termo_vetado', trecho: 'É sem compromisso.', acao: 'transferiu' }]);
  });

  it('uma ida ao modelo só: termo negado logo antes, agente sem spec (feito à mão) e especialista consultado (depth 1)', async () => {
    chatMock.mockResolvedValue(respostaChat('Não é sem compromisso: a avaliação é uma consulta paga.'));
    let r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.checagemDeSaida).toBeNull();
    expect(r.text).toBe('Não é sem compromisso: a avaliação é uma consulta paga.');

    chatMock.mockClear();
    chatMock.mockResolvedValue(respostaChat('A avaliação é sem compromisso.'));
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ spec: null }));
    r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.checagemDeSaida).toBeNull();

    // O especialista responde ao coordenador; é a resposta do coordenador que vai ao lead e é conferida.
    chatMock.mockClear();
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
    r = await rodar({ depth: 1 });
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.checagemDeSaida).toBeNull();
  });

  it('sem reescrita aproveitável (erro do provedor, texto vazio, prazo do turno acabado): a frase vetada sai do texto, sem derrubar o turno', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat('Olá! A avaliação é sem compromisso.'))
      .mockRejectedValueOnce(new Error('provider caiu'));
    let r = await rodar();
    expect(r.text).toBe('Olá!');
    expect(r.checagemDeSaida).toMatchObject({ resolveu: false, respostaOriginal: 'Olá! A avaliação é sem compromisso.' });

    chatMock.mockReset();
    chatMock.mockResolvedValueOnce(respostaChat('Olá! É sem compromisso.')).mockResolvedValueOnce(respostaChat('   '));
    r = await rodar();
    expect(r.text).toBe('Olá!');
    expect(r.checagemDeSaida).toMatchObject({ resolveu: false });

    // Prazo acabado: a devolução nem acontece — mais uma ida ao modelo estouraria o tempo do nó do fluxo.
    chatMock.mockReset();
    chatMock.mockResolvedValue(respostaChat('Olá! É sem compromisso.'));
    r = await rodar({ prazoEm: Date.now() - 1000 });
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.text).toBe('Olá!');
    expect(r.checagemDeSaida).toMatchObject({ resolveu: false, termos: ['sem compromisso'] });
  });

  it('com schema, reescrita fora do formato: vale a primeira resposta, só sem a frase vetada', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ outputSchema: SCHEMA }));
    const primeira = { mensagem_de_resposta: 'Olá! É sem compromisso.', rota: 'respondeu' };
    chatMock.mockResolvedValueOnce(respostaChat(JSON.stringify(primeira))).mockResolvedValueOnce(respostaChat('sem JSON aqui'));

    const r = await rodar();

    expect(r.structured).toEqual({ mensagem_de_resposta: 'Olá!', rota: 'respondeu' });
    expect(r.checagemDeSaida).toMatchObject({ resolveu: false, respostaOriginal: 'Olá! É sem compromisso.' });
  });
});
