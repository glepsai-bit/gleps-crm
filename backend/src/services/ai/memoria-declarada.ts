/**
 * T-037 — campos de memória declarados pelo admin.
 *
 * O problema que isto resolve: `lembrar` recebia o nome do campo como texto
 * livre. A descrição sugeria "faturamento_mensal", mas sugestão não é
 * contrato — o mesmo fato virava `faturamento` numa conversa, `receita_mensal`
 * na outra. O resultado é memória que ninguém lê de volta: nem outro agente,
 * nem relatório, nem o próprio agente na conversa seguinte.
 *
 * A resposta não é escolher as chaves por ele. É deixar o admin DECLARAR quais
 * campos aquele agente mantém: com campos declarados, `campo` vira enum, e a
 * descrição de cada um é o que o modelo lê pra decidir o que vai ali.
 *
 * Mesma família do http-tool.ts — configuração do agente que vira forma de
 * ferramenta —, e por isso a mesma organização: tipo, parser tolerante,
 * validador estrito e a definição que o modelo enxerga.
 *
 * COMPATIBILIDADE: agente sem campos declarados continua com campo livre. A
 * lista vazia é o estado de toda a produção de hoje, e não pode mudar nada.
 */

import type { ChatToolDef } from './chat';

/**
 * Onde o fato mora, e é a distinção que faz a memória valer alguma coisa:
 *
 * `memoria` — fato sobre a PESSOA (Contact.customAttributes). Sobrevive à
 *   conversa: o lead que sumiu e voltou em março continua faturando o mesmo.
 * `sessao`  — estado DESTA conversa (Conversation.customAttributes). Morre com
 *   ela, e é isso que se quer: o roteiro recomeça, os fatos não.
 */
export type EscopoDeMemoria = 'memoria' | 'sessao';

export interface CampoDeMemoria {
  /** Nome estável da chave gravada. É o que um relatório vai procurar. */
  chave: string;
  /**
   * O campo que decide tudo: é o que o modelo lê pra saber o que guardar ali.
   * Descrição vaga vira campo nunca preenchido, ou preenchido com a coisa
   * errada — exatamente o problema que os campos declarados vieram resolver.
   */
  descricao: string;
  escopo: EscopoDeMemoria;
}

/** Teto de campos por agente. Acima disso o enum vira ruído no prompt. */
export const MAX_CAMPOS_DE_MEMORIA = 40;
const MAX_DESCRICAO = 400;

/**
 * Minúscula, sem espaço, começando por letra. O `_` inicial fica de fora pela
 * própria regex: é prefixo reservado ao controle interno (`_resumo_conversa`,
 * `_agente.<id>.*`), e um campo declarado que o sobrescrevesse apagaria estado
 * do motor.
 */
const CHAVE_VALIDA = /^[a-z][a-z0-9_]{1,48}$/;

/**
 * NOMES RESERVADOS AO ATENDIMENTO — a lista mora aqui, e só aqui.
 *
 * O `_` inicial não é a única reserva. Os `customAttributes` da conversa
 * carregam bandeiras operacionais SEM `_`, lidas por nome por código que não
 * tem nada a ver com IA. A pior delas é o circuit breaker:
 *
 *   `human_active` — quando um humano assume, vira `true` e CALA a IA
 *     (conversation.service.ts `markHumanActive`, e as checagens
 *     `attrs.human_active === true` em message.controller.ts e
 *     whatsapp-send.service.ts).
 *
 * Um campo declarado com essa chave e escopo `sessao` grava `{ v, por, em }`
 * por cima do `true`. A checagem `=== true` passa a dar falso e A IA VOLTA A
 * RESPONDER POR CIMA DO ATENDENTE — o pior resultado possível do sistema. As
 * outras bandeiras seguem o mesmo padrão (comparação por valor exato ou
 * `typeof === 'string'`), então todas falham do mesmo jeito: em silêncio.
 *
 * Em minúsculas porque a comparação é case-insensitive: `nodes.ts` lê o
 * camelCase `humanActiveAt` como alternativa ao `human_active_at`, e recusar
 * as duas grafias custa uma linha.
 */
