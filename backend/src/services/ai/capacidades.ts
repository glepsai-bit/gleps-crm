/**
 * E1.2 — CAPACIDADES POR MODELO, mantidas como dado (tabela `modelos_ia`).
 *
 * Os parâmetros da chamada (temperature, max_tokens x max_completion_tokens,
 * reasoning_effort) e o preço saem daqui, não do prefixo do nome. Modelo novo
 * da OpenAI entra com uma linha (PUT /api/admin/modelos/:model), sem deploy.
 *
 * Casa o nome inteiro ou com carimbo de versão ('gpt-5-mini-2025-08-07' casa
 * com 'gpt-5-mini', mas 'gpt-5.1-mini' NÃO casa com 'gpt-5'). Fora da tabela:
 * padrão seguro de modelo de raciocínio (sem temperature, max_completion_tokens,
 * sem preço) com `cadastrado: false`.
 *
 * A tabela inteira fica em memória por 5 min — são ~30 linhas, e uma consulta
 * por mensagem do lead seria desperdício.
 */

import { prisma } from '../../config/database';
import { logger } from '../../utils/logger';
import type { AiProviderName } from './client-factory';

export const DEFAULT_MODEL: Record<AiProviderName, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-haiku-4-5-20251001',
};

export type NivelRaciocinio = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const NIVEIS_DE_RACIOCINIO: readonly NivelRaciocinio[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export type ParametroLimite = 'max_tokens' | 'max_completion_tokens';
export type RaciocinioComFerramentas = 'chat' | 'responses' | 'nao';

export interface Capacidades {
  model: string;
  provider: AiProviderName;
  aceitaTemperature: boolean;
  parametroLimite: ParametroLimite;
  /** Níveis de `reasoning_effort` que o modelo aceita. Vazio = não raciocina (ou recusa o campo). */
  niveisRaciocinio: NivelRaciocinio[];
  /**
   * Em que motor o modelo combina raciocínio (nível diferente de 'none') com ferramentas:
   * 'chat' = Chat Completions já serve; 'responses' = só pela API Responses; 'nao' = não raciocina.
   */
  raciocinioComFerramentas: RaciocinioComFerramentas;
  aceitaVerbosity: boolean;
  /** US$ por 1M de tokens. null = sem preço conhecido. */
  precoEntrada: number | null;
  precoEntradaCache: number | null;
  precoSaida: number | null;
  /** Data (AAAA-MM-DD) em que a OpenAI/Anthropic tira o modelo, quando anunciada. */
  descontinuaEm: string | null;
  /** false = modelo fora da tabela; os valores acima são o padrão seguro. */
  cadastrado: boolean;
}

export interface TokensDeUso {
  /** Tokens de entrada NÃO vindos do cache. */
  entrada: number;
  entradaCache: number;
  saida: number;
}

export interface CustoUsd {
  entrada: number;
  entradaCache: number;
  saida: number;
  total: number;
}

const TTL_MS = 5 * 60_000;
const TTL_FALHA_MS = 15_000;

/** O que pode vir depois do nome na tabela: só o carimbo de versão. */
const SUFIXO_DE_VERSAO = /^-(latest|\d{8}|\d{4}-\d{2}-\d{2})$/;

let cache: { linhas: Capacidades[]; expiraEm: number } | null = null;

export function invalidarCacheDeCapacidades(): void {
  cache = null;
}

type LinhaDoBanco = {
  model: string;
  provider: string;
  aceitaTemperature: boolean;
  parametroLimite: string;
  niveisRaciocinio: string[];
  raciocinioComFerramentas: string;
  aceitaVerbosity: boolean;
  precoEntrada: { toString(): string } | null;
  precoEntradaCache: { toString(): string } | null;
  precoSaida: { toString(): string } | null;
  descontinuaEm: Date | null;
};

const numero = (v: { toString(): string } | null): number | null => (v == null ? null : Number(v.toString()));

/** Linha do banco -> Capacidades. Exportada para as rotas admin devolverem o mesmo formato. */
export function linhaParaCapacidades(l: LinhaDoBanco): Capacidades {
  return {
    model: l.model,
    provider: (l.provider === 'anthropic' ? 'anthropic' : 'openai') as AiProviderName,
    aceitaTemperature: l.aceitaTemperature,
    parametroLimite: l.parametroLimite === 'max_tokens' ? 'max_tokens' : 'max_completion_tokens',
    niveisRaciocinio: l.niveisRaciocinio.filter((n): n is NivelRaciocinio =>
      (NIVEIS_DE_RACIOCINIO as readonly string[]).includes(n)
    ),
    raciocinioComFerramentas:
      l.raciocinioComFerramentas === 'chat' || l.raciocinioComFerramentas === 'nao'
        ? l.raciocinioComFerramentas
        : 'responses',
    aceitaVerbosity: l.aceitaVerbosity,
    precoEntrada: numero(l.precoEntrada),
    precoEntradaCache: numero(l.precoEntradaCache),
    precoSaida: numero(l.precoSaida),
    descontinuaEm: l.descontinuaEm ? l.descontinuaEm.toISOString().slice(0, 10) : null,
    cadastrado: true,
  };
}

/** Todas as linhas da tabela (cache de 5 min). Falha do banco não derruba: tabela vazia por 15 s. */
export async function tabelaDeCapacidades(): Promise<Capacidades[]> {
  const agora = Date.now();
  if (cache && cache.expiraEm > agora) return cache.linhas;
  try {
    const linhas = (await prisma.modeloIa.findMany({ orderBy: { model: 'asc' } })).map(linhaParaCapacidades);
    cache = { linhas, expiraEm: agora + TTL_MS };
    return linhas;
  } catch (err) {
    logger.error('[ai/capacidades] não foi possível ler modelos_ia; usando o padrão seguro', {
      error: err instanceof Error ? err.message.slice(0, 200) : String(err),
    });
    cache = { linhas: [], expiraEm: agora + TTL_FALHA_MS };
    return [];
  }
}

/** Padrão seguro: tratado como modelo de raciocínio novo, sem preço. */
export function capacidadesPadrao(model: string, provider: AiProviderName): Capacidades {
  if (provider === 'anthropic') {
    return {
      model,
      provider,
      aceitaTemperature: false,
      parametroLimite: 'max_tokens',
      niveisRaciocinio: [],
      raciocinioComFerramentas: 'nao',
      aceitaVerbosity: false,
      precoEntrada: null,
      precoEntradaCache: null,
      precoSaida: null,
      descontinuaEm: null,
      cadastrado: false,
    };
  }
  return {
    model,
    provider,
    aceitaTemperature: false,
    parametroLimite: 'max_completion_tokens',
    niveisRaciocinio: ['none', 'low', 'medium', 'high'],
    raciocinioComFerramentas: 'responses',
    aceitaVerbosity: false,
    precoEntrada: null,
    precoEntradaCache: null,
    precoSaida: null,
    descontinuaEm: null,
    cadastrado: false,
  };
}

/** Acha a linha pelo nome inteiro ou por nome + carimbo de versão (o maior nome que casa vence). */
export function acharCapacidades(linhas: Capacidades[], model: string): Capacidades | null {
  const m = model.trim().toLowerCase();
  const exata = linhas.find((l) => l.model.toLowerCase() === m);
  if (exata) return exata;
  let melhor: Capacidades | null = null;
  for (const l of linhas) {
    const k = l.model.toLowerCase();
    if (m.startsWith(k) && SUFIXO_DE_VERSAO.test(m.slice(k.length))) {
      if (!melhor || k.length > melhor.model.length) melhor = l;
    }
  }
  return melhor;
}

export async function capacidadesDe(model: string, provider: AiProviderName): Promise<Capacidades> {
  const linha = acharCapacidades(await tabelaDeCapacidades(), model);
  if (!linha) return capacidadesPadrao(model.trim(), provider);
  // Nome como veio (com carimbo), campos da linha cadastrada.
  return { ...linha, model: model.trim() || linha.model };
}

/**
 * Custo em US$ do uso. null quando o modelo não tem preço de entrada ou de saída (nunca 0).
 * Sem preço de cache cadastrado, o cache é cobrado como entrada normal (estimativa conservadora).
 */
export function custoDe(caps: Capacidades, uso: TokensDeUso): CustoUsd | null {
  if (caps.precoEntrada == null || caps.precoSaida == null) return null;
  const precoCache = caps.precoEntradaCache ?? caps.precoEntrada;
  const entrada = (uso.entrada * caps.precoEntrada) / 1_000_000;
  const entradaCache = (uso.entradaCache * precoCache) / 1_000_000;
  const saida = (uso.saida * caps.precoSaida) / 1_000_000;
  return { entrada, entradaCache, saida, total: entrada + entradaCache + saida };
}

// ============================================
// Validação modelo + raciocínio + ferramentas (E1.3)
// ============================================

/** Motor de chamada em uso. 1C acrescenta 'responses' quando a flag estiver ligada. */
export type MotorDeChamada = 'chat' | 'responses';

/**
 * Devolve a mensagem de erro (em português, com os níveis aceitos) quando a combinação seria
 * recusada pela API, ou null quando está tudo bem. `raciocinio` vazio/null = padrão do modelo: sempre ok.
 */
export function problemaDeRaciocinio(
  caps: Capacidades,
  raciocinio: string | null | undefined,
  opts: { usaFerramentas: boolean; motor?: MotorDeChamada }
): string | null {
  const nivel = raciocinio?.trim();
  if (!nivel) return null;
  const motor = opts.motor ?? 'chat';
  if (!(NIVEIS_DE_RACIOCINIO as readonly string[]).includes(nivel)) {
    return `raciocinio precisa ser um de: ${NIVEIS_DE_RACIOCINIO.join(', ')}`;
  }
  const aceitos = caps.niveisRaciocinio;
  if (aceitos.length === 0) {
    return `o modelo ${caps.model} não aceita nível de raciocínio; omita o campo. Níveis aceitos: nenhum.`;
  }
  if (!(aceitos as string[]).includes(nivel)) {
    return `o modelo ${caps.model} não aceita raciocinio "${nivel}". Níveis aceitos: ${aceitos.join(', ')}.`;
  }
  if (nivel !== 'none' && opts.usaFerramentas) {
    const serve =
      caps.raciocinioComFerramentas === 'chat' ||
      (caps.raciocinioComFerramentas === 'responses' && motor === 'responses');
    if (!serve) {
      const sem = aceitos.includes('none') ? 'use none ou omita o campo' : 'omita o campo';
      return `o modelo ${caps.model} não aceita raciocínio com ferramentas neste motor; ${sem}. Níveis aceitos: ${
        aceitos.includes('none') ? 'none' : 'nenhum'
      }.`;
    }
  }
  return null;
}
