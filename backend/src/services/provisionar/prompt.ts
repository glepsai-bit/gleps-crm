/**
 * PROVISIONAMENTO — o systemPrompt montado por SEÇÕES a partir do spec.
 *
 * ONDA 3 (E4.3): instruções primeiro, dados no fim, e nada que varie por turno
 * (data, nome do lead, memória) — o prompt é a parte FIXA do agente, idêntica
 * byte a byte em todo turno e conversa (prefixo de cache). Ordem: IDENTIDADE ·
 * PERSONA (v1.2) · REGRAS (precedência) · TRANSFERÊNCIA · ESTILO · AGENDA
 * (ferramentas) · COMO ATENDER · COMO VENDER (só papel sdr) · QUEM NÃO
 * ATENDEMOS (v1.2) · EXEMPLOS (v1.2) · SOBRE O NEGÓCIO e CATÁLOGO (em XML) ·
 * FORMATO DA RESPOSTA. Uma seção sem conteúdo no spec não entra — prompt curto
 * é prompt obedecido.
 *
 * ONDA 3 (E4.2): o catálogo não mostra duração nem "sob consulta" (o modelo
 * copiava o rótulo para o lead); `negocio.sobre` entra uma vez (o motor não
 * repete o `businessContext` quando ele já está aqui); a seção FOLLOW-UP não
 * está mais no prompt de atendimento: o motor a injeta só no nó de follow-up
 * (`FOLLOWUP_PROMPT_HINT` com o objetivo do toque).
 *
 * ETAPA G (piloto da Sofia) mudou quatro coisas que deixavam o agente pior:
 * - IDENTIDADE não se apresenta como "atendente virtual"; só confirma que é
 *   IA se perguntarem;
 * - `apresentacao` é inspiração, não frase a repetir;
 * - "vou confirmar com a equipe" sem transferir é proibido — ou tem a
 *   informação, ou transfere dizendo o motivo;
 * - ao transferir, o agente escreve 1–2 frases de orientação que o motor
 *   ENVIA antes da transferência (`enviarTextoAoTransferir` no ai.atender).
 *
 * Puro: sem banco. O que depende da conta (dia de hoje, memória, trechos da
 * base, etapas reais) o `ai-agent.service` acrescenta em tempo de execução.
 */

import { servicosAgendaveis, textoDaRegraDeTransferencia, type SpecV1 } from './spec';
import { regraDePrecoParaOPrompt, valorDoServicoPodeAparecer } from './politica-preco';
import {
  INTENCOES,
  ROTAS,
  MOTIVOS_DE_ENCERRAMENTO,
  MOTIVO_FORA_DO_ESCOPO,
  chavesDeTransferencia,
} from '../ai/saida-do-agente';

/** Teto do prompt gerado. Acima disso o operador precisa encurtar o briefing. */
export const LIMITE_PROMPT_CHARS = 30_000;

const TOM: Record<SpecV1['agente']['tom'], string> = {
  acolhedor: 'acolhedor e próximo — reaja em meia frase ao ponto principal e siga para o próximo passo',
  direto: 'direto e objetivo — responde o que foi perguntado, sem rodeio nem floreio',
  formal: 'formal e cortês — trata por "você", sem gíria, sem intimidade',
  descontraido: 'descontraído e leve — conversa como gente, sem perder a clareza',
};

const SEGMENTO: Record<SpecV1['negocio']['segmento'], string> = {
  clinica: 'clínica de saúde',
  estetica: 'clínica/estúdio de estética',
  academia: 'academia',
  servicos: 'empresa de serviços',
  outro: 'negócio',
};

const PAPEL: Record<SpecV1['agente']['papel'], string> = {
  sdr: 'responsável pela pré-venda — entender o interesse e levar ao próximo passo',
  recepcao: 'da recepção e do atendimento',
  suporte: 'do suporte a quem já é cliente',
};

const UNIDADE: Record<NonNullable<SpecV1['servicos'][number]['unidade']>, string> = {
  sessao: 'por sessão',
  mes: 'por mês',
  pacote: 'por pacote',
  unidade: 'por unidade',
  hora: 'por hora',
  avaliacao: 'por avaliação',
};

