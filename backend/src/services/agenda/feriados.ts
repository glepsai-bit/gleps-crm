/**
 * Correções de 17/12 (item 2) — dias em que a agenda NÃO atende.
 *
 * A consulta ofereceu 25/12 (Natal) às 8h, e não havia como fechar um dia. Agora:
 * - feriados nacionais fechados por padrão para todo agente, os móveis incluídos
 *   (Carnaval segunda e terça, Sexta-feira Santa, Corpus Christi). O spec desliga
 *   com `agenda.feriadosNacionais: false`;
 * - `agenda.bloqueios[]` = { inicio, fim, motivo }: recesso, feriado local. Datas
 *   civis AAAA-MM-DD no fuso da conta, `fim` inclusivo (ausente = só `inicio`).
 *
 * Puro: sem banco. A consulta pula o dia fechado, e reservar, agendar e remarcar
 * recusam horário nele (`validarHorario`).
 */

/** Um período em que a agenda fica fechada. Datas civis, fim inclusivo. */
export interface BloqueioDaAgenda {
  inicio: string;
  fim: string;
  motivo: string | null;
}

/** O que fecha dias na agenda de um agente. Ausente = feriados nacionais fechados, sem bloqueio. */
export interface FechamentosDaAgenda {
  /** `false` desliga os feriados nacionais. Ausente/true = fechados. */
  feriadosNacionais?: boolean;
  bloqueios?: BloqueioDaAgenda[];
}

export const MAX_BLOQUEIOS = 100;
const MAX_MOTIVO = 120;

const pad = (n: number): string => String(n).padStart(2, '0');

/** Data civil AAAA-MM-DD + n dias. */
function somarDias(data: string, dias: number): string {
  const [y, m, d] = data.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + dias)).toISOString().slice(0, 10);
}

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher, calendário gregoriano). */
export function domingoDePascoa(ano: number): string {
  const a = ano % 19;
  const b = Math.floor(ano / 100);
  const c = ano % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31);
  const dia = ((h + l - 7 * m + 114) % 31) + 1;
  return `${ano}-${pad(mes)}-${pad(dia)}`;
}

const FIXOS: [string, string][] = [
  ['01-01', 'Confraternização Universal'],
  ['04-21', 'Tiradentes'],
  ['05-01', 'Dia do Trabalho'],
  ['09-07', 'Independência do Brasil'],
  ['10-12', 'Nossa Senhora Aparecida'],
  ['11-02', 'Finados'],
  ['11-15', 'Proclamação da República'],
  // Lei 14.759/2023: feriado nacional desde 2024.
  ['11-20', 'Dia Nacional de Zumbi e da Consciência Negra'],
  ['12-25', 'Natal'],
];

const cache = new Map<number, Map<string, string>>();

/** Os feriados nacionais do ano: data civil → nome. Inclui os móveis. */
export function feriadosNacionaisDoAno(ano: number): Map<string, string> {
  const pronto = cache.get(ano);
  if (pronto) return pronto;
  const mapa = new Map<string, string>();
  for (const [mmdd, nome] of FIXOS) {
    if (mmdd === '11-20' && ano < 2024) continue;
    mapa.set(`${ano}-${mmdd}`, nome);
  }
  const pascoa = domingoDePascoa(ano);
  mapa.set(somarDias(pascoa, -48), 'Carnaval');
  mapa.set(somarDias(pascoa, -47), 'Carnaval');
  mapa.set(somarDias(pascoa, -2), 'Sexta-feira Santa');
  mapa.set(somarDias(pascoa, 60), 'Corpus Christi');
  cache.set(ano, mapa);
  return mapa;
}

/**
 * Por que o dia está fechado — "feriado: Natal", o motivo do bloqueio, "agenda fechada" — ou `null`
 * se atende. `data` = AAAA-MM-DD no fuso da conta.
 */
export function motivoDoDiaFechado(data: string, f: FechamentosDaAgenda | null | undefined): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return null;
  for (const b of f?.bloqueios ?? []) {
    if (data >= b.inicio && data <= b.fim) return b.motivo?.trim() || 'agenda fechada';
  }
  if (f?.feriadosNacionais !== false) {
    const nome = feriadosNacionaisDoAno(Number(data.slice(0, 4))).get(data);
    if (nome) return `feriado: ${nome}`;
  }
  return null;
}

/** "25/12 não tem atendimento (feriado: Natal)." — a linha que a consulta mostra ao modelo. */
export function linhaDeDiaFechado(data: string, motivo: string): string {
  return `${data.slice(8, 10)}/${data.slice(5, 7)} não tem atendimento (${motivo}).`;
}

function dataCivilValida(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const t = s.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return null;
  const [y, m, d] = t.split('-').map(Number);
  const u = new Date(Date.UTC(y, m - 1, d));
  return u.getUTCFullYear() === y && u.getUTCMonth() === m - 1 && u.getUTCDate() === d ? t : null;
}

/**
 * Validação estrita (spec, tela). `fim` ausente = um dia só; `fim` antes de `inicio` é erro.
 */
export function validarBloqueios(raw: unknown, campo = 'agenda.bloqueios'): { bloqueios: BloqueioDaAgenda[]; erros: string[] } {
  if (raw === undefined || raw === null) return { bloqueios: [], erros: [] };
  if (!Array.isArray(raw)) return { bloqueios: [], erros: [`${campo} precisa ser uma lista`] };
  if (raw.length > MAX_BLOQUEIOS) return { bloqueios: [], erros: [`${campo}: no máximo ${MAX_BLOQUEIOS}`] };
  const erros: string[] = [];
  const bloqueios: BloqueioDaAgenda[] = [];
  raw.forEach((b, i) => {
    const nome = `${campo}[${i}]`;
    if (!b || typeof b !== 'object' || Array.isArray(b)) {
      erros.push(`${nome} precisa ser um objeto { inicio, fim, motivo }`);
      return;
    }
    const o = b as Record<string, unknown>;
    const inicio = dataCivilValida(o.inicio);
    if (!inicio) {
      erros.push(`${nome}.inicio precisa ser uma data AAAA-MM-DD`);
      return;
    }
    const temFim = o.fim !== undefined && o.fim !== null && o.fim !== '';
    const fim = temFim ? dataCivilValida(o.fim) : inicio;
    if (!fim) {
      erros.push(`${nome}.fim precisa ser uma data AAAA-MM-DD`);
      return;
    }
    if (fim < inicio) {
      erros.push(`${nome}: o fim (${fim}) vem antes do início (${inicio})`);
      return;
    }
    if (o.motivo !== undefined && o.motivo !== null && typeof o.motivo !== 'string') {
      erros.push(`${nome}.motivo precisa ser texto`);
      return;
    }
    const motivo = typeof o.motivo === 'string' && o.motivo.trim() ? o.motivo.trim().replace(/\s+/g, ' ').slice(0, MAX_MOTIVO) : null;
    bloqueios.push({ inicio, fim, motivo });
  });
  return { bloqueios, erros };
}

/** Leitura tolerante do que está gravado no agente: o que não tem forma de bloqueio fica de fora. */
export function lerBloqueios(raw: unknown): BloqueioDaAgenda[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_BLOQUEIOS).flatMap((b) => validarBloqueios([b]).bloqueios);
}
