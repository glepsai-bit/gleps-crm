import { randomUUID } from 'crypto';
import { AppError, NotFoundError, ValidationError } from '../../utils/errors';
import { calendarioSombra } from '../agenda/sombra';
import type { ChatMessage } from '../ai/chat';
import type { EstadoInicial } from './estado-inicial';
import { ehEstadoInicialInvalido } from './estado-inicial';
import type { InjecaoDeErro, TurnoSimulado } from '../provisionar.service';

/**
 * E6.6 — SESSÃO DE SIMULAÇÃO: uma conversa mantida entre chamadas.
 *
 * O lead do kit reage ao que o agente disse: `POST …/simular/sessao` abre a
 * conversa (com `estadoInicial`/`injetarErro` opcionais) e devolve `sessaoId`;
 * cada `POST …/sessao/:id/mensagem` manda UMA fala do lead e devolve o turno.
 * Histórico e calendário em memória (a sombra) ficam na sessão.
 *
 * Em memória do processo, como o calendário da sombra que ela carrega: sem
 * tabela, sem migration. Vale 30 min SEM uso; reiniciar o servidor a derruba
 * (404 → abra outra). Um turno por vez por sessão (as chamadas concorrentes
 * esperam a vez). Mesma regra da bateria: depois de `humano`/`encerrou` a
 * sessão não aceita mais mensagem (409).
 */

export const VALIDADE_DA_SESSAO_MS = 30 * 60_000;
export const MAX_SESSOES_POR_CONTA = 20;
export const MAX_TURNOS_DA_SESSAO = 40;

export interface MotorDaSessao {
  rodarTurno: (
    c: { accountId: string; agentId: string; chave: string; contato?: { nome?: string | null } | null; historia: ChatMessage[] },
    lead: string,
    forcados?: Map<string, string>
  ) => Promise<{ turno: TurnoSimulado; rota: string | null; agendou: boolean; resposta: string | null; usados: string[] }>;
  semear: (accountId: string, agentId: string, chave: string, estado: EstadoInicial) => Promise<void>;
}

let motor: MotorDaSessao | null = null;
/** O provisionarService registra o motor aqui (evita import circular). */
export function registrarMotorDeSessao(m: MotorDaSessao): void {
  motor = m;
}

interface Sessao {
  id: string;
  accountId: string;
  agentId: string;
  chave: string;
  nome: string | null;
  contato: { nome?: string | null } | null;
  historia: ChatMessage[];
  turnos: TurnoSimulado[];
  injecoes: InjecaoDeErro[];
  encerrada: 'humano' | 'encerrou' | null;
  agendou: boolean;
  criadaEm: number;
  tocadaEm: number;
  /** Cadeia que serializa os turnos da sessão. */
  fila: Promise<unknown>;
}

const sessoes = new Map<string, Sessao>();

function expirou(s: Sessao): boolean {
  return Date.now() - s.tocadaEm > VALIDADE_DA_SESSAO_MS;
}

function remover(s: Sessao): void {
  sessoes.delete(s.id);
  calendarioSombra.limpar(s.chave);
}

function limparVencidas(): void {
  for (const s of sessoes.values()) if (expirou(s)) remover(s);
}

function exigir(agentId: string, id: string): Sessao {
  limparVencidas();
  const s = sessoes.get(id);
  if (!s || s.agentId !== agentId) throw new NotFoundError('Sessão de simulação (expirou ou nunca existiu — abra outra)');
  return s;
}

function expiraEm(s: Sessao): string {
  return new Date(s.tocadaEm + VALIDADE_DA_SESSAO_MS).toISOString();
}

function visao(s: Sessao) {
  return {
    sessaoId: s.id,
    agentId: s.agentId,
    nome: s.nome,
    turnosFeitos: s.turnos.length,
    encerrada: s.encerrada,
    agendou: s.agendou,
    expiraEm: expiraEm(s),
  };
}

