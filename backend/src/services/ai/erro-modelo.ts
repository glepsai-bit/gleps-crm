/**
 * E1.5 — a chamada ao modelo falhou POR CAUSA DO MODELO?
 *
 * Módulo neutro (sem prisma, sem provider) de propósito: o ai-agent.service e
 * os testes que mockam `./chat` importam isto sem arrastar o resto.
 *
 * - `modelo_indisponivel`: 404 / "model not found" / "deprecated" / sem acesso
 *   ao modelo. Nada que o lead faça resolve; só trocar o modelo do agente.
 * - `erro_modelo`: 400 do provedor (parâmetro que o modelo recusa — ex.:
 *   `temperature` num modelo de raciocínio, `max_tokens` onde se exige
 *   `max_completion_tokens`). Também é configuração do agente, não do lead.
 *
 * Erro NOSSO (AppError: validação, schema fora do formato, agente
 * desativado) não entra: só o que veio do SDK do provedor, que carrega
 * `status` numérico. 401/429/5xx/rede continuam sendo erro comum — transferir
 * por instabilidade passageira seria pior que tentar de novo.
 */

export type MotivoDeErroDeModelo = 'modelo_indisponivel' | 'erro_modelo';

const TEXTO_DE_MODELO_AUSENTE =
  /model[^.]{0,80}(not found|does not exist|deprecated|decommission|no longer|not available|not supported)|(deprecated|decommission)[^.]{0,80}model|does not have access to model|model_not_found|unsupported model/i;

export function classificarErroDeModelo(err: unknown): MotivoDeErroDeModelo | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
  // AppError (nosso) usa `statusCode`; o SDK do provedor usa `status`.
  if (typeof e.statusCode === 'number' && typeof e.status !== 'number') return null;
  const status = typeof e.status === 'number' ? e.status : null;
  if (status === null) return null;

  const mensagem = typeof e.message === 'string' ? e.message : '';
  const codigo = typeof e.code === 'string' ? e.code : '';

  if (status === 404) return 'modelo_indisponivel';
  if ([400, 403].includes(status) && (codigo === 'model_not_found' || TEXTO_DE_MODELO_AUSENTE.test(mensagem))) {
    return 'modelo_indisponivel';
  }
  if (status === 400) return 'erro_modelo';
  return null;
}
