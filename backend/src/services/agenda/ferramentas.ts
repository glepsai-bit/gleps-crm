/**
 * T-039 — as seis ferramentas de agenda que o agente ganha ao ligar a
 * habilidade. Não são MCP nem ferramenta crua do Google: cada uma carrega a
 * regra do negócio (consultar devolve só o que pode ser oferecido; agendar só
 * aceita o que veio de consultar; cancelar exige reunião existente), e a
 * descrição diz ao modelo QUANDO chamar — que é o que decide se ele chama.
 *
 * As frases "só depois de o lead confirmar" e "nunca invente horário" vêm do
 * prompt de produção que rodava no n8n, onde cada uma existia porque o modelo
 * já tinha errado exatamente aquilo.
 *
 * ETAPA G — a RESERVA PENDENTE pertence à CONVERSA, não à chamada. O piloto
 * perdia 13 de 15 agendamentos porque o modelo reservava num turno e, no
 * seguinte, não tinha mais a ref pra confirmar. Agora `agendar` sem id usa a
 * reserva da conversa, e o bloco AGORA do prompt lembra o modelo dela.
 *
 * 02/12 — TRAVAS. O que o texto do prompt pedia e não garantia passou a ser
 * conferido aqui e no serviço:
 * - o id de horário é assinado e preso à conversa: alterado, não reserva;
 * - a conversa que já marcou não marca de novo ("JÁ ESTÁ MARCADO");
 * - com `agenda.exigirReserva` (campo do spec; padrão calculado no
 *   provisionamento: ligado quando algum serviço agendável tem valor),
 *   `agendar` só confirma a reserva pendente, e só depois de o valor do
 *   serviço ter sido dito ao lead.
 *
 * Onda 2 / 2B — a OFERTA da conversa (a lista numerada da última consulta) é gravada
 * pelo código; `reservar`/`agendar` aceitam `opcao` (o número do horário no bloco
 * <estado>) e é o código que a resolve em horário. O modelo não copia id.
 *
 * Onda 2 / 2A — o RESULTADO de uma ferramenta é só dado ou erro acionável.
 * Nunca instrução de conversa ("ofereça", "diga ao lead", "pergunte"): o
 * resultado chega por último e vencia o roteiro do spec. O que o modelo diz
 * ao lead é do prompt; o que precisa ser exato (reserva, valor, já marcado)
 * é recusado aqui, no código.
 */

import type { ChatToolDef } from '../ai/chat';
import { agendaService } from '../agenda.service';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { resolverDia, minutosDoDia, nomeDoPeriodo, instanteNoFuso, periodoDoDia, type Periodo, type HorariosSemanais } from './horarios';
import { interpretarQuando } from './quando';
import { calendarioSombra } from './sombra';
import { formatarValor } from './valor';
import {
  horarioDaOpcao,
  lerOferta,
  lerOpcao,
  mandouOpcao,
  recusaDeOpcao,
  type HorarioDaOferta,
} from './oferta';
import { logger } from '../../utils/logger';
import { lerBloqueios, validarBloqueios, type FechamentosDaAgenda } from './feriados';

export interface AgendaDoAgente extends FechamentosDaAgenda {
  ativo: boolean;
  profissionalIds: string[];
  produtoIds: string[];
  /**
   * Trava para marcar (spec: `agenda.exigirReserva`). Ligada: `agendar` só
   * confirma a reserva pendente da conversa; e serviço com valor só é marcado
   * depois de o agente ter dito o valor ao lead. O provisionamento GRAVA o
   * valor efetivo (true/false); agente antigo, sem o campo, fica desligado.
   */
  exigirReserva?: boolean;
}

/** O que a recusa de id desconhecido manda o modelo fazer — igual em reservar e remarcar. */
const ID_DESCONHECIDO = 'esse id não veio da última consulta. Consulte os horários de novo e use o id exatamente como veio.';

/**
 * A resposta de `reservar`/`agendar` quando a conversa JÁ tem a consulta
 * marcada. Não é recusa para repassar ao lead: é o estado, e o que fazer com
 * ele. "Consulte e ofereça outro" aqui era o que levava à segunda marcação.
 *
 * `semAlvo`: `agendar` foi chamado sem nada para marcar e o agente tem mais
 * de um serviço — pode ser o lead confirmando de novo, pode ser o agente no
 * meio da venda de OUTRO serviço. A resposta dá as duas saídas, para que
 * "já está marcado" sobre o primeiro serviço não encerre a venda do segundo.
 */
function textoDeJaMarcado(m: { rotulo: string; profissional: string; servico: string }, semAlvo = false): string {
  return (
    `JÁ ESTÁ MARCADO: ${m.servico}, ${m.rotulo}, ${m.profissional}. ` +
    'Não marque de novo; confirme ao lead o dia e a hora. Se ele pedir outro horário, use remarcar.' +
    (semAlvo ? ' Se ele quer marcar OUTRO SERVIÇO, consulte os horários desse serviço e chame reservar.' : '')
  );
}

/** Quantos horários `consultar_horarios` devolve: 1 a 3, padrão 3. */
const QUANTIDADE_PADRAO = 3;
const QUANTIDADE_MAXIMA = 3;

function lerQuantidade(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) return QUANTIDADE_PADRAO;
  return Math.min(QUANTIDADE_MAXIMA, Math.max(1, Math.floor(n)));
}

