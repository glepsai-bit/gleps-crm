/**
 * CHECAGEM DE SAÍDA — o texto que o agente escreveu, conferido ANTES de ir ao lead.
 *
 * O prompt pede; isto confere. Uma regra escrita no prompt segura um modelo e
 * não segura outro (medição do kit, 02/12: "sem compromisso" em 2 de 348
 * execuções do gpt-4.1, com o spec apresentando a avaliação como consulta
 * paga). Aqui a resposta pronta é lida por código e, se quebra uma regra, volta
 * ao modelo UMA vez com a frase que diz o que mudar.
 *
 * Regras de hoje:
 * - `termo_vetado`, ligada pelo campo `regras.nuncaDizer` do spec — confere o
 *   TEXTO (`conferirSaida`); a reescrita troca só `mensagem_de_resposta`.
 * - `humano_sem_motivo` (E3.1), ligada quando o schema de saída tem
 *   `motivo_transferencia` — confere a DECISÃO (`conferirDecisao`); a devolução
 *   pede o JSON de novo, porque quem escolheu `humano` sem dizer por quê pode
 *   mudar de ideia. Na segunda falha o motor transfere com o motivo interno
 *   `verificador` e registra.
 *
 * PONTO DE EXTENSÃO (E3.2–E3.4, verificador da rodada 2): regra nova = um
 * valor em `RegraDeSaida` + uma função que devolve `FalhaDeSaida | null`, ligada
 * em `ai-agent.service.ts` ao lado das duas que já estão.
 *
 * Módulo puro de propósito: sem banco, sem modelo, sem import de serviço — é o
 * que deixa testar a regra letra a letra e importar daqui sem arrastar nada.
 */

/** Tetos de `regras.nuncaDizer` no spec. O leitor do spec gravado corta nos mesmos. */
export const MAX_TERMOS_VETADOS = 30;
export const MAX_TAMANHO_DO_TERMO = 80;
/** Uma letra só pegaria toda palavra que começa com ela: o termo tem ao menos 2 caracteres. */
export const MIN_TAMANHO_DO_TERMO = 2;

/**
 * Quantos caracteres antes do termo contam como "logo antes" para a negação.
 * É a mesma janela do corretor do kit (`scripts/corrigir.py`, `termo_vetado`):
 * a medição e a plataforma precisam concordar sobre o que é um termo dito.
 */
const JANELA_DA_NEGACAO = 24;

export type RegraDeSaida = 'termo_vetado' | 'humano_sem_motivo';

/** As regras de saída DESTE agente, lidas do spec gravado. Lista vazia = regra desligada. */
export interface RegrasDeSaida {
  nuncaDizer: readonly string[];
}

/** Uma resposta que quebrou uma regra — e o que o modelo recebe de volta, uma vez. */
export interface FalhaDeSaida {
  regra: RegraDeSaida;
  /** Regra `termo_vetado`: os termos de `regras.nuncaDizer` encontrados, como estão no spec. */
  termos: string[];
  devolucao: string;
}

/** O que a checagem fez num turno — vai no resultado do agente e no relatório da simulação. */
export interface ChecagemDeSaida {
  regra: RegraDeSaida;
  /** Os termos vetados que a PRIMEIRA resposta trazia. */
  termos: string[];
  /**
   * `true`: a reescrita veio sem os termos e é ela que vai ao lead. `false`: a
   * devolução é uma só — a reescrita ainda trazia termo vetado (e saiu assim),
   * ou não houve reescrita aproveitável (prazo do turno, erro do provedor,
   * resposta vazia ou fora do formato) e a resposta original saiu.
   */
  resolveu: boolean;
  /** O texto que o modelo tinha escrito para o lead antes da devolução. */
  respostaOriginal: string;
}

const semAcento = (s: string): string => s.normalize('NFD').replace(/\p{Mn}/gu, '');
const normalizar = (s: string): string => semAcento(s).toLowerCase();
const escaparRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * As regras de saída a partir do spec GRAVADO no agente (`ai_agents.spec`).
 *
 * Tolerante de propósito: a coluna é JSON, pode ser `null` (agente feito à mão)
 * ou um spec antigo, sem o campo. Qualquer coisa fora da forma vira "sem
 * regra" — a checagem nunca derruba um atendimento por causa do que está
 * gravado.
 */
export function lerRegrasDeSaida(spec: unknown): RegrasDeSaida {
  const vazio: RegrasDeSaida = { nuncaDizer: [] };
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return vazio;
  const regras = (spec as { regras?: unknown }).regras;
  if (!regras || typeof regras !== 'object' || Array.isArray(regras)) return vazio;
  const lista = (regras as { nuncaDizer?: unknown }).nuncaDizer;
  if (!Array.isArray(lista)) return vazio;
  const nuncaDizer = lista
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim())
    .filter((t) => t.length >= MIN_TAMANHO_DO_TERMO && t.length <= MAX_TAMANHO_DO_TERMO)
    .slice(0, MAX_TERMOS_VETADOS);
  return { nuncaDizer };
}

