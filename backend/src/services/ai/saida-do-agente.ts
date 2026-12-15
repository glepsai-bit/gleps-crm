/**
 * SAÍDA DO AGENTE PROVISIONADO — os vocabulários fechados do schema (E3.1).
 *
 * Módulo puro (sem banco, sem modelo): o gerador do schema, o nó "Atender com
 * IA", o simulador e os testes leem as MESMAS listas daqui.
 *
 * Campos, na ordem do schema: intencao, rota, motivo_transferencia,
 * motivo_encerramento, mensagem_de_resposta, resumo. Quem só lê rota /
 * mensagem_de_resposta / resumo (agentes antigos, motor) segue funcionando.
 */

/** O que o lead quer neste turno. Serve ao alerta de transferência indevida e aos contadores. */
export const INTENCOES = ['agendar', 'duvida', 'preco', 'objecao', 'recusa', 'urgencia', 'saudacao', 'outro'] as const;
export type Intencao = (typeof INTENCOES)[number];

export const ROTAS = ['respondeu', 'humano', 'encerrou'] as const;

/** Por que a conversa foi encerrada. `null` fora da rota `encerrou`. */
export const MOTIVOS_DE_ENCERRAMENTO = ['pediu_parar', 'sem_interesse', 'concluido'] as const;
export type MotivoDeEncerramento = (typeof MOTIVOS_DE_ENCERRAMENTO)[number];

/** Motivo de transferência que não vem de uma chave de `regras.sempreTransferir`. */
export const MOTIVO_FORA_DO_ESCOPO = 'fora_do_escopo';

/**
 * Motivos que o MOTOR grava, nunca o modelo: não entram no enum do schema.
 * `verificador` = o modelo escolheu `humano` sem motivo duas vezes.
 */
export const MOTIVOS_INTERNOS_DE_TRANSFERENCIA = ['modelo_indisponivel', 'erro_modelo', 'verificador'] as const;

/** Intenções que, com rota `humano`, indicam transferência indevida (alerta; não bloqueia). */
export const INTENCOES_DE_TRANSFERENCIA_INDEVIDA: readonly string[] = ['agendar', 'duvida', 'preco', 'objecao'];

/**
 * As chaves do enum de `motivo_transferencia` a partir de `regras.sempreTransferir`.
 * Hoje o item é só texto, sem chave: `item_1`..`item_N`, na ordem do spec. Quando
 * o item ganhar chave (E5.1), é aqui que ela entra no lugar do `item_N`.
 */
export function chavesDeTransferencia(sempreTransferir: readonly unknown[]): string[] {
  return sempreTransferir.map((item, i) => {
    const chave = item && typeof item === 'object' ? (item as { chave?: unknown }).chave : null;
    return typeof chave === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(chave) ? chave : `item_${i + 1}`;
  });
}
