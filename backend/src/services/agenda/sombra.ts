/**
 * ETAPA G — o calendário EM MEMÓRIA da sombra.
 *
 * Em sombra (simulador do provisionamento, fluxo em shadow) nada pode ir pro
 * banco nem pro Google. Mas o agente precisa de uma reserva que SOBREVIVA ao
 * turno: "reservei terça às 15h" numa mensagem e "confirmo" na seguinte só
 * funciona se alguém lembrar o que foi reservado. Antes, a reserva fingida
 * morria com a resposta e o `agendar` do turno seguinte não tinha o que
 * confirmar — era o 13/15 do piloto, em versão simulada.
 *
 * Cada CONVERSA tem o seu calendário (a chave): duas conversas simuladas
 * no mesmo horário não se bloqueiam, porque o conflito entre elas é
 * invenção da simulação, não do mundo. Os horários CONSULTADOS continuam
 * reais — o que é fingido é só a reserva e a marcação.
 *
 * Nada aqui é persistente: TTL de duas horas e limpeza preguiçosa. Vazar
 * memória por 30 conversas de simulação não é risco; por 30 mil, seria.
 *
 * 02/12 — a conversa em sombra também guarda O QUE O AGENTE DISSE desde a
 * reserva. Fora da sombra a trava do valor (`agenda.exigirReserva`) lê as
 * mensagens gravadas pelo envio; em sombra nada é enviado nem gravado, e sem
 * estas falas `agendar` nunca teria como saber que o valor foi informado.
 *
 * Onda 2 / 2B — também a OFERTA de horários da conversa simulada (a última
 * `consultar_horarios`), para o <estado> e `reservar(opcao=N)` valerem na
 * simulação como em produção.
 */

import type { OfertaDaConversa } from './oferta';

export interface HorarioDaSombra {
  /** O id do horário (de consultar_horarios) que originou a reserva. */
  horarioId: string;
  profissionalId: string;
  produtoId: string;
  inicio: Date;
  fim: Date;
  rotulo: string;
  profissional: string;
  servico: string;
}

export interface ReservaDaSombra extends HorarioDaSombra {
  expiraEm: Date;
  /** Quando a reserva fingida foi feita. */
  criadaEm: Date;
  /** PLT-02, simulador: outra pessoa pegou o horário (`agendar` o encontra ocupado). */
  ocupadoNaSombra?: boolean;
}

interface EstadoDaConversa {
  pendente: ReservaDaSombra | null;
  marcada: HorarioDaSombra | null;
  /**
   * O que o agente disse ao lead desde a PRIMEIRA reserva do serviço em
   * negociação. Trocar de horário no mesmo serviço não zera (o lead já ouviu
   * o valor); reservar outro serviço, sim.
   */
  falas: { produtoId: string; textos: string[] } | null;
  /** A última oferta de horários (a consulta nova substitui a anterior). */
  oferta: OfertaDaConversa | null;
  /** E6.7 — o que `lembrar` guardou na conversa simulada, por escopo (`memoria` = contato, `sessao` = conversa). */
  memoria: { memoria: Record<string, unknown>; sessao: Record<string, unknown> };
  tocadoEm: number;
}

const TTL_MS = 2 * 60 * 60_000;
/** Teto de falas guardadas por conversa, e de caracteres por fala. */
const MAXIMO_DE_FALAS = 30;
const MAXIMO_POR_FALA = 4000;
/** A partir daqui a limpeza preguiçosa roda a cada acesso. */
const LIMIAR_DE_LIMPEZA = 500;

class CalendarioSombra {
  private readonly porChave = new Map<string, EstadoDaConversa>();

  private estado(chave: string): EstadoDaConversa {
    this.limparVencidos();
    let e = this.porChave.get(chave);
    if (!e) {
      e = { pendente: null, marcada: null, falas: null, oferta: null, memoria: { memoria: {}, sessao: {} }, tocadoEm: Date.now() };
      this.porChave.set(chave, e);
    }
    e.tocadoEm = Date.now();
    return e;
  }

  /** Uma reserva por conversa: a nova substitui a anterior (o lead mudou de ideia). */
  reservar(chave: string, reserva: ReservaDaSombra): void {
    const e = this.estado(chave);
    if (!e.falas || e.falas.produtoId !== reserva.produtoId) e.falas = { produtoId: reserva.produtoId, textos: [] };
    e.pendente = reserva;
  }

