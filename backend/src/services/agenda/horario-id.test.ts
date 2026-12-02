/**
 * O ID DE HORÁRIO — assinado, opaco e preso à conversa.
 *
 * O caso que este módulo existe para recusar foi medido (26/11–02/12): o id
 * era base64 de `profissional|produto|ISO`, o modelo leu, trocou a hora UTC
 * pela local (`T16:00` → `T13:00`) e a plataforma reservou 10h para quem pediu
 * 13h — o id alterado descrevia outro horário LIVRE. "Conferir se o horário é
 * válido" não pega isso; só "este id foi entregue por mim, nesta conversa".
 */

import { describe, it, expect, afterEach } from 'vitest';
import { codificarHorario, decodificarHorario } from './horario-id';

const CANDIDATOS = { profissionalIds: ['u-marina', 'u-ana'], produtoIds: ['p-botox', 'p-limpeza'] };
const vinculo = (conversa: string | null = 'conv-1', accountId = 'acc-1') => ({ accountId, conversa });
const horario = (iso = '2026-12-03T16:00:00.000Z', profissionalId = 'u-marina', produtoId = 'p-botox') => ({
  profissionalId,
  produtoId,
  inicio: new Date(iso),
});

const SEGREDO = process.env.JWT_SECRET;
afterEach(() => {
  process.env.JWT_SECRET = SEGREDO;
});

