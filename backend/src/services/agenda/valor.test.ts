/**
 * A TRAVA DO VALOR lê a fala do agente: ela disse ao lead quanto custa?
 *
 * Só vale valor escrito como dinheiro. O que não pode acontecer é a trava
 * passar por engano ("às 15:00" não é R$ 150) — e o que não pode travar para
 * sempre é o jeito normal de escrever preço em português.
 */

import { describe, it, expect } from 'vitest';
import { mencionaValor, valoresCitados, formatarValor } from './valor';

describe('mencionaValor', () => {
  it('reconhece o valor escrito como dinheiro, do jeito que se escreve no WhatsApp', () => {
    for (const texto of [
      'A avaliação é R$ 150,00 e dura 30 minutos. Posso confirmar?',
      'Reservei quinta às 13:00. O valor é R$150. Confirmo?',
      'fica R$ 150',
      'custa r$ 150,00',
      'São 150 reais, pagos no dia.',
      'são 150,00 reais',
      'Avaliação: R$ 150.00',
      'R$ 150,00',
      'A partir de R$ 150,00.',
    ]) {
      expect(mencionaValor(texto, 150), texto).toBe(true);
    }
    expect(mencionaValor('O pacote sai por R$ 1.500,00.', 1500)).toBe(true);
    expect(mencionaValor('O pacote sai por R$ 1500', 1500)).toBe(true);
    expect(mencionaValor('O pacote sai por R$ 1.500', 1500)).toBe(true);
    expect(mencionaValor('1.500 reais', 1500)).toBe(true);
    expect(mencionaValor('Sai por R$ 149,90 no pix.', 149.9)).toBe(true);
    expect(mencionaValor('Sai por R$ 149,9.', 149.9)).toBe(true);
    // Vários valores na mesma fala: basta um ser o do serviço.
    expect(mencionaValor('A limpeza é R$ 200,00 e a avaliação, R$ 150,00.', 150)).toBe(true);
  });

  it('não confunde hora, número solto, outro valor nem valor por extenso', () => {
    for (const texto of [
      'Reservei quinta-feira, 03/12 às 15:00. Posso confirmar?',
      'Tenho 150 vagas',
      'O código é 150',
      'Custa cento e cinquenta reais',
      'A avaliação é R$ 1.500,00',
      'A avaliação é R$ 1500',
      'A avaliação é R$ 15',
      'A avaliação é R$ 150,50',
      'A avaliação é R$ 149,90',
      'São 2150 reais',
      'São 1.150 reais',
      'Confirmo sim!',
      '',
    ]) {
      expect(mencionaValor(texto, 150), texto).toBe(false);
    }
    // Serviço sem preço não tem o que conferir.
    expect(mencionaValor('R$ 0,00', 0)).toBe(false);
    expect(mencionaValor('R$ 150', Number.NaN)).toBe(false);
  });

  it('aceita a marca de negrito ou itálico do WhatsApp entre o R$ e o número', () => {
    for (const texto of ['A avaliação é *R$ 150,00*.', 'A avaliação é R$ *150,00*', 'Valor: R$ _150_', 'R$*150*']) {
      expect(mencionaValor(texto, 150), texto).toBe(true);
    }
  });

  it('não lê pela metade um número que continua: milhar à americana, "mil", "k", multiplicação', () => {
    for (const texto of [
      'O plano anual é R$ 150 mil',
      'O plano anual é R$ 150 milhões',
      'Faturamos R$ 150k',
      'Fica R$ 150,000',
      'Fica R$ 150.000',
      'Fica R$ 150,000.00',
      'São 2x150 reais',
    ]) {
      expect(mencionaValor(texto, 150), texto).toBe(false);
    }
    expect(valoresCitados('R$ 150 mil')).toEqual([]);
    expect(valoresCitados('R$ 150.000')).toEqual([150000]);
    // Formato americano não vira um valor errado (antes "R$ 1,500.00" era lido como 1,5).
    expect(valoresCitados('R$ 1,500.00')).toEqual([]);
    // "mil" só corta quando é a palavra: o que vem depois do valor não atrapalha.
    expect(mencionaValor('R$ 150 Milena, pode ser?', 150)).toBe(true);
    expect(mencionaValor('R$ 150. Posso confirmar?', 150)).toBe(true);
    expect(mencionaValor('R$ 150, e dura 30 minutos', 150)).toBe(true);
  });

  it('valoresCitados lê milhar e centavos em português', () => {
    expect(valoresCitados('R$ 1.234.567,89, R$ 80 e 35,5 reais')).toEqual([1234567.89, 80, 35.5]);
    expect(valoresCitados('sem valor nenhum às 10:30')).toEqual([]);
  });
});

describe('formatarValor', () => {
  it('escreve como a recusa e a reserva mostram ao modelo — com espaço comum', () => {
    expect(formatarValor(150)).toBe('R$ 150,00');
    expect(formatarValor(1500)).toBe('R$ 1.500,00');
    expect(formatarValor(149.9)).toBe('R$ 149,90');
  });

  it('o que a ferramenta manda escrever sempre passa na conferência (a trava não trava sozinha)', () => {
    for (const valor of [1, 35.5, 99.9, 150, 1500, 12345.67, 1234567.89]) {
      expect(mencionaValor(`O valor é ${formatarValor(valor)}. Posso confirmar?`, valor), String(valor)).toBe(true);
    }
  });
});
