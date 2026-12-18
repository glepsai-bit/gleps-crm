import { describe, it, expect } from 'vitest';
import { fromZonedTime } from 'date-fns-tz';
import { lerHorariosDaMensagem, type LeituraDaMensagem } from './oferta-vista';
import { rotuloDoHorario } from './horarios';
import type { HorarioDaOferta } from './oferta';

const TZ = 'America/Sao_Paulo';
// Terça, 15/12/2026, 10h em São Paulo: quinta = 17/12, sexta = 18/12.
const AGORA = fromZonedTime('2026-12-15T10:00:00', TZ);

const SIGLA: Record<string, string> = { '15': 'ter', '16': 'qua', '17': 'qui', '18': 'sex', '19': 'sab', '21': 'seg', '22': 'ter22', '24': 'qui24' };

/** Um horário da oferta; o id é legível ("qui 08:00") para o teste ler o resultado. */
function vaga(n: number, local: string, profissional = 'Dr. Carlos', profissionalId = 'carlos'): HorarioDaOferta {
  const sufixo = profissionalId === 'carlos' ? '' : ` ${profissionalId}`;
  return {
    n,
    id: `${SIGLA[local.slice(8, 10)]} ${local.slice(11, 16)}${sufixo}`,
    profissionalId,
    profissional,
    produtoId: 'limpeza',
    servico: 'Limpeza',
    inicio: fromZonedTime(local, TZ).toISOString(),
  };
}
const oferta = (...locais: string[]) => locais.map((l, i) => vaga(i + 1, l));
const qui = (hm: string) => `2026-12-17T${hm}`;
const sex = (hm: string) => `2026-12-18T${hm}`;

const ler = (o: HorarioDaOferta[], msg: string, agora = AGORA) => lerHorariosDaMensagem(o, msg, TZ, agora);

/** `vistos` como "n:id" — o número novo e o horário que ele aponta. */
function vistos(r: LeituraDaMensagem): string[] {
  if (r.tipo !== 'vistos') throw new Error(`esperava "vistos", veio ${JSON.stringify(r)}`);
  return r.horarios.map((h) => `${h.n}:${h.id}`);
}

describe('lerHorariosDaMensagem — aceite da spec (item 5, 16/12)', () => {
  const OFERTA = oferta(qui('08:00'), qui('11:30'), qui('13:00'));

  it('mensagem sem horário → sem_horario (v25, "SDR: lead frio", r2): o <estado> seguinte fica sem oferta nova', () => {
    expect(ler(OFERTA, 'O que você gostaria de melhorar no seu sorriso?')).toEqual({ tipo: 'sem_horario' });
    expect(ler(OFERTA, 'Posso ajudar em algo mais?')).toEqual({ tipo: 'sem_horario' });
  });

  it('nada entregue (texto vazio) → sem_horario', () => {
    expect(ler(OFERTA, '')).toEqual({ tipo: 'sem_horario' });
    expect(ler(OFERTA, '   ')).toEqual({ tipo: 'sem_horario' });
  });
});