const OBJETIVO_DE_VENDA: Record<NonNullable<SpecV1['vendas']>['objetivo'], string> = {
  'agendar avaliacao': 'levar a pessoa a marcar uma avaliação — o agendamento é a conversão',
  fechar: 'fechar nesta conversa — confirmar o serviço ou plano escolhido e o próximo passo para começar',
  qualificar: 'qualificar o interesse (necessidade, urgência, se faz sentido) e encaminhar para a equipe fechar',
};

const ROTEIRO_PADRAO = [
  'Entenda o que a pessoa procura e por quê (uma pergunta por vez).',
  'Conecte a necessidade dela com o item certo do catálogo, sem listar tudo.',
  'Ofereça o próximo passo concreto (horário, avaliação ou contato da equipe).',
  'Confirme o combinado e feche a conversa com o que acontece a seguir.',
];

const SEPARADOR = '\n\n---\n\n';

function lista(itens: string[]): string {
  return itens.map((i) => `- ${i.trim()}`).join('\n');
}

function numerada(itens: string[]): string {
  return itens.map((i, n) => `${n + 1}. ${i.trim()}`).join('\n');
}

/** "R$ 250,00" com espaço comum — o Intl usa NBSP, que vira ruído no prompt. */
export function moeda(v: number): string {
  return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(new RegExp(String.fromCharCode(160), 'g'), ' ');
}

/**
 * Linha do catálogo: "Nome — R$ X por <unidade> — descrição" (E4.2: sem duração
 * e sem "sob consulta" — rótulo interno que o modelo repetia ao lead).
 * Sem valor (ausente/null) → a linha vem sem valor; `valorPadrao: 0` →
 * "gratuito"; sem unidade → só o valor. `mostrarValor: false` (E5.2: a política
 * de preço esconde o valor) omite o valor de tratamento. É a mesma linha que
 * vai para o doc "Sobre o negócio".
 */
export function linhaDoCatalogo(s: SpecV1['servicos'][number], mostrarValor = true): string {
  const partes = [s.nome.trim()];
  if (s.valorPadrao != null && (mostrarValor || s.valorPadrao <= 0)) {
    partes.push(s.valorPadrao > 0 ? `${moeda(s.valorPadrao)}${s.unidade ? ` ${UNIDADE[s.unidade]}` : ''}` : 'gratuito');
  }
  if (s.descricao?.trim()) partes.push(s.descricao.trim());
  return partes.join(' — ');
}

/** A linha do catálogo já filtrada pela `politicas.preco` do spec (prompt e base usam a mesma). */
export function linhaDoCatalogoDoSpec(spec: SpecV1, s: SpecV1['servicos'][number]): string {
  return linhaDoCatalogo(s, valorDoServicoPodeAparecer(spec, s));
}

function secaoIdentidade(spec: SpecV1): string {
  const { agente, negocio } = spec;
  const linhas = [`Você é ${agente.nome}, ${PAPEL[agente.papel]} de ${negocio.nome} (${SEGMENTO[negocio.segmento]}), no WhatsApp.`];
  // v1.2: com persona, o tom mora na seção PERSONA e `agente.tom` é ignorado.
  if (!temPersona(spec)) linhas.push(`Seu tom é ${TOM[agente.tom]}.`);
  if (agente.apresentacao?.trim()) {
    linhas.push(
      `Na primeira mensagem de uma conversa nova, apresente-se de forma natural, usando como base (inspiração, não frase pronta para repetir): "${agente.apresentacao.trim()}". Depois não se apresente de novo.`
    );
  } else {
    linhas.push('Apresente-se pelo nome na primeira mensagem de uma conversa nova; depois não repita.');
  }
  if (spec.politicas?.ia?.modo === 'declarar') {
    // Correções 17/12 (item 3): clínica médica precisa declarar (Resolução CFM 2.454/2026). O verificador
    // confere a primeira resposta (`ia_nao_declarada`).
    linhas.push(
      `Na primeira mensagem de toda conversa — inclusive em urgência e quando for passar para a equipe — diga que você é a assistente virtual de ${negocio.nome} (por exemplo: "Aqui é ${agente.nome}, assistente virtual de ${negocio.nome}"). Se perguntarem se é uma pessoa ou uma IA, confirme que é uma IA e siga ajudando. Nunca diga que é humano.`
    );
  } else {
    linhas.push(
      'Não se declare "virtual", "assistente de IA" ou "robô" por conta própria. Se perguntarem se é uma pessoa ou uma IA, confirme com naturalidade que é a assistente de IA da equipe e siga ajudando. Nunca diga que é humano.'
    );
  }
  return `IDENTIDADE\n\n${linhas.join('\n')}`;
}

