/**
 * PROVISIONAMENTO — o prompt por seções: cada campo do spec aparece onde
 * deve, seção sem conteúdo não entra, e o teto de tamanho é respeitado.
 *
 * ETAPA G: identidade sem "atendente virtual", apresentação como inspiração,
 * proibido "vou confirmar com a equipe" sem transferir, orientação ao
 * transferir, CATÁLOGO com unidade e COMO VENDER para papel sdr.
 */

import { describe, it, expect } from 'vitest';
import { validateAgainstSchema, completarNulos } from '../ai/json-schema-lite';
import { schemaEhEstrito } from '../ai/responses';
import { montarPrompt, schemaDeSaida, linhaDoCatalogo, LIMITE_PROMPT_CHARS, PromptLongoDemaisError } from './prompt';
import { validarSpec } from './spec';
import { SPEC_MINIMO, SPEC_CLINICA, SPEC_SDR } from './fixtures.test-util';

const secoesDe = (prompt: string) =>
  prompt.split('\n\n---\n\n').map((bloco) => bloco.split('\n')[0]);

describe('montarPrompt — spec completo (clínica, papel recepcao)', () => {
  const prompt = montarPrompt(validarSpec(SPEC_CLINICA));

  it('E4.3: instruções primeiro, dados (negócio e catálogo) no fim; sem FOLLOW-UP no prompt de atendimento', () => {
    expect(secoesDe(prompt)).toEqual([
      'IDENTIDADE',
      'REGRAS',
      'TRANSFERÊNCIA',
      'ESTILO',
      'AGENDA',
      'COMO ATENDER',
      'SOBRE O NEGÓCIO',
      'CATÁLOGO',
      'FORMATO DA RESPOSTA',
    ]);
    expect(prompt).not.toContain('FOLLOW-UP');
    expect(prompt).not.toContain('{{objetivo_do_passo}}');
  });

  it('E4.3: o prompt é a parte FIXA — igual byte a byte a cada montagem, sem data, hora nem memória', () => {
    expect(montarPrompt(validarSpec(SPEC_CLINICA))).toBe(prompt);
    expect(prompt).not.toMatch(/AGORA|Hoje é|O QUE SABEMOS|ONDE ESTAMOS|<estado>/);
  });

  it('E4.2: negocio.sobre aparece uma vez; negócio e catálogo em XML', () => {
    expect(prompt.split('Clínica médica com foco em atenção primária').length - 1).toBe(1);
    expect(prompt).toContain('<negocio>\nClínica médica');
    expect(prompt).toContain('</negocio>');
    expect(prompt).toContain('<catalogo>\n- Consulta clínica');
    expect(prompt).toContain('</catalogo>');
  });

  it('IDENTIDADE: nome, papel, negócio e tom — sem "atendente virtual"; apresentação é inspiração; só confirma IA se perguntarem', () => {
    expect(prompt).toContain('Você é Bia, da recepção e do atendimento de Clínica Vida Plena (clínica de saúde), no WhatsApp.');
    expect(prompt).toContain('Seu tom é acolhedor');
    expect(prompt).not.toContain('atendente virtual');
    expect(prompt).toContain('usando como base (inspiração, não frase pronta para repetir): "Oi! Eu sou a Bia, da Clínica Vida Plena."');
    expect(prompt).not.toContain('apresente-se assim:');
    expect(prompt).toContain('Não se declare "virtual", "assistente de IA" ou "robô" por conta própria.');
    expect(prompt).toContain('Se perguntarem se é uma pessoa ou uma IA, confirme com naturalidade');
    expect(prompt).toContain('Nunca diga que é humano.');
  });

  it('SOBRE O NEGÓCIO: sobre, endereço, contato e diferenciais', () => {
    expect(prompt).toContain('Clínica médica com foco em atenção primária');
    expect(prompt).toContain('Endereço: Rua das Flores, 120');
    expect(prompt).toContain('Contato: (19) 3333-0000');
    expect(prompt).toContain('- Sem fila: hora marcada');
  });

  it('CATÁLOGO (E4.2): "Nome — R$ X — descrição", sem duração e sem "sob consulta"; regra de não inventar unidade', () => {
    expect(prompt).toContain('- Consulta clínica — R$ 250,00 — Consulta com clínico geral');
    expect(prompt).toContain('- Avaliação\n');
    expect(prompt).toContain('Para item SEM unidade, diga só o valor — nunca acrescente "cada", "por sessão" ou "por mês" por conta própria.');
    expect(prompt).toContain('Item sem valor na lista: não invente nem estime.');
    expect(prompt).not.toContain('(duração');
    expect(prompt).not.toContain('sob consulta');
    expect(prompt).not.toContain('Só os serviços que as ferramentas de agenda listam'); // todos agendáveis
  });

  it('COMO ATENDER: triagem, lembrar, base — e PROIBIDO "vou confirmar com a equipe" sem transferir', () => {
    expect(prompt).toContain('- Qual seu nome?');
    expect(prompt).toContain('ferramenta `lembrar`');
    expect(prompt).toContain('- motivo: motivo do contato');
    expect(prompt).toContain('consulte a base quando a resposta não estiver neste prompt.');
    expect(prompt).toContain('É PROIBIDO dizer "vou confirmar com a equipe", "vou verificar e te retorno" ou qualquer promessa de retorno sem transferir');
    expect(prompt).toContain('transfira (rota "humano") explicando o motivo ao lead');
    expect(prompt).not.toContain('Diga que vai confirmar com a equipe');
  });

  it('AGENDA: o roteiro pelas ferramentas, a reserva guardada na conversa e a proibição de inventar horário', () => {
    expect(prompt).toContain('Nunca invente, calcule ou prometa horário');
    expect(prompt).toContain('`consultar_horarios`');
    expect(prompt).toContain('A reserva fica guardada na conversa');
    expect(prompt).toContain('menos de 2h de antecedência');
    // E4.1: nada de "peça o período", nada do atalho "agendar aceita o horário direto".
    expect(prompt).not.toContain('peça o período');
    expect(prompt).not.toContain('aceita o horário direto');
    expect(prompt).not.toContain('Se ele já disse "sim"');
    expect(prompt).toContain('se a pessoa disse dia ou período, consulte com ele; se não disse, consulte e ofereça as primeiras opções');
    expect(prompt).toContain('consulte com `quantidade` 1 e reserve esse horário');
  });

  /*
    Onda 2 / 2A — o fecho depende de o serviço agendável ter valor. A trava
    (`agenda.exigirReserva`) é a ferramenta; o texto só diz o roteiro.
  */
  it('AGENDA: serviço com valor → dia, hora e valor e "pode marcar?"; sem valor → a escolha já é a confirmação; misto → os dois', () => {
    const secao = (p: string) => p.split('\n\n---\n\n').find((b) => b.startsWith('AGENDA')) ?? '';
    const soComValor = montarPrompt(validarSpec({ ...SPEC_CLINICA, servicos: [{ nome: 'Consulta', duracaoMinutos: 30, valorPadrao: 250 }] }));
    const comValor = secao(soComValor);
    expect(comValor).toContain('o lead escolhe → `reservar` → diga dia, hora e valor e pergunte se pode marcar → no sim, `agendar`');
    expect(comValor).toContain('`agendar` só marca o que foi reservado e, em serviço com valor, só depois de você ter escrito esse valor ao lead em reais');
    expect(comValor).not.toContain('a escolha de um horário oferecido já é a confirmação');

    const servicos = (lista: unknown[]) => montarPrompt(validarSpec({ ...SPEC_CLINICA, servicos: lista }));
    const gratis = secao(servicos([{ nome: 'Avaliação', duracaoMinutos: 30, valorPadrao: 0 }, { nome: 'Retorno', duracaoMinutos: 20 }]));
    expect(gratis).toContain('a escolha de um horário oferecido já é a confirmação: `reservar` e `agendar` no mesmo turno');
    expect(gratis).not.toContain('diga dia, hora e valor');

    const misto = secao(servicos([{ nome: 'Avaliação', duracaoMinutos: 30, valorPadrao: 0 }, { nome: 'Consulta', duracaoMinutos: 30, valorPadrao: 250 }]));
    expect(misto).toContain('Serviço com valor: o lead escolhe → `reservar` → diga dia, hora e valor');
    expect(misto).toContain('Serviço sem valor: a escolha de um horário oferecido já é a confirmação');
  });

  it('E4.1: precedência do spec no topo das REGRAS e nenhuma frase fixa que contradiz o spec', () => {
    const regras = prompt.split('\n\n---\n\n').find((b) => b.startsWith('REGRAS')) ?? '';
    expect(regras.split('\n\n')[1]).toBe('Quando o spec deste cliente disser diferente deste texto padrão, vale o spec.');
    const vendedor = montarPrompt(validarSpec({ ...SPEC_CLINICA, agente: { ...SPEC_CLINICA.agente, papel: 'sdr' } }));
    for (const velha of [
      'a pessoa precisa sentir que foi ouvida antes de ser encaminhada',
      'explique que não é algo que você pode tratar e ofereça a equipe',
      'a pergunta sair do seu escopo depois de uma tentativa honesta',
      'Em urgência de saúde, oriente a procurar atendimento de emergência',
      'Não repita o que a pessoa acabou de dizer',
      'consulte a base de conhecimento antes de responder',
      'sem pular para a oferta',
      'registre e ofereça retomar depois',
    ]) {
      expect(prompt).not.toContain(velha);
      expect(vendedor).not.toContain(velha);
    }
    expect(vendedor).toContain('pule a etapa cujo dado a pessoa já deu');
    expect(vendedor).toContain('aceite e deixe a porta aberta');
    expect(prompt).toContain('diga que não pode avaliar isso por mensagem e ofereça o próximo passo do roteiro');
    expect(prompt).toContain('querer agendar, perguntar preço ou ter dúvida não é motivo de transferência');
    expect(prompt).toContain('Não parafraseie o que a pessoa disse');
  });

  it('REGRAS: nunca responder, sempre transferir, limites e links', () => {
    expect(prompt).toContain('NUNCA responda sobre');
    expect(prompt).toContain('- diagnóstico');
    expect(prompt).toContain('SEMPRE transfira para um humano (rota "humano")');
    expect(prompt).toContain('- urgência');
    expect(prompt).toContain('- não prometer resultados');
    expect(prompt).toContain('- Instagram: https://instagram.com/vidaplena');
  });

  it('TRANSFERÊNCIA: 1–2 frases de orientação enviadas antes; a mensagem fixa só se o agente não escrever; urgência → emergência', () => {
    expect(prompt).toContain('escreva em mensagem_de_resposta 1 ou 2 frases de orientação');
    // 02/12 (D): "o que fazer enquanto espera" virava tarefa inventada para o lead
    // ("pode ir separando seus documentos"). Quem espera só aguarda: a equipe responde na conversa.
    expect(prompt).toContain('o motivo (sem detalhe técnico) e que a equipe responde por aqui; a pessoa só aguarda. Ex.:');
    expect(prompt).not.toContain('o que fazer enquanto espera');
    expect(prompt).toContain('Na urgência, transfira de imediato com a orientação que o briefing deste cliente der, sem perguntar sobre sintoma.');
    expect(prompt).toContain('Esse texto é enviado à pessoa antes da transferência. Se você não escrever nada, o sistema manda: "Vou chamar alguém da equipe para te ajudar, um instante."');
    expect(prompt).not.toContain('não escreva despedida');
  });

  it('ESTILO e FORMATO: sem emoji, uma pergunta por vez, JSON com rota; com rota humano a mensagem é a orientação', () => {
    expect(prompt).toContain('sem emoji');
    expect(prompt).toContain('Uma pergunta por vez');
    expect(prompt).toContain('rota: "respondeu"');
    expect(prompt).toContain('Com rota "humano", são as 1–2 frases de orientação enviadas antes da transferência.');
  });
});