const CHAVES_RESERVADAS_DO_ATENDIMENTO = new Set([
  'human_active', // circuit breaker: humano assumiu, IA calada
  'human_intervened',
  'human_intervened_at',
  'human_active_at', // janela de "humano ativo há pouco" (flow/nodes.ts)
  'humanactiveat', // a mesma, no camelCase que nodes.ts também aceita
  'handler_active', // quem está conduzindo, nas métricas de atendimento
  'ai_handled',
  'ai_handled_at',
  'resolved_by_attr', // quem resolveu, usado no relatório de resolução
]);

/** Reservado ao atendimento? Case-insensitive, pelas duas grafias do camelCase. */
export function ehChaveReservada(chave: string): boolean {
  return CHAVES_RESERVADAS_DO_ATENDIMENTO.has(chave.trim().toLowerCase());
}

function normalizar(bruto: unknown): CampoDeMemoria | null {
  const o = bruto as Partial<CampoDeMemoria> | null;
  if (!o || typeof o.chave !== 'string' || typeof o.descricao !== 'string') return null;
  const chave = o.chave.trim();
  const descricao = o.descricao.trim();
  if (!CHAVE_VALIDA.test(chave)) return null;
  // Também aqui, e não só na validação do cadastro: se uma chave reservada
  // entrou no banco antes desta guarda existir, ela não pode voltar a virar
  // campo gravável só porque a validação de hoje nunca mais roda sobre ela.
  if (ehChaveReservada(chave)) return null;
  if (!descricao || descricao.length > MAX_DESCRICAO) return null;
  return {
    chave,
    descricao,
    escopo: o.escopo === 'sessao' ? 'sessao' : 'memoria',
  };
}

/**
 * Leitura TOLERANTE — usada ao ler o agente já gravado.
 *
 * Descarta em silêncio o que não dá pra usar (e a chave repetida, ficando com a
 * primeira). Um registro antigo meio torto não pode derrubar o atendimento:
 * sem campo utilizável, o agente volta ao campo livre, que é o de hoje.
 */
export function lerCamposDeMemoria(bruto: unknown): CampoDeMemoria[] {
  if (!Array.isArray(bruto)) return [];
  const vistos = new Set<string>();
  const saida: CampoDeMemoria[] = [];
  for (const item of bruto) {
    const campo = normalizar(item);
    if (!campo || vistos.has(campo.chave)) continue;
    vistos.add(campo.chave);
    saida.push(campo);
    if (saida.length >= MAX_CAMPOS_DE_MEMORIA) break;
  }
  return saida;
}

/**
 * Validação ESTRITA — usada no create/update, onde o admin precisa saber o que
 * está errado em vez de ver o campo sumir sem explicação.
 */
