/**
 * T-027 Fase 1 — chamada de chat unificada (OpenAI + Anthropic).
 *
 * O provider layer do warmup só sabe "gerar uma frase". O atendimento precisa
 * de três coisas que ele não tem: histórico de conversa, FERRAMENTAS (function
 * calling) e SAÍDA ESTRUTURADA validada — que é o que o `Output_Parser` do n8n
 * faz hoje.
 *
 * O formato aqui é neutro de propósito: o executor de nó `ai.agent` não pode
 * saber qual provider a conta escolheu. Cada adapter traduz pro SDK e devolve
 * o mesmo `ChatResult`.
 */

import type OpenAI from 'openai';
import type Anthropic from '@anthropic-ai/sdk';
import { getOpenAI, getAnthropic, type AiProviderName } from './client-factory';
import { logger } from '../../utils/logger';
import { AppError } from '../../utils/errors';
import { capacidadesDe, custoDe, DEFAULT_MODEL, NIVEIS_DE_RACIOCINIO, type Capacidades, type NivelRaciocinio } from './capacidades';
import type { ChatUsage } from './usage';
import { motorEfetivo, type MotorDeChamada } from './motor';
import { chatResponses, schemaEhEstrito } from './responses';

const DEFAULT_TIMEOUT_MS = 60_000;

export { DEFAULT_MODEL };

export interface ChatToolDef {
  name: string;
  description: string;
  /** JSON Schema dos argumentos. */
  parameters: Record<string, unknown>;
}

export interface ChatToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  /**
   * `system` no fim do histórico: dado que o CÓDIGO calculou para este turno (o
   * bloco <estado> da agenda). Fica depois do histórico para o prefixo do
   * prompt continuar igual entre turnos (cache). Na Anthropic vai como `user`.
   */
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string;
  /** role='assistant' que pediu ferramentas */
  toolCalls?: ChatToolCall[];
  /** role='tool' — id da chamada que este resultado responde */
  toolCallId?: string;
  /** role='assistant': `ChatResult.estado` da chamada que gerou esta mensagem, devolvido como veio (motor Responses: raciocínio dentro do turno). */
  estado?: unknown;
}

/** Esforço de raciocínio ('none' a 'max'); quais níveis cada modelo aceita vem da tabela modelos_ia. */
export type ReasoningEffort = NivelRaciocinio;
export type Verbosidade = 'low' | 'medium' | 'high';
export const VERBOSIDADES: readonly Verbosidade[] = ['low', 'medium', 'high'];
export const REASONING_EFFORTS: readonly ReasoningEffort[] = NIVEIS_DE_RACIOCINIO;

export interface ChatRequest {
  accountId: string;
  provider: AiProviderName;
  model?: string;
  system?: string;
  messages: ChatMessage[];
  tools?: ChatToolDef[];
  /** JSON Schema da resposta. Presente = saída estruturada obrigatória. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  temperature?: number;
  maxTokens?: number;
  /**
   * Só vai pro modelo cuja tabela (`niveisRaciocinio`) lista o nível; pros
   * outros o campo é omitido — mandar `reasoning_effort` pro gpt-4.1 é 400.
   * A recusa explícita é da validação no provisionamento/PATCH, não daqui.
   */
  reasoningEffort?: ReasoningEffort | null;
  /**
   * E1.7 — `verbosity` (low | medium | high) do agente. Só vai se a tabela marca `aceitaVerbosity`
   * (Chat Completions: `verbosity`; Responses: `text.verbosity`); nos outros modelos é omitido.
   */
  verbosity?: Verbosidade | null;
  /**
   * 'none' = as ferramentas continuam declaradas (o histórico tem tool_use,
   * e a Anthropic exige a definição), mas o modelo NÃO pode chamá-las: é a
   * rodada final quando o teto de ferramentas estourou.
   * `{ nome }` = o modelo TEM que chamar essa ferramenta (o verificador usa no refazer de
   * `marcado_sem_agendar` com reserva pendente: o lead confirmou, falta só `agendar`).
   */
  toolChoice?: 'auto' | 'none' | { nome: string };
  /** Força o motor desta chamada (agente/simulação); omitido = flag da conta/global (ai/motor.ts). Só OpenAI tem Responses. */
  motor?: MotorDeChamada;
  timeoutMs?: number;
}

