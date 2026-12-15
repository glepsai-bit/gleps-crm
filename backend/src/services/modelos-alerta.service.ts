/**
 * E1.5 — modelo que sai do ar: alerta ANTES e transferência, nunca silêncio.
 *
 * Duas peças:
 *
 * 1. JOB DIÁRIO (`verificarModelos`): para cada agente que um fluxo `active` ou
 *    `shadow` usa, confere o modelo efetivo contra (a) a lista real da chave
 *    da conta (`validarModelo`, o mesmo GET /v1/models do provisionamento) e
 *    (b) `descontinuaEm` da tabela de capacidades. Grava em `alertas_modelo`:
 *      - 'sai_em_breve' : faltam <= 30 dias para a data anunciada;
 *      - 'indisponivel' : a chave não alcança o modelo, ou a data já passou.
 *    Mudou o estado do alerta (novo, trocou de situação ou de modelo) -> evento
 *    de auditoria + aviso push aos admins da conta. A vez do dia é uma linha em
 *    `motor_leases` (padrão do aquecimento): réplicas não duplicam.
 *
 * 2. FALHA EM PRODUÇÃO (`registrarFalhaDeModelo`): o ai-agent.service captura o
 *    erro de modelo, o fluxo transfere o lead; aqui fica o rastro (evento) e o
 *    aviso aos admins (no máximo 1 por agente por hora).
 *
 * Leitura: `alertasDaConta(accountId)` e `alertasDoAgente(agentId)`.
 */

import { prisma } from '../config/database';
import { logger } from '../utils/logger';
import { eventService } from './event.service';
import { pushService } from './push.service';
import { validarModelo } from './ai/modelos';
import { capacidadesDe, DEFAULT_MODEL } from './ai/capacidades';
import type { AiProviderName } from './ai/client-factory';
import type { MotivoDeErroDeModelo } from './ai/erro-modelo';

export type SituacaoDoAlerta = 'sai_em_breve' | 'indisponivel';

export interface AlertaDeModelo {
  agentId: string;
  /** Nome do agente, para a tela e o relatório. */
  agente: string;
  model: string;
  situacao: SituacaoDoAlerta;
  /** Data (YYYY-MM-DD) anunciada para sair do ar; null = só deixou de responder. */
  data: string | null;
  /** Dias até a data (negativo = já passou); null sem data. */
  diasRestantes: number | null;
}

export const DIAS_DE_AVISO = 30;
const NOME_DO_LEASE = 'modelos-alerta';
const VALIDADE_DA_VEZ = "23 hours";
const AVISO_POR_FALHA_MS = 60 * 60_000;

const ultimoAvisoDeFalha = new Map<string, number>();

const MS_DIA = 86_400_000;
const diaUtc = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
const dataIso = (d: Date) => d.toISOString().slice(0, 10);

function diasAte(data: Date, hoje: Date): number {
  return Math.round((diaUtc(data) - diaUtc(hoje)) / MS_DIA);
}

function paraAlerta(
  r: { agentId: string; model: string; situacao: string; data: Date | null; agent?: { name: string } | null },
  nome: string,
  hoje: Date
): AlertaDeModelo {
  return {
    agentId: r.agentId,
    agente: nome,
    model: r.model,
    situacao: r.situacao as SituacaoDoAlerta,
    data: r.data ? dataIso(r.data) : null,
    diasRestantes: r.data ? diasAte(r.data, hoje) : null,
  };
}

// ============================================
// Leitura
// ============================================

async function lerAlertas(where: { accountId?: string; agentId?: string }, hoje = new Date()): Promise<AlertaDeModelo[]> {
  const linhas = await prisma.alertaModelo.findMany({ where, orderBy: { detectadoEm: 'asc' } });
  if (linhas.length === 0) return [];
  const agentes = await prisma.aiAgent.findMany({
    where: { id: { in: linhas.map((l) => l.agentId) } },
    select: { id: true, name: true },
  });
  const nomes = new Map(agentes.map((a) => [a.id, a.name]));
  return linhas.map((l) => paraAlerta(l, nomes.get(l.agentId) ?? '', hoje));
}

/** Alertas de modelo dos agentes da conta (o dev do GET conta chama isto). */
export function alertasDaConta(accountId: string): Promise<AlertaDeModelo[]> {
  return lerAlertas({ accountId });
}

/** Alertas de um agente (GET do agente na tela). */
export function alertasDoAgente(accountId: string, agentId: string): Promise<AlertaDeModelo[]> {
  return lerAlertas({ accountId, agentId });
}

// ============================================
// Job
// ============================================

interface AgenteDeFluxo {
  id: string;
  accountId: string;
  name: string;
  provider: string;
  model: string | null;
}

/** Ids de agente usados pelos nós `ai.agent` / `ai.atender` de um grafo. */
export function agentesDoGrafo(graph: unknown): string[] {
  const nos = (graph as { nodes?: Array<{ type?: string; config?: { agentId?: unknown } }> } | null)?.nodes;
  if (!Array.isArray(nos)) return [];
  const ids = new Set<string>();
  for (const n of nos) {
    if ((n?.type === 'ai.agent' || n?.type === 'ai.atender') && typeof n.config?.agentId === 'string' && n.config.agentId) {
      ids.add(n.config.agentId);
    }
  }
  return [...ids];
}

