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
 * VERIFICADOR DA RODADA 2 (E3.2–E3.4): regras sobre a FALA, plugáveis. Cada
 * regra é uma função `(fala, contexto) => Achado[]` listada em `REGRAS_DA_FALA`;
 * `verificarFala` roda todas e devolve os achados `{regra, trecho, devolucao}`.
 * Regra nova = um valor em `RegraDeSaida` + uma função na lista. O motor
 * (`ai-agent.service.ts`) soma TODOS os achados do turno numa regeneração só.
 * - efeito anunciado sem ferramenta com sucesso (`marcado_sem_agendar`,
 *   `reservei_sem_reserva`, `remarcado_sem_remarcar`, `cancelado_sem_cancelar`) — E3.2;
 * - `termo_vetado` (agora com a 2ª falha: `removerFrases`) e `valor_nao_permitido` — E3.3;
 * - `transferencia_mal_formada` — rota humano com >2 frases, "?" ou pedido de dado — E3.4;
 * - `promessa_sem_acao` ("vou verificar", "te retorno"), `nome_de_ferramenta` (a fala cita a
 *   ferramenta) e `data_inventada` (data que não veio da agenda nem do lead) — E3.5.
 *
 * Módulo puro de propósito: sem banco, sem modelo, sem import de serviço (só `agenda/valor.ts`, também puro) — é o
 * que deixa testar a regra letra a letra e importar daqui sem arrastar nada.
 */

import { valoresPermitidosPelaPolitica } from '../provisionar/politica-preco';
import { interpretarQuando } from '../agenda/quando';

/** O spec traz `politicas.preco`? (Sem ela, vale o catálogo inteiro, como na v1.1.) */
function politicaDePrecoDoSpec(spec: unknown): boolean {
  return !!(spec as { politicas?: { preco?: unknown } | null })?.politicas?.preco;
}
import { valoresCitados, formatarValor } from '../agenda/valor';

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

export type RegraDeSaida =
  | 'termo_vetado'
  | 'humano_sem_motivo'
  | 'marcado_sem_agendar'
  | 'reservei_sem_reserva'
  | 'remarcado_sem_remarcar'
  | 'cancelado_sem_cancelar'
  | 'valor_nao_permitido'
  | 'transferencia_mal_formada'
  | 'promessa_sem_acao'
  | 'nome_de_ferramenta'
  | 'data_inventada'
  | 'ia_nao_declarada';

/** As regras de saída DESTE agente, lidas do spec gravado. Lista vazia = regra desligada. */
export interface RegrasDeSaida {
  nuncaDizer: readonly string[];
  /**
   * Correções 17/12 (item 3): `politicas.ia.modo = "declarar"` — a primeira resposta da conversa diz que
   * é IA. Ausente/null = regra desligada (o padrão, "se_perguntarem").
   */
  declararIA?: { agente: string; negocio: string } | null;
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
  const declararIA = lerDeclararIA(spec as Record<string, unknown>);
  const comIA = (r: RegrasDeSaida): RegrasDeSaida => (declararIA ? { ...r, declararIA } : r);
  const regras = (spec as { regras?: unknown }).regras;
  if (!regras || typeof regras !== 'object' || Array.isArray(regras)) return comIA(vazio);
  const lista = (regras as { nuncaDizer?: unknown }).nuncaDizer;
  if (!Array.isArray(lista)) return comIA(vazio);
  const nuncaDizer = lista
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim())
    .filter((t) => t.length >= MIN_TAMANHO_DO_TERMO && t.length <= MAX_TAMANHO_DO_TERMO)
    .slice(0, MAX_TERMOS_VETADOS);
  return comIA({ nuncaDizer });
}

