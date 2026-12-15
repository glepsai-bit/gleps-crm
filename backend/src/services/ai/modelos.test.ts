/**
 * ETAPA G — o modelo existe, e a chave alcança ele?
 *
 * O que está em jogo: a listagem da OpenAI só roda uma vez por conta+chave a
 * cada 10 min; 401 (chave inválida) bloqueia com mensagem de chave; 403
 * (sem permissão de listar), rede fora e conta sem chave NÃO bloqueiam.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const listMock = vi.hoisted(() => vi.fn());
const getOpenAIMock = vi.hoisted(() => vi.fn());
const resolveKeyMock = vi.hoisted(() => vi.fn());

vi.mock('./client-factory', () => {
  class AiKeyMissingError extends Error {}
  return {
    getOpenAI: getOpenAIMock,
    resolveKey: resolveKeyMock,
    AiKeyMissingError,
  };
});
vi.mock('../../utils/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { validarModelo, exigirModeloValido, invalidarCacheDeModelos, __limparCacheDeModelos, modelosDaConta } from './modelos';
import { AiKeyMissingError } from './client-factory';

const ACC = 'acc-1';

/** A lista paginada do SDK: um async iterable. */
function pagina(ids: string[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const id of ids) yield { id };
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __limparCacheDeModelos();
  resolveKeyMock.mockResolvedValue({ key: 'sk-x', source: 'account' });
  getOpenAIMock.mockResolvedValue({ models: { list: listMock } });
  listMock.mockResolvedValue(pagina(['gpt-4.1', 'gpt-4.1-mini', 'gpt-5-mini', 'gpt-4o-mini']));
});

