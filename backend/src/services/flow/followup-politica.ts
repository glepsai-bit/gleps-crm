/**
 * E7.4 — a política de envio do follow-up, conferida NO ENVIO.
 *
 * Meta: nenhuma mensagem automática fora de hora; o canal não oficial não é
 * usado em volume sem aviso. As regras vivem aqui (código, por conta) e não no
 * desenho do fluxo, de propósito: o grafo provisionado de um agente antigo não
 * muda até ele ser provisionado de novo, e a regra de envio tem que valer para
 * todos já no próximo toque. O nó `chat.reply` de follow-up (`fuN_envia`) chama
 * `avaliar` imediatamente antes de enviar.
 *
 * Três regras, nesta ordem (a primeira que barra decide):
 *  1. JANELA DE 24 H desde a última mensagem do lead. O canal da plataforma é a
 *     Evolution (Baileys, NÃO oficial): fora da janela não enviamos e
 *     registramos (`fora_da_janela_24h`). Mensagem-modelo da API oficial não
 *     está implementada, então o resultado é o mesmo em qualquer canal. É
 *     definitivo: esperar não ajuda.
 *  2. JANELA DE HORÁRIO da conta (padrão 08:00–20:00, segunda a sábado, fuso da
 *     conta). Fora dela o toque ADIA para a próxima janela (`retomarEm`).
 *  3. TETO DIÁRIO de toques da conta (padrão 50, dia civil no fuso da conta).
 *     Estourou: adia para a primeira janela do dia seguinte.
 *
 * `decidirEnvio` é pura (relógio por parâmetro) para o teste controlar o tempo.
 */

import { fromZonedTime, formatInTimeZone } from 'date-fns-tz';
import { prisma } from '../../config/database';
import { ValidationError } from '../../utils/errors';
import { dentroDoHorario, proximaJanelaUtil } from './janela';

export interface PoliticaDeFollowup {
  janela: { inicio: string; fim: string; dias: number[] };
  /** Máximo de toques de follow-up por dia (civil, fuso da conta), somando todos os agentes da conta. */
  tetoDiario: number;
  /** Fora da janela de 24 h desde a última mensagem do lead: não envia. */
  bloquearForaDe24h: boolean;
}

export const POLITICA_PADRAO: PoliticaDeFollowup = {
  janela: { inicio: '08:00', fim: '20:00', dias: [1, 2, 3, 4, 5, 6] },
  tetoDiario: 50,
  bloquearForaDe24h: true,
};

export const MAX_TETO_DIARIO = 1000;
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Lê o JSON gravado na conta, tolerante: campo ausente ou inválido cai no padrão. */
export function lerPolitica(raw: unknown): PoliticaDeFollowup {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const j = o.janela && typeof o.janela === 'object' ? (o.janela as Record<string, unknown>) : {};
  const inicio = typeof j.inicio === 'string' && HORA.test(j.inicio) ? j.inicio : POLITICA_PADRAO.janela.inicio;
  const fim = typeof j.fim === 'string' && HORA.test(j.fim) ? j.fim : POLITICA_PADRAO.janela.fim;
  const dias =
    Array.isArray(j.dias) && j.dias.length > 0 && j.dias.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      ? Array.from(new Set(j.dias as number[])).sort()
      : POLITICA_PADRAO.janela.dias;
  const teto =
    typeof o.tetoDiario === 'number' && Number.isInteger(o.tetoDiario) && o.tetoDiario >= 0
      ? Math.min(o.tetoDiario, MAX_TETO_DIARIO)
      : POLITICA_PADRAO.tetoDiario;
  return {
    janela: inicio < fim ? { inicio, fim, dias } : { ...POLITICA_PADRAO.janela },
    tetoDiario: teto,
    bloquearForaDe24h: typeof o.bloquearForaDe24h === 'boolean' ? o.bloquearForaDe24h : POLITICA_PADRAO.bloquearForaDe24h,
  };
}