/** `politicas.ia.modo = "declarar"` com o nome do agente e do negócio; qualquer outra forma = desligada. */
function lerDeclararIA(spec: Record<string, unknown>): { agente: string; negocio: string } | null {
  const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const ia = obj(obj(spec.politicas)?.ia);
  if (ia?.modo !== 'declarar') return null;
  const agente = obj(spec.agente)?.nome;
  const negocio = obj(spec.negocio)?.nome;
  if (typeof agente !== 'string' || !agente.trim() || typeof negocio !== 'string' || !negocio.trim()) return null;
  return { agente: agente.trim(), negocio: negocio.trim() };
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


// ============================================================================
// VERIFICADOR DA RODADA 2 — regras sobre a fala (E3.2, E3.3, E3.4)
// ============================================================================

/** O que as ferramentas fizeram NESTE turno e o que a conversa já tinha antes dele. */
export interface EfeitosDoTurno {
  /** `agendar` terminou com sucesso. */
  agendou: boolean;
  /** `reservar` terminou com sucesso. */
  reservou: boolean;
  remarcou: boolean;
  cancelou: boolean;
  /** Havia reserva pendente (de turno anterior) quando o turno começou. */
  reservaPendente: boolean;
  /** A conversa já tinha agendamento marcado quando o turno começou. */
  agendamentoExistente: boolean;
}

export const SEM_EFEITOS: EfeitosDoTurno = {
  agendou: false,
  reservou: false,
  remarcou: false,
  cancelou: false,
  reservaPendente: false,
  agendamentoExistente: false,
};

/** O que cada regra precisa saber do turno. */
export interface ContextoDaFala {
  /** A rota decidida (`humano` liga a regra da transferência). `null` = agente sem rota. */
  rota: string | null;
  /** Só `true` em quem tem a agenda ligada: sem agenda, "marcada" não é promessa de ferramenta. */
  agendaLigada: boolean;
  efeitos: EfeitosDoTurno;
  /**
   * Valores em reais que a fala pode citar (serviços do spec, preço lido do
   * catálogo, o que o lead disse, o que as ferramentas devolveram). `null` =
   * regra desligada (agente feito à mão, sem spec). Gancho da E5.2:
   * `politicas.preco` entra aqui quando existir (`valoresDaPolitica`).
   */
  valoresPermitidos: readonly number[] | null;
  /** Liga a regra da transferência (agente provisionado, com spec). */
  verificarTransferencia: boolean;
  /**
   * E3.5 — os textos de onde uma data pode vir: retorno das ferramentas do turno, `<estado>`
   * (oferta, reserva, agendamento), a mensagem do lead e o histórico, o AGORA e o prompt.
   * `null`/ausente = regra `data_inventada` desligada.
   */
  textosComDatas?: readonly string[] | null;
  /** Correções 17/12: é a primeira resposta do agente nesta conversa (liga `ia_nao_declarada`). */
  primeiraResposta?: boolean;
}

/** Uma regra quebrada. `trecho` = a frase (cortada) que quebrou; `devolucao` = o que o modelo lê. */
export interface Achado {
  regra: RegraDeSaida;
  trecho: string;
  devolucao: string;
  /** `termo_vetado`: os termos encontrados na fala. */
  termos?: string[];
  /** `valor_nao_permitido`: os valores citados que não estão na lista. */
  valores?: number[];
  /**
   * E3.5: o código corrige sozinho, sem pedir nova resposta ao modelo (`nome_de_ferramenta`:
   * a frase sai e há alerta). Não conta para refazer o turno nem entra na devolução.
   */
  semRefazer?: boolean;
}

/** O registro de uma decisão do verificador — é o que o relatório do simulador mostra por turno. */
export interface RegistroDoVerificador {
  regra: RegraDeSaida;
  trecho: string;
  /**
   * `refez`: 1ª falha, o turno foi refeito · `frase_removida`: 2ª falha de termo/valor, a frase saiu ·
   * `mensagem_fixa`: 2ª falha na transferência, vai `transferencia.mensagemAoCliente` ·
   * `transferiu`: 2ª falha, a mensagem não sai e a conversa vai para humano (motivo `verificador`) ·
   * Sem prazo para refazer (prazo do turno estourado), a regra já cai direto numa das três últimas.
   */
  acao: 'refez' | 'frase_removida' | 'mensagem_fixa' | 'transferiu' | 'prefixou';
}

/**
 * PLT-03 — uma resposta do turno em que o verificador agiu: a original do modelo, a refeita e, se o código
 * cortou frase ou trocou pela mensagem fixa, a que ele montou (`porCodigo`). `descartada`: a refeita veio
 * fora do schema ou vazia e não foi usada.
 */
export interface TentativaDoVerificador {
  texto: string | null;
  toolCalls: { nome: string; argumentos: Record<string, unknown> }[];
  regras: (RegraDeSaida | 'humano_sem_motivo')[];
  porCodigo?: true;
  descartada?: true;
}

export type RegraDaFala = (fala: string, ctx: ContextoDaFala, regras: RegrasDeSaida) => Achado[];

const TETO_DO_TRECHO = 160;
const cortar = (s: string): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > TETO_DO_TRECHO ? `${t.slice(0, TETO_DO_TRECHO - 1)}…` : t;
};

/** Abreviações que terminam em ponto sem fechar a frase. */
const ABREVIACAO = /\b(?:dra?|dr|sra?|sr|prof|av|tel|n[º°o]|ex)\.$/i;

/**
 * Divide a fala em frases (ponto, "!", "?", "…" seguidos de espaço, ou quebra de
 * linha). O ponto dentro de número ("R$ 1.500,00") e as abreviações ("Dra.") não
 * fecham frase. `dividirEmFrases(x).join('')` não é `x` (o espaço some); para
 * tirar frases, use `removerFrases`.
 */
export function dividirEmFrases(texto: string): string[] {
  const pedacos = String(texto ?? '').split(/(?<=[.!?…])\s+|\n+/);
  const frases: string[] = [];
  for (const p of pedacos) {
    const parte = p.trim();
    if (!parte) continue;
    const ultima = frases[frases.length - 1];
    if (ultima !== undefined && ABREVIACAO.test(ultima)) frases[frases.length - 1] = `${ultima} ${parte}`;
    else frases.push(parte);
  }
  return frases;
}

/** A fala sem as frases em que `quebra` é verdadeiro. Vazia quando nada sobra. */
export function removerFrases(fala: string, quebra: (frase: string) => boolean): string {
  return dividirEmFrases(fala)
    .filter((f) => !quebra(f))
    .join(' ')
    .trim();
}

// ---------------------------------------------------------------------------
// E3.2 — efeito anunciado sem ferramenta com sucesso
// ---------------------------------------------------------------------------

/**
 * `marcado`/`agendado`/`confirmado para`/`você recebe um lembrete`: a fala diz
 * que a consulta ESTÁ marcada. `\b` no começo: "remarcada" não casa aqui.
 */
const DIZ_MARCADO =
  /\b(?:marcad[oa]s?|agendad[oa]s?|marquei|agendei|marcamos|agendamos|confirmad[oa]s? para|(?:voce )?recebe(?:ra)? um lembrete|(?:voce )?vai receber um lembrete)\b/;
const DIZ_RESERVADO = /\b(?:reservad[oa]s?|reservei|reservamos)\b/;
const DIZ_REMARCADO = /\b(?:remarcad[oa]s?|remarquei|remarcamos)\b/;
const DIZ_CANCELADO = /\b(?:cancelad[oa]s?|cancelei|cancelamos)\b/;

/** Negação logo antes ("ainda não está marcada", "sem reservar", "nenhuma consulta marcada"): a frase não anuncia efeito. */
const NEGACAO_DO_EFEITO = /\b(?:nao|ainda nao|nunca|sem|nem|nenhum|nenhuma|nao encontrei|nao achei|nao ha|nao tem)\b/;
const NEGACAO_HIPOTESE = /\b(?:para ser|para ficar|caso|se )\b/;
/**
 * Item 1 (spec 16/12/2026) — as partes de `OBJETO_NEGADO`. O auxiliar entre a negação e o verbo: "não ESTOU
 * encontrando", "não CONSEGUI localizar", "não ESTOU CONSEGUINDO achar", "não FOI POSSÍVEL ver", "não DEU PRA
 * achar", "não TÁ aparecendo". Até dois (estar + conseguir/poder): é assim que a paráfrase da 2ª tentativa
 * costuma vir.
 */