/** Situação do modelo de UM agente, ou null se está tudo certo. */
export async function situacaoDoModelo(
  agente: Pick<AgenteDeFluxo, 'accountId' | 'provider' | 'model'>,
  hoje: Date
): Promise<{ model: string; situacao: SituacaoDoAlerta; data: Date | null } | null> {
  const provider = (agente.provider === 'anthropic' ? 'anthropic' : 'openai') as AiProviderName;
  const model = agente.model?.trim() || DEFAULT_MODEL[provider];

  const caps = await capacidadesDe(model, provider);
  const descontinua = caps?.descontinuaEm ? new Date(caps.descontinuaEm as unknown as string | Date) : null;
  const data = descontinua && !Number.isNaN(descontinua.getTime()) ? descontinua : null;

  // A data da tabela decide primeiro e não depende de rede (retorno 15/12: a Sofia em gpt-5-mini,
  // desligado em 11/12, sem alerta). A consulta ao provedor só complementa.
  const pelaData: { model: string; situacao: SituacaoDoAlerta; data: Date | null } | null =
    data && diasAte(data, hoje) <= 0
      ? { model, situacao: 'indisponivel', data }
      : data && diasAte(data, hoje) <= DIAS_DE_AVISO
        ? { model, situacao: 'sai_em_breve', data }
        : null;
  if (pelaData?.situacao === 'indisponivel') return pelaData;

  // O provedor deixou de listar o modelo = indisponível, qualquer que seja a data.
  try {
    const v = await validarModelo({ accountId: agente.accountId, provider, model });
    if (!v.ok && v.codigo === 'MODELO_INEXISTENTE') return { model, situacao: 'indisponivel', data };
  } catch (err) {
    // Sem resposta do provedor, vale o que a data diz — não some com o alerta.
    if (!pelaData) throw err;
  }
  return pelaData;
}