describe('formatos de hora', () => {
  it.each([
    ['Quinta: **09:00**', 'qui 09:00'],
    ['Quinta: 09h', 'qui 09:00'],
    ['Quinta: 9:00h', 'qui 09:00'],
    ['Quinta: 14:30hs', 'qui 14:30'],
    ['Quinta às 8h00min', 'qui 08:00'],
    ['Quinta às 9h30', 'qui 09:30'],
    ['Na quinta, só às 14.', 'qui 14:00'],
    ['Quinta às 14 horas', 'qui 14:00'],
    ['Na quinta, 9 e meia', 'qui 09:30'],
    ['Na quinta, 14 e 30', 'qui 14:30'],
    ['Na quinta, 13h e 30', 'qui 13:30'],
    ['Na quinta às 2 da tarde', 'qui 14:00'],
    ['Na quinta às 8 da noite', 'qui 20:00'],
    ['Na quinta às 9 da manhã', 'qui 09:00'],
    ['Na quinta ao meio-dia', 'qui 12:00'],
    ['Na quinta, meio dia e meia', 'qui 12:30'],
    ['_Quinta_ às *9h*', 'qui 09:00'],
  ])('%s → %s', (msg, esperado) => {
    const o = oferta(qui('08:00'), qui('09:00'), qui('09:30'), qui('12:00'), qui('12:30'), qui('13:30'), qui('14:00'), qui('14:30'), qui('20:00'));
    expect(vistos(ler(o, msg))).toEqual([`1:${esperado}`]);
  });

  it('"às N" seguido de pontuação e listas de números soltos depois de uma hora', () => {
    const o = oferta(qui('08:00'), qui('10:00'), qui('14:00'));
    const tres = ['1:qui 08:00', '2:qui 10:00', '3:qui 14:00'];
    expect(vistos(ler(o, 'Na quinta tenho às 8, às 10 ou às 14. Qual prefere?'))).toEqual(tres);
    expect(vistos(ler(o, 'Na quinta tenho às 8, 10 e 14h.'))).toEqual(tres);
    expect(vistos(ler(o, 'Quinta: 8h, 10 ou 14'))).toEqual(tres);
    expect(vistos(ler(o, 'Quinta: 8h/10h/14h'))).toEqual(tres);
    expect(vistos(ler(o, 'Quinta: 08:00 | 10:00 | 14:00'))).toEqual(tres);
  });

  it('"N e M" com M até 23 são duas horas; "8h e 10" que não está na oferta, mas 8h e 10h estão → incerto', () => {
    expect(vistos(ler(oferta(qui('09:00'), qui('15:00')), 'Na quinta, às 9 e 15'))).toEqual(['1:qui 09:00', '2:qui 15:00']);
    expect(ler(oferta(qui('08:00'), qui('10:00')), 'Tenho 8h e 10 na quinta').tipo).toBe('incerto');
    expect(ler(oferta(qui('09:15')), 'Na quinta, às 9 e 15').tipo).toBe('incerto');
  });

  it('nunca é hora: data, preço, telefone, porcentagem, ordinal, contagem', () => {
    const o = oferta(qui('01:00'), qui('01:30'), qui('09:00'), qui('12:00'), qui('17:00'));
    for (const msg of [
      'A limpeza custa R$ 9,00.',
      'O valor fica em 150,00.',
      'Fica para 17/12?',
      'Fica para 17/12/2026?',
      'Fica para 2026-12-17?',
      'Qualquer coisa, ligue no (11) 98888-7777.',
      'Hoje tem 10% de desconto.',
      'É o 1º passo, a 2ª etapa vem depois.',
      'Temos 2 vagas e 3 opções.',
      'Veja as 3 opções.',
      'Entre os dias 14 e 30 a agenda está cheia.',
    ]) {
      expect(ler(o, msg), msg).toEqual({ tipo: 'sem_horario' });
    }
  });

  it('"Qual das 2?" e "2 à tarde" são contagem, não hora', () => {
    const o = oferta(qui('09:00'), qui('14:00'));
    expect(vistos(ler(o, 'Tenho 9h ou 14h na quinta. Qual das 2 você prefere?'))).toEqual(['1:qui 09:00', '2:qui 14:00']);
    expect(ler(o, 'Na quinta tenho 3 horários de manhã e 2 à tarde. Qual período prefere?')).toEqual({ tipo: 'sem_horario' });
  });

  it('hora por extenso ou com ponto não é lida: aparecendo, incerto (nem sem_horario nem um vistos pela metade)', () => {
    const o = oferta(qui('08:30'), qui('09:00'), qui('10:00'), qui('13:00'));
    expect(ler(o, 'Quinta às nove, pode ser?').tipo).toBe('incerto');
    expect(ler(o, 'Na quinta, às nove ou às 10h.').tipo).toBe('incerto');
    expect(ler(o, 'Quinta à uma da tarde?').tipo).toBe('incerto');
    expect(ler(o, 'Quinta às 8.30, pode ser?').tipo).toBe('incerto');
    expect(ler(o, 'Quinta 8.30h, pode ser?').tipo).toBe('incerto');
    // Artigo sem crase, contagem, número com ponto sem cara de hora e frase de funcionamento não disparam.
    expect(ler(o, 'Quer fazer as duas?')).toEqual({ tipo: 'sem_horario' });
    expect(ler(o, 'Pode responder às duas perguntas?')).toEqual({ tipo: 'sem_horario' });
    expect(ler(o, 'O valor é 8.30 por sessão.')).toEqual({ tipo: 'sem_horario' });
    expect(vistos(ler(o, 'Funcionamos até às nove da noite. Tenho quinta às 10h.'))).toEqual(['1:qui 10:00']);
  });
});