/** O que a execução das ferramentas precisa saber além dos argumentos. */
export interface ContextoDeAgenda {
  accountId: string;
  contactId: string | null;
  conversationId: string | null;
  /** Sombra/simulador: nada é gravado — nem no CRM, nem no Google. */
  shadow: boolean;
  /**
   * Sombra: a chave do calendário em memória (a conversa simulada). Sem ela,
   * em sombra, vale `conversationId`; sem nenhum dos dois a reserva fingida
   * não sobrevive ao turno.
   */
  chaveDeSombra?: string | null;
  /**
   * Efeitos colaterais que o FLUXO precisa enxergar (a reunião marcada vira a
   * saída `agendou` do bloco). Bolsa mutável: a ferramenta escreve, o run
   * devolve. Zero consulta a mais.
   */
  efeitos: Record<string, unknown>;
  /** "Agora" para converter "amanhã", "quinta"… Padrão: o relógio. Explícito só nos testes. */
  agora?: Date;
}

export const NOMES_DAS_FERRAMENTAS_DE_AGENDA = [
  'consultar_horarios',
  'reservar',
  'agendar',
  'minha_reuniao',
  'remarcar',
  'cancelar',
] as const;

const NOMES = new Set<string>(NOMES_DAS_FERRAMENTAS_DE_AGENDA);

export function ehFerramentaDeAgenda(nome: string): boolean {
  return NOMES.has(nome);
}

/** Lê o campo `agenda` do agente gravado, tolerante. `null` = desligada. */
export function lerAgendaDoAgente(raw: unknown): AgendaDoAgente | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.ativo !== true) return null;
  const ids = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  return {
    ativo: true,
    profissionalIds: ids(o.profissionalIds),
    produtoIds: ids(o.produtoIds),
    // true/false gravados pelo provisionamento; sem o campo (agente antigo) = desligada.
    ...(typeof o.exigirReserva === 'boolean' ? { exigirReserva: o.exigirReserva } : {}),
    ...lerFechamentos(o),
  };
}

/** Correções 17/12: feriados (só `false` desliga) e bloqueios gravados no agente. */
function lerFechamentos(o: Record<string, unknown>): FechamentosDaAgenda {
  const bloqueios = lerBloqueios(o.bloqueios);
  return {
    ...(o.feriadosNacionais === false ? { feriadosNacionais: false } : {}),
    ...(bloqueios.length > 0 ? { bloqueios } : {}),
  };
}

/** Validação estrita do que a tela manda gravar. */
export function validarAgendaDoAgente(raw: unknown): { agenda: AgendaDoAgente | null; erros: string[] } {
  if (raw === null || raw === undefined) return { agenda: null, erros: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { agenda: null, erros: ['agenda precisa ser um objeto'] };
  }
  const o = raw as Record<string, unknown>;
  const erros: string[] = [];
  if (typeof o.ativo !== 'boolean') erros.push('agenda.ativo precisa ser true ou false');
  const ids = (v: unknown, nome: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x)) {
      erros.push(`agenda.${nome} precisa ser uma lista de ids`);
      return [];
    }
    return Array.from(new Set(v as string[]));
  };
  const profissionalIds = ids(o.profissionalIds, 'profissionalIds');
  const produtoIds = ids(o.produtoIds, 'produtoIds');
  if (o.ativo === true && profissionalIds.length === 0) {
    erros.push('Com a agenda ligada, marque ao menos um profissional');
  }
  if (o.ativo === true && produtoIds.length === 0) {
    erros.push('Com a agenda ligada, marque ao menos um serviço');
  }
  if (o.exigirReserva !== undefined && typeof o.exigirReserva !== 'boolean') {
    erros.push('agenda.exigirReserva precisa ser true ou false');
  }
  if (o.feriadosNacionais !== undefined && typeof o.feriadosNacionais !== 'boolean') {
    erros.push('agenda.feriadosNacionais precisa ser true ou false');
  }
  const { bloqueios, erros: errosDosBloqueios } = validarBloqueios(o.bloqueios);
  erros.push(...errosDosBloqueios);
  if (erros.length > 0) return { agenda: null, erros };
  return {
    agenda: {
      ativo: o.ativo as boolean,
      profissionalIds,
      produtoIds,
      ...(typeof o.exigirReserva === 'boolean' ? { exigirReserva: o.exigirReserva } : {}),
      ...(o.feriadosNacionais === false ? { feriadosNacionais: false } : {}),
      ...(bloqueios.length > 0 ? { bloqueios } : {}),
    },
    erros: [],
  };
}

export interface CatalogoDoAgente {
  timezone: string;
  /** `horarios`: o expediente semanal de cada um (E2.7 — "fora do expediente"). */
  profissionais: { userId: string; nome: string; horarios?: HorariosSemanais }[];
  /** `valorPadrao`: preço do serviço (0 ou ausente = sem preço). */
  servicos: { id: string; nome: string; duracaoMinutos: number; valorPadrao?: number }[];
}

/**
 * As definições que vão ao provider, com os enums montados a partir do que o
 * agente pode marcar. Nomes, não ids: o modelo fala "Dra. Marina", e é o
 * catálogo que traduz de volta.
 */
