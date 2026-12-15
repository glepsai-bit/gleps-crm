/**
 * E7.4 — a política de envio do follow-up, com o relógio na mão do teste.
 * (A integração com o Postgres e o fluxo está em flow.followup-envio.integracao.test.ts.)
 */

import { describe, it, expect } from 'vitest';
import {
  decidirEnvio,
  inicioDoDia,
  lerPolitica,
  validarPolitica,
  POLITICA_PADRAO,
  type EntradaDoVeredito,
} from './followup-politica';

const TZ = 'America/Sao_Paulo'; // UTC-3, sem horário de verão
const h = (iso: string) => new Date(iso);

// Quarta-feira 10/06/2026, 12:00 em São Paulo.
const AGORA = h('2026-06-10T15:00:00Z');
const base = (over: Partial<EntradaDoVeredito> = {}): EntradaDoVeredito => ({
  agora: AGORA,
  timezone: TZ,
  politica: POLITICA_PADRAO,
  ultimaMensagemDoLead: h('2026-06-10T03:00:00Z'), // 12 h antes
  enviadosHoje: 0,
  ...over,
});

describe('decidirEnvio', () => {
  it('dentro da janela de horário, da janela de 24 h e abaixo do teto: envia', () => {
    expect(decidirEnvio(base())).toEqual({ ok: true });
  });

  it('fora da janela de horário (22:00 local): adia para a próxima janela, 08:00 do dia seguinte', () => {
    const v = decidirEnvio(base({ agora: h('2026-06-11T01:00:00Z'), ultimaMensagemDoLead: h('2026-06-10T23:00:00Z') }));
    expect(v).toMatchObject({ ok: false, motivo: 'fora_da_janela_de_horario' });
    if (!v.ok) expect(v.retomarEm!.toISOString()).toBe('2026-06-11T11:00:00.000Z'); // quinta 08:00 local
  });

  it('madrugada (05:00 local) também adia, e domingo cai na segunda', () => {
    const madrugada = decidirEnvio(base({ agora: h('2026-06-10T08:00:00Z'), ultimaMensagemDoLead: h('2026-06-10T06:00:00Z') }));
    expect(madrugada).toMatchObject({ ok: false, motivo: 'fora_da_janela_de_horario' });
    // Domingo 14/06 12:00 local: a janela padrão é segunda a sábado.
    const domingo = decidirEnvio(base({ agora: h('2026-06-14T15:00:00Z'), ultimaMensagemDoLead: h('2026-06-14T10:00:00Z') }));
    expect(domingo).toMatchObject({ ok: false, motivo: 'fora_da_janela_de_horario' });
    if (!domingo.ok) expect(domingo.retomarEm!.toISOString()).toBe('2026-06-15T11:00:00.000Z');
  });

  it('teto diário: com o teto atingido não envia e adia para a primeira janela do dia seguinte', () => {
    const v = decidirEnvio(base({ politica: { ...POLITICA_PADRAO, tetoDiario: 3 }, enviadosHoje: 3 }));
    expect(v).toMatchObject({ ok: false, motivo: 'teto_diario' });
    if (!v.ok) expect(v.retomarEm!.toISOString()).toBe('2026-06-11T11:00:00.000Z');
    // Um abaixo do teto ainda envia.
    expect(decidirEnvio(base({ politica: { ...POLITICA_PADRAO, tetoDiario: 3 }, enviadosHoje: 2 }))).toEqual({ ok: true });
  });

  it('teto 0 desliga o follow-up da conta', () => {
    expect(decidirEnvio(base({ politica: { ...POLITICA_PADRAO, tetoDiario: 0 } }))).toMatchObject({ ok: false, motivo: 'teto_diario' });
  });

  it('janela de 24 h: mais de 24 h desde a última mensagem do lead não envia, e não adia (esperar não ajuda)', () => {
    const v = decidirEnvio(base({ ultimaMensagemDoLead: h('2026-06-09T14:59:00Z') }));
    expect(v).toMatchObject({ ok: false, motivo: 'fora_da_janela_24h' });
    expect((v as { retomarEm?: Date }).retomarEm).toBeUndefined();
    // No limite (24 h exatas) ainda está dentro.
    expect(decidirEnvio(base({ ultimaMensagemDoLead: h('2026-06-09T15:00:00Z') }))).toEqual({ ok: true });
  });

  it('lead que nunca escreveu: sem janela aberta', () => {
    expect(decidirEnvio(base({ ultimaMensagemDoLead: null }))).toMatchObject({ ok: false, motivo: 'fora_da_janela_24h' });
  });

  it('a conta pode liberar a janela de 24 h (bloquearForaDe24h: false); horário e teto continuam valendo', () => {
    const livre = { ...POLITICA_PADRAO, bloquearForaDe24h: false };
    expect(decidirEnvio(base({ politica: livre, ultimaMensagemDoLead: h('2026-06-01T12:00:00Z') }))).toEqual({ ok: true });
    expect(
      decidirEnvio(base({ politica: livre, agora: h('2026-06-11T01:00:00Z'), ultimaMensagemDoLead: h('2026-06-01T12:00:00Z') }))
    ).toMatchObject({ ok: false, motivo: 'fora_da_janela_de_horario' });
  });

  it('a janela 24 h tem precedência sobre o horário: fora das duas, o motivo é a definitiva', () => {
    const v = decidirEnvio(base({ agora: h('2026-06-11T01:00:00Z'), ultimaMensagemDoLead: h('2026-06-08T12:00:00Z') }));
    expect(v).toMatchObject({ ok: false, motivo: 'fora_da_janela_24h' });
  });

  it('o fuso é o da conta: 12:00 em São Paulo é 08:00 em Manaus-3... e dentro; em Tóquio é 00:00 do dia seguinte e fora', () => {
    expect(decidirEnvio(base({ timezone: 'America/Manaus' }))).toEqual({ ok: true }); // 11:00 local
    expect(decidirEnvio(base({ timezone: 'Asia/Tokyo' }))).toMatchObject({ ok: false, motivo: 'fora_da_janela_de_horario' });
  });
});