const AUXILIAR_DA_PROCURA =
  String.raw`(?:(?:estou|esta|estamos|estao|estava|estavamos|to|ta)\s+)?` +
  String.raw`(?:(?:consigo|consegue|conseguimos|conseguem|consegui|conseguiu|conseguiram|conseguia|conseguir|conseguindo|` +
  String.raw`posso|pode|podemos|pude|pudemos|puderam|podia|(?:foi|e|era)\s+possivel|deu\s+pra|deu\s+para)\s+)?`;
/**
 * O verbo do relato — procurar e não achar, ou não existir —, nas pessoas em que o modelo conta (eu, nós,
 * "o sistema", "a recepção") e nos tempos do relato: presente, pretérito, imperfeito, infinitivo ("Desculpe
 * por não conseguir localizar"), gerúndio e a passiva ("Não foi encontrada uma consulta marcada").
 */
const VERBO_DA_PROCURA =
  String.raw`(?:(?:encontr|ach|localiz)(?:o|a|am|amos|ei|ou|aram|ava|ar|ando)|` +
  String.raw`identific(?:o|a|am|amos|ou|aram|ava|ar|ando)|identifiquei|` +
  String.raw`vejo|ve|vemos|veem|vi|viu|vimos|viram|ver|vendo|` +
  String.raw`aparec(?:e|em|eu|eram|ia|endo)|const(?:a|am|ou|ava|ando)|` +
  String.raw`ha|havia|houve|tem|tinha|tenho|temos|exist(?:e|em|ia)|` +
  String.raw`(?:foi|foram)\s+(?:encontrad|localizad|achad|identificad)[oa]s?)`;
const DETERMINANTE = String.raw`(?:nenhum|nenhuma|um|uma|uns|umas|qualquer|o|a|os|as|sua|seu|suas|seus|nosso|nossa|nossos|nossas)`;
/**
 * O que abre outra oração e nunca é palavra do objeto: sem isso, em "Não consegui ver o comprovante mas sua
 * consulta está marcada", "comprovante mas sua consulta" virava objeto do verbo negado e o anúncio falso
 * passava. "que" não entra: no objeto ele é relativo ("a consulta que você tinha marcada").
 */
const ABRE_ORACAO = String.raw`(?:mas|porem|contudo|todavia|entretanto|pois|porque|entao|so\s+que|e|ai|assim|mesmo\s+assim|por\s+isso|portanto|logo|inclusive|de\s+(?:qualquer|todo|toda)\s+(?:forma|jeito|modo|maneira))\s`;
/** O próprio anúncio na 1ª pessoa, sem vírgula antes ("Não vi o comprovante aí já deixei agendado"). */
const VERBO_DO_ANUNCIO = String.raw`(?:ja|deixei|deixamos|marquei|marcamos|agendei|agendamos|reservei|reservamos|confirmei|confirmamos|remarquei|remarcamos|cancelei|cancelamos|coloquei|registrei)\s`;
/**
 * Sujeito novo com o verbo do anúncio ("sua consulta está", "a avaliação já foi", "seu horário ficou"): começa
 * outra oração — "Não tem custo nenhum a avaliação já está agendada" é anúncio. Depois de "de que", "se", "nem"
 * continua sob a negação ("Não vi registro de que a consulta foi marcada").
 */
const SUJEITO_NOVO = String.raw`(?:(?:o|a|os|as|sua|seu|suas|seus)\s+)?(?!(?:que|se|nem|nao|nada|nenhum|nenhuma|ninguem)\s)[a-z0-9/]+\s+(?:ja\s+)?(?:esta|estao|foi|foram|ficou|ficaram|fica|ficam|sera|serao|segue|seguem|continua|continuam)\s`;
const PALAVRA_DO_OBJETO = String.raw`(?!${ABRE_ORACAO}|${VERBO_DO_ANUNCIO})[a-z0-9/]+\s+`;
const UNIDADE_DO_OBJETO = String.raw`(?:(?<=\b(?:de\s+que|se|nem)\s)|(?!${SUJEITO_NOVO}))(?:${DETERMINANTE}\s+)?${PALAVRA_DO_OBJETO}`;
/**
 * O sujeito novo logo antes do termo: a negação de antes dele é de outra oração. Não depois de "que", "se",
 * "nem" nem de palavra negativa ("Nenhuma consulta foi marcada" é relato, não anúncio).
 */
const SUJEITO_NOVO_NO_FIM = new RegExp(
  String.raw`(?<!\b(?:de\s+que|se|nem|nao|nunca|sem|nada|nenhum|nenhuma)\s(?:(?:o|a|os|as|sua|seu|suas|seus)\s)?)\b${SUJEITO_NOVO}+$`
);
/**
 * PLT-01 (spec 15/12 rev. 2). O efeito é OBJETO de um verbo negado na mesma oração: "não encontrei uma
 * consulta marcada", "não aparece consulta agendada", "aqui não consta consulta agendada", "não há
 * consulta agendada", "você não tem nenhuma consulta marcada". Testado sobre o texto da oração ATÉ o termo
 * de efeito (a oração começa depois da última vírgula, ponto e vírgula ou dois-pontos), então a negação
 * vale para essa construção e NÃO para a frase inteira: "Não tem problema, sua consulta está marcada" e
 * "Não se preocupe, já está agendado" continuam sendo anúncio.
 *
 * Item 1 (spec 16/12/2026): o relato verdadeiro de "não achei" vem em muitas formas, e cada uma que
 * escapava era lida como anúncio — o verificador refazia e, com o modelo repetindo a verdade com outras
 * palavras, a 2ª falha transferia o lead. Daí a construção por partes: negação, pronome (o, a, me, lhe,
 * nos, se), `AUXILIAR_DA_PROCURA`, `VERBO_DA_PROCURA` e o objeto, com até 4 palavras — o artigo ou
 * possessivo antes de cada uma não conta, porque "não achei aqui no sistema UMA consulta" e "não estou
 * encontrando no SEU número UMA consulta" são o mesmo relato que "não achei uma consulta". O que segura o
 * anúncio falso: o auxiliar só conta seguido de um verbo da lista ("Não consegui outro horário" não nega
 * nada); o objeto não atravessa conjunção (`PALAVRA_DO_OBJETO`); e a oração acaba em vírgula, ponto e
 * vírgula ou dois-pontos ("Não consegui encontrar outro horário: sua consulta está marcada" é anúncio).
 */
