/**
 * E3.1 — regra `humano_sem_motivo` da checagem de saída, no `run`.
 *
 * Rota `humano` sem `motivo_transferencia` volta ao modelo UMA vez (JSON inteiro
 * de novo, sem ferramentas). A segunda resposta vale se vier com motivo ou em
 * outra rota; se vier sem motivo de novo, o motor mantém a transferência com o
 * motivo interno `verificador` e registra. Agente sem o campo no schema
 * (antigo, feito à mão) não passa pela regra.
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
import { schemaDeSaida } from './provisionar/prompt';
import { DEVOLUCAO_HUMANO_SEM_MOTIVO } from './ai/checagem-de-saida';

const ACC = 'acc-1';

const SCHEMA = schemaDeSaida({ regras: { sempreTransferir: ['Cobrança'] } } as never);
const SCHEMA_ANTIGO = {
  type: 'object',
  properties: {
    mensagem_de_resposta: { type: 'string' },
    rota: { type: 'string', enum: ['respondeu', 'humano'] },
  },
  required: ['mensagem_de_resposta', 'rota'],
};
const saida = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    intencao: 'duvida',
    rota: 'humano',
    motivo_transferencia: null,
    motivo_encerramento: null,
    mensagem_de_resposta: 'Vou te passar para a equipe.',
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
  active: true,
  knowledgeBase: null,
  // O spec gravado pelo provisionamento: é dele que a checagem lê os termos.
  spec: { regras: { nuncaDizer: [] } },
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

describe('checagem de saída — humano_sem_motivo (E3.1)', () => {
  it('humano sem motivo volta UMA vez, sem ferramentas; a segunda resposta, com motivo, é a que vale', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida()))
      .mockResolvedValueOnce(respostaChat(saida({ motivo_transferencia: 'item_1' })));

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chamada(1).toolChoice).toBe('none');
    expect(chamada(1).messages.slice(-2)).toEqual([
      { role: 'assistant', content: saida() },
      { role: 'user', content: DEVOLUCAO_HUMANO_SEM_MOTIVO },
    ]);
    expect(r.structured).toMatchObject({ rota: 'humano', motivo_transferencia: 'item_1' });
    expect(r.motivoInternoDeTransferencia).toBeUndefined();
    expect(r.checagemDaDecisao).toEqual({
      regra: 'humano_sem_motivo',
      resolveu: true,
      motivoInterno: null,
      respostaOriginal: { rota: 'humano', motivo_transferencia: null },
    });
  });

  it('o modelo pode mudar de ideia: a segunda resposta em "respondeu" vale (era transferência indevida)', async () => {
    chatMock
      .mockResolvedValueOnce(respostaChat(saida({ intencao: 'preco' })))
      .mockResolvedValueOnce(respostaChat(saida({ intencao: 'preco', rota: 'respondeu', mensagem_de_resposta: 'A avaliação é R$ 150.' })));
    const r = await rodar();
    expect(r.structured).toMatchObject({ rota: 'respondeu', mensagem_de_resposta: 'A avaliação é R$ 150.' });
    expect(r.checagemDaDecisao).toMatchObject({ resolveu: true });
  });

  it('sem motivo nas duas respostas: não há terceira ida; transfere com o motivo interno "verificador" e registra', async () => {
    chatMock.mockResolvedValue(respostaChat(saida()));

    const r = await rodar();

    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(r.structured).toMatchObject({ rota: 'humano', motivo_transferencia: null });
    expect(r.motivoInternoDeTransferencia).toBe('verificador');
    expect(r.checagemDaDecisao).toMatchObject({ resolveu: false, motivoInterno: 'verificador' });
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining('motivo interno "verificador"'),
      expect.objectContaining({ agentId: 'ag-1' })
    );
  });

  it('a segunda resposta quebrada (erro do provedor ou JSON fora do enum) também cai em "verificador"', async () => {
    chatMock.mockResolvedValueOnce(respostaChat(saida())).mockRejectedValueOnce(new Error('provider caiu'));
    let r = await rodar();
    expect(r.motivoInternoDeTransferencia).toBe('verificador');

    chatMock.mockReset();
    chatMock
      .mockResolvedValueOnce(respostaChat(saida()))
      .mockResolvedValueOnce(respostaChat(saida({ motivo_transferencia: 'verificador' })));
    r = await rodar();
    expect(r.motivoInternoDeTransferencia).toBe('verificador');
  });

  it('humano COM motivo, respondeu e encerrou não passam pela regra: uma ida só', async () => {
    for (const s of [
      saida({ motivo_transferencia: 'fora_do_escopo' }),
      saida({ rota: 'respondeu' }),
      saida({ rota: 'encerrou', motivo_encerramento: 'pediu_parar' }),
    ]) {
      chatMock.mockReset();
      chatMock.mockResolvedValue(respostaChat(s));
      const r = await rodar();
      expect(chatMock).toHaveBeenCalledTimes(1);
      expect(r.checagemDaDecisao).toBeNull();
    }
  });

  it('o modelo omitiu os campos null: completa com null em vez de gastar a autocorreção', async () => {
    chatMock.mockResolvedValue(
      respostaChat(JSON.stringify({ intencao: 'saudacao', rota: 'respondeu', mensagem_de_resposta: 'Oi!', resumo: 'x' }))
    );
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.attempts).toBe(1);
    expect(r.structured).toMatchObject({ motivo_transferencia: null, motivo_encerramento: null });
  });

  it('o modelo omitiu intencao e resumo: o turno segue (intencao vira "outro"), sem autocorreção nem erro', async () => {
    chatMock.mockResolvedValue(respostaChat(JSON.stringify({ rota: 'respondeu', mensagem_de_resposta: 'Oi!' })));
    const r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.structured).toMatchObject({ intencao: 'outro', resumo: '', motivo_transferencia: null });
  });

  it('agente antigo (schema sem motivo_transferencia) e especialista (depth 1): regra desligada', async () => {
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente({ outputSchema: SCHEMA_ANTIGO }));
    chatMock.mockResolvedValue(respostaChat(JSON.stringify({ rota: 'humano', mensagem_de_resposta: 'Já te passo.' })));
    let r = await rodar();
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.checagemDaDecisao).toBeNull();
    expect(r.motivoInternoDeTransferencia).toBeUndefined();

    chatMock.mockClear();
    prismaMock.aiAgent.findFirst.mockResolvedValue(agente());
    chatMock.mockResolvedValue(respostaChat(saida()));
    r = await rodar({ depth: 1 });
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(r.checagemDaDecisao).toBeNull();
  });
});
