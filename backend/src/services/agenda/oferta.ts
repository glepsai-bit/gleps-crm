/**
 * A OFERTA DE HORÁRIOS E O BLOCO <estado> (Onda 2 / 2B — E2.1, E2.2).
 *
 * O histórico leva só o texto das falas: o que `consultar_horarios` devolveu
 * (horários, ids), a reserva e a marcação não chegavam ao turno seguinte, e
 * "o segundo" virava id inventado. Agora o CÓDIGO grava a oferta da conversa
 * (a lista numerada que a última consulta devolveu) e calcula, a cada turno,
 * o bloco <estado> que o modelo lê DEPOIS do histórico. O modelo escolhe pelo
 * número (`reservar(opcao=2)`); quem resolve número em horário é o código.
 *
 * Módulo puro (sem banco): o serviço grava e lê; aqui só se decide o que a
 * oferta vale e como o estado é escrito. A mesma função serve a produção e a
 * sombra (o simulador), por isso o estado do simulador é o de produção.
 */

import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { ptBR } from 'date-fns/locale';

/** Um horário da oferta, na ordem em que foi numerado (1..N). Sem ids no <estado>. */
export interface HorarioDaOferta {
  /** Número que o modelo usa: `reservar(opcao=n)`. Estável enquanto a oferta vale. */
  n: number;
  /** O id assinado de `consultar_horarios` (só o código lê). */
  id: string;
  profissionalId: string;
  profissional: string;
  produtoId: string;
  servico: string;
  /** ISO 8601. */
  inicio: string;
}

/** O que a última `consultar_horarios` bem-sucedida da conversa devolveu. */
export interface OfertaDaConversa {
  horarios: HorarioDaOferta[];
  consultadoEm: Date;
  /** Fim do dia seguinte ao da consulta, no fuso da conta. */
  validaAte: Date;
}

/** A oferta lida num instante: o que ainda vale e, se não vale, desde quando. */
export interface LeituraDaOferta {
  /** `nenhuma`: a conversa nunca consultou. `vencida`: passou da validade (ou todos os horários já passaram). */
  situacao: 'nenhuma' | 'valida' | 'vencida';
  /** Os horários que ainda são futuros, com a numeração ORIGINAL. Vazio quando não vale. */
  horarios: HorarioDaOferta[];
  /** Quantos horários a última consulta ofereceu (a numeração vai de 1 a este número). */
  total: number;
  validaAte: Date | null;
  consultadoEm: Date | null;
  /** `vencida`: o instante em que deixou de valer. */
  venceuEm: Date | null;
}

/** "terça-feira" → "terça". */
function diaDaSemana(d: Date, tz: string): string {
  return formatInTimeZone(d, tz, 'EEEE', { locale: ptBR }).replace(/-feira$/, '');
}

/** "terça, 22/12, 08:00" */
export function quandoCurto(d: Date, tz: string): string {
  return `${diaDaSemana(d, tz)}, ${formatInTimeZone(d, tz, 'dd/MM, HH:mm')}`;
}

/** Até o fim do dia seguinte ao da consulta (23:59:59 no fuso da conta). */
export function validadeDaOferta(consultadoEm: Date, tz: string): Date {
  const amanha = formatInTimeZone(new Date(consultadoEm.getTime() + 24 * 60 * 60_000), tz, 'yyyy-MM-dd');
  return fromZonedTime(`${amanha}T23:59:59.999`, tz);
}

/** "16/12 23:59" */
export function dataDaValidade(d: Date, tz: string): string {
  return formatInTimeZone(d, tz, 'dd/MM HH:mm');
}

export function lerOferta(oferta: OfertaDaConversa | null, agora: Date): LeituraDaOferta {
  if (!oferta || oferta.horarios.length === 0) {
    return { situacao: 'nenhuma', horarios: [], total: 0, validaAte: null, consultadoEm: null, venceuEm: null };
  }
  const total = oferta.horarios.length;
  const futuros = oferta.horarios.filter((h) => new Date(h.inicio).getTime() > agora.getTime());
  const base = { total, validaAte: oferta.validaAte, consultadoEm: oferta.consultadoEm };
  if (agora.getTime() <= oferta.validaAte.getTime() && futuros.length > 0) {
    return { ...base, situacao: 'valida', horarios: futuros, venceuEm: null };
  }
  // Venceu pela data, ou porque o último horário oferecido já passou — o que veio primeiro.
  const ultimo = Math.max(...oferta.horarios.map((h) => new Date(h.inicio).getTime()));
  const venceuEm = new Date(Math.min(oferta.validaAte.getTime(), ultimo));
  return { ...base, situacao: 'vencida', horarios: [], venceuEm };
}

/** O número que o modelo mandou, se for um inteiro ≥ 1; senão `null` (campo ausente ou lixo). */
export function lerOpcao(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v.trim()) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/** O modelo mandou ALGO em `opcao`? (mesmo que seja lixo — lixo é recusa, não "sem opção"). */
export function mandouOpcao(v: unknown): boolean {
  return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
}