/** Validação estrita do que o admin manda gravar (campos ausentes ficam como estão). */
export function validarPolitica(
  entrada: unknown,
  atual: PoliticaDeFollowup = POLITICA_PADRAO
): { politica: PoliticaDeFollowup; erros: string[] } {
  const erros: string[] = [];
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) {
    return { politica: atual, erros: ['a política precisa ser um objeto'] };
  }
  const o = entrada as Record<string, unknown>;
  const politica: PoliticaDeFollowup = { ...atual, janela: { ...atual.janela } };

  if (o.janela !== undefined) {
    const j = o.janela as Record<string, unknown> | null;
    if (!j || typeof j !== 'object' || Array.isArray(j)) erros.push('janela precisa ser { inicio, fim, dias? }');
    else {
      if (j.inicio !== undefined) {
        if (typeof j.inicio === 'string' && HORA.test(j.inicio)) politica.janela.inicio = j.inicio;
        else erros.push('janela.inicio precisa ser HH:MM');
      }
      if (j.fim !== undefined) {
        if (typeof j.fim === 'string' && HORA.test(j.fim)) politica.janela.fim = j.fim;
        else erros.push('janela.fim precisa ser HH:MM');
      }
      if (j.dias !== undefined) {
        if (Array.isArray(j.dias) && j.dias.length > 0 && j.dias.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
          politica.janela.dias = Array.from(new Set(j.dias as number[])).sort();
        } else erros.push('janela.dias precisa ser uma lista de 0 (domingo) a 6 (sábado)');
      }
      if (erros.length === 0 && politica.janela.inicio >= politica.janela.fim) {
        erros.push('janela.fim precisa vir depois de janela.inicio');
      }
    }
  }
  if (o.tetoDiario !== undefined) {
    if (typeof o.tetoDiario === 'number' && Number.isInteger(o.tetoDiario) && o.tetoDiario >= 0 && o.tetoDiario <= MAX_TETO_DIARIO) {
      politica.tetoDiario = o.tetoDiario;
    } else erros.push(`tetoDiario precisa ser um inteiro de 0 a ${MAX_TETO_DIARIO} (0 = nenhum follow-up)`);
  }
  if (o.bloquearForaDe24h !== undefined) {
    if (typeof o.bloquearForaDe24h === 'boolean') politica.bloquearForaDe24h = o.bloquearForaDe24h;
    else erros.push('bloquearForaDe24h precisa ser true ou false');
  }
  return { politica, erros };
}

/** O canal WhatsApp da plataforma é a Evolution (Baileys): não oficial. Outros canais não enviam. */
export function canalNaoOficial(channelType: string | null | undefined): boolean {
  return channelType === 'whatsapp';
}

export type MotivoDoBloqueio = 'fora_da_janela_24h' | 'fora_da_janela_de_horario' | 'teto_diario';

export type Veredito =
  | { ok: true }
  | { ok: false; motivo: MotivoDoBloqueio; detalhe: string; retomarEm?: Date };

export interface EntradaDoVeredito {
  agora: Date;
  timezone: string;
  politica: PoliticaDeFollowup;
  /** Quando o lead escreveu pela última vez; null = nunca. */
  ultimaMensagemDoLead: Date | null;
  /** Toques de follow-up já enviados hoje (dia civil no fuso da conta), na conta inteira. */
  enviadosHoje: number;
}

const DIA_MS = 86_400_000;

/** Início do dia civil de `agora` no fuso, como instante UTC. */
export function inicioDoDia(agora: Date, timezone: string): Date {
  return fromZonedTime(`${formatInTimeZone(agora, timezone, 'yyyy-MM-dd')}T00:00:00`, timezone);
}