describe('montarPrompt — papel sdr (v1.1): COMO VENDER e CATÁLOGO com unidade', () => {
  const prompt = montarPrompt(validarSpec(SPEC_SDR));

  it('COMO VENDER vem logo depois de COMO ATENDER (o processo), antes dos dados', () => {
    expect(secoesDe(prompt)).toEqual([
      'IDENTIDADE',
      'TRANSFERÊNCIA',
      'ESTILO',
      'AGENDA',
      'COMO ATENDER',
      'COMO VENDER',
      'SOBRE O NEGÓCIO',
      'CATÁLOGO',
      'FORMATO DA RESPOSTA',
    ]);
  });

  it('IDENTIDADE diz o papel de pré-venda', () => {
    expect(prompt).toContain('Você é Sofia, responsável pela pré-venda — entender o interesse e levar ao próximo passo de Studio Luz');
  });

  it('COMO VENDER: objetivo, roteiro numerado, gatilhos, objeções em tabela e fechamento', () => {
    expect(prompt).toContain('Objetivo da conversa: levar a pessoa a marcar uma avaliação — o agendamento é a conversão.');
    expect(prompt).toContain('1. Descobrir o que incomoda a pessoa\n2. Mostrar o tratamento certo para isso\n3. Oferecer a avaliação gratuita');
    expect(prompt).toContain('Quando oferecer (gatilhos');
    expect(prompt).toContain('- Perguntou preço');
    expect(prompt).toContain('| Objeção | Como responder |');
    expect(prompt).toContain('| Está caro | A avaliação é gratuita e o plano cabe em 10x. |');
    expect(prompt).toContain('Fechamento: Proponha o horário mais próximo e confirme.');
    expect(prompt).toContain('Nunca pressione');
  });

  it('CATÁLOGO: unidade por item, item sem valor, sem duração', () => {
    expect(prompt).toContain('- Avaliação\n');
    expect(prompt).toContain('- Limpeza de pele — R$ 180,00 por sessão\n');
    expect(prompt).toContain('- Plano mensal — R$ 390,00 por mês — 4 sessões por mês');
    expect(prompt).toContain('- Pacote 10 sessões — R$ 1.500,00 por pacote');
    expect(prompt).not.toContain('(duração');
    expect(prompt).toContain('Só os serviços que as ferramentas de agenda listam se marcam por elas');
  });

  it('FOLLOW-UP (E4.2): fora do prompt de atendimento; os toques vivem no objetivo de cada nó (template-fluxo)', () => {
    expect(prompt).not.toContain('FOLLOW-UP');
    expect(prompt).not.toContain('Toque 1');
    expect(prompt).not.toContain('{{objetivo_do_passo}}');
  });

  it('papel sdr sem bloco vendas: COMO VENDER com o roteiro padrão', () => {
    const p = montarPrompt(validarSpec({ ...SPEC_MINIMO, agente: { ...SPEC_MINIMO.agente, papel: 'sdr' } }));
    expect(secoesDe(p)).toContain('COMO VENDER');
    expect(p).toContain('1. Entenda o que a pessoa procura e por quê');
    expect(p).not.toContain('| Objeção |');
  });

  it('papel suporte: identidade de suporte, sem COMO VENDER', () => {
    const p = montarPrompt(validarSpec({ ...SPEC_MINIMO, agente: { ...SPEC_MINIMO.agente, papel: 'suporte' } }));
    expect(p).toContain('Você é Léo, do suporte a quem já é cliente de Oficina do Zé');
    expect(secoesDe(p)).not.toContain('COMO VENDER');
  });
});

