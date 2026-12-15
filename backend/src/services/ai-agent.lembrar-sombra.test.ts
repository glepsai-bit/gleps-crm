/** E6.7 — `lembrar` no simulador grava e devolve a memória em RAM (nada vai ao banco). */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  // O run lê o fuso da conta pro bloco AGORA do prompt (T-039).
  account: { findUnique: vi.fn(async () => ({ timezone: 'America/Sao_Paulo' })) },
  aiAgent: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
  conversation: { findFirst: vi.fn(), update: vi.fn() },
  contact: { findFirst: vi.fn(), update: vi.fn() },
  message: { findMany: vi.fn(), count: vi.fn() },
}));

vi.mock('../config/database', () => ({ prisma: prismaMock }));
vi.mock('../utils/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('./ai/knowledge-index', () => ({
  search: vi.fn(async () => []),
  loadOverview: vi.fn(async () => null),
  formatHitsForPrompt: vi.fn(() => ''),
  formatBusinessContext: vi.fn(() => ''),
  formatBaseIndex: vi.fn(() => ''),
}));

const chatMock = vi.hoisted(() => vi.fn());
vi.mock('./ai/chat', () => ({ chat: chatMock }));

import { AVAILABLE_TOOLS } from './ai-agent.service';
import { calendarioSombra } from './agenda/sombra';

const agente = { id: 'ag-1', name: 'Marcus' } as never;

describe('lembrar em sombra (E6.7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calendarioSombra.__limparTudo();
  });

  it('grava na memória da conversa simulada, com autoria, sem tocar no banco', async () => {
    const saida = await AVAILABLE_TOOLS.lembrar.execute(
      { campo: 'decisor', valor: 'a sócia' },
      { accountId: 'acc-1', agent: agente, chaveDeSombra: 'sim-1' }
    );
    expect(saida).toBe('Guardado: decisor = a sócia');
    expect(calendarioSombra.memoria('sim-1', 'memoria').decisor).toMatchObject({ v: 'a sócia', por: 'Marcus' });
    expect(prismaMock.contact.update).not.toHaveBeenCalled();
    expect(prismaMock.conversation.update).not.toHaveBeenCalled();
  });

  it('campo de sessão vai para a memória de conversa; conversas simuladas não se misturam', async () => {
    await AVAILABLE_TOOLS.lembrar.execute(
      { campo: 'objecao_atual', valor: 'preço' },
      {
        accountId: 'acc-1',
        agent: agente,
        chaveDeSombra: 'sim-1',
        camposDeMemoria: [{ chave: 'objecao_atual', descricao: 'x', escopo: 'sessao' }],
      }
    );
    expect(calendarioSombra.memoria('sim-1', 'sessao').objecao_atual).toMatchObject({ v: 'preço' });
    expect(calendarioSombra.memoria('sim-1', 'memoria')).toEqual({});
    expect(calendarioSombra.memoria('sim-2', 'sessao')).toEqual({});
  });

  it('sem chave de sombra e sem contato, continua "nada foi guardado"', async () => {
    const saida = await AVAILABLE_TOOLS.lembrar.execute({ campo: 'a', valor: 'b' }, { accountId: 'acc-1', agent: agente });
    expect(saida).toContain('nada foi guardado');
  });
});
