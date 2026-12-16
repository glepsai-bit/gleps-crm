import { describe, it, expect } from 'vitest';
import { lerOfertaDoTurno, mesmaOferta, ofertaQueFica, serializarOfertaDoTurno, type OfertaDoTurno } from './oferta-do-turno';
import type { OfertaDaConversa } from './oferta';

const oferta = (consultadoEm: string, ids: string[]): OfertaDaConversa => ({
  horarios: ids.map((id, i) => ({
    n: i + 1,
    id,
    profissionalId: 'u-1',
    profissional: 'Dra. Ana',
    produtoId: 'p-1',
    servico: 'Limpeza',
    inicio: new Date(Date.parse('2026-12-17T11:00:00Z') + i * 3600_000).toISOString(),
  })),
  consultadoEm: new Date(consultadoEm),
  validaAte: new Date('2026-12-18T02:59:59.999Z'),
});

const TURNO: OfertaDoTurno = {
  lugar: { accountId: 'acc', conversationId: 'conv', chaveDeSombra: null, shadow: false },
  tz: 'America/Sao_Paulo',
  antes: oferta('2026-12-16T10:00:00Z', ['a-1']),
  consultada: oferta('2026-12-16T12:00:00Z', ['c-1', 'c-2', 'c-3']),
};

describe('ofertaQueFica (item 5, spec 16/12)', () => {
  it('sem horário na mensagem: a de antes; dúvida: a lista inteira; vistos: só eles', () => {
    expect(ofertaQueFica(TURNO, { tipo: 'sem_horario' })).toBe(TURNO.antes);
    expect(ofertaQueFica({ ...TURNO, antes: null }, { tipo: 'sem_horario' })).toBeNull();
    expect(ofertaQueFica(TURNO, { tipo: 'incerto', motivo: 'x' })).toBe(TURNO.consultada);
    const vistos = [{ ...TURNO.consultada.horarios[2], n: 1 }];
    expect(ofertaQueFica(TURNO, { tipo: 'vistos', horarios: vistos })).toEqual({ ...TURNO.consultada, horarios: vistos });
  });
});

describe('mesmaOferta', () => {
  it('mesma consulta, mesmos horários com os mesmos números', () => {
    expect(mesmaOferta(null, null)).toBe(true);
    expect(mesmaOferta(TURNO.antes, null)).toBe(false);
    expect(mesmaOferta(TURNO.consultada, { ...TURNO.consultada, horarios: [...TURNO.consultada.horarios] })).toBe(true);
    expect(mesmaOferta(TURNO.consultada, { ...TURNO.consultada, horarios: TURNO.consultada.horarios.slice(1) })).toBe(false);
    const renumerada = TURNO.consultada.horarios.map((h, i, a) => ({ ...a[a.length - 1 - i], n: i + 1 }));
    expect(mesmaOferta(TURNO.consultada, { ...TURNO.consultada, horarios: renumerada })).toBe(false);
    expect(mesmaOferta(TURNO.antes, { ...TURNO.antes!, consultadoEm: new Date(0) })).toBe(false);
  });
});

describe('serializar / ler a descrição do turno (variáveis do run)', () => {
  it('ida e volta pelo JSON do run devolve a mesma descrição', () => {
    const json = JSON.parse(JSON.stringify(serializarOfertaDoTurno(TURNO)));
    expect(lerOfertaDoTurno(json)).toEqual(TURNO);
    const semAntes = JSON.parse(JSON.stringify(serializarOfertaDoTurno({ ...TURNO, antes: null })));
    expect(lerOfertaDoTurno(semAntes)).toEqual({ ...TURNO, antes: null });
  });

  it('defensivo: ausente, nula ou com outra forma → null', () => {
    const bom = JSON.parse(JSON.stringify(serializarOfertaDoTurno(TURNO)));
    expect(lerOfertaDoTurno(undefined)).toBeNull();
    expect(lerOfertaDoTurno(null)).toBeNull();
    expect(lerOfertaDoTurno('x')).toBeNull();
    expect(lerOfertaDoTurno({ ...bom, tz: '' })).toBeNull();
    expect(lerOfertaDoTurno({ ...bom, lugar: { accountId: 'acc' } })).toBeNull();
    expect(lerOfertaDoTurno({ ...bom, consultada: { ...bom.consultada, horarios: [] } })).toBeNull();
    expect(lerOfertaDoTurno({ ...bom, consultada: { ...bom.consultada, consultadoEm: 'ontem' } })).toBeNull();
    expect(lerOfertaDoTurno({ ...bom, consultada: { ...bom.consultada, horarios: [{ n: 1 }] } })).toBeNull();
    // `antes` com forma errada não é "não havia oferta": a descrição inteira não serve.
    expect(lerOfertaDoTurno({ ...bom, antes: { horarios: 'x' } })).toBeNull();
  });
});