export function validarCamposDeMemoria(bruto: unknown): {
  campos: CampoDeMemoria[];
  erros: string[];
} {
  if (bruto === null || bruto === undefined) return { campos: [], erros: [] };
  if (!Array.isArray(bruto)) {
    return { campos: [], erros: ['Os campos de memória precisam vir como lista.'] };
  }
  if (bruto.length > MAX_CAMPOS_DE_MEMORIA) {
    return {
      campos: [],
      erros: [`No máximo ${MAX_CAMPOS_DE_MEMORIA} campos de memória por agente.`],
    };
  }

  const erros: string[] = [];
  const campos: CampoDeMemoria[] = [];
  const vistos = new Set<string>();

  bruto.forEach((item, i) => {
    const posicao = `campo ${i + 1}`;
    const o = item as Partial<CampoDeMemoria> | null;
    const chaveBruta = typeof o?.chave === 'string' ? o.chave.trim() : '';
    const descricao = typeof o?.descricao === 'string' ? o.descricao.trim() : '';

    if (!chaveBruta) {
      erros.push(`${posicao}: informe a chave.`);
      return;
    }
    if (chaveBruta.startsWith('_')) {
      // Explícito, e não só "chave inválida": `_` é reservado ao controle
      // interno, e o admin merece saber por que o nome dele foi recusado.
      erros.push(`"${chaveBruta}": chave não pode começar com "_" (reservado ao sistema).`);
      return;
    }
    if (ehChaveReservada(chaveBruta)) {
      // Antes da checagem de formato: `humanActiveAt` também é reservado, e
      // "use minúsculas" seria a explicação errada pro nome errado.
      erros.push(
        `"${chaveBruta}": esse nome é usado pelo atendimento para controlar quando um ` +
          `humano assume a conversa — gravar nele faria a IA responder por cima do atendente. ` +
          `Escolha outro nome.`
      );
      return;
    }
    if (!CHAVE_VALIDA.test(chaveBruta)) {
      erros.push(
        `"${chaveBruta}": use minúsculas, sem espaço nem acento (ex: faturamento_mensal).`
      );
      return;
    }
    if (vistos.has(chaveBruta)) {
      // Duas declarações com a mesma chave são uma só memória com duas
      // descrições — o modelo leria as duas e gravaria qualquer uma das duas
      // coisas no mesmo lugar.
      erros.push(`"${chaveBruta}": chave repetida.`);
      return;
    }
    if (!descricao) {
      erros.push(`"${chaveBruta}": descreva o que guardar aqui — é o que o agente lê.`);
      return;
    }
    if (descricao.length > MAX_DESCRICAO) {
      erros.push(`"${chaveBruta}": descrição acima de ${MAX_DESCRICAO} caracteres.`);
      return;
    }
    if (o?.escopo !== undefined && o.escopo !== 'memoria' && o.escopo !== 'sessao') {
      erros.push(`"${chaveBruta}": escopo deve ser "memoria" ou "sessao".`);
      return;
    }

    vistos.add(chaveBruta);
    campos.push({
      chave: chaveBruta,
      descricao,
      escopo: o?.escopo === 'sessao' ? 'sessao' : 'memoria',
    });
  });

  return { campos, erros };
}

/** Onde gravar esta chave. `null` = não é campo declarado deste agente. */
export function escopoDaChave(campos: CampoDeMemoria[], chave: string): EscopoDeMemoria | null {
  return campos.find((c) => c.chave === chave)?.escopo ?? null;
}

/**
 * A ferramenta `lembrar` como o modelo a enxerga quando há campos declarados.
 *
 * Duas coisas mudam em relação à versão livre, e as duas importam:
 *   1. `campo` é enum — o modelo não consegue mais inventar a chave;
 *   2. a descrição LISTA cada chave com o que vai nela — sem isso o enum diz
 *      quais nomes existem, mas não quando usar cada um, e o modelo escolhe
 *      pelo nome, que é adivinhação.
 */
export function definicaoDoLembrarDeclarado(campos: CampoDeMemoria[]): ChatToolDef {
  const linhas = campos.map((c) => {
    const onde = c.escopo === 'sessao' ? 'só esta conversa' : 'vale entre conversas';
    return `- ${c.chave} (${onde}): ${c.descricao}`;
  });

  return {
    name: 'lembrar',
    description:
      'Guarda o que você apurou nos campos que este atendimento mantém. Use assim que ' +
      'o lead informar — não espere o fim da conversa. Um campo por chamada; chamando de ' +
      'novo no mesmo campo, o valor novo substitui o anterior.\n\nCampos:\n' +
      linhas.join('\n'),
    parameters: {
      type: 'object',
      properties: {
        campo: {
          type: 'string',
          enum: campos.map((c) => c.chave),
          description: 'Qual campo preencher.',
        },
        valor: { type: 'string', description: 'O que foi apurado, em poucas palavras.' },
      },
      required: ['campo', 'valor'],
    },
  };
}

/**
 * A ficha dos campos declarados para o prompt — COM os vazios.
 *
 * O vazio é metade do valor: o bloco de memória comum só mostra o que já se
 * sabe, então o agente nunca enxerga o buraco. Aqui ele vê a lista inteira e
 * sabe o que ainda falta descobrir.
 *
 * Devolve '' quando não há campo declarado, pra que o prompt de hoje siga
 * byte a byte igual.
 */