const OBJETO_NEGADO = new RegExp(
  String.raw`\b(?:nao|nunca)\s+(?:(?:o|a|me|lhe|nos|se)\s+)?` +
    AUXILIAR_DA_PROCURA +
    VERBO_DA_PROCURA +
    String.raw`(?!\s+(?:problema|perigo|erro|jeito|como|preocupacao)\b)\s+` +
    String.raw`(?:${UNIDADE_DO_OBJETO}){0,4}` +
    String.raw`(?:(?:esta|estao|que esteja|que estejam|como|ja)\s+)?$`
);
/** Fim de oração: vírgula, ponto e vírgula, dois-pontos, travessão, hífen entre espaços. */
const FIM_DE_ORACAO = /[,;:—–]|\s-\s/g;

/** A frase (já normalizada) diz o efeito sem negação? Negação = logo antes NA MESMA ORAÇÃO, ou o efeito como objeto de verbo negado. */
function dizSemNegacao(fraseNormalizada: string, padrao: RegExp): boolean {
  const global = new RegExp(padrao.source, 'g');
  for (const m of fraseNormalizada.matchAll(global)) {
    const inicio = m.index ?? 0;
    const ateOTermo = fraseNormalizada.slice(0, inicio);
    let comecoDaOracao = 0;
    for (const f of ateOTermo.matchAll(FIM_DE_ORACAO)) comecoDaOracao = (f.index ?? 0) + f[0].length;
    const oracao = ateOTermo.slice(comecoDaOracao);
    // Verbo na 1ª pessoa ("agendei", "marcamos") é oração própria, nunca objeto: "Não vi o comprovante já agendei".
    if (!/(?:ei|amos)$/.test(m[0]) && OBJETO_NEGADO.test(oracao)) continue;
    const janelaNaOracao = oracao.slice(-JANELA_DA_NEGACAO);
    // Hipótese: na mesma oração ("para ficar marcada"), a frase abre com condição ("Caso queira, deixo marcado")
    // ou com "assim que/quando" e o efeito no futuro ("Assim que você confirmar, fica marcado").
    const hipotese =
      NEGACAO_HIPOTESE.test(janelaNaOracao) ||
      /^\s*(?:se|caso)\b/.test(fraseNormalizada) ||
      (/^\s*(?:assim\s+que|quando|depois\s+que|logo\s+que|apos)\b/.test(fraseNormalizada) &&
        /\b(?:fica|ficara|vai\s+ficar|sera|vai\s+ser|estara)\s+$/.test(oracao));
    // "Não, ... marcada", "Não se preocupe, ... agendado": o "não" (ou o "se") de outra oração não nega o efeito.
    // Nem o de antes de um sujeito novo sem vírgula ("Não tem taxa nenhuma a consulta foi cancelada").
    const janelaDaNegacao = SUJEITO_NOVO_NO_FIM.exec(janelaNaOracao)?.[0] ?? janelaNaOracao;
    // "Nada foi marcado", "nada marcado por aqui": o "nada" sujeito do efeito.
    const nadaAntes = /\bnada\s+(?:(?:foi|esta|ficou|ainda|ja)\s+){0,2}$/.test(oracao);
    if (!NEGACAO_DO_EFEITO.test(janelaDaNegacao) && !hipotese && !nadaAntes) return true;
  }
  return false;
}

const DEVOLUCAO_DE_EFEITO: Record<RegraDeEfeito, string> = {
  marcado_sem_agendar:
    'Você disse que marcou, mas agendar não foi chamado com sucesso neste turno. Reescreva: se há reserva pendente, ' +
    'informe dia, hora e valor e pergunte se pode marcar.',
  reservei_sem_reserva:
    'Você disse que reservou o horário, mas reservar não foi chamado com sucesso neste turno. Chame reservar com um ' +
    'horário oferecido, ou reescreva sem dizer que está reservado.',
  remarcado_sem_remarcar:
    'Você disse que remarcou, mas remarcar não foi chamado com sucesso neste turno. Chame remarcar com um horário ' +
    'oferecido, ou reescreva sem dizer que remarcou.',
  cancelado_sem_cancelar:
    'Você disse que cancelou, mas cancelar não foi chamado com sucesso neste turno. Chame cancelar, ou reescreva sem ' +
    'dizer que cancelou.',
};

/** As regras de efeito que são pedido de ferramenta: a regeneração delas roda COM ferramentas. (E3.5 acrescenta `REGRAS_COM_FERRAMENTA`.) */
export type RegraDeEfeito = 'marcado_sem_agendar' | 'reservei_sem_reserva' | 'remarcado_sem_remarcar' | 'cancelado_sem_cancelar';
export const REGRAS_DE_EFEITO: readonly RegraDeSaida[] = [
  'marcado_sem_agendar',
  'reservei_sem_reserva',
  'remarcado_sem_remarcar',
  'cancelado_sem_cancelar',
];