describe('formatos de mensagem: o dia antes ou depois da hora', () => {
  const A = oferta(qui('08:00'), qui('14:00'), sex('08:00'));
  const QUI8_QUI14_SEX8 = ['1:qui 08:00', '2:qui 14:00', '3:sex 08:00'];

  it('(a) "1. 08:00 (quinta, 17/12)": o dia vem DEPOIS de cada hora', () => {
    const msg = 'Tenho estes horários:\n1. 08:00 (quinta, 17/12)\n2. 14:00 (quinta, 17/12)\n3. 08:00 (sexta, 18/12)';
    expect(vistos(ler(A, msg))).toEqual(QUI8_QUI14_SEX8);
  });

  it('(b) "• 8h – quinta-feira"', () => {
    expect(vistos(ler(A, '• 8h – quinta-feira\n• 14h – quinta-feira\n• 8h – sexta-feira'))).toEqual(QUI8_QUI14_SEX8);
  });

  it('(c) "às 8h ou às 14h na quinta, ou às 8h na sexta": o dia vale para as horas antes dele', () => {
    expect(vistos(ler(A, 'Tenho às 8h ou às 14h na quinta, ou às 8h na sexta'))).toEqual(QUI8_QUI14_SEX8);
  });

  it('(d) "9h na quinta ou 14h na sexta" e (e) "às 09:00 de quinta (17/12) ou às 14:00 de sexta (18/12)"', () => {
    const D = oferta(qui('08:00'), qui('09:00'), qui('14:00'), sex('09:00'), sex('14:00'));
    expect(vistos(ler(D, 'Tenho 9h na quinta ou 14h na sexta, qual fica melhor?'))).toEqual(['1:qui 09:00', '2:sex 14:00']);
    expect(vistos(ler(D, 'Posso às 09:00 de quinta (17/12) ou às 14:00 de sexta (18/12).'))).toEqual(['1:qui 09:00', '2:sex 14:00']);
  });

  it('o dia ANTES das horas vale para todas até o próximo dia ("Quinta (17/12): 08:00, 11:30 ou 13:00")', () => {
    const o = oferta(qui('08:00'), qui('11:30'), qui('13:00'), sex('08:00'), sex('14:00'));
    expect(vistos(ler(o, 'Quinta (17/12): 08:00, 11:30 ou 13:00'))).toEqual(['1:qui 08:00', '2:qui 11:30', '3:qui 13:00']);
    const msg = 'Quinta (17/12):\n1. 08:00\n2. 11:30\nSexta (18/12):\n3. 14:00';
    expect(vistos(ler(o, msg))).toEqual(['1:qui 08:00', '2:qui 11:30', '3:sex 14:00']);
  });

  it('(g) "a segunda às 11h30" é a segunda opção, não segunda-feira', () => {
    const o = oferta(qui('08:00'), qui('11:30'), qui('13:00'));
    expect(vistos(ler(o, 'Na quinta tenho duas opções: a primeira às 8h e a segunda às 11h30.'))).toEqual(['1:qui 08:00', '2:qui 11:30']);
    expect(vistos(ler(o, 'Na quinta tenho às 8h ou às 13h. A segunda opção é mais tranquila.'))).toEqual(['1:qui 08:00', '2:qui 13:00']);
    // "segunda-feira" e "na segunda" são o dia.
    const seg = oferta('2026-12-21T09:00', qui('09:00'));
    expect(vistos(ler(seg, 'Pode ser a segunda-feira às 9h?'))).toEqual(['1:seg 09:00']);
    expect(vistos(ler(seg, 'Na segunda às 9h'))).toEqual(['1:seg 09:00']);
  });

  it('(l) as linhas da ferramenta copiadas, e o rótulo da ferramenta dentro da frase (como os testes de integração montam)', () => {
    const o = oferta(qui('08:00'), qui('09:00'), qui('10:00'));
    const rotulo = (h: HorarioDaOferta) => rotuloDoHorario(new Date(h.inicio), TZ);
    expect(rotulo(o[1])).toBe('quinta-feira, 17/12 às 09:00');
    const ids = ['k23h45abcde234567xyz', 'q7mn2ab34cd56ef7gh2i'];
    const linhas = [o[0], o[1]].map((h, i) => `${i + 1}. ${rotulo(h)} | com ${h.profissional} | id ${ids[i]}`).join('\n');
    expect(vistos(ler(o, `Tenho estes horários:\n${linhas}`))).toEqual(['1:qui 08:00', '2:qui 09:00']);
    expect(vistos(ler(o, `Tenho ${rotulo(o[1])}. Pode ser?`))).toEqual(['1:qui 09:00']);
    expect(vistos(ler(o, `Tenho ${rotulo(o[1])}. Serve?`))).toEqual(['1:qui 09:00']);
    expect(vistos(ler(o, `Posso ${rotulo(o[2])} ou ${rotulo(o[0])}?`))).toEqual(['1:qui 10:00', '2:qui 08:00']);
  });

  it('dias coordenados valem juntos ("quinta e sexta às 9h", "9h na quinta e na sexta")', () => {
    const o = oferta(qui('09:00'), sex('09:00'), qui('14:00'));
    expect(vistos(ler(o, 'Tenho quinta e sexta às 9h'))).toEqual(['1:qui 09:00', '2:sex 09:00']);
    expect(vistos(ler(o, 'Tenho 9h na quinta e na sexta'))).toEqual(['1:qui 09:00', '2:sex 09:00']);
  });

  it('dia da semana e data juntos são um dia; a data decide', () => {
    const o = oferta(qui('09:00'), '2026-12-24T09:00');
    expect(ler(o, 'Na quinta às 9h').tipo).toBe('incerto'); // duas quintas na oferta
    expect(vistos(ler(o, 'Na quinta (17/12) às 9h'))).toEqual(['1:qui 09:00']);
    expect(vistos(ler(o, 'Dia 24 às 09:00'))).toEqual(['1:qui24 09:00']);
    // A data depois da hora confirma o dia de antes: não é ambiguidade.
    expect(vistos(ler(oferta(qui('09:00')), 'Quinta às 9h (17/12)'))).toEqual(['1:qui 09:00']);
  });
});