export type { ChatUsage } from './usage';
export { usageVazio, somarUsage } from './usage';

export interface ChatResult {
  text: string;
  toolCalls: ChatToolCall[];
  model: string;
  provider: AiProviderName;
  usage: ChatUsage;
  finishReason: string;
  /** Estado opaco para devolver em `ChatMessage.estado` da mensagem assistant que carrega estes toolCalls (motor Responses). */
  estado?: unknown;
}

// ============================================
// Custo e parâmetros: tudo vem da tabela `modelos_ia` (ai/capacidades.ts)
// ============================================

function montarUsage(caps: Capacidades, uso: { entrada: number; entradaCache: number; saida: number }): ChatUsage {
  const custo = custoDe(caps, uso);
  if (!custo) {
    logger.warn('[ai/chat] modelo sem preço na tabela — custo não estimado', { model: caps.model });
  }
  return {
    inputTokens: uso.entrada + uso.entradaCache,
    outputTokens: uso.saida,
    usdEstimate: custo?.total ?? 0,
    priced: custo !== null,
    entrada: uso.entrada,
    entradaCache: uso.entradaCache,
    saida: uso.saida,
    custo,
  };
}

/**
 * Teto de `max_completion_tokens` nos modelos que contam os tokens de PENSAR no limite: o limite
 * do agente (1024) é o da RESPOSTA — então vai 4x, com piso de 8192; com 2048 o gpt-5 ainda
 * gastava tudo pensando e devolvia `finish_reason: length` com texto vazio.
 */
const PISO_COMPLETION_RACIOCINIO = 8192;
const FATOR_COMPLETION_RACIOCINIO = 4;

/**
 * O `reasoning_effort` que o modelo aceita, ou undefined (não manda o campo).
 *
 * Chat Completions + ferramentas em modelo que só raciocina com ferramentas pela Responses
 * (`raciocinioComFerramentas !== 'chat'`, ex.: gpt-5.4-mini, gpt-6-luna): vai `none` EXPLÍCITO.
 * Omitir não basta — o padrão do provedor nesses modelos não é `none`, e a OpenAI devolve 400
 * ("Function tools with reasoning_effort are not supported ... set reasoning_effort to 'none'").
 */
export function esforcoDeRaciocinio(
  caps: Capacidades,
  pedido: ReasoningEffort | null | undefined,
  comFerramentas = false
): ReasoningEffort | undefined {
  // Só modelo da tabela: fora dela o padrão seguro lista 'none', mas o modelo pode nem raciocinar.
  if (comFerramentas && caps.cadastrado && caps.raciocinioComFerramentas !== 'chat' && caps.niveisRaciocinio.includes('none')) {
    if (pedido && pedido !== 'none') {
      logger.warn('[ai/chat] modelo não raciocina com ferramentas no Chat Completions — indo com none', {
        model: caps.model,
        pedido,
      });
    }
    return 'none';
  }
  if (!pedido) return undefined;
  if (!caps.niveisRaciocinio.includes(pedido)) {
    logger.warn('[ai/chat] nível de raciocínio fora da tabela do modelo — campo omitido', {
      model: caps.model,
      pedido,
      aceitos: caps.niveisRaciocinio,
    });
    return undefined;
  }
  return pedido;
}

// ============================================
// Entrada única
// ============================================

export async function chat(req: ChatRequest): Promise<ChatResult> {
  const model = req.model?.trim() || DEFAULT_MODEL[req.provider];
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (req.provider === 'anthropic') return chatAnthropic(req, model, timeoutMs, await capacidadesDe(model, 'anthropic'));
  if (req.provider === 'openai') {
    const caps = await capacidadesDe(model, 'openai');
    if (motorEfetivo({ accountId: req.accountId, motor: req.motor, raciocinioComFerramentas: caps.cadastrado ? caps.raciocinioComFerramentas : null }) === 'responses') {
      return chatResponses(req, model, timeoutMs, caps);
    }
    return chatOpenAI(req, model, timeoutMs, caps);
  }
  throw new AppError(`Provider de IA desconhecido: ${req.provider}`, 400);
}