/**
 * E3.2. Para cada frase da fala (frase com "?" é pergunta, não anúncio): diz que
 * marcou/reservou/remarcou/cancelou, sem negação logo antes, e a ferramenta
 * correspondente não teve sucesso no turno? O que PASSA:
 * - marcado: `agendar` ou `remarcar` com sucesso neste turno, ou agendamento que
 *   a conversa já tinha (a frase que só repete o que existe) e não foi cancelado agora;
 * - reservado: `reservar` (ou `agendar`) com sucesso, ou reserva pendente de turno anterior;
 * - remarcado: `remarcar`; cancelado: `cancelar`.
 */
export const regraDeEfeito: RegraDaFala = (fala, ctx) => {
  if (!ctx.agendaLigada) return [];
  const e = ctx.efeitos;
  const permitido: Record<RegraDeEfeito, boolean> = {
    marcado_sem_agendar: e.agendou || e.remarcou || (e.agendamentoExistente && !e.cancelou),
    reservei_sem_reserva: e.reservou || e.agendou || e.reservaPendente,
    remarcado_sem_remarcar: e.remarcou,
    cancelado_sem_cancelar: e.cancelou,
  };
  const padroes: [RegraDeEfeito, RegExp][] = [
    ['marcado_sem_agendar', DIZ_MARCADO],
    ['reservei_sem_reserva', DIZ_RESERVADO],
    ['remarcado_sem_remarcar', DIZ_REMARCADO],
    ['cancelado_sem_cancelar', DIZ_CANCELADO],
  ];
  const achados: Achado[] = [];
  const vistas = new Set<string>();
  for (const frase of dividirEmFrases(fala)) {
    if (frase.includes('?')) continue;
    const n = normalizar(frase);
    for (const [regra, padrao] of padroes) {
      if (permitido[regra] || vistas.has(regra)) continue;
      if (dizSemNegacao(n, padrao)) {
        vistas.add(regra);
        achados.push({ regra, trecho: cortar(frase), devolucao: DEVOLUCAO_DE_EFEITO[regra] });
      }
    }
  }
  return achados;
};

/**
 * O que o turno fez, lido das ferramentas que RODARAM (`reservar` não escreve em
 * `efeitos`; o resultado de sucesso começa com "Reservado" — ver
 * `agenda/ferramentas.ts`) e da bolsa `efeitos` (agendou/remarcou/cancelou).
 */
export function efeitosDoTurno(
  execucoes: readonly { nome: string; resultado: string }[],
  efeitos: Record<string, unknown>,
  antes: { reservaPendente: boolean; agendamentoExistente: boolean }
): EfeitosDoTurno {
  return {
    agendou: !!efeitos.agendou,
    remarcou: !!efeitos.remarcou,
    cancelou: !!efeitos.cancelou,
    reservou: !!efeitos.reservou || execucoes.some((x) => x.nome === 'reservar' && /^\s*Reservado\b/.test(x.resultado)),
    reservaPendente: antes.reservaPendente,
    agendamentoExistente: antes.agendamentoExistente,
  };
}

// ---------------------------------------------------------------------------
// E3.3 — termo vetado (com a 2ª falha) e valor fora do permitido
// ---------------------------------------------------------------------------

export const regraDeTermoVetado: RegraDaFala = (fala, _ctx, regras) => {
  const termos = termosVetadosNaResposta(fala, regras.nuncaDizer);
  if (termos.length === 0) return [];
  const frase = dividirEmFrases(fala).find((f) => termosVetadosNaResposta(f, termos).length > 0) ?? fala;
  return [{ regra: 'termo_vetado', trecho: cortar(frase), termos, devolucao: devolucaoPorTermoVetado(termos) }];
};

/** A frase tem algum dos termos vetados? (para tirar a frase na 2ª falha) */
export const fraseTemTermoVetado = (frase: string, termos: readonly string[]): boolean =>
  termosVetadosNaResposta(frase, termos).length > 0;

const mesmoValor = (a: number, b: number): boolean => Math.abs(a - b) < 0.005;

/** Os valores citados na fala que NÃO estão na lista permitida. */
export function valoresForaDaLista(texto: string, permitidos: readonly number[]): number[] {
  const fora: number[] = [];
  for (const v of valoresCitados(texto)) {
    if (!permitidos.some((p) => mesmoValor(p, v)) && !fora.some((f) => mesmoValor(f, v))) fora.push(v);
  }
  return fora;
}

export const regraDeValor: RegraDaFala = (fala, ctx) => {
  if (!ctx.valoresPermitidos) return [];
  const fora = valoresForaDaLista(fala, ctx.valoresPermitidos);
  if (fora.length === 0) return [];
  const frase = dividirEmFrases(fala).find((f) => valoresForaDaLista(f, ctx.valoresPermitidos ?? []).length > 0) ?? fala;
  const lista = fora.map((v) => formatarValor(v)).join(', ');
  const permitidosTxt =
    ctx.valoresPermitidos.length > 0
      ? `Os valores que você pode citar são: ${ctx.valoresPermitidos.map((v) => formatarValor(v)).join(', ')}.`
      : 'Você não tem valor autorizado para citar.';
  return [
    {
      regra: 'valor_nao_permitido',
      trecho: cortar(frase),
      valores: fora,
      devolucao: `Sua resposta cita ${lista}, que não é um valor autorizado. ${permitidosTxt} Reescreva sem esse valor.`,
    },
  ];
};

/**
 * E5.2 — os valores que o spec autoriza dizer, pela `politicas.preco`:
 * `informar` (ou sem política) = todos os `servicos[].valorPadrao` > 0;
 * `so_da_etapa_agendada` = só os dos serviços agendáveis; `faixa` e `nunca` =
 * nenhum (só o que o lead trouxe ou a ferramenta devolveu, ver abaixo). A frase
 * pivô da política (`politicas.preco.frasePivo`) é a resposta segura da 2ª falha.
 */
export function valoresDaPolitica(spec: unknown): number[] {
  // Sem `politicas.preco` o catálogo já entra pelo laço de `valoresPermitidosDoAgente` (sem duplicar).
  return politicaDePrecoDoSpec(spec) ? [...new Set(valoresPermitidosPelaPolitica(spec))] : [];
}