describe('o que não é oferta', () => {
  it('(h) frase de funcionamento e fim de faixa', () => {
    expect(ler(oferta(qui('08:00'), sex('08:00'), sex('18:00')), 'Nosso horário é das 8h às 18h. Prefere manhã ou tarde?')).toEqual({
      tipo: 'sem_horario',
    });
    expect(vistos(ler(oferta(qui('08:00'), qui('10:00')), 'Quinta das 8h às 10h'))).toEqual(['1:qui 08:00']);
    expect(vistos(ler(oferta(qui('14:00'), qui('15:00')), 'Tenho quinta das 14h às 15h'))).toEqual(['1:qui 14:00']);
    expect(vistos(ler(oferta(qui('08:00'), qui('10:00'), qui('14:00'), qui('16:00')), 'Quinta: 8-10h ou 14-16h'))).toEqual([
      '1:qui 08:00',
      '2:qui 14:00',
    ]);
  });

  it('frase de funcionamento ao lado da oferta: só a oferta conta', () => {
    const o = oferta(qui('08:00'), qui('09:00'), qui('14:00'));
    expect(vistos(ler(o, 'Atendemos das 8h às 18h. Na quinta tenho 9h ou 14h.'))).toEqual(['1:qui 09:00', '2:qui 14:00']);
    expect(vistos(ler(o, 'Posso agendar seu atendimento para quinta às 9h?'))).toEqual(['1:qui 09:00']);
  });

  it('hora solta da oferta numa frase de funcionamento ("Atendemos na quinta às 9h") → incerto, não sem_horario', () => {
    expect(ler(oferta(qui('09:00'), qui('14:00')), 'Atendemos na quinta às 9h e às 14h.').tipo).toBe('incerto');
  });

  it('janela longa sem frase de funcionamento ("das 8h às 18h") é disponibilidade em aberto → incerto', () => {
    expect(ler(oferta(qui('08:00')), 'O horário é das 8h às 18h.').tipo).toBe('incerto');
  });

  it('(o) duração', () => {
    const o = oferta(qui('01:00'), qui('01:30'), qui('02:00'), qui('13:00'), qui('14:00'));
    for (const msg of ['São 1h30 de procedimento.', 'A consulta dura 1 hora.', 'O procedimento leva 2h.', 'Duração de 1h.']) {
      expect(ler(o, msg), msg).toEqual({ tipo: 'sem_horario' });
    }
  });

  it('(k) só horário em aberto ("a partir das 14h") → incerto', () => {
    const r = ler(oferta(qui('14:00'), qui('15:00')), 'Na quinta tenho a partir das 14h.');
    expect(r.tipo).toBe('incerto');
  });

  it('qualificador ao lado de um horário: o horário fica, o qualificador sai', () => {
    const o = oferta(qui('09:00'), qui('09:30'));
    expect(vistos(ler(o, 'Reservei quinta às 9h. A reserva fica segura até as 9h30.'))).toEqual(['1:qui 09:00']);
  });

  it('(q) hora que não está na oferta é ignorada ("não tenho 15h")', () => {
    expect(vistos(ler(oferta(qui('08:00'), qui('10:00')), 'Na quinta não tenho 15h, só 08:00'))).toEqual(['1:qui 08:00']);
  });
});

describe('na dúvida, incerto', () => {
  it('(i) hora sem dia que a oferta tem em mais de um dia → incerto; num dia só → vistos', () => {
    const r = ler(oferta(qui('08:00'), sex('08:00')), 'Tenho 08:00, serve?');
    expect(r.tipo).toBe('incerto');
    expect(vistos(ler(oferta(qui('08:00'), qui('10:00')), 'Tenho 08:00, serve?'))).toEqual(['1:qui 08:00']);
  });

  it('hora da oferta, mas não no dia que a mensagem liga a ela → incerto', () => {
    expect(ler(oferta(qui('09:00'), sex('14:00')), 'Na quinta tenho 14h').tipo).toBe('incerto');
  });

  it('estilos misturados na mesma mensagem: o dia da hora fica ambíguo → incerto', () => {
    expect(ler(oferta(qui('09:00'), qui('14:00'), sex('14:00')), 'Na quinta tenho 9h. Também tenho 14h na sexta.').tipo).toBe('incerto');
    expect(ler(oferta(sex('08:00'), qui('09:00'), sex('09:00')), 'Na sexta tenho 8h, ou 9h na quinta').tipo).toBe('incerto');
    expect(ler(oferta(qui('09:00'), qui('14:00'), sex('09:00')), 'Na quinta tenho às 9h e 14h, e também na sexta.').tipo).toBe('incerto');
  });

  it('dias coordenados entre horas dos dois lados ("9h na quinta, e na sexta tenho 14h") → incerto', () => {
    const o = oferta(qui('09:00'), sex('09:00'), qui('14:00'), sex('14:00'));
    expect(ler(o, 'Tenho 9h na quinta, e na sexta tenho 14h').tipo).toBe('incerto');
  });

  it('faixa de dias ("de segunda a sexta às 9h") → incerto', () => {
    expect(ler(oferta(qui('09:00'), sex('09:00')), 'Tenho de segunda a sexta às 9h').tipo).toBe('incerto');
  });

  it('dia da semana e data que não batem ("quinta, 18/12") → incerto', () => {
    expect(ler(oferta(sex('09:00')), 'Tenho quinta, 18/12 às 9h').tipo).toBe('incerto');
  });

  it('"às 2" sem período, com 14:00 na oferta → incerto (pode ser 14h)', () => {
    expect(ler(oferta(qui('14:00'), qui('15:00')), 'Na quinta à tarde tenho às 2 ou às 3').tipo).toBe('incerto');
    expect(vistos(ler(oferta(qui('08:00'), qui('20:00')), 'Na quinta às 8'))).toEqual(['1:qui 08:00']);
  });

  it('a frase só olha para frente dentro dela: "Tenho 9h ou 14h. Na sexta só 8h." não põe 9h na sexta', () => {
    const o = oferta(qui('09:00'), qui('14:00'), sex('08:00'));
    expect(vistos(ler(o, 'Tenho 9h ou 14h. Na sexta só 8h.'))).toEqual(['1:qui 09:00', '2:qui 14:00', '3:sex 08:00']);
    expect(ler(oferta(qui('09:00'), sex('09:00'), sex('08:00')), 'Tenho 9h. Na sexta só 8h.').tipo).toBe('incerto');
  });

  it('fuso inválido ou horário malformado → incerto (nunca lança)', () => {
    expect(lerHorariosDaMensagem(oferta(qui('09:00')), 'Quinta às 9h', 'Fuso/Invalido', AGORA).tipo).toBe('incerto');
    const malformado = [{ ...vaga(1, qui('09:00')), inicio: 'ontem' }, vaga(2, qui('09:00'))];
    expect(ler(malformado, 'Quinta às 9h').tipo).toBe('incerto');
  });
});

