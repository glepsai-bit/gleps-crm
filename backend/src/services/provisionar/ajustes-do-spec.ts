/**
 * E1.7 e E5.3 — dois ajustes que o spec faz no que vai ao modelo, lidos do spec GRAVADO no agente:
 *  - `agente.verbosidade` (low | medium | high): mandado como `verbosity`/`text.verbosity` quando o
 *    modelo aceita (tabela de capacidades). O 400 de quem pede num modelo que não aceita é do provisionamento.
 *  - `ferramentas.<nome>.complemento` (até 300 caracteres): acrescentado à descrição da ferramenta.
 *
 * Spec sem o campo = nada muda (as duas funções devolvem null / a mesma lista).
 */

import type { ChatToolDef, Verbosidade } from '../ai/chat';

const VERBOSIDADES: readonly string[] = ['low', 'medium', 'high'];

export const MAX_COMPLEMENTO_DA_FERRAMENTA = 300;

/** Ferramentas do agente que aceitam complemento no spec. */
export const FERRAMENTAS_COM_COMPLEMENTO = [
  'consultar_horarios',
  'reservar',
  'agendar',
  'minha_reuniao',
  'remarcar',
  'cancelar',
  'lembrar',
  'buscar_conhecimento',
] as const;

const objeto = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export function lerVerbosidadeDoSpec(spec: unknown): Verbosidade | null {
  const v = objeto(objeto(spec)?.agente)?.verbosidade;
  return typeof v === 'string' && VERBOSIDADES.includes(v) ? (v as Verbosidade) : null;
}

export function lerComplementosDoSpec(spec: unknown): Record<string, string> {
  const ferramentas = objeto(objeto(spec)?.ferramentas);
  const saida: Record<string, string> = {};
  if (!ferramentas) return saida;
  for (const [nome, cfg] of Object.entries(ferramentas)) {
    const c = objeto(cfg)?.complemento;
    if (typeof c === 'string' && c.trim()) saida[nome] = c.trim().slice(0, MAX_COMPLEMENTO_DA_FERRAMENTA);
  }
  return saida;
}

/** Acrescenta o complemento à descrição de cada ferramenta que tem um. Sem complemento: a mesma lista. */
export function aplicarComplementos(tools: ChatToolDef[], spec: unknown): ChatToolDef[] {
  const comp = lerComplementosDoSpec(spec);
  if (Object.keys(comp).length === 0) return tools;
  return tools.map((t) => (comp[t.name] ? { ...t, description: `${t.description}\n${comp[t.name]}` } : t));
}