  /**
   * O agente falou com o lead (fim de um turno em sombra). Só guarda se a
   * conversa já reservou algo — antes disso não há o que conferir, e a
   * conversa que nunca toca na agenda não ocupa memória aqui.
   */
  registrarFala(chave: string, texto: string): void {
    const e = this.porChave.get(chave);
    const fala = String(texto ?? '').trim();
    if (!e?.falas || !fala) return;
    e.falas.textos.push(fala.slice(0, MAXIMO_POR_FALA));
    if (e.falas.textos.length > MAXIMO_DE_FALAS) e.falas.textos.shift();
    e.tocadoEm = Date.now();
  }

  /** O que o agente disse desde a primeira reserva deste serviço nesta conversa. */
  falasDesdeAReserva(chave: string, produtoId: string): string[] {
    const e = this.porChave.get(chave);
    return e?.falas && e.falas.produtoId === produtoId ? [...e.falas.textos] : [];
  }

  /** A oferta da última consulta desta conversa substitui a anterior. */
  gravarOferta(chave: string, oferta: OfertaDaConversa): void {
    this.estado(chave).oferta = oferta;
  }

  /**
   * Item 5 (spec 16/12): troca a oferta SÓ se a guardada ainda é a da consulta `esperado` (`null` =
   * nenhuma) — a mesma troca condicional do banco. `nova: null` apaga.
   */
  trocarOfertaSe(chave: string, esperado: Date | null, nova: OfertaDaConversa | null): boolean {
    const atual = this.porChave.get(chave)?.oferta ?? null;
    const atualEm = atual ? atual.consultadoEm.getTime() : null;
    if (atualEm !== (esperado ? esperado.getTime() : null)) return false;
    if (!atual && !nova) return false;
    this.estado(chave).oferta = nova;
    return true;
  }

  oferta(chave: string): OfertaDaConversa | null {
    return this.porChave.get(chave)?.oferta ?? null;
  }

  /** E6.7 — `lembrar` em sombra: grava na memória em RAM da conversa simulada (nada vai ao banco). */
  gravarMemoria(chave: string, escopo: 'memoria' | 'sessao', campo: string, registro: unknown): void {
    this.estado(chave).memoria[escopo][campo] = registro;
  }

  /** E6.7 — o que a conversa simulada já guardou; o simulador devolve isto ao agente no turno seguinte. */
  memoria(chave: string, escopo: 'memoria' | 'sessao'): Record<string, unknown> {
    return { ...(this.porChave.get(chave)?.memoria[escopo] ?? {}) };
  }

  pendente(chave: string): ReservaDaSombra | null {
    return this.estado(chave).pendente;
  }

  /** A reserva vira reunião. Sem reserva pendente, a reunião entra direto (agendar por horário). */
  confirmar(chave: string, reuniao: HorarioDaSombra): void {
    const e = this.estado(chave);
    e.pendente = null;
    e.marcada = reuniao;
  }

  marcada(chave: string): HorarioDaSombra | null {
    return this.estado(chave).marcada;
  }

  /** A reunião marcada muda de horário. A reserva pendente da conversa não é dela: fica como está. */
  remarcar(chave: string, reuniao: HorarioDaSombra): void {
    this.estado(chave).marcada = reuniao;
  }

  cancelar(chave: string): void {
    this.estado(chave).marcada = null;
  }

  /**
   * E6.3 — o estado de PARTIDA de uma conversa simulada (antes do primeiro turno):
   * consulta já marcada, reserva pendente (com o que o agente já disse sobre o valor) e/ou oferta vigente.
   */
  semear(
    chave: string,
    inicial: {
      marcada?: HorarioDaSombra | null;
      pendente?: ReservaDaSombra | null;
      /** Falas do agente desde a reserva (ex.: a que informa o valor); só vale com `pendente`. */
      falas?: string[];
      oferta?: OfertaDaConversa | null;
    }
  ): void {
    const e = this.estado(chave);
    if (inicial.marcada) e.marcada = inicial.marcada;
    if (inicial.pendente) {
      e.pendente = inicial.pendente;
      e.falas = { produtoId: inicial.pendente.produtoId, textos: (inicial.falas ?? []).slice(-MAXIMO_DE_FALAS) };
    }
    if (inicial.oferta) e.oferta = inicial.oferta;
  }

  /** Fim da conversa simulada: nada dela precisa ficar. */
  limpar(chave: string): void {
    this.porChave.delete(chave);
  }

  /** Só pra teste. */
  __limparTudo(): void {
    this.porChave.clear();
  }

  private limparVencidos(): void {
    if (this.porChave.size < LIMIAR_DE_LIMPEZA) return;
    const limite = Date.now() - TTL_MS;
    for (const [k, e] of this.porChave) {
      if (e.tocadoEm < limite) this.porChave.delete(k);
    }
  }
}

export const calendarioSombra = new CalendarioSombra();