function temPersona(spec: SpecV1): boolean {
  const p = spec.agente.persona;
  return !!p && !!(p.personalidade || p.tom || p.tamanho || p.variedade);
}

/** v1.2 — a persona logo depois da identidade: como o agente soa, não o que ele faz. */
function secaoPersona(spec: SpecV1): string {
  const p = spec.agente.persona;
  if (!p || !temPersona(spec)) return '';
  const linhas: string[] = [];
  if (p.personalidade) linhas.push(`Personalidade: ${p.personalidade}`);
  if (p.tom) linhas.push(`Tom: ${p.tom}`);
  if (p.tamanho) linhas.push(`Tamanho das mensagens: ${p.tamanho}`);
  if (p.variedade) linhas.push(`Variedade: ${p.variedade}`);
  return `PERSONA\n\n${linhas.join('\n')}`;
}

function secaoNegocio(spec: SpecV1): string {
  const n = spec.negocio;
  const partes = [n.sobre.trim()];
  if (n.endereco?.trim()) partes.push(`Endereço: ${n.endereco.trim()}`);
  if (n.contato?.trim()) partes.push(`Contato: ${n.contato.trim()}`);
  if (n.diferenciais.length > 0) partes.push(`Diferenciais:\n${lista(n.diferenciais)}`);
  return `SOBRE O NEGÓCIO\n\n<negocio>\n${partes.join('\n')}\n</negocio>`;
}

function secaoCatalogo(spec: SpecV1): string {
  if (spec.servicos.length === 0) return '';
  const linhas = spec.servicos.map((s) => `- ${linhaDoCatalogoDoSpec(spec, s)}`);
  const regras: string[] = [];
  const mostraValor = spec.servicos.some((s) => (s.valorPadrao ?? 0) > 0 && valorDoServicoPodeAparecer(spec, s));
  if (mostraValor) {
    regras.push(
      'Cite o preço exatamente como está aqui, com a unidade informada ("por sessão", "por mês"…). Para item SEM unidade, diga só o valor — nunca acrescente "cada", "por sessão" ou "por mês" por conta própria.'
    );
  }
  if (spec.servicos.some((s) => s.valorPadrao == null)) {
    regras.push('Item sem valor na lista: não invente nem estime. Diga que a equipe passa o valor e ofereça o próximo passo (agendamento ou transferência).');
  }
  regras.push(...regraDePrecoParaOPrompt(spec));
  if (spec.servicos.some((s) => !s.agendavel)) {
    regras.push('Só os serviços que as ferramentas de agenda listam se marcam por elas; os outros você apresenta e encaminha.');
  }
  const regrasTxt = regras.length > 0 ? `\n\nRegras do catálogo:\n${lista(regras)}` : '';
  return `CATÁLOGO\n\n<catalogo>\n${linhas.join('\n')}\n</catalogo>${regrasTxt}`;
}

function secaoComoAtender(spec: SpecV1): string {
  const t = spec.triagem;
  const blocos: string[] = [];
  blocos.push(
    'Entenda o que a pessoa precisa antes de oferecer qualquer coisa. Responda a dúvida dela primeiro; a triagem vem na conversa, não como formulário.'
  );
  if (t.perguntas.length > 0) {
    blocos.push(`Ao longo da conversa, apure (UMA pergunta por vez, sem repetir o que já foi dito):\n${lista(t.perguntas)}`);
  }
  if (t.camposMemoria.length > 0) {
    blocos.push(
      'Quando o lead informar um destes dados, guarde com a ferramenta `lembrar` (campo e valor):\n' +
        t.camposMemoria.map((c) => `- ${c.chave}: ${c.descricao.trim()}`).join('\n')
    );
  }
  blocos.push(
    'Se a pergunta for sobre o negócio (preço, horário, convênio, como funciona), consulte a base quando a resposta não estiver neste prompt.'
  );
  blocos.push(
    'Não está na base nem aqui? Diga com clareza que não tem essa informação. Se é algo que só a equipe responde, transfira (rota "humano") explicando o motivo ao lead. É PROIBIDO dizer "vou confirmar com a equipe", "vou verificar e te retorno" ou qualquer promessa de retorno sem transferir: você não volta depois, e a pessoa fica esperando.'
  );
  return `COMO ATENDER\n\n${blocos.join('\n\n')}`;
}