export async function definicoesDasFerramentasDeAgenda(
  accountId: string,
  agenda: AgendaDoAgente
): Promise<{ tools: ChatToolDef[]; catalogo: CatalogoDoAgente }> {
  const c = await agendaService.catalogoDoAgente(accountId, agenda);
  const catalogo: CatalogoDoAgente = {
    timezone: c.timezone,
    profissionais: c.profissionais.map((p) => ({ userId: p.userId, nome: p.nome, horarios: p.horarios })),
    servicos: c.servicos,
  };
  // Sem profissional ou sem serviço ativo nas regras, a habilidade está ligada
  // mas não tem o que oferecer: as ferramentas não entram, e o agente não
  // promete o que não pode cumprir.
  if (catalogo.profissionais.length === 0 || catalogo.servicos.length === 0) {
    return { tools: [], catalogo };
  }

  const nomesDeServico = catalogo.servicos.map((s) => s.nome);
  const nomesDeProfissional = catalogo.profissionais.map((p) => p.nome);
  const listaDeServicos = catalogo.servicos.map((s) => `${s.nome} (${s.duracaoMinutos} min)`).join(', ');
  const listaDeProfissionais = nomesDeProfissional.join(', ');
  const exigirReserva = agenda.exigirReserva === true;

  const tools: ChatToolDef[] = [
    {
      name: 'consultar_horarios',
      description:
        'Consulta horários livres. Use antes de citar qualquer horário ao lead. O mais simples e seguro: ' +
        'copie em `quando` as palavras do lead ("amanhã de manhã", "quinta depois do almoço", "dia 21", ' +
        '"semana que vem", "cedo"); o sistema converte para a data e o período certos. Se o lead se corrigiu ' +
        '("na verdade quinta"), passe a frase com a correção. Alternativa: dia, período e horário desejado ' +
        'já separados. Sem pedido, vêm opções dos períodos que têm vaga dos próximos dias. ' +
        '`quantidade` (1 a 3, padrão 3) limita quantos horários voltam: 1 quando o lead quer "o primeiro" ou "o mais cedo". ' +
        'Pode chamar de novo com parâmetros diferentes se o lead mudar o pedido; a lista nova substitui a anterior. ' +
        `Serviços: ${listaDeServicos}. Profissionais: ${listaDeProfissionais}.`,
      parameters: {
        type: 'object',
        properties: {
          servico: { type: 'string', enum: nomesDeServico, description: 'O serviço que o lead quer.' },
          profissional: {
            type: 'string',
            enum: nomesDeProfissional,
            description: 'Só se o lead pediu alguém específico. Omitido = qualquer um.',
          },
          quando: {
            type: 'string',
            description:
              'As palavras do lead sobre quando, copiadas: "amanhã à tarde", "quinta depois do almoço", "dia 21", ' +
              '"fim da tarde", "semana que vem", "na verdade sexta". Vence `dia`, `periodo` e `horario_desejado` no que disser.',
          },
          dia: {
            type: 'string',
            description:
              'O dia que o lead pediu: AAAA-MM-DD, "hoje", "amanhã", "depois de amanhã" ou o nome do dia ' +
              '("terça", "sexta" = a próxima). Omitido = os próximos dias.',
          },
          periodo: {
            type: 'string',
            enum: ['manha', 'tarde', 'noite', 'qualquer'],
            description: 'Período que o lead prefere. "qualquer" ou omitido = sem preferência.',
          },
          horario_desejado: {
            type: 'string',
            description: 'Se o lead pediu uma hora ("às 15h"), no formato HH:MM. Vêm os mais próximos.',
          },
          a_partir_de: {
            type: 'string',
            description: 'Data mínima AAAA-MM-DD se o lead disse "semana que vem", "a partir do dia 10" etc. Ignorado quando `dia` vem.',
          },
          quantidade: {
            type: 'integer',
            minimum: 1,
            maximum: QUANTIDADE_MAXIMA,
            description: 'Quantos horários devolver (1 a 3; padrão 3). Use 1 quando o lead quer o primeiro ou o mais cedo.',
          },
        },
        required: ['servico'],
      },
    },
    {
      name: 'reservar',
      description:
        'Segura um horário por alguns minutos enquanto o lead confirma. Chame assim que o lead ' +
        'ESCOLHER um dos horários oferecidos, antes de pedir a confirmação. Use `opcao` com o número ' +
        'do horário em <estado> (horarios_oferecidos). A reserva fica guardada NESTA CONVERSA e aparece ' +
        'em reserva_pendente.',
      parameters: {
        type: 'object',
        properties: {
          opcao: { type: 'integer', minimum: 1, description: 'O número do horário escolhido, como está em <estado>.' },
          horario_id: { type: 'string', description: 'Alternativa a `opcao`: o id de um horário da última consulta.' },
        },
      },
    },
    exigirReserva
      ? {
          name: 'agendar',
          // Com a trava, `agendar` não recebe id: não há horário direto para marcar.
          description:
            'Marca a reunião DE VERDADE na agenda de quem atende. Só chame depois de o lead confirmar ' +
            'explicitamente (sim, confirmo, pode marcar). Marca a reserva pendente desta conversa ' +
            '(a que você fez com reservar — está em reserva_pendente no <estado>); sem reserva, não marca: reserve antes. ' +
            'Se o serviço tem valor, o lead precisa ter recebido esse valor numa mensagem sua, depois da ' +
            'reserva, antes de você marcar. Se a resposta disser que o horário acabou de ser ocupado, ' +
            'consulte de novo — não houve marcação.',
          parameters: {
            type: 'object',
            properties: {
              opcao: {
                type: 'integer',
                minimum: 1,
                description: 'Opcional. Número do horário em <estado>; só marca se for o horário já reservado.',
              },
            },
          },
        }
      : {
          name: 'agendar',
          description:
            'Marca a reunião DE VERDADE na agenda de quem atende. Só chame depois de o lead confirmar ' +
            'explicitamente (sim, confirmo, pode marcar). SEM `opcao` e sem id, marca a reserva pendente desta conversa ' +
            '(a que você fez com reservar — está em reserva_pendente no <estado>). Use `opcao` com o número do horário em ' +
            '<estado> para marcar um dos horários oferecidos. Se a resposta disser que o horário ' +
            'acabou de ser ocupado, consulte de novo — não houve marcação.',
          parameters: {
            type: 'object',
            properties: {
              opcao: { type: 'integer', minimum: 1, description: 'Opcional. Número do horário em <estado>.' },
              id: {
                type: 'string',
                description: 'Opcional, alternativa a `opcao`: id da reserva ou do horário. Omitido = a reserva pendente desta conversa.',
              },
            },
          },
        },
    {
      name: 'minha_reuniao',
      description:
        'A próxima reunião marcada desta pessoa. Use quando o lead perguntar quando é, quiser ' +
        'remarcar ou cancelar, ou quando você precisar confirmar se já existe reunião antes de marcar outra.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'remarcar',
      description:
        'Move a reunião marcada desta pessoa para um horário devolvido por consultar_horarios. ' +
        'Só chame depois de o lead confirmar o novo horário. Use `opcao` com o número do novo horário em <estado>.',
      parameters: {
        type: 'object',
        properties: {
          opcao: { type: 'integer', minimum: 1, description: 'O número do novo horário, como está em <estado>.' },
          horario_id: { type: 'string', description: 'Alternativa a `opcao`: o id do novo horário.' },
        },
      },
    },
    {
      name: 'cancelar',
      description:
        'Cancela a reunião marcada desta pessoa. Só depois de o lead confirmar que quer cancelar. ' +
        'Não use para remarcar — para isso existe remarcar.',
      parameters: {
        type: 'object',
        properties: { motivo: { type: 'string', description: 'Por que o lead cancelou, em poucas palavras, se disse.' } },
      },
    },
  ];

  return { tools, catalogo };
}