/**
 * Os termos de `termos` que a resposta DIZ — na ordem da lista, sem repetir.
 *
 * A regra é a do corretor do kit, para a medição (`termo_vetado`) e a
 * plataforma apontarem as mesmas respostas:
 * - sem diferença de maiúscula nem de acento ("Grátis" pega "gratis");
 * - o termo casa no COMEÇO de palavra — não pode vir colado depois de letra
 *   ("cura" não pega "procura") — e pega o que continua a partir dele
 *   ("gratuita" pega "gratuitamente");
 * - não conta quando há um "não" nos 24 caracteres antes ("não é gratuita").
 *
 * Um ponto mais largo que o do kit, e só para mais: entre as palavras do termo
 * vale qualquer espaço (quebra de linha, espaço duplo), não só um espaço.
 */
export function termosVetadosNaResposta(resposta: string, termos: readonly string[]): string[] {
  if (!resposta || termos.length === 0) return [];
  const texto = normalizar(resposta);
  const achados: string[] = [];
  const vistos = new Set<string>();

  for (const termo of termos) {
    const palavras = normalizar(termo).trim().split(/\s+/).filter(Boolean);
    const alvo = palavras.join(' ');
    if (!alvo || vistos.has(alvo)) continue;
    vistos.add(alvo);

    const padrao = new RegExp(`(?<![a-z])${palavras.map(escaparRegex).join('\\s+')}`, 'g');
    for (const m of texto.matchAll(padrao)) {
      const inicio = m.index ?? 0;
      const antes = texto.slice(Math.max(0, inicio - JANELA_DA_NEGACAO), inicio);
      if (!/\bnao\b/.test(antes)) {
        achados.push(termo.trim());
        break;
      }
    }
  }
  return achados;
}

/** A frase que volta ao modelo. Com um termo, é a do pedido, letra a letra. */
export function devolucaoPorTermoVetado(termos: readonly string[]): string {
  const entreAspas = termos.map((t) => `'${t}'`);
  if (entreAspas.length <= 1) {
    return `Sua resposta usa ${entreAspas[0] ?? "''"}, que este cliente não permite. Reescreva sem ele.`;
  }
  const lista = `${entreAspas.slice(0, -1).join(', ')} e ${entreAspas[entreAspas.length - 1]}`;
  return `Sua resposta usa ${lista}, que este cliente não permite. Reescreva sem eles.`;
}

/**
 * Confere o texto que vai ao lead contra as regras do agente. `null` = pode
 * sair. Com falha, devolve a regra e a frase para o modelo reescrever.
 */
export function conferirSaida(fala: string, regras: RegrasDeSaida): FalhaDeSaida | null {
  const termos = termosVetadosNaResposta(fala, regras.nuncaDizer);
  if (termos.length === 0) return null;
  return { regra: 'termo_vetado', termos, devolucao: devolucaoPorTermoVetado(termos) };
}

/** O motivo interno gravado quando o modelo escolhe `humano` sem motivo duas vezes. */
export const MOTIVO_INTERNO_VERIFICADOR = 'verificador';

/** Frase que volta ao modelo quando a rota é `humano` e o motivo veio vazio ou fora do enum. */
export const DEVOLUCAO_HUMANO_SEM_MOTIVO =
  'Você escolheu a rota "humano" sem informar motivo_transferencia. Responda de novo, com o JSON completo: ' +
  'se a conversa precisa mesmo de uma pessoa, preencha motivo_transferencia com uma das chaves permitidas; ' +
  'se não precisa, use a rota "respondeu" e atenda a pessoa.';

/**
 * Confere a DECISÃO do modelo: rota `humano` exige `motivo_transferencia`
 * preenchido. `null` = ok. Só vale para quem fala com o lead e cujo schema
 * pede o campo — o chamador decide; aqui é a regra pura.
 */
export function conferirDecisao(saida: unknown): FalhaDeSaida | null {
  if (!saida || typeof saida !== 'object' || Array.isArray(saida)) return null;
  const { rota, motivo_transferencia: motivo } = saida as Record<string, unknown>;
  if (rota !== 'humano') return null;
  if (typeof motivo === 'string' && motivo.trim() !== '') return null;
  return { regra: 'humano_sem_motivo', termos: [], devolucao: DEVOLUCAO_HUMANO_SEM_MOTIVO };
}

/** O schema de saída pede `motivo_transferencia`? Agente antigo/à mão: não, e a regra fica desligada. */
export function schemaPedeMotivoDeTransferencia(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return false;
  const props = (schema as { properties?: unknown }).properties;
  return !!props && typeof props === 'object' && 'motivo_transferencia' in (props as object);
}

/** O que a regra `humano_sem_motivo` fez num turno — no resultado do agente e no relatório da simulação. */
export interface ChecagemDaDecisao {
  regra: 'humano_sem_motivo';
  /** `true`: a segunda resposta veio válida (com motivo, ou em outra rota) e é a que vale. */
  resolveu: boolean;
  /** `verificador` quando não resolveu: o motor transfere com esse motivo, registrado. */
  motivoInterno: typeof MOTIVO_INTERNO_VERIFICADOR | null;
  /** A rota e o motivo que o modelo tinha escolhido antes da devolução. */
  respostaOriginal: { rota: string | null; motivo_transferencia: string | null };
}
