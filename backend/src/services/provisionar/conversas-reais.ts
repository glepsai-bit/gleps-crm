/**
 * Item 4 (spec da plataforma, 16/12/2026) — as conversas REAIS de um agente, no formato do relatório do
 * simulador. `GET /admin/provisionar/agente/:agentId/conversas?de=&ate=&limite=&pagina=` (super admin).
 *
 * De onde vem: cada execução dos blocos "Atender com IA" (`ai.atender`) e do toque de follow-up
 * (`ai.agent`) grava um passo (`flow_run_steps`) com `output.turno` — o MESMO turno que o simulador monta
 * (`provisionar/turno.ts`). Ficam de fora os runs do simulador (`flow_runs.simulador`). Passos gravados
 * antes deste campo existir viram um turno parcial (`completo: false`: sem a mensagem do lead, sem o
 * resultado das ferramentas, sem `<estado>`, tokens zerados).
 *
 * O que NÃO é turno: o passo `skipped` sem output — o bloco parou antes de chamar o modelo (foto ou
 * figurinha sem legenda: `mensagem_vazia`). Contado, virava um turno fantasma em branco. O que É turno: o
 * passo `error` (o bloco lançou: agente inativo, provedor fora, timeout do nó) — vem com `erro` e custo
 * zero, como o turno com erro do simulador, e a conversa traz o primeiro `erro`.
 *
 * Por conversa: o contato (só o id interno — nada de telefone), se encerrou, se transferiu, se agendou e a
 * etapa do funil (a etiqueta de etapa da conversa). Paginado por conversa, da mais recente para a mais antiga.
 */

import { Prisma } from '@prisma/client';
import { fromZonedTime } from 'date-fns-tz';
import { prisma } from '../../config/database';
import { NotFoundError, ValidationError } from '../../utils/errors';
import {
  somarTokens,
  somarCustos,
  TOKENS_ZERO,
  CUSTO_ZERO,
  type TokensDoRelatorio,
  type CustoDoRelatorio,
} from './custo';
import type { TurnoDoRelatorio } from './turno';
import type { MotivoDeErroDeModelo } from '../ai/erro-modelo';

export const LIMITE_PADRAO_DE_CONVERSAS = 20;
export const LIMITE_MAXIMO_DE_CONVERSAS = 50;
/** Teto de `pagina`: o OFFSET da consulta cresce com ela, e mil páginas passam de qualquer leitura diária. */
export const PAGINA_MAXIMA = 1000;
/** Sem `de`: os 7 dias antes de `ate`. */
export const JANELA_PADRAO_MS = 7 * 24 * 60 * 60 * 1000;
/** O padrão de `accounts.timezone` — e o fuso de uma conta com fuso vazio ou inválido gravado. */
const FUSO_PADRAO = 'America/Sao_Paulo';

const BLOCOS = ['ai.atender', 'ai.agent'];
/** O bloco que envia o texto do toque: o `ai.agent` só escreve. */
const ENVIO = 'chat.reply';

/**
 * Os motivos com que a falha do modelo (E1.5) grava `output.motivo`. A chave é dividida: a etapa do funil
 * que não existe (`etapa_desconhecida`, espalhada no output do "Atender com IA") e a trava de assunto
 * (`assunto_sempre_humano`) gravam ali também — e nenhuma das duas é falha nem motivo de transferência.
 */
const MOTIVOS_DA_FALHA_DO_MODELO: ReadonlySet<string> = new Set<MotivoDeErroDeModelo>(['modelo_indisponivel', 'erro_modelo']);

/**
 * Os `stopReason` com que o "Atender com IA" parava no envio (`enviar`, flow/nodes.ts) — o motor guarda o
 * do passo que parou o run em `flow_runs.stop_reason`. Outro motivo no run não fala deste passo.
 */
const ENVIO_PARADO = /^(?:humano_assumiu_durante_o_fluxo|envio_falhou:.+)$/;

/**
 * O texto do toque chegou ao lead? O `ai.agent` só ESCREVE; quem envia é o `chat.reply` seguinte do mesmo
 * run — que a política do follow-up pode barrar ou adiar, e que nem roda se o lead responde antes (a
 * resposta cancela o run que dorme).
 */
