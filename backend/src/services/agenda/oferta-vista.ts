/**
 * ITEM 5 (spec da plataforma, 16/12/2026) — A OFERTA É O QUE O LEAD VIU.
 *
 * `consultar_horarios` grava a lista inteira DURANTE o turno: é o que faz `reservar(opcao=N)` valer no mesmo
 * turno. Depois da entrega, a plataforma lê o texto que o lead RECEBEU e decide o que fica (`ofertaQueFica`,
 * em oferta-do-turno.ts). Esta leitura tem três respostas:
 *
 * - `sem_horario`: o texto não mostra hora nenhuma da oferta ("O que você gostaria de melhorar no seu
 *   sorriso?") → volta a oferta de antes do turno (a regra da spec);
 * - `vistos`: dá para dizer com segurança QUAIS horários o lead viu → a oferta vira só eles, renumerados
 *   1..k na ordem da mensagem, para que "o primeiro" dele seja o primeiro que ele leu;
 * - `incerto`: o texto mostra hora, mas não dá para saber qual horário → fica a lista inteira da consulta,
 *   na ordem da ferramenta (o comportamento de antes da v1.7). É a SAÍDA SEGURA.
 *
 * Por que três e não uma lista: um `vistos` errado (dia trocado, horário que ele não viu, um pedaço da lista
 * quando ele viu mais) é o pior erro — o "a primeira" dele marcaria um horário que ele não escolheu. Um
 * `sem_horario` errado vem depois (ele viu horas e o agente as perde). Toda regra abaixo, na dúvida, cai em
 * `incerto`.
 *
 * Como lê:
 * 1. Horas com posição: "09:00", "9h", "9h30", "8h00min", "14:30hs", "às 14.", "às 8, 10 e 14h", "9 ou 10h",
 *    "9 e meia", "14 e 30", "13h e 30", "2 da tarde", "2 ou 3 da tarde", "meio-dia (e meia)". Data, preço,
 *    telefone, porcentagem, ordinal e contagem ("2 vagas", "qual prefere das 2?", "entre 10 e 30 minutos")
 *    não são hora. Hora por extenso ("às nove") ou com ponto ("às 8.30") não é lida — e por isso, quando
 *    aparece, a resposta é `incerto`.
 * 2. Não é oferta: hora de frase sobre funcionamento ("atendemos", "nosso horário"…), fim de faixa ("das 14h
 *    às 15h" oferece 14:00; faixa é na mesma linha e anda para frente, e "escolher entre 9h e 10h" são duas
 *    opções), duração ("dura 1 hora"), hora depois de "até / antes de / depois de / a partir de / após".
 *    Só "a partir das 14h" na mensagem = disponibilidade em aberto → `incerto`.
 * 3. Dias com posição: datas pelas mesmas regras do verificador de data (`datasCitadas`, que não dá posição;
 *    se as duas leituras divergem → `incerto`), dia da semana, hoje / amanhã / depois de amanhã.
 *    "A segunda (opção)" é ordinal, não segunda-feira ("para a segunda" é o dia); sem "a primeira" que
 *    confirme e com segunda-feira na oferta → `incerto`.
 * 4. Cada hora pega um dia pela ordem em que a mensagem escreve (dia antes das horas, ou hora antes do dia).
 *    Hora fora da oferta sem dia na própria oração ("Às 15h não tenho, mas…") não decide essa ordem.
 * 5. Profissional citado na frase (ou na linha) da hora restringe a ele.
 * 6. Cada hora vira os horários da oferta com aquela hora, aquele dia e aquele profissional.
 *
 * Módulo puro: sem banco, sem log, nunca lança — erro inesperado vira `incerto`.
 */

import { formatInTimeZone } from 'date-fns-tz';
import { datasCitadas } from '../ai/checagem-de-saida';
import type { HorarioDaOferta } from './oferta';

/** O que o texto entregue mostra da oferta do turno. Quem decide a oferta que fica é `ofertaQueFica`. */
export type LeituraDaMensagem =
  | { tipo: 'sem_horario' }
  | { tipo: 'incerto'; motivo: string }
  | { tipo: 'vistos'; horarios: HorarioDaOferta[] };

// ─── Texto ─────────────────────────────────────────────────────────────────────────────────────────────

/** A mesma normalização de `datasCitadas`: as datas que ela acha estão nas mesmas posições aqui. */
const normalizar = (s: string): string => s.normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase();

const hhmm = (minutos: number): string =>
  `${String(Math.floor(minutos / 60)).padStart(2, '0')}:${String(minutos % 60).padStart(2, '0')}`;

/** Um pedaço do texto normalizado: [ini, fim). */
interface Trecho {
  ini: number;
  fim: number;
}

/** Abreviações que terminam em ponto sem terminar a frase: "Dra. Ana" é uma frase só. */
const ABREVIACOES = new Set(['dr', 'dra', 'drs', 'dras', 'sr', 'sra', 'srs', 'sras', 'srta', 'prof', 'profa', 'profs', 'av', 'tel', 'obs', 'aprox', 'min']);

/** Frases: quebra de linha, ou . ! ? ; … seguidos de espaço (ou do fim). */
function frasesDe(t: string): Trecho[] {
  const frases: Trecho[] = [];
  let ini = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    let corta = c === '\n' || c === '\r';
    if (!corta && '.!?;…'.includes(c) && (i + 1 === t.length || /\s/.test(t[i + 1]))) {
      const palavra = c === '.' ? /(\p{L}+)$/u.exec(t.slice(Math.max(0, i - 6), i)) : null;
      corta = !(palavra && ABREVIACOES.has(palavra[1]));
    }
    if (corta) {
      frases.push({ ini, fim: i + 1 });
      ini = i + 1;
    }
  }
  if (ini < t.length) frases.push({ ini, fim: t.length });
  return frases;
}

function linhasDe(t: string): Trecho[] {
  const linhas: Trecho[] = [];
  let ini = 0;
  for (const m of t.matchAll(/\r?\n/g)) {
    linhas.push({ ini, fim: m.index! });
    ini = m.index! + m[0].length;
  }
  linhas.push({ ini, fim: t.length });
  return linhas;
}

const trechoDe = (trechos: readonly Trecho[], pos: number): Trecho =>
  trechos.find((f) => pos >= f.ini && pos < f.fim) ?? trechos[trechos.length - 1];

// ─── Horas ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * O que a hora é na mensagem. Só `oferta` pode virar horário visto; `qualificador` e `janela` são
 * disponibilidade em aberto ("a partir das 14h", "das 8h às 18h"); `fim_de_faixa` e `duracao` não dizem
 * horário nenhum.
 */
type Papel = 'oferta' | 'fim_de_faixa' | 'janela' | 'duracao' | 'qualificador';

interface HoraLida extends Trecho {
  /** Minutos do dia na leitura principal. */
  minutos: number;
  /**
   * Outras leituras possíveis: "às 2" pode ser 14:00; "8h e 10" pode ser 8h e 10h. Se a principal não está
   * na oferta e uma destas está, a mensagem é ambígua (`incerto`), não "hora fora da oferta".
   */
  outras: number[];
  papel: Papel;
  /** Fim de faixa escrita "entre X e Y" (sem verbo de escolha): pode ser faixa OU duas opções. */
  fimDeEntre?: boolean;
  /** Fim de faixa: a hora do começo dela ("das 14h às 16h"). */
  inicioDaFaixa?: HoraLida;
  /** Número solto lido como hora só porque abre uma lista com marca no fim ("9, 10 ou 11h"). */
  abreLista?: boolean;
  /** "entre X e Y" depois de verbo de escolha (lido como duas opções); `janela`: depois de "algo", "algum", "período". */
  entreDeEscolha?: { a: HoraLida; b: HoraLida; janela: boolean };
}

const UNIDADE_DE_HORA = /^\s?(?:h|hs|hrs?|horas?)(?![\p{L}\d])/u;
const MINUTOS_ESCRITOS = /^\s?min(?:utos)?(?![\p{L}\d])/u;
const PERIODO = /^\s+(?:da|de|a)\s+(manha|tarde|noite)(?![\p{L}\d])/u;
/** "as 3 opções", "das 2 vagas", "as 2 primeiras": contagem depois de "as", não hora. */
const CONTAGEM =
  /^\s+(?:opcao|opcoes|vagas?|alternativas?|datas?|horarios?|consultas?|sessao|sessoes|pessoas?|pacientes?|primeir|ultim|outr|unic|melhores|dias?\b|semanas?|meses|mes\b|anos?\b|vezes|parcelas?|minutos?|min\b|reais|x\b)/;