// ============================================
// OpenAI
// ============================================

async function chatOpenAI(
  req: ChatRequest,
  model: string,
  timeoutMs: number,
  caps: Capacidades
): Promise<ChatResult> {
  const client = await getOpenAI(req.accountId, timeoutMs);

  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  if (req.system) messages.push({ role: 'system', content: req.system });

  for (const m of req.messages) {
    if (m.role === 'tool') {
      messages.push({ role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content });
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      messages.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((t) => ({
          id: t.id,
          type: 'function' as const,
          function: { name: t.name, arguments: JSON.stringify(t.arguments) },
        })),
      });
    } else {
      messages.push({ role: m.role as 'user' | 'assistant' | 'system', content: m.content });
    }
  }

  const body: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = { model, messages };
  // Parâmetros por capacidade (tabela), nunca por prefixo do nome.
  if (caps.parametroLimite === 'max_completion_tokens') {
    body.max_completion_tokens = Math.max(
      (req.maxTokens ?? 1024) * FATOR_COMPLETION_RACIOCINIO,
      PISO_COMPLETION_RACIOCINIO
    );
  } else {
    body.max_tokens = req.maxTokens ?? 1024;
  }
  if (caps.aceitaTemperature && req.temperature !== undefined) body.temperature = req.temperature;
  const esforco = esforcoDeRaciocinio(caps, req.reasoningEffort, !!req.tools?.length);
  // O SDK ainda tipa só até 'high'; a tabela (modelos_ia) é a fonte dos níveis aceitos.
  if (esforco) body.reasoning_effort = esforco as OpenAI.Chat.ChatCompletionCreateParams['reasoning_effort'];
  if (req.verbosity && caps.aceitaVerbosity) {
    (body as unknown as Record<string, unknown>).verbosity = req.verbosity;
  }
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    if (req.toolChoice === 'none') body.tool_choice = 'none';
    else if (typeof req.toolChoice === 'object') body.tool_choice = { type: 'function', function: { name: req.toolChoice.nome } };
  }
  if (req.jsonSchema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: req.jsonSchema.name,
        schema: req.jsonSchema.schema,
        // strict exige additionalProperties:false e todas as props em `required`
        // em todo nível. O schema vem do usuário (campo do agente), então só
        // liga quando ele já cumpre (o do agente provisionado cumpre — E3.1).
        strict: schemaEhEstrito(req.jsonSchema.schema),
      },
    };
  }

  let res = await client.chat.completions.create(body);
  let choice = res.choices[0];
  // prompt_tokens INCLUI os tokens em cache; separa para cobrar cada um no seu preço.
  let tokensEmCache = res.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  let tokensDeEntrada = (res.usage?.prompt_tokens ?? 0) - tokensEmCache;
  let tokensDeSaida = res.usage?.completion_tokens ?? 0;

  // O raciocínio comeu o orçamento todo e não sobrou resposta (`length` com texto vazio): UMA nova
  // tentativa, pensando pouco e com o dobro de espaço. O que a primeira gastou é custo de verdade.
  if (body.max_completion_tokens !== undefined && choice?.finish_reason === 'length' && !(choice.message?.content ?? '').trim()) {
    logger.warn('[ai/chat] raciocínio esgotou o limite sem resposta — repetindo uma vez com esforço baixo', {
      model,
      limite: body.max_completion_tokens,
    });
    const segunda: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
      ...body,
      max_completion_tokens: (body.max_completion_tokens ?? PISO_COMPLETION_RACIOCINIO) * 2,
    };
    // Com o `none` forçado (ferramentas fora do Chat Completions), 'low' seria o mesmo 400.
    const esforcoBaixo = esforco !== 'none' && caps.niveisRaciocinio.includes('low') ? ('low' as const) : undefined;
    if (esforcoBaixo) segunda.reasoning_effort = esforcoBaixo;
    res = await client.chat.completions.create(segunda);
    choice = res.choices[0];
    const emCache2 = res.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    tokensEmCache += emCache2;
    tokensDeEntrada += (res.usage?.prompt_tokens ?? 0) - emCache2;
    tokensDeSaida += res.usage?.completion_tokens ?? 0;
  }
  const rawCalls = choice?.message?.tool_calls ?? [];

  return {
    text: choice?.message?.content ?? '',
    toolCalls: rawCalls
      .filter((c): c is typeof c & { function: { name: string; arguments: string } } =>
        'function' in c
      )
      .map((c) => ({
        id: c.id,
        name: c.function.name,
        arguments: safeParseArgs(c.function.arguments, c.function.name),
      })),
    model: res.model || model,
    provider: 'openai',
    usage: montarUsage(caps, { entrada: tokensDeEntrada, entradaCache: tokensEmCache, saida: tokensDeSaida }),
    finishReason: choice?.finish_reason ?? 'unknown',
  };
}