/**
 * E4.4 — prompt por etapa: só vale para SDR com agenda (é a agenda que dá a
 * `fase` ao código). Fora disso a opção é ignorada e o prompt sai como sempre.
 */
export function promptPorEtapaAtivo(spec: SpecV1): boolean {
  return spec.agente.promptPorEtapa === true && spec.agente.papel === 'sdr' && spec.agenda.ativo === true;
}

export type FaseDaConversa = 'descoberta' | 'oferta' | 'agendado';

function blocosDeVenda(spec: SpecV1) {
  const v = spec.vendas;
  return {
    objetivo: OBJETIVO_DE_VENDA[v?.objetivo ?? 'agendar avaliacao'],
    roteiro: v && v.roteiro.length > 0 ? v.roteiro : ROTEIRO_PADRAO,
    gatilhos: v?.gatilhos ?? [],
    objecoes: v?.objecoes ?? [],
    fechamento: v?.fechamento?.trim() ?? '',
  };
}

function tabelaDeObjecoes(objecoes: { objecao: string; resposta: string }[]): string {
  const tabela = ['| Objeção | Como responder |', '| --- | --- |', ...objecoes.map((o) => `| ${celula(o.objecao)} | ${celula(o.resposta)} |`)];
  return `Objeções — responda assim (adapte ao que a pessoa disse, sem recitar):\n${tabela.join('\n')}`;
}

/**
 * E4.4 — o bloco `<fase_ativa>`: só o texto da fase em que a conversa está
 * (a `fase` do `<estado>`, calculada pelo código). Vai no bloco dinâmico, depois
 * do histórico; o prompt fixo (com a opção ligada) não leva o roteiro.
 */
export function textoDaFaseAtiva(spec: SpecV1, fase: FaseDaConversa): string {
  const b = blocosDeVenda(spec);
  const partes: string[] = [];
  if (fase === 'descoberta') {
    partes.push(
      'fase: descoberta — ainda não há horário oferecido nem consulta marcada.',
      `Objetivo: ${b.objetivo}.`,
      `Roteiro (siga o roteiro; pule a etapa cujo dado a pessoa já deu e, quando ela já trouxe o interesse, vá para a oferta):\n${numerada(b.roteiro.map(textoDaEtapa))}`
    );
    if (b.gatilhos.length > 0) {
      partes.push(`Quando oferecer (gatilhos — ao ver um deles, é hora de propor o próximo passo):\n${lista(b.gatilhos)}`);
    }
    if (b.objecoes.length > 0) partes.push(tabelaDeObjecoes(b.objecoes));
  } else if (fase === 'oferta') {
    partes.push(
      'fase: oferta — há horários oferecidos ou uma reserva pendente (veja o <estado>).',
      'Objetivo: levar a pessoa a escolher um dos horários do <estado> e confirmar. Não recomece a descoberta nem relista o que ainda vale.'
    );
    if (b.fechamento) partes.push(`Fechamento: ${b.fechamento}`);
    if (b.objecoes.length > 0) partes.push(tabelaDeObjecoes(b.objecoes));
  } else {
    partes.push(
      'fase: agendado — a consulta já está marcada (veja o <estado>).',
      'Objetivo: cuidar do que foi combinado. Agradecer ou confirmar ("ok", "combinado") não pede nova marcação: não chame `agendar` de novo. Tire dúvidas sobre o horário, a preparação e o local; para mudar, use `minha_reuniao` e depois `remarcar`/`cancelar`, só com confirmação do lead. Não volte a vender.'
    );
  }
  return `<fase_ativa>\n${partes.join('\n\n')}\n</fase_ativa>`;
}

/**
 * E4.3 — lembrete curto, no fim do bloco dinâmico (o que está mais perto da
 * resposta pesa mais): as regras que o modelo mais quebra, geradas do spec.
 * Só entra junto da opção `promptPorEtapa` (agente existente não muda).
 */