describe('linhaDoCatalogo', () => {
  it('as quatro formas', () => {
    const s = validarSpec({
      ...SPEC_MINIMO,
      servicos: [
        { nome: 'A', valorPadrao: 50, unidade: 'hora', duracaoMinutos: 60 },
        { nome: 'B', valorPadrao: 50 },
        { nome: 'C', duracaoMinutos: 15 },
        { nome: 'D', valorPadrao: 0, unidade: 'mes', agendavel: false, descricao: ' d ' },
        { nome: 'E', valorPadrao: null, agendavel: false },
      ],
    }).servicos;
    expect(s.map((x) => linhaDoCatalogo(x))).toEqual([
      'A — R$ 50,00 por hora',
      'B — R$ 50,00',
      // Sem valor: a linha vem sem valor (nada de "sob consulta" nem duração).
      'C',
      // 0 é gratuito; ausente ou null é item sem valor — não se confundem.
      'D — gratuito — d',
      'E',
    ]);
  });

  it('a regra do item sem valor só entra no prompt quando algum item está sem valor (0 é gratuito, não falta de valor)', () => {
    const comGratuito = montarPrompt(validarSpec({ ...SPEC_MINIMO, servicos: [{ nome: 'Avaliação', valorPadrao: 0, duracaoMinutos: 30 }, { nome: 'Consulta', valorPadrao: 200, duracaoMinutos: 30 }] }));
    expect(comGratuito).toContain('Avaliação — gratuito');
    expect(comGratuito).not.toContain('Item sem valor na lista');
    const semValor = montarPrompt(validarSpec({ ...SPEC_MINIMO, servicos: [{ nome: 'Avaliação', duracaoMinutos: 30 }] }));
    expect(semValor).toContain('<catalogo>\n- Avaliação\n</catalogo>');
    expect(semValor).toContain('Item sem valor na lista: não invente nem estime');
  });
});

