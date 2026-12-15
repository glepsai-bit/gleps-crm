import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { AppError, NotFoundError } from '../../utils/errors';
import { logger } from '../../utils/logger';
import type { ConversaSimulada, RelatorioDaSimulacao } from '../provisionar.service';

/**
 * SIMULAÇÃO ASSÍNCRONA (E6.1).
 *
 * `POST .../simular` com `assincrono: true` grava um job em `simulacoes` e
 * devolve o `jobId` na hora; o worker abaixo (em processo, sem fila externa)
 * roda UMA simulação por vez por conta e vai gravando `feitas`. O relatório
 * fica no banco por no mínimo 7 dias (a limpeza só apaga acima de 14).
 *
 * Se o processo reinicia no meio, o job fica 'rodando' sem dono: o GET detecta
 * (sem batimento há mais de {@link ORFAO_APOS_MS} e fora desta memória) e o
 * marca 'erro' — o kit manda de novo; nada é retomado pela metade.
 */

export type StatusDaSimulacao = 'na_fila' | 'rodando' | 'pronto' | 'erro';

export interface JobDaSimulacao {
  jobId: string;
  agentId: string;
  status: StatusDaSimulacao;
  progresso: { feitas: number; total: number };
  criadoEm: string;
  terminadoEm: string | null;
  relatorio?: RelatorioDaSimulacao;
  erro?: string;
}

/** Quanto o job fica no banco antes da limpeza (o mínimo prometido é 7 dias). */
export const RETENCAO_DIAS = 14;
/** Um turno tem timeout de 60 s e as `feitas` andam por conversa: 10 min sem batimento = processo morto. */
export const ORFAO_APOS_MS = 10 * 60_000;

/** Quem roda agora, por conta — e a cadeia que serializa as simulações da mesma conta. */
const cadeias = new Map<string, Promise<void>>();
const rodandoAqui = new Set<string>();
const naFilaAqui = new Set<string>();

type Executor = (p: {
  accountId: string;
  agentId: string;
  conversas: ConversaSimulada[];
  maxTurnos: number;
  onProgresso: (feitas: number, total: number) => Promise<void>;
}) => Promise<RelatorioDaSimulacao>;

let executor: Executor | null = null;
/** O provisionarService registra o motor aqui (evita import circular). */
export function registrarExecutor(fn: Executor): void {
  executor = fn;
}

function paraJob(r: {
  id: string;
  agentId: string;
  status: string;
  feitas: number;
  total: number;
  createdAt: Date;
  terminadoEm: Date | null;
  relatorio: Prisma.JsonValue | null;
  erro: string | null;
}): JobDaSimulacao {
  const job: JobDaSimulacao = {
    jobId: r.id,
    agentId: r.agentId,
    status: r.status as StatusDaSimulacao,
    progresso: { feitas: r.feitas, total: r.total },
    criadoEm: r.createdAt.toISOString(),
    terminadoEm: r.terminadoEm ? r.terminadoEm.toISOString() : null,
  };
  if (r.status === 'pronto' && r.relatorio) job.relatorio = r.relatorio as unknown as RelatorioDaSimulacao;
  if (r.status === 'erro') job.erro = r.erro ?? 'A simulação falhou.';
  return job;
}

export const simulacoesService = {
  /** Cria o job e põe na fila da conta. Devolve na hora. */
  async criar(p: {
    accountId: string;
    agentId: string;
    conversas: ConversaSimulada[];
    maxTurnos: number;
    atorId: string | null;
  }): Promise<{ jobId: string }> {
    // Limpeza oportunista: sem cron, o próprio uso mantém a tabela pequena.
    await prisma.simulacao
      .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - RETENCAO_DIAS * 86_400_000) } } })
      .catch(() => undefined);

    const job = await prisma.simulacao.create({
      data: {
        accountId: p.accountId,
        agentId: p.agentId,
        status: 'na_fila',
        total: p.conversas.length,
        conversas: p.conversas as unknown as Prisma.InputJsonValue,
        maxTurnos: p.maxTurnos,
        criadoPor: p.atorId,
      },
    });
    enfileirar(p.accountId, job.id);
    return { jobId: job.id };
  },

  /** GET do job. `agentId` confere que o job é do agente da URL. */
  async obter(agentId: string, jobId: string): Promise<JobDaSimulacao> {
    const r = await prisma.simulacao.findFirst({ where: { id: jobId, agentId } });
    if (!r) throw new NotFoundError('Simulação');
    const emAndamento = r.status === 'rodando' || r.status === 'na_fila';
    if (emAndamento && !rodandoAqui.has(r.id) && !naFilaAqui.has(r.id) && Date.now() - r.updatedAt.getTime() > ORFAO_APOS_MS) {
      const motivo = 'O servidor reiniciou durante a simulação. Envie a bateria de novo.';
      const atual = await prisma.simulacao.update({
        where: { id: r.id },
        data: { status: 'erro', erro: motivo, terminadoEm: new Date() },
      });
      return paraJob(atual);
    }
    return paraJob(r);
  },
};

function enfileirar(accountId: string, jobId: string): void {
  naFilaAqui.add(jobId);
  const anterior = cadeias.get(accountId) ?? Promise.resolve();
  const atual = anterior.then(() => rodar(jobId)).catch(() => undefined);
  cadeias.set(accountId, atual);
  void atual.finally(() => {
    if (cadeias.get(accountId) === atual) cadeias.delete(accountId);
  });
}

async function rodar(jobId: string): Promise<void> {
  naFilaAqui.delete(jobId);
  rodandoAqui.add(jobId);
  try {
    const job = await prisma.simulacao.update({ where: { id: jobId }, data: { status: 'rodando' } });
    if (!executor) throw new AppError('Executor da simulação não registrado.', 500, 'SIMULACAO_SEM_EXECUTOR');
    const relatorio = await executor({
      accountId: job.accountId,
      agentId: job.agentId,
      conversas: job.conversas as unknown as ConversaSimulada[],
      maxTurnos: job.maxTurnos,
      onProgresso: async (feitas) => {
        await prisma.simulacao.update({ where: { id: jobId }, data: { feitas } }).catch(() => undefined);
      },
    });
    await prisma.simulacao.update({
      where: { id: jobId },
      data: {
        status: 'pronto',
        feitas: relatorio.resumo.conversas,
        relatorio: relatorio as unknown as Prisma.InputJsonValue,
        terminadoEm: new Date(),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`[simulacoes] job ${jobId} falhou: ${msg}`);
    await prisma.simulacao
      .update({ where: { id: jobId }, data: { status: 'erro', erro: msg.slice(0, 2000), terminadoEm: new Date() } })
      .catch(() => undefined);
  } finally {
    rodandoAqui.delete(jobId);
  }
}
