/**
 * E1.4 — cliente da API Responses (OpenAI) com o mesmo contrato de `chat()`.
 *
 * Por que existe: a família GPT-5 recente só combina FERRAMENTAS com RACIOCÍNIO pela Responses
 * (Chat Completions devolve 400). Atrás da flag `IA_MOTOR` (ver ai/motor.ts); o caminho Chat
 * Completions continua o padrão até a bateria do kit medir.
 *
 * Decisões:
 * - O HISTÓRICO ENTRE TURNOS é montado pela plataforma (mensagens do banco) — nunca por uma cadeia
 *   de respostas guardada no provedor.
 * - DENTRO do turno o raciocínio segue entre as chamadas de ferramenta. Dois modos (`IA_RESPONSES_STORE`):
 *     * padrão `false` (store:false, compatível com retenção zero): a resposta traz os itens de
 *       raciocínio CIFRADOS (`include: reasoning.encrypted_content`); eles voltam em `ChatResult.estado`
 *       e o chamador os devolve na mensagem assistant seguinte (`ChatMessage.estado`), e nós os
 *       reenviamos antes das function_calls. Nada fica guardado na OpenAI.
 *     * `true` (store:true): usa `previous_response_id` e manda só os itens novos (resultados de
 *       ferramenta). A OpenAI guarda a resposta (retenção padrão da conta, ~30 dias). Se o chamador
 *       não devolver o estado, cai para reenviar o histórico inteiro, sem encadear.
 * - Ferramentas: function tools; `strict:true` só quando o schema já cumpre as regras do modo estrito
 *   (todas as propriedades obrigatórias, additionalProperties:false) — as ferramentas HTTP do admin
 *   têm schema livre e viram `strict:false` em vez de 400.
 * - Saída: o mesmo json_schema do Chat Completions (`text.format`), strict:false como lá.
 * - Parâmetros vêm da tabela de capacidades: `max_output_tokens`, `reasoning.effort` (só se o nível
 *   consta na tabela), `temperature` só se aceita.
 */

import type OpenAI from 'openai';
import { getOpenAI } from './client-factory';
import { logger } from '../../utils/logger';
import { custoDe, type Capacidades, type NivelRaciocinio } from './capacidades';
import type { ChatRequest, ChatResult, ChatToolCall } from './chat';
import type { ChatUsage } from './usage';

/** Estado opaco do turno que o chamador devolve na mensagem assistant seguinte. */
export interface EstadoResponses {
  /** Só com store:true. */
  responseId?: string;
  /** Itens de raciocínio (com encrypted_content) e function_calls desta resposta, como a API os devolveu. */
  itens: Array<Record<string, unknown>>;
}

const PISO_LIMITE_RACIOCINIO = 8192;
const FATOR_LIMITE_RACIOCINIO = 4;

export function responsesComStore(): boolean {
  return process.env.IA_RESPONSES_STORE?.trim().toLowerCase() === 'true';
}

/** O schema já cumpre o modo estrito da OpenAI (todo objeto fechado e com todas as props obrigatórias)? */
export function schemaEhEstrito(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.every(schemaEhEstrito);
  if (typeof schema !== 'object' || schema === null) return true;
  const n = schema as Record<string, unknown>;
  if (n.properties && typeof n.properties === 'object') {
    const chaves = Object.keys(n.properties as object);
    const req = Array.isArray(n.required) ? (n.required as string[]) : [];
    if (n.additionalProperties !== false) return false;
    if (!chaves.every((k) => req.includes(k))) return false;
  } else if (n.type === 'object' && n.additionalProperties !== false) {
    return false;
  }
  return Object.values(n).every(schemaEhEstrito);
}

type Item = Record<string, unknown>;

function estadoDe(m: { estado?: unknown }): EstadoResponses | null {
  const e = m.estado as EstadoResponses | undefined;
  return e && Array.isArray(e.itens) ? e : null;
}

/** Mensagens da plataforma -> itens de entrada da Responses (e o `previous_response_id`, se der para encadear). */
export function montarEntrada(
  mensagens: ChatRequest['messages'],
  comStore: boolean
): { input: Item[]; previousResponseId?: string } {
  let inicio = 0;
  let previousResponseId: string | undefined;
  if (comStore) {
    for (let i = mensagens.length - 1; i >= 0; i--) {
      const e = estadoDe(mensagens[i]);
      if (mensagens[i].role === 'assistant' && e?.responseId) {
        previousResponseId = e.responseId;
        inicio = i + 1;
        break;
      }
    }
  }
  const input: Item[] = [];
  for (const m of mensagens.slice(inicio)) {
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.toolCallId ?? '', output: m.content });
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      const e = estadoDe(m);
      if (e) {
        // Os itens da própria resposta (raciocínio + texto + function_calls), na ordem original.
        input.push(...e.itens);
      } else {
        if (m.content) input.push({ role: 'assistant', content: m.content });
        for (const t of m.toolCalls) {
          input.push({ type: 'function_call', call_id: t.id, name: t.name, arguments: JSON.stringify(t.arguments) });
        }
      }
    } else {
      input.push({ role: m.role, content: m.content });
    }
  }
  return { input, previousResponseId };
}

function parseArgs(raw: string, nome: string): Record<string, unknown> {
  try {
    const p = JSON.parse(raw || '{}');
    return typeof p === 'object' && p !== null ? p : {};
  } catch {
    logger.warn('[ai/responses] argumentos de ferramenta com JSON inválido', { toolName: nome });
    return {};
  }
}