/**
 * A recusa de uma opção que não resolve. Só dado e erro acionável.
 * `verbo`: "reservei" | "marquei".
 */
export function recusaDeOpcao(verbo: 'reservei' | 'marquei' | 'remarquei', opcao: number | null, leitura: LeituraDaOferta, tz: string): string {
  const prefixo = `NÃO ${verbo}:`;
  if (leitura.situacao === 'nenhuma') {
    return `${prefixo} esta conversa não tem oferta de horários. Consulte os horários.`;
  }
  const opcoes = `${leitura.total} ${leitura.total === 1 ? 'opção' : 'opções'}`;
  if (leitura.situacao === 'vencida' && leitura.venceuEm) {
    return `${prefixo} a última oferta tem ${opcoes} e venceu em ${dataDaValidade(leitura.venceuEm, tz)}. Consulte os horários de novo.`;
  }
  const qual = opcao === null ? 'a opção informada não é um número' : `a opção ${opcao} não está nela`;
  return `${prefixo} a última oferta tem ${opcoes}; ${qual}. Consulte os horários de novo.`;
}

/** O horário da oferta que o número aponta, se a oferta vale e o número está nela. */
export function horarioDaOpcao(leitura: LeituraDaOferta, opcao: number | null): HorarioDaOferta | null {
  if (leitura.situacao !== 'valida' || opcao === null) return null;
  return leitura.horarios.find((h) => h.n === opcao) ?? null;
}

/** O horário reservado está na oferta? (mesmo profissional, serviço e hora) */
export function ofertaContem(
  leitura: Pick<LeituraDaOferta, 'horarios'>,
  h: { profissionalId: string; produtoId: string; inicio: Date }
): boolean {
  return leitura.horarios.some(
    (o) => o.profissionalId === h.profissionalId && o.produtoId === h.produtoId && new Date(o.inicio).getTime() === h.inicio.getTime()
  );
}

export interface EntradaDoEstado {
  tz: string;
  agora: Date;
  oferta: LeituraDaOferta;
  pendente: { inicio: Date; profissional: string; servico: string; expiraEm: Date; vencida: boolean } | null;
  /** Consultas futuras desta conversa (qualquer origem que a agenda conheça). */
  marcadas: { inicio: Date; profissional: string; servico: string }[];
  /** `sim`/`não` quando há reserva de serviço com valor; `não se aplica` quando não há o que informar. */
  valorJaInformado: 'sim' | 'não' | 'não se aplica';
}

/** A fase da conversa, calculada pelo código (E2.1): agendado > oferta > descoberta. */
export function faseDoEstado(e: Pick<EntradaDoEstado, 'marcadas' | 'oferta' | 'pendente'>): 'descoberta' | 'oferta' | 'agendado' {
  return e.marcadas.length > 0 ? 'agendado' : e.oferta.situacao === 'valida' || e.pendente ? 'oferta' : 'descoberta';
}

/**
 * O bloco <estado>: fatos que o CÓDIGO sabe, sem id e sem instrução. É
 * entregue depois do histórico (mensagem de sistema no fim), e não no prompt
 * fixo — assim o prefixo do prompt continua igual entre turnos (cache) e o
 * dado novo fica onde o modelo olha ao responder.
 */
export function formatarEstado(e: EntradaDoEstado): string {
  const { tz } = e;
  const fase = faseDoEstado(e);

  const linhas = ['<estado>', `fase: ${fase}`];

  if (e.oferta.situacao === 'valida' && e.oferta.validaAte) {
    linhas.push(`horarios_oferecidos (válidos até ${dataDaValidade(e.oferta.validaAte, tz)}):`);
    for (const h of e.oferta.horarios) {
      linhas.push(`  ${h.n}. ${quandoCurto(new Date(h.inicio), tz)}, ${h.profissional}`);
    }
  } else {
    linhas.push('horarios_oferecidos: nenhum');
  }

  if (e.pendente) {
    const ate = formatInTimeZone(e.pendente.expiraEm, tz, 'HH:mm');
    const oQue = `${quandoCurto(e.pendente.inicio, tz)}, ${e.pendente.profissional}, ${e.pendente.servico}`;
    // PLT-02: vencida aparece COMO vencida (não "nenhuma"): agendar ainda marca se o horário estiver livre.
    linhas.push(
      e.pendente.vencida
        ? `reserva_pendente: vencida (${oQue}; venceu às ${ate})`
        : `reserva_pendente: ${oQue} (segura até às ${ate})`
    );
  } else {
    linhas.push('reserva_pendente: nenhuma');
  }

  if (e.marcadas.length > 0) {
    linhas.push(
      `agendamento: ${e.marcadas.map((m) => `${quandoCurto(m.inicio, tz)}, ${m.profissional}, ${m.servico} (marcado)`).join('; ')}`
    );
  } else {
    linhas.push('agendamento: nenhum');
  }

  linhas.push(`valor_ja_informado: ${e.valorJaInformado}`, '</estado>');
  return linhas.join('\n');
}
