/**
 * E2.7 — o "quando" do lead, convertido pelo CÓDIGO.
 *
 * O modelo traduzia "amanhã", "depois do almoço" e "dia 21" para datas exatas e
 * errava; a correção do lead ("na verdade quinta") nem sempre vencia. Agora
 * `consultar_horarios` aceita as palavras do lead (`quando`) e esta função, PURA,
 * as converte com a data e a hora atuais NO FUSO DA CONTA.
 *
 * Devolve só o que o texto diz: dia (data civil), a partir de (data civil),
 * período (manhã/tarde/noite) e horário desejado (HH:MM). O que o texto não diz
 * fica `null` — quem chama completa com os campos estruturados.
 *
 * Regras de leitura:
 * - vários dias no texto: vale o ÚLTIMO ("terça não, quinta"); depois de um marcador
 *   de correção ("na verdade", "melhor", "prefiro"…), vale só o que vem depois dele;
 * - nome de dia = a PRÓXIMA ocorrência ("quinta", "quinta que vem"); "quinta da semana
 *   que vem" = a quinta da semana seguinte (semana de segunda a domingo);
 * - "dia 21" = o próximo dia 21 (este mês, se ainda não passou; senão o seguinte);
 * - períodos: manhã, tarde, noite; "depois do almoço" = tarde a partir das 13h;
 *   "cedo" = manhã, perto das 8h; "fim da tarde" = tarde, perto das 17h;
 * - "o mais cedo", "o primeiro", "o quanto antes": `maisCedo` = o primeiro horário livre. Período
 *   dito vence "cedo" ("quinta à tarde, o mais cedo" = o primeiro da TARDE, não manhã 8h); sem
 *   período, o primeiro do dia.
 */

import { formatInTimeZone } from 'date-fns-tz';
import { somarDiasCivis } from './horarios';

export type PeriodoPedido = 'manha' | 'tarde' | 'noite';

export interface QuandoInterpretado {
  /** Data civil AAAA-MM-DD, no fuso da conta. */
  dia: string | null;
  /** "A partir de" (semana que vem, mês que vem). Só vale sem `dia`. */
  aPartirDe: string | null;
  periodo: PeriodoPedido | null;
  /** HH:MM */
  horario: string | null;
  /** "o mais cedo", "o primeiro": o primeiro horário livre (do período, se houver), não os espalhados. */
  maisCedo?: boolean;
}

const MESES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const MES_RE = `(${MESES.join('|')})`;
const DIAS = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];
const DIA_RE = `(${DIAS.join('|')})`;

