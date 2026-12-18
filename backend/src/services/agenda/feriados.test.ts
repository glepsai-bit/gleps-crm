/** Correções de 17/12 (item 2) — feriados nacionais e bloqueios, sem banco. */

import { describe, it, expect } from 'vitest';
import { domingoDePascoa, feriadosNacionaisDoAno, motivoDoDiaFechado, linhaDeDiaFechado, validarBloqueios, lerBloqueios } from './feriados';

describe('feriados nacionais', () => {
  it('Páscoa: 2026-04-05, 2027-03-28, 2028-04-16', () => {
    expect(domingoDePascoa(2026)).toBe('2026-04-05');
    expect(domingoDePascoa(2027)).toBe('2027-03-28');
    expect(domingoDePascoa(2028)).toBe('2028-04-16');
  });

  it('fixos e móveis de 2027', () => {
    const f = feriadosNacionaisDoAno(2027);
    expect(f.get('2027-01-01')).toBe('Confraternização Universal');
    expect(f.get('2027-02-08')).toBe('Carnaval');
    expect(f.get('2027-02-09')).toBe('Carnaval');
    expect(f.get('2027-03-26')).toBe('Sexta-feira Santa');
    expect(f.get('2027-05-27')).toBe('Corpus Christi');
    expect(f.get('2027-11-20')).toBe('Dia Nacional de Zumbi e da Consciência Negra');
    expect(f.get('2027-12-25')).toBe('Natal');
    expect(f.has('2027-12-24')).toBe(false);
    expect(f.has('2027-12-31')).toBe(false);
  });

  it('fechado por padrão; `feriadosNacionais: false` abre; bloqueio vence e traz o motivo', () => {
    expect(motivoDoDiaFechado('2026-12-25', undefined)).toBe('feriado: Natal');
    expect(motivoDoDiaFechado('2026-12-25', {})).toBe('feriado: Natal');
    expect(motivoDoDiaFechado('2026-12-25', { feriadosNacionais: false })).toBeNull();
    expect(motivoDoDiaFechado('2026-12-28', {})).toBeNull();
    const recesso = { bloqueios: [{ inicio: '2026-12-24', fim: '2027-01-02', motivo: 'recesso' }] };
    expect(motivoDoDiaFechado('2026-12-24', recesso)).toBe('recesso');
    expect(motivoDoDiaFechado('2027-01-02', recesso)).toBe('recesso');
    expect(motivoDoDiaFechado('2027-01-03', recesso)).toBeNull();
    expect(motivoDoDiaFechado('2026-12-30', { bloqueios: [{ inicio: '2026-12-30', fim: '2026-12-30', motivo: null }] })).toBe('agenda fechada');
  });

  it('a linha que a consulta mostra', () => {
    expect(linhaDeDiaFechado('2026-12-25', 'feriado: Natal')).toBe('25/12 não tem atendimento (feriado: Natal).');
  });
});

describe('bloqueios', () => {
  it('valida: fim ausente = um dia; fim antes do início, data inválida e lista torta são erro', () => {
    expect(validarBloqueios([{ inicio: '2026-12-31', motivo: ' feriado  local ' }])).toEqual({
      bloqueios: [{ inicio: '2026-12-31', fim: '2026-12-31', motivo: 'feriado local' }],
      erros: [],
    });
    expect(validarBloqueios([{ inicio: '2026-12-31', fim: '2026-12-30' }]).erros[0]).toMatch(/vem antes do início/);
    expect(validarBloqueios([{ inicio: '2026-02-30' }]).erros[0]).toMatch(/inicio precisa ser uma data/);
    expect(validarBloqueios({}).erros).toEqual(['agenda.bloqueios precisa ser uma lista']);
    expect(validarBloqueios(undefined)).toEqual({ bloqueios: [], erros: [] });
  });

  it('a leitura do que está gravado descarta o que não tem forma', () => {
    expect(lerBloqueios([{ inicio: '2026-12-31' }, { inicio: 'x' }, 'lixo'])).toEqual([{ inicio: '2026-12-31', fim: '2026-12-31', motivo: null }]);
    expect(lerBloqueios(null)).toEqual([]);
  });
});