describe('profissional', () => {
  const J = [vaga(1, qui('15:00'), 'Dr. Carlos', 'carlos'), vaga(2, qui('15:00'), 'Dra. Ana Souza', 'ana')];

  it('(j) profissional citado na frase da hora restringe a ele; sem profissional, os dois', () => {
    expect(vistos(ler(J, 'quinta às 15:00 com a Dra. Ana'))).toEqual(['1:qui 15:00 ana']);
    expect(vistos(ler(J, 'quinta às 15:00 com a Souza'))).toEqual(['1:qui 15:00 ana']);
    expect(vistos(ler(J, 'quinta às 15:00'))).toEqual(['1:qui 15:00', '2:qui 15:00 ana']);
  });

  it('profissional citado na linha da hora ("Dra. Ana" na mesma linha, em outra frase)', () => {
    expect(vistos(ler(J, 'Quinta às 15:00. Com a Dra. Ana.'))).toEqual(['1:qui 15:00 ana']);
  });

  it('profissional citado longe da hora, com dois profissionais na mesma hora → incerto', () => {
    expect(ler(J, 'Com a Dra. Ana:\n• quinta às 15:00').tipo).toBe('incerto');
  });

  it('dois profissionais na frase da hora e os dois têm a hora → incerto', () => {
    const o = [...J, vaga(3, sex('10:00'), 'Dr. Carlos', 'carlos')];
    expect(ler(o, 'A Dra. Ana tem quinta às 15:00 e o Dr. Carlos tem sexta às 10:00').tipo).toBe('incerto');
  });

  it('nome é palavra inteira: letra que a normalização não reduz ("Łucja") conta; "semana" não cita a Ana', () => {
    const o = [vaga(1, qui('15:00'), 'Dr. Carlos', 'carlos'), vaga(2, qui('15:00'), 'Dra. Łucja', 'lucja')];
    expect(vistos(ler(o, 'quinta às 15:00 com a Dra. Łucja'))).toEqual(['1:qui 15:00 lucja']);
    expect(vistos(ler(J, 'Nesta semana, quinta às 15:00'))).toEqual(['1:qui 15:00', '2:qui 15:00 ana']);
  });

  it('profissional citado que não tem a hora → incerto', () => {
    expect(ler([vaga(1, qui('15:00'), 'Dr. Carlos', 'carlos'), vaga(2, qui('16:00'), 'Dra. Ana', 'ana')], 'Quinta às 15:00 com a Dra. Ana').tipo).toBe(
      'incerto'
    );
  });
});

describe('(m) hoje, amanhã, depois de amanhã — no fuso da conta', () => {
  const o = oferta('2026-12-16T09:00', qui('09:00'));

  it('relativos a AGORA', () => {
    expect(vistos(ler(o, 'Amanhã às 9h, pode ser?'))).toEqual(['1:qua 09:00']);
    expect(vistos(ler(o, 'Depois de amanhã às 9h'))).toEqual(['1:qui 09:00']);
    expect(vistos(ler(oferta('2026-12-15T15:00', qui('15:00')), 'Hoje às 15h'))).toEqual(['1:ter 15:00']);
  });

  it('perto da meia-noite: 02:30 UTC de 16/12 ainda é 15/12 em São Paulo, então "amanhã" é 16/12', () => {
    const quaseMeiaNoite = new Date('2026-12-16T02:30:00Z');
    expect(vistos(ler(o, 'Amanhã às 9h', quaseMeiaNoite))).toEqual(['1:qua 09:00']);
    expect(ler(o, 'Hoje às 9h', quaseMeiaNoite).tipo).toBe('incerto'); // hoje = 15/12: 9h não está nesse dia
  });

  it('"amanhã (quinta)": os dois têm de bater', () => {
    expect(vistos(ler(oferta(qui('09:00')), 'Amanhã (quinta) às 9h', fromZonedTime('2026-12-16T10:00', TZ)))).toEqual(['1:qui 09:00']);
    expect(ler(oferta(qui('09:00')), 'Amanhã (quinta) às 9h').tipo).toBe('incerto');
  });
});

