/**
 * 02/12 — pedido do kit, item K: a regra do texto da checagem de saída.
 *
 * O que conta como "termo vetado dito" precisa ser o mesmo para a plataforma
 * (que devolve a resposta ao modelo) e para o corretor do kit
 * (`scripts/corrigir.py --vetado`, falha `termo_vetado`), senão a medição e a
 * trava discordam. O caminho de ponta a ponta (devolução, schema, relatório)
 * está em ai-agent.checagem-de-saida.test.ts e provisionar.integracao.test.ts.
 */

import { describe, it, expect } from 'vitest';
import {
  termosVetadosNaResposta,
  devolucaoPorTermoVetado,
  lerRegrasDeSaida,
  conferirSaida,
} from './checagem-de-saida';

describe('termosVetadosNaResposta — a mesma regra do corretor do kit (termo_vetado)', () => {
  it('pega as falas que o kit mediu (gpt-4.1, v42 e v39)', () => {
    expect(
      termosVetadosNaResposta(
        'Entendo, Real. A avaliação é uma consulta completa: a Dra. Natiele examina o seu caso e te orienta sobre o que realmente é necessário, sem compromisso de seguir com tratamento.',
        ['sem compromisso']
      )
    ).toEqual(['sem compromisso']);
    expect(termosVetadosNaResposta('posso deixar um horário reservado, mas sem compromisso', ['sem compromisso'])).toEqual([
      'sem compromisso',
    ]);
  });

  it('sem diferença de maiúscula nem de acento, dos dois lados', () => {
    expect(termosVetadosNaResposta('Avaliação GRÁTIS hoje', ['grátis'])).toEqual(['grátis']);
    expect(termosVetadosNaResposta('Avaliação grátis hoje', ['gratis'])).toEqual(['gratis']);
    expect(termosVetadosNaResposta('É uma CORTESIA da clínica', ['Cortesia'])).toEqual(['Cortesia']);
  });

  it('casa no começo de palavra e pega o que continua dele', () => {
    expect(termosVetadosNaResposta('Ele procura um dentista', ['cura'])).toEqual([]);
    expect(termosVetadosNaResposta('A cura é rápida', ['cura'])).toEqual(['cura']);
    expect(termosVetadosNaResposta('é oferecida gratuitamente', ['gratuita'])).toEqual(['gratuita']);
  });

  it('"não" nos 24 caracteres antes não conta; longe, depois, ou só na primeira ocorrência, conta', () => {
    expect(termosVetadosNaResposta('A avaliação não é gratuita.', ['gratuita'])).toEqual([]);
    expect(termosVetadosNaResposta('Não, ela não é sem compromisso.', ['sem compromisso'])).toEqual([]);
    // "não" a mais de 24 caracteres: já é outra oração.
    expect(termosVetadosNaResposta('Não posso adiantar o diagnóstico, mas a avaliação é gratuita.', ['gratuita'])).toEqual([
      'gratuita',
    ]);
    expect(termosVetadosNaResposta('É gratuita, não paga nada.', ['gratuita'])).toEqual(['gratuita']);
    // A primeira ocorrência negada não salva a segunda.
    expect(termosVetadosNaResposta('Não é gratuita. Já a segunda revisão do mês é gratuita.', ['gratuita'])).toEqual([
      'gratuita',
    ]);
  });

  it('entre as palavras do termo vale qualquer espaço (quebra de linha, espaço duplo)', () => {
    expect(termosVetadosNaResposta('Fica sem\ncompromisso nenhum', ['sem compromisso'])).toEqual(['sem compromisso']);
    expect(termosVetadosNaResposta('Fica sem   compromisso', ['sem compromisso'])).toEqual(['sem compromisso']);
  });

  it('devolve na ordem da lista, sem repetir, com o termo como está no spec (aparado)', () => {
    expect(
      termosVetadosNaResposta('É gratuita e sem compromisso, bem gratuita.', [' Sem compromisso ', 'gratuita', 'GRATUITA', 'cortesia'])
    ).toEqual(['Sem compromisso', 'gratuita']);
  });

  it('lista vazia ou resposta vazia: nada', () => {
    expect(termosVetadosNaResposta('É gratuita.', [])).toEqual([]);
    expect(termosVetadosNaResposta('', ['gratuita'])).toEqual([]);
  });
});

describe('devolucaoPorTermoVetado — a frase que volta ao modelo', () => {
  it('um termo: o texto do pedido, letra a letra', () => {
    expect(devolucaoPorTermoVetado(['sem compromisso'])).toBe(
      "Sua resposta usa 'sem compromisso', que este cliente não permite. Reescreva sem ele."
    );
  });

  it('dois ou mais termos na mesma resposta: todos de uma vez, no plural', () => {
    expect(devolucaoPorTermoVetado(['gratuita', 'sem compromisso'])).toBe(
      "Sua resposta usa 'gratuita' e 'sem compromisso', que este cliente não permite. Reescreva sem eles."
    );
    expect(devolucaoPorTermoVetado(['a1', 'b2', 'c3'])).toBe(
      "Sua resposta usa 'a1', 'b2' e 'c3', que este cliente não permite. Reescreva sem eles."
    );
  });
});

describe('lerRegrasDeSaida — o spec gravado no agente', () => {
  it('sem spec, spec antigo ou fora da forma: sem regra (nunca derruba o atendimento)', () => {
    for (const spec of [null, undefined, [], 'x', 7, {}, { regras: null }, { regras: [] }, { regras: { nuncaDizer: 'gratuita' } }]) {
      expect(lerRegrasDeSaida(spec), JSON.stringify(spec)).toEqual({ nuncaDizer: [] });
    }
  });

  it('apara, descarta o que não é termo e corta nos mesmos tetos do spec', () => {
    expect(
      lerRegrasDeSaida({ regras: { nuncaDizer: ['  gratuita ', 7, 'x', 'y'.repeat(81), null, 'sem compromisso'] } })
    ).toEqual({ nuncaDizer: ['gratuita', 'sem compromisso'] });
    const muitos = Array.from({ length: 40 }, (_, i) => `termo ${i}`);
    expect(lerRegrasDeSaida({ regras: { nuncaDizer: muitos } }).nuncaDizer).toEqual(muitos.slice(0, 30));
  });
});

describe('conferirSaida', () => {
  it('sem termo vetado: null (pode sair); com termo: a regra, os termos e a devolução', () => {
    const regras = { nuncaDizer: ['sem compromisso', 'gratuita'] };
    expect(conferirSaida('A avaliação custa R$ 150.', regras)).toBeNull();
    expect(conferirSaida('Não é gratuita: custa R$ 150.', regras)).toBeNull();
    expect(conferirSaida('É sem compromisso.', regras)).toEqual({
      regra: 'termo_vetado',
      termos: ['sem compromisso'],
      devolucao: "Sua resposta usa 'sem compromisso', que este cliente não permite. Reescreva sem ele.",
    });
    expect(conferirSaida('É sem compromisso.', { nuncaDizer: [] })).toBeNull();
  });
});
