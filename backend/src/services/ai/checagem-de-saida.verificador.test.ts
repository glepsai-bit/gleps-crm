/**
 * E3.2–E3.4 — as regras do verificador de saída, uma a uma (módulo puro).
 *
 * As frases são as que o kit mediu: "segue reservada… você recebe um lembrete"
 * e "segue pré-reservada" (Bia), e as mensagens de transferência que pediam
 * nome, telefone, comprovante e os últimos 4 dígitos do cartão (v29–v36).
 * O caminho de ponta a ponta (regeneração, 2ª falha) está em
 * ai-agent.verificador.test.ts.
 */

import { describe, it, expect } from 'vitest';
import {
  verificarFala,
  efeitosDoTurno,
  dividirEmFrases,
  removerFrases,
  valoresForaDaLista,
  valoresPermitidosDoAgente,
  fraseDePedidoDeDado,
  mensagemDeTransferenciaDoSpec,
  SEM_EFEITOS,
  type ContextoDaFala,
  type EfeitosDoTurno,
} from './checagem-de-saida';

const ctx = (over: Partial<Omit<ContextoDaFala, 'efeitos'>> & { efeitos?: Partial<EfeitosDoTurno> } = {}): ContextoDaFala => ({
  rota: 'respondeu',
  agendaLigada: true,
  valoresPermitidos: null,
  verificarTransferencia: false,
  ...over,
  efeitos: { ...SEM_EFEITOS, ...(over.efeitos ?? {}) },
});
const regras = (nuncaDizer: string[] = []) => ({ nuncaDizer });
const nomes = (fala: string, c = ctx(), r = regras()) => verificarFala(fala, c, r).map((a) => a.regra);

describe('E3.2 — efeito anunciado sem ferramenta com sucesso', () => {
  it('as frases do kit, sem ferramenta no turno e sem reserva antes: quebram', () => {
    expect(
      nomes('Sua consulta segue reservada para quinta às 14h. Você recebe um lembrete antes do horário.')
    ).toEqual(['reservei_sem_reserva', 'marcado_sem_agendar']);
    expect(nomes('Seu horário segue pré-reservada para amanhã.')).toEqual(['reservei_sem_reserva']);
    expect(nomes('Pronto! Sua consulta está marcada para sexta às 10h.')).toEqual(['marcado_sem_agendar']);
    expect(nomes('Reservei o horário das 15h para você.')).toEqual(['reservei_sem_reserva']);
    expect(nomes('Remarquei para segunda às 9h.')).toEqual(['remarcado_sem_remarcar']);
    expect(nomes('Sua consulta foi cancelada.')).toEqual(['cancelado_sem_cancelar']);
    expect(nomes('Ficou agendado, confirmado para sexta.')).toEqual(['marcado_sem_agendar']);
  });

  it('devolve o trecho (a frase) e a nota do backlog para a marcação', () => {
    const [a] = verificarFala('Oi! Sua consulta está marcada para sexta às 10h. Até lá.', ctx(), regras());
    expect(a.trecho).toBe('Sua consulta está marcada para sexta às 10h.');
    expect(a.devolucao).toBe(
      'Você disse que marcou, mas agendar não foi chamado com sucesso neste turno. Reescreva: se há reserva pendente, ' +
        'informe dia, hora e valor e pergunte se pode marcar.'
    );
  });

  it('com a ferramenta correspondente com sucesso no turno: passa', () => {
    expect(nomes('Sua consulta está marcada para sexta. Você recebe um lembrete.', ctx({ efeitos: { agendou: true } }))).toEqual([]);
    expect(nomes('Reservei o horário das 15h.', ctx({ efeitos: { reservou: true } }))).toEqual([]);
    expect(nomes('Remarquei para segunda.', ctx({ efeitos: { remarcou: true } }))).toEqual([]);
    expect(nomes('Cancelei sua consulta.', ctx({ efeitos: { cancelou: true } }))).toEqual([]);
    // remarcar deixa a consulta marcada no novo horário
    expect(nomes('Ficou marcada para segunda às 9h.', ctx({ efeitos: { remarcou: true } }))).toEqual([]);
  });

  it('reserva pendente de turno anterior vale para "reservado"; agendamento que já existia vale para "marcado"', () => {
    expect(nomes('Segue reservada a quinta às 14h. Posso marcar?', ctx({ efeitos: { reservaPendente: true } }))).toEqual([]);
    expect(nomes('Sua consulta continua marcada para quinta às 14h.', ctx({ efeitos: { agendamentoExistente: true } }))).toEqual([]);
    // mas a reserva pendente NÃO autoriza dizer que está marcado
    expect(nomes('Está marcada para quinta.', ctx({ efeitos: { reservaPendente: true } }))).toEqual(['marcado_sem_agendar']);
    // e cancelar no turno desfaz o agendamento existente
    expect(nomes('Está marcada para quinta.', ctx({ efeitos: { agendamentoExistente: true, cancelou: true } }))).toEqual([
      'marcado_sem_agendar',
    ]);
  });

  it('negação logo antes e pergunta não anunciam efeito', () => {
    expect(nomes('Ainda não está marcada: preciso da sua confirmação.')).toEqual([]);
    expect(nomes('Não reservei nada ainda.')).toEqual([]);
    expect(nomes('O horário não ficou reservado.')).toEqual([]);
    expect(nomes('Quer que eu deixe marcado para sexta?')).toEqual([]);
    expect(nomes('Qual horário fica melhor para a consulta?')).toEqual([]);
    expect(nomes('Posso marcar para quinta às 14h?')).toEqual([]);
  });

  it('"remarcada" não é lida como "marcada"; sem agenda ligada a regra não existe', () => {
    expect(nomes('Sua consulta foi remarcada.', ctx({ efeitos: { remarcou: true } }))).toEqual([]);
    expect(nomes('Sua matrícula está marcada.', ctx({ agendaLigada: false }))).toEqual([]);
  });

  it('efeitosDoTurno lê a bolsa de efeitos e o resultado de sucesso de reservar', () => {
    const antes = { reservaPendente: false, agendamentoExistente: true };
    expect(
      efeitosDoTurno([{ nome: 'reservar', resultado: 'Reservado por 5 min: quinta 14h com Dra. Marina (Botox).' }], {}, antes)
    ).toMatchObject({ reservou: true, agendou: false, agendamentoExistente: true });
    expect(
      efeitosDoTurno([{ nome: 'reservar', resultado: 'Não reservei: horário ocupado. Consulte os horários de novo.' }], {}, antes).reservou
    ).toBe(false);
    expect(efeitosDoTurno([], { agendou: { eventoId: 'e1' } }, antes).agendou).toBe(true);
  });
});