const normalizar = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .toLowerCase()
    .replace(/-feira\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const pad = (n: number): string => String(n).padStart(2, '0');
const hhmm = (minutos: number): string => `${pad(Math.floor(minutos / 60))}:${pad(minutos % 60)}`;

/** 1 = segunda … 7 = domingo, da data civil. */
function diaIsoDaSemana(dataCivil: string): number {
  const [y, m, d] = dataCivil.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = domingo
  return dow === 0 ? 7 : dow;
}

function dataValida(y: number, m: number, d: number): string | null {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** A próxima data com este dia do mês, de hoje em diante (pula meses que não têm o dia). */
function proximoDiaDoMes(dia: number, hoje: string): string | null {
  let [y, m] = hoje.split('-').map(Number);
  for (let i = 0; i < 14; i++) {
    const d = dataValida(y, m, dia);
    if (d && d >= hoje) return d;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return null;
}

/** A próxima data com este dia e mês (este ano; se já passou, o do ano que vem). */
function proximaDataDoAno(dia: number, mes: number, hoje: string): string | null {
  const y = Number(hoje.slice(0, 4));
  const esteAno = dataValida(y, mes, dia);
  if (esteAno && esteAno >= hoje) return esteAno;
  return dataValida(y + 1, mes, dia);
}

interface DiaAchado {
  pos: number;
  data: string;
}

/** Todos os dias citados no texto (já normalizado), com a posição. */
function diasCitados(t: string, hoje: string): DiaAchado[] {
  const achados: DiaAchado[] = [];
  const add = (pos: number, data: string | null) => {
    if (data) achados.push({ pos, data });
  };
  const hojeDow = diaIsoDaSemana(hoje);
  const segundaQueVem = somarDiasCivis(hoje, 8 - hojeDow);
  const semanaQueVem = /\b(?:da |na |de )?(?:semana (?:que vem|seguinte|proxima)|proxima semana)\b/.test(t);

  for (const m of t.matchAll(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g)) add(m.index!, dataValida(+m[1], +m[2], +m[3]));
  for (const m of t.matchAll(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?![\d/])/g)) {
    if (m[3]) {
      const ano = m[3].length === 2 ? 2000 + +m[3] : +m[3];
      add(m.index!, dataValida(ano, +m[2], +m[1]));
    } else {
      add(m.index!, proximaDataDoAno(+m[1], +m[2], hoje));
    }
  }
  for (const m of t.matchAll(new RegExp(String.raw`(?<!\d)(\d{1,2})[oº]?\s+de\s+${MES_RE}\b`, 'g'))) {
    add(m.index!, proximaDataDoAno(+m[1], MESES.indexOf(m[2]) + 1, hoje));
  }
  for (const m of t.matchAll(new RegExp(String.raw`\bdia\s+(\d{1,2})[oº]?(?!\d|\s*/|\s*:|\s*h\b|\s+de\s+${MES_RE}\b)`, 'g'))) {
    add(m.index!, proximoDiaDoMes(+m[1], hoje));
  }
  for (const m of t.matchAll(/\bdepois de amanha\b/g)) add(m.index!, somarDiasCivis(hoje, 2));
  for (const m of t.matchAll(/\b(?<!depois de )amanha\b/g)) add(m.index!, somarDiasCivis(hoje, 1));
  for (const m of t.matchAll(/\b(?:hoje|hj)\b/g)) add(m.index!, hoje);
  for (const m of t.matchAll(/\b(?:daqui a|em) (\d{1,2}) dias?\b/g)) add(m.index!, somarDiasCivis(hoje, +m[1]));
  for (const m of t.matchAll(/\b(?:fim|final) de semana\b/g)) add(m.index!, somarDiasCivis(hoje, ((6 - hojeDow + 7) % 7) || 7));

  for (const m of t.matchAll(new RegExp(String.raw`\b${DIA_RE}\b(?!\s+opcao)`, 'g'))) {
    const alvo = DIAS.indexOf(m[1]); // 0 = domingo
    const alvoIso = alvo === 0 ? 7 : alvo;
    if (semanaQueVem) {
      add(m.index!, somarDiasCivis(segundaQueVem, alvoIso - 1));
    } else {
      add(m.index!, somarDiasCivis(hoje, ((alvoIso - hojeDow + 7) % 7) || 7));
    }
  }
  return achados.sort((a, b) => a.pos - b.pos);
}

/** "15h", "15:30", "às 3", "meio-dia" → minutos do dia; `periodo` ajuda "3 da tarde". */
function horaCitada(t: string, periodo: PeriodoPedido | null): number | null {
  if (/\bmeio[- ]?dia\b/.test(t)) return 12 * 60;
  const m =
    /(?<![\d/])(\d{1,2}):(\d{2})(?![\d/])/.exec(t) ??
    /(?<![\d/])(\d{1,2})\s*(?:h|horas?)(?:\s*(\d{2}))?\b/.exec(t) ??
    /\b(?:as|a partir das|depois das|antes das|perto das|por volta das)\s+(\d{1,2})(?![\d/]|\s*(?:dias?|de\b))/.exec(t) ??
    /(?<![\d/])(\d{1,2})\s+da\s+(?:manha|tarde|noite)\b/.exec(t);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? '0');
  if (h > 23 || min > 59) return null;
  // "3 da tarde", "7 da noite": o período diz o relógio de 24h. Sem período, ninguém marca às 3 da madrugada.
  if (h <= 11 && (periodo === 'tarde' || periodo === 'noite')) h += 12;
  else if (h >= 1 && h <= 6 && periodo === null && !/\bmanha\b/.test(t)) h += 12;
  return h * 60 + min;
}

interface Periodo_ {
  periodo: PeriodoPedido | null;
  minutos: number | null;
}

/** "o mais cedo", "o primeiro (horário)", "o quanto antes", "primeira hora": quer o primeiro livre. */
const MAIS_CEDO = /\b(?:(?:o|a|bem)\s+)?mais cedo\b|\b(?:o|a)\s+primeir[oa](?!\s+(?:vez|consulta|dia|semana|opcao))\b|\bprimeiro horario\b|\bprimeira hora\b|\bquanto antes\b|\bassim que (?:der|tiver|possivel)\b/;

/** Período dito com todas as letras: manhã, tarde, noite (não "cedo", não "fim do dia"). */
function periodoExplicito(t: string): PeriodoPedido | null {
  if (/(?<!boa )\bnoite\b|\bnoitinha\b|\bnoturno\b/.test(t)) return 'noite';
  if (/(?<!mais )(?<!muito )(?<!boa )\btarde\b|\btardinha\b|\b(?:depois d[oa]|pos|apos o?)\s*almoco\b/.test(t)) return 'tarde';
  if (/\bmanha\b/.test(t)) return 'manha';
  return null;
}

function periodoCitado(t: string): Periodo_ {
  const tem = (re: RegExp) => re.test(t);
  if (tem(/\b(?:depois d[oa]|pos|apos o?)\s*almoco\b/)) return { periodo: 'tarde', minutos: 13 * 60 };
  if (tem(/\bantes d[oa] almoco\b/)) return { periodo: 'manha', minutos: 11 * 60 };
  if (tem(/\bhora d[oa] almoco\b|\bmeio[- ]?dia\b/)) return { periodo: null, minutos: 12 * 60 };
  if (tem(/\b(?:fim|final) d[ao] tarde\b|\bfim de tarde\b|\btardinha\b/)) return { periodo: 'tarde', minutos: 17 * 60 };
  if (tem(/\b(?:inicio|comeco) d[ao] tarde\b|\bprimeiro horario da tarde\b/)) return { periodo: 'tarde', minutos: 13 * 60 };
  if (tem(/\b(?:fim|final) d[ao] manha\b/)) return { periodo: 'manha', minutos: 11 * 60 };
  // "cedo" só vira manhã quando nenhum outro período foi dito ("tarde, o mais cedo" é tarde).
  if (tem(/\b(?:inicio|comeco) d[ao] manha\b/)) return { periodo: 'manha', minutos: 8 * 60 };
  if (tem(/\bcedo\b|\bcedinho\b|\bprimeira hora\b/) && !periodoExplicito(t)) {
    // "o mais cedo possível" sem período = o primeiro do dia, não "manhã às 8".
    if (MAIS_CEDO.test(t) && !/\bcedinho\b|\bprimeira hora\b/.test(t)) return { periodo: null, minutos: null };
    return { periodo: 'manha', minutos: 8 * 60 };
  }
  if (tem(/\b(?:fim|final) do dia\b|\bultimo horario\b/)) return { periodo: null, minutos: 18 * 60 };
  if (tem(/(?<!boa )\bnoite\b|\bnoitinha\b|\bnoturno\b/)) return { periodo: 'noite', minutos: null };
  if (tem(/\bmanha\b/)) return { periodo: 'manha', minutos: null };
  if (tem(/(?<!mais )(?<!muito )(?<!boa )\btarde\b/)) return { periodo: 'tarde', minutos: null };
  return { periodo: null, minutos: null };
}

/** Em que período do dia cai um horário (mesma divisão de `periodoDoDia`). */
function periodoDeMinutos(min: number): PeriodoPedido | 'meio_dia' {
  if (min < 12 * 60) return 'manha';
  if (min < 13 * 60) return 'meio_dia';
  if (min < 18 * 60) return 'tarde';
  return 'noite';
}

const MARCADOR_DE_CORRECAO = /\b(?:na verdade|melhor(?: ainda)?|quer dizer|pensando bem|corrigindo|prefiro|mudei de ideia|desculpa|ops|opa|ou entao)\b/g;

function interpretarSegmento(t: string, hoje: string): QuandoInterpretado | null {
  const dias = diasCitados(t, hoje);
  const ultimoDia = dias.length > 0 ? dias[dias.length - 1].data : null;

  const { periodo: periodoTxt, minutos: minutosDoPeriodo } = periodoCitado(t);
  const explicita = horaCitada(t, periodoTxt);
  // "o mais cedo"/"o primeiro" sem hora dita: o primeiro livre — nada de "perto das 8" ou "perto das 13".
  // "à tarde, cedo" também: com período dito, "cedo" é o começo DESSE período.
  const maisCedo = explicita === null && (MAIS_CEDO.test(t) || (/\bced(?:o|inho)\b/.test(t) && periodoExplicito(t) !== null));
  let periodo = periodoTxt;
  let minutos = explicita ?? (maisCedo ? null : minutosDoPeriodo);
  if (explicita !== null && periodo !== null) {
    const deFato = periodoDeMinutos(explicita);
    if (deFato !== periodo && deFato !== 'meio_dia') periodo = null;
  }

  let aPartirDe: string | null = null;
  if (!ultimoDia) {
    const hojeDow = diaIsoDaSemana(hoje);
    if (/\b(?:semana (?:que vem|seguinte|proxima)|proxima semana)\b/.test(t)) aPartirDe = somarDiasCivis(hoje, 8 - hojeDow);
    else if (/\b(?:mes que vem|proximo mes)\b/.test(t)) {
      const [y, m] = hoje.split('-').map(Number);
      aPartirDe = m === 12 ? `${y + 1}-01-01` : `${y}-${pad(m + 1)}-01`;
    }
  }

  if (!ultimoDia && !aPartirDe && !periodo && minutos === null && !maisCedo) return null;
  const r: QuandoInterpretado = { dia: ultimoDia, aPartirDe, periodo, horario: minutos === null ? null : hhmm(minutos) };
  if (maisCedo) r.maisCedo = true;
  return r;
}

/**
 * Converte as palavras do lead. `null` = nada de data, período ou hora reconhecido.
 * `agora` e `tz` são explícitos: a conta é no fuso da conta, e o teste fixa o relógio.
 */
export function interpretarQuando(texto: string, agora: Date, tz: string): QuandoInterpretado | null {
  const t = normalizar(String(texto ?? ''));
  if (!t) return null;
  const hoje = formatInTimeZone(agora, tz, 'yyyy-MM-dd');

  // Correção: o que vem depois do ÚLTIMO marcador vence, se disser algo.
  const marcadores = [...t.matchAll(MARCADOR_DE_CORRECAO)];
  if (marcadores.length > 0) {
    const ultimo = marcadores[marcadores.length - 1];
    const depois = t.slice((ultimo.index ?? 0) + ultimo[0].length);
    const corrigido = interpretarSegmento(depois, hoje);
    if (corrigido) {
      // O que a correção não repete (ex.: o período) continua valendo do que veio antes.
      const antes = interpretarSegmento(t.slice(0, ultimo.index ?? 0), hoje);
      if (!antes) return corrigido;
      const r: QuandoInterpretado = {
        dia: corrigido.dia ?? (corrigido.aPartirDe ? null : antes.dia),
        aPartirDe: corrigido.aPartirDe ?? (corrigido.dia ? null : antes.aPartirDe),
        periodo: corrigido.periodo ?? antes.periodo,
        horario: corrigido.horario ?? (corrigido.periodo ? null : antes.horario),
      };
      if (corrigido.horario === null && (corrigido.maisCedo || (antes.maisCedo && !corrigido.periodo))) r.maisCedo = true;
      return r;
    }
  }
  return interpretarSegmento(t, hoje);
}