export function formatFichaDeMemoria(
  campos: CampoDeMemoria[],
  valores: { memoria?: Record<string, unknown>; sessao?: Record<string, unknown> },
  /** Desembrulha `{ v, por, em }`; injetado pra não duplicar a regra de autoria. */
  lerValor: (v: unknown) => unknown,
  /**
   * O agente REALMENTE tem a ferramenta `lembrar` nesta execução?
   *
   * Campos declarados e lista de ferramentas são telas diferentes, então
   * "declarou campos, mas tirou a ferramenta" está a um clique de distância.
   * Sem este parâmetro a ficha mandava usar uma ferramenta que não foi enviada
   * ao provider: o modelo alucina a chamada, ou promete ao lead que "vai
   * registrar", e nada é gravado — pior que não pedir nada.
   *
   * Obrigatório de propósito: quem monta o prompt tem que decidir, não herdar
   * um default.
   */
  podeGravar: boolean
): string {
  if (campos.length === 0) return '';

  const linhas: string[] = [];
  for (const c of campos) {
    // Procura no escopo declarado e, se não achar, no outro.
    //
    // O escopo diz onde GRAVAR, não onde o fato pode estar: o mesmo nome pode
    // ter sido anotado antes da declaração existir, ou por um bloco que grava
    // na conversa. Olhando só o escopo declarado, a ficha dizia "(ainda não
    // sei)" para um campo que o bloco logo acima mostrava preenchido — o
    // prompt se contradizia, e o agente perguntava o nome de quem ele já
    // conhecia. É a falha que esta ficha existe pra evitar.
    const declarado = c.escopo === 'sessao' ? valores.sessao : valores.memoria;
    const outro = c.escopo === 'sessao' ? valores.memoria : valores.sessao;
    // Valor que não diz nada ("Não informado", "Aguardando resposta"), gravado antes de `lembrar` recusá-lo:
    // é buraco, não fato — mostrado como preenchido, o agente nunca mais perguntaria.
    const util = (v: unknown): string | null => {
      const cru = lerValor(v);
      if (cru === null || cru === undefined) return null;
      const texto = typeof cru === 'string' ? cru : JSON.stringify(cru);
      return texto.trim() === '' || valorDeMemoriaVazio(texto) ? null : texto;
    };
    const preenchido = util(declarado?.[c.chave]) ?? util(outro?.[c.chave]);

    if (preenchido) {
      linhas.push(`- ${c.chave}: ${preenchido}`);
      continue;
    }
    // O buraco só entra na lista quando há como tapá-lo. Sem a ferramenta,
    // "(ainda não sei)" é só um convite a prometer o que não vai acontecer.
    if (podeGravar) linhas.push(`- ${c.chave}: (ainda não sei) — ${c.descricao}`);
  }

  // Sem ferramenta e sem nada preenchido não sobra bloco nenhum — e é o certo:
  // não há fato a mostrar nem ação a pedir.
  if (linhas.length === 0) return '';

  // A ESCOLHA, quando não há ferramenta: mantém o que o agente JÁ SABE e tira
  // só a instrução de registrar. O valor gravado continua útil sem a
  // ferramenta (evita perguntar de novo o que o lead já respondeu); a
  // instrução, não — ela só existe se houver como cumprir.
  if (!podeGravar) {
    return (
      'O QUE VOCÊ JÁ SABE DESTE ATENDIMENTO\n' +
      'Não pergunte de novo o que já está aqui. Você não tem como registrar nada agora, ' +
      'então não prometa anotar nem dizer que vai guardar.\n\n' +
      linhas.join('\n')
    );
  }

  return (
    'FICHA QUE VOCÊ MANTÉM\n' +
    'Use a ferramenta `lembrar` para preencher o que estiver marcado como "(ainda não sei)", ' +
    'assim que o lead informar. Não pergunte de novo o que já está preenchido, e não force ' +
    'a conversa só para preencher campo.\n\n' +
    linhas.join('\n')
  );
}

