/**
 * ITEM 5 (spec 16/12) — O FIM DO TURNO QUE CONSULTOU HORÁRIOS.
 *
 * `consultar_horarios` grava a lista inteira DURANTE o turno: é o que faz `reservar(opcao=N)` valer no
 * mesmo turno. O lead, porém, só vê o que a mensagem ENTREGUE mostra — e ela pode não citar horário
 * nenhum, citar dois de cinco, ou nem sair (toque de follow-up barrado ou adiado, envio que falhou,
 * humano que assumiu, exceção no meio do bloco). Por isso quem fecha o turno é quem entrega o texto,
 * depois da entrega, com o texto que saiu.
 *
 * Aqui ficam a descrição do turno (a oferta de antes e a consultada) e a decisão de qual oferta fica,
 * dada a leitura da mensagem (`lerHorariosDaMensagem`). Quem grava é o agenda.service, com troca
 * CONDICIONAL: se outro turno consultou no meio-tempo, a oferta dele vence.
 *
 * Módulo neutro (sem prisma, sem serviço): o bloco "Agente de IA" guarda a descrição nas variáveis do
 * run (datas em ISO) até o "Responder no WhatsApp" que envia o texto — o toque pode dormir no meio.
 */

import type { HorarioDaOferta, OfertaDaConversa } from './oferta';
import type { LeituraDaMensagem } from './oferta-vista';

/** Onde a oferta da conversa vive: no banco (conversa real) ou no calendário em memória (sombra). */
export interface LugarDaOferta {
  accountId: string;
  conversationId: string | null;
  chaveDeSombra: string | null;
  shadow: boolean;
}

/** Um turno que mudou a oferta da conversa: a de antes (ou nenhuma) e a que a consulta gravou. */
export interface OfertaDoTurno {
  lugar: LugarDaOferta;
  /** Fuso da conta: é nele que a mensagem diz "quinta às 9h". */
  tz: string;
  antes: OfertaDaConversa | null;
  consultada: OfertaDaConversa;
}

/**
 * A oferta que fica, dada a leitura do texto que o lead recebeu:
 * - nenhum horário no texto → a de antes do turno (a regra da spec);
 * - horários lidos com segurança → só eles, renumerados na ordem da mensagem;
 * - dúvida (cita horário, mas não dá para saber qual) → a lista inteira da consulta, como até a v1.6.
 */
export function ofertaQueFica(t: OfertaDoTurno, leitura: LeituraDaMensagem): OfertaDaConversa | null {
  if (leitura.tipo === 'sem_horario') return t.antes;
  if (leitura.tipo === 'incerto') return t.consultada;
  return { ...t.consultada, horarios: leitura.horarios };
}

/** Mesma oferta: mesma consulta e os mesmos horários com os mesmos números. Evita gravar o que já está gravado. */
export function mesmaOferta(a: OfertaDaConversa | null, b: OfertaDaConversa | null): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.consultadoEm.getTime() === b.consultadoEm.getTime() &&
    a.horarios.length === b.horarios.length &&
    a.horarios.every((h, i) => h.id === b.horarios[i].id && h.n === b.horarios[i].n)
  );
}

function ofertaParaJson(o: OfertaDaConversa): Record<string, unknown> {
  return { horarios: o.horarios, consultadoEm: o.consultadoEm.toISOString(), validaAte: o.validaAte.toISOString() };
}

/** Para as variáveis do run (JSON): datas em ISO. */
export function serializarOfertaDoTurno(t: OfertaDoTurno): Record<string, unknown> {
  return {
    lugar: { ...t.lugar },
    tz: t.tz,
    antes: t.antes ? ofertaParaJson(t.antes) : null,
    consultada: ofertaParaJson(t.consultada),
  };
}

const objeto = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function dataValida(v: unknown): Date | null {
  if (typeof v !== 'string' && !(v instanceof Date)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function horarioValido(v: unknown): v is HorarioDaOferta {
  return (
    objeto(v) &&
    typeof v.n === 'number' &&
    typeof v.id === 'string' &&
    typeof v.inicio === 'string' &&
    typeof v.profissionalId === 'string' &&
    typeof v.profissional === 'string' &&
    typeof v.produtoId === 'string' &&
    typeof v.servico === 'string'
  );
}

function ofertaDeJson(v: unknown): OfertaDaConversa | null {
  if (!objeto(v) || !Array.isArray(v.horarios) || !v.horarios.every(horarioValido)) return null;
  const consultadoEm = dataValida(v.consultadoEm);
  const validaAte = dataValida(v.validaAte);
  if (!consultadoEm || !validaAte) return null;
  return { horarios: v.horarios as HorarioDaOferta[], consultadoEm, validaAte };
}

/**
 * O inverso de `serializarOfertaDoTurno`, defensivo: variável ausente, nula ou com outra forma → `null`
 * (e o envio não mexe na oferta). `antes` inválida é diferente de `antes: null` (não havia oferta): aí
 * a descrição inteira não serve.
 */
export function lerOfertaDoTurno(v: unknown): OfertaDoTurno | null {
  if (!objeto(v) || !objeto(v.lugar) || typeof v.tz !== 'string' || !v.tz) return null;
  const l = v.lugar;
  if (typeof l.accountId !== 'string' || typeof l.shadow !== 'boolean') return null;
  const conversationId = typeof l.conversationId === 'string' ? l.conversationId : null;
  const chaveDeSombra = typeof l.chaveDeSombra === 'string' ? l.chaveDeSombra : null;
  const consultada = ofertaDeJson(v.consultada);
  if (!consultada || consultada.horarios.length === 0) return null;
  const antes = v.antes === null || v.antes === undefined ? null : ofertaDeJson(v.antes);
  if (v.antes !== null && v.antes !== undefined && !antes) return null;
  return {
    lugar: { accountId: l.accountId, conversationId, chaveDeSombra, shadow: l.shadow },
    tz: v.tz,
    antes,
    consultada,
  };
}