/** "às 9", "das 8", "pelas 10": o número que vem depois é hora do dia. "Qual das 2?" e "todas as 3" não. */
function depoisDeAs(antes: string): boolean {
  return (
    /\b(?:as|das|pelas)\s+$/.test(antes) &&
    !/\b(?:qual|quais|uma|nenhuma|alguma|cada\s+uma|todas|ambas|dessas|destas)\s+d?as\s+$/.test(antes)
  );
}

/**
 * "Qual você prefere das 2?", "Pode escolher entre as 2!": o número fecha a frase depois de um verbo de
 * escolha — é quantas opções, não 02:00 (que com 14:00 na oferta jogaria a mensagem em `incerto`). Com crase
 * no texto original ("Prefere às 2?") continua hora. `original`: o texto em NFC, nas mesmas posições, ou null.
 */
function contagemDeOpcoes(antes: string, depois: string, n: number, original: string | null, p: number): boolean {
  if (n < 2 || n > 5 || !/^\s*(?:[?!.]|$)/.test(depois)) return false;
  if (!/\b(?:prefer\w*|escolh\w*|opt(?:ar|e|a|em)|decid\w*|entre)\s+d?as\s+$/.test(antes)) return false;
  return original !== null && !/[àá]s\s+$/.test(original.slice(Math.max(0, p - 6), p));
}

/** O que pode vir depois de "as 10" quando é hora ("as 10 na sexta", "as 10 ou 11", "as 10 tá bom?"). */
const SEGUE_HORA =
  /^\s+(?:e|ou|a|as|ate|na|no|nas|nos|de|da|do|em|pra|para|pro|com|hoje|amanha|segunda|terca|quarta|quinta|sexta|sabado|domingo|ta|esta|fica|pode|seria|certo|ok|beleza|entao|tambem|mesmo|ainda|ja|que|se|mas|ne|tudo|combinado|confirmado|marcado|agendado|reservado|certinho|horas?)(?![\p{L}\d])/u;

/** Separador de itens de lista de horas, na mesma linha: ", ", " e ", " ou ", ", e às ". */
const SEPARADOR_DE_LISTA = String.raw`(?:[ \t]*,[ \t]*(?:(?:e|ou)[ \t]+)?|[ \t]+(?:e|ou)[ \t]+)(?:as[ \t]+)?`;
/**
 * "9 ou 10h", "8, 10 e 14h", "2 ou 3 da tarde": números soltos que abrem uma lista fechada por uma hora com
 * marca — a marca do último vale para a lista inteira. Com período no fechamento, o grupo 1 é o número e o
 * grupo 2 o período.
 */
const ABRE_LISTA = new RegExp(
  String.raw`^(?:${SEPARADOR_DE_LISTA}\d{1,2}(?![\d:/h]|[.,]\d))*?${SEPARADOR_DE_LISTA}(?:\d{1,2}` +
    String.raw`(?:[ \t]?(?:h|hs|hrs?|horas?)(?![\p{L}\d])|:\d{2}(?!\d)|h\d{2}(?!\d))|(\d{1,2})[ \t]+da[ \t]+(manha|tarde|noite)(?![\p{L}\d]))`,
  'u'
);

/** Número que nunca é hora: parte de preço, decimal, telefone, porcentagem, ordinal, "nº 12", "2x". */
function naoEHora(t: string, p: number, fimDoNumero: number): boolean {
  const anterior = p > 0 ? t[p - 1] : '';
  if (anterior === '/' || anterior === ',') {
    // "8h/9h", "08:00/09:00", "8h/11h30/13h", "9h,10h" é lista de horas; sem hora escrita dos dois lados é data,
    // fração ("24/7") ou decimal ("150,10").
    const horaAntes = /\d(?:\s?h(?:s|rs?)?|h\d{2}(?:\s?min)?|:\d{2}(?:\s?h(?:s|rs?)?)?)\s*$/.test(t.slice(Math.max(0, p - 12), p - 1));
    const horaAqui = /^(?:\s?h|:\d{2})/.test(t.slice(fimDoNumero, fimDoNumero + 3));
    if (!horaAntes || !horaAqui) return true;
  } else if (anterior && ':.#$+'.includes(anterior)) {
    return true;
  }
  const antes = t.slice(Math.max(0, p - 8), p);
  if (/r\$\s*$/.test(antes) || /\bn[º°.]\s*$/.test(antes)) return true;
  const depois = t.slice(fimDoNumero, fimDoNumero + 4);
  return /^[%ºª°]/.test(depois) || /^\s?x(?![\p{L}\d])/u.test(depois) || /^[.,]\d/.test(depois);
}

/**
 * As horas escritas na mensagem (texto normalizado), em ordem, com a posição. `naData`: posição dentro de uma
 * data. `original`: o texto em NFC, nas mesmas posições (só para ver a crase), ou null.
 */