/**
 * Executa uma ferramenta de agenda e devolve o texto que o modelo lê: dado ou
 * erro acionável (o que aconteceu e qual ferramenta usar a seguir), nunca
 * instrução de conversa.
 */
export async function executarFerramentaDeAgenda(
  nome: string,
  args: Record<string, unknown>,
  ctx: ContextoDeAgenda,
  agenda: AgendaDoAgente,
  catalogo: CatalogoDoAgente
): Promise<string> {
  const texto = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const chaveDeSombra = ctx.shadow ? (ctx.chaveDeSombra ?? ctx.conversationId) : null;

  switch (nome) {
    case 'consultar_horarios': {
      const servico = catalogo.servicos.find((s) => s.nome.toLowerCase() === texto(args.servico).toLowerCase());
      if (!servico) {
        return `Serviço não reconhecido. Serviços disponíveis: ${catalogo.servicos.map((s) => s.nome).join(', ')}.`;
      }
      const nomeProf = texto(args.profissional);
      const prof = nomeProf
        ? catalogo.profissionais.find((p) => p.nome.toLowerCase() === nomeProf.toLowerCase())
        : null;
      if (nomeProf && !prof) {
        return `Profissional não reconhecido. Quem atende: ${catalogo.profissionais.map((p) => p.nome).join(', ')}.`;
      }
      const agoraDaConsulta = ctx.agora ?? new Date();
      // E2.7: as palavras do lead, convertidas pelo código. O que `quando` diz vence os campos soltos.
      const quandoTexto = texto(args.quando);
      const quando = quandoTexto ? interpretarQuando(quandoTexto, agoraDaConsulta, catalogo.timezone) : null;
      if (quandoTexto && !quando) {
        return `Não entendi o "quando" "${quandoTexto}". Passe o dia ("amanhã", "quinta", "dia 21"), o período (manhã, tarde, noite) ou a hora ("15h").`;
      }
      const periodo = quando?.periodo ?? lerPeriodo(texto(args.periodo));
      const diaTexto = texto(args.dia);
      const dia = quando?.dia ?? (diaTexto ? resolverDia(diaTexto, agoraDaConsulta, catalogo.timezone) : null);
      if (!quando?.dia && diaTexto && !dia) {
        return `Não entendi o dia "${diaTexto}". Passe AAAA-MM-DD, "hoje", "amanhã" ou o nome do dia (ex.: terça).`;
      }
      const horarioDesejado = quando?.horario ?? lerHorario(texto(args.horario_desejado));
      if (!quando?.horario && texto(args.horario_desejado) && !horarioDesejado) {
        return `Não entendi o horário "${texto(args.horario_desejado)}". Passe no formato HH:MM (ex.: 15:00).`;
      }
      const de = dia ? null : quando?.aPartirDe ? dataMinima(quando.aPartirDe, catalogo.timezone) : dataMinima(texto(args.a_partir_de), catalogo.timezone);
      const { horarios, avisos, fechado } = await agendaService.consultarHorarios({
        accountId: ctx.accountId,
        agenda,
        // E6.7: o MESMO relógio que interpretou "hoje"/"amanhã" calcula os horários.
        agora: agoraDaConsulta,
        produtoId: servico.id,
        profissionalId: prof?.userId ?? null,
        periodo,
        dia,
        horarioDesejado,
        maisCedo: !horarioDesejado && quando?.maisCedo === true,
        de,
        // Os ids saem presos a ESTA conversa: só ela consegue reservar com eles.
        conversationId: ctx.conversationId,
        chaveDeSombra,
        shadow: ctx.shadow,
      });

      const pedido = [
        dia ? `dia ${dia}` : null,
        periodo ? nomeDoPeriodo(periodo) : null,
        horarioDesejado ? `perto das ${horarioDesejado}` : null,
        !horarioDesejado && quando?.maisCedo ? 'o mais cedo' : null,
      ]
        .filter(Boolean)
        .join(', ');

      const quantidade = lerQuantidade(args.quantidade);
      const mostrados = horarios.slice(0, quantidade);
      const linhas: string[] = [];
      // Correções 17/12 (item 2): dia fechado — a linha diz por quê; abaixo, o próximo dia com atendimento.
      if (fechado) linhas.push(fechado);
      const foraDoExpediente = dia && !fechado ? motivoForaDoExpediente({ dia, periodo, horarioDesejado, prof, catalogo }) : null;
      // E2.7: pedido fora do expediente. É dado, não instrução: o que foi pedido, por que não cabe,
      // e logo abaixo vêm os horários mais próximos DENTRO dele.
      if (foraDoExpediente) linhas.push(`fora_do_expediente: true (${foraDoExpediente}). Os horários abaixo são os mais próximos dentro do expediente.`);
      if (mostrados.length === 0) {
        linhas.push(
          periodo
            ? `Nenhum horário livre à ${nomeDoPeriodo(periodo)}${dia ? ` em ${dia}` : ' nos próximos dias'}. Consulte de novo com outro dia ou período.`
            : `Nenhum horário livre${dia ? ` em ${dia}` : ' nos próximos dias'} para este serviço.${dia ? ' Consulte de novo com outro dia.' : ''}`
        );
      } else {
        // A OFERTA da conversa: o que ESTA consulta devolveu, numerado. A nova
        // substitui a anterior. É o que o <estado> mostra e `opcao` resolve.
        const oferta: HorarioDaOferta[] = mostrados.map((h, i) => ({
          n: i + 1,
          id: h.id,
          profissionalId: h.profissionalId,
          profissional: h.profissional,
          produtoId: servico.id,
          servico: servico.nome,
          inicio: h.inicio.toISOString(),
        }));
        try {
          await agendaService.gravarOferta({
            accountId: ctx.accountId,
            conversationId: ctx.conversationId,
            chaveDeSombra,
            shadow: ctx.shadow,
            horarios: oferta,
            timezone: catalogo.timezone,
          });
        } catch (err) {
          logger.warn('[agenda] não foi possível gravar a oferta da conversa; `opcao` não resolve até a próxima consulta', {
            conversationId: ctx.conversationId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        // Correções 17/12 (item 1): a hora pedida ocupada é dita numa linha própria — o modelo não pode
        // concluir "não tem" nem "tem" por conta própria. Livre, ela é a opção 1.
        const ocupada = horaPedidaOcupada(horarioDesejado, dia, mostrados, catalogo.timezone, fechado, foraDoExpediente);
        if (ocupada) linhas.push(ocupada);
        linhas.push(`Horários livres para ${servico.nome} (${servico.duracaoMinutos} min)${pedido ? ` — pedido: ${pedido}` : ''}:`);
        // O número é o MESMO do <estado> (`opcao`); o id segue na linha para quem
        // ainda o usa (`id` continua aceito) e para a consulta sem conversa.
        mostrados.forEach((h, i) => linhas.push(`${i + 1}. ${h.rotulo} | com ${h.profissional} | id ${h.id}`));
        linhas.push('Validade: os ids valem só nesta conversa; o horário é conferido de novo ao reservar.');
      }
      for (const a of avisos) linhas.push(`Aviso: ${a}.`);
      return linhas.join('\n');
    }

    case 'reservar': {
      const alvo = await resolverAlvo('reservei', args, ctx, chaveDeSombra, catalogo.timezone);
      if ('recusa' in alvo) return alvo.recusa;
      const r = await agendaService.reservar({
        accountId: ctx.accountId,
        agenda,
        horarioId: alvo.id,
        contactId: ctx.contactId,
        conversationId: ctx.conversationId,
        shadow: ctx.shadow,
        chaveDeSombra,
      });
      if (!r.ok) {
        if (r.codigo === 'id_desconhecido') return `NÃO reservei: ${ID_DESCONHECIDO}`;
        if (r.codigo === 'ja_marcado' && r.marcada) return textoDeJaMarcado(r.marcada);
        return `Não reservei: ${r.motivo}. Consulte os horários de novo.`;
      }
      const minutos = Math.max(1, Math.round((r.expiraEm.getTime() - Date.now()) / 60_000));
      const simulado = r.simulado ? ' [simulação: nada foi gravado]' : '';
      // O valor vem escrito do jeito que a conferência de `agendar` reconhece.
      return (
        `Reservado por ${minutos} min: ${r.rotulo} com ${r.profissional} (${r.servico}). ` +
        (r.valor > 0 ? `Valor do serviço: ${formatarValor(r.valor)}. ` : '') +
        'A reserva fica guardada nesta conversa; agendar sem id marca esta reserva.' +
        simulado
      );
    }

    case 'agendar': {
      // `opcao` vira o id do horário da oferta; sem ela, vale o `id` (ou a reserva pendente).
      let ref = texto(args.id) || null;
      if (mandouOpcao(args.opcao)) {
        const alvo = await resolverAlvo('marquei', args, ctx, chaveDeSombra, catalogo.timezone);
        if ('recusa' in alvo) return alvo.recusa;
        ref = alvo.id;
      }
      const r = await agendaService.agendar({
        accountId: ctx.accountId,
        agenda,
        ref,
        contactId: ctx.contactId,
        conversationId: ctx.conversationId,
        shadow: ctx.shadow,
        chaveDeSombra,
      });
      if (!r.ok) {
        if (r.codigo === 'ja_marcado' && r.marcada) return textoDeJaMarcado(r.marcada, r.semAlvo === true);
        if (r.codigo === 'sem_reserva') {
          return 'NÃO marquei: reserve o horário e informe o valor antes de marcar.';
        }
        if (r.codigo === 'reserva_vencida_ocupada' && r.horarioDaReserva) {
          return textoDeReservaVencidaOcupada(r.rotuloDaReserva ?? 'a reserva', r.horarioDaReserva, ctx, agenda, catalogo, chaveDeSombra);
        }
        if (r.codigo === 'reserva_antiga') {
          return (
            `NÃO marquei: a reserva pendente (${r.rotuloDaReserva ?? 'a reserva anterior'}) é anterior à última consulta. ` +
            'Reserve o horário novo ou confirme com o lead qual dos dois ele quer.'
          );
        }
        if (r.codigo === 'sem_valor') {
          return (
            'NÃO marquei: informe o valor ao lead e peça a confirmação antes de marcar.' +
            (r.servico && r.valor ? ` O valor de ${r.servico} é ${formatarValor(r.valor)} — escreva assim, em reais.` : '') +
            ' A reserva continua guardada.'
          );
        }
        return `NÃO marquei: ${r.motivo}.`;
      }
      ctx.efeitos.agendou = r.reuniao;
      return (
        `Marcado: ${r.reuniao.rotulo} com ${r.reuniao.profissional} — ${r.reuniao.servico}. ` +
        'O lead receberá um lembrete automático.' +
        (r.avisos.length ? ` Aviso interno: ${r.avisos.join('; ')}.` : '') +
        (r.reuniao.simulado ? ' [simulação: nada foi gravado no Google]' : '')
      );
    }

    case 'minha_reuniao': {
      // Em sombra a reunião "marcada" vive no calendário em memória.
      const daSombra = chaveDeSombra ? calendarioSombra.marcada(chaveDeSombra) : null;
      if (daSombra) return `Reunião marcada: ${daSombra.rotulo} com ${daSombra.profissional} — ${daSombra.servico}. [simulação]`;
      const r = await agendaService.minhaReuniao(ctx.accountId, ctx.contactId, new Date(), !ctx.shadow);
      if (!r) return 'Esta pessoa não tem reunião marcada.';
      return `Reunião marcada: ${r.rotulo} com ${r.profissional} — ${r.servico}.`;
    }

    case 'remarcar': {
      // Em sombra, a reunião fingida da conversa é remarcada pelo próprio
      // serviço (calendário em memória) — nada é gravado.
      // Correções 17/12 (item 4): `opcao` (o número da oferta), como em reservar e agendar.
      let horarioId = texto(args.horario_id);
      if (mandouOpcao(args.opcao)) {
        const alvo = await resolverAlvo('remarquei', args, ctx, chaveDeSombra, catalogo.timezone);
        if ('recusa' in alvo) return alvo.recusa;
        horarioId = alvo.id;
      }
      if (!horarioId) return 'NÃO remarquei: informe `opcao` com o número do novo horário em <estado>.';
      const r = await agendaService.remarcar({
        accountId: ctx.accountId,
        agenda,
        horarioId,
        contactId: ctx.contactId,
        conversationId: ctx.conversationId,
        chaveDeSombra,
        shadow: ctx.shadow,
      });
      if (!r.ok) {
        if (r.codigo === 'id_desconhecido') return `NÃO remarquei: ${ID_DESCONHECIDO}`;
        if (r.codigo === 'outro_servico') {
          // Só com `agenda.exigirReserva`: remarcar não troca de serviço.
          const marcado = r.servicoMarcado ?? 'o serviço marcado';
          const pedido = r.servico ?? 'outro serviço';
          return (
            `NÃO remarquei: a consulta marcada é de ${marcado} e esse horário é de ${pedido} — remarcar só muda o dia e a hora. ` +
            `Para mudar o horário da consulta, consulte os horários de ${marcado}. ` +
            `Para marcar ${pedido}, consulte os horários e chame reservar.`
          );
        }
        return `NÃO remarquei: ${r.motivo}.`;
      }
      ctx.efeitos.remarcou = r.reuniao;
      return (
        `Remarcado: de ${r.anterior} para ${r.reuniao.rotulo} com ${r.reuniao.profissional}.` +
        (r.reuniao.simulado ? ' [simulação: nada foi gravado]' : '')
      );
    }

    case 'cancelar': {
      const daSombra = chaveDeSombra ? calendarioSombra.marcada(chaveDeSombra) : null;
      if (daSombra) {
        calendarioSombra.cancelar(chaveDeSombra!);
        ctx.efeitos.cancelou = { rotulo: daSombra.rotulo, profissional: daSombra.profissional };
        return `Cancelado: ${daSombra.rotulo} com ${daSombra.profissional}. [simulação]`;
      }
      const r = await agendaService.cancelar({
        accountId: ctx.accountId,
        contactId: ctx.contactId,
        motivo: texto(args.motivo) || null,
        shadow: ctx.shadow,
      });
      if (!r.ok) return `NÃO cancelei: ${r.motivo}.`;
      ctx.efeitos.cancelou = { rotulo: r.rotulo, profissional: r.profissional };
      return `Cancelado: ${r.rotulo} com ${r.profissional}.` + (r.simulado ? ' [simulação]' : '');
    }

    default:
      return `Ferramenta "${nome}" não está disponível.`;
  }
}

/**
 * PLT-02: a reserva venceu e outra pessoa pegou o horário. Devolve a recusa e os 2 horários livres mais
 * próximos do mesmo período (gravados como a oferta da conversa: `opcao` 1 e 2 resolvem). Dado, sem
 * instrução de conversa.
 */
async function textoDeReservaVencidaOcupada(
  rotulo: string,
  h: { inicio: Date; profissionalId: string; produtoId: string },
  ctx: ContextoDeAgenda,
  agenda: AgendaDoAgente,
  catalogo: CatalogoDoAgente,
  chaveDeSombra: string | null
): Promise<string> {
  const tz = catalogo.timezone;
  const cabeca = `NÃO MARCADO: o horário de ${rotulo} não está mais livre.`;
  const servico = catalogo.servicos.find((s) => s.id === h.produtoId);
  if (!servico) return `${cabeca} Consulte os horários de novo.`;
  const periodo = periodoDoDia(h.inicio, tz);
  try {
    const { horarios } = await agendaService.consultarHorarios({
      accountId: ctx.accountId,
      agenda,
      agora: ctx.agora ?? new Date(),
      produtoId: h.produtoId,
      profissionalId: null,
      periodo: periodo === 'meio_dia' ? null : periodo,
      dia: formatInTimeZone(h.inicio, tz, 'yyyy-MM-dd'),
      horarioDesejado: formatInTimeZone(h.inicio, tz, 'HH:mm'),
      conversationId: ctx.conversationId,
      chaveDeSombra,
      shadow: ctx.shadow,
    });
    const proximos = horarios
      .filter((x) => !(x.profissionalId === h.profissionalId && x.inicio.getTime() === h.inicio.getTime()))
      .slice(0, 2);
    if (proximos.length === 0) return `${cabeca} Nenhum horário livre perto desse no mesmo período. Consulte os horários de novo.`;
    const oferta: HorarioDaOferta[] = proximos.map((x, i) => ({
      n: i + 1,
      id: x.id,
      profissionalId: x.profissionalId,
      profissional: x.profissional,
      produtoId: servico.id,
      servico: servico.nome,
      inicio: x.inicio.toISOString(),
    }));
    await agendaService
      .gravarOferta({ accountId: ctx.accountId, conversationId: ctx.conversationId, chaveDeSombra, shadow: ctx.shadow, horarios: oferta, timezone: tz })
      .catch((err: unknown) =>
        logger.warn('[agenda] oferta da reserva vencida não gravada', { error: err instanceof Error ? err.message : String(err) })
      );
    return [
      cabeca,
      `Mais próximos no mesmo período${periodo === 'meio_dia' ? '' : ` (${nomeDoPeriodo(periodo)})`} para ${servico.nome}:`,
      ...proximos.map((x, i) => `${i + 1}. ${x.rotulo} | com ${x.profissional} | id ${x.id}`),
    ].join('\n');
  } catch (err) {
    logger.warn('[agenda] não foi possível buscar os horários próximos da reserva vencida', {
      error: err instanceof Error ? err.message : String(err),
    });
    return `${cabeca} Consulte os horários de novo.`;
  }
}

/**
 * O horário que o modelo apontou em `reservar`/`agendar`: `opcao` (o número do
 * <estado>) resolvida contra a oferta VÁLIDA da conversa, ou o `id` de antes
 * (que o serviço confere: assinado e preso à conversa). Opção fora da lista ou
 * oferta vencida é recusa de dado, sem instrução de conversa.
 */
async function resolverAlvo(
  verbo: 'reservei' | 'marquei' | 'remarquei',
  args: Record<string, unknown>,
  ctx: ContextoDeAgenda,
  chaveDeSombra: string | null,
  tz: string
): Promise<{ id: string } | { recusa: string }> {
  if (!mandouOpcao(args.opcao)) {
    const id = typeof args.horario_id === 'string' ? args.horario_id.trim() : '';
    if (id) return { id };
    return { recusa: `NÃO ${verbo}: informe \`opcao\` com o número do horário em <estado>.` };
  }
  const opcao = lerOpcao(args.opcao);
  const guardada = await agendaService.ofertaDaConversa({
    accountId: ctx.accountId,
    conversationId: ctx.conversationId,
    chaveDeSombra,
    shadow: ctx.shadow,
  });
  const leitura = lerOferta(guardada, new Date());
  const h = horarioDaOpcao(leitura, opcao);
  if (!h) return { recusa: recusaDeOpcao(verbo, opcao, leitura, tz) };
  return { id: h.id };
}

const NOMES_DOS_DIAS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

/**
 * E2.7 — o pedido cai fora do expediente? `null` = dentro (ou sem dado de expediente).
 * Olha o dia pedido: sem faixa nenhuma ("sábado", sem atendimento), hora desejada fora de toda
 * faixa, ou período sem faixa nenhuma nele. Vale a união dos profissionais que podem atender.
 */
function motivoForaDoExpediente(p: {
  dia: string;
  periodo: Periodo | null;
  horarioDesejado: string | null;
  prof: { userId: string; horarios?: HorariosSemanais } | null | undefined;
  catalogo: CatalogoDoAgente;
}): string | null {
  const quem = p.prof ? [p.prof] : p.catalogo.profissionais;
  if (quem.length === 0 || quem.some((q) => !q.horarios || Object.keys(q.horarios).length === 0)) return null;
  const dow = Number(formatInTimeZone(instanteNoFuso(p.dia, 12 * 60, p.catalogo.timezone), p.catalogo.timezone, 'i')) % 7;
  const rotuloDoDia = `${NOMES_DOS_DIAS[dow]}, ${p.dia.slice(8, 10)}/${p.dia.slice(5, 7)}`;
  const faixas = quem.flatMap((q) => q.horarios?.[String(dow)] ?? []).flatMap((f) => {
    const ini = minutosDoDia(f.inicio);
    const fim = minutosDoDia(f.fim);
    return ini !== null && fim !== null && fim > ini ? [{ ini, fim, texto: `${f.inicio}–${f.fim}` }] : [];
  });
  if (faixas.length === 0) return `${rotuloDoDia} sem atendimento`;
  const expediente = faixas.map((f) => f.texto).join(', ');
  const desejado = p.horarioDesejado ? minutosDoDia(p.horarioDesejado) : null;
  if (desejado !== null && !faixas.some((f) => desejado >= f.ini && desejado < f.fim)) {
    return `${p.horarioDesejado} fora do expediente de ${rotuloDoDia}: ${expediente}`;
  }
  if (p.periodo) {
    const [ini, fim] = p.periodo === 'manha' ? [0, 12 * 60] : p.periodo === 'tarde' ? [13 * 60, 18 * 60] : [18 * 60, 24 * 60];
    if (!faixas.some((f) => f.ini < fim && f.fim > ini)) {
      return `${nomeDoPeriodo(p.periodo)} fora do expediente de ${rotuloDoDia}: ${expediente}`;
    }
  }
  return null;
}

/**
 * Correções 17/12 (item 1): "09:30 não está livre em 18/12." quando a hora pedida não está entre as
 * opções do dia — o dia pedido ou, sem dia, o da primeira opção. Nada quando a hora está livre, quando
 * o dia está fechado ou fora do expediente (essas já têm linha própria), ou sem hora pedida.
 */
function horaPedidaOcupada(
  horario: string | null,
  dia: string | null,
  mostrados: { inicio: Date }[],
  tz: string,
  fechado: string | undefined,
  foraDoExpediente: string | null
): string | null {
  if (!horario || fechado || foraDoExpediente || mostrados.length === 0) return null;
  const alvo = dia ?? formatInTimeZone(mostrados[0].inicio, tz, 'yyyy-MM-dd');
  const livre = mostrados.some(
    (h) => formatInTimeZone(h.inicio, tz, 'yyyy-MM-dd') === alvo && formatInTimeZone(h.inicio, tz, 'HH:mm') === horario
  );
  return livre ? null : `${horario} não está livre em ${alvo.slice(8, 10)}/${alvo.slice(5, 7)}.`;
}

/** "manha" | "tarde" | "noite" → período; "qualquer", vazio ou lixo → null. */
function lerPeriodo(v: string): Periodo | null {
  const t = v.toLowerCase().replace('ã', 'a');
  if (t === 'manha' || t === 'tarde' || t === 'noite') return t;
  return null;
}

/** "15:00", "15h", "15h30", "15" → "15:00"/"15:30"; lixo → null. */
function lerHorario(v: string): string | null {
  if (!v) return null;
  const t = v.toLowerCase().replace(/\s+/g, '');
  const m = /^(\d{1,2})(?:[:h](\d{2})?)?$/.exec(t);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2] ?? '0');
  if (hh > 23 || mm > 59) return null;
  const hhmm = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  return minutosDoDia(hhmm) === null ? null : hhmm;
}

/** "2026-10-10" no fuso da conta → o instante em que aquele dia começa. Inválido → null. */
function dataMinima(aaaaMmDd: string, tz: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(aaaaMmDd)) return null;
  const d = fromZonedTime(`${aaaaMmDd}T00:00:00`, tz);
  if (Number.isNaN(d.getTime())) return null;
  // "2026-02-31" vira 3 de março: se a data não sobreviveu, não era data.
  return formatInTimeZone(d, tz, 'yyyy-MM-dd') === aaaaMmDd ? d : null;
}
