/**
 * T-039 — agendamento pelo agente.
 *
 * O Google Calendar é a agenda: o evento vive lá e, editado lá, vence. Este
 * serviço é o que o Google não faz: sabe quando cada profissional trabalha e
 * quanto dura cada serviço, calcula os horários livres, segura o horário
 * enquanto o lead confirma, e liga a reunião à conversa — que é o que faz o
 * lembrete e o "minha reunião" existirem. Quem não conecta o Google usa a
 * agenda daqui, com as mesmas regras.
 *
 * O modelo NUNCA calcula horário. Ele pede a lista, oferece, e marca pelo id
 * que recebeu. O id é assinado e preso à conversa (ver agenda/horario-id.ts):
 * só vale o que `consultarHorarios` entregou NESTA conversa — id alterado,
 * inventado ou de outra conversa é recusado. E o horário é conferido de novo
 * na hora de marcar, contra as regras e contra o Google, com uma frase que o
 * modelo consegue repassar ao lead.
 *
 * TRAVAS DE ESTADO (02/12): a conversa que já tem consulta marcada não marca
 * de novo o mesmo serviço (`ja_marcado`); e, com `agenda.exigirReserva`
 * ligado no agente, `agendar` só confirma a reserva pendente (`sem_reserva`)
 * e só depois de o valor do serviço ter sido dito ao lead (`sem_valor`).
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { logger } from '../utils/logger';
import { AppError, ValidationError } from '../utils/errors';
import { agendaGoogleService, type EstadoGoogle } from './agenda-google.service';
import {
  calcularHorarios,
  horarioValido,
  rotuloDoHorario,
  partesDoHorario,
  validarHorarios,
  selecionarHorarios,
  janelaDoDiaCivil,
  minutosDoDia,
  nomeDoPeriodo,
  type HorariosSemanais,
  type Ocupacao,
  type Periodo,
} from './agenda/horarios';
import { calendarioSombra } from './agenda/sombra';
import { codificarHorario, decodificarHorario, type HorarioDecodificado, type VinculoDoHorario } from './agenda/horario-id';
import { mencionaValor } from './agenda/valor';
import { ofertaContem, validadeDaOferta, type HorarioDaOferta, type OfertaDaConversa } from './agenda/oferta';
import { lerHorariosDaMensagem, type LeituraDaMensagem } from './agenda/oferta-vista';
import { mesmaOferta, ofertaQueFica, type LugarDaOferta, type OfertaDoTurno } from './agenda/oferta-do-turno';
import { formatInTimeZone } from 'date-fns-tz';
import { ptBR } from 'date-fns/locale';
import { linhaDeDiaFechado, motivoDoDiaFechado, type FechamentosDaAgenda } from './agenda/feriados';

export interface ConfiguracaoDaAgenda {
  antecedenciaMinimaMinutos: number;
  janelaMaximaDias: number;
  passoMinutos: number;
  holdMinutos: number;
  etapaAoAgendar: string | null;
}

export const CONFIGURACAO_PADRAO: ConfiguracaoDaAgenda = {
  antecedenciaMinimaMinutos: 120,
  janelaMaximaDias: 30,
  passoMinutos: 30,
  // PLT-02 (spec 15/12 rev. 2): 30 min, o prazo do contrato. No WhatsApp o lead costuma responder o
  // "Posso marcar?" depois de 5 min. Configurável por conta (1 a 60) na tela da agenda.
  holdMinutos: 30,
  etapaAoAgendar: null,
};

export interface ProfissionalDaAgenda {
  userId: string;
  nome: string;
  email: string;
  ativo: boolean;
  horarios: HorariosSemanais;
  intervaloMinutos: number;
  google: EstadoGoogle;
}

export interface ServicoDaAgenda {
  id: string;
  nome: string;
  duracaoMinutos: number | null;
  ativo: boolean;
  /** ETAPA B — a tela de Serviços edita preço junto da duração. 0 = sem preço. */
  valorPadrao: number;
}

/** Um horário que o agente pode oferecer. `id` é o que ele devolve ao marcar. */
export interface HorarioOferecido {
  id: string;
  profissionalId: string;
  profissional: string;
  inicio: Date;
  fim: Date;
  rotulo: string;
}

/** O que o fluxo recebe quando uma reunião é marcada — vira `{{agenda.*}}`. */
export interface ReuniaoMarcada {
  eventoId: string;
  inicio: string;
  fim: string;
  data: string;
  hora: string;
  diaDaSemana: string;
  rotulo: string;
  profissionalId: string;
  profissional: string;
  servico: string;
  googleEventId: string | null;
  /** Etapa do funil que a conta manda aplicar ao marcar. */
  etapa: string | null;
  simulado?: true;
}

/**
 * A reserva que esta CONVERSA tem em aberto — é o que o agente lê no bloco
 * AGORA a cada mensagem e o que `agendar` sem ref confirma.
 */
export interface ReservaPendente {
  /** Id da reserva (CalendarEvent held) ou `sim:<horarioId>` em sombra. */
  reservaId: string;
  profissionalId: string;
  produtoId: string;
  inicio: Date;
  fim: Date;
  rotulo: string;
  profissional: string;
  servico: string;
  expiraEm: Date;
  /** Passou do hold. Ainda pode virar reunião se o horário continuar livre. */
  vencida: boolean;
  /** Quando a reserva foi feita — a trava do valor conta as falas a partir daqui. */
  criadaEm: Date;
  /** Só no simulador (`estadoInicial.reservaPendente.horarioOcupado`): outra pessoa pegou o horário. */
  ocupadoNaSombra?: boolean;
}

/**
 * Uma consulta que ESTA conversa marcou e que ainda vai acontecer. É o estado
 * que o bloco AGORA mostra depois de `agendar` e o que impede marcar de novo.
 */
export interface ConsultaMarcada {
  /** Id do CalendarEvent, ou `sim:<horarioId>` em sombra. */
  eventoId: string;
  profissionalId: string;
  produtoId: string | null;
  inicio: Date;
  fim: Date;
  rotulo: string;
  profissional: string;
  servico: string;
}

/**
 * Por que `reservar`/`agendar`/`remarcar` recusaram, quando a recusa tem texto
 * próprio para o modelo (ver agenda/ferramentas.ts). Sem código, vale o
 * `motivo` na frase genérica de sempre.
 */
export type CodigoDeRecusa =
  | 'id_desconhecido'
  | 'ja_marcado'
  | 'sem_reserva'
  | 'sem_valor'
  | 'outro_servico'
  | 'reserva_antiga'
  | 'reserva_vencida_ocupada';

export interface RecusaDaAgenda {
  ok: false;
  motivo: string;
  codigo?: CodigoDeRecusa;
  /** `ja_marcado`: a consulta que já existe nesta conversa. */
  marcada?: ConsultaMarcada;
  /**
   * `ja_marcado` de um `agendar` SEM ALVO (sem reserva pendente, sem id que
   * resolva) em que não dá para saber de qual serviço era a chamada: a
   * resposta precisa dizer também o que fazer se o lead quer OUTRO serviço.
   */
  semAlvo?: boolean;
  /** `sem_valor`: o serviço e o valor que faltou dizer ao lead. `outro_servico`: o serviço do horário pedido. */
  servico?: string;
  valor?: number;
  /** `outro_servico`: o serviço da consulta que está marcada. */
  servicoMarcado?: string;
  /** `reserva_antiga`: o rótulo da reserva pendente, anterior à última consulta e fora da oferta. */
  rotuloDaReserva?: string;
  /** `reserva_vencida_ocupada` (PLT-02): o horário da reserva vencida, para buscar os mais próximos. */
  horarioDaReserva?: { inicio: Date; profissionalId: string; produtoId: string };
}

/** O que o agente pode marcar — o campo `agenda` dele, como o serviço enxerga. */
/**
 * Como o lead lê o profissional de uma reunião gravada: `nomeExibicao` ("Dra. Natiele"); sem ele, o
 * nome do usuário (correções 17/12 — as ferramentas mostravam "Nattielle diniz silva").
 */
function nomeDoProfissional(p: { nome: string; agendaProfissional?: { nomeExibicao: string | null } | null } | null | undefined): string {
  return p?.agendaProfissional?.nomeExibicao?.trim() || p?.nome || 'profissional';
}

export interface AgendaParaMarcar extends FechamentosDaAgenda {
  profissionalIds: string[];
  produtoIds: string[];
  /**
   * Trava para marcar (spec: `agenda.exigirReserva`). Ligada, `agendar` só
   * confirma a reserva pendente da conversa — nunca um horário direto — e,
   * se o serviço tem valor, só depois de o agente ter dito esse valor ao lead.
   */
  exigirReserva?: boolean;
}

interface ServicoDoCatalogo {
  id: string;
  nome: string;
  duracaoMinutos: number;
  /** Preço do serviço (Product.valorPadrao). 0 = sem preço. */
  valorPadrao: number;
}

interface RegrasDoProfissional {
  userId: string;
  nome: string;
  horarios: HorariosSemanais;
  intervaloMinutos: number;
  google: EstadoGoogle;
}

const MINUTO = 60_000;
const DIA = 24 * 60 * MINUTO;
/** Quantos dias à frente a primeira consulta olha. Vazio, estende até a janela máxima. */
const DIAS_DA_PRIMEIRA_CONSULTA = 7;
/** Reserva de simulador: nada é gravado, e o id diz isso. */
const PREFIXO_SIMULADO = 'sim:';
/** Teto de opções que uma consulta devolve ao agente. */
const LIMITE_PADRAO_DE_OPCOES = 8;
/**
 * Sem pedido nenhum: cada período do dia QUE TEM vaga rende até N opções (o meio-dia é uma hora só:
 * 1). Quem atende só à noite (ou só ao meio-dia) também recebe horários — antes só manhã e tarde
 * contavam e esse caso voltava "nenhum horário livre".
 */
const QUOTA_SEM_PEDIDO = { manha: 2, meio_dia: 1, tarde: 2, noite: 2 } as const;
/** Dias COM vaga que a consulta sem pedido oferece (dia sem vaga não conta, segue para o próximo). */
const DIAS_SEM_PEDIDO = 3;
/** Teto de opções da consulta sem pedido, e o quanto cabe por dia (12 / 3). */
const TETO_SEM_PEDIDO = 12;
const POR_DIA_SEM_PEDIDO = TETO_SEM_PEDIDO / DIAS_SEM_PEDIDO;
/**
 * Por quanto tempo uma reserva VENCIDA ainda conta como "a reserva desta
 * conversa". O lead que responde "sim" uma hora depois do hold de 5 min
 * não perdeu o horário se ele continua livre — é o que uma recepcionista
 * faria. Mais que isso, a conversa é outra.
 */
const JANELA_DA_RESERVA_VENCIDA_MS = 24 * 60 * MINUTO;
/** Quantas consultas marcadas da conversa entram no estado (bloco AGORA e trava de "já marcado"). */
const MAXIMO_DE_CONSULTAS_NO_ESTADO = 5;
/** Quantas falas nossas, da mais nova para trás, a trava do valor lê depois da reserva. */
const FALAS_LIDAS_PELA_TRAVA_DO_VALOR = 50;

// ============================================
// Ids de horário
// ============================================
// O id é assinado e preso à CONVERSA (agenda/horario-id.ts). Aqui só se decide
// qual é a conversa: fora da sombra, o id dela; em sombra, a chave do
// calendário em memória — a mesma que guarda a reserva fingida.

