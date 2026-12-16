/**
 * E6.3 — o ESTADO DE PARTIDA de uma conversa simulada.
 *
 * Comportamento de fase (lead que já tem consulta, reserva pendente, oferta
 * vigente) só era testável com várias mensagens antes. `estadoInicial` põe
 * isso no calendário em memória da conversa (a sombra) ANTES do primeiro
 * turno — e o resto (<estado>, minha_reuniao, remarcar, cancelar, agendar com
 * a trava do valor) funciona como em produção, porque lê o mesmo calendário.
 *
 * Nomes, não ids: `servico` e `profissional` são os nomes do spec/catálogo
 * (sem diferenciar maiúsculas). `inicio` é ISO 8601; sem fuso, vale o fuso da conta.
 */

import { fromZonedTime } from 'date-fns-tz';
import { agendaService } from '../agenda.service';
import { calendarioSombra, type HorarioDaSombra, type ReservaDaSombra } from '../agenda/sombra';
import { codificarHorario } from '../agenda/horario-id';
import { validadeDaOferta, type HorarioDaOferta } from '../agenda/oferta';
import { lerAgendaDoAgente } from '../agenda/ferramentas';
import { rotuloDoHorario } from '../agenda/horarios';
import { formatarValor } from '../agenda/valor';

export interface HorarioInicial {
  servico: string;
  inicio: string;
  profissional: string;
}

export interface ReservaInicial extends HorarioInicial {
  /** PLT-02: a reserva venceu há N minutos (1 a 1440). Ausente = viva, vence em 30 min. */
  vencidaHaMinutos?: number | null;
  /** PLT-02: outra pessoa pegou o horário — `agendar` o encontra ocupado. */
  horarioOcupado?: boolean | null;
}

export interface EstadoInicial {
  agendamento?: HorarioInicial | null;
  reservaPendente?: ReservaInicial | null;
  /** `servico` por item é opcional: sem ele vale o da reserva/agendamento, ou o único serviço do catálogo. */
  oferta?: { inicio: string; profissional: string; servico?: string }[] | null;
  /** Só com `reservaPendente` de serviço com preço: o agente já disse o valor ao lead? Padrão false. */
  valorJaInformado?: boolean | null;
}

const MS_MINUTO = 60_000;
/** A reserva pendente do estado inicial vale por mais tempo que o de um teste lento. */
const VALIDADE_DA_RESERVA_MS = 30 * MS_MINUTO;

class EstadoInicialInvalido extends Error {}

const ISO_COM_FUSO = /(Z|[+-]\d{2}:?\d{2})$/;

function lerInicio(texto: string, tz: string, onde: string): Date {
  const t = String(texto ?? '').trim();
  const d = ISO_COM_FUSO.test(t) ? new Date(t) : fromZonedTime(t, tz);
  if (!t || Number.isNaN(d.getTime())) {
    throw new EstadoInicialInvalido(`estadoInicial.${onde}.inicio inválido: "${t}" (use ISO 8601, ex.: 2026-12-22T14:00:00-03:00).`);
  }
  return d;
}

/**
 * Carrega o estado inicial no calendário em memória de `chave`. Lança
 * `EstadoInicialInvalido` (mensagem acionável) para serviço/profissional
 * desconhecido ou agente sem agenda.
 */