function lerHoras(t: string, naData: (pos: number) => boolean, original: string | null): HoraLida[] {
  const horas: HoraLida[] = [];
  const minutosJaLidos = new Set<number>();
  const eventos: { pos: number; m: RegExpMatchArray; meioDia: boolean }[] = [];
  for (const m of t.matchAll(/(?<![\p{L}\d])\d{1,2}(?!\d)/gu)) eventos.push({ pos: m.index!, m, meioDia: false });
  for (const m of t.matchAll(/\bmeio[\s-]?dia(\s+e\s+meia)?\b/g)) eventos.push({ pos: m.index!, m, meioDia: true });
  eventos.sort((a, b) => a.pos - b.pos);

  for (const { pos: p, m, meioDia } of eventos) {
    if (meioDia) {
      horas.push({ ini: p, fim: p + m[0].length, minutos: m[1] ? 12 * 60 + 30 : 12 * 60, outras: [], papel: 'oferta' });
      continue;
    }
    if (minutosJaLidos.has(p) || naData(p)) continue;
    const fimDoNumero = p + m[0].length;
    if (naoEHora(t, p, fimDoNumero)) continue;
    const n = Number(m[0]);
    if (n > 23) continue;
    const antes = t.slice(0, p);
    const depois = t.slice(fimDoNumero);
    const comAs = depoisDeAs(antes);
    const outras: number[] = [];
    let minutos = n * 60;
    let fim = fimDoNumero;
    let x: RegExpExecArray | null;
    /** Período escrito só no fim da lista ("2 ou 3 da tarde"): vale para os números soltos antes dele. */
    let periodoDaLista: string | null = null;
    let soPorLista = false;

    if ((x = /^:(\d{2})(?!\d)/.exec(depois))) {
      // "09:00", "9:00h", "14:30hs"
      if (Number(x[1]) > 59) continue;
      minutos += Number(x[1]);
      minutosJaLidos.add(fimDoNumero + 1);
      fim += x[0].length;
      const u = UNIDADE_DE_HORA.exec(t.slice(fim)) ?? MINUTOS_ESCRITOS.exec(t.slice(fim));
      if (u) fim += u[0].length;
    } else if ((x = /^h(\d{2})(?!\d)/.exec(depois))) {
      // "9h30", "8h00min"
      if (Number(x[1]) > 59) continue;
      minutos += Number(x[1]);
      minutosJaLidos.add(fimDoNumero + 1);
      fim += x[0].length;
      const u = MINUTOS_ESCRITOS.exec(t.slice(fim));
      if (u) fim += u[0].length;
    } else if ((x = UNIDADE_DE_HORA.exec(depois))) {
      // "9h", "09h", "14 horas"; e "13h e 30", "9h e meia"
      fim += x[0].length;
      const resto = t.slice(fim);
      let e: RegExpExecArray | null;
      if ((e = /^\s+e\s+meia(?![\p{L}\d])/u.exec(resto))) {
        minutos += 30;
        fim += e[0].length;
      } else if (
        (e = /^\s+e\s+(\d{2})(?!\d)/.exec(resto)) &&
        Number(e[1]) <= 59 &&
        !UNIDADE_DE_HORA.test(resto.slice(e[0].length)) &&
        !/^\s*[:/]/.test(resto.slice(e[0].length))
      ) {
        const min = Number(e[1]);
        // "8h e 10" também se lê como duas horas: fica como outra leitura.
        if (min <= 23) outras.push(n * 60, min * 60);
        minutos += min;
        minutosJaLidos.add(fim + e[0].length - 2);
        fim += e[0].length;
        const u = MINUTOS_ESCRITOS.exec(t.slice(fim));
        if (u) fim += u[0].length;
      }
    } else {
      // Número sem marca de hora: só vale com "e meia", "e 30", "da tarde", "às" antes, ou continuando uma lista.
      const eMeia = /^\s+e\s+meia(?![\p{L}\d])/u.exec(depois);
      const eMinutos = /^\s+e\s+(\d{2})(?!\d)/.exec(depois);
      const anterior = horas[horas.length - 1];
      const entre = anterior ? t.slice(anterior.fim, p) : '';
      // "às 8, 10 e 14h", "8h, 10 ou 14" — mas não "08:00,\n2. 14:00" (numeração de lista).
      const continuaLista =
        !!anterior && /^(?:\s*,\s*(?:(?:e|ou)\s+)?|\s+(?:e|ou)\s+)(?:as\s+)?$/.test(entre) && !/\n/.test(entre);
      // "9 ou 10h", "8, 10 e 14h": a marca de hora vem só no último. Sem ler para frente, o 9 (ou o 8 e o 10)
      // ficaria de fora e a lista seria renumerada pela metade — "a primeira" do lead marcaria o 10h.
      const abreLista = ABRE_LISTA.exec(depois);
      // O período do fim só desce para os números até ele: "2 ou 3 da tarde" é 14h e 15h; em "às 8, 10 ou 2 da
      // tarde", 8 e 10 são da manhã.
      if (abreLista?.[2] && !eMeia && n <= Number(abreLista[1])) periodoDaLista = abreLista[2];
      if (eMeia) {
        minutos += 30;
        fim += eMeia[0].length;
      } else if (
        eMinutos &&
        Number(eMinutos[1]) >= 24 &&
        Number(eMinutos[1]) <= 59 &&
        !/^\s*(?:[:/%]|h|de\s)/.test(depois.slice(eMinutos[0].length)) &&
        !/\bdias?\s+$/.test(antes)
      ) {
        // "entre 10 e 30 minutos", "10 e 30 dias": contagem, não 10:30.
        const resto = depois.slice(eMinutos[0].length);
        if (CONTAGEM.test(resto) || MINUTOS_ESCRITOS.test(resto)) continue;
        // "14 e 30": 30 não é hora, então são os minutos.
        minutos += Number(eMinutos[1]);
        minutosJaLidos.add(fimDoNumero + eMinutos[0].length - 2);
        fim += eMinutos[0].length;
      } else if (/^\s+da\s+(?:manha|tarde|noite)(?![\p{L}\d])/u.test(depois)) {
        // "2 da tarde" (o período entra no passo comum, logo abaixo). Só "da": "3 de manhã e 2 à tarde" é
        // contagem de horários; com "às" antes ("às 2 à tarde"), o caminho é o do "às".
      } else if ((x = /^\s*(?:[-–—]|as|ate|a)\s*(\d{1,2})(?:\s*[:h]|\s+horas?\b)/.exec(depois)) && Number(x[1]) > n) {
        // "8-10h", "8 às 10h": começo de faixa. Sem ele, o "10h" sozinho pareceria um horário oferecido. Faixa
        // anda para frente: em "dias 17 e 18 às 14h" o 18 não é hora.
      } else if (comAs || continuaLista || abreLista) {
        if (CONTAGEM.test(depois)) continue;
        if (comAs && contagemDeOpcoes(antes, depois, n, original, p)) continue;
        // "as 10 aplicações", "as 3 unidades": "as" sem crase e palavra que não é de hora depois é artigo.
        if (
          comAs &&
          !continuaLista &&
          !abreLista &&
          original !== null &&
          /(?<![\p{L}\d])as\s+$/u.test(antes) &&
          !/[àá]s\s+$/.test(original.slice(Math.max(0, p - 6), p)) &&
          /^\s+\p{L}/u.test(depois) &&
          !SEGUE_HORA.test(depois)
        ) {
          continue;
        }
        soPorLista = !comAs && !continuaLista;
        // "1) 08:00, 2) 14:00" e "1. 08:00, 2. 14:00": o número é a opção, não a hora.
        if (/^\s*\)/.test(depois) || /^\s*\.\s*\d/.test(depois)) continue;
        // "às 9 e 15": duas horas pela regra, mas pode ser 9:15.
        const e = /^\s+e\s+(\d{2})(?!\d)/.exec(depois);
        if (e && Number(e[1]) <= 23) outras.push(n * 60 + Number(e[1]));
      } else {
        continue;
      }
    }

    const per = PERIODO.exec(t.slice(fim));
    const h = Math.floor(minutos / 60);
    if (per) {
      if (per[1] !== 'manha' && h >= 1 && h <= 11) minutos += 12 * 60;
      fim += per[0].length;
    } else if (periodoDaLista) {
      // Período herdado do fim da lista: a leitura sem ele fica como outra.
      if (periodoDaLista !== 'manha' && h >= 1 && h <= 11) {
        outras.push(minutos);
        minutos += 12 * 60;
      }
    } else if (comAs && h >= 1 && h <= 11) {
      // "à tarde, às 2": sem período escrito, "às 2" pode ser 14:00.
      outras.push(minutos + 12 * 60);
    }
    horas.push({ ini: p, fim, minutos, outras, papel: 'oferta', ...(soPorLista ? { abreLista: true } : {}) });
  }
  return horas;
}

const DURACAO_ANTES =
  /(?:\bdura(?:m|r|ria|ra)?|\bduracao(?:\s+d[eao])?|\bleva(?:m|r|ria)?|\bdemora(?:m|r|ria)?|\btempo(?:\s+d[eao])?|\b(?:sessao|sessoes|procedimento|procedimentos|tratamento|aplicacao)\s+de|\bjejum(?:\s+de)?|\bcarga\s+horaria(?:\s+de)?|\b(?:antecedencia|intervalo|repouso|prazo)\s+de|\bpor|\bcerca\s+de|\baproximadamente|\bem\s+media|\bmais\s+ou\s+menos)\s+(?:(?:cerca\s+de|aproximadamente|uns|umas|mais\s+ou\s+menos|ate|em\s+media|so|apenas|somente|entre|no\s+minimo|no\s+maximo)\s+)?$/;
const DURACAO_DEPOIS =
  /^\s*(?:de\s+(?:duracao|procedimento|sessao|consulta|atendimento|tratamento|aplicacao|curso|aulas?|jejum|antecedencia|intervalo|espera|viagem|treino|descanso|repouso|trabalho)|no\s+total|no\s+maximo|no\s+minimo|em\s+media|aproximadamente|cada|por\s+sessao)\b/;
/** "Qual o melhor horário… entre 8h e 12h?" depois de "algo", "algum", "período": pergunta de janela. */
const JANELA_ANTES_DE_ENTRE = /\b(?:algum|alguma|algo|periodo|faixa|qualquer|momento|janela)\b[^.!?\n]*\bentre\s+(?:as\s+)?$/;
const QUALIFICADOR = /(?:\bate|\bantes\s+d[aoe]s?|\bdepois\s+d[aoe]s?|\ba\s+partir\s+d[aoe]s?|\bapos)\s+(?:(?:as|a|o)\s+)?$/;
const SO_TRACO = /^\s*[-–—]\s*$/;
/** "pode escolher entre 9h e 10h", "qual prefere entre 9h e 10h?": duas opções, não a faixa "entre X e Y". */
const ESCOLHA_ANTES_DE_ENTRE = /\b(?:escolh\w*|opt(?:ar|e|a|em)|decid\w*|prefer\w*|qual|quais|melhor)\b[^.!?\n]*\bentre\s+(?:as\s+)?$/;