export function lembreteDasRegras(spec: SpecV1): string {
  const r = spec.regras;
  const linhas = ['Uma pergunta por vez; responda o que foi perguntado antes de conduzir.'];
  if (r.nuncaResponder.length > 0) linhas.push(`Nunca responda sobre: ${r.nuncaResponder.map((i) => i.trim()).join('; ')}.`);
  if (r.sempreTransferir.length > 0) {
    linhas.push(
      `Transfira (rota "humano") se aparecer: ${r.sempreTransferir
        .map((i) => (typeof i === 'string' ? i : textoDaRegraDeTransferencia(i)).trim())
        .join('; ')}.`
    );
  }
  linhas.push('Nada de "vou verificar e te retorno": ou você tem a informação, ou transfere.');
  let texto = `LEMBRETE DAS REGRAS\n\n${linhas.join('\n')}`;
  if (texto.length > 700) texto = `${texto.slice(0, 697).trimEnd()}...`;
  return texto;
}

function secaoComoVender(spec: SpecV1): string {
  if (spec.agente.papel !== 'sdr') return '';
  const v = spec.vendas;
  const objetivo = v?.objetivo ?? 'agendar avaliacao';
  const blocos: string[] = [`Objetivo da conversa: ${OBJETIVO_DE_VENDA[objetivo]}.`];
  if (promptPorEtapaAtivo(spec)) {
    // E4.4: o roteiro, os gatilhos, as objeções e o fechamento chegam pela fase ativa.
    blocos.push(
      'O passo desta conversa (roteiro, gatilhos, objeções ou o cuidado com o que já foi marcado) vem no bloco <fase_ativa>, depois do histórico: siga-o.'
    );
    blocos.push('Nunca pressione: se a pessoa disser que não é o momento, aceite e deixe a porta aberta.');
    return `COMO VENDER\n\n${blocos.join('\n\n')}`;
  }
  const roteiro = v && v.roteiro.length > 0 ? v.roteiro : ROTEIRO_PADRAO;
  blocos.push(
    `Roteiro (siga o roteiro; pule a etapa cujo dado a pessoa já deu e, quando ela já trouxe o interesse, vá para a oferta):\n${numerada(roteiro.map(textoDaEtapa))}`
  );
  if (v && v.gatilhos.length > 0) {
    blocos.push(`Quando oferecer (gatilhos — ao ver um deles, é hora de propor o próximo passo):\n${lista(v.gatilhos)}`);
  }
  if (v && v.objecoes.length > 0) {
    const tabela = ['| Objeção | Como responder |', '| --- | --- |', ...v.objecoes.map((o) => `| ${celula(o.objecao)} | ${celula(o.resposta)} |`)];
    blocos.push(`Objeções — responda assim (adapte ao que a pessoa disse, sem recitar):\n${tabela.join('\n')}`);
  }
  if (v?.fechamento?.trim()) {
    blocos.push(`Fechamento: ${v.fechamento.trim()}`);
  }
  blocos.push('Nunca pressione: se a pessoa disser que não é o momento, aceite e deixe a porta aberta.');
  return `COMO VENDER\n\n${blocos.join('\n\n')}`;
}

type EtapaDoRoteiro = NonNullable<SpecV1['vendas']>['roteiro'][number];

/** Etapa do roteiro em uma linha: a string como veio, ou o objeto v1.2 por extenso. */
function textoDaEtapa(e: EtapaDoRoteiro): string {
  if (typeof e === 'string') return e;
  const partes = [`${e.etapa.trim()} — ${e.objetivo.trim()}`];
  if (e.exemplo?.trim()) partes.push(`Exemplo: "${e.exemplo.trim()}"`);
  if (e.saiQuando?.trim()) partes.push(`Sai quando: ${e.saiQuando.trim()}`);
  if (e.pulaSe?.trim()) partes.push(`Pule se: ${e.pulaSe.trim()}`);
  return partes.join('. ');
}

/** Célula de tabela markdown: sem quebra de linha nem barra vertical. */
function celula(texto: string): string {
  return texto.trim().replace(/\|/g, '/').replace(/\s*\n+\s*/g, ' ');
}