/**
 * As chaves declaradas de UM escopo, pra não repetir o mesmo fato em dois
 * blocos do prompt.
 *
 * O escopo é obrigatório, e esse é o ponto: um Set plano (todas as chaves,
 * sem escopo) usado como filtro nos dois blocos ESCONDE o valor gravado no
 * escopo oposto. Agente que declara `nome` como `sessao` num contato que tem
 * `nome: "João"` na memória longa perdia o "João" do prompt — e a ficha, que
 * olha só o escopo declarado, dizia "(ainda não sei)". O agente pergunta o
 * nome de quem ele já conhecia, que é exatamente o que esta feature veio
 * evitar. Filtrando por escopo, o bloco do outro escopo segue mostrando o
 * valor que existe.
 */
export function chavesDeclaradas(
  campos: CampoDeMemoria[],
  escopo: EscopoDeMemoria
): Set<string> {
  return new Set(campos.filter((c) => c.escopo === escopo).map((c) => c.chave));
}

/**
 * Item 7 (spec da plataforma, 16/12/2026) — os marcadores de "não sei", comparados sem acento, em
 * minúscula e sem pontuação nas pontas (ver `valorDeMemoriaVazio`). Lista fixa e comparação EXATA: só
 * entra o que, sozinho, não diz nada sobre a pessoa. O enfeite em volta do marcador (qualificador no fim,
 * sujeito ou "ainda" na frente, o "foi" da passiva) não entra aqui: sai nas `CAMADAS`.
 *
 * O que NÃO entra, de propósito: "nenhum"/"nenhuma" (convênio, alergia: é resposta), "não" (é resposta a
 * uma pergunta de sim ou não) e "pendente"/"pendentes" (é o estado de alguma coisa: campo
 * `pagamento_sinal`, valor "pendente"; campo `exames`, valor "pendentes"). O campo que o modelo ainda não
 * apurou já cai em "a definir", "a confirmar" ou "não informado".
 */
const VALORES_VAZIOS = new Set([
  // o lead não disse
  'nao informado',
  'nao informada',
  'nao informou',
  'nao mencionado',
  'nao mencionada',
  'nao mencionou',
  'nao especificado',
  'nao especificada',
  'nao especificou',
  'nao fornecido',
  'nao fornecida',
  'nao declarado',
  'nao declarada',
  'nao respondeu',
  'nao disse',
  'nao perguntado',
  'nao perguntada',
  'nao identificado',
  'nao identificada',
  'nao consta',
  'nao perguntei',
  'nao coletado',
  'nao coletada',
  'nao registrado',
  'nao registrada',
  'nao preenchido',
  'nao preenchida',
  'nao apurado',
  'nao apurada',
  'nao houve resposta',
  'nao ha informacao',
  'nao tenho essa informacao',
  'nao se sabe',
  'nao ficou claro',
  'informacao nao fornecida',
  'informacao nao informada',
  'informacao nao disponivel',
  'a ser definido',
  'a ser definida',
  'a ser informado',
  'a ser informada',
  'a perguntar',
  'a verificar',
  'sem resposta',
  'aguardando resposta',
  'aguardando retorno',
  // o lead (ou o modelo) não sabe. "ainda não" é conferido antes de qualquer camada: a do "ainda" na
  // frente deixaria "não", que é resposta.
  'ainda nao',
  'nao sei',
  'nao sabe',
  'nao soube',
  'nao sabemos',
  'nao sei dizer',
  'nao sabe dizer',
  'nao soube dizer',
  'nao sei informar',
  'nao sabe informar',
  'nao soube informar',
  'nao sabe responder',
  'nao soube responder',
  'desconheco',
  'desconhecido',
  'desconhecida',
  // fica para depois
  'nao definido',
  'nao definida',
  'a definir',
  'a confirmar',
  'indefinido',
  'indefinida',
  // campo sem conteúdo
  'sem informacao',
  'sem informacoes',
  'sem info',
  'nenhuma informacao',
  'sem dados',
  'vazio',
  'em branco',
  'nenhuma info',
  'nenhum dado',
  'n/a',
  'n/i',
  'n/d',
  'na',
  'n.a',
  'n. a',
  'n.i',
  'n.d',
  'n/c',
  's/i',
  'nd',
  'tbd',
  'tbc',
  'unknown',
  'not informed',
  'not provided',
  'not specified',
  // vazamento de código do modelo
  'null',
  'undefined',
  'none',
  'nan',
  'nil',
  'empty',
]);

