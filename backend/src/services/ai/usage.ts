/**
 * Uso (tokens e custo) de uma chamada ao modelo, e a soma entre chamadas do mesmo turno.
 *
 * Módulo neutro de propósito (sem import de chat.ts): os testes do agente mockam `./ai/chat`
 * só com `chat`, e um valor importado de módulo mockado chega como proxy que lança ao ser lido.
 */

export interface CustoPorTipo {
  entrada: number;
  entradaCache: number;
  saida: number;
  total: number;
}

export interface ChatUsage {
  /** Total de tokens de entrada (entrada + entradaCache). Campo antigo, mantido. */
  inputTokens: number;
  outputTokens: number;
  /** Igual a `custo.total`, ou 0 quando o modelo não tem preço (`priced: false`). */
  usdEstimate: number;
  /** false quando o modelo não tem preço na tabela: `custo` é null e usdEstimate 0. */
  priced: boolean;
  /** Tokens de entrada fora do cache. */
  entrada: number;
  /** Tokens de entrada lidos do cache de prompt. */
  entradaCache: number;
  saida: number;
  /** US$ por tipo de token; null quando algum preço é desconhecido (nunca 0). */
  custo: CustoPorTipo | null;
}

export function usageVazio(): ChatUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    usdEstimate: 0,
    priced: true,
    entrada: 0,
    entradaCache: 0,
    saida: 0,
    custo: { entrada: 0, entradaCache: 0, saida: 0, total: 0 },
  };
}

/** Soma `b` em `a` (mutando `a`). Um preço desconhecido em qualquer parcela deixa `custo` null. */
export function somarUsage(a: ChatUsage, b: ChatUsage): ChatUsage {
  a.inputTokens += b.inputTokens ?? 0;
  a.outputTokens += b.outputTokens ?? 0;
  a.usdEstimate += b.usdEstimate ?? 0;
  a.entrada += b.entrada ?? 0;
  a.entradaCache += b.entradaCache ?? 0;
  a.saida += b.saida ?? 0;
  if (!b.priced) a.priced = false;
  if (a.custo && b.custo) {
    a.custo = {
      entrada: a.custo.entrada + b.custo.entrada,
      entradaCache: a.custo.entradaCache + b.custo.entradaCache,
      saida: a.custo.saida + b.custo.saida,
      total: a.custo.total + b.custo.total,
    };
  } else {
    a.custo = null;
  }
  return a;
}