describe('inicioDoDia', () => {
  it('é a meia-noite local, não a UTC', () => {
    expect(inicioDoDia(h('2026-06-10T15:00:00Z'), TZ).toISOString()).toBe('2026-06-10T03:00:00.000Z');
    // 01:00Z ainda é o dia anterior em São Paulo.
    expect(inicioDoDia(h('2026-06-11T01:00:00Z'), TZ).toISOString()).toBe('2026-06-10T03:00:00.000Z');
  });
});

describe('lerPolitica / validarPolitica', () => {
  it('sem nada gravado: o padrão (08–20, seg–sáb, 50/dia, bloqueia fora de 24 h)', () => {
    expect(lerPolitica(null)).toEqual(POLITICA_PADRAO);
    expect(lerPolitica({ janela: { inicio: 'lixo' }, tetoDiario: -3 })).toEqual(POLITICA_PADRAO);
  });

  it('o gravado vale; campo ausente cai no padrão', () => {
    expect(lerPolitica({ janela: { inicio: '09:00', fim: '18:00', dias: [1, 2, 3, 4, 5] }, tetoDiario: 10 })).toEqual({
      janela: { inicio: '09:00', fim: '18:00', dias: [1, 2, 3, 4, 5] },
      tetoDiario: 10,
      bloquearForaDe24h: true,
    });
  });

  it('a validação estrita recusa hora inválida, janela invertida e teto absurdo, com mensagem em português', () => {
    expect(validarPolitica({ janela: { inicio: '25:00' } }).erros).toEqual(['janela.inicio precisa ser HH:MM']);
    expect(validarPolitica({ janela: { inicio: '20:00', fim: '08:00' } }).erros).toEqual(['janela.fim precisa vir depois de janela.inicio']);
    expect(validarPolitica({ tetoDiario: 5000 }).erros[0]).toMatch(/tetoDiario/);
    expect(validarPolitica({ bloquearForaDe24h: 'sim' }).erros[0]).toMatch(/bloquearForaDe24h/);
  });

  it('atualização parcial preserva o resto', () => {
    const r = validarPolitica({ tetoDiario: 20 }, { ...POLITICA_PADRAO, bloquearForaDe24h: false });
    expect(r.erros).toEqual([]);
    expect(r.politica).toEqual({ ...POLITICA_PADRAO, tetoDiario: 20, bloquearForaDe24h: false });
  });
});