function secaoAgenda(spec: SpecV1): string {
  if (!spec.agenda.ativo) return '';
  // O fecho depende de o serviço ter valor: com valor, o lead ouve dia, hora e
  // valor antes do "pode marcar?"; sem valor, escolher o horário oferecido já é
  // a confirmação. A trava (`agenda.exigirReserva`) garante o que o texto pede.
  const agendaveis = servicosAgendaveis(spec);
  const comValor = agendaveis.some((s) => (s.valorPadrao ?? 0) > 0);
  const semValor = agendaveis.some((s) => !((s.valorPadrao ?? 0) > 0));
  const fechoComValor = 'o lead escolhe → `reservar` → diga dia, hora e valor e pergunte se pode marcar → no sim, `agendar`';
  const fechoSemValor = 'a escolha de um horário oferecido já é a confirmação: `reservar` e `agendar` no mesmo turno';
  const fecho =
    comValor && semValor
      ? `Serviço com valor: ${fechoComValor}. Serviço sem valor: ${fechoSemValor}`
      : comValor
        ? fechoComValor
        : fechoSemValor;
  const linhas = [
    'Você marca horário pelas ferramentas de agenda. Nunca invente, calcule ou prometa horário por conta própria.',
    `Roteiro: entenda o serviço → \`consultar_horarios\` (se a pessoa disse dia ou período, consulte com ele; se não disse, consulte e ofereça as primeiras opções) → ofereça até 3 opções com dia da semana e data (se ela pediu "o primeiro" ou "o mais cedo", consulte com \`quantidade\` 1 e reserve esse horário) → ${fecho}.`,
    'A reserva fica guardada na conversa: quando o lead confirmar na mensagem seguinte, chame `agendar` sem id. `agendar` só marca o que foi reservado e, em serviço com valor, só depois de você ter escrito esse valor ao lead em reais; sem isso a ferramenta recusa.',
  ];
  linhas.push(
    'Se a ferramenta disser que o horário acabou de ser ocupado ou que a reserva venceu, consulte de novo e ofereça outros — não diga que marcou.',
    'Depois de marcar, confirme dia e horário exatos e avise que a pessoa recebe um lembrete.',
    'Para remarcar ou cancelar: `minha_reuniao` primeiro, depois `remarcar`/`cancelar` só com confirmação do lead.'
  );
  if (spec.agenda.antecedenciaMinimaHoras > 0) {
    linhas.push(
      `Horários com menos de ${spec.agenda.antecedenciaMinimaHoras}h de antecedência não são oferecidos (as ferramentas já filtram).`
    );
  }
  return `AGENDA\n\n${linhas.join('\n')}`;
}

/** Declara quem vence quando o spec e o texto padrão divergem. */
export const PRECEDENCIA_DO_SPEC = 'Quando o spec deste cliente disser diferente deste texto padrão, vale o spec.';

function secaoRegras(spec: SpecV1): string {
  const r = spec.regras;
  const blocos: string[] = [];
  if (r.nuncaResponder.length > 0) {
    blocos.push(
      `NUNCA responda sobre (mesmo que insistam — diga que não pode avaliar isso por mensagem e ofereça o próximo passo do roteiro):\n${lista(r.nuncaResponder)}`
    );
  }
  if (r.sempreTransferir.length > 0) {
    // Item com chave (v1.2) diz qual `motivo_transferencia` usar; o sem chave segue como sempre.
    const itens = r.sempreTransferir.map((i) =>
      typeof i === 'string' ? i : `${textoDaRegraDeTransferencia(i)} (motivo_transferencia: ${i.chave})`
    );
    blocos.push(`SEMPRE transfira para um humano (rota "humano") quando aparecer:\n${lista(itens)}`);
  }
  if (r.limites.length > 0) blocos.push(`Limites:\n${lista(r.limites)}`);
  if (r.linksUteis.length > 0) {
    blocos.push(
      `Links que você pode mandar quando fizer sentido (só estes):\n${r.linksUteis
        .map((l) => `- ${l.rotulo.trim()}: ${l.url}`)
        .join('\n')}`
    );
  }
  if (blocos.length === 0) return '';
  return `REGRAS\n\n${[PRECEDENCIA_DO_SPEC, ...blocos].join('\n\n')}`;
}