export function decidirEnvio(e: EntradaDoVeredito): Veredito {
  const { agora, timezone, politica } = e;

  if (politica.bloquearForaDe24h) {
    const ultima = e.ultimaMensagemDoLead;
    if (!ultima || agora.getTime() - ultima.getTime() > DIA_MS) {
      return {
        ok: false,
        motivo: 'fora_da_janela_24h',
        detalhe: ultima
          ? `a última mensagem do lead foi em ${ultima.toISOString()} (mais de 24 h); no canal não oficial não enviamos`
          : 'o lead nunca escreveu; não há janela de 24 h aberta',
      };
    }
  }

  const janela = { ...politica.janela, timezone };
  if (!dentroDoHorario(janela, agora)) {
    return {
      ok: false,
      motivo: 'fora_da_janela_de_horario',
      detalhe: `fora de ${politica.janela.inicio}–${politica.janela.fim} (${timezone})`,
      retomarEm: proximaJanelaUtil(agora, janela),
    };
  }

  if (e.enviadosHoje >= politica.tetoDiario) {
    const amanha = new Date(inicioDoDia(agora, timezone).getTime() + DIA_MS);
    return {
      ok: false,
      motivo: 'teto_diario',
      detalhe: `${e.enviadosHoje} toques hoje; teto da conta é ${politica.tetoDiario}`,
      retomarEm: proximaJanelaUtil(amanha, janela),
    };
  }

  return { ok: true };
}

class FollowupPoliticaService {
  async obter(accountId: string): Promise<{ politica: PoliticaDeFollowup; personalizada: boolean; timezone: string }> {
    const conta = await prisma.account.findUnique({
      where: { id: accountId },
      select: { followupPolitica: true, timezone: true },
    });
    if (!conta) throw new ValidationError('Conta não encontrada');
    return {
      politica: lerPolitica(conta.followupPolitica),
      personalizada: conta.followupPolitica != null,
      timezone: conta.timezone,
    };
  }

  async salvar(accountId: string, entrada: unknown) {
    const atual = await this.obter(accountId);
    const { politica, erros } = validarPolitica(entrada, atual.politica);
    if (erros.length > 0) throw new ValidationError(erros.join('; '));
    await prisma.account.update({
      where: { id: accountId },
      data: { followupPolitica: politica as unknown as object },
    });
    return { politica, personalizada: true, timezone: atual.timezone };
  }

  /** Lê o banco e decide: pode enviar este toque agora? */
  async avaliar(accountId: string, conversationId: string, agora: Date = new Date()) {
    const [{ politica, timezone }, ultima, conversa] = await Promise.all([
      this.obter(accountId),
      prisma.message.findFirst({
        where: { conversationId, senderType: 'customer', isPrivate: false, deletedAt: null },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
      prisma.conversation.findFirst({
        where: { id: conversationId, accountId },
        select: { inbox: { select: { channelType: true } } },
      }),
    ]);
    const enviadosHoje = await prisma.message.count({
      where: {
        conversation: { accountId },
        senderType: 'ai_bot',
        status: { not: 'failed' },
        createdAt: { gte: inicioDoDia(agora, timezone) },
        metadata: { path: ['followup'], equals: true },
      },
    });
    const veredito = decidirEnvio({
      agora,
      timezone,
      politica,
      ultimaMensagemDoLead: ultima?.createdAt ?? null,
      enviadosHoje,
    });
    return {
      veredito,
      canal: canalNaoOficial(conversa?.inbox?.channelType) ? ('nao_oficial' as const) : ('outro' as const),
      enviadosHoje,
      tetoDiario: politica.tetoDiario,
    };
  }

  /**
   * Aviso do provisionamento: a conta tem WhatsApp não oficial (Evolution) e o
   * spec liga o follow-up. Null = nada a avisar.
   */
  async avisoDeCanal(accountId: string): Promise<string | null> {
    const inbox = await prisma.inbox.findFirst({
      where: { accountId, active: true, channelType: 'whatsapp' },
      select: { id: true },
    });
    if (!inbox) return null;
    const { politica } = await this.obter(accountId);
    return (
      'O WhatsApp desta conta é conectado pela Evolution API (canal NÃO oficial, Baileys): follow-up automático em volume ' +
      'aumenta o risco de banimento do número. O envio respeita, por conta: janela de horário ' +
      `${politica.janela.inicio}–${politica.janela.fim}, teto de ${politica.tetoDiario} toques por dia` +
      (politica.bloquearForaDe24h ? ' e a janela de 24 h desde a última mensagem do lead (fora dela o toque NÃO sai e fica registrado).' : '.') +
      ' Ajuste em PUT /api/admin/provisionar/conta/:accountId/followup.'
    );
  }
}

export const followupPolitica = new FollowupPoliticaService();