/** Duração, qualificador e faixa: o que a hora é, pelo que está em volta dela. */
function marcarPapeis(t: string, horas: HoraLida[]): void {
  for (const h of horas) {
    const antes = t.slice(0, h.ini);
    if (DURACAO_ANTES.test(antes) || DURACAO_DEPOIS.test(t.slice(h.fim))) h.papel = 'duracao';
    else if (QUALIFICADOR.test(antes)) h.papel = 'qualificador';
  }
  // "8 ou 10 horas de jejum", "de 9 a 11 horas de aula": o número solto ligado à duração também é duração.
  for (let i = horas.length - 2; i >= 0; i--) {
    const [a, b] = [horas[i], horas[i + 1]];
    if (
      b.papel === 'duracao' &&
      a.papel !== 'duracao' &&
      /^\d{1,2}$/.test(t.slice(a.ini, a.fim)) &&
      /^(?:\s*[,\-–—]\s*(?:(?:e|ou)\s+)?|\s+(?:e|ou|a|ate)\s+)$/.test(t.slice(a.fim, b.ini))
    ) {
      a.papel = 'duracao';
    }
  }
  for (let i = 0; i + 1 < horas.length; i++) {
    const [a, b] = [horas[i], horas[i + 1]];
    if (a.papel === 'duracao' || b.papel === 'duracao') continue;
    const entre = t.slice(a.fim, b.ini);
    const antesDeA = t.slice(0, a.ini);
    // "8h - 9h - 10h" é lista, não faixa.
    const emCadeia =
      (i > 0 && SO_TRACO.test(t.slice(horas[i - 1].fim, a.ini))) ||
      (i + 2 < horas.length && SO_TRACO.test(t.slice(b.fim, horas[i + 2].ini)));
    // Faixa é na mesma linha: "- 08:00\n- 09:00" é lista com marcador de traço, não "08:00 - 09:00".
    const mesmaLinhaEAdiante = !/\n/.test(entre) && b.minutos > a.minutos;
    const entreXeY = mesmaLinhaEAdiante && /^\s*e\s+(?:as\s+)?$/.test(entre) && /\bentre\s+(?:as\s+)?$/.test(antesDeA);
    const faixaDeEntre = entreXeY && !ESCOLHA_ANTES_DE_ENTRE.test(antesDeA);
    if (entreXeY && !faixaDeEntre) {
      const par = { a, b, janela: JANELA_ANTES_DE_ENTRE.test(antesDeA) };
      a.entreDeEscolha = par;
      b.entreDeEscolha = par;
    }
    const faixa =
      faixaDeEntre ||
      (mesmaLinhaEAdiante &&
        ((/^\s*(?:as|ate(?:\s+as)?|[-–—])\s*$/.test(entre) && !(SO_TRACO.test(entre) && emCadeia)) ||
          (/^\s*a\s+$/.test(entre) && /\b(?:das?|de|do)\s+$/.test(antesDeA))));
    if (!faixa) continue;
    b.papel = 'fim_de_faixa';
    b.inicioDaFaixa = a;
    if (faixaDeEntre) b.fimDeEntre = true;
    // "das 8h às 18h" é janela (expediente, tarde livre), não um horário; "das 14h às 15h" oferece 14:00.
    if (a.papel === 'oferta' && b.minutos - a.minutos > 120) a.papel = 'janela';
  }
}

/** Frase sobre funcionamento: as horas dela não são oferta. "Seu atendimento" é a consulta do lead, não o expediente. */
const FUNCIONAMENTO =
  /\b(?:atendemos|funcionamos|funcionamento|expediente|abrimos|fechamos|abre|abrem|fecha|fecham)\b|\bnosso\s+horario\b|\bhorario\s+de\b|(?<!\b(?:seu|sua|teu)\s)\batendimento\b/;

/** Última palavra antes de um número solto que abre lista de horas ("tenho 9, 10 ou 11h"): ali ele é hora. */
const INTRODUZ_HORA =
  /\b(?:tenho|temos|tem|consigo|conseguimos|posso|podemos|pode|ser|seria|sao|fica|ficaria|ou|e|as|das|pelas|entre|horario|horarios|vaga|vagas|livre|livres|disponivel|disponiveis|opcao|opcoes|manha|tarde|noite|hoje|amanha|encaixar|marcar|agendar|reservar|oferecer|sugiro)$/;

/**
 * Oração que fala de outra coisa, não da oferta: a rotina do lead ("Como você sai do trabalho às 14h"), uma
 * consulta passada ("Sua consulta anterior foi às 9h"), um horário que já passou.
 */
const CONTEXTO =
  /\b(?:voce|vc)\s+(?:(?:ja|so|sempre|normalmente|geralmente)\s+)?(?:sai|sair|saia|chega|chegar|trabalha|trabalhar|termina|terminar|estuda|estudar|disse|falou|mencionou|comentou|pediu|tinha|estava|marcou|agendou)\b|\b(?:anterior|passad[ao]|passou|foi|era|eram|estava)\b/;

// ─── Hora que esta leitura não lê ──────────────────────────────────────────────────────────────────────

/**
 * "às nove", "à uma da tarde". Procurada no texto ORIGINAL: a crase, que a normalização tira, é o que separa
 * "às duas" (hora) de "as duas" (artigo, "quer fazer as duas?"). O que vem depois também tem de ser de hora
 * — "responda às duas perguntas" não é.
 */
const POR_EXTENSO = String.raw`[àá]s\s+(?:duas|tr[eê]s|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|treze|quatorze|catorze|quinze|dezesseis|dezessete|dezoito|dezenove|vinte(?:\s+e\s+(?:uma|duas|tr[eê]s))?)|[àá]\s+uma`;
const DEPOIS_DE_HORA = [
  String.raw`$|[.,;:!?)\n]`,
  String.raw`(?:horas?|hrs?|h|e|ou)(?!\p{L})`,
  String.raw`d[ae]\s+(?:manh[ãa]|tarde|noite)`,
  String.raw`(?:(?:de|da|do|na|no)\s+)?(?:segunda|ter[cç]a|quarta|quinta|sexta|s[áa]bado|domingo|amanh[ãa]|hoje)(?!\p{L})`,
  String.raw`(?:d[oe]\s+)?dia\s+\d`,
].join('|');
const HORA_POR_EXTENSO = new RegExp(String.raw`(?<!\p{L})(?:${POR_EXTENSO})(?=\s*(?:${DEPOIS_DE_HORA}))`, 'gu');
/** "às 8.30", "8.30h": ponto no lugar dos dois-pontos. Sem "às" antes ou "h" depois, "8.30" é outra coisa. */
const HORA_COM_PONTO = /(?<![\p{L}\d.,:/$])(?:[01]?\d|2[0-3])\.[0-5]\d(?!\d|[.,]\d)/gu;

/**
 * Hora escrita de um jeito que esta leitura não entende. Sem esta checagem, "quinta às nove" pareceria sem
 * horário (a oferta voltaria à de antes) e "às nove ou às 10h" daria só 10h — os dois piores erros. Fora de
 * frase de funcionamento, vira `incerto`. Devolve o motivo, ou null.
 */
function horaNaoLida(mensagem: string, t: string, deFuncionamento: (pos: number) => boolean): string | null {
  // NFC + minúsculas: as posições batem com as do texto normalizado (cada letra acentuada vira uma letra).
  const original = mensagem.normalize('NFC').toLowerCase();
  for (const m of original.matchAll(HORA_POR_EXTENSO)) {
    if (!deFuncionamento(m.index!)) return `a mensagem escreve hora por extenso ("${m[0]}"), que esta leitura não lê`;
  }
  for (const m of t.matchAll(HORA_COM_PONTO)) {
    const antes = t.slice(Math.max(0, m.index! - 8), m.index!);
    const depois = t.slice(m.index! + m[0].length);
    const deHora = /(?<!\p{L})(?:as|das|pelas|ate)\s+$/u.test(antes) || /^\s*(?:h|hs|hrs|horas?)(?!\p{L})/u.test(depois);
    if (deHora && !deFuncionamento(m.index!)) return `a mensagem escreve hora com ponto ("${m[0]}"), que esta leitura não lê`;
  }
  return null;
}

// ─── Dias ──────────────────────────────────────────────────────────────────────────────────────────────

const SEMANA = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];
const SEMANA_RE = SEMANA.join('|');
const MESES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const MES_RE = `(${MESES.join('|')})`;

type ParteDoDia =
  | { tipo: 'data'; dia: number; mes: number | null }
  | { tipo: 'semana'; semana: number } // 0 = domingo
  | { tipo: 'relativo'; soma: number }; // dias a partir de hoje