export type EntregaDoToque = { enviado: true; em: string } | { enviado: false; motivo: string };

export interface TurnoReal extends TurnoDoRelatorio {
  /** Quando o passo rodou. */
  em: string;
  bloco: string;
  /**
   * Por onde o bloco saiu (`respondeu`, `humano`, `encerrou`, `agendou` ou a rota própria; no `ai.agent`,
   * só `encerrou`). `null` = não saiu por porta nenhuma: parou (ver `parouPor`) ou o toque só escreveu.
   */
  saiuPor: string | null;
  /** O bloco parou sem entregar, e por quê (`humano_assumiu_durante_o_fluxo`, `envio_falhou:…`, `falha_do_modelo`…). */
  parouPor?: string;
  /** O passo rodou num toque de follow-up (o run acordou de uma espera): 1, 2, 3… */
  toque?: number;
  /** Só no `ai.agent`: o envio do texto que ele escreveu. */
  entrega?: EntregaDoToque;
  /** `false` = passo gravado antes do registro completo do turno, ou passo que falhou (`erro`). */
  completo: boolean;
  /** O fluxo estava em modo sombra: a resposta NÃO foi enviada ao lead. */
  sombra?: true;
}

export interface ConversaReal {
  conversationId: string;
  contato: { id: string | null };
  status: string | null;
  inicio: string;
  ultimoTurno: string;
  transferiu: boolean;
  encerrou: boolean;
  agendou: boolean;
  /** A etiqueta de etapa do funil que a conversa tem agora (slug), ou `null`. */
  etapa: string | null;
  /** O erro do primeiro passo que falhou na janela, ou `null`. */
  erro: string | null;
  turnos: TurnoReal[];
  tokens: TokensDoRelatorio;
  custoUsd: CustoDoRelatorio | null;
}

export interface PaginaDeConversas {
  agente: { id: string; nome: string; accountId: string };
  de: string;
  ate: string;
  pagina: number;
  limite: number;
  temMais: boolean;
  conversas: ConversaReal[];
}

// ============================================
// A janela (`de` / `ate`)
// ============================================

/** `de`/`ate` da consulta: um dia inteiro (no fuso da conta) ou um instante com fuso. */
export type DataDaConsulta = { dia: string } | { instante: Date };

const DIA = /^(\d{4})-(\d{2})-(\d{2})$/;
const INSTANTE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):?(\d{2}))$/;

/** `setUTCFullYear`, não `Date.UTC`: este lê o ano 0050 como 1950. */
function diaDoCalendario(ano: number, mes: number, dia: number): boolean {
  const d = new Date(0);
  d.setUTCFullYear(ano, mes - 1, dia);
  return d.getUTCFullYear() === ano && d.getUTCMonth() === mes - 1 && d.getUTCDate() === dia;
}

/**
 * Lê `de`/`ate` da query; `null` = formato recusado (400). Só dois formatos, de propósito: `AAAA-MM-DD`
 * (o dia inteiro, no fuso da CONTA) ou data e hora ISO 8601 com fuso explícito (`Z`, `±hh:mm`, `±hhmm`).
 * Data e hora sem fuso o `Date` lê no fuso do SERVIDOR — uma janela que ninguém pediu —, e ele ainda
 * "corrige" 30/02 para 02/03 em silêncio: por isso o calendário é conferido aqui.
 */
export function lerDataDaConsulta(bruto: string): DataDaConsulta | null {
  const v = bruto.trim();
  const d = DIA.exec(v);
  if (d) return diaDoCalendario(Number(d[1]), Number(d[2]), Number(d[3])) ? { dia: v } : null;
  const i = INSTANTE.exec(v);
  if (!i) return null;
  const [, ano, mes, dia, hora, minuto, segundo = '0', fusoHoras = '0', fusoMinutos = '0'] = i;
  if (!diaDoCalendario(Number(ano), Number(mes), Number(dia))) return null;
  if ([hora, fusoHoras].some((h) => Number(h) > 23) || [minuto, segundo, fusoMinutos].some((m) => Number(m) > 59)) return null;
  const instante = new Date(v);
  return Number.isNaN(instante.getTime()) ? null : { instante };
}