describe('ordem, números e cópias', () => {
  it('(p) a ordem é a da mensagem: o 3 da ferramenta citado antes do 1 vira o 1', () => {
    const o = oferta(qui('08:00'), qui('10:00'), qui('14:00'));
    expect(vistos(ler(o, 'Tenho 14h ou 8h na quinta.'))).toEqual(['1:qui 14:00', '2:qui 08:00']);
  });

  it('a primeira vez vale: horário repetido não duplica', () => {
    const o = oferta(qui('09:00'), qui('14:00'));
    expect(vistos(ler(o, 'Tenho 9h na quinta. Confirmando: quinta às 9h?'))).toEqual(['1:qui 09:00']);
  });

  it('devolve cópias renumeradas e não altera a entrada', () => {
    const o = oferta(qui('08:00'), qui('10:00'), qui('14:00'));
    const antes = JSON.parse(JSON.stringify(o));
    const r = ler(o, 'Na quinta: 14h ou 10h');
    expect(r.tipo).toBe('vistos');
    if (r.tipo !== 'vistos') return;
    expect(r.horarios.map((h) => h.n)).toEqual([1, 2]);
    expect(r.horarios[0]).toEqual({ ...o[2], n: 1 });
    expect(r.horarios[0]).not.toBe(o[2]);
    expect(o).toEqual(antes);
  });
});