type DataDoDia = Extract<ParteDoDia, { tipo: 'data' }>;

interface Mencao extends Trecho {
  parte: ParteDoDia;
}

interface MencaoDeData extends Mencao {
  parte: DataDoDia;
}

/** Um dia citado: "quinta-feira (17/12)" é um só, com as duas partes. */
interface Dia extends Trecho {
  partes: ParteDoDia[];
}

/** Dias coordenados ("quinta e sexta", "17/12 ou 18/12") ou faixa ("de segunda a sexta"). */
interface Grupo extends Trecho {
  dias: Dia[];
  faixa: boolean;
}

/**
 * As datas de `datasCitadas`, com posição. `datasCitadas` não diz onde a data está, e a ligação hora → dia
 * precisa disso: as regras são as mesmas, na mesma ordem, e o resultado é conferido com ela.
 */
function datasComPosicao(base: string): MencaoDeData[] {
  const r: MencaoDeData[] = [];
  const diaOk = (d: number) => d >= 1 && d <= 31;
  const mesOk = (m: number) => m >= 1 && m <= 12;
  const add = (m: RegExpMatchArray, dia: number, mes: number | null) =>
    r.push({ ini: m.index!, fim: m.index! + m[0].length, parte: { tipo: 'data', dia, mes } });
  for (const m of base.matchAll(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g)) {
    if (diaOk(Number(m[3])) && mesOk(Number(m[2]))) add(m, Number(m[3]), Number(m[2]));
  }
  for (const m of base.matchAll(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?(?![\d/])/g)) {
    if (m[1] === '24' && m[2] === '7') continue;
    if (diaOk(Number(m[1])) && mesOk(Number(m[2]))) add(m, Number(m[1]), Number(m[2]));
  }
  for (const m of base.matchAll(new RegExp(String.raw`(?<!\d)(\d{1,2})[oº]?\s+de\s+${MES_RE}\b`, 'g'))) {
    if (diaOk(Number(m[1]))) add(m, Number(m[1]), MESES.indexOf(m[2]) + 1);
  }
  for (const m of base.matchAll(new RegExp(String.raw`\bdia\s+(\d{1,2})[oº]?(?!\d|\s*/|\s*:|\s*h\b|\s+de\s+${MES_RE}\b)`, 'g'))) {
    if (diaOk(Number(m[1]))) add(m, Number(m[1]), null);
  }
  return r;
}

const chaveDaData = (d: { dia: number; mes: number | null }) => `${d.dia}/${d.mes ?? '-'}`;

/** As datas lidas aqui são exatamente as do verificador? (Se `datasCitadas` mudar e isto não, cai em `incerto`.) */
function mesmasDatasDoVerificador(mensagem: string, datas: readonly MencaoDeData[]): boolean {
  const daqui = datas.map((d) => chaveDaData(d.parte)).sort();
  const dele = datasCitadas(mensagem).map(chaveDaData).sort();
  return daqui.length === dele.length && daqui.every((k, i) => k === dele[i]);
}

/**
 * "Na quinta", "quinta-feira", "às quintas" — e não "a segunda (opção)", que é ordinal. `segundaIncerta`: algum
 * "a segunda" foi lido como ordinal sem "a primeira" na mensagem para confirmar ("Prefere a segunda?").
 */
function diasDaSemana(t: string): { mencoes: Mencao[]; segundaIncerta: boolean } {
  const r: Mencao[] = [];
  let segundaIncerta = false;
  const re = new RegExp(String.raw`\b(${SEMANA_RE})s?((?:\s*-\s*|\s+)feiras?)?\b`, 'g');
  for (const m of t.matchAll(re)) {
    const nome = m[1];
    const ini = m.index!;
    const fim = ini + m[0].length;
    if (!m[2] && nome !== 'terca' && nome !== 'sabado' && nome !== 'domingo') {
      // "segunda opção", "quinta vez": o ordinal (segunda, quarta, quinta e sexta também são ordinais).
      if (
        /^\s+(?:opcao|opcoes|alternativas?|vez|vezes|sugestao|possibilidade|data|hora|horario|chance|sessao|sessoes|consultas?|etapas?|parcelas?|aplicac(?:ao|oes)|doses?|fase|visita|tentativa|parte)\b/.test(t.slice(fim))
      ) {
        continue;
      }
      // "a segunda às 11h30": com o artigo "a" (não "na", "da", "nesta"), é a segunda opção — salvo em
      // "de sexta a segunda", que é faixa de dias.
      // "para a segunda", "pra a segunda", "até a segunda" são o dia.
      const antes = t.slice(0, ini);
      // "sua segunda", "seu quinto": com possessivo é ordinal.
      if (/\b(?:sua|seu|suas|seus|minha|meu|nossa|nosso|tua|teu)\s+$/.test(antes)) continue;
      if (
        nome === 'segunda' &&
        /(?:^|[^\p{L}\d])a\s+$/u.test(antes) &&
        !/\b(?:para|pra|ate)\s+a\s+$/.test(antes) &&
        !new RegExp(String.raw`\b(?:de|da|desde)\s+(?:${SEMANA_RE})s?(?:(?:\s*-\s*|\s+)feiras?)?\s+a\s+$`).test(antes)
      ) {
        if (!/\bprimeir[oa]s?\b/.test(t)) segundaIncerta = true;
        continue;
      }
    }
    r.push({ ini, fim, parte: { tipo: 'semana', semana: SEMANA.indexOf(nome) } });
  }
  return { mencoes: r, segundaIncerta };
}

function diasRelativos(t: string): Mencao[] {
  const r: Mencao[] = [];
  const depoisDeAmanha = [...t.matchAll(/\bdepois\s+de\s+amanha\b/g)].map((m) => ({ ini: m.index!, fim: m.index! + m[0].length }));
  for (const d of depoisDeAmanha) r.push({ ...d, parte: { tipo: 'relativo', soma: 2 } });
  for (const m of t.matchAll(/\bamanha\b/g)) {
    if (depoisDeAmanha.some((d) => m.index! >= d.ini && m.index! < d.fim)) continue;
    r.push({ ini: m.index!, fim: m.index! + m[0].length, parte: { tipo: 'relativo', soma: 1 } });
  }
  for (const m of t.matchAll(/\b(?:hoje|hj)\b/g)) r.push({ ini: m.index!, fim: m.index! + m[0].length, parte: { tipo: 'relativo', soma: 0 } });
  return r;
}

/** "quinta-feira, 17/12", "17/12 (quinta)", "amanhã (16/12)": dia da semana e data juntos são UM dia. */
function juntarDias(t: string, mencoes: Mencao[]): Dia[] {
  const dias: Dia[] = [];
  for (const m of [...mencoes].sort((a, b) => a.ini - b.ini)) {
    const ultimo = dias[dias.length - 1];
    if (
      ultimo &&
      !ultimo.partes.some((p) => p.tipo === m.parte.tipo) &&
      /^[\s,()[\]\-–—:|]*(?:dia\s+)?$/.test(t.slice(ultimo.fim, m.ini))
    ) {
      ultimo.partes.push(m.parte);
      ultimo.fim = m.fim;
      continue;
    }
    dias.push({ ini: m.ini, fim: m.fim, partes: [m.parte] });
  }
  return dias;
}