// ============================================
// Anthropic
// ============================================

async function chatAnthropic(
  req: ChatRequest,
  model: string,
  timeoutMs: number,
  caps: Capacidades
): Promise<ChatResult> {
  const client = await getAnthropic(req.accountId, timeoutMs);

  const messages: Anthropic.MessageParam[] = req.messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'user' as const,
        content: [
          {
            type: 'tool_result' as const,
            tool_use_id: m.toolCallId ?? '',
            content: m.content,
          },
        ],
      };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks: Anthropic.ContentBlockParam[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const t of m.toolCalls) {
        blocks.push({ type: 'tool_use', id: t.id, name: t.name, input: t.arguments });
      }
      return { role: 'assistant' as const, content: blocks };
    }
    // `system` (o <estado>) não existe na Messages API: vai como fala de usuário.
    return { role: m.role === 'system' ? ('user' as const) : (m.role as 'user' | 'assistant'), content: m.content };
  });

  // A Messages API EXIGE que a primeira mensagem seja 'user' — começar com
  // 'assistant' é 400. O histórico do CRM viola isso o tempo todo: conversa
  // aberta por disparo começa com o bot, e mesmo conversa iniciada pelo lead é
  // cortada pela janela de historyLimit num ponto arbitrário. A OpenAI aceita,
  // então o corte fica aqui, no adapter da restrição, e não no chamador.
  while (messages.length > 0 && messages[0].role === 'assistant') messages.shift();
  if (messages.length === 0) {
    throw new AppError('Nenhuma mensagem de usuário para enviar ao modelo.', 400);
  }

  const body: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: req.maxTokens ?? 1024,
    messages,
  };
  if (req.system) body.system = req.system;
  // Opus 4.7+/família 5 removeram o sampling: mandar temperature é 400 (aceitaTemperature da tabela).
  if (req.temperature !== undefined && caps.aceitaTemperature) {
    body.temperature = req.temperature;
  }
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters as Anthropic.Tool.InputSchema,
    }));
    if (req.toolChoice === 'none') body.tool_choice = { type: 'none' };
    else if (typeof req.toolChoice === 'object') body.tool_choice = { type: 'tool', name: req.toolChoice.nome };
  }
  if (req.jsonSchema) {
    body.output_config = {
      format: { type: 'json_schema', schema: sanitizeSchemaForStrictOutput(req.jsonSchema.schema) },
    } as Anthropic.MessageCreateParams['output_config'];
  }

  let res: Anthropic.Message;
  try {
    res = await client.messages.create(body);
  } catch (err) {
    // A saída estruturada da Anthropic é sempre ESTRITA e o schema vem do
    // usuário (campo livre na tela do agente). O sanitize acima cobre o que dá
    // pra prever; o que sobrar não pode derrubar o atendimento — cai pro modo
    // instrução, onde o schema vira texto no prompt e a validação + rodada de
    // autocorreção do ai-agent.service seguram o formato.
    if (req.jsonSchema && isSchemaRejection(err)) {
      logger.warn('[ai/chat] schema rejeitado pela Anthropic; caindo pro modo instrução', {
        model,
        error: err instanceof Error ? err.message.slice(0, 300) : String(err),
      });
      delete body.output_config;
      body.system = [
        req.system ?? '',
        'Responda EXCLUSIVAMENTE com um JSON válido que satisfaça este JSON Schema, sem texto ao redor e sem bloco de código:',
        JSON.stringify(req.jsonSchema.schema),
      ]
        .filter(Boolean)
        .join('\n\n');
      res = await client.messages.create(body);
    } else {
      throw err;
    }
  }

  // Refusal: HTTP 200 com stop_reason 'refusal' e content vazio ou parcial —
  // os classificadores de segurança recusam antes de gerar. Não é exceção do
  // SDK, então quem lê content[0] direto quebra sem entender o motivo.
  if (res.stop_reason === 'refusal') {
    throw new AppError(
      'A IA recusou a solicitação por política de segurança do provedor. Revise o prompt do agente.',
      422
    );
  }

  let text = '';
  const toolCalls: ChatToolCall[] = [];
  for (const block of res.content) {
    if (block.type === 'text') text += block.text;
    else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        name: block.name,
        arguments: (block.input ?? {}) as Record<string, unknown>,
      });
    }
  }

  return {
    text,
    toolCalls,
    model: res.model || model,
    provider: 'anthropic',
    // Na Anthropic `input_tokens` já EXCLUI o cache; a escrita no cache entra como entrada normal.
    usage: montarUsage(caps, {
      entrada: (res.usage?.input_tokens ?? 0) + (res.usage?.cache_creation_input_tokens ?? 0),
      entradaCache: res.usage?.cache_read_input_tokens ?? 0,
      saida: res.usage?.output_tokens ?? 0,
    }),
    finishReason: res.stop_reason ?? 'unknown',
  };
}

