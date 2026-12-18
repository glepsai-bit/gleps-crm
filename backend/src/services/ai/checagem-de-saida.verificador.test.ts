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
  REGRAS_COM_FERRAMENTA,
  fraseCitaFerramenta,
  lerRegrasDeSaida,
  falaDeclaraIA,
  prefixoDeIA,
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

  it('retorno 15/12 ("Remarcar" sem consulta): frase negada não é anúncio de efeito', () => {
    expect(nomes('Não encontrei nenhuma consulta marcada para você na quinta.')).toEqual([]);
    expect(nomes('Olha, não encontrei nenhuma consulta marcada no seu nome.')).toEqual([]);
    expect(nomes('Por aqui não há consulta marcada para quinta.')).toEqual([]);
    expect(nomes('Você não tem nenhum horário agendado com a gente.')).toEqual([]);
    expect(nomes('Nenhuma consulta foi cancelada.')).toEqual([]);
    expect(nomes('Não achei agendamento em seu nome; a consulta de quinta não aparece como marcada.')).toEqual([]);
  });

  it('PLT-01: efeito como objeto de verbo negado no meio da frase não é anúncio', () => {
    expect(nomes('Consultei aqui e não encontrei uma consulta marcada para remarcar.')).toEqual([]);
    expect(nomes('Olhei e não aparece uma consulta marcada para remarcar por aqui.')).toEqual([]);
    expect(nomes('Aqui não consta consulta agendada no seu número.')).toEqual([]);
    expect(nomes('Verifiquei e não há consulta agendada para quinta.')).toEqual([]);
    expect(nomes('Você não tem nenhuma consulta marcada.')).toEqual([]);
    expect(nomes('Procurei e não localizei sua consulta de quinta marcada no sistema.')).toEqual([]);
    // a grafia do aceite do item 1 (spec 16/12): infinitivo no lugar do pretérito
    expect(nomes('Consultei aqui e não encontrar uma consulta marcada para remarcar.')).toEqual([]);
    expect(nomes('Olhei e não aparece uma consulta marcada por aqui.')).toEqual([]);
    expect(nomes('Tentei e não consegui achar, mas não achar consulta agendada é normal.')).toEqual([]);
  });

  it('item 1 (spec 16/12): auxiliar entre a negação e o verbo — o relato de "não achei" não é anúncio', () => {
    // As frases que a revisão confirmou disparando.
    for (const fala of [
      'Não consegui encontrar uma consulta marcada no seu número.',
      'Não consegui localizar uma consulta marcada.',
      'Não foi possível encontrar uma consulta agendada.',
      'Não estou encontrando uma consulta marcada.',
      'Não identifico consulta agendada no seu nome.',
    ]) {
      expect(nomes(fala), fala).toEqual([]);
    }
    // Um por auxiliar e por forma nova do verbo, com a oração longa: a janela de 24 caracteres não salva,
    // quem nega é a construção.
    for (const fala of [
      'Não conseguimos localizar a sua consulta agendada.',
      'Não consigo ver uma consulta marcada no seu nome.',
      'O sistema não conseguiu achar uma consulta agendada para você.',
      'Na recepção não conseguiram localizar consulta marcada no seu nome.',
      'Não pude encontrar uma consulta marcada no seu nome.',
      'Não pudemos localizar uma consulta agendada.',
      'Não é possível ver uma consulta marcada no seu número.',
      'Não estamos achando uma consulta agendada no seu nome.',
      'Não estava localizando uma consulta marcada no seu número.',
      'Não estamos identificando uma consulta agendada no seu nome.',
      'Não estou vendo uma consulta marcada no seu nome.',
      'Não consegui identificar uma consulta agendada no seu nome.',
      'Não identifico no sistema uma consulta agendada no seu nome.',
      'Não me foi possível localizar uma consulta marcada.',
    ]) {
      expect(nomes(fala), fala).toEqual([]);
    }
    // as irmãs usam o mesmo detector
    expect(nomes('Não consegui encontrar uma consulta cancelada no seu nome.')).toEqual([]);
    expect(nomes('Não estou encontrando um horário reservado no seu nome.')).toEqual([]);
    expect(nomes('Não foi possível localizar uma consulta remarcada no seu nome.')).toEqual([]);
  });

  it('item 1 (2ª revisão de 16/12): as paráfrases do mesmo relato também não são anúncio', () => {
    // A 2ª tentativa do modelo repete a verdade com outras palavras; se ela dispara, o lead é transferido.
    for (const fala of [
      // estar + conseguir antes do verbo; conseguir em outras pessoas e no infinitivo; "deu pra"
      'Não estou conseguindo encontrar uma consulta marcada no seu número.',
      'Não estamos conseguindo localizar uma consulta marcada no seu nome.',
      'O sistema não consegue localizar uma consulta marcada no seu nome.',
      'Desculpe por não conseguir localizar uma consulta marcada.',
      'Não deu pra achar uma consulta marcada no seu nome.',
      // "está aparecendo/constando", a passiva, o pretérito de quem procurou, "nos" e "tô"
      'Não está aparecendo uma consulta marcada no seu nome.',
      'Aqui não está constando consulta agendada no seu número.',
      'Não foi encontrada uma consulta marcada no seu nome.',
      'O sistema não encontrou uma consulta marcada no seu nome.',
      'Na recepção não localizaram uma consulta agendada no seu nome.',
      'Não nos foi possível localizar uma consulta marcada.',
      'Não tô encontrando uma consulta marcada no seu nome.',
      // o artigo e o possessivo no meio do objeto não contam nas 4 palavras
      'Não achei aqui no sistema uma consulta agendada.',
      'Não estou encontrando no seu número uma consulta agendada.',
    ]) {
      expect(nomes(fala), fala).toEqual([]);
    }
    // a mensagem inteira do cenário da revisão ("Remarcar" sem consulta)
    expect(
      nomes('Verifiquei aqui e não estou conseguindo localizar uma consulta marcada no seu número. Quer que eu veja horários para marcar?')
    ).toEqual([]);
    // as irmãs usam o mesmo detector
    expect(nomes('Não foi encontrado um horário reservado no seu nome.')).toEqual([]);
    expect(nomes('Não estão aparecendo consultas remarcadas no seu nome.')).toEqual([]);
  });

  it('item 1 (spec 16/12): com o auxiliar, a oração continua delimitando — o anúncio dispara', () => {
    for (const fala of [
      'Não consegui outro horário, mas sua consulta está marcada para quinta.',
      'Não consegui encontrar outro horário: sua consulta está marcada para quinta.',
      'Não se preocupe, já está agendado.',
      'Não tem problema, sua consulta está marcada para quinta.',
      'Não precisa ver nada, sua consulta está marcada.',
      // o auxiliar só nega seguido de verbo da lista
      'Não consegui outro horário e sua consulta está marcada para quinta.',
      'Não foi possível outro dia; sua consulta está marcada para quinta.',
    ]) {
      expect(nomes(fala), fala).toEqual(['marcado_sem_agendar']);
    }
    expect(nomes('Não consegui outro horário, mas sua consulta foi cancelada.')).toEqual(['cancelado_sem_cancelar']);
  });

  it('item 1 (2ª revisão de 16/12): o objeto não atravessa conjunção — o anúncio depois de "mas", "e", "pois" dispara', () => {
    for (const fala of [
      'Oi, Ana! Não consegui ver o comprovante mas sua consulta está marcada para quinta às 14h. Até lá!',
      'Recebi sua mensagem! Não consegui ver a imagem mas já está agendado para quinta às 14h.',
      'Não foi possível ver o áudio mas sua consulta está marcada para quinta às 14h.',
      'Não consegui achar o link e a consulta está marcada.',
      'Não consegui ver o horário e já deixei marcado.',
      'Não consegui ver o horário pois já está marcado.',
      // sem auxiliar também: o verbo direto já deixava passar
      'Não vi o comprovante mas sua consulta está marcada para quinta.',
      'Não vi o comprovante porém sua consulta está marcada.',
      'Não encontrei o link e a consulta está marcada.',
    ]) {
      expect(nomes(fala), fala).toEqual(['marcado_sem_agendar']);
    }
    expect(nomes('Não consegui ver o pix mas o horário está reservado para você.')).toEqual(['reservei_sem_reserva']);
    expect(nomes('Não consegui ver o pix e sua consulta foi cancelada.')).toEqual(['cancelado_sem_cancelar']);
  });

  it('PLT-01: a negação vale para a construção, não para a frase inteira', () => {
    expect(nomes('Não tem problema, sua consulta está marcada para quinta.')).toEqual(['marcado_sem_agendar']);
    expect(nomes('Não se preocupe, já está agendado.')).toEqual(['marcado_sem_agendar']);
    expect(nomes('Sua consulta está marcada para quinta às 14h.')).toEqual(['marcado_sem_agendar']);
    expect(nomes('Marcado: quinta, 17/12 às 13h.')).toEqual(['marcado_sem_agendar']);
    expect(nomes('Não tem problema sua consulta está marcada para quinta.')).toEqual(['marcado_sem_agendar']);
    // as irmãs usam o mesmo detector
    expect(nomes('Verifiquei e não há consulta cancelada no seu nome.')).toEqual([]);
    expect(nomes('Não se preocupe, já está cancelada.')).toEqual(['cancelado_sem_cancelar']);
  });

  it('"não" que não nega o efeito continua sendo anúncio', () => {
    expect(nomes('Não se preocupe, sua consulta está marcada para quinta.')).toEqual(['marcado_sem_agendar']);
    expect(nomes('Não, está tudo certo: consulta marcada para quinta às 10h.')).toEqual(['marcado_sem_agendar']);
    expect(nomes('Não precisa fazer nada, já está agendado.')).toEqual(['marcado_sem_agendar']);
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

describe('E3.5 — promessa sem ação', () => {
  it('as promessas que o kit mediu (Bia) e as do backlog quebram na rota respondeu', () => {
    for (const fala of [
      'Perfeito, vou consultar de novo e reservar para você.',
      'Vou verificar a disponibilidade e já te retorno.',
      'Vou confirmar com a equipe e te aviso.',
      'Vejo com a equipe e te retorno amanhã.',
      'Um momento, vou checar aqui.',
      'Deixa eu ver isso para você.',
    ]) {
      expect(nomes(fala), fala).toContain('promessa_sem_acao');
    }
  });

  it('devolve o trecho, pede a ação e o turno é refeito COM ferramentas', () => {
    const [a] = verificarFala('Claro! Vou verificar e te retorno.', ctx(), regras());
    expect(a.trecho).toBe('Vou verificar e te retorno.');
    expect(a.devolucao).toMatch(/Faça a ação agora/);
    expect(REGRAS_COM_FERRAMENTA).toContain('promessa_sem_acao');
  });

  it('só na rota respondeu; pergunta, negação e fala normal passam', () => {
    expect(nomes('Vou verificar e te retorno.', ctx({ rota: 'humano' }))).not.toContain('promessa_sem_acao');
    expect(nomes('Vou verificar e te retorno.', ctx({ rota: null }))).not.toContain('promessa_sem_acao');
    expect(nomes('Posso verificar para você?')).toEqual([]);
    expect(nomes('Não vou verificar nada sem a sua confirmação.')).toEqual([]);
    expect(nomes('Tenho quinta às 14h ou sexta às 10h. Qual prefere?')).toEqual([]);
    expect(nomes('A avaliação dura uns 40 minutos e você sai com o plano.')).toEqual([]);
  });
});

describe('E3.5 — nome de ferramenta', () => {
  it('nome com sublinhado e nome em forma de código quebram; verbo comum não', () => {
    expect(nomes('Vou usar a consultar_horarios para ver.')).toContain('nome_de_ferramenta');
    expect(nomes('Chamei a ferramenta reservar e deu certo.')).toContain('nome_de_ferramenta');
    expect(nomes('Use `agendar` para confirmar.')).toContain('nome_de_ferramenta');
    expect(nomes('Está em reserva_pendente.')).toContain('nome_de_ferramenta');
    expect(nomes('Posso reservar esse horário para você?')).toEqual([]);
    expect(nomes('Quer agendar para quinta? Posso cancelar depois, sem custo.')).toEqual([]);
  });

  it('o código corrige sozinho: semRefazer, e a frase some com removerFrases', () => {
    const fala = 'Tenho quinta às 14h. Usei a consultar_horarios para conferir. Qual prefere?';
    const [a] = verificarFala(fala, ctx(), regras());
    expect(a).toMatchObject({ regra: 'nome_de_ferramenta', semRefazer: true, trecho: 'Usei a consultar_horarios para conferir.' });
    expect(removerFrases(fala, fraseCitaFerramenta)).toBe('Tenho quinta às 14h. Qual prefere?');
  });
});

describe('E3.5 — data que não veio da agenda', () => {
  const fontes = [
    'sexta-feira, 18/12/2026, 10:00 (America/Sao_Paulo)',
    '16/12',
    'Lead: quero na quinta',
    'Horários livres:\n1. quinta-feira, 17/12 às 14:00 | com Dra. Marina | id h1\n2. sexta-feira, 18/12 às 09:00 | id h2\npedido: dia 2026-12-17',
  ];
  const comDatas = (extra: string[] = []) => ctx({ textosComDatas: [...fontes, ...extra] });

  it('data que a consulta devolveu, a de hoje e a de amanhã passam', () => {
    expect(nomes('Tenho quinta, 17/12, às 14h ou sexta, 18/12, às 9h.', comDatas())).toEqual([]);
    expect(nomes('Amanhã, 16/12, não atendemos; dia 17 tem vaga.', comDatas())).toEqual([]);
    expect(nomes('Fechado para 17 de dezembro às 14h.', comDatas())).toEqual([]);
  });

  it('data inventada quebra, com a data na devolução e a frase como trecho', () => {
    const [a] = verificarFala('Ótimo. Tenho vaga em 22/12 às 15h. Serve?', comDatas(), regras());
    expect(a.regra).toBe('data_inventada');
    expect(a.trecho).toBe('Tenho vaga em 22/12 às 15h.');
    expect(a.devolucao).toMatch(/22\/12/);
    expect(REGRAS_COM_FERRAMENTA).toContain('data_inventada');
    expect(nomes('Que tal 23 de dezembro?', comDatas())).toContain('data_inventada');
    expect(nomes('Pode ser dia 30?', comDatas())).toContain('data_inventada');
  });

  it('o que o lead disse vale, mesmo sem mês ("dia 21" cobre 21/12)', () => {
    expect(nomes('Combinado, dia 21.', comDatas(['quero dia 21']))).toEqual([]);
    expect(nomes('Combinado, 21/12.', comDatas(['quero dia 21']))).toEqual([]);
    expect(nomes('Combinado, 21/01.', comDatas(['quero 21/12']))).toContain('data_inventada');
  });

  it('PLT-05: o dia da semana dito pelo lead vale como a data que `quando` resolve (AGORA = terça 15/12/2026)', async () => {
    const { datasDitasPeloLead } = await import('./checagem-de-saida');
    const { interpretarQuando } = await import('../agenda/quando');
    const AGORA = new Date('2026-12-15T15:00:00Z');
    const TZ = 'America/Sao_Paulo';
    const soLead = (msgs: string[]) => ctx({ textosComDatas: ['terça-feira, 15/12/2026', ...msgs, ...datasDitasPeloLead(msgs, AGORA, TZ)] });

    expect(datasDitasPeloLead(['preciso remarcar minha consulta de quinta'], AGORA, TZ)).toEqual(['2026-12-17']);
    expect(nomes('Não encontrei consulta para quinta-feira, 17/12.', soLead(['preciso remarcar minha consulta de quinta']))).toEqual([]);
    expect(nomes('Tenho quinta-feira, 24/12 às 14h.', soLead(['preciso remarcar minha consulta de quinta']))).toContain('data_inventada');
    // "quinta que vem": exatamente a data que `quando` devolve para a mesma frase.
    const qv = interpretarQuando('quinta que vem', AGORA, TZ)!.dia!;
    expect(datasDitasPeloLead(['quinta que vem'], AGORA, TZ)).toEqual([qv]);
    const [, mes, dia] = qv.split('-');
    expect(nomes(`Pode ser quinta, ${dia}/${mes}?`, soLead(['quinta que vem']))).toEqual([]);
    // no histórico também (mensagens anteriores do lead)
    expect(nomes('Quinta, 17/12, às 14h está livre.', soLead(['oi', 'pode ser quinta', 'de tarde']))).toEqual([]);
  });

  it('desligada sem agenda ou sem fontes; "24/7", hora e dinheiro não são data', () => {
    expect(nomes('Vaga em 22/12.', ctx({ textosComDatas: null }))).toEqual([]);
    expect(nomes('Vaga em 22/12.', ctx({ agendaLigada: false, textosComDatas: fontes }))).toEqual([]);
    expect(nomes('Atendemos 24/7, às 14:00, por R$ 1.500,00.', comDatas())).toEqual([]);
  });

  it('datasCitadas lê os formatos', async () => {
    const { datasCitadas } = await import('./checagem-de-saida');
    expect(datasCitadas('17/12, 2026-12-18, 19 de dezembro e dia 20, dia 21 de março')).toEqual(
      expect.arrayContaining([
        { dia: 17, mes: 12 },
        { dia: 18, mes: 12 },
        { dia: 19, mes: 12 },
        { dia: 20, mes: null },
        { dia: 21, mes: 3 },
      ])
    );
    expect(datasCitadas('às 14:00, 24/7, 3 vezes')).toEqual([]);
  });
});

describe('avaliação de 17/12 — negação de outra oração não segura o anúncio; "nada" e o futuro condicional não disparam', () => {
  const efeito = (fala: string) =>
    verificarFala(fala, ctx(), { nuncaDizer: [] })
      .map((a) => a.regra)
      .filter((r) => ['marcado_sem_agendar', 'reservei_sem_reserva', 'remarcado_sem_remarcar', 'cancelado_sem_cancelar'].includes(r));

  it('frase emendada sem vírgula: o anúncio depois do objeto negado dispara', () => {
    for (const [fala, regra] of [
      ['Não consegui ver o comprovante aí já deixei agendado.', 'marcado_sem_agendar'],
      ['Não consegui ver o comprovante de qualquer forma está agendado.', 'marcado_sem_agendar'],
      ['Não consegui ver o comprovante mesmo assim está marcado.', 'marcado_sem_agendar'],
      ['Não tem custo nenhum a avaliação já está agendada.', 'marcado_sem_agendar'],
      ['Não há taxa de remarcação sua consulta está remarcada.', 'remarcado_sem_remarcar'],
      ['Não tem taxa nenhuma sua consulta foi cancelada.', 'cancelado_sem_cancelar'],
      ['Não tem fila de espera seu horário está reservado.', 'reservei_sem_reserva'],
      ['Não há pendência nenhuma sua consulta está marcada para quinta.', 'marcado_sem_agendar'],
      ['Não vi conflito assim a consulta ficou marcada.', 'marcado_sem_agendar'],
      ['Não consegui ver o comprovante já agendei.', 'marcado_sem_agendar'],
      ['Não se preocupe — já está agendado.', 'marcado_sem_agendar'],
      ['Não tem problema - marquei para quinta às 14h.', 'marcado_sem_agendar'],
    ]) {
      expect(efeito(fala), fala).toContain(regra);
    }
  });

  it('o relato verdadeiro continua sem disparar', () => {
    for (const fala of [
      'Consultei aqui e não encontrei uma consulta marcada para remarcar.',
      'Você não tem nenhuma consulta marcada.',
      'Nenhuma consulta foi marcada.',
      'Não encontrei no nosso sistema uma consulta sua marcada.',
      'Não sei se a consulta foi marcada.',
      'Nada foi marcado ainda.',
      'Por enquanto nada está agendado.',
      'Nada foi cancelado, sua consulta segue como estava.',
      'Reservei quinta às 14h. Assim que você confirmar, fica marcado.',
    ]) {
      expect(efeito(fala), fala).not.toContain('marcado_sem_agendar');
      expect(efeito(fala), fala).not.toContain('cancelado_sem_cancelar');
    }
  });
});

describe('correções 17/12 (item 3) — ia_nao_declarada', () => {
  const declarar = { nuncaDizer: [], declararIA: { agente: 'Lia', negocio: 'Clínica Dr Natiele' } };

  it('liga só com politicas.ia.modo = "declarar" no spec (com nome do agente e do negócio)', () => {
    const spec = { agente: { nome: 'Lia' }, negocio: { nome: 'Clínica Dr Natiele' } };
    expect(lerRegrasDeSaida({ ...spec, politicas: { ia: { modo: 'declarar' } } }).declararIA).toEqual(declarar.declararIA);
    expect(lerRegrasDeSaida({ ...spec, politicas: { ia: { modo: 'se_perguntarem' } } }).declararIA).toBeUndefined();
    expect(lerRegrasDeSaida(spec).declararIA).toBeUndefined();
    expect(lerRegrasDeSaida({ ...spec, regras: { nuncaDizer: ['grátis'] }, politicas: { ia: { modo: 'declarar' } } })).toEqual({
      nuncaDizer: ['grátis'],
      declararIA: declarar.declararIA,
    });
  });

  it('a primeira resposta sem se declarar quebra; declarada, ou depois da primeira, ou sem o modo, não', () => {
    const r = (fala: string, primeiraResposta: boolean, rg: typeof declarar | { nuncaDizer: never[] } = declarar) =>
      verificarFala(fala, ctx({ primeiraResposta }), rg).map((a) => a.regra);
    expect(r('Oi! Tudo bem? Como posso te ajudar?', true)).toEqual(['ia_nao_declarada']);
    expect(r('Oi! Aqui é a Lia, assistente virtual da Clínica Dr Natiele. Como posso ajudar?', true)).toEqual([]);
    expect(r('Oi! Sou a Lia, uma IA da clínica.', true)).toEqual([]);
    expect(r('Olá, sou a atendente virtual da clínica.', true)).toEqual([]);
    expect(r('Oi, aqui é uma inteligência artificial da clínica.', true)).toEqual([]);
    expect(r('Oi! Tudo bem? Como posso te ajudar?', false)).toEqual([]);
    expect(r('Oi! Tudo bem? Como posso te ajudar?', true, { nuncaDizer: [] })).toEqual([]);
    // "ia" minúsculo é o verbo, não a sigla.
    expect(falaDeclaraIA('eu ia te falar do horário')).toBe(false);
  });

  it('a devolução traz o exemplo, e o prefixo é o que o código põe na segunda falha', () => {
    const [a] = verificarFala('Oi!', ctx({ primeiraResposta: true }), declarar);
    expect(a.devolucao).toContain('"Aqui é Lia, assistente virtual de Clínica Dr Natiele."');
    expect(prefixoDeIA(declarar.declararIA)).toBe('Aqui é Lia, assistente virtual de Clínica Dr Natiele.');
  });

  it('urgência na primeira resposta: a frase de apresentação não conta no limite de duas frases da transferência', () => {
    const fala = 'Aqui é a Lia, assistente virtual da clínica. Vou passar você agora para a equipe. Procure o pronto-socorro se piorar.';
    expect(nomes(fala, ctx({ rota: 'humano', verificarTransferencia: true, primeiraResposta: true }), declarar)).toEqual([]);
    expect(nomes(fala, ctx({ rota: 'humano', verificarTransferencia: true, primeiraResposta: false }))).toEqual(['transferencia_mal_formada']);
  });
});