const COORDENA = /^[\s)\]]*(?:,|\/|,?\s*(?:e|ou)\b(?:\s+tambem\b)?|\s+quanto\b)\s*(?:(?:n|d)?[ao]s?\s+|em\s+)?[\s([]*$/;
const DIA_COORDENADO =
  /\bdias?\s+\d{1,2}[oº]?\s*(?:,|\be\b|\bou\b)\s*(?:o\s+|dia\s+)?\d{1,2}(?![\d:h])|(?<![\d/:])\d{1,2}[oº]?\s*(?:,|\be\b|\bou\b)\s*(?:o\s+|dia\s+)?\d{1,2}\/\d{1,2}/;
const FAIXA_COM_A = /^[\s)\]]*(?:a|ate)\s+(?:[ao]\s+)?[\s([]*$/;
const FAIXA_COM_E = /^[\s)\]]*e\s+(?:[ao]\s+)?[\s([]*$/;

/** Dias seguidos só por "e", "ou", vírgula formam um grupo; "de X a Y" e "entre X e Y" formam faixa. */
function agrupar(t: string, dias: Dia[]): Grupo[] {
  const grupos: Grupo[] = [];
  for (const d of dias) {
    const g = grupos[grupos.length - 1];
    if (g) {
      const entre = t.slice(g.fim, d.ini);
      const antes = t.slice(0, g.ini);
      const faixa =
        (FAIXA_COM_A.test(entre) && /\b(?:de|da|do|desde)\s+$/.test(antes)) ||
        (FAIXA_COM_E.test(entre) && /\bentre\s+(?:[ao]\s+)?$/.test(antes));
      if (faixa || COORDENA.test(entre)) {
        g.dias.push(d);
        g.fim = d.fim;
        g.faixa ||= faixa;
        continue;
      }
    }
    grupos.push({ ini: d.ini, fim: d.fim, dias: [d], faixa: false });
  }
  return grupos;
}

// ─── Profissionais ─────────────────────────────────────────────────────────────────────────────────────

const TITULOS = new Set(['dr', 'dra', 'drs', 'dras', 'doutor', 'doutora', 'prof', 'profa', 'professor', 'professora']);
const CONECTIVOS = new Set(['da', 'de', 'do', 'dos', 'das']);
/** Palavra de nome que também é palavra comum ("Dr. Carlos Bom") citaria o profissional em "Bom, tenho…". */
const PALAVRAS_COMUNS = new Set(['bom', 'boa', 'bem', 'sim', 'nao', 'com', 'sem', 'por', 'pra', 'para', 'que', 'mais', 'dia', 'hoje', 'tem', 'sua', 'seu', 'voce', 'ate', 'mas', 'ola', 'uma', 'tudo', 'esta', 'aqui']);

/** Por profissional da oferta, o padrão das palavras do nome dele (≥ 3 letras, sem título nem conectivo). */
function nomesDosProfissionais(horarios: readonly HorarioDaOferta[]): Map<string, RegExp> {
  const nomes = new Map<string, RegExp>();
  for (const h of horarios) {
    if (nomes.has(h.profissionalId)) continue;
    const palavras = normalizar(String(h.profissional ?? ''))
      .split(/[^\p{L}]+/u)
      .filter((p) => p.length >= 3 && !TITULOS.has(p) && !CONECTIVOS.has(p) && !PALAVRAS_COMUNS.has(p));
    // Limites por letra Unicode: um nome com letra que a normalização não reduz (ß, ł) ainda é palavra inteira.
    const alternativas = [...new Set(palavras)].join('|');
    if (palavras.length > 0) nomes.set(h.profissionalId, new RegExp(String.raw`(?<![\p{L}\d])(?:${alternativas})(?![\p{L}\d])`, 'u'));
  }
  return nomes;
}

function profissionaisCitados(trecho: string, nomes: ReadonlyMap<string, RegExp>): Set<string> {
  const citados = new Set<string>();
  for (const [id, re] of nomes) if (re.test(trecho)) citados.add(id);
  return citados;
}

// ─── A oferta no fuso da conta ─────────────────────────────────────────────────────────────────────────

interface Vaga {
  h: HorarioDaOferta;
  minutos: number;
  /** AAAA-MM-DD no fuso da conta. */
  data: string;
  dia: number;
  mes: number;
  /** 0 = domingo. */
  semana: number;
}

function vagasDaOferta(horarios: readonly HorarioDaOferta[], tz: string): Vaga[] {
  const vagas: Vaga[] = [];
  for (const h of horarios) {
    const d = new Date(h.inicio);
    // Horário sem data válida não é reconhecível na mensagem: nunca é "visto".
    if (Number.isNaN(d.getTime())) continue;
    const data = formatInTimeZone(d, tz, 'yyyy-MM-dd');
    const [hh, mm] = formatInTimeZone(d, tz, 'HH:mm').split(':').map(Number);
    const [, mes, dia] = data.split('-').map(Number);
    vagas.push({ h, minutos: hh * 60 + mm, data, dia, mes, semana: Number(formatInTimeZone(d, tz, 'i')) % 7 });
  }
  return vagas;
}

function somarDias(dataCivil: string, dias: number): string {
  const [y, m, d] = dataCivil.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + dias)).toISOString().slice(0, 10);
}

function casaParte(p: ParteDoDia, v: Vaga, hoje: string): boolean {
  if (p.tipo === 'data') return v.dia === p.dia && (p.mes === null || v.mes === p.mes);
  if (p.tipo === 'semana') return v.semana === p.semana;
  return v.data === somarDias(hoje, p.soma);
}

/** A data decide; dia da semana (ou "amanhã") escrito junto que não bate com ela é `conflito`. */
function casaDia(d: Dia, v: Vaga, hoje: string): 'sim' | 'nao' | 'conflito' {
  const datas = d.partes.filter((p) => p.tipo === 'data');
  const outras = d.partes.filter((p) => p.tipo !== 'data');
  if (datas.length > 0) {
    if (!datas.every((p) => casaParte(p, v, hoje))) return 'nao';
    return outras.every((p) => casaParte(p, v, hoje)) ? 'sim' : 'conflito';
  }
  const casam = outras.map((p) => casaParte(p, v, hoje));
  if (casam.every(Boolean)) return 'sim';
  return casam.some(Boolean) ? 'conflito' : 'nao';
}

// ─── A leitura ─────────────────────────────────────────────────────────────────────────────────────────

type Candidatos = { ok: true; vagas: Vaga[] } | { ok: false; motivo: string };

const incerto = (motivo: string): LeituraDaMensagem => ({ tipo: 'incerto', motivo });

/**
 * Lê o texto que o lead recebeu e diz que horários da oferta do turno ele viu. `horarios` é a oferta como a
 * ferramenta gravou neste turno (ordem da ferramenta, n = 1..N); `tz` é o fuso da conta; `agora` serve a
 * "hoje" e "amanhã". Os horários de `vistos` são CÓPIAS renumeradas 1..k — a entrada não é alterada.
 */
export function lerHorariosDaMensagem(
  horarios: readonly HorarioDaOferta[],
  mensagem: string,
  tz: string,
  agora: Date = new Date()
): LeituraDaMensagem {
  try {
    return ler(horarios ?? [], String(mensagem ?? ''), tz, agora);
  } catch (err) {
    // Fuso inválido, horário malformado…: sem certeza, fica a lista da consulta.
    return incerto(`não foi possível ler a mensagem (${err instanceof Error ? err.message : String(err)})`);
  }
}

