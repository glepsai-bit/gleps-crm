/**
 * PLT-04 (spec 15/12/2026 rev. 2) — quando o refazer de `marcado_sem_agendar` pode rodar com `agendar`
 * OBRIGATÓRIO (`tool_choice`).
 *
 * A v1.5.1 forçava `agendar` com reserva pendente + `intencao: "agendar"` + nada de agenda tentado no
 * turno. `intencao: "agendar"` também vale para "pedir outro horário" e "escolher": com o gpt-4.1
 * marcando essa intenção em quase todo turno de agenda, o "sim" a "quer ver outro dia?" ou o "na verdade
 * prefiro à tarde" marcariam a reserva antiga. Além do que já era exigido, agora:
 *  1. a ÚLTIMA mensagem do agente pediu a confirmação daquela reserva ("Posso marcar?");
 *  2. a mensagem do lead não pede outro dia, hora ou período (a mesma conversão de `quando`).
 *
 * Módulo puro: recebe os textos e o relógio, não lê banco.
 */

import { formatInTimeZone } from 'date-fns-tz';
import { interpretarQuando } from '../agenda/quando';
import { periodoDoDia } from '../agenda/horarios';

const normalizar = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/** A última frase da fala do agente (a pergunta que o lead respondeu). */
function ultimaFrase(texto: string): string {
  const partes = normalizar(texto)
    .split(/(?<=[.!?])\s+|\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  return partes[partes.length - 1] ?? '';
}

const PEDE_CONFIRMACAO = /\b(?:marc\w*|agend\w*|confirm\w*|fech\w*|garant\w*|reserv\w*|pode ser|combinado)\b/;
const OFERECE_OUTRA_COISA = /\b(?:outr[oa]s?|mais opcoes|mais horarios|ver (?:os|as)? ?(?:horarios|opcoes|dias)|prefere|qual (?:deles|delas|horario|dia|voce prefere))\b/;

/** A última mensagem do agente terminou pedindo a confirmação da reserva ("Reservei quarta 8h… Posso marcar?")? */
export function ultimaFalaPediuConfirmacao(ultimaDoAgente: string | null | undefined): boolean {
  if (!ultimaDoAgente) return false;
  const f = ultimaFrase(ultimaDoAgente);
  if (!f.endsWith('?')) return false;
  return PEDE_CONFIRMACAO.test(f) && !OFERECE_OUTRA_COISA.test(f);
}

const PEDE_OUTRO = /\b(?:outr[oa] (?:dia|data|horario|hora|semana|periodo)|mais tarde|mais cedo|nao (?:posso|consigo|da) (?:nesse|neste|esse|este|nessa|nesta)|na verdade|mudei de ideia|prefiro)\b/;

/**
 * A mensagem do lead pede OUTRO dia, hora ou período que não o da reserva? "sim", "pode marcar",
 * "confirmo, quarta às 8" (o mesmo horário) → não. "quer outro dia", "na verdade prefiro à tarde" → sim.
 */
export function leadPedeOutroHorario(mensagem: string, reservaInicio: Date, agora: Date, tz: string): boolean {
  const n = normalizar(mensagem);
  if (!n) return false;
  const q = interpretarQuando(mensagem, agora, tz);
  if (q) {
    if (q.dia && q.dia !== formatInTimeZone(reservaInicio, tz, 'yyyy-MM-dd')) return true;
    if (q.aPartirDe) return true;
    const p = periodoDoDia(reservaInicio, tz);
    if (q.periodo && q.periodo !== p) return true;
    if (q.horario && q.horario !== formatInTimeZone(reservaInicio, tz, 'HH:mm')) return true;
    if (q.maisCedo) return true;
    return false;
  }
  return PEDE_OUTRO.test(n);
}