export const sessoesService = {
  async criar(p: {
    accountId: string;
    agentId: string;
    nome?: string | null;
    contato?: { nome?: string | null } | null;
    estadoInicial?: EstadoInicial | null;
    injetarErro?: InjecaoDeErro[] | null;
  }) {
    if (!motor) throw new AppError('Motor de sessão não registrado.', 500, 'SESSAO_SEM_MOTOR');
    limparVencidas();
    let daConta = 0;
    for (const s of sessoes.values()) if (s.accountId === p.accountId) daConta++;
    if (daConta >= MAX_SESSOES_POR_CONTA) {
      throw new AppError(
        `Já há ${MAX_SESSOES_POR_CONTA} sessões de simulação abertas nesta conta. Encerre as que não usa (DELETE) ou espere 30 min.`,
        429,
        'SESSOES_DEMAIS'
      );
    }
    const s: Sessao = {
      id: randomUUID(),
      accountId: p.accountId,
      agentId: p.agentId,
      chave: `sim:${randomUUID()}`,
      nome: p.nome ?? null,
      contato: p.contato ?? null,
      historia: [],
      turnos: [],
      injecoes: (p.injetarErro ?? []).map((i) => ({ ...i })),
      encerrada: null,
      agendou: false,
      criadaEm: Date.now(),
      tocadaEm: Date.now(),
      fila: Promise.resolve(),
    };
    if (p.estadoInicial) {
      try {
        await motor.semear(p.accountId, p.agentId, s.chave, p.estadoInicial);
      } catch (err) {
        calendarioSombra.limpar(s.chave);
        if (ehEstadoInicialInvalido(err)) throw new ValidationError(err.message);
        throw err;
      }
    }
    sessoes.set(s.id, s);
    return visao(s);
  },

  /** Uma fala do lead → o turno do agente. Turnos da mesma sessão rodam um por vez. */
  async mensagem(agentId: string, id: string, texto: string) {
    const s = exigir(agentId, id);
    const rodar = async () => {
      if (!motor) throw new AppError('Motor de sessão não registrado.', 500, 'SESSAO_SEM_MOTOR');
      if (!sessoes.has(s.id)) throw new NotFoundError('Sessão de simulação (expirou ou nunca existiu — abra outra)');
      if (s.encerrada) {
        throw new AppError(
          `A sessão terminou na rota "${s.encerrada}" (como em produção, não há mais turno do agente). Abra outra sessão.`,
          409,
          'SESSAO_ENCERRADA'
        );
      }
      if (s.turnos.length >= MAX_TURNOS_DA_SESSAO) {
        throw new AppError(`A sessão chegou a ${MAX_TURNOS_DA_SESSAO} turnos. Abra outra.`, 409, 'SESSAO_CHEIA');
      }
      const numero = s.turnos.length + 1;
      const forcados = new Map<string, string>();
      for (const i of s.injecoes) if (i.turno === numero && !i.usada && !forcados.has(i.ferramenta)) forcados.set(i.ferramenta, i.resultado);
      let t;
      try {
        t = await motor.rodarTurno(
          { accountId: s.accountId, agentId: s.agentId, chave: s.chave, contato: s.contato, historia: s.historia },
          texto,
          forcados.size > 0 ? forcados : undefined
        );
      } catch (err) {
        // A sessão continua como estava: o kit pode repetir a mesma fala.
        throw new AppError(err instanceof Error ? err.message : String(err), 502, 'SIMULACAO_TURNO_FALHOU');
      }
      for (const nome of t.usados) {
        const alvo = s.injecoes.find((i) => i.turno === numero && i.ferramenta === nome && !i.usada);
        if (alvo) alvo.usada = true;
      }
      s.turnos.push(t.turno);
      if (t.agendou) s.agendou = true;
      s.historia.push({ role: 'user', content: texto });
      if (t.resposta) s.historia.push({ role: 'assistant', content: t.resposta });
      if (t.rota === 'humano' || t.rota === 'encerrou') s.encerrada = t.rota;
      return { ...visao(s), numero, turno: t.turno };
    };
    const vez = s.fila.then(rodar, rodar);
    s.fila = vez.catch(() => undefined);
    try {
      return await vez;
    } finally {
      s.tocadaEm = Date.now();
    }
  },

  /** A sessão e tudo o que já aconteceu nela. */
  obter(agentId: string, id: string) {
    const s = exigir(agentId, id);
    return {
      ...visao(s),
      turnos: s.turnos,
      injecoesNaoUsadas: s.injecoes.filter((i) => !i.usada).map((i) => ({ turno: i.turno, ferramenta: i.ferramenta })),
    };
  },

  encerrar(agentId: string, id: string): void {
    remover(exigir(agentId, id));
  },

  /** Só pra teste. */
  __limparTudo(): void {
    for (const s of sessoes.values()) calendarioSombra.limpar(s.chave);
    sessoes.clear();
  },
  /** Só pra teste: envelhece a sessão. */
  __envelhecer(id: string, ms: number): void {
    const s = sessoes.get(id);
    if (s) s.tocadaEm -= ms;
  },
};