function conversaDoVinculo(p: { conversationId?: string | null; chaveDeSombra?: string | null; shadow?: boolean }): string | null {
  return (p.shadow ? (p.chaveDeSombra ?? p.conversationId) : p.conversationId) ?? null;
}

/** A recusa de um id que não saiu de `consultar_horarios` nesta conversa. */
function recusaPorIdDesconhecido(): RecusaDaAgenda {
  return { ok: false, codigo: 'id_desconhecido', motivo: 'esse id não veio da última consulta' };
}

/** `agenda.exigirReserva`: `agendar` só confirma a reserva pendente da conversa. */
function recusaPorFaltaDeReserva(): RecusaDaAgenda {
  return { ok: false, codigo: 'sem_reserva', motivo: 'reserve o horário e informe o valor antes de marcar' };
}

/** A consulta como o modelo a lê: "quinta-feira, 01/10 às 10:00 com Dra. Marina (Botox)". */
function descreverConsulta(m: { rotulo: string; profissional: string; servico: string }): string {
  return `${m.rotulo} com ${m.profissional} (${m.servico})`;
}

function recusaPorJaMarcado(marcada: ConsultaMarcada, semAlvo = false): RecusaDaAgenda {
  return {
    ok: false,
    codigo: 'ja_marcado',
    motivo: `já está marcado: ${descreverConsulta(marcada)}`,
    marcada,
    ...(semAlvo ? { semAlvo: true } : {}),
  };
}

class AgendaService {
  // ============================================
  // Regras (a tela de configuração)
  // ============================================

  private async timezoneDaConta(accountId: string): Promise<string> {
    const conta = await prisma.account.findUnique({ where: { id: accountId }, select: { timezone: true } });
    return conta?.timezone?.trim() || 'America/Sao_Paulo';
  }

  async configuracaoDaConta(accountId: string): Promise<ConfiguracaoDaAgenda> {
    const row = await prisma.agendaConfiguracao.findUnique({ where: { accountId } });
    if (!row) return { ...CONFIGURACAO_PADRAO };
    return {
      antecedenciaMinimaMinutos: row.antecedenciaMinimaMinutos,
      janelaMaximaDias: row.janelaMaximaDias,
      passoMinutos: row.passoMinutos,
      holdMinutos: row.holdMinutos,
      etapaAoAgendar: row.etapaAoAgendar,
    };
  }

  /** Tudo que a tela de regras mostra, numa chamada. */
  async configuracao(accountId: string): Promise<{
    timezone: string;
    configuracao: ConfiguracaoDaAgenda;
    profissionais: ProfissionalDaAgenda[];
    servicos: ServicoDaAgenda[];
  }> {
    const [timezone, configuracao, usuarios, regras, produtos] = await Promise.all([
      this.timezoneDaConta(accountId),
      this.configuracaoDaConta(accountId),
      prisma.user.findMany({
        where: { accountId, status: 'active', role: { in: ['admin', 'agent'] } },
        select: { id: true, nome: true, email: true },
        orderBy: { nome: 'asc' },
      }),
      prisma.agendaProfissional.findMany({ where: { accountId } }),
      prisma.product.findMany({
        where: { accountId },
        select: { id: true, nome: true, duracaoMinutos: true, ativo: true, valorPadrao: true },
        orderBy: { nome: 'asc' },
      }),
    ]);

    const servicos: ServicoDaAgenda[] = produtos.map((p) => ({
      ...p,
      valorPadrao: Number(p.valorPadrao),
    }));

    const porUsuario = new Map(regras.map((r) => [r.userId, r]));
    const profissionais = await Promise.all(
      usuarios.map(async (u) => {
        const r = porUsuario.get(u.id);
        return {
          userId: u.id,
          nome: u.nome,
          email: u.email,
          ativo: r?.ativo ?? false,
          horarios: (r?.horarios ?? {}) as unknown as HorariosSemanais,
          intervaloMinutos: r?.intervaloMinutos ?? 0,
          google: await agendaGoogleService.estado(u.id),
        };
      })
    );

    return { timezone, configuracao, profissionais, servicos };
  }