async function avisarAdmins(accountId: string, titulo: string, corpo: string, tag: string): Promise<void> {
  try {
    const admins = await prisma.user.findMany({
      where: { accountId, role: 'admin', status: 'active' },
      select: { id: true },
    });
    await Promise.all(
      admins.map((u) => pushService.sendToUser(u.id, { title: titulo, body: corpo, url: '/admin/ia-agentes', tag }))
    );
  } catch (err) {
    logger.warn('[modelos-alerta] não foi possível avisar os admins', {
      accountId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const textoDoAlerta = (a: { agente: string; model: string; situacao: SituacaoDoAlerta; data: string | null }) =>
  a.situacao === 'indisponivel'
    ? `O modelo ${a.model} do agente "${a.agente}" está indisponível. Troque o modelo para os leads não ficarem sem resposta.`
    : `O modelo ${a.model} do agente "${a.agente}" sai do ar em ${a.data}. Planeje a troca.`;

export interface ResultadoDoJob {
  agentes: number;
  alertas: number;
  novos: number;
}

/** O trabalho do job, sem o lease. Exposto para os testes. */
export async function verificarModelos(hoje: Date = new Date()): Promise<ResultadoDoJob> {
  const fluxos = await prisma.flow.findMany({
    where: { status: { in: ['active', 'shadow'] } },
    select: { accountId: true, graph: true },
  });
  const idsPorConta = new Map<string, Set<string>>();
  for (const f of fluxos) {
    for (const id of agentesDoGrafo(f.graph)) {
      if (!idsPorConta.has(f.accountId)) idsPorConta.set(f.accountId, new Set());
      idsPorConta.get(f.accountId)!.add(id);
    }
  }

  const todosIds = [...idsPorConta.values()].flatMap((s) => [...s]);
  const agentes: AgenteDeFluxo[] = todosIds.length
    ? await prisma.aiAgent.findMany({
        where: { id: { in: todosIds } },
        select: { id: true, accountId: true, name: true, provider: true, model: true },
      })
    : [];

  const existentes = await prisma.alertaModelo.findMany();
  const porAgente = new Map(existentes.map((e) => [e.agentId, e]));
  const vivos = new Set<string>();
  let novos = 0;

  for (const ag of agentes) {
    // O agente tem que estar num fluxo DA PRÓPRIA conta.
    if (!idsPorConta.get(ag.accountId)?.has(ag.id)) continue;
    try {
      const s = await situacaoDoModelo(ag, hoje);
      if (!s) continue;
      vivos.add(ag.id);

      const antes = porAgente.get(ag.id);
      const mudou = !antes || antes.situacao !== s.situacao || antes.model !== s.model;
      await prisma.alertaModelo.upsert({
        where: { agentId: ag.id },
        create: { agentId: ag.id, accountId: ag.accountId, model: s.model, situacao: s.situacao, data: s.data },
        update: { model: s.model, situacao: s.situacao, data: s.data, atualizadoEm: new Date(), ...(mudou ? { detectadoEm: new Date() } : {}) },
      });

      if (mudou) {
        novos += 1;
        const alerta = {
          agente: ag.name,
          model: s.model,
          situacao: s.situacao,
          data: s.data ? dataIso(s.data) : null,
        };
        await eventService.create({
          accountId: ag.accountId,
          eventType: 'agente.alerta_modelo',
          actorType: 'system',
          entityType: 'ai_agent',
          entityId: ag.id,
          payload: { ...alerta, anterior: antes ? { situacao: antes.situacao, model: antes.model } : null },
        });
        await avisarAdmins(ag.accountId, 'Modelo de IA em alerta', textoDoAlerta(alerta), `modelo-${ag.id}`);
      }
    } catch (err) {
      // Um agente com problema não derruba o resto da varredura.
      logger.warn('[modelos-alerta] falha ao conferir o modelo de um agente', {
        agentId: ag.id,
        error: err instanceof Error ? err.message : String(err),
      });
      if (porAgente.has(ag.id)) vivos.add(ag.id); // não sabemos: mantém o alerta anterior
    }
  }

  // Alerta que não se repete (modelo trocado, fluxo desligado, agente apagado) sai.
  const sobrando = existentes.filter((e) => !vivos.has(e.agentId)).map((e) => e.agentId);
  if (sobrando.length > 0) await prisma.alertaModelo.deleteMany({ where: { agentId: { in: sobrando } } });

  return { agentes: agentes.length, alertas: vivos.size, novos };
}

/**
 * A vez do dia: uma réplica pega a linha de `motor_leases` e roda; as outras
 * pulam. Só vale o dia se a rodada terminar — falhou, devolve a vez para a
 * próxima checagem horária tentar de novo.
 */
export async function rodarJobDeModelos(
  hoje: Date = new Date(),
  opts: { boot?: boolean } = {}
): Promise<ResultadoDoJob | { pulado: true }> {
  await prisma.$executeRaw`
    INSERT INTO motor_leases (nome, ate) VALUES (${NOME_DO_LEASE}, now() - interval '1 second')
    ON CONFLICT (nome) DO NOTHING
  `;
  // No boot (deploy novo, tabela de modelos possivelmente nova) a varredura roda mesmo que a vez
  // do dia já tenha sido usada — só não repete se outra réplica rodou há menos de 10 min.
  const pegou = opts.boot
    ? await prisma.$executeRaw`
        UPDATE motor_leases
           SET ate = now() + ${VALIDADE_DA_VEZ}::interval, dono = ${String(process.pid)}
         WHERE nome = ${NOME_DO_LEASE} AND ate < now() + ${VALIDADE_DA_VEZ}::interval - interval '10 minutes'
      `
    : await prisma.$executeRaw`
        UPDATE motor_leases
           SET ate = now() + ${VALIDADE_DA_VEZ}::interval, dono = ${String(process.pid)}
         WHERE nome = ${NOME_DO_LEASE} AND ate < now()
      `;
  if (pegou === 0) return { pulado: true };

  try {
    return await verificarModelos(hoje);
  } catch (err) {
    await prisma.$executeRaw`UPDATE motor_leases SET ate = now() WHERE nome = ${NOME_DO_LEASE}`.catch(() => undefined);
    throw err;
  }
}

// ============================================
// Falha em produção
// ============================================

/** Rastro + aviso (no máximo 1 por hora por agente) quando o modelo falhou numa conversa real. */
export async function registrarFalhaDeModelo(p: {
  accountId: string;
  agentId: string;
  agente: string;
  model: string;
  motivo: MotivoDeErroDeModelo;
  erro: string;
  conversationId?: string;
  avisar?: boolean;
}): Promise<void> {
  await eventService.create({
    accountId: p.accountId,
    eventType: 'agente.falha_modelo',
    actorType: 'system',
    entityType: 'ai_agent',
    entityId: p.agentId,
    payload: { motivo: p.motivo, model: p.model, erro: p.erro.slice(0, 300), conversationId: p.conversationId ?? null },
  });
  logger.error('[ai-agent] modelo falhou; lead será transferido para humano', {
    agentId: p.agentId,
    model: p.model,
    motivo: p.motivo,
    erro: p.erro.slice(0, 200),
  });
  if (p.avisar === false) return;
  const ultimo = ultimoAvisoDeFalha.get(p.agentId) ?? 0;
  if (Date.now() - ultimo < AVISO_POR_FALHA_MS) return;
  ultimoAvisoDeFalha.set(p.agentId, Date.now());
  await avisarAdmins(
    p.accountId,
    'IA fora do ar: leads indo para humano',
    p.motivo === 'modelo_indisponivel'
      ? `O modelo ${p.model} do agente "${p.agente}" não responde. Os leads estão sendo transferidos para a equipe. Troque o modelo.`
      : `O modelo ${p.model} do agente "${p.agente}" recusou a chamada (parâmetro inválido). Os leads estão sendo transferidos para a equipe.`,
    `falha-modelo-${p.agentId}`
  );
}

/** Só para teste. */
export function __limparAvisosDeFalha(): void {
  ultimoAvisoDeFalha.clear();
}
