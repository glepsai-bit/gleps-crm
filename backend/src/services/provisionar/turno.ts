/**
 * O TURNO DO RELATÓRIO — o mesmo formato no simulador e no atendimento real.
 *
 * O simulador (`provisionar.service.rodarTurno`) e o bloco "Atender com IA" (`flow/nodes.ts`) montam o
 * turno daqui: assim `GET /admin/provisionar/agente/:id/conversas` (conversas reais, item 4 da spec de
 * 16/12) devolve os mesmos campos de uma simulação, e um erro visto em produção pode ser comparado com a
 * bateria campo a campo. Módulo neutro (sem prisma, sem serviço): só lê o resultado do motor.
 */

import { lerUsage, type UsageBruto, type TokensDoRelatorio, type CustoDoRelatorio } from './custo';
import type { ChecagemDeSaida, ChecagemDaDecisao, RegistroDoVerificador, TentativaDoVerificador } from '../ai/checagem-de-saida';

/** Até onde vai o resumo do resultado de uma ferramenta no relatório. */
export const MAX_RESULTADO_NO_RELATORIO = 400;

/** Uma ferramenta chamada num turno: o que o modelo pediu e o que recebeu. */
export interface ChamadaDoTurno {
  nome: string;
  argumentos: Record<string, unknown>;
  /** O começo do que a ferramenta devolveu ao modelo (uma linha). */
  resultadoResumo: string | null;
  /** E6.5 — `true` quando o resultado veio de `injetarErro`, não da ferramenta (só no simulador). */
  injetado?: true;
}

export interface TurnoDoRelatorio {
  lead: string;
  resposta: string | null;
  rota: string | null;
  intencao?: string | null;
  motivo_transferencia?: string | null;
  motivo_encerramento?: string | null;
  resumo: string | null;
  toolCalls: ChamadaDoTurno[];
  efeitos: Record<string, unknown>;
  estado?: string | null;
  motivoTransferencia?: string;
  erroDoModelo?: string;
  tokens: TokensDoRelatorio;
  custoUsd: CustoDoRelatorio | null;
  checagemDeSaida: ChecagemDeSaida | null;
  checagemDaDecisao?: ChecagemDaDecisao | null;
  verificador: RegistroDoVerificador[];
  tentativas?: TentativaDoVerificador[];
  erro?: string;
}

/** O que o turno precisa do resultado de `aiAgentService.run`. */
export interface ResultadoDoMotor {
  text: string;
  structured: Record<string, unknown> | null;
  execucoesDeFerramentas: { nome: string; argumentos: Record<string, unknown>; resultado: string }[];
  efeitos: Record<string, unknown>;
  usage: unknown;
  estado?: string | null;
  checagemDeSaida?: ChecagemDeSaida | null;
  checagemDaDecisao?: ChecagemDaDecisao | null;
  verificador?: RegistroDoVerificador[];
  tentativas?: TentativaDoVerificador[];
  motivoInternoDeTransferencia?: string;
  motivoTransferencia?: string;
  erroDoModelo?: string;
}

export function resumirResultado(texto: string): string | null {
  const limpo = String(texto ?? '').replace(/\s+/g, ' ').trim();
  if (!limpo) return null;
  return limpo.length > MAX_RESULTADO_NO_RELATORIO ? `${limpo.slice(0, MAX_RESULTADO_NO_RELATORIO)}…` : limpo;
}

/**
 * Monta o turno a partir do resultado do motor. `resposta` = o que o lead recebeu (no atendimento real o
 * bloco pode trocar a fala do agente pelo aviso de transferência); sem ela, a fala do agente.
 */
export function montarTurno(lead: string, r: ResultadoDoMotor, opts: { resposta?: string | null; rota?: string | null } = {}): TurnoDoRelatorio {
  // Defensivo: o bloco do fluxo chama isto em TODO atendimento real — campo ausente no resultado não
  // pode derrubar a resposta ao lead.
  const textoDoMotor = typeof r.text === 'string' ? r.text : '';
  const saida = (r.structured ?? {}) as Record<string, unknown>;
  const rota = opts.rota !== undefined ? opts.rota : typeof saida.rota === 'string' ? saida.rota : textoDoMotor ? 'respondeu' : null;
  const resposta =
    opts.resposta !== undefined
      ? opts.resposta
      : typeof saida.mensagem_de_resposta === 'string' && saida.mensagem_de_resposta.trim()
        ? saida.mensagem_de_resposta.trim()
        : r.structured
          ? null
          : textoDoMotor.trim() || null;
  const uso = lerUsage(r.usage as UsageBruto);
  return {
    lead: typeof lead === 'string' ? lead : '',
    resposta,
    rota,
    intencao: typeof saida.intencao === 'string' ? saida.intencao : null,
    motivo_transferencia:
      rota === 'humano'
        ? typeof saida.motivo_transferencia === 'string' && saida.motivo_transferencia
          ? saida.motivo_transferencia
          : (r.motivoInternoDeTransferencia ?? r.motivoTransferencia ?? null)
        : null,
    motivo_encerramento:
      rota === 'encerrou' && typeof saida.motivo_encerramento === 'string' && saida.motivo_encerramento ? saida.motivo_encerramento : null,
    resumo: typeof saida.resumo === 'string' ? saida.resumo : null,
    toolCalls: (r.execucoesDeFerramentas ?? []).map((e) => ({
      nome: e.nome,
      argumentos: e.argumentos ?? {},
      resultadoResumo: resumirResultado(e.resultado),
    })),
    efeitos: r.efeitos ?? {},
    tokens: uso.tokens,
    custoUsd: uso.custoUsd,
    checagemDeSaida: r.checagemDeSaida ?? null,
    checagemDaDecisao: r.checagemDaDecisao ?? null,
    verificador: r.verificador ?? [],
    ...(r.verificador?.length && r.tentativas?.length ? { tentativas: r.tentativas } : {}),
    estado: r.estado ?? null,
    ...(r.motivoTransferencia ? { motivoTransferencia: r.motivoTransferencia, erroDoModelo: r.erroDoModelo } : {}),
  };
}

/** Para o bloco do fluxo: o registro do turno nunca derruba o atendimento — falhou, fica sem `turno`. */
export function montarTurnoSeguro(lead: string, r: unknown, opts: { resposta?: string | null; rota?: string | null } = {}): TurnoDoRelatorio | undefined {
  try {
    return montarTurno(lead, r as ResultadoDoMotor, opts);
  } catch {
    return undefined;
  }
}