describe('retorno da revisão: mensagens comuns de agente que liam errado', () => {
  it('hora fora da oferta no começo ("Às 15h não tenho, mas…") não decide o estilo: 9h fica na quinta', () => {
    const o = oferta(qui('09:00'), sex('09:00'), sex('14:00'));
    for (const msg of [
      'Às 15h não tenho, mas tenho quinta às 9h ou sexta às 14h.',
      'Você pediu 15h, mas só tenho quinta às 9h ou sexta às 14h.',
      'O horário das 15h já foi preenchido, mas tenho quinta às 9h ou sexta às 14h 😊',
      'Não tenho 15h, mas tenho quinta às 9h ou sexta às 14h',
    ]) {
      expect(vistos(ler(o, msg)), msg).toEqual(['1:qui 09:00', '2:sex 14:00']);
    }
    // Com dia na própria oração, a hora fora da oferta mostra o estilo (hora antes do dia).
    const p = oferta(qui('09:00'), sex('09:00'), '2026-12-19T14:00');
    expect(vistos(ler(p, 'Às 15h não tenho na quinta, mas tenho 9h na sexta ou 14h no sábado.'))).toEqual(['1:sex 09:00', '2:sab 14:00']);
  });

  it('número solto que abre lista fechada por hora ("9 ou 10h", "8, 10 ou 14h"): a lista inteira', () => {
    const o = oferta(qui('08:00'), qui('09:00'), qui('10:00'), qui('14:00'));
    expect(vistos(ler(o, 'Na quinta tenho 9 ou 10h. Qual prefere?'))).toEqual(['1:qui 09:00', '2:qui 10:00']);
    expect(vistos(ler(o, 'Na quinta tenho 8, 10 ou 14h.'))).toEqual(['1:qui 08:00', '2:qui 10:00', '3:qui 14:00']);
    expect(vistos(ler(o, 'Quinta: 8, 10 e 14h'))).toEqual(['1:qui 08:00', '2:qui 10:00', '3:qui 14:00']);
    expect(vistos(ler(o, 'Na quinta consigo 9 ou 10 horas'))).toEqual(['1:qui 09:00', '2:qui 10:00']);
    // Contagem não abre lista.
    expect(ler(o, 'Tenho 2 ou 3 horários na quinta')).toEqual({ tipo: 'sem_horario' });
  });

  it('período no fim da lista vale para os números até ele ("2 ou 3 da tarde"), não para os da manhã antes', () => {
    const o = oferta(qui('08:00'), qui('10:00'), qui('14:00'), qui('15:00'));
    expect(vistos(ler(o, 'Na quinta tenho às 2 ou 3 da tarde'))).toEqual(['1:qui 14:00', '2:qui 15:00']);
    expect(vistos(ler(o, 'Na quinta tenho às 8, às 10 ou 2 da tarde'))).toEqual(['1:qui 08:00', '2:qui 10:00', '3:qui 14:00']);
  });

  it('lista com marcador de traço em linhas seguidas não é faixa ("- 08:00\\n- 09:00")', () => {
    const o = oferta(qui('08:00'), qui('09:00'), sex('14:00'), sex('15:00'));
    const msg = 'Quinta-feira (17/12):\n- 08:00\n- 09:00\n\nSexta-feira (18/12):\n- 14:00\n- 15:00';
    expect(vistos(ler(o, msg))).toEqual(['1:qui 08:00', '2:qui 09:00', '3:sex 14:00', '4:sex 15:00']);
    expect(vistos(ler(o, 'Quinta:\n– 8h\n– 9h'))).toEqual(['1:qui 08:00', '2:qui 09:00']);
    // Na mesma linha, continua faixa.
    expect(vistos(ler(o, 'Na quinta: 08:00 - 09:00'))).toEqual(['1:qui 08:00']);
  });

  it('faixa anda para frente: "dias 17 e 18 às 14h" não é faixa de 18h a 14h (nem sem_horario)', () => {
    expect(ler(oferta(qui('14:00'), sex('14:00')), 'Dias 17 e 18 às 14h').tipo).toBe('incerto');
  });

  it('"para a segunda" é segunda-feira; "a segunda" sem "a primeira", com segunda-feira na oferta → incerto', () => {
    const o = oferta('2026-12-21T09:00', '2026-12-22T09:00', '2026-12-22T10:00');
    expect(vistos(ler(o, 'Posso te encaixar para a segunda às 9h ou terça às 10h'))).toEqual(['1:seg 09:00', '2:ter22 10:00']);
    expect(vistos(ler(o, 'Tenho vaga para a segunda às 9h ou para a terça às 10h'))).toEqual(['1:seg 09:00', '2:ter22 10:00']);
    const comSegunda = oferta('2026-12-21T09:00', qui('08:00'), qui('11:30'));
    expect(ler(comSegunda, 'Na quinta tenho às 8h ou às 11h30. Prefere a segunda?').tipo).toBe('incerto');
    // Sem segunda-feira na oferta, ou com "a primeira" confirmando, é o ordinal.
    const semSegunda = oferta(qui('08:00'), qui('11:30'));
    expect(vistos(ler(semSegunda, 'Na quinta tenho às 8h ou às 11h30. Prefere a segunda?'))).toEqual(['1:qui 08:00', '2:qui 11:30']);
    expect(vistos(ler(comSegunda, 'Na quinta tenho duas opções: a primeira às 8h e a segunda às 11h30.'))).toEqual([
      '1:qui 08:00',
      '2:qui 11:30',
    ]);
  });

  it('"escolher entre 9h e 10h" são duas opções; "entre 9h e 10h" sem escolha é faixa — ou dúvida, se o fim também está na oferta', () => {
    const o = oferta(qui('09:00'), qui('10:00'), qui('14:00'));
    expect(vistos(ler(o, 'Na quinta pode escolher entre 9h e 10h, ou às 14h.'))).toEqual(['1:qui 09:00', '2:qui 10:00', '3:qui 14:00']);
    expect(vistos(ler(o, 'Na quinta, qual prefere entre 9h e 10h?'))).toEqual(['1:qui 09:00', '2:qui 10:00']);
    // Sem verbo de escolha, com o 10h também na oferta: o lead pode ter lido duas opções — tirar o 10h seria
    // um `vistos` pela metade. Fica a lista inteira.
    expect(ler(o, 'Na quinta tenho entre 9h e 10h').tipo).toBe('incerto');
    // O fim da faixa fora da oferta: é faixa, e oferece só o começo.
    const semDez = oferta(qui('09:00'), qui('14:00'));
    expect(vistos(ler(semDez, 'Na quinta tenho entre 9h e 10h'))).toEqual(['1:qui 09:00']);
    // "das 14h às 15h" continua faixa mesmo com 15h na oferta (é o horário das 14h, de uma hora).
    const tarde = oferta(qui('14:00'), qui('15:00'));
    expect(vistos(ler(tarde, 'Na quinta tenho das 14h às 15h.'))).toEqual(['1:qui 14:00']);
  });

  it('"entre 10 e 30 minutos" e "10 e 30 dias" são contagem, não 10:30', () => {
    const o = oferta(qui('09:00'), sex('10:30'), sex('14:00'));
    expect(vistos(ler(o, 'Tenho quinta às 9h ou sexta às 14h. A aplicação leva entre 10 e 30 minutos.'))).toEqual([
      '1:qui 09:00',
      '2:sex 14:00',
    ]);
    expect(vistos(ler(o, 'O resultado aparece entre 10 e 30 dias. Tenho quinta às 9h ou sexta às 14h.'))).toEqual([
      '1:qui 09:00',
      '2:sex 14:00',
    ]);
  });

  it('"Qual você prefere das 2?" é quantas opções; "prefere às 2?" (com crase) continua hora', () => {
    const o = oferta(qui('09:00'), qui('14:00'), sex('09:00'), sex('14:00'));
    expect(vistos(ler(o, 'Tenho quinta às 9h ou sexta às 14h. Qual você prefere das 2?'))).toEqual(['1:qui 09:00', '2:sex 14:00']);
    expect(vistos(ler(o, 'Tenho quinta às 9h ou sexta às 14h. Pode escolher entre as 2!'))).toEqual(['1:qui 09:00', '2:sex 14:00']);
    expect(ler(o, 'Na quinta, prefere às 2?').tipo).toBe('incerto');
  });
});