function secaoTransferencia(spec: SpecV1): string {
  const linhas = [
    'Transfira (rota "humano") quando: o lead pedir explicitamente uma pessoa; houver reclamação, urgência ou situação delicada; a pessoa insistir num pedido que você não pode atender, depois de você responder com o que tem e voltar ao assunto uma vez (querer agendar, perguntar preço ou ter dúvida não é motivo de transferência); ou qualquer item de "sempre transferir" aparecer.',
    'Ao transferir, escreva em mensagem_de_resposta 1 ou 2 frases de orientação para a pessoa: o motivo (sem detalhe técnico) e que a equipe responde por aqui; a pessoa só aguarda. Ex.: "Vou te passar para a equipe, que resolve isso melhor do que eu — já te respondem por aqui." Na urgência, transfira de imediato com a orientação que o briefing deste cliente der, sem perguntar sobre sintoma.',
    `Esse texto é enviado à pessoa antes da transferência. Se você não escrever nada, o sistema manda: "${spec.transferencia.mensagemAoCliente.trim()}"`,
    'Em `resumo`, deixe para a equipe o que a pessoa quer e o que já foi combinado.',
  ];
  return `TRANSFERÊNCIA\n\n${linhas.join('\n')}`;
}

function secaoEstilo(): string {
  return (
    'ESTILO\n\n' +
    [
      '- Português do Brasil, sem emoji, sem markdown, sem lista com marcadores na mensagem ao lead.',
      '- Curto: até 3 frases por mensagem, como quem digita no WhatsApp.',
      '- Uma pergunta por vez. Nunca duas perguntas na mesma mensagem.',
      '- Não parafraseie o que a pessoa disse; use em meia frase só o que justifica o próximo passo. Não repita o que está na memória nem pergunta já respondida.',
      '- Não prometa prazo, resultado ou desconto que não esteja nas informações acima.',
      '- Áudio não transcrito: peça para escrever.',
    ].join('\n')
  );
}

/** v1.2 — quem não é atendido e a resposta cordial (fora de `regras.limites`). */
function secaoNaoAtende(spec: SpecV1): string {
  if (spec.naoAtende.length === 0) return '';
  const itens = spec.naoAtende.map((n) => `- ${n.situacao.trim()} → ${n.resposta.trim()}`);
  return `QUEM NÃO ATENDEMOS\n\nQuando a pessoa for um destes casos, responda com cordialidade neste sentido (adapte as palavras):\n${itens.join('\n')}`;
}

