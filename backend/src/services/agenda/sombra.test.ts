/**
 * ETAPA G — o calendário em memória da sombra: uma reserva por conversa,
 * que sobrevive ao turno e não vaza pra outra conversa.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { calendarioSombra } from './sombra';

const horario = (rotulo: string, produtoId = 'p-1') => ({
  horarioId: `h-${rotulo}`,
  profissionalId: 'u-1',
  produtoId,
  inicio: new Date('2026-10-20T18:00:00Z'),
  fim: new Date('2026-10-20T18:30:00Z'),
  rotulo,
  profissional: 'Dr. Carlos',
  servico: 'Consulta',
});
/** A reserva fingida, como o serviço a guarda. */
const reserva = (rotulo: string, produtoId = 'p-1') => ({
  ...horario(rotulo, produtoId),
  expiraEm: new Date(Date.now() + 60_000),
  criadaEm: new Date(),
});

beforeEach(() => calendarioSombra.__limparTudo());

describe('calendarioSombra', () => {
  it('a reserva fica guardada na chave e a nova substitui a anterior', () => {
    calendarioSombra.reservar('c1', reserva('A'));
    expect(calendarioSombra.pendente('c1')?.rotulo).toBe('A');
    calendarioSombra.reservar('c1', reserva('B'));
    expect(calendarioSombra.pendente('c1')?.rotulo).toBe('B');
    // Outra conversa não enxerga nada.
    expect(calendarioSombra.pendente('c2')).toBeNull();
  });

  it('confirmar limpa a pendente e deixa a marcada; cancelar tira a marcada; limpar apaga tudo', () => {
    calendarioSombra.reservar('c1', reserva('A'));
    calendarioSombra.confirmar('c1', horario('A'));
    expect(calendarioSombra.pendente('c1')).toBeNull();
    expect(calendarioSombra.marcada('c1')?.rotulo).toBe('A');
    calendarioSombra.cancelar('c1');
    expect(calendarioSombra.marcada('c1')).toBeNull();
    calendarioSombra.reservar('c1', reserva('C'));
    calendarioSombra.limpar('c1');
    expect(calendarioSombra.pendente('c1')).toBeNull();
  });
});

describe('calendarioSombra — remarcar', () => {
  it('troca a reunião marcada e não mexe na reserva pendente da conversa (como fora da sombra)', () => {
    calendarioSombra.confirmar('c1', horario('A'));
    calendarioSombra.reservar('c1', reserva('B', 'p-2'));
    calendarioSombra.remarcar('c1', horario('C'));
    expect(calendarioSombra.marcada('c1')?.rotulo).toBe('C');
    expect(calendarioSombra.pendente('c1')?.rotulo).toBe('B');
    // Outra conversa segue sem nada.
    expect(calendarioSombra.marcada('c2')).toBeNull();
  });
});

/*
  02/12 — AS FALAS DESDE A RESERVA. Em sombra nada é enviado nem gravado, e a
  trava do valor (`agenda.exigirReserva`) precisa saber o que o agente disse ao
  lead depois de reservar.
*/
describe('calendarioSombra — o que o agente disse desde a reserva', () => {
  it('só guarda fala depois de haver reserva, e só para o serviço reservado', () => {
    // Conversa que nunca reservou: nada é guardado (nem estado é criado).
    calendarioSombra.registrarFala('c1', 'Oi! A avaliação é R$ 150,00.');
    expect(calendarioSombra.falasDesdeAReserva('c1', 'p-1')).toEqual([]);

    calendarioSombra.reservar('c1', reserva('A'));
    // O que foi dito ANTES da reserva não conta.
    expect(calendarioSombra.falasDesdeAReserva('c1', 'p-1')).toEqual([]);

    calendarioSombra.registrarFala('c1', '  Reservei. A avaliação é R$ 150,00. Confirmo?  ');
    calendarioSombra.registrarFala('c1', '');
    expect(calendarioSombra.falasDesdeAReserva('c1', 'p-1')).toEqual(['Reservei. A avaliação é R$ 150,00. Confirmo?']);
    // Outro serviço e outra conversa não enxergam.
    expect(calendarioSombra.falasDesdeAReserva('c1', 'p-2')).toEqual([]);
    expect(calendarioSombra.falasDesdeAReserva('c2', 'p-1')).toEqual([]);
  });

  it('trocar de horário no MESMO serviço mantém as falas (o lead já ouviu o valor); reservar OUTRO serviço zera', () => {
    calendarioSombra.reservar('c1', reserva('A'));
    calendarioSombra.registrarFala('c1', 'A avaliação é R$ 150,00.');
    calendarioSombra.reservar('c1', reserva('B'));
    expect(calendarioSombra.falasDesdeAReserva('c1', 'p-1')).toEqual(['A avaliação é R$ 150,00.']);

    calendarioSombra.reservar('c1', reserva('C', 'p-2'));
    expect(calendarioSombra.falasDesdeAReserva('c1', 'p-1')).toEqual([]);
    expect(calendarioSombra.falasDesdeAReserva('c1', 'p-2')).toEqual([]);
  });

  it('tem teto: guarda as 30 falas mais recentes, cada uma cortada em 4000 caracteres', () => {
    calendarioSombra.reservar('c1', reserva('A'));
    for (let i = 1; i <= 35; i++) calendarioSombra.registrarFala('c1', `fala ${i}`);
    const falas = calendarioSombra.falasDesdeAReserva('c1', 'p-1');
    expect(falas).toHaveLength(30);
    expect(falas[0]).toBe('fala 6');
    expect(falas[29]).toBe('fala 35');

    calendarioSombra.registrarFala('c1', 'x'.repeat(5000));
    expect(calendarioSombra.falasDesdeAReserva('c1', 'p-1').at(-1)).toHaveLength(4000);
  });

  it('limpar a conversa leva as falas junto', () => {
    calendarioSombra.reservar('c1', reserva('A'));
    calendarioSombra.registrarFala('c1', 'R$ 150,00');
    calendarioSombra.limpar('c1');
    expect(calendarioSombra.falasDesdeAReserva('c1', 'p-1')).toEqual([]);
  });

  it('E6.7 — a memória gravada fica na conversa, por escopo, e some no limpar', () => {
    calendarioSombra.gravarMemoria('c1', 'memoria', 'decisor', { v: 'sócia' });
    calendarioSombra.gravarMemoria('c1', 'sessao', 'objecao', { v: 'preço' });
    expect(calendarioSombra.memoria('c1', 'memoria')).toEqual({ decisor: { v: 'sócia' } });
    expect(calendarioSombra.memoria('c1', 'sessao')).toEqual({ objecao: { v: 'preço' } });
    expect(calendarioSombra.memoria('c2', 'memoria')).toEqual({});
    calendarioSombra.limpar('c1');
    expect(calendarioSombra.memoria('c1', 'memoria')).toEqual({});
  });
});