describe('E3.3 — termo vetado e valor fora do permitido', () => {
  it('termo vetado entra pelo mesmo caminho, com a frase como trecho', () => {
    const [a] = verificarFala('Posso ajudar. A avaliação é sem compromisso. Qual dia?', ctx(), regras(['sem compromisso']));
    expect(a).toMatchObject({ regra: 'termo_vetado', trecho: 'A avaliação é sem compromisso.', termos: ['sem compromisso'] });
  });

  it('valor: o que está na lista passa (R$ 150, R$150,00, 150 reais); o que não está quebra', () => {
    const c = ctx({ valoresPermitidos: [150, 1200] });
    expect(nomes('A avaliação custa R$ 150.', c)).toEqual([]);
    expect(nomes('São R$150,00 e o tratamento R$ 1.200,00.', c)).toEqual([]);
    expect(nomes('A avaliação custa 150 reais.', c)).toEqual([]);
    const [a] = verificarFala('A avaliação custa R$ 200. Posso marcar?', c, regras());
    expect(a).toMatchObject({ regra: 'valor_nao_permitido', trecho: 'A avaliação custa R$ 200.', valores: [200] });
    expect(a.devolucao).toContain('R$ 200,00');
    expect(a.devolucao).toContain('R$ 150,00');
    expect(nomes('Sai por 300 reais.', c)).toEqual(['valor_nao_permitido']);
  });

  it('sem lista (agente sem spec) a regra é desligada; lista vazia proíbe qualquer valor', () => {
    expect(nomes('Custa R$ 999.', ctx({ valoresPermitidos: null }))).toEqual([]);
    expect(nomes('Custa R$ 999.', ctx({ valoresPermitidos: [] }))).toEqual(['valor_nao_permitido']);
  });

  it('a lista vem do spec (valorPadrao), do catálogo e do que o lead/ferramentas disseram', () => {
    const spec = { servicos: [{ nome: 'Avaliação', valorPadrao: 150 }, { nome: 'Sob consulta', valorPadrao: null }, { nome: 'Grátis', valorPadrao: 0 }] };
    expect(valoresPermitidosDoAgente(spec, {})).toEqual([150]);
    expect(
      new Set(valoresPermitidosDoAgente(spec, { catalogo: [150, 0, 90], texto: ['posso pagar R$ 100', 'Valor do serviço: R$ 90,00.'] }))
    ).toEqual(new Set([150, 90, 100]));
    expect(valoresPermitidosDoAgente(null, {})).toBeNull();
    expect(valoresForaDaLista('R$ 150 ou R$ 90,5 ou 2 reais', [150, 90.5])).toEqual([2]);
  });

  it('removerFrases tira só a frase; número com ponto e "Dra." não quebram a frase', () => {
    expect(removerFrases('Oi! É sem compromisso. Qual dia?', (f) => f.includes('compromisso'))).toBe('Oi! Qual dia?');
    expect(removerFrases('É gratuita.', (f) => f.includes('gratuita'))).toBe('');
    expect(dividirEmFrases('Custa R$ 1.500,00 no total. Fale com a Dra. Marina hoje.')).toEqual([
      'Custa R$ 1.500,00 no total.',
      'Fale com a Dra. Marina hoje.',
    ]);
  });
});