export async function semearEstadoInicial(p: {
  accountId: string;
  agenteAgenda: unknown;
  chave: string;
  estado: EstadoInicial;
}): Promise<void> {
  const { estado, chave, accountId } = p;
  const agenda = lerAgendaDoAgente(p.agenteAgenda);
  if (!agenda) throw new EstadoInicialInvalido('estadoInicial: este agente não tem a habilidade de agenda ligada.');
  const c = await agendaService.catalogoDoAgente(accountId, agenda);
  const tz = c.timezone;
  const vinculo = { accountId, conversa: chave };

  const servicoPorNome = (nome: string, onde: string) => {
    const s = c.servicos.find((x) => x.nome.toLowerCase() === nome.trim().toLowerCase());
    if (!s) {
      throw new EstadoInicialInvalido(
        `estadoInicial.${onde}.servico "${nome}" não existe. Serviços do agente: ${c.servicos.map((x) => x.nome).join(', ')}.`
      );
    }
    return s;
  };
  const profPorNome = (nome: string, onde: string) => {
    const pr = c.profissionais.find((x) => x.nome.toLowerCase() === nome.trim().toLowerCase());
    if (!pr) {
      throw new EstadoInicialInvalido(
        `estadoInicial.${onde}.profissional "${nome}" não existe. Quem atende: ${c.profissionais.map((x) => x.nome).join(', ')}.`
      );
    }
    return pr;
  };

  const montar = (h: HorarioInicial, onde: string) => {
    const servico = servicoPorNome(h.servico, onde);
    const prof = profPorNome(h.profissional, onde);
    const inicio = lerInicio(h.inicio, tz, onde);
    const fim = new Date(inicio.getTime() + (servico.duracaoMinutos || 30) * MS_MINUTO);
    const base: HorarioDaSombra = {
      horarioId: codificarHorario({ profissionalId: prof.userId, produtoId: servico.id, inicio }, vinculo),
      profissionalId: prof.userId,
      produtoId: servico.id,
      inicio,
      fim,
      rotulo: rotuloDoHorario(inicio, tz),
      profissional: prof.nome,
      servico: servico.nome,
    };
    return { base, valor: servico.valorPadrao ?? 0 };
  };

  const marcada = estado.agendamento ? montar(estado.agendamento, 'agendamento').base : null;

  let pendente: ReservaDaSombra | null = null;
  let falas: string[] = [];
  if (estado.reservaPendente) {
    const { base, valor } = montar(estado.reservaPendente, 'reservaPendente');
    const agora = new Date();
    const vencidaHa = estado.reservaPendente.vencidaHaMinutos;
    if (vencidaHa !== null && vencidaHa !== undefined) {
      // Feita há (prazo + N) min e vencida há N: é o lead que respondeu o "Posso marcar?" tarde.
      const expiraEm = new Date(agora.getTime() - vencidaHa * MS_MINUTO);
      pendente = { ...base, criadaEm: new Date(expiraEm.getTime() - VALIDADE_DA_RESERVA_MS), expiraEm };
    } else {
      pendente = { ...base, criadaEm: agora, expiraEm: new Date(agora.getTime() + VALIDADE_DA_RESERVA_MS) };
    }
    if (estado.reservaPendente.horarioOcupado === true) pendente.ocupadoNaSombra = true;
    // A trava do valor lê as falas do agente desde a reserva (agenda.exigirReserva).
    if (estado.valorJaInformado === true && valor > 0) falas = [`O valor de ${base.servico} é ${formatarValor(valor)}.`];
  }

  let oferta = null;
  if (estado.oferta && estado.oferta.length > 0) {
    const padrao = estado.reservaPendente?.servico ?? estado.agendamento?.servico ?? (c.servicos.length === 1 ? c.servicos[0].nome : null);
    const horarios: HorarioDaOferta[] = estado.oferta.map((o, i) => {
      const nomeServico = o.servico ?? padrao;
      if (!nomeServico) {
        throw new EstadoInicialInvalido(`estadoInicial.oferta[${i}].servico é obrigatório (o agente tem mais de um serviço).`);
      }
      const servico = servicoPorNome(nomeServico, `oferta[${i}]`);
      const prof = profPorNome(o.profissional, `oferta[${i}]`);
      const inicio = lerInicio(o.inicio, tz, `oferta[${i}]`);
      return {
        n: i + 1,
        id: codificarHorario({ profissionalId: prof.userId, produtoId: servico.id, inicio }, vinculo),
        profissionalId: prof.userId,
        profissional: prof.nome,
        produtoId: servico.id,
        servico: servico.nome,
        inicio: inicio.toISOString(),
      };
    });
    const consultadoEm = new Date();
    oferta = { horarios, consultadoEm, validaAte: validadeDaOferta(consultadoEm, tz) };
  }

  calendarioSombra.semear(chave, { marcada, pendente, falas, oferta });
}

export function ehEstadoInicialInvalido(e: unknown): e is Error {
  return e instanceof EstadoInicialInvalido;
}