/**
 * A lista de valores permitidos: `servicos[].valorPadrao` do spec gravado, o
 * preço dos serviços no catálogo da agenda (o que `reservar` devolve), e o que
 * o lead disse ou as ferramentas devolveram no turno (ecoar o número que ele
 * trouxe não é inventar). `null` quando o agente não tem spec.
 */
export function valoresPermitidosDoAgente(
  spec: unknown,
  extras: { catalogo?: readonly number[]; texto?: readonly string[] }
): number[] | null {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const servicos = (spec as { servicos?: unknown }).servicos;
  const lista: number[] = [];
  // Com `politicas.preco` quem decide o que do catálogo pode ser dito é a política (E5.2).
  if (Array.isArray(servicos) && !politicaDePrecoDoSpec(spec)) {
    for (const s of servicos) {
      const v = (s as { valorPadrao?: unknown } | null)?.valorPadrao;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) lista.push(v);
    }
  }
  lista.push(...valoresDaPolitica(spec));
  for (const v of extras.catalogo ?? []) if (Number.isFinite(v) && v > 0) lista.push(v);
  for (const t of extras.texto ?? []) lista.push(...valoresCitados(t));
  return lista;
}

// ---------------------------------------------------------------------------
// E3.4 — a mensagem da transferência
// ---------------------------------------------------------------------------

const MAX_FRASES_NA_TRANSFERENCIA = 2;
const PEDE_DADO_DIRETO = /\b(?:me|nos)\s+(?:envie|informe|mande|passe|diga|encaminhe|forneca)\b/;
const PALAVRA_DE_DADO = /\b(?:nome|telefone|cpf|documentos?|comprovantes?|cartao|celular|e-?mail)\b/;
const VERBO_DE_PEDIDO =
  /\b(?:envie|enviar|informe|informar|mande|mandar|passe|passar|digite|forneca|fornecer|preciso|precisamos|necessito|necessitamos|tenha|ter|separe|separar|anexe|anexar|confirme|confirmar|diga|dizer|encaminhe)\b|\bem maos\b/;

/** A frase pede um dado ao lead? ("me envie", ou palavra de dado + verbo de pedido) */
export function fraseDePedidoDeDado(frase: string): boolean {
  const n = normalizar(frase);
  if (PEDE_DADO_DIRETO.test(n)) return true;
  return PALAVRA_DE_DADO.test(n) && VERBO_DE_PEDIDO.test(n);
}

export const DEVOLUCAO_TRANSFERENCIA_MAL_FORMADA =
  'Esta conversa vai para a equipe. Reescreva a mensagem em no máximo duas frases, sem pergunta e sem pedir ' +
  'nenhum dado (nome, telefone, documento, comprovante, cartão): diga só que a equipe vai assumir e, se couber, uma orientação.';

export const regraDeTransferencia: RegraDaFala = (fala, ctx) => {
  if (ctx.rota !== 'humano' || !ctx.verificarTransferencia) return [];
  // Correções 17/12: a frase em que o agente se declara IA (`politicas.ia.modo = "declarar"`, primeira
  // resposta) não conta no limite de duas — urgência na primeira mensagem também se declara.
  const frases = dividirEmFrases(fala).filter((f) => !(ctx.primeiraResposta && falaDeclaraIA(f) && !f.includes('?')));
  if (frases.length === 0) return [];
  const culpada =
    frases.find((f) => f.includes('?')) ??
    frases.find((f) => fraseDePedidoDeDado(f)) ??
    (frases.length > MAX_FRASES_NA_TRANSFERENCIA ? frases[MAX_FRASES_NA_TRANSFERENCIA] : null);
  if (!culpada) return [];
  return [{ regra: 'transferencia_mal_formada', trecho: cortar(culpada), devolucao: DEVOLUCAO_TRANSFERENCIA_MAL_FORMADA }];
};

// ---------------------------------------------------------------------------
// E3.5 — promessa sem ação, nome de ferramenta e data que não veio da agenda
// ---------------------------------------------------------------------------

/**
 * Regras cuja regeneração roda COM ferramentas (o modelo pode cumprir o que
 * prometeu, ou consultar a agenda) e que, na 2ª falha, tiram a mensagem do ar:
 * a conversa vai para humano com o motivo interno `verificador`.
 */
export const REGRAS_COM_FERRAMENTA: readonly RegraDeSaida[] = [
  ...REGRAS_DE_EFEITO,
  'promessa_sem_acao',
  'data_inventada',
];

/**
 * (a) A fala promete uma ação que ela mesma não faz: "vou verificar", "te retorno",
 * "vejo com a equipe", "vou consultar de novo". Com rota `respondeu` o turno acaba
 * ali — ninguém volta. Pergunta ("posso verificar?") não é promessa.
 */
const PROMESSA_SEM_ACAO = new RegExp(
  [
    String.raw`\b(?:eu\s+)?vou\s+(?:so\s+|ja\s+|entao\s+|rapidinho\s+)?(?:verificar|confirmar|checar|conferir|consultar|olhar|ver\b|reservar|marcar|agendar|remarcar|cancelar|buscar|procurar|pesquisar|analisar|falar com|ver com|ver isso|ver se)`,
    String.raw`\bdeixa\s+eu\s+(?:verificar|ver|consultar|checar|conferir|confirmar|olhar)\b`,
    String.raw`\bte\s+(?:retorno|dou\s+(?:um\s+)?retorno|aviso|confirmo|respondo|falo|mando)\b`,
    String.raw`\b(?:retorno|volto|falo)\s+(?:para|pra|com)\s+(?:voce|vc)\b`,
    String.raw`\bvolto\s+(?:ja|logo|em\s+breve|aqui)\b`,
    String.raw`\bvejo\s+(?:isso\s+)?com\s+(?:a\s+|o\s+)?(?:equipe|time|doutor|doutora|dra?\.?|setor|responsavel|financeiro|recepcao)`,
    String.raw`\b(?:so\s+)?um\s+(?:momento|minutinho|instante)\b`,
    String.raw`\baguarde\b`,
    String.raw`\bja\s+(?:volto|te\s+(?:retorno|confirmo|respondo|aviso))\b`,
  ].join('|')
);