/** Pontuação e espaço nas pontas: o enfeite que o modelo põe em volta do valor ("**Não informado**", "-"). */
const PONTAS = /^[\s.,;:!?…*_\-–—]+|[\s.,;:!?…*_\-–—]+$/g;
/** Quem não disse: o lead, nas palavras que o modelo usa para ele. */
const QUEM = String.raw`(?:lead|cliente|paciente|contato|usuari[oa])`;
/**
 * Qualificador no fim — de tempo ("ainda", "até o momento", "até agora", "até então", "no momento", "por
 * enquanto", "por ora") ou de quem não disse ("pelo lead", "pela paciente", "pelo(a) paciente"). Não muda
 * o que o valor diz: "não informado pelo lead" é "não informado". Exige separador antes, então "ainda"
 * sozinho não vira vazio.
 */
const QUALIFICADOR_NO_FIM = new RegExp(
  String.raw`[\s.,;:!?…*_\-–—]+(?:ainda|ate o momento|ate agora|ate entao|no momento|por enquanto|por ora|pel[oa](?: [oa])? ${QUEM}|d[oa] ${QUEM}|ate o momento da conversa|(?:na|nesta|nessa|durante a) conversa|no chat|nas? mensage(?:m|ns)|no atendimento)$`
);
/**
 * Sujeito na frente — "Lead não informou", "O paciente ainda não sabe", "Ela não informou". Só sai quando
 * o que vem depois começa por "não", "ainda" ou "sem": "cliente novo" e "paciente antiga" são resposta e
 * ficam como estão.
 */
const SUJEITO_NO_COMECO = new RegExp(String.raw`^(?:(?:(?:o|a) )?${QUEM}|ele|ela)[\s.,;:\-–—]+(?=(?:nao|ainda|sem)\b)`);
/**
 * "ainda" na frente — "Ainda não definido", "Ainda sem informação", "O lead ainda não respondeu": o mesmo
 * marcador que, com o "ainda" no fim, já era recusado. Só sai com algo depois ("ainda" sozinho fica), e
 * "Ainda não tem convênio" vira "não tem convênio", que não está na lista.
 */
const AINDA_NA_FRENTE = /^ainda[\s.,;:\-–—]+(?=\S)/;
/**
 * O "foi" da passiva — "Não foi informado" é "não informado". Só com algo depois: "Não foi" (resposta a
 * "já foi à clínica?") fica, e "não foi ao dentista" vira "não ao dentista", que não está na lista.
 */
const FOI_DA_PASSIVA = /^nao foi (?=\S)/;
/**
 * As camadas, na ordem em que são tentadas. Uma por volta, e a lista é conferida depois de cada uma: duas
 * na mesma volta pulariam a conferência do meio ("Lead ainda não" → "ainda não", que é vazio → "não", que
 * é resposta). Cada camada encurta o texto, então o laço termina.
 */
const CAMADAS: readonly (readonly [RegExp, string])[] = [
  [QUALIFICADOR_NO_FIM, ''],
  [SUJEITO_NO_COMECO, ''],
  [AINDA_NA_FRENTE, ''],
  [FOI_DA_PASSIVA, 'nao '],
];

/**
 * Item 7 (spec da plataforma, 16/12/2026) — valor que não diz nada.
 *
 * Com qualquer modelo, `lembrar` gravava "não informado", "ainda não", "?" e parecidos: o campo do CRM
 * ficava preenchido com lixo e, como a ficha passa a mostrar o campo cheio, a pergunta deixava de ser
 * feita (39 gravações assim em 165 conversas da Bia v23).
 *
 * Como compara: sem acento, minúscula; parênteses, colchetes, aspas e crase viram espaço, e o hífen entre
 * palavras também ("não-informado"); sem pontuação nas pontas. Sem letra nem número ("?", "-", "...", "/")
 * é vazio. Depois, a comparação com `VALORES_VAZIOS` é EXATA, e acontece de novo a cada camada que sai
 * (`CAMADAS`). Por que camadas, e não mais frases inteiras na lista: as revisões de 16/12 confirmaram que
 * escapavam formas comuns na escrita dos modelos — o mesmo marcador com enfeite ("Não informado pelo
 * lead", "Lead não informou", "Ainda não definido", "Não foi informado") ou outra palavra da mesma classe
 * ("Não mencionado", "N/I", "A confirmar", "Sem informações", "Não soube informar"); a lista cobre a
 * classe, as camadas, o enfeite.
 *
 * Exata, e nunca "contém": "não tem convênio" contém "não" e é resposta; "não é paciente" termina em
 * "paciente" e é resposta. Recusar resposta de verdade custa o fato e, com a ficha mostrando o buraco, faz
 * o agente perguntar de novo o que o lead já disse.
 */
