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

  it('tem as seções na ordem fixa (sem COMO VENDER: papel recepcao)', () => {
    expect(secoesDe(prompt)).toEqual([
      'IDENTIDADE',
      'SOBRE O NEGÓCIO',
      'CATÁLOGO',
      'COMO ATENDER',
      'AGENDA',
      'REGRAS',
      'TRANSFERÊNCIA',
      'ESTILO',
      'FOLLOW-UP',
      'FORMATO DA RESPOSTA',
    ]);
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

  it('CATÁLOGO: "Nome — R$ X (duração Y min) — descrição"; sem valor → "valor sob consulta"; regra de não inventar unidade', () => {
    expect(prompt).toContain('- Consulta clínica — R$ 250,00 (duração 30 min) — Consulta com clínico geral');
    expect(prompt).toContain('- Avaliação — valor sob consulta (duração 20 min)');
    expect(prompt).toContain('Para item SEM unidade, diga só o valor — nunca acrescente "cada", "por sessão" ou "por mês" por conta própria.');
    expect(prompt).toContain('"Valor sob consulta": não invente nem estime.');
    expect(prompt).not.toContain('Só os itens com duração se marcam'); // todos agendáveis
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

  it('FOLLOW-UP (compat v1) carrega {{objetivo_do_passo}} e a mensagem única de referência', () => {
    expect(prompt).toContain('{{objetivo_do_passo}}');
    expect(prompt).toContain('Mensagem de referência do follow-up');
    expect(prompt).toContain('"Oi {{nome}}, ficou alguma dúvida? Posso ajudar."');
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

  it('COMO VENDER entra entre COMO ATENDER e AGENDA', () => {
    expect(secoesDe(prompt)).toEqual([
      'IDENTIDADE',
      'SOBRE O NEGÓCIO',
      'CATÁLOGO',
      'COMO ATENDER',
      'COMO VENDER',
      'AGENDA',
      'TRANSFERÊNCIA',
      'ESTILO',
      'FOLLOW-UP',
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

  it('CATÁLOGO: unidade por item, item sem duração, item sem valor', () => {
    expect(prompt).toContain('- Avaliação — valor sob consulta (duração 30 min)');
    expect(prompt).toContain('- Limpeza de pele — R$ 180,00 por sessão (duração 60 min)');
    expect(prompt).toContain('- Plano mensal — R$ 390,00 por mês — 4 sessões por mês');
    expect(prompt).toContain('- Pacote 10 sessões — R$ 1.500,00 por pacote (duração 60 min)');
    expect(prompt).toContain('Só os itens com duração se marcam pelas ferramentas de agenda');
  });

  it('FOLLOW-UP: uma mensagem de referência por toque', () => {
    expect(prompt).toContain('- Toque 1: "Oi {{nome}}, ficou alguma dúvida sobre a avaliação?"');
    expect(prompt).toContain('- Toque 3: "Se preferir, retomo em outro momento — me avisa."');
    expect(prompt).not.toContain('Mensagem de referência do follow-up (adapte');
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
    expect(s.map(linhaDoCatalogo)).toEqual([
      'A — R$ 50,00 por hora (duração 60 min)',
      'B — R$ 50,00',
      'C — valor sob consulta (duração 15 min)',
      // 0 é gratuito; ausente ou null é "valor sob consulta" — não se confundem.
      'D — gratuito — d',
      'E — valor sob consulta',
    ]);
  });

  it('a regra "valor sob consulta" só entra no prompt quando algum item está sem valor (0 é gratuito, não falta de valor)', () => {
    const comGratuito = montarPrompt(validarSpec({ ...SPEC_MINIMO, servicos: [{ nome: 'Avaliação', valorPadrao: 0, duracaoMinutos: 30 }, { nome: 'Consulta', valorPadrao: 200, duracaoMinutos: 30 }] }));
    expect(comGratuito).toContain('Avaliação — gratuito (duração 30 min)');
    expect(comGratuito).not.toContain('Valor sob consulta');
    const semValor = montarPrompt(validarSpec({ ...SPEC_MINIMO, servicos: [{ nome: 'Avaliação', duracaoMinutos: 30 }] }));
    expect(semValor).toContain('Avaliação — valor sob consulta (duração 30 min)');
    expect(semValor).toContain('"Valor sob consulta": não invente nem estime');
  });
});

describe('montarPrompt — spec mínimo', () => {
  const prompt = montarPrompt(validarSpec(SPEC_MINIMO));

  it('seções sem conteúdo não entram (catálogo, vender, agenda, regras, follow-up)', () => {
    expect(secoesDe(prompt)).toEqual([
      'IDENTIDADE',
      'SOBRE O NEGÓCIO',
      'COMO ATENDER',
      'TRANSFERÊNCIA',
      'ESTILO',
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