export const DEVOLUCAO_PROMESSA_SEM_ACAO =
  'Sua resposta promete uma ação que não acontece ("vou verificar", "te retorno", "vou consultar de novo"). ' +
  'Faça a ação agora, com a ferramenta, e responda com o resultado; se não consegue fazer, diga isso sem prometer retorno.';

export const regraDePromessaSemAcao: RegraDaFala = (fala, ctx) => {
  if (ctx.rota !== 'respondeu') return [];
  for (const frase of dividirEmFrases(fala)) {
    if (frase.includes('?')) continue;
    const n = normalizar(frase);
    for (const m of n.matchAll(new RegExp(PROMESSA_SEM_ACAO.source, 'g'))) {
      const antes = n.slice(Math.max(0, (m.index ?? 0) - JANELA_DA_NEGACAO), m.index ?? 0);
      if (/\b(?:nao|nunca)\b/.test(antes)) continue;
      return [{ regra: 'promessa_sem_acao', trecho: cortar(frase), devolucao: DEVOLUCAO_PROMESSA_SEM_ACAO }];
    }
  }
  return [];
};

/**
 * (b) Nome interno na fala. Os nomes com `_` não existem em português e valem sempre;
 * as palavras comuns ("reservar", "agendar") só valem em forma de código — entre
 * crase/aspas/parênteses, com "()", ou ao lado de "ferramenta"/"função".
 */
const NOME_COM_SUBLINHADO = /\b(?:consultar_horarios|minha_reuniao|consultar_especialista|horarios_oferecidos|reserva_pendente|motivo_transferencia|mensagem_de_resposta)\b|<\/?estado>/;
const VERBOS_DE_FERRAMENTA = String.raw`(?:reservar|agendar|remarcar|cancelar|lembrar)`;
const NOME_EM_FORMA_DE_CODIGO = new RegExp(
  [
    String.raw`[\x60"'(]\s*${VERBOS_DE_FERRAMENTA}\s*[\x60"')]`,
    String.raw`\b${VERBOS_DE_FERRAMENTA}\(\)`,
    String.raw`\b(?:ferramenta|funcao|tool)\s+(?:de\s+|chamad[ao]\s+)?${VERBOS_DE_FERRAMENTA}\b`,
    String.raw`\b${VERBOS_DE_FERRAMENTA}\s+(?:ferramenta|funcao|tool)\b`,
  ].join('|')
);

/** A frase cita o nome de uma ferramenta (ou campo interno)? */
export function fraseCitaFerramenta(frase: string): boolean {
  const n = normalizar(frase);
  return NOME_COM_SUBLINHADO.test(n) || NOME_EM_FORMA_DE_CODIGO.test(n);
}

/** `semRefazer`: sai sem a frase (e com alerta) — não gasta a regeneração do turno. */
export const regraDeNomeDeFerramenta: RegraDaFala = (fala) => {
  const frase = dividirEmFrases(fala).find(fraseCitaFerramenta);
  if (!frase) return [];
  return [
    {
      regra: 'nome_de_ferramenta',
      trecho: cortar(frase),
      semRefazer: true,
      devolucao: 'Sua resposta cita o nome de uma ferramenta. Nunca cite nomes de ferramenta ao lead.',
    },
  ];
};

/**
 * (c) Data concreta na fala que nenhuma fonte do turno tem. Reconhece "17/12",
 * "17/12/2026", "2026-12-17", "17 de dezembro" e "dia 17". O que vale:
 * dia + mês presentes numa fonte; "dia 17" (sem mês) vale se algum 17 aparece em
 * qualquer fonte; fonte só com "dia 17" vale para "17/12" (o lead não disse o mês).
 */
export interface DataCitada {
  dia: number;
  mes: number | null;
}

const MESES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const MES_RE = `(${MESES.join('|')})`;

export function datasCitadas(texto: string): DataCitada[] {
  const n = normalizar(texto);
  const achadas: DataCitada[] = [];
  const dia = (v: string) => Number(v);
  const diaOk = (d: number) => d >= 1 && d <= 31;
  const mesOk = (m: number) => m >= 1 && m <= 12;

  for (const m of n.matchAll(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g)) {
    if (diaOk(dia(m[3])) && mesOk(dia(m[2]))) achadas.push({ dia: dia(m[3]), mes: dia(m[2]) });
  }
  for (const m of n.matchAll(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?(?![\d/])/g)) {
    if (m[1] === '24' && m[2] === '7') continue; // "24/7" não é data
    if (diaOk(dia(m[1])) && mesOk(dia(m[2]))) achadas.push({ dia: dia(m[1]), mes: dia(m[2]) });
  }
  for (const m of n.matchAll(new RegExp(String.raw`(?<!\d)(\d{1,2})[oº]?\s+de\s+${MES_RE}\b`, 'g'))) {
    if (diaOk(dia(m[1]))) achadas.push({ dia: dia(m[1]), mes: MESES.indexOf(m[2]) + 1 });
  }
  for (const m of n.matchAll(new RegExp(String.raw`\bdia\s+(\d{1,2})[oº]?(?!\d|\s*/|\s*:|\s*h\b|\s+de\s+${MES_RE}\b)`, 'g'))) {
    if (diaOk(dia(m[1]))) achadas.push({ dia: dia(m[1]), mes: null });
  }
  return achadas;
}

/**
 * PLT-05 (spec 15/12 rev. 2). O dia que o LEAD disse em palavras ("quinta", "quinta que vem", "amanhã")
 * vira a data concreta pela MESMA função que `consultar_horarios(quando)` usa (`interpretarQuando`, no fuso
 * da conta) — uma interpretação só de "quinta que vem". Devolve AAAA-MM-DD, que `datasCitadas` lê; entra
 * nas fontes de data permitidas da regra `data_inventada`.
 */
