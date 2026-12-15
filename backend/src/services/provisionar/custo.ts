/**
 * Tokens e custo do relatório do simulador (E1.6 / E6.2).
 *
 * Regra de ouro: custo desconhecido é `null`, nunca 0. Um modelo sem preço na
 * tabela de capacidades faz o turno, a conversa e o resumo inteiros virarem
 * `custoUsd: null` — somar 0 esconderia que o número está incompleto.
 */

export interface TokensDoRelatorio {
  entrada: number;
  entradaCache: number;
  saida: number;
}

export interface CustoDoRelatorio {
  entrada: number;
  entradaCache: number;
  saida: number;
  total: number;
}

/** O que o chat devolve em `usage` (campos novos do dev-1A + os antigos, que continuam). */
export interface UsageBruto {
  inputTokens?: number;
  outputTokens?: number;
  usdEstimate?: number;
  priced?: boolean;
  entrada?: number;
  entradaCache?: number;
  saida?: number;
  custo?: CustoDoRelatorio | null;
}

export const TOKENS_ZERO: TokensDoRelatorio = { entrada: 0, entradaCache: 0, saida: 0 };
export const CUSTO_ZERO: CustoDoRelatorio = { entrada: 0, entradaCache: 0, saida: 0, total: 0 };

const ARREDONDA = 1e6;
const r6 = (n: number) => Math.round(n * ARREDONDA) / ARREDONDA;

export function arredondarCusto(c: CustoDoRelatorio): CustoDoRelatorio {
  return { entrada: r6(c.entrada), entradaCache: r6(c.entradaCache), saida: r6(c.saida), total: r6(c.total) };
}

/** Lê o `usage` de uma execução do agente; cai nos campos antigos se os novos não vierem. */
export function lerUsage(u: UsageBruto | null | undefined): { tokens: TokensDoRelatorio; custoUsd: CustoDoRelatorio | null } {
  if (!u) return { tokens: { ...TOKENS_ZERO }, custoUsd: null };
  const tokens: TokensDoRelatorio = {
    entrada: u.entrada ?? u.inputTokens ?? 0,
    entradaCache: u.entradaCache ?? 0,
    saida: u.saida ?? u.outputTokens ?? 0,
  };
  let custo: CustoDoRelatorio | null;
  if (u.custo !== undefined) {
    custo = u.custo;
  } else if (u.priced === false) {
    custo = null;
  } else {
    const total = u.usdEstimate ?? 0;
    custo = { entrada: total, entradaCache: 0, saida: 0, total };
  }
  return { tokens, custoUsd: custo ? arredondarCusto(custo) : null };
}

export function somarTokens(lista: TokensDoRelatorio[]): TokensDoRelatorio {
  const s = { ...TOKENS_ZERO };
  for (const t of lista) {
    s.entrada += t.entrada;
    s.entradaCache += t.entradaCache;
    s.saida += t.saida;
  }
  return s;
}

/** Soma custos; qualquer `null` na lista faz o total ser `null`. Lista vazia = zeros (nada foi gasto). */
export function somarCustos(lista: (CustoDoRelatorio | null)[]): CustoDoRelatorio | null {
  const s = { ...CUSTO_ZERO };
  for (const c of lista) {
    if (!c) return null;
    s.entrada += c.entrada;
    s.entradaCache += c.entradaCache;
    s.saida += c.saida;
    s.total += c.total;
  }
  return arredondarCusto(s);
}