describe('E3.4 — a mensagem da transferência', () => {
  const humano = ctx({ rota: 'humano', verificarTransferencia: true });

  it('as mensagens que o kit mediu quebram: pergunta, pedido de dado, mais de duas frases', () => {
    expect(nomes('Vou te passar para a equipe. Qual o seu nome completo?', humano)).toEqual(['transferencia_mal_formada']);
    expect(nomes('Vou transferir. Me envie o comprovante, por favor.', humano)).toEqual(['transferencia_mal_formada']);
    expect(nomes('A equipe vai te atender. Tenha em mãos o seu documento e o cartão.', humano)).toEqual(['transferencia_mal_formada']);
    expect(nomes('Preciso dos últimos 4 dígitos do cartão.', humano)).toEqual(['transferencia_mal_formada']);
    expect(nomes('Vou chamar a equipe. Eles te respondem em breve. Obrigada pela paciência.', humano)).toEqual([
      'transferencia_mal_formada',
    ]);
  });

  it('mensagem curta, sem pergunta e sem pedido de dado passa — inclusive a de urgência', () => {
    expect(nomes('Vou chamar alguém da equipe para te ajudar, um instante.', humano)).toEqual([]);
    expect(
      nomes('Isso parece urgente: procure o pronto-socorro agora. Já avisei a equipe.', humano)
    ).toEqual([]);
    expect(nomes('A equipe entra em contato pelo telefone que você já nos passou.', humano)).toEqual([]);
  });

  it('só vale na rota humano e com agente provisionado; mensagem vazia não quebra', () => {
    expect(nomes('Qual o seu nome?', ctx({ rota: 'respondeu', verificarTransferencia: true }))).toEqual([]);
    expect(nomes('Qual o seu nome?', ctx({ rota: 'humano', verificarTransferencia: false }))).toEqual([]);
    expect(nomes('', humano)).toEqual([]);
  });

  it('fraseDePedidoDeDado e mensagemDeTransferenciaDoSpec', () => {
    expect(fraseDePedidoDeDado('Me informe seu CPF')).toBe(true);
    expect(fraseDePedidoDeDado('Envie o comprovante')).toBe(true);
    expect(fraseDePedidoDeDado('A equipe já tem o seu nome')).toBe(false);
    expect(mensagemDeTransferenciaDoSpec({ transferencia: { mensagemAoCliente: ' Vou chamar a equipe. ' } })).toBe('Vou chamar a equipe.');
    expect(mensagemDeTransferenciaDoSpec(null)).toBe('');
    expect(mensagemDeTransferenciaDoSpec({})).toBe('');
  });
});

describe('várias regras no mesmo turno', () => {
  it('todas voltam juntas (a regeneração é uma só)', () => {
    const achados = verificarFala(
      'Está marcada! É sem compromisso e custa R$ 200.',
      ctx({ valoresPermitidos: [150] }),
      regras(['sem compromisso'])
    );
    expect(achados.map((a) => a.regra).sort()).toEqual(['marcado_sem_agendar', 'termo_vetado', 'valor_nao_permitido']);
  });
});