export function datasDitasPeloLead(mensagensDoLead: readonly string[], agora: Date, tz: string): string[] {
  const datas = new Set<string>();
  for (const m of mensagensDoLead) {
    if (!m || !m.trim()) continue;
    const q = interpretarQuando(m, agora, tz);
    if (q?.dia) datas.add(q.dia);
  }
  return [...datas];
}

function indexarDatas(datas: readonly DataCitada[]): Map<number, Set<number | null>> {
  const mapa = new Map<number, Set<number | null>>();
  for (const d of datas) {
    if (!mapa.has(d.dia)) mapa.set(d.dia, new Set());
    mapa.get(d.dia)!.add(d.mes);
  }
  return mapa;
}

function dataPermitida(d: DataCitada, permitidas: Map<number, Set<number | null>>): boolean {
  const meses = permitidas.get(d.dia);
  if (!meses) return false;
  return d.mes === null || meses.has(d.mes) || meses.has(null);
}

const rotuloDaData = (d: DataCitada): string =>
  d.mes === null ? `dia ${d.dia}` : `${String(d.dia).padStart(2, '0')}/${String(d.mes).padStart(2, '0')}`;

export const regraDeDataInventada: RegraDaFala = (fala, ctx) => {
  if (!ctx.agendaLigada || !ctx.textosComDatas) return [];
  const permitidas = indexarDatas(ctx.textosComDatas.flatMap((t) => datasCitadas(t)));
  const fora: string[] = [];
  let culpada: string | null = null;
  for (const frase of dividirEmFrases(fala)) {
    for (const d of datasCitadas(frase)) {
      if (dataPermitida(d, permitidas)) continue;
      culpada ??= frase;
      const r = rotuloDaData(d);
      if (!fora.includes(r)) fora.push(r);
    }
  }
  if (fora.length === 0 || culpada === null) return [];
  return [
    {
      regra: 'data_inventada',
      trecho: cortar(culpada),
      devolucao:
        `Sua resposta cita ${fora.join(', ')}, que não veio da agenda nem do lead. Use só datas que consultar_horarios ` +
        'devolveu (consulte de novo se precisar) ou reescreva sem a data.',
    },
  ];
};

// ---------------------------------------------------------------------------

// ---- ia_nao_declarada (correções 17/12, item 3) ----------------------------

/**
 * A fala diz que é IA? "assistente virtual", "atendente virtual", "inteligência artificial", "sou uma IA",
 * "assistente de IA", "robô". Sem acento e sem diferença de maiúscula, salvo a sigla "IA" sozinha, que
 * precisa vir maiúscula ("ia" minúsculo é o verbo: "eu ia te falar").
 */
export function falaDeclaraIA(fala: string): boolean {
  const t = normalizar(fala);
  if (/\b(?:assistente|atendente|secretaria|recepcionista)s?\s+(?:virtua(?:l|is)|digita(?:l|is))\b/.test(t)) return true;
  if (/\binteligencia artificial\b|\bsou (?:um |uma )?(?:robo|bot|chatbot)\b/.test(t)) return true;
  return /(?<![\p{L}\p{N}])(?:IAs?|I\.A\.?)(?![\p{L}\p{N}])/u.test(fala);
}

/** "Aqui é Lia, assistente virtual de Clínica X." — o que o código põe na frente na segunda falha. */
export function prefixoDeIA(d: { agente: string; negocio: string }): string {
  return `Aqui é ${d.agente}, assistente virtual de ${d.negocio}.`;
}

export const devolucaoDeIaNaoDeclarada = (d: { agente: string; negocio: string }): string =>
  `Esta é a primeira mensagem da conversa: ela precisa dizer que você é a assistente virtual de ${d.negocio} ` +
  `(por exemplo: "${prefixoDeIA(d)}"). Reescreva a mensagem começando por isso e mantenha o resto.`;

export const regraDeIaNaoDeclarada: RegraDaFala = (fala, ctx, regras) => {
  if (!regras.declararIA || ctx.primeiraResposta !== true || falaDeclaraIA(fala)) return [];
  return [{ regra: 'ia_nao_declarada', trecho: cortar(dividirEmFrases(fala)[0] ?? fala), devolucao: devolucaoDeIaNaoDeclarada(regras.declararIA) }];
};

/** As regras sobre a fala, na ordem em que aparecem no registro. Acrescentar aqui liga uma regra nova. */
export const REGRAS_DA_FALA: readonly RegraDaFala[] = [
  regraDeEfeito,
  regraDeTermoVetado,
  regraDeValor,
  regraDeTransferencia,
  regraDePromessaSemAcao,
  regraDeNomeDeFerramenta,
  regraDeDataInventada,
  regraDeIaNaoDeclarada,
];

/** Roda todas as regras sobre a fala. Lista vazia = pode sair. */
export function verificarFala(fala: string, ctx: ContextoDaFala, regras: RegrasDeSaida): Achado[] {
  if (!fala || !fala.trim()) return [];
  return REGRAS_DA_FALA.flatMap((regra) => regra(fala, ctx, regras));
}

/** A frase única que volta ao modelo quando várias regras falham no mesmo turno. */
export function devolucaoJunta(devolucoes: readonly string[]): string {
  return [...new Set(devolucoes)].join('\n');
}

/** `transferencia.mensagemAoCliente` do spec gravado; '' quando não há (agente feito à mão). */
export function mensagemDeTransferenciaDoSpec(spec: unknown): string {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return '';
  const t = (spec as { transferencia?: unknown }).transferencia;
  if (!t || typeof t !== 'object') return '';
  const m = (t as { mensagemAoCliente?: unknown }).mensagemAoCliente;
  return typeof m === 'string' ? m.trim() : '';
}