  async salvarConfiguracao(
    accountId: string,
    input: Partial<ConfiguracaoDaAgenda>
  ): Promise<ConfiguracaoDaAgenda> {
    const atual = await this.configuracaoDaConta(accountId);
    const inteiro = (v: unknown, nome: string, min: number, max: number, padrao: number): number => {
      if (v === undefined || v === null) return padrao;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        throw new ValidationError(`${nome} precisa ser um inteiro entre ${min} e ${max}`);
      }
      return n;
    };
    const dados = {
      antecedenciaMinimaMinutos: inteiro(input.antecedenciaMinimaMinutos, 'Antecedência mínima', 0, 7 * 24 * 60, atual.antecedenciaMinimaMinutos),
      janelaMaximaDias: inteiro(input.janelaMaximaDias, 'Janela máxima', 1, 180, atual.janelaMaximaDias),
      passoMinutos: inteiro(input.passoMinutos, 'Passo', 5, 240, atual.passoMinutos),
      holdMinutos: inteiro(input.holdMinutos, 'Reserva', 1, 60, atual.holdMinutos),
      etapaAoAgendar:
        input.etapaAoAgendar === undefined
          ? atual.etapaAoAgendar
          : typeof input.etapaAoAgendar === 'string' && input.etapaAoAgendar.trim()
            ? input.etapaAoAgendar.trim().slice(0, 120)
            : null,
    };
    await prisma.agendaConfiguracao.upsert({
      where: { accountId },
      create: { accountId, ...dados },
      update: dados,
    });
    return dados;
  }

  async salvarProfissional(
    accountId: string,
    userId: string,
    input: { ativo?: boolean; horarios?: unknown; intervaloMinutos?: number; nomeExibicao?: string | null }
  ): Promise<ProfissionalDaAgenda> {
    const usuario = await prisma.user.findFirst({
      where: { id: userId, accountId, status: 'active' },
      select: { id: true, nome: true, email: true },
    });
    if (!usuario) throw new AppError('Usuário não encontrado nesta conta', 404, 'NOT_FOUND');

    const atual = await prisma.agendaProfissional.findUnique({ where: { userId } });
    const dados: { ativo?: boolean; horarios?: object; intervaloMinutos?: number; nomeExibicao?: string | null } = {};
    // E7.3 — como o lead lê o nome ("Dra. Natiele"); vazio/null volta ao nome do usuário.
    if (input.nomeExibicao !== undefined) dados.nomeExibicao = input.nomeExibicao?.trim().slice(0, 120) || null;

    if (input.ativo !== undefined) dados.ativo = Boolean(input.ativo);
    if (input.horarios !== undefined) {
      const { horarios, erros } = validarHorarios(input.horarios);
      if (erros.length > 0) throw new ValidationError(erros.join(' '));
      dados.horarios = horarios;
    }
    if (input.intervaloMinutos !== undefined) {
      const n = Number(input.intervaloMinutos);
      if (!Number.isInteger(n) || n < 0 || n > 240) {
        throw new ValidationError('Intervalo precisa ser um inteiro entre 0 e 240 minutos');
      }
      dados.intervaloMinutos = n;
    }

    const salvo = await prisma.agendaProfissional.upsert({
      where: { userId },
      create: {
        accountId,
        userId,
        ativo: dados.ativo ?? true,
        horarios: (dados.horarios ?? atual?.horarios ?? {}) as object,
        intervaloMinutos: dados.intervaloMinutos ?? 0,
        nomeExibicao: dados.nomeExibicao ?? null,
      },
      update: dados,
    });

    return {
      userId,
      nome: usuario.nome,
      email: usuario.email,
      ativo: salvo.ativo,
      horarios: salvo.horarios as unknown as HorariosSemanais,
      intervaloMinutos: salvo.intervaloMinutos,
      google: await agendaGoogleService.estado(userId),
    };
  }

  async salvarServico(
    accountId: string,
    productId: string,
    duracaoMinutos: number | null
  ): Promise<ServicoDaAgenda> {
    const produto = await prisma.product.findFirst({ where: { id: productId, accountId }, select: { id: true } });
    if (!produto) throw new AppError('Produto não encontrado nesta conta', 404, 'NOT_FOUND');
    let duracao: number | null = null;
    if (duracaoMinutos !== null && duracaoMinutos !== undefined && duracaoMinutos !== ('' as unknown)) {
      const n = Number(duracaoMinutos);
      if (!Number.isInteger(n) || n < 5 || n > 600) {
        throw new ValidationError('Duração precisa ser um inteiro entre 5 e 600 minutos');
      }
      duracao = n;
    }
    const salvo = await prisma.product.update({
      where: { id: productId },
      data: { duracaoMinutos: duracao },
      select: { id: true, nome: true, duracaoMinutos: true, ativo: true, valorPadrao: true },
    });
    return { ...salvo, valorPadrao: Number(salvo.valorPadrao) };
  }

  /**
   * O que o AGENTE pode marcar: os profissionais e serviços que ele tem
   * permissão de usar, já filtrados pelo que está ativo nas regras. É daqui
   * que saem os enums das ferramentas — o modelo só enxerga nomes válidos.
   */
  async catalogoDoAgente(
    accountId: string,
    agenda: { profissionalIds: string[]; produtoIds: string[] }
  ): Promise<{
    timezone: string;
    configuracao: ConfiguracaoDaAgenda;
    profissionais: RegrasDoProfissional[];
    servicos: ServicoDoCatalogo[];
  }> {
    const [timezone, configuracao, regras, produtos] = await Promise.all([
      this.timezoneDaConta(accountId),
      this.configuracaoDaConta(accountId),
      prisma.agendaProfissional.findMany({
        where: {
          accountId,
          ativo: true,
          userId: { in: agenda.profissionalIds },
          user: { status: 'active' },
        },
        include: { user: { select: { id: true, nome: true } } },
      }),
      prisma.product.findMany({
        where: { accountId, ativo: true, id: { in: agenda.produtoIds }, duracaoMinutos: { not: null } },
        select: { id: true, nome: true, duracaoMinutos: true, valorPadrao: true },
        orderBy: { nome: 'asc' },
      }),
    ]);

    const profissionais = await Promise.all(
      regras.map(async (r) => ({
        userId: r.userId,
        // Correções 17/12: o lead lê `nomeExibicao` ("Dra. Natiele") em todo lugar, não o nome do usuário.
        nome: r.nomeExibicao?.trim() || r.user.nome,
        horarios: r.horarios as unknown as HorariosSemanais,
        intervaloMinutos: r.intervaloMinutos,
        google: await agendaGoogleService.estado(r.userId),
      }))
    );

    return {
      timezone,
      configuracao,
      profissionais,
      servicos: produtos.map((p) => {
        const valor = Number(p.valorPadrao);
        return {
          id: p.id,
          nome: p.nome,
          duracaoMinutos: p.duracaoMinutos as number,
          valorPadrao: Number.isFinite(valor) && valor > 0 ? valor : 0,
        };
      }),
    };
  }

  // ============================================
  // Ocupações
  // ============================================

  /**
   * O que está ocupado pra um profissional numa janela: agenda local (marcado
   * ou reservado com reserva vigente) + Google, se conectado. Google que falha
   * NÃO vira "livre": devolve `indisponivel` e quem chamou decide o que dizer.
   */
  private async ocupacoesDe(
    accountId: string,
    prof: RegrasDoProfissional,
    de: Date,
    ate: Date,
    agora: Date,
    ignorarEventoId?: string
  ): Promise<{ ocupados: Ocupacao[]; indisponivel: string | null }> {
    const locais = await prisma.calendarEvent.findMany({
      where: {
        accountId,
        profissionalUserId: prof.userId,
        startTime: { lt: ate },
        endTime: { gt: de },
        ...(ignorarEventoId ? { id: { not: ignorarEventoId } } : {}),
        OR: [{ status: 'scheduled' }, { status: 'held', holdExpiresAt: { gt: agora } }],
      },
      select: { startTime: true, endTime: true },
    });
    const ocupados: Ocupacao[] = locais.map((e) => ({ inicio: e.startTime, fim: e.endTime }));

    if (!prof.google.conectado) return { ocupados, indisponivel: null };
    if (prof.google.precisaReconectar) {
      return { ocupados, indisponivel: `a agenda de ${prof.nome} precisa ser reconectada ao Google` };
    }
    try {
      const doGoogle = await agendaGoogleService.listarOcupados(accountId, prof.userId, de, ate);
      for (const o of doGoogle) ocupados.push({ inicio: o.inicio, fim: o.fim });
      return { ocupados, indisponivel: null };
    } catch (err) {
      logger.warn('[agenda] Google indisponível ao listar ocupações', {
        accountId,
        userId: prof.userId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ocupados, indisponivel: `a agenda de ${prof.nome} está indisponível agora` };
    }
  }

  // ============================================
  // Consulta
  // ============================================

  /**
   * O que oferecer. Três pedidos possíveis, combináveis: um DIA ("terça",
   * "amanhã" → data civil), um PERÍODO (manhã/tarde/noite) e um HORÁRIO
   * desejado ("15:00"). O que volta é ESPALHADO — nunca só os primeiros da
   * grade: o piloto oferecia 08:00, 08:30 e 09:00 pra quem pediu "de tarde".
   * Sem pedido nenhum: ~2 por período que tenha vaga (manhã, meio-dia, tarde, noite) dos próximos
   * 3 dias com vaga, no máximo 12.
   */
  async consultarHorarios(params: {
    accountId: string;
    /** Feriados e bloqueios (correções 17/12) vêm junto: dia fechado não é oferecido. */
    agenda: { profissionalIds: string[]; produtoIds: string[] } & FechamentosDaAgenda;
    produtoId: string;
    /** Restringe a um profissional. Ausente = todos os que o agente pode marcar. */
    profissionalId?: string | null;
    periodo?: Periodo | null;
    /** Data civil (AAAA-MM-DD) no fuso da conta: só esse dia (com fallback pros seguintes). */
    dia?: string | null;
    /** "15:00": os mais próximos vencem. */
    horarioDesejado?: string | null;
    /** "O mais cedo": os primeiros livres (do período, se houver), em vez de espalhados. */
    maisCedo?: boolean;
    de?: Date | null;
    limite?: number;
    /**
     * A conversa em que os horários serão oferecidos: os ids só valem nela.
     * Ausente (tela de regras) = ids que nenhuma conversa aceita.
     */
    conversationId?: string | null;
    /** Sombra: a chave do calendário em memória (a conversa simulada). */
    chaveDeSombra?: string | null;
    shadow?: boolean;
    agora?: Date;
  }): Promise<{
    horarios: HorarioOferecido[];
    avisos: string[];
    /** Correções 17/12: o dia pedido está fechado — "25/12 não tem atendimento (feriado: Natal)." */
    fechado?: string;
  }> {
    const agora = params.agora ?? new Date();
    const catalogo = await this.catalogoDoAgente(params.accountId, params.agenda);
    const diaFechado = (data: string): boolean => motivoDoDiaFechado(data, params.agenda) !== null;
    const servico = catalogo.servicos.find((s) => s.id === params.produtoId);
    if (!servico) throw new ValidationError('Este serviço não pode ser agendado por este agente');

    const profissionais = params.profissionalId
      ? catalogo.profissionais.filter((p) => p.userId === params.profissionalId)
      : catalogo.profissionais;
    if (profissionais.length === 0) {
      throw new ValidationError('Nenhum profissional disponível para este agente');
    }

    const tz = catalogo.timezone;
    const periodo = params.periodo ?? null;
    const desejado = params.horarioDesejado ? minutosDoDia(params.horarioDesejado) : null;
    const diaPedido = params.dia ? janelaDoDiaCivil(params.dia, tz) : null;
    const limite = Math.max(1, Math.min(params.limite ?? LIMITE_PADRAO_DE_OPCOES, 20));
    const avisos: string[] = [];

    // A reserva desta conversa não ocupa o horário PARA ELA: a consulta nova
    // que cobre o horário reservado volta a listá-lo (E2.6 — sem isto, quem
    // reservou A e pediu "tem mais cedo?" perdia A da oferta e o "sim" a A
    // virava "reserva anterior à última consulta"). Em sombra a reserva
    // fingida nunca ocupou nada.
    const pendenteDaConversa = params.conversationId && !params.shadow
      ? await this.reservaPendente({ accountId: params.accountId, conversationId: params.conversationId, shadow: false, agora })
      : null;
    // Só a do MESMO serviço: a de outro serviço segura o profissional de verdade (reservar o outro nesse horário não cabe).
    const propria = pendenteDaConversa && pendenteDaConversa.produtoId === params.produtoId ? pendenteDaConversa : null;

    const buscar = async (de: Date, ate: Date): Promise<HorarioOferecido[]> => {
      const todos: HorarioOferecido[] = [];
      for (const prof of profissionais) {
        const { ocupados, indisponivel } = await this.ocupacoesDe(
          params.accountId,
          prof,
          new Date(de.getTime() - DIA),
          new Date(ate.getTime() + DIA),
          agora,
          propria?.reservaId
        );
        if (indisponivel) {
          if (!avisos.includes(indisponivel)) avisos.push(indisponivel);
          continue;
        }
        const livres = calcularHorarios({
          agora,
          timezone: tz,
          horarios: prof.horarios,
          duracaoMinutos: servico.duracaoMinutos,
          intervaloMinutos: prof.intervaloMinutos,
          passoMinutos: catalogo.configuracao.passoMinutos,
          antecedenciaMinimaMinutos: catalogo.configuracao.antecedenciaMinimaMinutos,
          janelaMaximaDias: catalogo.configuracao.janelaMaximaDias,
          de,
          ate,
          ocupados,
          diaFechado,
        });
        for (const h of livres) {
          todos.push({
            id: '',
            profissionalId: prof.userId,
            profissional: prof.nome,
            inicio: h.inicio,
            fim: h.fim,
            rotulo: rotuloDoHorario(h.inicio, tz),
          });
        }
      }
      todos.sort((a, b) => a.inicio.getTime() - b.inicio.getTime());
      return todos;
    };

    // Que fatia do que foi encontrado vira oferta. Sem dia pedido, no máximo
    // 3 dias: com 5 dias na janela, as rodadas entre dias engoliam o fim da
    // tarde (13:00 de cada dia e nada mais) — que é o "só as primeiras" de
    // novo, só que entre dias.
    const selecionar = (todos: HorarioOferecido[], soUmDia: boolean): HorarioOferecido[] => {
      if (desejado !== null) {
        return selecionarHorarios(todos, {
          tz,
          limite,
          periodo,
          horarioDesejadoMinutos: desejado,
          porDia: soUmDia ? limite : 3,
          diasMaximos: soUmDia ? 1 : DIAS_SEM_PEDIDO,
        });
      }
      if (periodo || soUmDia || params.maisCedo) {
        return selecionarHorarios(todos, {
          tz,
          limite,
          periodo,
          maisCedo: params.maisCedo === true,
          porDia: soUmDia ? limite : 3,
          diasMaximos: soUmDia ? 1 : DIAS_SEM_PEDIDO,
        });
      }
      return selecionarHorarios(todos, {
        tz,
        limite: TETO_SEM_PEDIDO,
        quotaPorPeriodo: QUOTA_SEM_PEDIDO,
        porDia: POR_DIA_SEM_PEDIDO,
        diasMaximos: DIAS_SEM_PEDIDO,
      });
    };

    // O id só é calculado para o que VAI ser oferecido (a grade inteira pode
    // ter centenas de horários), e sai preso a esta conversa.
    const vinculo: VinculoDoHorario = { accountId: params.accountId, conversa: conversaDoVinculo(params) };
    const comIds = (lista: HorarioOferecido[]): HorarioOferecido[] =>
      lista.map((h) => ({
        ...h,
        id: codificarHorario({ profissionalId: h.profissionalId, produtoId: servico.id, inicio: h.inicio }, vinculo),
      }));

    const janelaMaxima = new Date(agora.getTime() + catalogo.configuracao.janelaMaximaDias * DIA);

    // ---- Um dia específico: só ele; vazio, os dias seguintes com aviso ----
    if (diaPedido) {
      const rotuloDoDia = formatInTimeZone(diaPedido.inicio, tz, "EEEE, dd/MM", { locale: ptBR });
      if (diaPedido.fim <= agora) {
        avisos.push(`${rotuloDoDia} já passou`);
        return { horarios: [], avisos };
      }
      // Correções 17/12 (item 2): dia fechado (feriado, bloqueio). A linha diz por quê, e vêm os horários
      // do PRÓXIMO dia com atendimento — os 7 dias seguintes; vazios, até a janela máxima.
      const motivo = params.dia ? motivoDoDiaFechado(params.dia, params.agenda) : null;
      if (motivo && params.dia) {
        const fechado = linhaDeDiaFechado(params.dia, motivo);
        const curto = new Date(Math.min(diaPedido.fim.getTime() + DIAS_DA_PRIMEIRA_CONSULTA * DIA, janelaMaxima.getTime()));
        let proximos = curto > diaPedido.fim ? selecionar(await buscar(diaPedido.fim, curto), true) : [];
        if (proximos.length === 0 && janelaMaxima > curto) proximos = selecionar(await buscar(curto, janelaMaxima), true);
        return { horarios: comIds(proximos), avisos, fechado };
      }
      const noDia = selecionar(await buscar(diaPedido.inicio, diaPedido.fim), true);
      if (noDia.length > 0) return { horarios: comIds(noDia), avisos };

      avisos.push(`nenhum horário livre em ${rotuloDoDia}${periodo ? ` (${nomeDoPeriodo(periodo)})` : ''}; estes são os mais próximos`);
      const ate = new Date(Math.min(diaPedido.fim.getTime() + DIAS_DA_PRIMEIRA_CONSULTA * DIA, janelaMaxima.getTime()));
      const seguintes = ate > diaPedido.fim ? await buscar(diaPedido.fim, ate) : [];
      return { horarios: comIds(selecionar(seguintes, false)), avisos };
    }

    // ---- Sem dia: a semana que vem; vazia, até onde a janela máxima deixa ----
    const de = params.de && params.de > agora ? params.de : agora;
    let encontrados = await buscar(de, new Date(Math.min(de.getTime() + DIAS_DA_PRIMEIRA_CONSULTA * DIA, janelaMaxima.getTime())));
    let horarios = selecionar(encontrados, false);
    if (horarios.length === 0 && de.getTime() + DIAS_DA_PRIMEIRA_CONSULTA * DIA < janelaMaxima.getTime()) {
      encontrados = await buscar(de, janelaMaxima);
      horarios = selecionar(encontrados, false);
    }
    return { horarios: comIds(horarios), avisos };
  }

  // ============================================
  // A reserva pendente da conversa
  // ============================================

  /**
   * A reserva que esta conversa tem em aberto (viva ou vencida há pouco).
   * É o que faz "reservei num turno, confirmo no seguinte" funcionar sem o
   * modelo precisar carregar a ref entre mensagens — que era onde o piloto
   * perdia 13 de 15 agendamentos.
   */
  async reservaPendente(params: {
    accountId: string;
    conversationId: string | null;
    /** Sombra: a chave do calendário em memória (a conversa simulada). */
    chaveDeSombra?: string | null;
    shadow: boolean;
    agora?: Date;
  }): Promise<ReservaPendente | null> {
    const agora = params.agora ?? new Date();

    if (params.shadow) {
      const chave = params.chaveDeSombra ?? params.conversationId;
      if (!chave) return null;
      const r = calendarioSombra.pendente(chave);
      if (!r) return null;
      return {
        reservaId: PREFIXO_SIMULADO + r.horarioId,
        profissionalId: r.profissionalId,
        produtoId: r.produtoId,
        inicio: r.inicio,
        fim: r.fim,
        rotulo: r.rotulo,
        profissional: r.profissional,
        servico: r.servico,
        expiraEm: r.expiraEm,
        vencida: r.expiraEm <= agora,
        criadaEm: r.criadaEm,
        ...(r.ocupadoNaSombra ? { ocupadoNaSombra: true } : {}),
      };
    }

    if (!params.conversationId) return null;
    const ev = await prisma.calendarEvent.findFirst({
      where: {
        accountId: params.accountId,
        conversationId: params.conversationId,
        status: 'held',
        profissionalUserId: { not: null },
        productId: { not: null },
        holdExpiresAt: { gt: new Date(agora.getTime() - JANELA_DA_RESERVA_VENCIDA_MS) },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        profissional: { select: { nome: true, agendaProfissional: { select: { nomeExibicao: true } } } },
        product: { select: { nome: true } },
      },
    });
    if (!ev?.profissionalUserId || !ev.productId || !ev.holdExpiresAt) return null;
    const timezone = await this.timezoneDaConta(params.accountId);
    return {
      reservaId: ev.id,
      profissionalId: ev.profissionalUserId,
      produtoId: ev.productId,
      inicio: ev.startTime,
      fim: ev.endTime,
      rotulo: rotuloDoHorario(ev.startTime, timezone),
      profissional: nomeDoProfissional(ev.profissional),
      servico: ev.product?.nome ?? ev.title,
      expiraEm: ev.holdExpiresAt,
      vencida: ev.holdExpiresAt <= agora,
      criadaEm: ev.createdAt,
    };
  }

  // ============================================
  // A oferta de horários da conversa (E2.1)
  // ============================================

  /**
   * Grava a oferta da conversa: a lista numerada que `consultar_horarios`
   * acabou de devolver. A consulta nova SUBSTITUI a anterior. Em sombra vai
   * para o calendário em memória; sem conversa (tela de regras, teste de
   * agente) não há onde gravar e devolve `false`.
   */
  async gravarOferta(params: {
    conversationId: string | null;
    accountId: string;
    chaveDeSombra?: string | null;
    shadow: boolean;
    horarios: HorarioDaOferta[];
    timezone: string;
    agora?: Date;
  }): Promise<boolean> {
    const consultadoEm = params.agora ?? new Date();
    if (params.horarios.length === 0) return false;
    const oferta: OfertaDaConversa = {
      horarios: params.horarios,
      consultadoEm,
      validaAte: validadeDaOferta(consultadoEm, params.timezone),
    };
    if (params.shadow) {
      const chave = params.chaveDeSombra ?? params.conversationId;
      if (!chave) return false;
      calendarioSombra.gravarOferta(chave, oferta);
      return true;
    }
    if (!params.conversationId) return false;
    const dados = {
      accountId: params.accountId,
      horarios: oferta.horarios as unknown as object,
      consultadoEm: oferta.consultadoEm,
      validaAte: oferta.validaAte,
    };
    await prisma.ofertaAgenda.upsert({
      where: { conversationId: params.conversationId },
      create: { conversationId: params.conversationId, ...dados },
      update: dados,
    });
    return true;
  }

  /**
   * Item 5 (spec 16/12): troca a oferta da conversa SÓ se a gravada ainda é a `esperado` — pelo instante
   * da consulta, que é único por gravação; `null` = nenhuma gravada. Se outro turno consultou no
   * meio-tempo, a oferta dele vence: nada muda e devolve `false`. `nova: null` apaga. Diferente de
   * `gravarOferta`, grava a oferta como veio (não recalcula consulta nem validade).
   */
  async trocarOfertaSe(params: {
    lugar: LugarDaOferta;
    esperado: Date | null;
    nova: OfertaDaConversa | null;
  }): Promise<boolean> {
    const { lugar, esperado } = params;
    const nova = params.nova && params.nova.horarios.length > 0 ? params.nova : null;
    if (lugar.shadow) {
      const chave = lugar.chaveDeSombra ?? lugar.conversationId;
      return chave ? calendarioSombra.trocarOfertaSe(chave, esperado, nova) : false;
    }
    if (!lugar.conversationId) return false;
    const onde = { conversationId: lugar.conversationId, accountId: lugar.accountId };
    if (esperado) {
      if (!nova) {
        const r = await prisma.ofertaAgenda.deleteMany({ where: { ...onde, consultadoEm: esperado } });
        return r.count > 0;
      }
      const r = await prisma.ofertaAgenda.updateMany({
        where: { ...onde, consultadoEm: esperado },
        data: { horarios: nova.horarios as unknown as object, consultadoEm: nova.consultadoEm, validaAte: nova.validaAte },
      });
      return r.count > 0;
    }
    // Esperava nenhuma: só cria. Se apareceu uma no meio-tempo (outro turno consultou), a dele fica.
    if (!nova) return false;
    try {
      await prisma.ofertaAgenda.create({
        data: { ...onde, horarios: nova.horarios as unknown as object, consultadoEm: nova.consultadoEm, validaAte: nova.validaAte },
      });
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return false;
      throw err;
    }
  }

  /**
   * Item 5 (spec 16/12): fecha o turno que consultou horários com o texto que o lead RECEBEU (vazio =
   * nada chegou a ele). Fica a oferta que a mensagem mostra (`ofertaQueFica`). `gravada` diz o que está
   * gravado agora: a lista da consulta (o bloco que envia no próprio passo, o simulador) ou a de antes
   * (o toque de follow-up, que volta à de antes até o envio). A troca é condicional (`trocarOfertaSe`).
   */
  async fecharOfertaDoTurno(
    t: OfertaDoTurno,
    textoEntregue: string,
    gravada: 'consultada' | 'antes'
  ): Promise<{ leitura: LeituraDaMensagem; trocou: boolean }> {
    let leitura = lerHorariosDaMensagem(t.consultada.horarios, textoEntregue ?? '', t.tz);
    // Reserva pendente na consulta, mas fora do que a mensagem mostrou ("Tenho também 14h ou 16h", com 15h
    // reservado): a oferta sem ela faria o "mantém às 15h" do lead ser recusado como reserva antiga — o que a
    // v1.6 não fazia. Na dúvida, a lista inteira da consulta.
    if (leitura.tipo === 'vistos') {
      const pendente = await this.reservaPendente({
        accountId: t.lugar.accountId,
        conversationId: t.lugar.conversationId,
        chaveDeSombra: t.lugar.chaveDeSombra,
        shadow: t.lugar.shadow,
      });
      if (pendente && ofertaContem(t.consultada, pendente) && !ofertaContem(leitura, pendente)) {
        leitura = { tipo: 'incerto', motivo: `a reserva pendente (${pendente.rotulo}) está na consulta, mas a mensagem não a mostra` };
      }
    }
    const fica = ofertaQueFica(t, leitura);
    const atual = gravada === 'consultada' ? t.consultada : t.antes;
    if (leitura.tipo === 'incerto') {
      logger.info('[agenda] a mensagem cita horário, mas não dá para saber qual; fica a lista inteira da consulta', {
        conversationId: t.lugar.conversationId,
        motivo: leitura.motivo,
      });
    }
    if (mesmaOferta(fica, atual)) return { leitura, trocou: false };
    const trocou = await this.trocarOfertaSe({ lugar: t.lugar, esperado: atual?.consultadoEm ?? null, nova: fica });
    return { leitura, trocou };
  }

  /** A última oferta gravada desta conversa (vencida ou não — quem lê decide com `lerOferta`). */
  async ofertaDaConversa(params: {
    accountId: string;
    conversationId: string | null;
    chaveDeSombra?: string | null;
    shadow: boolean;
  }): Promise<OfertaDaConversa | null> {
    if (params.shadow) {
      const chave = params.chaveDeSombra ?? params.conversationId;
      return chave ? calendarioSombra.oferta(chave) : null;
    }
    if (!params.conversationId) return null;
    const o = await prisma.ofertaAgenda.findFirst({
      where: { conversationId: params.conversationId, accountId: params.accountId },
    });
    if (!o || !Array.isArray(o.horarios)) return null;
    return { horarios: o.horarios as unknown as HorarioDaOferta[], consultadoEm: o.consultadoEm, validaAte: o.validaAte };
  }

  /**
   * O valor do serviço reservado já foi dito ao lead depois da reserva? (a
   * mesma conferência da trava do valor, para a linha `valor_ja_informado`
   * do <estado>.)
   */
  async valorJaDito(params: {
    accountId: string;
    conversationId: string | null;
    chaveDeSombra?: string | null;
    shadow: boolean;
    pendente: ReservaPendente;
    valor: number;
    agora?: Date;
  }): Promise<boolean> {
    return this.valorFoiDito({
      accountId: params.accountId,
      conversationId: params.conversationId,
      chaveDeSombra: params.chaveDeSombra ?? null,
      shadow: params.shadow,
      produtoId: params.pendente.produtoId,
      valor: params.valor,
      pendente: params.pendente,
      agora: params.agora ?? new Date(),
    });
  }

  // ============================================
  // As consultas marcadas da conversa
  // ============================================

  /**
   * As consultas que ESTA conversa marcou e que ainda vão acontecer. É o
   * estado que faltava depois de `agendar`: o resultado da ferramenta não
   * entra no histórico do turno seguinte, e o "confirmo sim" de quem já
   * estava marcado virava segunda marcação (13 de 33 execuções na medição
   * de 02/12).
   *
   * Por CONVERSA e só as FUTURAS: a conversa é reaberta quando o lead volta
   * meses depois, e a consulta que já passou não pode impedir a próxima.
   * Em sombra, a reunião fingida do calendário em memória.
   */
  async consultasMarcadas(params: {
    accountId: string;
    conversationId: string | null;
    /** Sombra: a chave do calendário em memória (a conversa simulada). */
    chaveDeSombra?: string | null;
    shadow: boolean;
    /**
     * Só as deste serviço. O filtro vai na consulta, antes do teto: a conversa
     * com muitas consultas não esconde a do serviço que está para ser marcado.
     */
    produtoId?: string | null;
    agora?: Date;
  }): Promise<ConsultaMarcada[]> {
    const agora = params.agora ?? new Date();

    if (params.shadow) {
      const chave = params.chaveDeSombra ?? params.conversationId;
      const m = chave ? calendarioSombra.marcada(chave) : null;
      if (!m || m.fim <= agora) return [];
      if (params.produtoId && m.produtoId !== params.produtoId) return [];
      return [
        {
          eventoId: PREFIXO_SIMULADO + m.horarioId,
          profissionalId: m.profissionalId,
          produtoId: m.produtoId,
          inicio: m.inicio,
          fim: m.fim,
          rotulo: m.rotulo,
          profissional: m.profissional,
          servico: m.servico,
        },
      ];
    }

    if (!params.conversationId) return [];
    const eventos = await prisma.calendarEvent.findMany({
      where: {
        accountId: params.accountId,
        conversationId: params.conversationId,
        status: 'scheduled',
        profissionalUserId: { not: null },
        endTime: { gt: agora },
        ...(params.produtoId ? { productId: params.produtoId } : {}),
      },
      orderBy: { startTime: 'asc' },
      take: MAXIMO_DE_CONSULTAS_NO_ESTADO,
      include: {
        profissional: { select: { nome: true, agendaProfissional: { select: { nomeExibicao: true } } } },
        product: { select: { nome: true } },
      },
    });
    if (eventos.length === 0) return [];
    const timezone = await this.timezoneDaConta(params.accountId);
    return eventos.map((ev) => ({
      eventoId: ev.id,
      profissionalId: ev.profissionalUserId as string,
      produtoId: ev.productId,
      inicio: ev.startTime,
      fim: ev.endTime,
      rotulo: rotuloDoHorario(ev.startTime, timezone),
      profissional: nomeDoProfissional(ev.profissional),
      servico: ev.product?.nome ?? ev.title,
    }));
  }

  /**
   * A primeira destas consultas que CONTINUA de pé — é o que precisa ser
   * verdade antes de responder "JÁ ESTÁ MARCADO".
   *
   * Confere no Google, como `minha_reuniao` e `cancelar` fazem: a
   * profissional pode ter apagado ou movido no celular ("edição no Google
   * vence"), e a consulta que não existe mais não pode impedir o lead de
   * marcar outra. Apagada lá → o evento local é cancelado por
   * `estadoDaReuniao` e a recusa não acontece; movida → a recusa cita o
   * horário novo. Google fora do ar: vale o que o CRM sabe. Em sombra não há
   * o que conferir.
   */
  private async marcadaDePe(
    accountId: string,
    candidatas: ConsultaMarcada[],
    shadow: boolean,
    agora: Date
  ): Promise<ConsultaMarcada | null> {
    for (const m of candidatas) {
      if (shadow) return m;
      const estado = await this.estadoDaReuniao(accountId, m.eventoId);
      if (estado.status !== 'scheduled') continue;
      const inicio = estado.inicio ?? m.inicio;
      const fim = estado.fim ?? m.fim;
      // Movida no Google para um horário que já passou: não há mais o que proteger.
      if (fim <= agora) continue;
      if (inicio.getTime() === m.inicio.getTime() && fim.getTime() === m.fim.getTime()) return m;
      return { ...m, inicio, fim, rotulo: rotuloDoHorario(inicio, await this.timezoneDaConta(accountId)) };
    }
    return null;
  }

  /**
   * O agente já disse ao lead quanto custa o serviço que está para marcar?
   * (trava do valor — só com `agenda.exigirReserva`).
   *
   * Conta o que foi dito DEPOIS da reserva: é a mensagem "reservei, custa
   * tanto, posso marcar?" que o lead confirma. "Depois da reserva" começa na
   * PRIMEIRA reserva deste serviço nesta conversa nas últimas 24h — quem
   * trocou de horário, ou teve a reserva refeita, já ouviu o valor e não
   * precisa ouvir de novo para marcar.
   *
   * Fora da sombra a prova é a mensagem gravada pelo envio (o que o lead
   * recebeu de fato). Em sombra nada é gravado: vale o que o run anotou no
   * calendário em memória da conversa.
   */
  private async valorFoiDito(p: {
    accountId: string;
    conversationId: string | null;
    chaveDeSombra: string | null;
    shadow: boolean;
    produtoId: string;
    valor: number;
    pendente: ReservaPendente;
    agora: Date;
  }): Promise<boolean> {
    if (p.shadow) {
      if (!p.chaveDeSombra) return false;
      return calendarioSombra.falasDesdeAReserva(p.chaveDeSombra, p.produtoId).some((f) => mencionaValor(f, p.valor));
    }
    if (!p.conversationId) return false;

    const primeira = await prisma.calendarEvent.findFirst({
      where: {
        accountId: p.accountId,
        conversationId: p.conversationId,
        productId: p.produtoId,
        status: { in: ['held', 'cancelled'] },
        createdAt: { gt: new Date(p.agora.getTime() - JANELA_DA_RESERVA_VENCIDA_MS) },
      },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    const desde = primeira && primeira.createdAt < p.pendente.criadaEm ? primeira.createdAt : p.pendente.criadaEm;

    const falas = await prisma.message.findMany({
      where: {
        conversationId: p.conversationId,
        conversation: { accountId: p.accountId },
        // Tudo que NÓS dissemos ao lead (IA ou atendente) — o mesmo recorte
        // que o histórico do agente trata como fala dele.
        senderType: { not: 'customer' },
        isPrivate: false,
        deletedAt: null,
        contentType: { not: 'system_note' },
        content: { not: null },
        // Mensagem que não saiu não informou ninguém.
        status: { not: 'failed' },
        createdAt: { gt: desde },
      },
      orderBy: { createdAt: 'desc' },
      take: FALAS_LIDAS_PELA_TRAVA_DO_VALOR,
      select: { content: true },
    });
    return falas.some((m) => mencionaValor(m.content ?? '', p.valor));
  }

  // ============================================
  // Validação de um horário específico
  // ============================================

  /**
   * O horário ainda vale? Regras + agenda local + Google, agora. É o que faz
   * "o lead confirmou" ser seguro: entre oferecer e confirmar passaram minutos,
   * e outra pessoa pode ter marcado — no CRM ou direto no Google.
   */
  private async validarHorario(
    accountId: string,
    agenda: AgendaParaMarcar,
    h: HorarioDecodificado,
    agora: Date,
    ignorarEventoId?: string
  ): Promise<
    | { ok: true; prof: RegrasDoProfissional; servico: ServicoDoCatalogo; fim: Date; timezone: string; configuracao: ConfiguracaoDaAgenda }
    | { ok: false; motivo: string }
  > {
    const catalogo = await this.catalogoDoAgente(accountId, agenda);
    const servico = catalogo.servicos.find((s) => s.id === h.produtoId);
    if (!servico) return { ok: false, motivo: 'este serviço não pode mais ser agendado por aqui' };
    const prof = catalogo.profissionais.find((p) => p.userId === h.profissionalId);
    if (!prof) return { ok: false, motivo: 'este profissional não está mais disponível para agendamento' };

    // Correções 17/12 (item 2): reservar, agendar e remarcar recusam horário em dia fechado.
    const diaCivil = formatInTimeZone(h.inicio, catalogo.timezone, 'yyyy-MM-dd');
    const fechado = motivoDoDiaFechado(diaCivil, agenda);
    if (fechado) return { ok: false, motivo: linhaDeDiaFechado(diaCivil, fechado).replace(/\.$/, '') };

    const fim = new Date(h.inicio.getTime() + servico.duracaoMinutos * MINUTO);
    const { ocupados, indisponivel } = await this.ocupacoesDe(
      accountId,
      prof,
      new Date(h.inicio.getTime() - DIA),
      new Date(fim.getTime() + DIA),
      agora,
      ignorarEventoId
    );
    if (indisponivel) return { ok: false, motivo: indisponivel };

    const valido = horarioValido(
      {
        agora,
        timezone: catalogo.timezone,
        horarios: prof.horarios,
        duracaoMinutos: servico.duracaoMinutos,
        intervaloMinutos: prof.intervaloMinutos,
        passoMinutos: catalogo.configuracao.passoMinutos,
        antecedenciaMinimaMinutos: catalogo.configuracao.antecedenciaMinimaMinutos,
        janelaMaximaDias: catalogo.configuracao.janelaMaximaDias,
        ocupados,
        diaFechado: (data) => motivoDoDiaFechado(data, agenda) !== null,
      },
      h.inicio
    );
    if (!valido) return { ok: false, motivo: 'esse horário não está mais disponível' };

    return { ok: true, prof, servico, fim, timezone: catalogo.timezone, configuracao: catalogo.configuracao };
  }

  // ============================================
  // Reservar
  // ============================================

  async reservar(params: {
    accountId: string;
    agenda: AgendaParaMarcar;
    horarioId: string;
    contactId: string | null;
    conversationId: string | null;
    shadow: boolean;
    /** Sombra: a chave do calendário em memória. Sem ela a reserva fingida não sobrevive ao turno. */
    chaveDeSombra?: string | null;
    agora?: Date;
  }): Promise<
    | {
        ok: true;
        reservaId: string;
        rotulo: string;
        profissional: string;
        servico: string;
        expiraEm: Date;
        /** Preço do serviço reservado (0 = sem preço) — o agente precisa dizê-lo antes de marcar. */
        valor: number;
        simulado?: true;
      }
    | RecusaDaAgenda
  > {
    const agora = params.agora ?? new Date();
    // Só vale o id que `consultarHorarios` entregou NESTA conversa: alterado
    // ("corrigi a hora"), inventado ou de outra conversa, não reserva — mesmo
    // que o horário que ele pareça descrever esteja livre.
    const vinculo: VinculoDoHorario = { accountId: params.accountId, conversa: conversaDoVinculo(params) };
    const h = decodificarHorario(params.horarioId, vinculo, params.agenda);
    if (!h) return recusaPorIdDesconhecido();

    // Esta conversa já marcou este serviço e a consulta ainda vai acontecer:
    // reservar de novo é o começo da segunda marcação.
    const marcadas = await this.consultasMarcadas({
      accountId: params.accountId,
      conversationId: params.conversationId,
      chaveDeSombra: params.chaveDeSombra,
      shadow: params.shadow,
      produtoId: h.produtoId,
      agora,
    });
    const jaMarcada = await this.marcadaDePe(
      params.accountId,
      marcadas.filter((m) => m.produtoId === h.produtoId),
      params.shadow,
      agora
    );
    if (jaMarcada) return recusaPorJaMarcado(jaMarcada);

    // A reserva anterior DESTA conversa não bloqueia a nova: o lead mudou de
    // ideia, e o horário antigo volta a ficar livre pra todo mundo.
    const anterior = params.conversationId || params.chaveDeSombra
      ? await this.reservaPendente({ accountId: params.accountId, conversationId: params.conversationId, chaveDeSombra: params.chaveDeSombra, shadow: params.shadow, agora })
      : null;
    const v = await this.validarHorario(params.accountId, params.agenda, h, agora, anterior && !params.shadow ? anterior.reservaId : undefined);
    if (!v.ok) return v;

    const expiraEm = new Date(agora.getTime() + v.configuracao.holdMinutos * MINUTO);
    const rotulo = rotuloDoHorario(h.inicio, v.timezone);

    if (params.shadow) {
      const chave = params.chaveDeSombra ?? params.conversationId;
      if (chave) {
        calendarioSombra.reservar(chave, {
          horarioId: codificarHorario(h, vinculo),
          profissionalId: v.prof.userId,
          produtoId: v.servico.id,
          inicio: h.inicio,
          fim: v.fim,
          rotulo,
          profissional: v.prof.nome,
          servico: v.servico.nome,
          expiraEm,
          criadaEm: agora,
        });
      }
      return {
        ok: true,
        reservaId: PREFIXO_SIMULADO + codificarHorario(h, vinculo),
        rotulo,
        profissional: v.prof.nome,
        servico: v.servico.nome,
        expiraEm,
        valor: v.servico.valorPadrao,
        simulado: true,
      };
    }

    const contato = await this.nomeDoContato(params.accountId, params.contactId);
    const criado = await this.gravarComTrava(v.prof.userId, async (tx) => {
      if (params.conversationId) await this.encerrarReservasDaConversa(tx, params.accountId, params.conversationId);
      const conflito = await this.conflitoNaTransacao(tx, params.accountId, v.prof.userId, h.inicio, v.fim, agora);
      if (conflito) return null;
      return tx.calendarEvent.create({
        data: {
          accountId: params.accountId,
          title: `Reserva — ${v.servico.nome} — ${contato}`,
          startTime: h.inicio,
          endTime: v.fim,
          type: 'appointment',
          source: 'crm',
          status: 'held',
          holdExpiresAt: expiraEm,
          profissionalUserId: v.prof.userId,
          productId: v.servico.id,
          contactId: params.contactId,
          conversationId: params.conversationId,
        },
        select: { id: true },
      });
    });
    if (!criado) return { ok: false, motivo: 'esse horário acabou de ser ocupado' };

    return { ok: true, reservaId: criado.id, rotulo, profissional: v.prof.nome, servico: v.servico.nome, expiraEm, valor: v.servico.valorPadrao };
  }

  // ============================================
  // Agendar
  // ============================================

  async agendar(params: {
    accountId: string;
    agenda: AgendaParaMarcar;
    /**
     * Id da reserva OU id do horário (o modelo pode pular a reserva — menos
     * com `agenda.exigirReserva`). VAZIO = a reserva pendente desta conversa:
     * o modelo não precisa carregar a ref entre turnos.
     */
    ref?: string | null;
    contactId: string | null;
    conversationId: string | null;
    shadow: boolean;
    /** Sombra: a chave do calendário em memória. */
    chaveDeSombra?: string | null;
    agora?: Date;
  }): Promise<{ ok: true; reuniao: ReuniaoMarcada; avisos: string[] } | RecusaDaAgenda> {
    const agora = params.agora ?? new Date();
    const avisos: string[] = [];
    const chaveDeSombra = params.shadow ? (params.chaveDeSombra ?? params.conversationId) : null;
    const vinculo: VinculoDoHorario = { accountId: params.accountId, conversa: conversaDoVinculo(params) };
    const exigirReserva = params.agenda.exigirReserva === true;

    // ---- De onde vem o horário ----
    //
    // Na ordem: ref vazia → a reserva pendente da conversa; `sim:` → sombra;
    // UUID → a reserva; senão → id de horário. A pendente só vale com ref
    // VAZIA: ref que não resolve (o modelo inventou, alterou, ou repassou o
    // rótulo) é erro — antes caía na pendente e marcava o horário antigo mesmo
    // quando o lead tinha pedido OUTRO. O erro diz as duas saídas.
    let h: HorarioDecodificado | null = null;
    let reservaId: string | null = null;
    let viaPendente: ReservaPendente | null = null;
    const ref = String(params.ref ?? '').trim();
    const pendente = await this.reservaPendente({
      accountId: params.accountId,
      conversationId: params.conversationId,
      chaveDeSombra,
      shadow: params.shadow,
      agora,
    });

    if (ref.startsWith(PREFIXO_SIMULADO)) {
      h = decodificarHorario(ref.slice(PREFIXO_SIMULADO.length), vinculo, params.agenda);
    } else if (ref && ehUuid(ref)) {
      // Id de reserva — desta conversa. Reserva vencida ainda serve: o horário
      // é reconferido logo abaixo, e se continua livre não há por que recusar.
      const reserva = await prisma.calendarEvent.findFirst({
        where: {
          id: ref,
          accountId: params.accountId,
          status: 'held',
          ...(params.conversationId ? { conversationId: params.conversationId } : {}),
        },
        select: { id: true, startTime: true, profissionalUserId: true, productId: true },
      });
      if (reserva?.profissionalUserId && reserva.productId) {
        reservaId = reserva.id;
        h = { profissionalId: reserva.profissionalUserId, produtoId: reserva.productId, inicio: reserva.startTime };
      }
    } else if (ref) {
      h = decodificarHorario(ref, vinculo, params.agenda);
    }

    // TROCA DE HORÁRIO COM RESERVA PENDENTE (E2.6): `agendar` sem id e sem
    // opção marca a reserva da conversa — mas se houve uma consulta DEPOIS
    // dela e o horário reservado não está na oferta nova, o lead provavelmente
    // mudou de ideia: o "sim" é ao horário novo, não ao da reserva antiga.
    if (!ref && pendente) {
      const oferta = await this.ofertaDaConversa({
        accountId: params.accountId,
        conversationId: params.conversationId,
        chaveDeSombra,
        shadow: params.shadow,
      });
      if (
        oferta &&
        oferta.consultadoEm.getTime() >= pendente.criadaEm.getTime() &&
        !ofertaContem(oferta, pendente)
      ) {
        return { ok: false, codigo: 'reserva_antiga', motivo: 'a reserva pendente é anterior à última consulta', rotuloDaReserva: pendente.rotulo };
      }
    }

    if (!h && !ref && pendente) {
      viaPendente = pendente;
      h = { profissionalId: pendente.profissionalId, produtoId: pendente.produtoId, inicio: pendente.inicio };
      // Fora da sombra a reserva pendente é uma linha do banco: vira a reunião.
      if (!params.shadow) reservaId = pendente.reservaId;
    }
    if (!h) {
      // Nada para marcar e a conversa JÁ tem consulta marcada: é o lead
      // confirmando de novo ("confirmo sim", "ok"). Dizer "consulte e ofereça
      // outro" aqui é o que fazia o agente marcar a segunda vez.
      if (!pendente) {
        const marcadas = await this.consultasMarcadas({
          accountId: params.accountId,
          conversationId: params.conversationId,
          chaveDeSombra,
          shadow: params.shadow,
          agora,
        });
        const dePe = await this.marcadaDePe(params.accountId, marcadas, params.shadow, agora);
        if (dePe) {
          // Sem alvo não há como saber de qual serviço era a chamada. Só não há
          // dúvida quando o agente marca UM serviço e é esse o que está
          // marcado; nos outros casos a resposta diz também como marcar outro
          // serviço — senão quem negocia o segundo serviço ouviria "já está
          // marcado" sobre o primeiro e pararia aí.
          const semDuvida = params.agenda.produtoIds.length === 1 && dePe.produtoId === params.agenda.produtoIds[0];
          return recusaPorJaMarcado(dePe, !semDuvida);
        }
      }
      if (!pendente && exigirReserva) return recusaPorFaltaDeReserva();
      if (ref) {
        return {
          ok: false,
          motivo: pendente
            ? `Não reconheci esse horário. A reserva desta conversa é ${pendente.rotulo}: agendar sem id marca essa; para outro horário, consulte de novo.`
            : 'Não reconheci esse horário e não há reserva pendente nesta conversa — consulte os horários de novo e chame reservar com o id do horário escolhido.',
        };
      }
      return {
        ok: false,
        motivo: 'não há reserva pendente nesta conversa — consulte os horários e chame reservar com o id do horário escolhido',
      };
    }

    // Esta conversa já marcou ESTE serviço e a consulta ainda vai acontecer:
    // não marca de novo. Mudar o horário é com `remarcar`.
    const marcadas = await this.consultasMarcadas({
      accountId: params.accountId,
      conversationId: params.conversationId,
      chaveDeSombra,
      shadow: params.shadow,
      produtoId: h.produtoId,
      agora,
    });
    const jaMarcada = await this.marcadaDePe(
      params.accountId,
      marcadas.filter((m) => m.produtoId === h!.produtoId),
      params.shadow,
      agora
    );
    if (jaMarcada) return recusaPorJaMarcado(jaMarcada);

    // O alvo é a reserva pendente desta conversa? (sem id; pelo id da reserva;
    // ou pelo id do HORÁRIO que ela segura — mesmo serviço, mesma pessoa, mesma hora.)
    const ehAPendente =
      !!pendente &&
      (viaPendente !== null ||
        reservaId === pendente.reservaId ||
        (mesmoHorario(h, pendente) && h.produtoId === pendente.produtoId));

    // O modelo passou o id do HORÁRIO depois de ter reservado o mesmo
    // horário: a reserva é desta conversa, não um conflito — ela vira a
    // reunião em vez de bloqueá-la.
    if (!reservaId && !params.shadow && pendente && mesmoHorario(h, pendente)) {
      reservaId = pendente.reservaId;
    }

    // TRAVA PARA MARCAR (`agenda.exigirReserva`): `agendar` só confirma a
    // reserva pendente. O atalho "agendar com o id direto" era por onde o
    // agente marcava sem ter dito o valor nem perguntado "confirmo?".
    if (exigirReserva && !ehAPendente) return recusaPorFaltaDeReserva();

    // ---- Ainda vale? (regras + local + Google, agora) ----
    let v = await this.validarHorario(params.accountId, params.agenda, h, agora, reservaId ?? undefined);
    // Simulador: `estadoInicial.reservaPendente.horarioOcupado` finge que outra pessoa pegou o horário.
    if (v.ok && params.shadow && ehAPendente && pendente?.ocupadoNaSombra) {
      v = { ok: false, motivo: 'o horário não está mais livre' };
    }
    if (!v.ok) {
      // PLT-02: reserva VENCIDA cujo horário outra pessoa pegou. Com o horário livre, a reserva vencida
      // serve (cai no caminho normal abaixo: reconferido, trava do valor, marca no mesmo chamado).
      if (pendente?.vencida && ehAPendente) {
        return {
          ok: false,
          codigo: 'reserva_vencida_ocupada',
          motivo: `o horário de ${pendente.rotulo} não está mais livre`,
          rotuloDaReserva: pendente.rotulo,
          horarioDaReserva: { inicio: pendente.inicio, profissionalId: pendente.profissionalId, produtoId: pendente.produtoId },
        };
      }
      return v;
    }
    // TRAVA DO VALOR (`agenda.exigirReserva`): serviço com preço só é marcado
    // depois de o agente ter dito esse valor ao lead, numa mensagem posterior
    // à reserva. O texto do prompt pedia isso e não garantia.
    if (exigirReserva && pendente && v.servico.valorPadrao > 0) {
      const disse = await this.valorFoiDito({
        accountId: params.accountId,
        conversationId: params.conversationId,
        chaveDeSombra,
        shadow: params.shadow,
        produtoId: v.servico.id,
        valor: v.servico.valorPadrao,
        pendente,
        agora,
      });
      if (!disse) {
        return {
          ok: false,
          codigo: 'sem_valor',
          motivo: 'informe o valor ao lead e peça a confirmação antes de marcar',
          servico: v.servico.nome,
          valor: v.servico.valorPadrao,
        };
      }
    }
    if (viaPendente?.vencida) avisos.push('a reserva tinha vencido, mas o horário continuava livre');

    const contato = await this.nomeDoContato(params.accountId, params.contactId);
    const telefone = await this.telefoneDoContato(params.accountId, params.contactId);
    const titulo = `${v.servico.nome} — ${contato}`;
    const descricao = [
      `Marcado pelo atendimento do CRM.`,
      telefone ? `Telefone: ${telefone}` : null,
      `Serviço: ${v.servico.nome} (${v.servico.duracaoMinutos} min)`,
    ]
      .filter(Boolean)
      .join('\n');

    const montar = (eventoId: string, googleEventId: string | null, simulado?: true): ReuniaoMarcada => ({
      eventoId,
      inicio: h!.inicio.toISOString(),
      fim: v.fim.toISOString(),
      ...partesDoHorario(h!.inicio, v.timezone),
      rotulo: rotuloDoHorario(h!.inicio, v.timezone),
      profissionalId: v.prof.userId,
      profissional: v.prof.nome,
      servico: v.servico.nome,
      googleEventId,
      etapa: v.configuracao.etapaAoAgendar,
      ...(simulado ? { simulado } : {}),
    });

    if (params.shadow) {
      const horarioId = codificarHorario(h, vinculo);
      const reuniao = montar(PREFIXO_SIMULADO + horarioId, null, true);
      if (chaveDeSombra) {
        calendarioSombra.confirmar(chaveDeSombra, {
          horarioId,
          profissionalId: v.prof.userId,
          produtoId: v.servico.id,
          inicio: h.inicio,
          fim: v.fim,
          rotulo: reuniao.rotulo,
          profissional: v.prof.nome,
          servico: v.servico.nome,
        });
      }
      return { ok: true, reuniao, avisos };
    }

    // ---- Google primeiro: se não der pra gravar lá, não grava aqui ----
    //
    // Gravar local e falhar no Google criaria uma reunião que a profissional
    // nunca vê no celular — pior que pedir pro lead tentar de novo.
    let googleEventId: string | null = null;
    const g = v.prof.google;
    if (g.conectado && !g.precisaReconectar) {
      if (!g.podeEscrever) {
        avisos.push(`o Google de ${v.prof.nome} está só leitura: a reunião ficou na agenda do CRM`);
      } else {
        try {
          const criado = await agendaGoogleService.criarEvento(params.accountId, v.prof.userId, {
            titulo,
            descricao,
            inicio: h.inicio,
            fim: v.fim,
            timezone: v.timezone,
          });
          googleEventId = criado.googleEventId;
        } catch (err) {
          logger.warn('[agenda] falha ao criar evento no Google', {
            accountId: params.accountId,
            userId: v.prof.userId,
            error: err instanceof Error ? err.message : String(err),
          });
          return { ok: false, motivo: 'não consegui gravar na agenda agora — tente de novo em instantes' };
        }
      }
    }

    // ---- Local, com trava por profissional ----
    const gravado = await this.gravarComTrava(v.prof.userId, async (tx) => {
      // Outras reservas desta conversa (o lead hesitou entre dois horários)
      // não precisam mais segurar nada.
      if (params.conversationId) {
        await this.encerrarReservasDaConversa(tx, params.accountId, params.conversationId, reservaId ?? undefined);
      }
      const conflito = await this.conflitoNaTransacao(tx, params.accountId, v.prof.userId, h!.inicio, v.fim, agora, reservaId ?? undefined);
      if (conflito) return null;
      const dados = {
        title: titulo,
        notes: descricao,
        startTime: h!.inicio,
        endTime: v.fim,
        type: 'appointment' as const,
        source: 'crm' as const,
        status: 'scheduled' as const,
        holdExpiresAt: null,
        profissionalUserId: v.prof.userId,
        productId: v.servico.id,
        contactId: params.contactId,
        conversationId: params.conversationId,
        googleEventId,
        googleCalendarId: googleEventId ? 'primary' : null,
      };
      if (reservaId) {
        return tx.calendarEvent.update({ where: { id: reservaId }, data: dados, select: { id: true } });
      }
      return tx.calendarEvent.create({ data: { accountId: params.accountId, ...dados }, select: { id: true } });
    });

    if (!gravado) {
      // Compensação: o Google já tem o evento e o CRM recusou. Apaga lá.
      if (googleEventId) {
        await agendaGoogleService.cancelarEvento(params.accountId, v.prof.userId, googleEventId).catch(() => undefined);
      }
      return { ok: false, motivo: 'esse horário acabou de ser ocupado' };
    }

    logger.info('[agenda] reunião marcada', {
      accountId: params.accountId,
      eventoId: gravado.id,
      profissional: v.prof.userId,
      google: Boolean(googleEventId),
    });
    return { ok: true, reuniao: montar(gravado.id, googleEventId), avisos };
  }

  // ============================================
  // Minha reunião / remarcar / cancelar
  // ============================================

  /**
   * A próxima reunião marcada deste contato. `null` = nenhuma.
   *
   * Com `conferir`, pergunta ao Google antes de responder: a profissional
   * pode ter apagado no celular, e "sua reunião é quinta às 14h" sobre uma
   * reunião que não existe mais é o pior erro possível aqui.
   *
   * `preferirProdutoId`: quem tem mais de uma reunião por vir — vale primeiro
   * a DESTE serviço, e só sem nenhuma dele a mais próxima. É o que `remarcar`
   * usa: o horário novo é de um serviço, e é a consulta desse serviço que o
   * lead quer mudar (antes mudava sempre a mais próxima, qualquer que fosse).
   */
  async minhaReuniao(
    accountId: string,
    contactId: string | null,
    agora = new Date(),
    conferir = false,
    preferirProdutoId: string | null = null
  ) {
    if (!contactId) return null;
    const proxima = (produtoId?: string) =>
      prisma.calendarEvent.findFirst({
        where: {
          accountId,
          contactId,
          status: 'scheduled',
          profissionalUserId: { not: null },
          // Reunião que começou há menos de 2h ainda é "a reunião" (o lead pode
          // estar atrasado e perguntando).
          endTime: { gt: new Date(agora.getTime() - 2 * 60 * MINUTO) },
          ...(produtoId ? { productId: produtoId } : {}),
        },
        orderBy: { startTime: 'asc' },
        include: {
          profissional: { select: { id: true, nome: true, agendaProfissional: { select: { nomeExibicao: true } } } },
          product: { select: { id: true, nome: true } },
        },
      });
    const ev = (preferirProdutoId ? await proxima(preferirProdutoId) : null) ?? (await proxima());
    if (!ev) return null;
    let inicio = ev.startTime;
    let fim = ev.endTime;
    if (conferir) {
      const estado = await this.estadoDaReuniao(accountId, ev.id);
      if (estado.status !== 'scheduled') return null;
      if (estado.inicio) inicio = estado.inicio;
      if (estado.fim) fim = estado.fim;
    }
    const timezone = await this.timezoneDaConta(accountId);
    return {
      eventoId: ev.id,
      inicio,
      fim,
      rotulo: rotuloDoHorario(inicio, timezone),
      profissionalId: ev.profissionalUserId as string,
      profissional: nomeDoProfissional(ev.profissional),
      produtoId: ev.productId,
      servico: ev.product?.nome ?? ev.title,
      googleEventId: ev.googleEventId,
      timezone,
    };
  }

  /**
   * `agenda.exigirReserva`: `remarcar` muda dia e hora, não o serviço. Trocar
   * a consulta por outro serviço por aqui seria marcar esse serviço sem
   * reserva, sem o valor dito e sem o "confirmo?" — o atalho que a trava fecha
   * em `agendar`.
   */
  private async recusaPorOutroServico(accountId: string, produtoId: string, servicoMarcado: string): Promise<RecusaDaAgenda> {
    const pedido = await prisma.product.findFirst({ where: { id: produtoId, accountId }, select: { nome: true } });
    return {
      ok: false,
      codigo: 'outro_servico',
      motivo: 'remarcar só muda o dia e a hora da consulta marcada, e esse horário é de outro serviço',
      servico: pedido?.nome ?? 'outro serviço',
      servicoMarcado,
    };
  }

  async remarcar(params: {
    accountId: string;
    agenda: AgendaParaMarcar;
    horarioId: string;
    contactId: string | null;
    /** A conversa: é nela que o id do novo horário vale. */
    conversationId?: string | null;
    /** Sombra: a chave do calendário em memória. */
    chaveDeSombra?: string | null;
    shadow: boolean;
    agora?: Date;
  }): Promise<{ ok: true; reuniao: ReuniaoMarcada; anterior: string; avisos: string[] } | RecusaDaAgenda> {
    const agora = params.agora ?? new Date();
    const vinculo: VinculoDoHorario = { accountId: params.accountId, conversa: conversaDoVinculo(params) };
    const exigirReserva = params.agenda.exigirReserva === true;

    // SOMBRA: a reunião "marcada" vive no calendário em memória da conversa.
    // Remarcar ali é pôr o novo horário fingido no lugar do antigo — direto,
    // sem passar por `agendar`, que recusa marcar de novo o mesmo serviço.
    const chaveDeSombra = params.shadow ? (params.chaveDeSombra ?? params.conversationId ?? null) : null;
    const daSombra = chaveDeSombra ? calendarioSombra.marcada(chaveDeSombra) : null;
    if (chaveDeSombra && daSombra) {
      const novo = decodificarHorario(params.horarioId, vinculo, params.agenda);
      if (!novo) return recusaPorIdDesconhecido();
      if (exigirReserva && daSombra.produtoId !== novo.produtoId) {
        return this.recusaPorOutroServico(params.accountId, novo.produtoId, daSombra.servico);
      }
      const valido = await this.validarHorario(params.accountId, params.agenda, novo, agora);
      if (!valido.ok) return valido;
      const horarioId = codificarHorario(novo, vinculo);
      const rotulo = rotuloDoHorario(novo.inicio, valido.timezone);
      calendarioSombra.remarcar(chaveDeSombra, {
        horarioId,
        profissionalId: valido.prof.userId,
        produtoId: valido.servico.id,
        inicio: novo.inicio,
        fim: valido.fim,
        rotulo,
        profissional: valido.prof.nome,
        servico: valido.servico.nome,
      });
      return {
        ok: true,
        anterior: daSombra.rotulo,
        avisos: [],
        reuniao: {
          eventoId: PREFIXO_SIMULADO + horarioId,
          inicio: novo.inicio.toISOString(),
          fim: valido.fim.toISOString(),
          ...partesDoHorario(novo.inicio, valido.timezone),
          rotulo,
          profissionalId: valido.prof.userId,
          profissional: valido.prof.nome,
          servico: valido.servico.nome,
          googleEventId: null,
          etapa: null,
          simulado: true,
        },
      };
    }

    // O id primeiro: é o serviço dele que diz QUAL reunião do contato mudar
    // (quem tem duas por vir quer mudar a do serviço do horário novo, não a
    // mais próxima). A ordem das recusas não muda: sem reunião, é isso que o
    // modelo ouve, com id bom ou ruim.
    const h = decodificarHorario(params.horarioId, vinculo, params.agenda);
    const atual = await this.minhaReuniao(params.accountId, params.contactId, agora, !params.shadow, h?.produtoId ?? null);
    if (!atual) return { ok: false, motivo: 'esta pessoa não tem reunião marcada' };
    if (!h) return recusaPorIdDesconhecido();
    if (exigirReserva && atual.produtoId && atual.produtoId !== h.produtoId) {
      return this.recusaPorOutroServico(params.accountId, h.produtoId, atual.servico);
    }

    const v = await this.validarHorario(params.accountId, params.agenda, h, agora, atual.eventoId);
    if (!v.ok) return v;

    const avisos: string[] = [];
    const montar = (googleEventId: string | null, simulado?: true): ReuniaoMarcada => ({
      eventoId: atual.eventoId,
      inicio: h.inicio.toISOString(),
      fim: v.fim.toISOString(),
      ...partesDoHorario(h.inicio, v.timezone),
      rotulo: rotuloDoHorario(h.inicio, v.timezone),
      profissionalId: v.prof.userId,
      profissional: v.prof.nome,
      servico: v.servico.nome,
      googleEventId,
      etapa: null,
      ...(simulado ? { simulado } : {}),
    });

    if (params.shadow) return { ok: true, reuniao: montar(atual.googleEventId, true), anterior: atual.rotulo, avisos };

    // ---- Google ----
    let googleEventId = atual.googleEventId;
    const mesmoProfissional = atual.profissionalId === v.prof.userId;
    const g = v.prof.google;
    try {
      if (mesmoProfissional && googleEventId && g.conectado && !g.precisaReconectar && g.podeEscrever) {
        await agendaGoogleService.atualizarEvento(params.accountId, v.prof.userId, googleEventId, {
          inicio: h.inicio,
          fim: v.fim,
          timezone: v.timezone,
        });
      } else if (!mesmoProfissional) {
        // Trocou de profissional: sai da agenda de um, entra na do outro.
        if (googleEventId) {
          await agendaGoogleService
            .cancelarEvento(params.accountId, atual.profissionalId, googleEventId)
            .catch(() => undefined);
          googleEventId = null;
        }
        if (g.conectado && !g.precisaReconectar && g.podeEscrever) {
          const contato = await this.nomeDoContato(params.accountId, params.contactId);
          const criado = await agendaGoogleService.criarEvento(params.accountId, v.prof.userId, {
            titulo: `${v.servico.nome} — ${contato}`,
            inicio: h.inicio,
            fim: v.fim,
            timezone: v.timezone,
          });
          googleEventId = criado.googleEventId;
        }
      }
    } catch (err) {
      logger.warn('[agenda] falha ao remarcar no Google', {
        accountId: params.accountId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, motivo: 'não consegui alterar na agenda agora — tente de novo em instantes' };
    }

    const gravado = await this.gravarComTrava(v.prof.userId, async (tx) => {
      const conflito = await this.conflitoNaTransacao(tx, params.accountId, v.prof.userId, h.inicio, v.fim, agora, atual.eventoId);
      if (conflito) return null;
      return tx.calendarEvent.update({
        where: { id: atual.eventoId },
        data: {
          startTime: h.inicio,
          endTime: v.fim,
          profissionalUserId: v.prof.userId,
          productId: v.servico.id,
          googleEventId,
          googleCalendarId: googleEventId ? 'primary' : null,
        },
        select: { id: true },
      });
    });
    if (!gravado) return { ok: false, motivo: 'esse horário acabou de ser ocupado' };

    // O lembrete que dormia pra hora antiga acorda e recalcula sozinho ao ler
    // o evento (ver flow.aguardar) — nada a fazer aqui.
    return { ok: true, reuniao: montar(googleEventId), anterior: atual.rotulo, avisos };
  }

  async cancelar(params: {
    accountId: string;
    contactId: string | null;
    motivo?: string | null;
    shadow: boolean;
    agora?: Date;
  }): Promise<{ ok: true; rotulo: string; profissional: string; simulado?: true } | { ok: false; motivo: string }> {
    const atual = await this.minhaReuniao(params.accountId, params.contactId, params.agora, !params.shadow);
    if (!atual) return { ok: false, motivo: 'esta pessoa não tem reunião marcada' };
    if (params.shadow) return { ok: true, rotulo: atual.rotulo, profissional: atual.profissional, simulado: true };

    if (atual.googleEventId) {
      try {
        await agendaGoogleService.cancelarEvento(params.accountId, atual.profissionalId, atual.googleEventId);
      } catch (err) {
        logger.warn('[agenda] falha ao cancelar no Google', {
          accountId: params.accountId,
          error: err instanceof Error ? err.message : String(err),
        });
        return { ok: false, motivo: 'não consegui cancelar na agenda agora — tente de novo em instantes' };
      }
    }

    const motivo = typeof params.motivo === 'string' ? params.motivo.trim().slice(0, 300) : '';
    await prisma.calendarEvent.update({
      where: { id: atual.eventoId },
      data: {
        status: 'cancelled',
        notes: motivo ? `Cancelado pelo lead: ${motivo}` : 'Cancelado pelo lead no atendimento',
      },
    });
    await this.encerrarLembretes(atual.eventoId, 'reuniao_cancelada');

    return { ok: true, rotulo: atual.rotulo, profissional: atual.profissional };
  }

  /**
   * O estado ATUAL de uma reunião — pro lembrete decidir se ainda faz sentido.
   *
   * Consulta o Google quando o evento vive lá: se a profissional apagou ou
   * moveu no celular, é isso que vale. O local é atualizado de tabela — é a
   * "edição no Google vence" acontecendo sem canal de push.
   */
  async estadoDaReuniao(
    accountId: string,
    eventoId: string
  ): Promise<{ status: 'scheduled' | 'cancelled' | 'inexistente'; inicio: Date | null; fim: Date | null }> {
    const ev = await prisma.calendarEvent.findFirst({
      where: { id: eventoId, accountId },
      select: { id: true, status: true, startTime: true, endTime: true, googleEventId: true, profissionalUserId: true },
    });
    if (!ev) return { status: 'inexistente', inicio: null, fim: null };
    if (ev.status !== 'scheduled') return { status: 'cancelled', inicio: ev.startTime, fim: ev.endTime };

    if (ev.googleEventId && ev.profissionalUserId) {
      try {
        const g = await agendaGoogleService.obterEvento(accountId, ev.profissionalUserId, ev.googleEventId);
        if (!g || g.status === 'cancelled') {
          await prisma.calendarEvent.update({
            where: { id: ev.id },
            data: { status: 'cancelled', notes: 'Cancelado no Google Calendar' },
          });
          await this.encerrarLembretes(ev.id, 'reuniao_cancelada');
          return { status: 'cancelled', inicio: ev.startTime, fim: ev.endTime };
        }
        if (g.inicio.getTime() !== ev.startTime.getTime() || g.fim.getTime() !== ev.endTime.getTime()) {
          await prisma.calendarEvent.update({
            where: { id: ev.id },
            data: { startTime: g.inicio, endTime: g.fim },
          });
          return { status: 'scheduled', inicio: g.inicio, fim: g.fim };
        }
      } catch (err) {
        // Google fora do ar não cancela lembrete: segue com o que o CRM sabe.
        logger.warn('[agenda] não foi possível conferir a reunião no Google', {
          accountId,
          eventoId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { status: 'scheduled', inicio: ev.startTime, fim: ev.endTime };
  }

  // ============================================
  // Internos
  // ============================================

  /** Runs dormindo à espera desta reunião (lembrete) não têm mais o que esperar. */
  private async encerrarLembretes(eventoId: string, motivo: string): Promise<void> {
    await prisma.flowRun.updateMany({
      where: { agendaEventoId: eventoId, status: 'sleeping' },
      data: { status: 'skipped', stopReason: motivo, runAfter: null, resumeNodeId: null, finishedAt: new Date() },
    });
  }

  /**
   * Trava POR PROFISSIONAL dentro da transação: dois leads confirmando o mesmo
   * horário no mesmo segundo entram em fila aqui, e o segundo encontra o
   * conflito que o primeiro acabou de criar. `pg_advisory_xact_lock` solta
   * sozinho no fim da transação — sem lock esquecido se algo lançar.
   */
  private async gravarComTrava<T>(
    profissionalUserId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'agenda:' + profissionalUserId}))`;
      return fn(tx);
    });
  }

  /**
   * As reservas (held) desta conversa deixam de valer — menos a que está
   * virando reunião. Ficam como `cancelled`, auditáveis.
   */
  private async encerrarReservasDaConversa(
    tx: Prisma.TransactionClient,
    accountId: string,
    conversationId: string,
    exceto?: string
  ): Promise<void> {
    await tx.calendarEvent.updateMany({
      where: {
        accountId,
        conversationId,
        status: 'held',
        ...(exceto ? { id: { not: exceto } } : {}),
      },
      data: { status: 'cancelled', holdExpiresAt: null, notes: 'Reserva substituída no atendimento' },
    });
  }

  private async conflitoNaTransacao(
    tx: Prisma.TransactionClient,
    accountId: string,
    profissionalUserId: string,
    inicio: Date,
    fim: Date,
    agora: Date,
    ignorarEventoId?: string
  ) {
    return tx.calendarEvent.findFirst({
      where: {
        accountId,
        profissionalUserId,
        startTime: { lt: fim },
        endTime: { gt: inicio },
        ...(ignorarEventoId ? { id: { not: ignorarEventoId } } : {}),
        OR: [{ status: 'scheduled' }, { status: 'held', holdExpiresAt: { gt: agora } }],
      },
      select: { id: true },
    });
  }

  private async nomeDoContato(accountId: string, contactId: string | null): Promise<string> {
    if (!contactId) return 'lead';
    const c = await prisma.contact.findFirst({ where: { id: contactId, accountId }, select: { nome: true } });
    return c?.nome?.trim() || 'lead';
  }

  private async telefoneDoContato(accountId: string, contactId: string | null): Promise<string | null> {
    if (!contactId) return null;
    const c = await prisma.contact.findFirst({ where: { id: contactId, accountId }, select: { telefone: true } });
    return c?.telefone ?? null;
  }
}

function ehUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

/** O horário pedido é o mesmo da reserva pendente (mesmo profissional, mesmo instante)? */
function mesmoHorario(h: HorarioDecodificado, r: ReservaPendente): boolean {
  return r.profissionalId === h.profissionalId && r.inicio.getTime() === h.inicio.getTime();
}


/**
 * Até `limite` horários, sem entregar seis do mesmo dia: pega os primeiros de
 * cada dia em rodadas. "Quinta às 9, 9:30, 10, 10:30" não ajuda quem só pode
 * na sexta.
 */
export function espalharPorDia(horarios: HorarioOferecido[], limite: number, tz: string): HorarioOferecido[] {
  const porDia = new Map<string, HorarioOferecido[]>();
  for (const h of horarios) {
    const dia = partesDoHorario(h.inicio, tz).data;
    if (!porDia.has(dia)) porDia.set(dia, []);
    porDia.get(dia)!.push(h);
  }
  const filas = Array.from(porDia.values());
  const resultado: HorarioOferecido[] = [];
  let rodada = 0;
  while (resultado.length < limite) {
    let pegou = false;
    for (const fila of filas) {
      if (resultado.length >= limite) break;
      const h = fila[rodada];
      if (h) {
        resultado.push(h);
        pegou = true;
      }
    }
    if (!pegou) break;
    rodada++;
  }
  return resultado.sort((a, b) => a.inicio.getTime() - b.inicio.getTime());
}

export const agendaService = new AgendaService();