/**
 * O que a consulta consegue levar ao banco: o Prisma manda o `Date` como texto ISO, e fora dos anos 0000 a
 * 9999 (`+010000-…`, `-000001-…`) recusa o parâmetro — um 500. `ate=9999-12-31` (o "sem limite" de quem quer
 * tudo) já termina no ano 10000 em UTC num fuso a oeste. Aparar nas pontas não muda o que volta: não há
 * passo gravado lá — e a resposta traz a janela aparada, a que foi usada.
 */
const PRIMEIRO_INSTANTE = new Date('0000-01-01T00:00:00.000Z').getTime();
const ULTIMO_INSTANTE = new Date('9999-12-31T23:59:59.999Z').getTime();
const noAlcanceDoBanco = (d: Date): Date => new Date(Math.min(Math.max(d.getTime(), PRIMEIRO_INSTANTE), ULTIMO_INSTANTE));

/** O fuso da conta; vazio ou inválido vale o padrão — um cadastro torto não pode derrubar a leitura. */
function fusoDaConta(tz: string | null | undefined): string {
  const t = (tz ?? '').trim();
  if (!t) return FUSO_PADRAO;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: t });
    return t;
  } catch {
    return FUSO_PADRAO;
  }
}

/** Dia solto → o primeiro (`de`) ou o último (`ate`) milissegundo dele no fuso da conta; instante → ele mesmo. */
function resolverData(data: DataDaConsulta, fuso: string, ponta: 'inicio' | 'fim', campo: string): Date {
  const d =
    'instante' in data
      ? data.instante
      : fromZonedTime(`${data.dia}T${ponta === 'inicio' ? '00:00:00.000' : '23:59:59.999'}`, fuso);
  if (Number.isNaN(d.getTime())) throw new ValidationError(`${campo} inválido`);
  return d;
}

function inteiroEntre(v: number | null | undefined, padrao: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : padrao;
  return Math.min(Math.max(min, n), max);
}

// ============================================
// Do passo ao turno
// ============================================

/** Um passo de `ai.atender`/`ai.agent` como a consulta devolve. */
interface LinhaDoPasso {
  run_id: string;
  ordem: number;
  node_type: string;
  status: string;
  error: string | null;
  output: unknown;
  created_at: Date;
  conversation_id: string;
  shadow: boolean;
  /** `flow_runs.stop_reason`: só lido no passo antigo parado no envio (ver `parouPorDoPasso`). */
  stop_reason: string | null;
}

/** Um passo de `chat.reply` (o output vem) ou de bloco de IA (sem output: só marca a fronteira). */
interface LinhaDeEnvio {
  run_id: string;
  ordem: number;
  node_type: string;
  status: string;
  output: unknown;
  created_at: Date;
}

const texto = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const objeto = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const chaveDoToque = (runId: string, ordem: number) => `${runId}:${ordem}`;

/**
 * O erro vai para fora como o motor o gravou — e a mensagem de erro do Prisma traz os argumentos da
 * consulta (o telefone do contato, por exemplo). Esta rota não devolve telefone em lugar nenhum: sai
 * mascarado o JID do WhatsApp e toda sequência de 8 a 15 dígitos, com ou sem espaço, traço, ponto ou
 * parênteses no meio ("+55 (11) 98888-7777", "98888-7777", "tel_5511988887777"). UUID e data ISO ficam
 * como estão: são id de registro e hora, não telefone.
 */