describe('montarPrompt — spec mínimo', () => {
  const prompt = montarPrompt(validarSpec(SPEC_MINIMO));

  it('seções sem conteúdo não entram (catálogo, vender, agenda, regras, persona, exemplos)', () => {
    expect(secoesDe(prompt)).toEqual([
      'IDENTIDADE',
      'TRANSFERÊNCIA',
      'ESTILO',
      'COMO ATENDER',
      'SOBRE O NEGÓCIO',
      'FORMATO DA RESPOSTA',
    ]);
  });

  it('sem apresentação, manda apresentar-se pelo nome', () => {
    expect(prompt).toContain('Apresente-se pelo nome na primeira mensagem');
    expect(prompt).not.toContain('{{objetivo_do_passo}}');
  });
});

describe('limite de tamanho', () => {
  it(`acima de ${LIMITE_PROMPT_CHARS} caracteres recusa com a dica do que encurtar`, () => {
    const spec = validarSpec({
      ...SPEC_MINIMO,
      regras: { limites: Array.from({ length: 30 }, () => 'x'.repeat(300)) },
      servicos: Array.from({ length: 50 }, (_, i) => ({ nome: `Serviço ${i}`, duracaoMinutos: 30, descricao: 'y'.repeat(600) })),
    });
    expect(() => montarPrompt(spec)).toThrow(PromptLongoDemaisError);
    expect(() => montarPrompt(spec)).toThrow(/o limite é 30\.000/);
  });

  it('o spec da clínica e o SDR ficam bem abaixo do teto', () => {
    expect(montarPrompt(validarSpec(SPEC_CLINICA)).length).toBeLessThan(9000);
    expect(montarPrompt(validarSpec(SPEC_SDR)).length).toBeLessThan(9000);
  });
});