function ler(horarios: readonly HorarioDaOferta[], mensagem: string, tz: string, agora: Date): LeituraDaMensagem {
  if (!mensagem.trim()) return { tipo: 'sem_horario' };
  const base = normalizar(mensagem);
  // Negrito, itálico e tachado do WhatsApp viram espaço (mesmo tamanho): "_quinta_" volta a ser palavra.
  const t = base.replace(/[*_~`]/g, ' ');

  const frases = frasesDe(t);
  const linhas = linhasDe(t);
  const fraseDe = (pos: number) => trechoDe(frases, pos);
  const deFuncionamento = (pos: number) => {
    const f = fraseDe(pos);
    return FUNCIONAMENTO.test(t.slice(f.ini, f.fim));
  };
  const naoLida = horaNaoLida(mensagem, t, deFuncionamento);
  // Oração: entre vírgula, ponto e vírgula, fim de frase ou de linha ("09:00" e "8.30" não cortam).
  const cortes = [...t.matchAll(/[,;!?\n]|[.:](?!\d)/g)].map((m) => m.index!);
  const oracaoDe = (pos: number): string => {
    const ini = cortes.filter((c) => c < pos).pop();
    const fim = cortes.find((c) => c >= pos);
    return t.slice(ini === undefined ? 0 : ini + 1, fim ?? t.length);
  };

  const datas = datasComPosicao(base);
  // O texto original nas posições do normalizado, só para ver a crase; se o tamanho muda, não se usa.
  const nfc = mensagem.normalize('NFC').toLowerCase();
  const horas = lerHoras(t, (pos) => datas.some((d) => pos >= d.ini && pos < d.fim), nfc.length === t.length ? nfc : null);
  if (horas.length === 0) return naoLida ? incerto(naoLida) : { tipo: 'sem_horario' };
  marcarPapeis(t, horas);

  const vagas = vagasDaOferta(horarios, tz);
  const horasDaOferta = new Set(vagas.map((v) => v.minutos));
  // A hora não lida pode ser um horário da oferta que ficaria de fora: nenhum `vistos` é seguro.
  let duvida: string | null = naoLida;
  const duvidar = (motivo: string) => {
    duvida ??= motivo;
  };

  // Frase de funcionamento: nada dela é oferta. Mas uma hora solta ali que ESTÁ na oferta ("Atendemos na
  // quinta às 9h") pode ser a oferta escrita com palavra de expediente: na dúvida, `incerto`.
  for (const h of horas) {
    if (h.papel === 'oferta' && deFuncionamento(h.ini) && horasDaOferta.has(h.minutos)) {
      duvidar(`a frase sobre o horário de funcionamento cita ${hhmm(h.minutos)}, que está na oferta`);
    }
  }
  // "tenho entre 9h e 10h" (sem verbo de escolha) é faixa pela regra, mas o lead pode ter lido duas opções.
  // Com o 10h TAMBÉM na oferta, tirá-lo seria um `vistos` pela metade — o pior erro: na dúvida, `incerto`.
  for (const h of horas) {
    if (h.fimDeEntre && h.papel === 'fim_de_faixa' && !deFuncionamento(h.ini) && horasDaOferta.has(h.minutos)) {
      duvidar(`"entre … e ${hhmm(h.minutos)}" pode ser faixa ou duas opções, e ${hhmm(h.minutos)} está na oferta`);
    }
  }
  // Hora com marca ("13h", "14:00") que a leitura pulou: se está na oferta, um `vistos` sem ela sairia pela metade.
  for (const m of t.matchAll(/(?<![\p{L}\d])(\d{1,2})(?::(\d{2})|h(\d{2})?)(?!\d)/gu)) {
    const p = m.index!;
    if (Number(m[1]) > 23 || horas.some((h) => p >= h.ini && p < h.fim) || datas.some((d) => p >= d.ini && p < d.fim)) continue;
    if (!deFuncionamento(p) && horasDaOferta.has(Number(m[1]) * 60 + Number(m[2] ?? m[3] ?? 0))) {
      duvidar(`"${m[0]}" parece hora, mas esta leitura não a leu`);
    }
  }
  // Número solto que abre lista depois de palavra que não introduz hora: "sala 10, 9h ou 11h", "sexta, 18, às 9h"
  // (o 18 é o dia). Na oferta, pode ser um horário que o lead não viu.
  for (const h of horas) {
    if (!h.abreLista || h.papel !== 'oferta' || deFuncionamento(h.ini) || !horasDaOferta.has(h.minutos)) continue;
    const antes = t.slice(0, h.ini).replace(/[\s,(]+$/, '');
    if (antes === '' || /[\n.!?:;\-–—]$/.test(antes) || INTRODUZ_HORA.test(antes)) continue;
    // Depois do dia da semana: "quinta 9 ou 10h" é hora; "sexta 18, 9h ou 10h", com a sexta da oferta no dia
    // 18, é o dia.
    const dia = new RegExp(String.raw`\b(${SEMANA_RE})(?:(?:\s*-\s*|\s+)feira)?$`).exec(antes);
    const numero = Number(/\d+/.exec(t.slice(h.ini, h.fim))?.[0]);
    if (dia && !vagas.some((v) => v.semana === SEMANA.indexOf(dia[1]) && v.dia === numero)) continue;
    duvidar(`o número "${t.slice(h.ini, h.fim)}" abre uma lista de horas, mas pode não ser hora`);
  }
  // "entre X e Y" com verbo de escolha foi lido como duas opções. Depois de "algo", "algum", "período" — ou com
  // só uma das pontas na oferta — é pergunta de janela ("Qual o melhor horário amanhã entre 8h e 12h?").
  for (const h of horas) {
    const e = h.entreDeEscolha;
    if (!e || e.a !== h || deFuncionamento(h.ini)) continue;
    const naOferta = [e.a, e.b].filter((x) => horasDaOferta.has(x.minutos)).length;
    if (naOferta > 0 && (e.janela || naOferta === 1)) {
      duvidar(`"entre ${hhmm(e.a.minutos)} e ${hhmm(e.b.minutos)}" pode ser uma janela, não duas opções`);
    }
  }
  // Faixa curta lida como o horário do começo ("das 14h às 16h" → 14:00): com outro horário da oferta dentro
  // dela, o lead pode ter lido os dois. (O fim na oferta não conta: "das 8h às 10h" com 10h é a vaga seguinte.)
  for (const b of horas) {
    const a = b.inicioDaFaixa;
    if (!a || a.papel !== 'oferta' || deFuncionamento(a.ini)) continue;
    if ([...horasDaOferta].some((m) => m > a.minutos && m < b.minutos)) {
      duvidar(`a faixa ${hhmm(a.minutos)}–${hhmm(b.minutos)} cobre outro horário da oferta`);
    }
  }
  const ofertas = horas.filter((h) => h.papel === 'oferta' && !deFuncionamento(h.ini));
  const emAberto = horas.some((h) => (h.papel === 'qualificador' || h.papel === 'janela') && !deFuncionamento(h.ini));
  // Horário da oferta sem data válida: a hora da mensagem pode ser ele, e não há como conferir.
  if (ofertas.length > 0 && vagas.length < horarios.length) duvidar('a oferta tem horário sem data válida');

  if (ofertas.length > 0 && datas.length > 0 && !mesmasDatasDoVerificador(mensagem, datas)) {
    duvidar('as datas lidas na mensagem não são as mesmas do verificador de data');
  }
  // "dias 18 e 21/12", "dia 18 ou 21", "18 ou 21/12": o número coordenado com a data também é dia, mas esta
  // leitura não o lê — a hora iria só para a data escrita inteira.
  if (ofertas.length > 0 && DIA_COORDENADO.test(t)) duvidar('a mensagem coordena um dia escrito só com o número');

  // Dias citados fora das frases de funcionamento ("atendemos de segunda a sábado" não diz o dia da hora).
  const semana = diasDaSemana(t);
  const dias = juntarDias(t, [...datas, ...semana.mencoes, ...diasRelativos(t)]).filter((d) => !deFuncionamento(d.ini));
  const grupos = agrupar(t, dias);
  const grupoDe = (d: Dia) => grupos.find((g) => g.dias.includes(d))!;
  const hoje = formatInTimeZone(agora, tz, 'yyyy-MM-dd');

  // Hora fora da oferta ("Às 15h não tenho, mas…") sem dia na própria oração não diz nada sobre como a
  // mensagem liga hora e dia. Se contasse, "Às 15h não tenho, mas tenho quinta às 9h ou sexta às 14h" pareceria
  // hora-antes-do-dia e o 9h iria para a sexta. Com dia na oração ("Às 15h não tenho na quinta, mas tenho 9h na
  // sexta") ela conta: é ela que mostra o estilo.
  const estrangeira = (h: HoraLida) => !horasDaOferta.has(h.minutos) && !h.outras.some((m) => horasDaOferta.has(m));
  const diaNaOracao = (h: HoraLida) => {
    const f = fraseDe(h.ini);
    const corte = /[,;]|\bmas\b/.exec(t.slice(h.fim, f.fim));
    const proxima = horas.find((o) => o.ini >= h.fim);
    const fim = Math.min(corte ? h.fim + corte.index : f.fim, proxima ? proxima.ini : f.fim);
    return dias.some((d) => d.ini >= h.fim && d.ini < fim);
  };
  const guiaODia = (h: HoraLida) => !estrangeira(h) || diaNaOracao(h);
  const guias = ofertas.filter(guiaODia);

  // "a segunda" lido como ordinal sem "a primeira" que confirme, com segunda-feira na oferta: pode ser o dia.
  if (semana.segundaIncerta && vagas.some((v) => v.semana === 1) && ofertas.some((h) => !estrangeira(h))) {
    duvidar('"a segunda" pode ser a segunda opção ou segunda-feira, e a oferta tem segunda-feira');
  }

  // Estilo da mensagem: o dia vem antes das horas ("Quinta (17/12): 08:00, 11:30") ou depois ("08:00 (quinta)").
  const diaAntes = dias.length > 0 && guias.length > 0 && dias[0].ini < guias[0].ini;
  const primeiroDiaDepois = (h: HoraLida) => {
    const f = fraseDe(h.ini);
    return dias.find((d) => d.ini >= h.fim && d.ini < f.fim) ?? null;
  };
  const ultimoDiaAntes = (pos: number) => [...dias].reverse().find((d) => d.fim <= pos) ?? null;

  const ligacao = new Map<HoraLida, Grupo | null>();
  for (const h of ofertas) {
    let d: Dia | null;
    if (diaAntes) {
      d = ultimoDiaAntes(h.ini) ?? dias.find((x) => x.ini >= h.fim) ?? null;
    } else {
      // Só olha para frente dentro da frase: "Tenho 9h ou 14h. Na sexta só 8h." não põe 9h na sexta.
      d = primeiroDiaDepois(h) ?? ultimoDiaAntes(h.ini);
    }
    ligacao.set(h, d ? grupoDe(d) : null);
  }

  // A outra leitura do dia, quando a frase permite as duas ("Na quinta tenho 9h. Também tenho 14h na sexta").
  const alternativa = new Map<HoraLida, Grupo>();
  for (const h of ofertas) {
    const f = fraseDe(h.ini);
    const primaria = ligacao.get(h) ?? null;
    if (diaAntes) {
      const depois = primeiroDiaDepois(h);
      if (!depois) continue;
      const g = grupoDe(depois);
      const pendurado = !horas.some((o) => o.ini >= g.fim && o.ini < f.fim);
      if (pendurado && g !== primaria) alternativa.set(h, g);
    } else {
      const antes = [...dias].reverse().find((d) => d.fim <= h.ini && d.ini >= f.ini);
      if (!antes) continue;
      const g = grupoDe(antes);
      if (g === primaria || horas.some((o) => o.ini >= g.fim && o.fim <= h.ini)) continue;
      const deOutraHora = guias.some((o) => o !== h && o.fim <= g.ini && o.ini >= f.ini && ligacao.get(o) === g);
      if (!deOutraHora) alternativa.set(h, g);
    }
  }

  // Grupo de dias usado por horas dos dois lados ("9h na quinta, e na sexta tenho 14h"): não dá para saber
  // se os dois dias valem para as duas horas.
  const ladosDoGrupo = new Map<Grupo, Set<'antes' | 'depois'>>();
  for (const h of ofertas) {
    const g = ligacao.get(h);
    if (!g || g.dias.length < 2) continue;
    const lados = ladosDoGrupo.get(g) ?? new Set();
    lados.add(h.fim <= g.ini ? 'antes' : 'depois');
    ladosDoGrupo.set(g, lados);
  }

  const nomes = nomesDosProfissionais(horarios);
  const profissionalNaMensagem = profissionaisCitados(t, nomes).size > 0;

  const candidatos = (h: HoraLida, grupo: Grupo | null): Candidatos => {
    const daHora = vagas.filter((v) => v.minutos === h.minutos);
    let lista = daHora;
    if (grupo) {
      if (grupo.faixa) return { ok: false, motivo: `${hhmm(h.minutos)} vem com uma faixa de dias, não com um dia` };
      const escolhidas = new Set<Vaga>();
      for (const d of grupo.dias) {
        const casam = daHora.map((v) => [v, casaDia(d, v, hoje)] as const);
        if (casam.some(([, c]) => c === 'conflito')) {
          return { ok: false, motivo: 'o dia escrito de dois jeitos (dia da semana, data, hoje/amanhã) não bate' };
        }
        const sim = casam.filter(([, c]) => c === 'sim').map(([v]) => v);
        if (new Set(sim.map((v) => v.data)).size > 1) {
          return { ok: false, motivo: `o dia citado com ${hhmm(h.minutos)} cabe em mais de uma data da oferta` };
        }
        sim.forEach((v) => escolhidas.add(v));
      }
      lista = daHora.filter((v) => escolhidas.has(v));
    }
    const f = fraseDe(h.ini);
    const l = trechoDe(linhas, h.ini);
    let citados = profissionaisCitados(t.slice(f.ini, f.fim), nomes);
    if (citados.size === 0) citados = profissionaisCitados(t.slice(l.ini, l.fim), nomes);
    const profissionaisDe = (vs: Vaga[]) => new Set(vs.map((v) => v.h.profissionalId)).size;
    if (citados.size > 0) {
      lista = lista.filter((v) => citados.has(v.h.profissionalId));
      if (citados.size > 1 && profissionaisDe(lista) > 1) {
        return { ok: false, motivo: `a frase de ${hhmm(h.minutos)} cita mais de um profissional` };
      }
    } else if (profissionalNaMensagem && profissionaisDe(lista) > 1) {
      return { ok: false, motivo: `a mensagem cita profissional, mas não na frase de ${hhmm(h.minutos)}` };
    }
    if (lista.length === 0) {
      return { ok: false, motivo: `${hhmm(h.minutos)} está na oferta, mas não no dia ou com o profissional que a mensagem liga a ela` };
    }
    if (!grupo && new Set(lista.map((v) => v.data)).size > 1) {
      return { ok: false, motivo: `${hhmm(h.minutos)} aparece em mais de um dia da oferta e a mensagem não diz qual` };
    }
    return { ok: true, vagas: lista };
  };

  const vistas: Vaga[] = [];
  for (const h of ofertas) {
    if (!horasDaOferta.has(h.minutos)) {
      // Hora fora da oferta ("não tenho 15h") não conta — salvo se outra leitura dela está na oferta.
      const outra = h.outras.find((m) => horasDaOferta.has(m));
      if (outra !== undefined) duvidar(`"${hhmm(h.minutos)}" também se lê como ${hhmm(outra)}, que está na oferta`);
      continue;
    }
    const grupo = ligacao.get(h) ?? null;
    const r = candidatos(h, grupo);
    if (!r.ok) {
      duvidar(r.motivo);
      continue;
    }
    const alt = alternativa.get(h);
    if (alt) {
      const r2 = candidatos(h, alt);
      if (!r2.ok || r2.vagas.length !== r.vagas.length || r2.vagas.some((v) => !r.vagas.includes(v))) {
        duvidar(`o dia de ${hhmm(h.minutos)} é ambíguo na mensagem`);
        continue;
      }
    }
    if (grupo && (ladosDoGrupo.get(grupo)?.size ?? 0) > 1) {
      duvidar(`os dias citados com ${hhmm(h.minutos)} servem a horas antes e depois deles`);
      continue;
    }
    if (CONTEXTO.test(oracaoDe(h.ini))) {
      duvidar(`${hhmm(h.minutos)} está numa oração sobre outra coisa (a rotina do lead, uma consulta passada)`);
      continue;
    }
    for (const v of r.vagas) if (!vistas.includes(v)) vistas.push(v);
  }

  // Dia citado que nenhuma hora pegou, com horário da oferta numa hora lida, e sem nenhum horário visto: a
  // ligação hora → dia perdeu esse dia ("Tenho sexta (18) e segunda (21) às 9h" ficaria só com a segunda). Dia
  // ligado a uma hora ("Às 15h não tenho na quinta") não está perdido.
  if (!duvida && vistas.length > 0) {
    const minutosLidos = new Set(ofertas.map((h) => h.minutos).filter((m) => horasDaOferta.has(m)));
    const ligados = new Set<Grupo | null>([...ligacao.values(), ...alternativa.values()]);
    for (const d of dias) {
      if (ligados.has(grupoDe(d))) continue;
      const naOferta = vagas.some((v) => minutosLidos.has(v.minutos) && casaDia(d, v, hoje) === 'sim');
      if (naOferta && !vistas.some((v) => casaDia(d, v, hoje) === 'sim')) {
        duvidar(`"${t.slice(d.ini, d.fim).trim()}" tem horário da oferta numa hora da mensagem, mas ficou sem horário visto`);
        break;
      }
    }
  }

  if (duvida) return incerto(duvida);
  if (vistas.length > 0) return { tipo: 'vistos', horarios: vistas.map((v, i) => ({ ...v.h, n: i + 1 })) };
  // Só "a partir das 14h", "até as 18h", "das 8h às 18h": o lead viu disponibilidade em aberto, não um horário.
  if (emAberto) return incerto('a mensagem mostra só horário em aberto (a partir de, até, das… às…), não um horário da oferta');
  return { tipo: 'sem_horario' };
}