describe('avaliação de 17/12: na dúvida, a lista inteira — nunca um vistos sem um horário visto ou com hora a mais', () => {
  const seg = (hm: string) => `2026-12-21T${hm}`;
  const ter22 = (hm: string) => `2026-12-22T${hm}`;

  it('dia citado que a ligação hora → dia perderia → incerto; "tanto… quanto", "e também" agrupam', () => {
    const b = oferta(sex('09:00'), seg('09:00'), ter22('14:00'));
    for (const msg of [
      'Tenho sexta (18) e segunda (21) às 9h.',
      'Tenho dia 18 ou 21 às 9h.',
      'Tenho 18 ou 21/12 às 9h.',
      'Tenho nos dias 18 e 21/12 às 9h, ou dia 22/12 às 14h.',
    ]) {
      expect(ler(b, msg).tipo, msg).toBe('incerto');
    }
    expect(ler(oferta(sex('09:00'), sex('14:00'), seg('09:00')), 'Sexta: 09:00 - 14:00\nSegunda: 09:00').tipo).toBe('incerto');
    expect(vistos(ler(b, 'Tenho às 9h tanto na sexta quanto na segunda.'))).toEqual(['1:sex 09:00', '2:seg 09:00']);
    expect(vistos(ler(b, 'Tenho 9h na sexta e também na segunda.'))).toEqual(['1:sex 09:00', '2:seg 09:00']);
    // Dia ligado a uma hora fora da oferta não está perdido.
    expect(vistos(ler(b, 'Às 15h não tenho na segunda, mas tenho sexta às 9h.'))).toEqual(['1:sex 09:00']);
  });

  it('hora de contexto que está na oferta (expediente, rotina do lead, consulta passada) → incerto', () => {
    const k = oferta(sex('09:00'), sex('14:00'));
    for (const msg of [
      'A clínica abre às 9h. Na sexta tenho às 14h.',
      'Como você sai do trabalho às 14h, que tal sexta às 9h?',
      'Sua consulta anterior foi às 9h, né? Desta vez tenho sexta às 14h.',
    ]) {
      expect(ler(k, msg).tipo, msg).toBe('incerto');
    }
  });

  it('duração e contagem não são hora; número solto depois de substantivo abrindo lista → incerto', () => {
    const m = oferta(sex('09:00'), sex('10:00'), sex('11:00'));
    for (const msg of [
      'O pacote inclui as 10 aplicações e o retorno.',
      'São 10 horas de curso no total.',
      'O curso tem carga horária de 10h.',
      'O pacote tem de 9 a 11 horas de aula.',
      'Para o exame é necessário jejum de 9 horas.',
    ]) {
      expect(ler(m, msg), msg).toEqual({ tipo: 'sem_horario' });
    }
    expect(ler(m, 'Estamos na sala 10, 9h ou 11h na sexta?').tipo).toBe('incerto');
    expect(ler(oferta(sex('09:00'), sex('10:00'), sex('18:00')), 'Tenho sexta, 18, às 9h ou 10h.').tipo).toBe('incerto');
  });

  it('"entre X e Y" que pergunta janela, e faixa com outro horário da oferta dentro → incerto', () => {
    expect(ler(oferta(sex('08:00'), sex('11:30'), sex('13:00')), 'Qual o melhor horário para você na sexta entre 8h e 12h?').tipo).toBe('incerto');
    const m = oferta(sex('09:00'), sex('10:00'), sex('11:00'));
    expect(ler(m, 'Na sexta, prefere algo entre 9h e 11h?').tipo).toBe('incerto');
    expect(vistos(ler(m, 'Na sexta você pode escolher entre 9h e 11h.'))).toEqual(['1:sex 09:00', '2:sex 11:00']);
    expect(ler(oferta(sex('14:00'), sex('15:00'), sex('16:00')), 'Tenho sexta das 14h às 16h.').tipo).toBe('incerto');
  });

  it('hora com marca colada por barra ou vírgula entra na lista; "sua segunda sessão" é ordinal', () => {
    const a = oferta(sex('08:00'), sex('11:30'), sex('13:00'));
    const todas = ['1:sex 08:00', '2:sex 11:30', '3:sex 13:00'];
    expect(vistos(ler(a, 'Sexta: 8h/11h30/13h'))).toEqual(todas);
    expect(vistos(ler(a, 'Sexta: 8h,11h30,13h'))).toEqual(todas);
    // Número solto depois do dia da semana: hora, salvo se é a data daquele dia na oferta.
    expect(vistos(ler(oferta(qui('09:00'), qui('10:00'), qui('16:00')), 'Tenho quinta 9 ou 10h.'))).toEqual(['1:qui 09:00', '2:qui 10:00']);
    expect(ler(oferta(qui('15:00'), qui('16:00')), 'Na quinta, às quinze horas.').tipo).toBe('incerto');
    expect(vistos(ler(oferta(sex('09:00'), ter22('14:00'), seg('09:00')), 'Para a sua segunda sessão, tenho sexta às 9h ou terça às 14h.'))).toEqual([
      '1:sex 09:00',
      '2:ter22 14:00',
    ]);
  });
});