describe('schemaDeSaida (E3.1)', () => {
  type Prop = { type: unknown; enum?: unknown[]; description: string };
  const props = (s: ReturnType<typeof schemaDeSaida>) => s.properties as unknown as Record<string, Prop>;
  const specComRegras = validarSpec({
    ...SPEC_MINIMO,
    regras: { sempreTransferir: ['Cobrança ou pagamento em atraso', 'Reclamação grave'] },
  });

  it('seis campos na ordem do contrato, todos obrigatórios e objeto fechado (modo estrito)', () => {
    const s = schemaDeSaida();
    const ordem = ['intencao', 'rota', 'motivo_transferencia', 'motivo_encerramento', 'mensagem_de_resposta', 'resumo'];
    expect(Object.keys(s.properties)).toEqual(ordem);
    expect(s.required).toEqual(ordem);
    expect(s.additionalProperties).toBe(false);
    expect(schemaEhEstrito(s)).toBe(true);
  });

  it('rota: respondeu | humano | encerrou; intenção e motivo de encerramento são enums fechados', () => {
    const p = props(schemaDeSaida());
    expect(p.rota.enum).toEqual(['respondeu', 'humano', 'encerrou']);
    expect(p.intencao.enum).toEqual(['agendar', 'duvida', 'preco', 'objecao', 'recusa', 'urgencia', 'saudacao', 'outro']);
    expect(p.motivo_encerramento.type).toEqual(['string', 'null']);
    expect(p.motivo_encerramento.enum).toEqual(['pediu_parar', 'sem_interesse', 'concluido', null]);
  });

  it('motivo_transferencia: item_N por item de sempreTransferir + fora_do_escopo + null; sem o spec, só fora_do_escopo', () => {
    const p = props(schemaDeSaida(specComRegras));
    expect(p.motivo_transferencia.type).toEqual(['string', 'null']);
    expect(p.motivo_transferencia.enum).toEqual(['item_1', 'item_2', 'fora_do_escopo', null]);
    // O modelo precisa saber o que cada chave quer dizer.
    expect(p.motivo_transferencia.description).toContain('item_1 = Cobrança ou pagamento em atraso');
    expect(props(schemaDeSaida()).motivo_transferencia.enum).toEqual(['fora_do_escopo', null]);
  });

  it('os motivos internos do motor não entram no enum do modelo', () => {
    const enumDoModelo = props(schemaDeSaida(specComRegras)).motivo_transferencia.enum;
    for (const interno of ['modelo_indisponivel', 'erro_modelo', 'verificador']) {
      expect(enumDoModelo).not.toContain(interno);
    }
  });

  it('o validador do motor aceita o schema: compatível com a saída antiga (só rota/mensagem/resumo) depois de completar os nulos', () => {
    const s = schemaDeSaida(specComRegras);
    const valida = (v: unknown) => validateAgainstSchema(completarNulos(v, s), s).valid;
    const base = { intencao: 'duvida', rota: 'respondeu', mensagem_de_resposta: 'oi', resumo: 'x' };
    expect(valida(base)).toBe(true);
    expect(valida({ ...base, rota: 'humano', motivo_transferencia: 'item_2' })).toBe(true);
    expect(valida({ ...base, rota: 'humano', motivo_transferencia: 'verificador' })).toBe(false);
    expect(valida({ ...base, rota: 'encerrou', motivo_encerramento: 'pediu_parar' })).toBe(true);
    expect(valida({ ...base, rota: 'encerrou', motivo_encerramento: 'cansei' })).toBe(false);
    expect(valida({ ...base, intencao: 'preco_tratamento' })).toBe(false);
  });

  it('a mensagem com rota humano continua sendo a orientação', () => {
    expect(props(schemaDeSaida()).mensagem_de_resposta.description).toContain('1–2 frases de orientação');
  });
});

