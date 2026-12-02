/**
 * O VALOR DO SERVIÇO NA FALA DO AGENTE — o que a trava do valor
 * (`agenda.exigirReserva`) confere antes de `agendar` marcar.
 *
 * A pergunta é uma só: esta mensagem diz ao lead quanto custa? Vale o valor
 * escrito como dinheiro — "R$ 150", "R$150,00", "R$ 1.500,00", "150 reais".
 * Número solto NÃO vale: "150" também é "às 15:00" lido de outro jeito, e a
 * trava existe para ter certeza, não para adivinhar. Valor por extenso
 * ("cento e cinquenta reais") também não: a recusa diz ao modelo como
 * escrever, e ele reescreve.
 *
 * Módulo puro, sem banco — é usado pelo serviço e pelos textos das
 * ferramentas, e precisa existir mesmo quando o serviço é um dublê de teste.
 */

/** "R$ 150,00" com espaço comum — o Intl usa NBSP, que vira ruído para o modelo. */
export function formatarValor(valor: number): string {
  return valor
    .toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
    .replace(new RegExp(String.fromCharCode(160), 'g'), ' ');
}

/** Um número como se escreve em dinheiro: 150 · 150,00 · 1.500 · 1.500,00 · 150.00 */
const NUMERO = String.raw`\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const COM_CIFRAO = new RegExp(String.raw`R\$\s*(${NUMERO})`, 'gi');
const COM_REAIS = new RegExp(String.raw`(?<![\d.,])(${NUMERO})\s*(?:reais|real)\b`, 'gi');

/** "1.500,00" → 1500 · "150,5" → 150.5 · "150.00" → 150 · "1.500" → 1500 */
function lerNumero(texto: string): number {
  if (texto.includes(',')) return Number(texto.replace(/\./g, '').replace(',', '.'));
  // Sem vírgula: ponto seguido de 3 dígitos é milhar; de 1 ou 2, centavos.
  if (/^\d+\.\d{1,2}$/.test(texto)) return Number(texto);
  return Number(texto.replace(/\./g, ''));
}

/** Os valores em dinheiro que o texto cita. */
export function valoresCitados(texto: string): number[] {
  const achados: number[] = [];
  for (const padrao of [COM_CIFRAO, COM_REAIS]) {
    for (const m of String(texto ?? '').matchAll(padrao)) {
      const n = lerNumero(m[1]);
      if (Number.isFinite(n)) achados.push(n);
    }
  }
  return achados;
}

/** O texto diz este valor, como dinheiro? */
export function mencionaValor(texto: string, valor: number): boolean {
  if (!Number.isFinite(valor) || valor <= 0) return false;
  return valoresCitados(texto).some((n) => Math.abs(n - valor) < 0.005);
}