describe('OpenAI', () => {
  it('modelo da lista passa; fora da lista é recusado com a mensagem do contrato', async () => {
    expect(await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-5-mini' })).toEqual({ ok: true, model: 'gpt-5-mini', verificado: true });
    const r = await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-5-ultra' });
    expect(r).toMatchObject({ ok: false, codigo: 'MODELO_INEXISTENTE' });
    expect((r as { motivo: string }).motivo).toBe('Modelo "gpt-5-ultra" não existe ou a chave não tem acesso. Confira o nome do modelo e a chave de IA da conta.');
  });

  it('a listagem roda UMA vez por conta em 10 min — e invalidar derruba o cache', async () => {
    await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-4.1' });
    await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-4.1-mini' });
    await validarModelo({ accountId: ACC, provider: 'openai', model: 'nao-existe' });
    expect(listMock).toHaveBeenCalledTimes(1);

    // Outra conta, outra chave: lista de novo.
    await validarModelo({ accountId: 'acc-2', provider: 'openai', model: 'gpt-4.1' });
    expect(listMock).toHaveBeenCalledTimes(2);

    invalidarCacheDeModelos(ACC);
    await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-4.1' });
    expect(listMock).toHaveBeenCalledTimes(3);
  });

  it('401 = chave INVÁLIDA: bloqueia dizendo isso (não "modelo não existe")', async () => {
    listMock.mockRejectedValue(Object.assign(new Error('Incorrect API key'), { status: 401 }));
    const r = await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-4.1' });
    expect(r).toMatchObject({ ok: false, codigo: 'CHAVE_SEM_ACESSO' });
    expect((r as { motivo: string }).motivo).toContain('chave OpenAI da conta é inválida');
    expect((r as { motivo: string }).motivo).not.toContain('não existe');
    await expect(exigirModeloValido({ accountId: ACC, provider: 'openai', model: 'gpt-4.1' })).rejects.toThrow(/é inválida/);
  });

  it('403 (chave restrita, sem permissão de listar) NÃO bloqueia: passa sem conferir, com aviso', async () => {
    listMock.mockRejectedValue(Object.assign(new Error('insufficient permissions'), { status: 403 }));
    const r = await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-4.1' });
    expect(r).toMatchObject({ ok: true, model: 'gpt-4.1', verificado: false });
    expect((r as { aviso: string }).aviso).toContain('não tem permissão para listar os modelos');
  });

  it('o cache é por CHAVE: trocar a chave da conta lista de novo, sem ninguém invalidar', async () => {
    await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-4.1' });
    await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-4.1-mini' });
    expect(listMock).toHaveBeenCalledTimes(1);

    // A chave mudou (Integrações / PUT /accounts): o cache da chave antiga não vale.
    resolveKeyMock.mockResolvedValue({ key: 'sk-outra-chave', source: 'account' });
    listMock.mockResolvedValue(pagina(['gpt-4.1']));
    const nova = await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-5-mini' });
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(nova).toMatchObject({ ok: false, codigo: 'MODELO_INEXISTENTE' }); // a chave nova NÃO alcança o gpt-5-mini

    // Voltar à chave antiga reencontra a entrada dela (ainda dentro dos 10 min).
    resolveKeyMock.mockResolvedValue({ key: 'sk-x', source: 'account' });
    expect(await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-5-mini' })).toMatchObject({ ok: true, verificado: true });
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it('rede fora NÃO bloqueia: passa sem conferir, com aviso', async () => {
    listMock.mockRejectedValue(Object.assign(new Error('ECONNRESET'), { status: undefined }));
    const r = await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-4.1' });
    expect(r).toMatchObject({ ok: true, verificado: false });
    expect((r as { aviso: string }).aviso).toContain('Não foi possível conferir');
  });

  it('conta sem chave NÃO bloqueia: não há o que conferir', async () => {
    resolveKeyMock.mockRejectedValue(new AiKeyMissingError('openai'));
    const r = await validarModelo({ accountId: ACC, provider: 'openai', model: 'gpt-4.1' });
    expect(r).toMatchObject({ ok: true, verificado: false });
    expect(listMock).not.toHaveBeenCalled();
  });

  it('modelo vazio = padrão do provider: sempre ok, sem listar', async () => {
    expect(await validarModelo({ accountId: ACC, provider: 'openai', model: '' })).toMatchObject({ ok: true, verificado: true });
    expect(await validarModelo({ accountId: ACC, provider: 'openai', model: null })).toMatchObject({ ok: true });
    expect(listMock).not.toHaveBeenCalled();
  });
});

describe('Anthropic — tabela fixa por família', () => {
  it('aceita as famílias conhecidas, com ou sem data; recusa o resto', async () => {
    for (const m of ['claude-haiku-4-5-20251001', 'claude-opus-4-1', 'claude-sonnet-5', 'claude-fable-5-1']) {
      expect((await validarModelo({ accountId: ACC, provider: 'anthropic', model: m })).ok, m).toBe(true);
    }
    expect((await validarModelo({ accountId: ACC, provider: 'anthropic', model: 'claude-6' })).ok).toBe(false);
    expect((await validarModelo({ accountId: ACC, provider: 'anthropic', model: 'gpt-4.1' })).ok).toBe(false);
    expect(getOpenAIMock).not.toHaveBeenCalled();
  });
});

describe('exigirModeloValido', () => {
  it('lança 400 com a mensagem; devolve o resultado quando passa', async () => {
    await expect(exigirModeloValido({ accountId: ACC, provider: 'openai', model: 'nope' })).rejects.toThrow(/Modelo "nope" não existe ou a chave não tem acesso/);
    const r = await exigirModeloValido({ accountId: ACC, provider: 'openai', model: 'gpt-4.1' });
    expect(r.verificado).toBe(true);
  });
});

/*
  E1.3 — modelo + raciocínio + ferramentas conferidos contra a tabela de capacidades.
  A combinação que a API recusaria é 400 no provisionamento, nunca na conversa com o lead.
*/
describe('raciocínio x modelo (E1.3)', () => {
  const pedir = (model: string, raciocinio: string | null, extra: Record<string, unknown> = {}) =>
    exigirModeloValido({ accountId: ACC, provider: 'openai', model, raciocinio, usaFerramentas: true, campoRaciocinio: 'agente.raciocinio', ...extra });

  beforeEach(() => {
    listMock.mockResolvedValue(pagina(['gpt-4.1', 'gpt-5.2', 'gpt-5.4-mini', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-5-mini', 'gpt-9-novo']));
  });

  it('gpt-5.4-mini com "low" + ferramentas forçado no motor chat: 400 no campo agente.raciocinio, com os níveis aceitos', async () => {
    const err = await pedir('gpt-5.4-mini', 'low', { motor: 'chat' }).catch((e) => e);
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.message).toContain('agente.raciocinio');
    expect(err.message).toContain('gpt-5.4-mini');
    expect(err.message).toContain('Níveis aceitos: none');
    expect(err.details).toMatchObject({ campo: 'agente.raciocinio', raciocinioComFerramentas: 'responses' });
  });

  it('gpt-5.4-mini com "none" ou sem o campo passa; com "low" passa quando o motor for Responses', async () => {
    await expect(pedir('gpt-5.4-mini', 'none')).resolves.toBeDefined();
    await expect(pedir('gpt-5.4-mini', null)).resolves.toBeDefined();
    await expect(pedir('gpt-5.4-mini', 'low', { motor: 'responses' })).resolves.toBeDefined();
    await expect(pedir('gpt-5.4-mini', 'low', { usaFerramentas: false })).resolves.toBeDefined();
  });

  it('modelo que só raciocina com ferramentas pela Responses vai pra ela sozinho: low/max passam sem flag', async () => {
    await expect(pedir('gpt-5.4-mini', 'low')).resolves.toBeDefined();
    await expect(pedir('gpt-6-luna', 'low')).resolves.toBeDefined();
    await expect(pedir('gpt-6.1-terra', 'max')).resolves.toBeDefined();
  });

  it('gpt-5.2 aceita low com ferramentas no chat; gpt-6* forçado no chat é recusado (retorno 15/12)', async () => {
    await expect(pedir('gpt-5.2', 'low')).resolves.toBeDefined();
    const err = await pedir('gpt-6-luna', 'low', { motor: 'chat' }).catch((e) => e);
    expect(err.statusCode).toBe(400);
    expect(err.details).toMatchObject({ campo: 'agente.raciocinio', raciocinioComFerramentas: 'responses' });
    await expect(pedir('gpt-6-luna', 'none')).resolves.toBeDefined();
    await expect(pedir('gpt-6-luna', null)).resolves.toBeDefined();
    await expect(pedir('gpt-6-luna', 'low', { motor: 'responses' })).resolves.toBeDefined();
    await expect(pedir('gpt-6.1-terra', 'max', { motor: 'responses' })).resolves.toBeDefined();
  });

  it('nível que o modelo não tem é 400 com a lista (sem conversão minimal -> low); modelo que não raciocina recusa o campo', async () => {
    const e1 = await pedir('gpt-5.2', 'minimal').catch((e) => e);
    expect(e1.statusCode).toBe(400);
    expect(e1.message).toMatch(/não aceita raciocinio "minimal"/);
    expect(e1.message).toContain('none, low, medium, high, xhigh');
    const e2 = await pedir('gpt-4.1', 'low').catch((e) => e);
    expect(e2.statusCode).toBe(400);
    expect(e2.message).toMatch(/não aceita nível de raciocínio/);
    await expect(pedir('gpt-5-mini', 'minimal')).resolves.toBeDefined();
  });

  it('modelo fora da tabela: padrão seguro — "none" passa, "low" com ferramentas é recusado', async () => {
    await expect(pedir('gpt-9-novo', 'none')).resolves.toBeDefined();
    const err = await pedir('gpt-9-novo', 'low').catch((e) => e);
    expect(err.statusCode).toBe(400);
    expect(err.details.cadastrado).toBe(false);
  });
});

describe('modelosDaConta', () => {
  it('cruza a lista da chave com a tabela: disponível, indisponível e fora da tabela (padrão seguro)', async () => {
    listMock.mockResolvedValue(pagina(['gpt-4.1', 'gpt-4.1-2025-04-14', 'gpt-6-luna', 'gpt-9-novo', 'text-embedding-3-small', 'whisper-1']));
    const lista = await modelosDaConta(ACC);
    const por = Object.fromEntries(lista.map((m) => [m.model, m]));
    expect(por['gpt-4.1']).toMatchObject({ disponivelNaChave: true, capacidades: { cadastrado: true, precoEntrada: 2 } });
    expect(por['gpt-6-luna'].disponivelNaChave).toBe(true);
    expect(por['gpt-9-novo']).toMatchObject({ disponivelNaChave: true, capacidades: { cadastrado: false } });
    expect(por['gpt-5-mini']).toMatchObject({ disponivelNaChave: false });
    expect(por['gpt-4.1-2025-04-14']).toBeUndefined();
    expect(por['text-embedding-3-small']).toBeUndefined();
    expect(por['whisper-1']).toBeUndefined();
    expect(por['claude-opus-5']).toBeUndefined();
  });

  it('sem chave: devolve a tabela com disponivelNaChave null', async () => {
    resolveKeyMock.mockRejectedValue(new AiKeyMissingError('openai'));
    const lista = await modelosDaConta(ACC);
    expect(lista.length).toBeGreaterThan(10);
    expect(lista.every((m) => m.disponivelNaChave === null)).toBe(true);
  });
});
