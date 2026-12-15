/**
 * E5.2 — `politicas.preco`: quais valores do catálogo o agente pode dizer.
 *
 * Puro (sem banco). Uma só fonte para o prompt (catálogo filtrado), para a base
 * (documento "Sobre o negócio" filtrado) e para o verificador (lista de valores
 * permitidos, `valoresDaPolitica` em `ai/checagem-de-saida.ts`).
 *
 * Sem `politicas.preco` o modo é `informar`: tudo como na v1.1.
 */

import type { ModoDePreco } from './spec';

interface ServicoDePreco {
  valorPadrao?: number | null;
  agendavel?: boolean;
  duracaoMinutos?: number | null;
}

interface SpecComPolitica {
  servicos?: readonly ServicoDePreco[];
  politicas?: { preco?: { modo?: ModoDePreco; frasePivo?: string | null; motivo?: string | null } | null } | null;
}

export function politicaDePreco(spec: unknown): { modo: ModoDePreco; frasePivo: string | null; motivo: string | null } {
  const p = (spec as SpecComPolitica | null | undefined)?.politicas?.preco;
  return {
    modo: p?.modo ?? 'informar',
    frasePivo: p?.frasePivo?.trim() || null,
    motivo: p?.motivo?.trim() || null,
  };
}

/**
 * O valor deste serviço pode aparecer (no prompt, na base) e ser dito?
 * `informar`: sim. `faixa` e `nunca`: não — o agente só fala o que a
 * `frasePivo` diz. `so_da_etapa_agendada`: só o serviço que se agenda.
 */
export function valorDoServicoPodeAparecer(spec: unknown, servico: ServicoDePreco): boolean {
  const { modo } = politicaDePreco(spec);
  if (modo === 'informar') return true;
  if (modo === 'so_da_etapa_agendada') return servico.agendavel === true && servico.duracaoMinutos != null;
  return false;
}

/** Valores em reais que a política autoriza (a base da lista de permitidos do verificador). */
export function valoresPermitidosPelaPolitica(spec: unknown): number[] {
  const servicos = (spec as SpecComPolitica | null | undefined)?.servicos;
  if (!Array.isArray(servicos)) return [];
  const valores: number[] = [];
  for (const s of servicos) {
    const v = s?.valorPadrao;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0 && valorDoServicoPodeAparecer(spec, s)) valores.push(v);
  }
  return valores;
}

/** A regra de preço escrita para o prompt (e vazia quando a política não pede nada). */
export function regraDePrecoParaOPrompt(spec: unknown): string[] {
  const { modo, frasePivo, motivo } = politicaDePreco(spec);
  const linhas: string[] = [];
  const pivo = frasePivo ? ` Se perguntarem, responda neste sentido: "${frasePivo}"` : ' Se perguntarem, diga que a equipe passa o valor e ofereça o próximo passo.';
  if (modo === 'faixa') {
    linhas.push(`Política de preço: não cite o valor de nenhum item; fale só da faixa que está na frase de preço.${pivo}`);
  } else if (modo === 'so_da_etapa_agendada') {
    linhas.push(
      `Política de preço: só o valor do serviço que se agenda pode ser dito, e só na hora de marcar; o valor de tratamento você nunca diz.${pivo}`
    );
  } else if (modo === 'nunca') {
    linhas.push(`Política de preço: nunca cite valor em reais.${pivo}`);
  } else if (frasePivo) {
    linhas.push(`Sobre preço: ${frasePivo}`);
  }
  if (linhas.length > 0 && motivo) linhas.push(`Motivo da política (para você entender, não para repetir ao lead): ${motivo}`);
  return linhas;
}