export function valorDeMemoriaVazio(valor: string): boolean {
  // Correções 17/12 (item 4): estes três, em QUALQUER parte do texto, recusam o valor — pedido explícito
  // da plataforma ("Manhã, horário não especificado" não é fato a guardar). É a exceção ao "exata, nunca
  // contém" acima, e só para eles.
  if (CONTEM_VAZIO.test(semAcento(valor))) return true;
  // "Não informado (lead não respondeu)", "Não informado - perguntar depois": o vazio com a explicação dele.
  // Vazio só se TODAS as partes forem vazio ou motivo do vazio — "Não sei, talvez à tarde" é resposta.
  // "Desconhecido(a)", "desconhecido/a": a marca de gênero não muda o valor.
  valor = valor.replace(/(?<=\p{L}{2})\s*(?:\((?:a|o|as|os)\)|\/(?:a|o|as|os))(?!\p{L})/giu, '');
  const partes = valor.split(/\s*(?:[()[\],;]|\s[-–—]\s)\s*/).filter((p) => /[\p{L}\p{N}]/u.test(p));
  if (partes.length > 1 && partes.every((p) => valorSoVazio(p) || MOTIVO_DO_VAZIO.test(semAcento(p)))) return true;
  return valorSoVazio(valor);
}

/** "não especificado(a)(s)", "não informado(a)(s)", "a definir" em qualquer parte (correções 17/12). */
const CONTEM_VAZIO = /\bnao (?:especificad|informad)[oa]s?\b|\ba definir\b/;

/**
 * Correções 17/12 (item 4): o valor que já está guardado no campo é IGUAL ao novo? (sem diferença de
 * acento, maiúscula, espaço e pontuação nas pontas). Aceita o registro `{ v, por, em }` ou o texto cru.
 */
export function mesmoValorGuardado(guardado: unknown, valor: string): boolean {
  const v = guardado && typeof guardado === 'object' && !Array.isArray(guardado) ? (guardado as { v?: unknown }).v : guardado;
  if (typeof v !== 'string' && typeof v !== 'number') return false;
  const norm = (x: string) => semAcento(x).replace(/\s+/g, ' ').replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, '');
  return norm(String(v)) === norm(valor);
}

/** Por que ficou vazio, escrito pelo modelo ao lado do marcador: "perguntar depois", "aguardar retorno". */
const MOTIVO_DO_VAZIO =
  /^(?:(?:(?:o|a) )?(?:lead|cliente|paciente|contato) )?(?:(?:ainda )?nao (?:respondeu|informou|disse|falou|mencionou|quis)|perguntar (?:depois|novamente|de novo|mais tarde|na proxima)|confirmar depois|aguardar(?:ando)? (?:resposta|retorno)|sem resposta)\b/;
const semAcento = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

function valorSoVazio(valor: string): boolean {
  let limpo = valor
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[()[\]{}"'`“”‘’«»]/g, ' ')
    .replace(/(?<=[a-z])-(?=[a-z])/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(PONTAS, '');
  for (;;) {
    if (!/[\p{L}\p{N}]/u.test(limpo) || VALORES_VAZIOS.has(limpo)) return true;
    const camada = CAMADAS.find(([re]) => re.test(limpo));
    if (!camada) return false;
    limpo = limpo.replace(camada[0], camada[1]).replace(PONTAS, '');
  }
}
