/**
 * E2.7 — o conversor das palavras do lead (módulo puro, relógio fixo).
 *
 * "Agora" = quarta-feira, 16/12/2026, 10:00 em São Paulo (13:00Z). Quinta = 17/12.
 */
import { describe, it, expect } from 'vitest';
import { interpretarQuando } from './quando';

const TZ = 'America/Sao_Paulo';
const AGORA = new Date('2026-12-16T13:00:00Z'); // quarta 16/12/2026 10:00 BRT
const q = (t: string, agora = AGORA) => interpretarQuando(t, agora, TZ);

describe('dia', () => {
  it('hoje, amanhã, depois de amanhã', () => {
    expect(q('hoje')?.dia).toBe('2026-12-16');
    expect(q('amanhã')?.dia).toBe('2026-12-17');
    expect(q('depois de amanhã')?.dia).toBe('2026-12-18');
    expect(q('amanha de manha')).toMatchObject({ dia: '2026-12-17', periodo: 'manha' });
  });

  it('nome do dia é a próxima ocorrência; no mesmo dia da semana, a da semana que vem', () => {
    expect(q('quinta')?.dia).toBe('2026-12-17');
    expect(q('na quinta-feira')?.dia).toBe('2026-12-17');
    expect(q('quinta que vem')?.dia).toBe('2026-12-17');
    expect(q('sábado')?.dia).toBe('2026-12-19');
    expect(q('segunda')?.dia).toBe('2026-12-21');
    expect(q('quarta')?.dia).toBe('2026-12-23');
    expect(q('domingo')?.dia).toBe('2026-12-20');
  });

  it('"da semana que vem" é a semana seguinte (segunda a domingo); sem dia, vira a_partir_de', () => {
    expect(q('quinta da semana que vem')?.dia).toBe('2026-12-24');
    expect(q('semana que vem, na terça')?.dia).toBe('2026-12-22');
    expect(q('segunda da próxima semana')?.dia).toBe('2026-12-21');
    expect(q('semana que vem')).toEqual({ dia: null, aPartirDe: '2026-12-21', periodo: null, horario: null });
    expect(q('mês que vem')?.aPartirDe).toBe('2027-01-01');
  });

  it('"dia 21", "21 de dezembro", "21/12", ISO e "daqui a 3 dias"', () => {
    expect(q('dia 21')?.dia).toBe('2026-12-21');
    expect(q('dia 10')?.dia).toBe('2027-01-10'); // já passou neste mês
    expect(q('dia 16')?.dia).toBe('2026-12-16'); // hoje ainda vale
    expect(q('21 de dezembro')?.dia).toBe('2026-12-21');
    expect(q('dia 5 de março')?.dia).toBe('2027-03-05');
    expect(q('21/12')?.dia).toBe('2026-12-21');
    expect(q('2026-12-30')?.dia).toBe('2026-12-30');
    expect(q('daqui a 3 dias')?.dia).toBe('2026-12-19');
    expect(q('fim de semana')?.dia).toBe('2026-12-19');
  });

  it('dia 31 pula o mês que não tem', () => {
    expect(q('dia 31', new Date('2026-12-16T13:00:00Z'))?.dia).toBe('2026-12-31');
    expect(q('dia 31', new Date('2027-02-10T13:00:00Z'))?.dia).toBe('2027-03-31');
  });

  it('usa o fuso da conta: 23h30 em SP ainda é o mesmo dia, mesmo já sendo o dia seguinte em UTC', () => {
    const tarde = new Date('2026-12-17T02:30:00Z'); // 23:30 de quarta 16/12 em SP
    expect(q('hoje', tarde)?.dia).toBe('2026-12-16');
    expect(q('amanhã', tarde)?.dia).toBe('2026-12-17');
  });
});