const PROTEGIDO = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi;
export function semTelefone(s: string): string {
  const guardados: string[] = [];
  return s
    .replace(PROTEGIDO, (m) => `\uE000${guardados.push(m) - 1}\uE000`)
    .replace(/[\d-]*\d@(?:s\.whatsapp\.net|g\.us|c\.us|lid)\b/gi, '[número omitido]')
    .replace(/(?<![\d\uE000])\+?\(?(?:\d[\s().-]{0,2}){7,14}\d(?![\d\uE000])/g, '[número omitido]')
    .replace(/\uE000(\d+)\uE000/g, (_, i: string) => guardados[Number(i)]);
}

const falhouOModelo = (output: Record<string, unknown>): boolean =>
  typeof output.motivo === 'string' && MOTIVOS_DA_FALHA_DO_MODELO.has(output.motivo);

/** Passo antigo (sem `output.turno`): o que dá para tirar do resto do output. */
function turnoParcial(bloco: string, status: string, output: Record<string, unknown>): TurnoDoRelatorio {
  // O toque de agente com schema guardava em `resposta` o JSON CRU do modelo; a decisão legível está em
  // `estruturado` — que, quando existe, vence (como no `montarTurno`: com saída estruturada, a fala é a
  // `mensagem_de_resposta`, nunca o texto cru).
  const estruturado = objeto(output.estruturado);
  const rota = texto(estruturado?.rota) ?? texto(output.rota) ?? texto(output.saiuPor);
  const falhaDoModelo = falhouOModelo(output);
  const ferramentas = Array.isArray(output.ferramentas) ? (output.ferramentas as unknown[]).filter((x) => typeof x === 'string') : [];
  // Sem `custoUsd`, o custo é desconhecido: o modelo rodou (o encerrou do toque, o envio parado) e o passo
  // não guardou quanto custou. A falha do modelo é a exceção — custa zero (o motor devolve o custo zerado,
  // e o "Atender com IA" já gravava `custoUsd: 0`); só o toque antigo não gravava o campo.
  const custo = typeof output.custoUsd === 'number' ? output.custoUsd : falhaDoModelo ? 0 : null;
  const verificador = Array.isArray(output.verificador) ? (output.verificador as TurnoDoRelatorio['verificador']) : [];
  return {
    lead: '',
    // `texto` (Atender com IA) é o que o lead recebeu; sem ele, a fala do agente. Mas o "Atender com IA" só
    // PARA com output quando o envio não saiu (um atendente assumiu, o envio falhou): ali `texto` é o que
    // ele tentou mandar, e o lead não recebeu nada — `null`, como o bloco grava desde a v1.7.
    resposta:
      bloco === 'ai.atender' && status === 'skipped'
        ? null
        : (texto(output.texto) ?? (estruturado ? texto(estruturado.mensagem_de_resposta) : texto(output.resposta))),
    rota,
    intencao: texto(estruturado?.intencao) ?? texto(output.intencao),
    motivo_transferencia:
      (rota === 'humano' ? texto(estruturado?.motivo_transferencia) : null) ??
      texto(output.motivoTransferencia) ??
      // A falha do modelo no "Atender com IA" (E1.5) saía por `humano` com o motivo em `motivo`.
      (rota === 'humano' && falhaDoModelo ? texto(output.motivo) : null),
    motivo_encerramento:
      (rota === 'encerrou' ? texto(estruturado?.motivo_encerramento) : null) ?? texto(output.motivoEncerramento),
    resumo: texto(estruturado?.resumo),
    toolCalls: (ferramentas as string[]).map((nome) => ({ nome, argumentos: {}, resultadoResumo: null })),
    efeitos: output.agendou ? { agendou: output.agendou } : {},
    estado: null,
    // O passo antigo só guardava o total de tokens somado: zerados, como "não registrado".
    tokens: { ...TOKENS_ZERO },
    custoUsd: custo === null ? null : { entrada: 0, entradaCache: 0, saida: 0, total: custo },
    checagemDeSaida: null,
    verificador,
    ...(Array.isArray(output.tentativasDoVerificador) && verificador.length
      ? { tentativas: output.tentativasDoVerificador as TurnoDoRelatorio['tentativas'] }
      : {}),
  };
}

/** O bloco lançou (o motor grava `error` e nenhum output): o turno com erro do simulador, que custa zero. */
function turnoDeErro(erro: string): TurnoDoRelatorio {
  return {
    lead: '',
    resposta: null,
    rota: null,
    intencao: null,
    motivo_transferencia: null,
    motivo_encerramento: null,
    resumo: null,
    toolCalls: [],
    efeitos: {},
    estado: null,
    tokens: { ...TOKENS_ZERO },
    custoUsd: { ...CUSTO_ZERO },
    checagemDeSaida: null,
    verificador: [],
    erro,
  };
}

/**
 * Por onde o bloco saiu. O bloco grava `saiuPor` SEMPRE (texto ou `null`): vale como está, `null`
 * inclusive. Cair na `rota` do modelo contaria como transferência o toque cujo modelo falhou (a falha
 * devolve `rota: "humano"`) e o atendimento cujo envio nem saiu.
 *
 * Passo antigo, sem a chave: a rota — menos onde se sabe que ela não foi a porta.
 */
function saiuPorDoPasso(bloco: string, status: string, output: Record<string, unknown>, rota: string | null): string | null {
  if ('saiuPor' in output) return texto(output.saiuPor);
  // O toque só escreve: a única saída que ele decide é encerrar a conversa.
  if (bloco === 'ai.agent') return rota === 'encerrou' ? 'encerrou' : null;
  // O "Atender com IA" parado (o envio foi barrado) não saiu por porta nenhuma.
  if (status === 'skipped') return null;
  // A trava de assunto sempre-humano saía por `humano` guardando em `rota` a rota PRÓPRIA do modelo.
  if (output.motivo === 'assunto_sempre_humano') return 'humano';
  return rota;
}

/**
 * Por que o bloco parou sem entregar. O bloco grava `parouPor` desde a v1.7 (junto de `saiuPor`, que vai em
 * todo output novo): vale como está. No passo antigo, os dois jeitos de parar com output: o "Atender com
 * IA" cujo envio não saiu — o motivo é o `stopReason` do passo, que o motor guarda no run (o passo que para
 * é o último do run) — e o toque cujo modelo falhou. Sem o motivo do envio no run, nada: melhor ausente
 * que inventado.
 */
function parouPorDoPasso(p: LinhaDoPasso, output: Record<string, unknown>): string | null {
  if ('saiuPor' in output || 'parouPor' in output) return texto(output.parouPor);
  if (p.node_type === 'ai.atender' && p.status === 'skipped') {
    return p.stop_reason && ENVIO_PARADO.test(p.stop_reason) ? p.stop_reason : null;
  }
  if (p.node_type === 'ai.agent' && falhouOModelo(output)) return 'falha_do_modelo';
  return null;
}

/**
 * O `chat.reply` que enviou (ou não) o texto do toque → `entrega`. Os outputs são os de `chatReply` e
 * `barrarFollowup` (flow/nodes.ts).
 */
function entregaDoToque(envio: LinhaDeEnvio | undefined): EntregaDoToque {
  // Nenhum envio depois do toque: o run dorme ou foi cancelado (o lead respondeu), ou o fluxo não envia.
  if (!envio) return { enviado: false, motivo: 'sem_envio' };
  if (envio.status === 'error') return { enviado: false, motivo: 'erro' };
  const o = objeto(envio.output) ?? {};
  if (envio.status === 'ok' && texto(o.messageId) && o.status !== 'failed') {
    return { enviado: true, em: envio.created_at.toISOString() };
  }
  if (o.simulado === true) return { enviado: false, motivo: 'sombra' };
  const pulado = texto(o.pulado);
  if (pulado) return { enviado: false, motivo: `pulado:${pulado}` };
  // Adiado: o run dorme no próprio envio e o roda de novo ao acordar — se este ainda é o último, não acordou.
  const barrado = texto(o.barrado);
  if (barrado) return { enviado: false, motivo: texto(o.adiadoPara) ? `adiado:${barrado}` : barrado };
  if (o.status === 'failed') return { enviado: false, motivo: 'envio_falhou' };
  // Parado só com o texto: um atendente assumiu a conversa entre a escrita e o envio.
  if (envio.status === 'skipped') return { enviado: false, motivo: 'humano_assumiu' };
  return { enviado: false, motivo: 'desconhecido' };
}

/**
 * Para cada `ai.agent`: o ÚLTIMO `chat.reply` depois dele no mesmo run, antes do próximo bloco de IA. A
 * fronteira é qualquer bloco de IA do run — de outro agente, ou fora da janela: o toque seguinte (dias
 * depois) é dono dos envios dele. O último vence porque o toque adiado dorme no próprio envio e o roda
 * de novo ao acordar. Uma consulta só: os blocos de IA vêm sem o output (só marcam a fronteira).
 */
async function enviosDosToques(accountId: string, passos: LinhaDoPasso[]): Promise<Map<string, LinhaDeEnvio>> {
  const porToque = new Map<string, LinhaDeEnvio>();
  const runs = [...new Set(passos.filter((p) => p.node_type === 'ai.agent').map((p) => p.run_id))];
  if (runs.length === 0) return porToque;

  const linhas = await prisma.$queryRaw<LinhaDeEnvio[]>`
    SELECT s.run_id, s.ordem, s.node_type, s.status,
           CASE WHEN s.node_type = ${ENVIO} THEN s.output END AS output,
           s.created_at
      FROM flow_run_steps s
      JOIN flow_runs r ON r.id = s.run_id
     WHERE s.run_id = ANY(${runs}::uuid[])
       AND r.account_id = ${accountId}::uuid
       AND s.node_type IN (${Prisma.join([...BLOCOS, ENVIO])})
     ORDER BY s.run_id, s.ordem, s.created_at`;

  let run: string | null = null;
  let bloco: number | null = null;
  for (const l of linhas) {
    if (l.run_id !== run) {
      run = l.run_id;
      bloco = null;
    }
    if (l.node_type !== ENVIO) bloco = l.ordem;
    else if (bloco !== null) porToque.set(chaveDoToque(l.run_id, bloco), l);
  }
  return porToque;
}

function turnoDoPasso(p: LinhaDoPasso, envios: Map<string, LinhaDeEnvio>): TurnoReal {
  const comum = { em: p.created_at.toISOString(), bloco: p.node_type };
  const entrega = p.node_type === 'ai.agent' ? { entrega: entregaDoToque(envios.get(chaveDoToque(p.run_id, p.ordem))) } : {};
  const sombra = p.shadow ? { sombra: true as const } : {};

  if (p.status === 'error') {
    const erro = semTelefone(texto(p.error) ?? 'o bloco falhou sem mensagem de erro');
    return { ...turnoDeErro(erro), ...comum, saiuPor: null, ...entrega, completo: false, ...sombra };
  }

  const output = objeto(p.output) ?? {};
  const registrado = objeto(output.turno) as TurnoDoRelatorio | null;
  const turno = registrado ?? turnoParcial(p.node_type, p.status, output);
  const parouPor = parouPorDoPasso(p, output);
  const toque = typeof output.toque === 'number' && Number.isInteger(output.toque) && output.toque >= 1 ? output.toque : null;
  return {
    ...turno,
    ...comum,
    saiuPor: saiuPorDoPasso(p.node_type, p.status, output, turno.rota),
    ...(parouPor ? { parouPor } : {}),
    ...(toque ? { toque } : {}),
    ...entrega,
    completo: registrado !== null,
    ...sombra,
  };
}

// ============================================
// A leitura
// ============================================

export async function conversasReaisDoAgente(
  agentId: string,
  opts: { de?: DataDaConsulta | null; ate?: DataDaConsulta | null; limite?: number | null; pagina?: number | null } = {}
): Promise<PaginaDeConversas> {
  const agente = await prisma.aiAgent.findUnique({
    where: { id: agentId },
    select: { id: true, name: true, accountId: true, account: { select: { timezone: true } } },
  });
  if (!agente) throw new NotFoundError('Agente');

  // O dia solto só se resolve aqui: é o dia da CONTA, e quem diz a conta é o agente. `ate` primeiro
  // porque o `de` padrão conta a partir dele.
  const fuso = fusoDaConta(agente.account.timezone);
  const ate = noAlcanceDoBanco(opts.ate ? resolverData(opts.ate, fuso, 'fim', 'ate') : new Date());
  const de = noAlcanceDoBanco(opts.de ? resolverData(opts.de, fuso, 'inicio', 'de') : new Date(ate.getTime() - JANELA_PADRAO_MS));
  if (de.getTime() >= ate.getTime()) throw new ValidationError('de precisa ser antes de ate');
  // `ate` vale até o fim do milissegundo dele: o banco guarda microssegundos, e o passo das
  // 23:59:59.999400 ficaria fora de um `<= 23:59:59.999` — fora do dia que o pedido inclui.
  const ateExclusivo = noAlcanceDoBanco(new Date(ate.getTime() + 1));
  const limite = inteiroEntre(opts.limite, LIMITE_PADRAO_DE_CONVERSAS, 1, LIMITE_MAXIMO_DE_CONVERSAS);
  const pagina = inteiroEntre(opts.pagina, 1, 1, PAGINA_MAXIMA);

  // O MESMO filtro na página e nos turnos: conversa só entra na página com turno de verdade na janela —
  // a que só tem passo pulado sem output (foto sem legenda) não pode aparecer vazia.
  const doAgenteNaJanela = Prisma.sql`
        s.node_type IN (${Prisma.join(BLOCOS)})
    AND s.input -> 'config' ->> 'agentId' = ${agentId}
    AND NOT (s.status = 'skipped' AND s.output IS NULL)
    AND r.account_id = ${agente.accountId}::uuid
    AND r.simulador = false
    AND s.created_at >= ${de}
    AND s.created_at < ${ateExclusivo}`;

  // As conversas da página: as que tiveram passo deste agente na janela, da mais recente para a mais antiga.
  // Uma a mais que o limite diz se há próxima página.
  const linhas = await prisma.$queryRaw<{ conversation_id: string; ultimo: Date }[]>`
    SELECT r.conversation_id, max(s.created_at) AS ultimo
      FROM flow_run_steps s
      JOIN flow_runs r ON r.id = s.run_id
     WHERE ${doAgenteNaJanela}
     GROUP BY r.conversation_id
     ORDER BY ultimo DESC, r.conversation_id
     LIMIT ${limite + 1} OFFSET ${(pagina - 1) * limite}`;

  const temMais = linhas.length > limite;
  const ids = linhas.slice(0, limite).map((l) => l.conversation_id);
  const base = {
    agente: { id: agente.id, nome: agente.name, accountId: agente.accountId },
    de: de.toISOString(),
    ate: ate.toISOString(),
    pagina,
    limite,
    temMais,
  };
  if (ids.length === 0) return { ...base, conversas: [] };

  const [passos, conversas] = await Promise.all([
    prisma.$queryRaw<LinhaDoPasso[]>`
      SELECT s.run_id, s.ordem, s.node_type, s.status, s.error, s.output, s.created_at, r.conversation_id, r.shadow,
             r.stop_reason
        FROM flow_run_steps s
        JOIN flow_runs r ON r.id = s.run_id
       WHERE ${doAgenteNaJanela}
         AND r.conversation_id = ANY(${ids}::uuid[])
       ORDER BY s.created_at, s.ordem`,
    prisma.conversation.findMany({
      where: { id: { in: ids }, accountId: agente.accountId },
      select: {
        id: true,
        contactId: true,
        status: true,
        labels: { where: { tag: { type: 'stage' } }, select: { createdAt: true, tag: { select: { slug: true } } }, orderBy: { createdAt: 'desc' } },
      },
    }),
  ]);
  const envios = await enviosDosToques(agente.accountId, passos);

  const porConversa = new Map<string, TurnoReal[]>();
  for (const p of passos) {
    const lista = porConversa.get(p.conversation_id) ?? [];
    lista.push(turnoDoPasso(p, envios));
    porConversa.set(p.conversation_id, lista);
  }

  const daConversa = new Map(conversas.map((c) => [c.id, c]));
  return {
    ...base,
    conversas: ids.map((id) => {
      const turnos = porConversa.get(id) ?? [];
      const c = daConversa.get(id);
      // Só a porta conta: a `rota` é o que o modelo disse, não o que o bloco fez.
      const saidas = turnos.map((t) => t.saiuPor);
      return {
        conversationId: id,
        contato: { id: c?.contactId ?? null },
        status: c?.status ?? null,
        inicio: turnos[0]?.em ?? '',
        ultimoTurno: turnos[turnos.length - 1]?.em ?? '',
        transferiu: saidas.includes('humano'),
        encerrou: saidas.includes('encerrou'),
        agendou: saidas.includes('agendou') || turnos.some((t) => Boolean((t.efeitos as { agendou?: unknown } | undefined)?.agendou)),
        etapa: c?.labels[0]?.tag.slug ?? null,
        erro: turnos.find((t) => t.erro)?.erro ?? null,
        turnos,
        tokens: somarTokens(turnos.map((t) => t.tokens)),
        custoUsd: somarCustos(turnos.map((t) => t.custoUsd)),
      };
    }),
  };
}