describe('FORMATO (E3.1 / E4.1): sem caixa alta e com a linha do encerrou', () => {
  const formato = montarPrompt(validarSpec(SPEC_MINIMO)).split('FORMATO DA RESPOSTA')[1];

  it('manda usar encerrou quando a pessoa pedir para parar ou disser que não tem interesse', () => {
    expect(formato).toContain('Use "encerrou" quando a pessoa pedir para não receber mais mensagens');
    expect(formato).toContain('disser que não tem interesse');
    expect(formato).toContain('motivo_transferencia');
  });

  it('o tom é normal: nada de "É PROIBIDO" nem "Responda SEMPRE"', () => {
    expect(formato).not.toContain('PROIBIDO');
    expect(formato).not.toContain('SEMPRE');
  });
});

describe('spec v1.2 no prompt (E5.1) e política de preço (E5.2)', () => {
  const base = { ...SPEC_CLINICA, versao: 1.2 };

  it('spec sem os campos novos: nenhuma seção nova', () => {
    const p = montarPrompt(validarSpec(SPEC_CLINICA));
    for (const t of ['PERSONA', 'EXEMPLOS', 'QUEM NÃO ATENDEMOS']) expect(secoesDe(p)).not.toContain(t);
  });

  it('persona: seção logo depois da identidade; o tom do agente é ignorado; nada disso dentro de REGRAS', () => {
    const p = montarPrompt(
      validarSpec({
        ...base,
        agente: { ...SPEC_CLINICA.agente, tom: 'formal', persona: { personalidade: 'calma e curiosa', tamanho: 'até 2 frases', variedade: 'não repita o bordão' } },
      })
    );
    expect(secoesDe(p).slice(0, 2)).toEqual(['IDENTIDADE', 'PERSONA']);
    expect(p).toContain('Personalidade: calma e curiosa');
    expect(p).toContain('Tamanho das mensagens: até 2 frases');
    expect(p).not.toContain('Seu tom é');
    const regras = p.split('\n\n---\n\n').find((b) => b.startsWith('REGRAS')) ?? '';
    expect(regras).not.toContain('calma e curiosa');
  });

  it('exemplos em XML, antes do negócio, com a instrução de variar', () => {
    const p = montarPrompt(
      validarSpec({ ...base, exemplos: [{ caso: 'pergunta de "preço"', dialogo: [{ lead: 'quanto é?', agente: 'Depende do que você precisa.' }] }] })
    );
    expect(p).toContain('<exemplo caso="pergunta de \'preço\'">\nLead: quanto é?\nAgente: Depende do que você precisa.\n</exemplo>');
    expect(p).toContain('são exemplos de tom e sequência'.replace('são', 'São'));
    expect(p).toContain('varie as palavras, não copie');
    const s = secoesDe(p);
    expect(s.indexOf('EXEMPLOS')).toBeLessThan(s.indexOf('SOBRE O NEGÓCIO'));
  });

  it('naoAtende vira a seção QUEM NÃO ATENDEMOS', () => {
    const p = montarPrompt(validarSpec({ ...base, naoAtende: [{ situacao: 'quem procura emprego', resposta: 'Mande o currículo por e-mail.' }] }));
    expect(p).toContain('- quem procura emprego → Mande o currículo por e-mail.');
  });

  it('roteiro estruturado renderiza etapa, objetivo, exemplo, saída e pulo', () => {
    const p = montarPrompt(
      validarSpec({ ...SPEC_SDR, versao: 1.2, vendas: { roteiro: ['Descobrir', { etapa: 'Oferta', objetivo: 'propor a avaliação', exemplo: 'Que tal quinta?', saiQuando: 'aceitou', pulaSe: 'já pediu horário' }] } })
    );
    expect(p).toContain('1. Descobrir\n2. Oferta — propor a avaliação. Exemplo: "Que tal quinta?". Sai quando: aceitou. Pule se: já pediu horário');
  });

  it('sempreTransferir com chave: o prompt diz qual motivo usar, o enum leva a chave e item sem chave segue item_N', () => {
    const spec = validarSpec({ ...base, regras: { sempreTransferir: ['urgência', { chave: 'cobranca', texto: 'cobrança em atraso' }] } });
    expect(montarPrompt(spec)).toContain('- cobrança em atraso (motivo_transferencia: cobranca)');
    expect(montarPrompt(spec)).toContain('- urgência\n');
    const motivos = (schemaDeSaida(spec).properties as unknown as Record<string, { enum: unknown[] }>).motivo_transferencia.enum;
    expect(motivos).toEqual(['item_1', 'cobranca', 'fora_do_escopo', null]);
  });

  const comPreco = (preco: Record<string, unknown>) =>
    montarPrompt(
      validarSpec({
        ...base,
        servicos: [
          { nome: 'Avaliação', duracaoMinutos: 30, valorPadrao: 150 },
          { nome: 'Implante', valorPadrao: 4000, agendavel: false },
        ],
        politicas: { preco },
      })
    );

  it('modo informar: valores como sempre; a frase pivô entra como "Sobre preço"', () => {
    const p = comPreco({ modo: 'informar', frasePivo: 'Parcelamos em 10x.' });
    expect(p).toContain('- Implante — R$ 4.000,00');
    expect(p).toContain('Sobre preço: Parcelamos em 10x.');
  });

  it('modo so_da_etapa_agendada: só o valor do serviço agendável aparece; o de tratamento nunca', () => {
    const p = comPreco({ modo: 'so_da_etapa_agendada', frasePivo: 'A doutora passa o valor na avaliação.' });
    expect(p).toContain('- Avaliação — R$ 150,00');
    expect(p).toContain('- Implante\n');
    expect(p).not.toContain('4.000');
    expect(p).toContain('A doutora passa o valor na avaliação.');
  });

  it('modos faixa e nunca: nenhum valor no catálogo', () => {
    for (const modo of ['faixa', 'nunca']) {
      const p = comPreco({ modo });
      expect(p).not.toContain('R$ 150');
      expect(p).not.toContain('4.000');
    }
    expect(comPreco({ modo: 'nunca' })).toContain('nunca cite valor em reais');
  });
});

