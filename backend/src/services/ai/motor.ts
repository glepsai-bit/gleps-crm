/**
 * E1.4 — qual motor de chamada ao modelo vale (Chat Completions ou API Responses).
 *
 * Módulo neutro (sem prisma/provider): a validação do provisionamento, o chat.ts e o simulador
 * perguntam a MESMA função, então "o que o provisionamento aceita" e "o que a conversa executa"
 * não divergem.
 *
 * Ordem: override explícito (agente/chamada) > o MODELO pede Responses (a tabela marca
 * `raciocinioComFerramentas: 'responses'` — gpt-5.4-*, gpt-6*: só ali o modelo raciocina com
 * ferramentas, então vai pra Responses sozinho, sem flag nem conta) > lista de contas
 * `IA_MOTOR_CONTAS` > `IA_MOTOR` global > 'chat'. Só OpenAI tem Responses; Anthropic é sempre
 * 'chat' (o roteamento em chat.ts ignora a flag para ela).
 */

export type MotorDeChamada = 'chat' | 'responses';

function lerMotor(valor: string | undefined): MotorDeChamada | null {
  const v = valor?.trim().toLowerCase();
  return v === 'responses' || v === 'chat' ? v : null;
}

export function motorEfetivo(
  p: {
    accountId?: string | null;
    motor?: MotorDeChamada | string | null;
    /** Da tabela de capacidades do modelo da chamada. 'responses' = o modelo só rende inteiro lá. */
    raciocinioComFerramentas?: string | null;
  } = {}
): MotorDeChamada {
  const explicito = lerMotor(p.motor ?? undefined);
  if (explicito) return explicito;
  if (p.raciocinioComFerramentas === 'responses') return 'responses';
  if (p.accountId) {
    const contas = (process.env.IA_MOTOR_CONTAS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (contas.includes(p.accountId)) return 'responses';
  }
  return lerMotor(process.env.IA_MOTOR) ?? 'chat';
}