describe('id de horário', () => {
  it('vai e volta sem perder nada, é curto e sempre o mesmo para o mesmo horário na mesma conversa', () => {
    const id = codificarHorario(horario(), vinculo());
    expect(id).toMatch(/^[a-z2-7]{20}$/);
    expect(decodificarHorario(id, vinculo(), CANDIDATOS)).toEqual(horario());
    expect(codificarHorario(horario(), vinculo())).toBe(id);

    // Qualquer par (profissional, serviço) que o agente pode marcar.
    for (const profissionalId of CANDIDATOS.profissionalIds) {
      for (const produtoId of CANDIDATOS.produtoIds) {
        const h = horario('2026-12-08T17:30:00.000Z', profissionalId, produtoId);
        expect(decodificarHorario(codificarHorario(h, vinculo()), vinculo(), CANDIDATOS)).toEqual(h);
      }
    }
  });

  it('não é legível: nem o profissional, nem o serviço, nem a hora aparecem — e horários vizinhos não têm ids parecidos', () => {
    const id13h = codificarHorario(horario('2026-12-03T16:00:00.000Z'), vinculo());
    const id1330 = codificarHorario(horario('2026-12-03T16:30:00.000Z'), vinculo());
    const decodificado = Buffer.from(id13h, 'base64').toString('utf8');
    expect(decodificado).not.toContain('u-marina');
    expect(decodificado).not.toContain('2026');
    expect(id13h).not.toContain('marina');

    // Não há "a parte da hora" para corrigir: meia hora depois, o id é outro por inteiro.
    const iguais = [...id13h].filter((c, i) => c === id1330[i]).length;
    expect(iguais).toBeLessThan(8);
  });

  it('ALTERADO é recusado: trocar qualquer caractere por qualquer outro nunca dá um id válido', () => {
    const id = codificarHorario(horario(), vinculo());
    const alfabeto = 'abcdefghijklmnopqrstuvwxyz234567';
    let aceitos = 0;
    let testados = 0;
    for (let i = 0; i < id.length; i++) {
      for (const c of alfabeto) {
        if (c === id[i]) continue;
        testados++;
        if (decodificarHorario(id.slice(0, i) + c + id.slice(i + 1), vinculo(), CANDIDATOS)) aceitos++;
      }
    }
    expect(testados).toBe(20 * 31);
    expect(aceitos).toBe(0);
  });

  it('o caso medido: o id no formato antigo, com a hora "corrigida" para outro horário livre, não vale', () => {
    // O que o modelo mandava: base64 de profissional|produto|ISO, com T16:00 trocado por T13:00.
    const antigo = (iso: string) => Buffer.from(`u-marina|p-botox|${iso}`, 'utf8').toString('base64url');
    expect(decodificarHorario(antigo('2026-12-03T13:00:00.000Z'), vinculo(), CANDIDATOS)).toBeNull();
    expect(decodificarHorario(antigo('2026-12-03T16:00:00.000Z'), vinculo(), CANDIDATOS)).toBeNull();
    expect(decodificarHorario(Buffer.from('u-marina|p-botox|2026-12-03T13:00:00.000Z').toString('base64'), vinculo(), CANDIDATOS)).toBeNull();
  });

  it('só vale na conversa e na conta em que foi entregue', () => {
    const id = codificarHorario(horario(), vinculo('conv-1'));
    expect(decodificarHorario(id, vinculo('conv-2'), CANDIDATOS)).toBeNull();
    expect(decodificarHorario(id, vinculo(null), CANDIDATOS)).toBeNull();
    expect(decodificarHorario(id, vinculo('conv-1', 'acc-2'), CANDIDATOS)).toBeNull();

    // O id da tela de regras (sem conversa) não reserva em conversa nenhuma.
    const semConversa = codificarHorario(horario(), vinculo(null));
    expect(decodificarHorario(semConversa, vinculo('conv-1'), CANDIDATOS)).toBeNull();
    // Mas vale onde também não há conversa (teste de agente): null e '' são o mesmo "sem conversa".
    expect(decodificarHorario(semConversa, vinculo(null), CANDIDATOS)).toEqual(horario());
    expect(decodificarHorario(semConversa, vinculo(''), CANDIDATOS)).toEqual(horario());

    // Em sombra a conversa é a chave do calendário em memória.
    const daSimulacao = codificarHorario(horario(), vinculo('sim:abc'));
    expect(decodificarHorario(daSimulacao, vinculo('sim:abc'), CANDIDATOS)).toEqual(horario());
    expect(decodificarHorario(daSimulacao, vinculo('sim:outra'), CANDIDATOS)).toBeNull();
  });

  it('profissional ou serviço que o agente não pode (mais) marcar: o id deixa de valer', () => {
    const id = codificarHorario(horario('2026-12-03T16:00:00.000Z', 'u-ana', 'p-limpeza'), vinculo());
    expect(decodificarHorario(id, vinculo(), CANDIDATOS)).not.toBeNull();
    expect(decodificarHorario(id, vinculo(), { profissionalIds: ['u-marina'], produtoIds: ['p-limpeza'] })).toBeNull();
    expect(decodificarHorario(id, vinculo(), { profissionalIds: ['u-ana'], produtoIds: ['p-botox'] })).toBeNull();
    expect(decodificarHorario(id, vinculo(), { profissionalIds: [], produtoIds: [] })).toBeNull();
  });

  it('tolera o que o modelo faz sem querer (espaço em volta, maiúsculas) e recusa lixo', () => {
    const id = codificarHorario(horario(), vinculo());
    expect(decodificarHorario(`  ${id.toUpperCase()}\n`, vinculo(), CANDIDATOS)).toEqual(horario());

    for (const lixo of ['', 'abc', 'quinta-14h', `${id}a`, id.slice(0, 19), `${id.slice(0, 19)}1`, `${id.slice(0, 19)}-`, 'sim:' + id]) {
      expect(decodificarHorario(lixo, vinculo(), CANDIDATOS)).toBeNull();
    }
    expect(decodificarHorario(undefined as unknown as string, vinculo(), CANDIDATOS)).toBeNull();
    expect(decodificarHorario(42 as unknown as string, vinculo(), CANDIDATOS)).toBeNull();
  });

  it('trocar o segredo do servidor invalida os ids em trânsito (o modelo consulta de novo); sem segredo, não assina', () => {
    const id = codificarHorario(horario(), vinculo());
    process.env.JWT_SECRET = 'outro-segredo-de-teste-com-32-caracteres-ou-mais';
    expect(decodificarHorario(id, vinculo(), CANDIDATOS)).toBeNull();
    expect(codificarHorario(horario(), vinculo())).not.toBe(id);

    process.env.JWT_SECRET = '';
    expect(() => codificarHorario(horario(), vinculo())).toThrow(/JWT_SECRET/);
  });

  it('horário que um id não representa é erro de quem chama, não id errado', () => {
    expect(() => codificarHorario(horario('1960-01-01T00:00:00.000Z'), vinculo())).toThrow(/fora do intervalo/);
    expect(() => codificarHorario({ ...horario(), inicio: new Date(NaN) }, vinculo())).toThrow(/fora do intervalo/);
  });
});