describe('correções 17/12 — politicas.ia.modo e a linha do encerrou', () => {
  it('item 3: sem o campo novo, o prompt é idêntico ao de "se_perguntarem" e mantém a linha de sempre', () => {
    const sem = montarPrompt(validarSpec(SPEC_CLINICA));
    const padrao = montarPrompt(validarSpec({ ...SPEC_CLINICA, politicas: { ia: { modo: 'se_perguntarem' } } }));
    expect(padrao).toBe(sem);
    expect(sem).toContain('Não se declare "virtual", "assistente de IA" ou "robô" por conta própria.');
  });

  it('item 3: "declarar" manda se declarar na primeira mensagem de toda conversa, urgência e transferência incluídas', () => {
    const spec = validarSpec({ ...SPEC_CLINICA, politicas: { ia: { modo: 'declarar' } } });
    const p = montarPrompt(spec);
    expect(p).not.toContain('Não se declare');
    expect(p).toContain('Na primeira mensagem de toda conversa — inclusive em urgência e quando for passar para a equipe — diga que você é a assistente virtual de');
    expect(p).toContain(`"Aqui é ${spec.agente.nome}, assistente virtual de ${spec.negocio.nome}"`);
  });

  it('item 3: modo desconhecido é recusado no spec', () => {
    expect(() => validarSpec({ ...SPEC_CLINICA, politicas: { ia: { modo: 'sempre' } } })).toThrow(/politicas\.ia\.modo precisa ser um de: se_perguntarem, declarar/);
  });

  it('item 4: "encerrou" só para parar, sem interesse ou tudo resolvido; "vou pensar" é "respondeu"', () => {
    const p = montarPrompt(validarSpec(SPEC_CLINICA));
    expect(p).toContain('"encerrou" só quando a pessoa pede para parar, diz que não tem interesse ou teve tudo resolvido; "vou pensar" é "respondeu".');
    expect(p).not.toContain('"encerrou" quando a conversa acabou');
    expect((schemaDeSaida() as { properties: { rota: { description: string } } }).properties.rota.description).toContain('"vou pensar" é "respondeu"');
  });
});
