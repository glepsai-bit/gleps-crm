/**
 * E2.1/E2.2 — a oferta da conversa e o bloco <estado>, sem banco.
 */

import { describe, it, expect } from 'vitest';
import {
  formatarEstado,
  horarioDaOpcao,
  lerOferta,
  lerOpcao,
  mandouOpcao,
  ofertaContem,
  recusaDeOpcao,
  validadeDaOferta,
  type HorarioDaOferta,
  type OfertaDaConversa,
} from './oferta';

const TZ = 'America/Sao_Paulo';
// 15/12/2026 14:00 em São Paulo (terça-feira).
const CONSULTA = new Date('2026-12-15T17:00:00Z');

const h = (n: number, inicio: string, over: Partial<HorarioDaOferta> = {}): HorarioDaOferta => ({
  n,
  id: `id-${n}`,
  profissionalId: 'u-nat',
  profissional: 'Dra. Natiele',
  produtoId: 'p-1',
  servico: 'Clareamento',
  inicio,
  ...over,
});

const oferta = (): OfertaDaConversa => ({
  horarios: [h(1, '2026-12-22T11:00:00Z'), h(2, '2026-12-22T11:30:00Z'), h(3, '2026-12-22T12:00:00Z')],
  consultadoEm: CONSULTA,
  validaAte: validadeDaOferta(CONSULTA, TZ),
});

describe('validadeDaOferta', () => {
  it('vale até o fim do dia SEGUINTE, no fuso da conta', () => {
    expect(validadeDaOferta(CONSULTA, TZ).toISOString()).toBe('2026-12-17T02:59:59.999Z'); // 16/12 23:59:59 em São Paulo
    // Consulta às 23:30 de um dia: o "dia seguinte" é o do relógio da conta, não o UTC.
    expect(validadeDaOferta(new Date('2026-12-16T02:30:00Z'), TZ).toISOString()).toBe('2026-12-17T02:59:59.999Z');
  });
});

describe('lerOferta', () => {
  it('sem oferta: nenhuma', () => {
    expect(lerOferta(null, CONSULTA)).toMatchObject({ situacao: 'nenhuma', horarios: [], total: 0 });
  });

  it('válida: devolve os horários futuros com a numeração ORIGINAL', () => {
    const l = lerOferta(oferta(), new Date('2026-12-16T12:00:00Z'));
    expect(l.situacao).toBe('valida');
    expect(l.total).toBe(3);
    expect(l.horarios.map((x) => x.n)).toEqual([1, 2, 3]);

    // O horário 1 já passou: o 2 continua sendo o 2.
    const parcial = lerOferta({ ...oferta(), validaAte: new Date('2026-12-23T02:59:59Z') }, new Date('2026-12-22T11:10:00Z'));
    expect(parcial.situacao).toBe('valida');
    expect(parcial.horarios.map((x) => x.n)).toEqual([2, 3]);
    expect(parcial.total).toBe(3);
  });

  it('vence depois do fim do dia seguinte; informa quando venceu', () => {
    const l = lerOferta(oferta(), new Date('2026-12-17T03:00:00Z'));
    expect(l.situacao).toBe('vencida');
    expect(l.horarios).toEqual([]);
    expect(l.total).toBe(3);
    expect(l.venceuEm?.toISOString()).toBe('2026-12-17T02:59:59.999Z');
  });

  it('vence quando todos os horários já passaram (o que veio primeiro)', () => {
    const o: OfertaDaConversa = { ...oferta(), horarios: [h(1, '2026-12-15T18:00:00Z'), h(2, '2026-12-15T18:30:00Z')] };
    const l = lerOferta(o, new Date('2026-12-15T19:00:00Z'));
    expect(l.situacao).toBe('vencida');
    expect(l.venceuEm?.toISOString()).toBe('2026-12-15T18:30:00.000Z');
  });
});