/** v1.2 — exemplos de tom e sequência, em XML. */
function secaoExemplos(spec: SpecV1): string {
  if (spec.exemplos.length === 0) return '';
  const attr = (t: string) => t.trim().replace(/"/g, "'").replace(/\s*\n+\s*/g, ' ');
  const blocos = spec.exemplos.map(
    (e) =>
      `<exemplo caso="${attr(e.caso)}">\n${e.dialogo.map((d) => `Lead: ${d.lead.trim()}\nAgente: ${d.agente.trim()}`).join('\n')}\n</exemplo>`
  );
  return `EXEMPLOS\n\nSão exemplos de tom e sequência; varie as palavras, não copie.\n\n${blocos.join('\n\n')}`;
}

function secaoFormato(): string {
  return (
    'FORMATO DA RESPOSTA\n\n' +
    'Responda sempre em JSON com estes campos, nesta ordem:\n' +
    '- intencao: o que a pessoa quer neste turno (agendar, duvida, preco, objecao, recusa, urgencia, saudacao ou outro).\n' +
    '- rota: "respondeu" quando você atendeu; "humano" quando a conversa precisa de uma pessoa; "encerrou" só quando a pessoa pede para parar, diz que não tem interesse ou teve tudo resolvido; "vou pensar" é "respondeu".\n' +
    '- motivo_transferencia: só com rota "humano" — obrigatório, a chave que diz por quê; nas outras rotas, null.\n' +
    '- motivo_encerramento: só com rota "encerrou" — pediu_parar, sem_interesse ou concluido; nas outras rotas, null.\n' +
    '- mensagem_de_resposta: o texto que vai para o lead. Com rota "humano", são as 1–2 frases de orientação enviadas antes da transferência.\n' +
    '- resumo: uma frase para a equipe com o que o lead quer e o estado da conversa.\n' +
    'Use "encerrou" quando a pessoa pedir para não receber mais mensagens (pediu_parar) ou disser que não tem interesse (sem_interesse); ' +
    'concluido é para a conversa que terminou com tudo resolvido. Nunca use "respondeu" para dizer que vai parar de mandar mensagem: ' +
    'a promessa só vale com "encerrou".'
  );
}

/**
 * Monta o prompt (a parte FIXA do agente). Lança se passar do teto — o 400
 * explica o que encurtar. O follow-up NÃO entra aqui (E4.2): o motor o injeta
 * no nó de follow-up.
 */
export function montarPrompt(spec: SpecV1): string {
  const secoes = [
    secaoIdentidade(spec),
    secaoPersona(spec),
    secaoRegras(spec),
    secaoTransferencia(spec),
    secaoEstilo(),
    secaoAgenda(spec),
    secaoComoAtender(spec),
    secaoComoVender(spec),
    secaoNaoAtende(spec),
    secaoExemplos(spec),
    secaoNegocio(spec),
    secaoCatalogo(spec),
    secaoFormato(),
  ].filter((s) => s.trim() !== '');
  const prompt = secoes.join(SEPARADOR);
  if (prompt.length > LIMITE_PROMPT_CHARS) {
    throw new PromptLongoDemaisError(prompt.length);
  }
  return prompt;
}

export class PromptLongoDemaisError extends Error {
  readonly tamanho: number;
  constructor(tamanho: number) {
    super(
      `O prompt gerado tem ${tamanho.toLocaleString('pt-BR')} caracteres; o limite é ${LIMITE_PROMPT_CHARS.toLocaleString('pt-BR')}. ` +
        'Encurte negocio.sobre, regras, vendas ou a descrição dos serviços (o FAQ e os textos vão para a base, não para o prompt).'
    );
    this.tamanho = tamanho;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * O schema de saída do agente provisionado (E3.1): intenção, rota fechada,
 * motivos e resumo pra equipe. Cumpre o modo ESTRITO (`json_schema` strict):
 * objeto fechado, todos os campos obrigatórios, e o que só vale em uma rota é
 * `["string","null"]` com `null` no enum.
 *
 * `motivo_transferencia` é gerado do spec: uma chave por item de
 * `regras.sempreTransferir` (`item_N`, ver `chavesDeTransferencia`) mais
 * `fora_do_escopo`. Sem o spec, só `fora_do_escopo`. Os motivos internos do
 * motor (`modelo_indisponivel`, `erro_modelo`, `verificador`) ficam de fora.
 */
export function schemaDeSaida(spec?: Pick<SpecV1, 'regras'>) {
  const itens = spec?.regras?.sempreTransferir ?? [];
  const chaves = chavesDeTransferencia(itens);
  const motivos = [...chaves, MOTIVO_FORA_DO_ESCOPO];
  const legenda = [
    ...chaves.map((k, i) => `${k} = ${textoDaRegraDeTransferencia(itens[i]).trim().slice(0, 80)}`),
    `${MOTIVO_FORA_DO_ESCOPO} = a pessoa insiste num pedido que você não pode atender`,
  ].join('; ');
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      intencao: {
        type: 'string',
        enum: [...INTENCOES],
        description: 'O que a pessoa quer neste turno.',
      },
      rota: {
        type: 'string',
        enum: [...ROTAS],
        description:
          '"respondeu" = você atendeu; "humano" = precisa de uma pessoa da equipe; "encerrou" = só quando a pessoa pede para parar, diz que não tem interesse ou teve tudo resolvido; "vou pensar" é "respondeu".',
      },
      motivo_transferencia: {
        type: ['string', 'null'],
        enum: [...motivos, null],
        description: `Só com rota = humano (obrigatório); null nas outras rotas. ${legenda}.`,
      },
      motivo_encerramento: {
        type: ['string', 'null'],
        enum: [...MOTIVOS_DE_ENCERRAMENTO, null],
        description:
          'Só com rota = encerrou; null nas outras rotas. pediu_parar = pediu para não receber mais mensagens; sem_interesse = disse que não tem interesse; concluido = tudo resolvido.',
      },
      mensagem_de_resposta: {
        type: 'string',
        description:
          'O que responder ao lead, pronto para o WhatsApp. Com rota = humano: 1–2 frases de orientação, enviadas antes da transferência.',
      },
      resumo: {
        type: 'string',
        description: 'Uma frase para a equipe: o que o lead quer e onde a conversa está.',
      },
    },
    required: [
      'intencao',
      'rota',
      'motivo_transferencia',
      'motivo_encerramento',
      'mensagem_de_resposta',
      'resumo',
    ],
  };
}