/**
 * Palavras-chave de JSON Schema que a saída estruturada estrita NÃO aceita.
 * Restrição numérica/de tamanho é o caso comum: quem cola um schema de
 * validação (o do Output_Parser do n8n, por exemplo) traz `minimum`/`maximum`
 * junto e a chamada inteira é rejeitada.
 */
const UNSUPPORTED_SCHEMA_KEYWORDS = [
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'default',
];

/**
 * Deixa o schema do usuário aceitável pro modo estrito: remove as palavras-chave
 * não suportadas e fecha todo objeto com `additionalProperties: false` (exigido
 * em cada nível). Não altera o schema original — o validador interno continua
 * usando a versão completa, então as restrições removidas seguem valendo na
 * checagem que roda depois da resposta.
 */
export function sanitizeSchemaForStrictOutput(schema: Record<string, unknown>): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== 'object' || node === null) return node;

    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (UNSUPPORTED_SCHEMA_KEYWORDS.includes(key)) continue;
      out[key] = walk(value);
    }
    if (out.properties && typeof out.properties === 'object') {
      out.additionalProperties = false;
    }
    return out;
  };

  return walk(schema) as Record<string, unknown>;
}

/** O erro é do schema/saída estruturada (e não rede, cota ou credencial)? */
function isSchemaRejection(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  if (status !== 400) return false;
  const msg = ((err as { message?: string })?.message ?? '').toLowerCase();
  return (
    msg.includes('schema') ||
    msg.includes('output_config') ||
    msg.includes('output format') ||
    msg.includes('additionalproperties')
  );
}

/**
 * Argumento de ferramenta vem como string JSON. Malformado não pode derrubar o
 * atendimento inteiro: devolve {} e loga, e o executor da ferramenta reclama do
 * argumento que falta — erro localizado em vez de exceção no meio do fluxo.
 */
function safeParseArgs(raw: string, toolName: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}');
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    logger.warn('[ai/chat] argumentos de ferramenta com JSON inválido', { toolName });
    return {};
  }
}