describe('período e hora', () => {
  it('manhã, tarde, noite', () => {
    expect(q('de manhã')).toMatchObject({ periodo: 'manha', horario: null });
    expect(q('à tarde')).toMatchObject({ periodo: 'tarde', horario: null });
    expect(q('pela noite')).toMatchObject({ periodo: 'noite', horario: null });
  });

  it('"depois do almoço", "cedo", "fim da tarde", "fim da manhã"', () => {
    expect(q('quinta depois do almoço')).toMatchObject({ dia: '2026-12-17', periodo: 'tarde', horario: '13:00' });
    expect(q('cedo')).toMatchObject({ periodo: 'manha', horario: '08:00' });
    expect(q('sexta bem cedinho')).toMatchObject({ dia: '2026-12-18', periodo: 'manha', horario: '08:00' });
    expect(q('amanhã no fim da tarde')).toMatchObject({ dia: '2026-12-17', periodo: 'tarde', horario: '17:00' });
    expect(q('fim da manhã')).toMatchObject({ periodo: 'manha', horario: '11:00' });
    expect(q('antes do almoço')).toMatchObject({ periodo: 'manha', horario: '11:00' });
    expect(q('na hora do almoço')).toMatchObject({ periodo: null, horario: '12:00' });
  });

  it('retorno 15/12 item 7: período dito vence "cedo"; "o mais cedo"/"o primeiro" = o primeiro livre do período', () => {
    expect(q('quinta-feira à tarde, o mais cedo que tiver')).toEqual({ dia: '2026-12-17', aPartirDe: null, periodo: 'tarde', horario: null, maisCedo: true });
    expect(q('quinta à tarde, o mais cedo')).toMatchObject({ dia: '2026-12-17', periodo: 'tarde', horario: null, maisCedo: true });
    expect(q('sexta de manhã, o primeiro')).toMatchObject({ dia: '2026-12-18', periodo: 'manha', horario: null, maisCedo: true });
    expect(q('o mais cedo possível')).toEqual({ dia: null, aPartirDe: null, periodo: null, horario: null, maisCedo: true });
    expect(q('amanhã à noite, o primeiro horário')).toMatchObject({ dia: '2026-12-17', periodo: 'noite', horario: null, maisCedo: true });
    expect(q('quinta à tarde cedo')).toMatchObject({ periodo: 'tarde', horario: null, maisCedo: true });
    // hora dita vence "o mais cedo"; "cedo" sozinho continua manhã às 8
    expect(q('quinta o mais cedo, umas 15h')).toMatchObject({ periodo: null, horario: '15:00' });
    expect(q('quinta o mais cedo, umas 15h')?.maisCedo).toBeUndefined();
    expect(q('cedo')?.maisCedo).toBeUndefined();
    expect(q('a primeira opção')).toBeNull();
  });

  it('hora explícita: 15h, 15:30, 15h30, às 15, meio-dia, "3 da tarde"', () => {
    expect(q('às 15h')?.horario).toBe('15:00');
    expect(q('15:30')?.horario).toBe('15:30');
    expect(q('15h30')?.horario).toBe('15:30');
    expect(q('às 15')?.horario).toBe('15:00');
    expect(q('meio-dia')?.horario).toBe('12:00');
    expect(q('3 da tarde')).toMatchObject({ periodo: 'tarde', horario: '15:00' });
    expect(q('às 8 da manhã')).toMatchObject({ periodo: 'manha', horario: '08:00' });
    expect(q('7 da noite')).toMatchObject({ periodo: 'noite', horario: '19:00' });
    expect(q('às 3')?.horario).toBe('15:00');
  });

  it('a hora explícita vence a do período, e período que não bate com ela cai', () => {
    expect(q('depois do almoço, às 16h')).toMatchObject({ periodo: 'tarde', horario: '16:00' });
    expect(q('de manhã às 15h')).toMatchObject({ periodo: null, horario: '15:00' });
  });

  it('"boa tarde" e "mais tarde" não são período; "dia 21" não vira hora', () => {
    expect(q('boa tarde, quero na quinta')).toEqual({ dia: '2026-12-17', aPartirDe: null, periodo: null, horario: null });
    expect(q('um pouco mais tarde')).toBeNull();
    expect(q('dia 21')?.horario).toBeNull();
  });
});

describe('correção do lead', () => {
  it('"na verdade quinta" vence o dia dito antes; o período de antes continua', () => {
    expect(q('terça de manhã, na verdade quinta')).toMatchObject({ dia: '2026-12-17', periodo: 'manha' });
    expect(q('pode ser sexta? ops, melhor sábado à tarde')).toMatchObject({ dia: '2026-12-19', periodo: 'tarde' });
  });

  it('vários dias sem marcador: vale o último ("terça não, quinta")', () => {
    expect(q('terça não, quinta')?.dia).toBe('2026-12-17');
    expect(q('segunda ou terça')?.dia).toBe('2026-12-22');
  });

  it('período corrigido apaga a hora de antes; "melhor" sem data não atrapalha', () => {
    expect(q('quinta às 10h, na verdade à tarde')).toMatchObject({ dia: '2026-12-17', periodo: 'tarde', horario: null });
    expect(q('qual o melhor horário na sexta?')?.dia).toBe('2026-12-18');
  });

  it('dia novo na correção cancela a_partir_de de antes, e vice-versa', () => {
    expect(q('semana que vem, na verdade quinta')).toMatchObject({ dia: '2026-12-17', aPartirDe: null });
  });
});

describe('o que não é pedido', () => {
  it('lixo, vazio e "segunda opção" não viram dia', () => {
    expect(q('')).toBeNull();
    expect(q('quando der')).toBeNull();
    expect(q('a segunda opção')).toBeNull();
    expect(q('quero a segunda')?.dia).toBe('2026-12-21');
  });
});
