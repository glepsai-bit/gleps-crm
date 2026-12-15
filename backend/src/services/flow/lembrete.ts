/**
 * E7.2 — quando o lembrete de consulta sai.
 *
 * Regra (vale no nó `flow.aguardar` em modo `antes_da_reuniao`, para todos os
 * agentes, sem re-provisionar):
 *  - consulta a `antesHoras` (24) ou mais: lembrete `antesHoras` antes;
 *  - entre `minimoHoras` (3) e `antesHoras`: lembrete `curtoHoras` (2) antes;
 *  - menos de `minimoHoras`: nenhum lembrete.
 * Sem o piso, a consulta marcada para daqui a 5 h recebia o lembrete logo após
 * a confirmação (o alvo "24 h antes" já estava vencido).
 *
 * A decisão vale só na PRIMEIRA entrada no nó (ou quando a reunião mudou de
 * hora): ao acordar no próprio alvo o run já está a menos de `antesHoras` da
 * consulta, e reaplicar a regra transformaria o lembrete de 24 h em um de 2 h.
 */

export interface PlanoDoLembrete {
  /** Instante do lembrete; null = sem lembrete. */
  alvo: Date | null;
  /** Qual regra decidiu. */
  regra: 'normal' | 'curto' | 'sem_lembrete' | 'retomada';
}

/** O que o nó guarda ao dormir, para a retomada reconhecer o próprio plano. */
export interface LembreteGuardado {
  eventoId: string;
  inicio: string;
  alvo: string;
}

export function planejarLembrete(p: {
  inicio: Date;
  agora: Date;
  antesHoras: number;
  curtoHoras: number;
  minimoHoras: number;
  eventoId: string;
  guardado?: LembreteGuardado | null;
}): PlanoDoLembrete {
  const H = 3_600_000;
  const g = p.guardado;
  if (g && g.eventoId === p.eventoId && g.inicio === p.inicio.toISOString()) {
    return { alvo: new Date(g.alvo), regra: 'retomada' };
  }
  const faltam = (p.inicio.getTime() - p.agora.getTime()) / H;
  if (faltam >= p.antesHoras) return { alvo: new Date(p.inicio.getTime() - p.antesHoras * H), regra: 'normal' };
  if (faltam >= p.minimoHoras) return { alvo: new Date(p.inicio.getTime() - p.curtoHoras * H), regra: 'curto' };
  return { alvo: null, regra: 'sem_lembrete' };
}
