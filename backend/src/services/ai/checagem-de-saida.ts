/**
 * CHECAGEM DE SAÍDA — o texto que o agente escreveu, conferido ANTES de ir ao lead.
 *
 * O prompt pede; isto confere. Uma regra escrita no prompt segura um modelo e
 * não segura outro (medição do kit, 02/12: "sem compromisso" em 2 de 348
 * execuções do gpt-4.1, com o spec apresentando a avaliação como consulta
 * paga). Aqui a resposta pronta é lida por código e, se quebra uma regra, volta
 * ao modelo UMA vez com a frase que diz o que mudar.
 *
 * Hoje há uma regra só — `termo_vetado`, ligada pelo campo `regras.nuncaDizer`
 * do spec. O formato (`conferirSaida` devolve a regra e a devolução) é o lugar
 * onde outras checagens de saída entram.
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

export type RegraDeSaida = 'termo_vetado';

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