function usageDe(caps: Capacidades, u: Array<{ entrada: number; cache: number; saida: number }>): ChatUsage {
  const entradaTotal = u.reduce((s, x) => s + x.entrada, 0);
  const cache = u.reduce((s, x) => s + x.cache, 0);
  const saida = u.reduce((s, x) => s + x.saida, 0);
  const uso = { entrada: entradaTotal - cache, entradaCache: cache, saida };
  const custo = custoDe(caps, uso);
  if (!custo) logger.warn('[ai/responses] modelo sem preço na tabela — custo não estimado', { model: caps.model });
  return {
    inputTokens: entradaTotal,
    outputTokens: saida,
    usdEstimate: custo?.total ?? 0,
    priced: custo !== null,
    entrada: uso.entrada,
    entradaCache: cache,
    saida,
    custo,
  };
}

export async function chatResponses(
  req: ChatRequest,
  model: string,
  timeoutMs: number,
  caps: Capacidades
): Promise<ChatResult> {
  const client = await getOpenAI(req.accountId, timeoutMs);
  const comStore = responsesComStore();
  const { input, previousResponseId } = montarEntrada(req.messages, comStore);

  const body: Record<string, unknown> = { model, input, store: comStore };
  if (req.system) body.instructions = req.system;
  if (previousResponseId) body.previous_response_id = previousResponseId;
  if (!comStore) body.include = ['reasoning.encrypted_content'];

  // Mesma regra do Chat Completions: nos modelos que contam o pensar no limite, o limite do agente é o da resposta.
  const limite = req.maxTokens ?? 1024;
  body.max_output_tokens =
    caps.parametroLimite === 'max_completion_tokens'
      ? Math.max(limite * FATOR_LIMITE_RACIOCINIO, PISO_LIMITE_RACIOCINIO)
      : limite;
  if (caps.aceitaTemperature && req.temperature !== undefined) body.temperature = req.temperature;

  let esforco: NivelRaciocinio | undefined;
  if (req.reasoningEffort) {
    if (caps.niveisRaciocinio.includes(req.reasoningEffort)) esforco = req.reasoningEffort;
    else {
      logger.warn('[ai/responses] nível de raciocínio fora da tabela do modelo — campo omitido', {
        model: caps.model,
        pedido: req.reasoningEffort,
        aceitos: caps.niveisRaciocinio,
      });
    }
  }
  if (esforco) body.reasoning = { effort: esforco };

  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      strict: schemaEhEstrito(t.parameters),
    }));
    if (req.toolChoice === 'none') body.tool_choice = 'none';
    else if (typeof req.toolChoice === 'object') body.tool_choice = { type: 'function', name: req.toolChoice.nome };
  }
  if (req.jsonSchema) {
    body.text = { format: { type: 'json_schema', name: req.jsonSchema.name, schema: req.jsonSchema.schema, strict: schemaEhEstrito(req.jsonSchema.schema) } };
  }

  if (req.verbosity && caps.aceitaVerbosity) {
    body.text = { ...((body.text as Record<string, unknown> | undefined) ?? {}), verbosity: req.verbosity };
  }

  const chamar = (b: Record<string, unknown>) =>
    client.responses.create(b as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming);

  let res = await chamar(body);
  const usos = [lerUso(res)];

  // O raciocínio comeu o orçamento todo e não sobrou resposta: UMA nova tentativa, pensando pouco e com o dobro.
  if (res.status === 'incomplete' && res.incomplete_details?.reason === 'max_output_tokens' && !res.output_text?.trim() && !temFuncao(res)) {
    logger.warn('[ai/responses] raciocínio esgotou o limite sem resposta — repetindo uma vez com esforço baixo', {
      model,
      limite: body.max_output_tokens,
    });
    const segunda: Record<string, unknown> = { ...body, max_output_tokens: (body.max_output_tokens as number) * 2 };
    if (caps.niveisRaciocinio.includes('low')) segunda.reasoning = { effort: 'low' };
    res = await chamar(segunda);
    usos.push(lerUso(res));
  }

  let text = '';
  const toolCalls: ChatToolCall[] = [];
  const itens: Item[] = [];
  for (const item of res.output ?? []) {
    const it = item as unknown as Item;
    if (it.type === 'message') {
      for (const c of (it.content as Array<{ type: string; text?: string; refusal?: string }>) ?? []) {
        if (c.type === 'output_text') text += c.text ?? '';
      }
      itens.push({ type: 'message', role: 'assistant', content: it.content });
    } else if (it.type === 'function_call') {
      const nome = String(it.name);
      toolCalls.push({ id: String(it.call_id), name: nome, arguments: parseArgs(String(it.arguments ?? ''), nome) });
      itens.push({ type: 'function_call', call_id: it.call_id, name: it.name, arguments: it.arguments });
    } else if (it.type === 'reasoning') {
      itens.push(it);
    }
  }

  const estado: EstadoResponses = { itens, ...(comStore && res.id ? { responseId: res.id } : {}) };
  const finishReason =
    res.status === 'incomplete'
      ? res.incomplete_details?.reason === 'max_output_tokens'
        ? 'length'
        : (res.incomplete_details?.reason ?? 'incomplete')
      : toolCalls.length
        ? 'tool_calls'
        : 'stop';

  return {
    text,
    toolCalls,
    model: res.model || model,
    provider: 'openai',
    usage: usageDe(caps, usos),
    finishReason,
    estado,
  };
}

function temFuncao(res: { output?: unknown[] }): boolean {
  return (res.output ?? []).some((i) => (i as { type?: string }).type === 'function_call');
}

function lerUso(res: { usage?: unknown }): { entrada: number; cache: number; saida: number } {
  const u = (res.usage ?? {}) as {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
  };
  return { entrada: u.input_tokens ?? 0, cache: u.input_tokens_details?.cached_tokens ?? 0, saida: u.output_tokens ?? 0 };
}