describe('opcao', () => {
  it('lerOpcao: inteiro ≥ 1, número ou texto; o resto é null', () => {
    expect(lerOpcao(2)).toBe(2);
    expect(lerOpcao('3')).toBe(3);
    expect(lerOpcao(' 1 ')).toBe(1);
    for (const ruim of [0, -1, 1.5, 'dois', '', null, undefined, NaN, {}]) expect(lerOpcao(ruim)).toBeNull();
  });

  it('mandouOpcao: ausente, null e vazio não contam; lixo conta (vira recusa)', () => {
    expect(mandouOpcao(undefined)).toBe(false);
    expect(mandouOpcao(null)).toBe(false);
    expect(mandouOpcao('  ')).toBe(false);
    expect(mandouOpcao(0)).toBe(true);
    expect(mandouOpcao('segundo')).toBe(true);
  });

  it('horarioDaOpcao: só em oferta válida e dentro da lista', () => {
    const l = lerOferta(oferta(), new Date('2026-12-16T12:00:00Z'));
    expect(horarioDaOpcao(l, 2)?.id).toBe('id-2');
    expect(horarioDaOpcao(l, 4)).toBeNull();
    expect(horarioDaOpcao(l, null)).toBeNull();
    expect(horarioDaOpcao(lerOferta(oferta(), new Date('2026-12-18T12:00:00Z')), 2)).toBeNull();
  });

  it('as recusas: fora da lista, vencida e sem oferta — só dado, sem instrução de conversa', () => {
    const valida = lerOferta(oferta(), new Date('2026-12-16T12:00:00Z'));
    expect(recusaDeOpcao('reservei', 4, valida, TZ)).toBe('NÃO reservei: a última oferta tem 3 opções; a opção 4 não está nela. Consulte os horários de novo.');
    expect(recusaDeOpcao('marquei', null, valida, TZ)).toBe('NÃO marquei: a última oferta tem 3 opções; a opção informada não é um número. Consulte os horários de novo.');
    const vencida = lerOferta(oferta(), new Date('2026-12-18T12:00:00Z'));
    expect(recusaDeOpcao('reservei', 2, vencida, TZ)).toBe('NÃO reservei: a última oferta tem 3 opções e venceu em 16/12 23:59. Consulte os horários de novo.');
    expect(recusaDeOpcao('reservei', 1, lerOferta(null, CONSULTA), TZ)).toBe('NÃO reservei: esta conversa não tem oferta de horários. Consulte os horários.');
    const uma = lerOferta({ ...oferta(), horarios: [h(1, '2026-12-22T11:00:00Z')] }, new Date('2026-12-16T12:00:00Z'));
    expect(recusaDeOpcao('reservei', 2, uma, TZ)).toContain('tem 1 opção;');
  });

  it('ofertaContem compara profissional, serviço e hora', () => {
    const o = oferta();
    expect(ofertaContem(o, { profissionalId: 'u-nat', produtoId: 'p-1', inicio: new Date('2026-12-22T11:30:00Z') })).toBe(true);
    expect(ofertaContem(o, { profissionalId: 'u-nat', produtoId: 'p-1', inicio: new Date('2026-12-22T13:00:00Z') })).toBe(false);
    expect(ofertaContem(o, { profissionalId: 'u-outra', produtoId: 'p-1', inicio: new Date('2026-12-22T11:30:00Z') })).toBe(false);
    expect(ofertaContem(o, { profissionalId: 'u-nat', produtoId: 'p-2', inicio: new Date('2026-12-22T11:30:00Z') })).toBe(false);
  });
});

describe('formatarEstado', () => {
  const base = {
    tz: TZ,
    agora: new Date('2026-12-15T17:05:00Z'),
    oferta: lerOferta(oferta(), new Date('2026-12-15T17:05:00Z')),
    pendente: null,
    marcadas: [],
    valorJaInformado: 'não' as const,
  };

  it('o formato do backlog: fase oferta, horários numerados sem id, validade', () => {
    expect(formatarEstado(base)).toBe(
      [
        '<estado>',
        'fase: oferta',
        'horarios_oferecidos (válidos até 16/12 23:59):',
        '  1. terça, 22/12, 08:00, Dra. Natiele',
        '  2. terça, 22/12, 08:30, Dra. Natiele',
        '  3. terça, 22/12, 09:00, Dra. Natiele',
        'reserva_pendente: nenhuma',
        'agendamento: nenhum',
        'valor_ja_informado: não',
        '</estado>',
      ].join('\n')
    );
    expect(formatarEstado(base)).not.toContain('id-');
  });

  it('descoberta sem nada; oferta vencida não aparece', () => {
    const vazio = formatarEstado({ ...base, oferta: lerOferta(null, base.agora), valorJaInformado: 'não se aplica' });
    expect(vazio).toContain('fase: descoberta');
    expect(vazio).toContain('horarios_oferecidos: nenhum');
    const vencida = formatarEstado({ ...base, oferta: lerOferta(oferta(), new Date('2026-12-20T12:00:00Z')) });
    expect(vencida).toContain('fase: descoberta');
    expect(vencida).not.toContain('terça, 22/12');
  });

  it('reserva pendente sem oferta válida ainda é fase oferta; vencida diz que venceu', () => {
    const pendente = { inicio: new Date('2026-12-22T11:30:00Z'), profissional: 'Dra. Natiele', servico: 'Clareamento', expiraEm: new Date('2026-12-15T17:10:00Z'), vencida: false };
    const e = formatarEstado({ ...base, oferta: lerOferta(null, base.agora), pendente });
    expect(e).toContain('fase: oferta');
    expect(e).toContain('reserva_pendente: terça, 22/12, 08:30, Dra. Natiele, Clareamento (segura até às 14:10)');
    // PLT-02: vencida aparece como vencida, não "nenhuma".
    expect(formatarEstado({ ...base, pendente: { ...pendente, vencida: true } })).toContain(
      'reserva_pendente: vencida (terça, 22/12, 08:30, Dra. Natiele, Clareamento; venceu às 14:10)'
    );
  });

  it('agendamento: fase agendado vence a oferta, com "(marcado)"', () => {
    const e = formatarEstado({ ...base, marcadas: [{ inicio: new Date('2026-12-22T11:30:00Z'), profissional: 'Dra. Natiele', servico: 'Clareamento' }], valorJaInformado: 'sim' });
    expect(e).toContain('fase: agendado');
    expect(e).toContain('agendamento: terça, 22/12, 08:30, Dra. Natiele, Clareamento (marcado)');
    expect(e).toContain('valor_ja_informado: sim');
  });

  it('sábado e domingo saem sem "-feira"', () => {
    const e = formatarEstado({ ...base, oferta: lerOferta({ ...oferta(), horarios: [h(1, '2026-12-19T13:00:00Z'), h(2, '2026-12-20T13:00:00Z')] }, base.agora) });
    expect(e).toContain('1. sábado, 19/12, 10:00');
    expect(e).toContain('2. domingo, 20/12, 10:00');
  });
});
