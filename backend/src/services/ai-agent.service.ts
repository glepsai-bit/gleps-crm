/**
 * T-027 Fase 1 — agentes de IA configuráveis pela conta.
 *
 * É o que substitui os dois nós `AI Agent` do fluxo n8n: o classificador (que
 * lê a conversa e devolve a etapa do kanban) e o respondente (o "Marcus"). Os
 * dois viram registros de `AiAgent` — prompt, modelo, base de conhecimento e
 * schema de saída deixam de ser um JSON exportado de outra ferramenta e passam
 * a ser dado da conta, editável na tela.
 */

import type { AiAgent } from '@prisma/client';
import { FOLLOWUP_PROMPT_HINT } from './flow/followup-graph';
import { autoriaDaMemoria, valorDaMemoria, semExpiradas } from './ai/memoria';

export { autoriaDaMemoria, valorDaMemoria };
import { prisma } from '../config/database';
import { NotFoundError, ValidationError, ConflictError, AppError } from '../utils/errors';
import { logger } from '../utils/logger';
import { eventService } from './event.service';
import {
  chat,
  type ChatMessage,
  type ChatToolCall,
  type ChatToolDef,
  type ChatUsage,
  type ReasoningEffort,
} from './ai/chat';

/**
 * Lista local de propósito (e não importada de ai/chat): os testes do agente
 * mockam `./ai/chat` só com `chat`, e um valor importado de módulo mockado
 * chega como proxy que lança ao ser lido.
 */
const ESFORCOS_DE_RACIOCINIO: readonly ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
import type { AiProviderName } from './ai/client-factory';
import { usageVazio, somarUsage } from './ai/usage';
import { exigirModeloValido, exigirRaciocinioValido } from './ai/modelos';
import { classificarErroDeModelo, type MotivoDeErroDeModelo } from './ai/erro-modelo';
import { agendaService } from './agenda.service';
import { formatInTimeZone } from 'date-fns-tz';
import {
  search,
  loadOverview,
  formatHitsForPrompt,
  formatBusinessContext,
  formatBaseIndex,
  type SearchHit,
  type MotivoSemTrechos,
  type BaseOverview,
} from './ai/knowledge-index';
import { aplicarComplementos, lerVerbosidadeDoSpec } from './provisionar/ajustes-do-spec';
import { validateAgainstSchema, extractJson, completarNulos, completarOmitidos } from './ai/json-schema-lite';
import {
  lerRegrasDeSaida,
  conferirDecisao,
  schemaPedeMotivoDeTransferencia,
  MOTIVO_INTERNO_VERIFICADOR,
  REGRAS_COM_FERRAMENTA,
  fraseCitaFerramenta,
  verificarFala,
  datasDitasPeloLead,
  efeitosDoTurno,
  valoresPermitidosDoAgente,
  valoresForaDaLista,
  fraseTemTermoVetado,
  removerFrases,
  falaDeclaraIA,
  prefixoDeIA,
  devolucaoJunta,
  mensagemDeTransferenciaDoSpec,
  type ChecagemDeSaida,
  type ChecagemDaDecisao,
  type FalhaDeSaida,
  type Achado,
  type ContextoDaFala,
  type RegistroDoVerificador,
  type TentativaDoVerificador,
} from './ai/checagem-de-saida';
import { ultimaFalaPediuConfirmacao, leadPedeOutroHorario } from './ai/gatilho-agendar';
import {
  lerHttpTools,
  definicaoDaHttpTool,
  executarHttpTool,
  type HttpToolConfig,
} from './ai/http-tool';
import {
  lerCamposDeMemoria,
  validarCamposDeMemoria,
  definicaoDoLembrarDeclarado,
  formatFichaDeMemoria,
  escopoDaChave,
  chavesDeclaradas,
  ehChaveReservada,
  valorDeMemoriaVazio,
  mesmoValorGuardado,
  type CampoDeMemoria,
} from './ai/memoria-declarada';
import {
  lerAgendaDoAgente,
  validarAgendaDoAgente,
  definicoesDasFerramentasDeAgenda,
  executarFerramentaDeAgenda,
  ehFerramentaDeAgenda,
  type AgendaDoAgente,
  type CatalogoDoAgente,
} from './agenda/ferramentas';
import { agoraPorExtenso, partesDoHorario } from './agenda/horarios';
import { calendarioSombra } from './agenda/sombra';
import { formatarEstado, lerOferta, faseDoEstado, type OfertaDaConversa } from './agenda/oferta';
import type { LugarDaOferta, OfertaDoTurno } from './agenda/oferta-do-turno';
import { promptPorEtapaAtivo, textoDaFaseAtiva, lembreteDasRegras, type FaseDaConversa } from './provisionar/prompt';
import { validarSpec } from './provisionar/spec';
import { contextoDoDisparoParaAgente } from './disparo/contexto';

export type AgentRole = 'classifier' | 'responder' | 'custom';

/**
 * Teto de FERRAMENTAS CONTADAS por mensagem — trava anti-loop.
 *
 * Era 3 rodadas, e um agendamento normal gasta mais que isso: consultar,
 * reservar, lembrar o nome, agendar. O piloto batia no teto e respondia sem
 * marcar. Agora são 8 chamadas, e nem tudo conta: `lembrar` (anotar nunca
 * deveria competir com agir) e `consultar_horarios` com parâmetros NOVOS (o
 * lead mudou o pedido — repetir a mesma consulta, sim, conta). Uma
 * ferramenta que falha devolve o erro ao modelo, que pode tentar de novo
 * dentro do teto.
 */
export const TETO_DE_FERRAMENTAS = 8;
/** Teto absoluto de rodadas (idas ao modelo com ferramenta), contadas ou não. */
const MAX_TOOL_ROUNDS = 12;
/** O que o modelo recebe no lugar do resultado quando o teto estoura. */
const AVISO_DE_TETO =
  'Limite de ferramentas desta mensagem atingido. Responda ao lead agora com o que já tem; ' +
  'se ainda faltar algo, essa informação não está disponível aqui: diga isso em uma frase e siga com o próximo passo.';
/**
 * PRAZO DO TURNO. O nó do fluxo desiste do turno aos 120 s, mas desistir não cancela: o turno
 * órfão seguia em frente e enviava/agendava DEPOIS de o run ter sido marcado como falho. Aos
 * 100 s (desde o início de `run`, e vale também pros especialistas consultados) não se inicia
 * mais ferramenta nem rodada com ferramentas: a rodada final vai SEM ferramentas, com folga
 * pra terminar antes do nó.
 */

/** Devolução do refazer quando o lead confirmou a reserva pendente: falta só `agendar` (retorno 15/12). */
export const DEVOLUCAO_AGENDAR_CONFIRMADO =
  'Você disse que marcou, mas agendar não foi chamado. O lead já confirmou o horário reservado: chame agendar agora ' +
  'e responda com o resultado da ferramenta. Não pergunte de novo se pode marcar.';

export const PRAZO_DO_TURNO_MS = 100_000;
const AVISO_DE_PRAZO =
  'O tempo desta mensagem acabou. Não use mais ferramentas: responda ao lead agora com o que já tem; ' +
  'se ainda faltar algo, essa informação não está disponível aqui: diga isso em uma frase e siga com o próximo passo.';
/**
 * Profundidade máxima de consulta entre agentes. 1 = o coordenador consulta o
 * especialista, e o especialista responde sozinho. Sem esse teto, dois agentes
 * que se consultam mutuamente entrariam em laço queimando token até o limite
 * de gasto da conta.
 */
const MAX_AGENT_DEPTH = 1;
/** Nome fixo da ferramenta de delegação — o prompt do agente pode citá-la. */
const FERRAMENTA_CONSULTA = 'consultar_especialista';
const MAX_HISTORY = 60;
/**
 * Quantas mensagens precisam ter caído da janela antes de gastar uma chamada
 * resumindo. Resumir a cada mensagem custaria uma chamada extra por
 * atendimento; esperar acumular dilui esse custo.
 */
const RESUMO_A_CADA = 10;
/** Chave reservada nos atributos da conversa. O prefixo `_` some do prompt. */
const CHAVE_RESUMO = '_resumo_conversa';

export interface UpsertAgentInput {
  name: string;
  description?: string | null;
  role?: AgentRole;
  systemPrompt: string;
  /** Ids de agentes que este pode consultar. */
  subAgentIds?: string[] | null;
  httpTools?: unknown;
  /** Campos de memória que este agente mantém. Vazio = campo livre. */
  memoryFields?: unknown;
  /** A agenda como habilidade: { ativo, profissionalIds, produtoIds } ou null. */
  agenda?: unknown;
  provider?: AiProviderName;
  model?: string | null;
  temperature?: number;
  /** Esforço de raciocínio (gpt-5*, o1*, o3*, o4*). null = padrão do provider. */
  raciocinio?: ReasoningEffort | null;
  maxTokens?: number;
  historyLimit?: number;
  knowledgeBaseId?: string | null;
  tools?: string[];
  outputSchema?: Record<string, unknown> | null;
  active?: boolean;
}

/**
 * Quem é a pessoa do outro lado — o que o CRM já sabe dela sem ninguém ter
 * anotado nada. Vem do cadastro do contato e do histórico de conversas: é o que
 * faz o agente receber o lead que volta como quem volta, e não como estranho.
 */
export interface ContatoResumo {
  nome?: string | null;
  telefone?: string | null;
  cidade?: string | null;
  estado?: string | null;
  nicho?: string | null;
  origem?: string | null;
  /** Quando o contato entrou no CRM. */
  clienteDesde?: Date | string | null;
  /** Conversas anteriores a esta. Zero = primeira vez. */
  conversasAnteriores?: number | null;
  /** Como terminou a última conversa encerrada. */
  ultimaConversa?: {
    em?: string | null;
    etapa?: string | null;
    resumo?: string | null;
  } | null;
}

/** Uma etapa do funil da conta, como o agente deve nomeá-la. */
export interface EtapaDoFunil {
  slug: string;
  name: string;
}

export interface RunAgentInput {
  accountId: string;
  agentId: string;
  /** Mensagem do lead nesta rodada. */
  userMessage: string;
  /** Quando presente, o histórico da conversa entra no contexto. */
  conversationId?: string;
  /** Variáveis do fluxo interpoladas no prompt como {{chave}}. */
  variables?: Record<string, string>;
  /**
   * LONGO PRAZO — fatos sobre a PESSOA, que valem entre conversas diferentes.
   * Vive no contato, não na conversa: o lead que sumiu e voltou em março
   * continua sendo o mesmo, com o mesmo faturamento e a mesma dor.
   */
  memory?: Record<string, unknown>;
  /**
   * CURTO PRAZO — estado DESTA conversa (onde paramos no roteiro, o que já foi
   * oferecido). Morre quando a conversa encerra, e é isso que se quer: o
   * roteiro recomeça, os fatos sobre a pessoa não.
   */
  session?: Record<string, unknown>;
  /** Resumo do que saiu da janela de histórico. Evita perder o início. */
  historySummary?: string | null;
  /**
   * Histórico já carregado por quem chamou.
   *
   * Existe para a delegação: o especialista rodava o caminho completo e relia
   * conversa, contagem e mensagens que o coordenador tinha acabado de ler —
   * três consultas jogadas fora por consulta. Além do custo, havia a janela em
   * que uma mensagem nova entrava entre as duas leituras e os dois agentes
   * enxergavam conversas diferentes.
   */
  preloadedHistory?: ChatMessage[] | null;
  /** Contato dono da memória de longo prazo — necessário pra ferramenta `lembrar`. */
  contactId?: string | null;
  /** Ficha do contato (cadastro + histórico). Vira o bloco "QUEM É ESTA PESSOA". */
  contato?: ContatoResumo | null;
  /** Profundidade da consulta entre agentes. 0 = chamada de origem. */
  depth?: number;
  /**
   * Sombra/simulador: ferramentas que agem pra fora (marcar reunião) fingem.
   * O modelo recebe a mesma resposta que receberia de verdade — é o que faz o
   * simulador mostrar o atendimento como ele vai acontecer.
   */
  shadow?: boolean;
  /**
   * Sombra: a chave do calendário em memória — a "conversa" da simulação. É
   * o que faz a reserva fingida de um turno existir no seguinte. Sem ela, em
   * sombra, vale `conversationId`.
   */
  chaveDeSombra?: string | null;
  /**
   * E6.5 — só em sombra: resultado FORÇADO de ferramenta (nome → texto que o modelo lê). A primeira
   * chamada daquele nome no turno devolve o texto sem executar nada; a entrada é consumida (apagada do
   * mapa), então a chamada seguinte é real. O simulador lê o mapa depois do turno para saber o que foi usado.
   */
  resultadosForcados?: Map<string, string>;
  /**
   * Instante (epoch ms) em que o turno deixa de iniciar ferramentas. Ausente = agora + PRAZO_DO_TURNO_MS.
   * O coordenador repassa o SEU prazo ao especialista que consulta: o turno é um só.
   */
  prazoEm?: number;
  /**
   * E1.5 — erro DO MODELO (404/descontinuado, 400 de parâmetro) vira resultado
   * em vez de exceção: `rota: 'humano'` + `motivoTransferencia`. É o que os nós
   * do fluxo pedem; o playground e os especialistas seguem recebendo a exceção.
   */
  tratarErroDeModelo?: boolean;
  /**
   * Item 5 (spec 16/12) — quem chama ENTREGA o texto (o bloco do fluxo): a oferta que a consulta do
   * turno gravou fica como a ferramenta gravou, e o resultado traz `ofertaDoTurno` para quem envia
   * fechar o turno com o texto que saiu (`agendaService.fecharOfertaDoTurno`). Sem isto (simulador,
   * playground) o turno fecha aqui, com a fala final.
   */
  adiarOferta?: boolean;
}

/** Item 5 — a oferta da conversa como estava ANTES do turno: é o que fecha ou desfaz o turno. */
interface OfertaAntesDoTurno {
  lugar: LugarDaOferta;
  tz: string;
  oferta: OfertaDaConversa | null;
}

/** Item 5 — o que `run` precisa saber de `rodar` para desfazer a consulta de um turno que não chegou ao fim. */
interface ControleDoTurno {
  ofertaAntes: OfertaAntesDoTurno | null;
}

/** Uma ferramenta que rodou: o que o modelo pediu e o que recebeu de volta. */
export interface ExecucaoDeFerramenta {
  id: string;
  nome: string;
  argumentos: Record<string, unknown>;
  resultado: string;
}

export interface RunAgentResult {
  text: string;
  /**
   * O que as ferramentas fizeram e o FLUXO precisa saber (ex.: `agendou`).
   * Vazio na maioria das rodadas.
   */
  efeitos: Record<string, unknown>;
  /** Objeto validado contra outputSchema; null quando o agente não define schema. */
  structured: Record<string, unknown> | null;
  toolCalls: ChatToolCall[];
  /** As mesmas chamadas, com o resultado que cada uma devolveu ao modelo. */
  execucoesDeFerramentas: ExecucaoDeFerramenta[];
  hits: SearchHit[];
  usage: ChatUsage;
  model: string;
  provider: AiProviderName;
  /** 1 = acertou de primeira; 2 = precisou da rodada de autocorreção. */
  attempts: number;
  /**
   * CHECAGEM DE SAÍDA (spec: `regras.nuncaDizer`). `null` na imensa maioria dos
   * turnos: a resposta não quebrou regra nenhuma (ou o agente não tem regra).
   * Preenchido quando a resposta foi devolvida ao modelo para reescrever.
   */
  checagemDeSaida: ChecagemDeSaida | null;
  /**
   * E3.1 — regra `humano_sem_motivo`: o modelo escolheu a rota `humano` sem
   * `motivo_transferencia`. Preenchido só quando a devolução aconteceu.
   */
  checagemDaDecisao?: ChecagemDaDecisao | null;
  /**
   * E3.2–E3.4 — o que o verificador de saída fez neste turno: uma entrada por
   * regra quebrada, `{regra, trecho, acao}`. `[]` quando nada foi quebrado.
   */
  verificador?: RegistroDoVerificador[];
  /**
   * PLT-03 — com `verificador` não vazio: cada resposta do turno, em ordem. A 1ª é a original do modelo;
   * depois a refeita (se houve); por último, a que o código montou (`porCodigo`), quando ele cortou frase
   * ou trocou pela mensagem fixa. Com `acao: "transferiu"` a última tentativa não saiu.
   */
  tentativas?: TentativaDoVerificador[];
  /** E3.1 — `verificador`: a segunda resposta também veio sem motivo; o nó transfere com este motivo e registra. */
  motivoInternoDeTransferencia?: typeof MOTIVO_INTERNO_VERIFICADOR;
  /**
   * E2.1/E6.5 — o bloco <estado> que o código injetou depois do histórico neste
   * turno (texto exato). `null` quando o agente não tem agenda.
   */
  estado?: string | null;
  /** E1.5 — só quando o modelo falhou e `tratarErroDeModelo` estava ligado: o lead vai para humano. */
  rota?: 'humano';
  motivoTransferencia?: MotivoDeErroDeModelo;
  /** Mensagem do provedor (cortada), para o passo do fluxo e o relatório. */
  erroDoModelo?: string;
  /**
   * Item 5 — só com `adiarOferta`: a consulta deste turno (do agente ou de um especialista) mudou a
   * oferta da conversa. Quem envia fecha o turno com o texto entregue; até lá fica a lista inteira.
   */
  ofertaDoTurno?: OfertaDoTurno;
}

class AiAgentService {
  // ============================================
  // CRUD
  // ============================================

  async list(accountId: string) {
    return prisma.aiAgent.findMany({
      where: { accountId },
      orderBy: { createdAt: 'asc' },
      include: { knowledgeBase: { select: { id: true, name: true } } },
    });
  }

  async get(accountId: string, id: string) {
    const agent = await prisma.aiAgent.findFirst({
      where: { id, accountId },
      include: { knowledgeBase: { select: { id: true, name: true } } },
    });
    if (!agent) throw new NotFoundError('Agente de IA');
    return agent;
  }

  async create(accountId: string, input: UpsertAgentInput) {
    const data = await this.validate(accountId, input, null);
    const name = data.name as string;

    const clash = await prisma.aiAgent.findFirst({ where: { accountId, name } });
    if (clash) throw new ConflictError(`Já existe um agente chamado "${name}"`);

    return prisma.aiAgent.create({
      data: { ...data, accountId, name, systemPrompt: data.systemPrompt as string },
    });
  }

  async update(accountId: string, id: string, input: Partial<UpsertAgentInput>) {
    const current = await this.get(accountId, id);
    const data = await this.validate(accountId, input, current);
    const name = data.name as string | undefined;

    if (name && name !== current.name) {
      const clash = await prisma.aiAgent.findFirst({
        where: { accountId, name, id: { not: id } },
      });
      if (clash) throw new ConflictError(`Já existe um agente chamado "${name}"`);
    }

    return prisma.aiAgent.update({ where: { id }, data });
  }

  /**
   * PATCH manual (tela e API de `/ai/agents`) — E8.1.
   *
   * A tela reenvia o formulário inteiro; modelo vazio virava NULL e o agente
   * caía no padrão do provedor (gpt-4o-mini) sem versão nova nem registro. Aqui:
   *  - `model` vazio/null NUNCA é aplicado (vale para todo agente): o que está
   *    gravado fica. Escolher o padrão do provedor de novo exige apagar o
   *    agente ou usar o provisionamento.
   *  - agente PROVISIONADO (`specVersao > 0`): `raciocinio` vazio/null também é
   *    ignorado, e valor igual ao gravado é no-op.
   *  - mudança EXPLÍCITA de modelo/raciocínio em agente provisionado passa, mas
   *    deixa evento de auditoria com antes e depois.
   * O provisionamento chama `update` direto — esta regra é só do caminho manual.
   */
  async updateManual(accountId: string, id: string, input: Partial<UpsertAgentInput>, actorId?: string) {
    const current = await this.get(accountId, id);
    const provisionado = (current.specVersao ?? 0) > 0;
    const patch: Partial<UpsertAgentInput> = { ...input };
    const vazio = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

    // Trocar o provedor reinicia o modelo (o antigo é de outro provedor): aí o vazio é intencional.
    const trocouProvedor = patch.provider !== undefined && patch.provider !== current.provider;
    if (vazio(patch.model)) {
      if (!trocouProvedor) delete patch.model;
    } else if (patch.model!.trim() === (current.model ?? '')) delete patch.model;

    if (provisionado) {
      if (vazio(patch.raciocinio)) delete patch.raciocinio;
      else if (patch.raciocinio === current.raciocinio) delete patch.raciocinio;
    }

    const atualizado = await this.update(accountId, id, patch);

    if (provisionado && (patch.model !== undefined || patch.raciocinio !== undefined)) {
      await eventService.create({
        accountId,
        eventType: 'agente.modelo_alterado_na_tela',
        actorType: actorId ? 'user' : 'system',
        actorId,
        entityType: 'ai_agent',
        entityId: id,
        payload: {
          antes: { model: current.model, raciocinio: current.raciocinio },
          depois: { model: atualizado.model, raciocinio: atualizado.raciocinio },
          specVersao: current.specVersao,
        },
      });
    }
    return atualizado;
  }

  async delete(accountId: string, id: string) {
    await this.get(accountId, id);
    await prisma.aiAgent.delete({ where: { id } });
  }

  /**
   * Valida e normaliza. Recebe o registro atual pra saber se um campo ausente
   * é "não mexer" (update) ou "faltando" (create).
   */
  private async validate(
    accountId: string,
    input: Partial<UpsertAgentInput>,
    current: AiAgent | null
  ): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = {};

    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name) throw new ValidationError('Nome do agente é obrigatório');
      data.name = name;
    } else if (!current) {
      throw new ValidationError('Nome do agente é obrigatório');
    }

    if (input.systemPrompt !== undefined) {
      const prompt = input.systemPrompt.trim();
      if (!prompt) throw new ValidationError('O prompt do agente é obrigatório');
      data.systemPrompt = prompt;
    } else if (!current) {
      throw new ValidationError('O prompt do agente é obrigatório');
    }

    if (input.description !== undefined) data.description = input.description?.trim() || null;

    if (input.role !== undefined) {
      if (!['classifier', 'responder', 'custom'].includes(input.role)) {
        throw new ValidationError('Papel do agente inválido');
      }
      data.role = input.role;
    }

    if (input.provider !== undefined) {
      if (!['openai', 'anthropic'].includes(input.provider)) {
        throw new ValidationError('Provider de IA inválido');
      }
      data.provider = input.provider;
    }

    if (input.model !== undefined) {
      const model = input.model?.trim() || null;
      // O modelo existe, e a chave da conta alcança ele? Só quando MUDA: a
      // listagem é cacheada, mas nem assim vale conferir a cada edição de
      // prompt. Sem chave na conta a função deixa passar — não há o que
      // conferir, e o provisionamento exige chave antes disso.
      if (model && model !== (current?.model ?? null)) {
        const provider = (data.provider as AiProviderName | undefined) ?? (current?.provider as AiProviderName | undefined) ?? 'openai';
        await exigirModeloValido({ accountId, provider, model });
      }
      data.model = model;
    }

    if (input.raciocinio !== undefined) {
      if (input.raciocinio !== null && !ESFORCOS_DE_RACIOCINIO.includes(input.raciocinio)) {
        throw new ValidationError(`raciocinio precisa ser um de: ${ESFORCOS_DE_RACIOCINIO.join(', ')}`);
      }
      data.raciocinio = input.raciocinio;
    }

    // E1.3: modelo + raciocínio (+ ferramentas) conferidos contra a tabela de capacidades, também no
    // PATCH manual. Vale para o par EFETIVO: trocar só o modelo não pode deixar um nível que ele recusa.
    if (input.raciocinio !== undefined || input.model !== undefined) {
      await exigirRaciocinioValido({
        provider:
          ((data.provider as AiProviderName | undefined) ?? (current?.provider as AiProviderName | undefined)) ?? 'openai',
        model: 'model' in data ? (data.model as string | null) : (current?.model ?? null),
        raciocinio: 'raciocinio' in data ? (data.raciocinio as string | null) : (current?.raciocinio ?? null),
        usaFerramentas: true,
        campo: 'raciocinio',
      });
    }

    if (input.temperature !== undefined) {
      if (input.temperature < 0 || input.temperature > 2) {
        throw new ValidationError('Temperatura deve estar entre 0 e 2');
      }
      data.temperature = input.temperature;
    }

    if (input.maxTokens !== undefined) {
      if (input.maxTokens < 64 || input.maxTokens > 32_000) {
        throw new ValidationError('maxTokens deve estar entre 64 e 32000');
      }
      data.maxTokens = input.maxTokens;
    }

    if (input.historyLimit !== undefined) {
      if (input.historyLimit < 0 || input.historyLimit > MAX_HISTORY) {
        throw new ValidationError(`historyLimit deve estar entre 0 e ${MAX_HISTORY}`);
      }
      data.historyLimit = input.historyLimit;
    }

    if (input.knowledgeBaseId !== undefined) {
      if (input.knowledgeBaseId) {
        const base = await prisma.knowledgeBase.findFirst({
          where: { id: input.knowledgeBaseId, accountId },
        });
        if (!base) throw new ValidationError('Base de conhecimento não encontrada nesta conta');
        data.knowledgeBaseId = base.id;
      } else {
        data.knowledgeBaseId = null;
      }
    }

    if (input.tools !== undefined) {
      const unknown = input.tools.filter((t) => !AVAILABLE_TOOLS[t]);
      if (unknown.length > 0) {
        throw new ValidationError(`Ferramenta desconhecida: ${unknown.join(', ')}`);
      }
      data.tools = input.tools;
    }

    if (input.subAgentIds !== undefined) {
      const ids = input.subAgentIds ?? [];
      if (ids.length > 0) {
        const encontrados = await prisma.aiAgent.findMany({
          where: { id: { in: ids }, accountId },
          select: { id: true },
        });
        if (encontrados.length !== ids.length) {
          throw new ValidationError('Algum agente especialista não existe nesta conta');
        }
        if (current && ids.includes(current.id)) {
          throw new ValidationError('Um agente não pode consultar a si mesmo');
        }
      }
      data.subAgentIds = ids;
    }

    if (input.httpTools !== undefined) {
      const lidas = lerHttpTools(input.httpTools);
      const bruto = Array.isArray(input.httpTools) ? input.httpTools : [];
      if (bruto.length !== lidas.length) {
        throw new ValidationError(
          'Toda ferramenta precisa de nome (minúsculas, sem espaço), endereço e "quando usar"'
        );
      }
      // Nome colidindo com ferramenta de sistema silenciaria a do agente ou a
      // do sistema, dependendo da ordem — e qual das duas rodou não apareceria
      // em lugar nenhum.
      const reservados = Object.keys(AVAILABLE_TOOLS).concat(FERRAMENTA_CONSULTA);
      const colisao = lidas.find((t) => reservados.includes(t.nome));
      if (colisao) {
        throw new ValidationError(`"${colisao.nome}" é nome de ferramenta do sistema`);
      }
      const nomes = lidas.map((t) => t.nome);
      if (new Set(nomes).size !== nomes.length) {
        throw new ValidationError('Há duas ferramentas com o mesmo nome');
      }
      data.httpTools = lidas as unknown as object;
    }

    // CAMPOS DE MEMÓRIA DECLARADOS.
    //
    // Validação estrita aqui (e tolerante na leitura do agente gravado): quem
    // está cadastrando precisa saber POR QUE a chave foi recusada. Um campo
    // que some sem explicação vira memória que o admin jura ter configurado.
    if (input.memoryFields !== undefined) {
      const { campos, erros } = validarCamposDeMemoria(input.memoryFields);
      if (erros.length > 0) throw new ValidationError(erros.join(' '));
      data.memoryFields = campos as unknown as object;
    }

    if (input.agenda !== undefined) {
      const { agenda, erros } = validarAgendaDoAgente(input.agenda);
      if (erros.length > 0) throw new ValidationError(erros.join(' '));
      data.agenda = agenda ?? null;
    }

    if (input.outputSchema !== undefined) {
      if (input.outputSchema && typeof input.outputSchema !== 'object') {
        throw new ValidationError('outputSchema precisa ser um objeto JSON Schema');
      }
      data.outputSchema = input.outputSchema ?? null;
    }

    if (input.active !== undefined) data.active = input.active;

    return data;
  }

  // ============================================
  // Execução
  // ============================================

  async run(input: RunAgentInput): Promise<RunAgentResult> {
    const controle: ControleDoTurno = { ofertaAntes: null };
    try {
      return await this.rodar(input, controle);
    } catch (err) {
      // Item 5: o turno caiu depois de consultar horários — nenhum texto saiu, então a lista consultada
      // não é a que o lead viu. Volta a de antes (também quando o erro vira transferência, logo abaixo).
      await this.desfazerOfertaDoTurno(controle);
      if (!input.tratarErroDeModelo) throw err;
      const motivo = classificarErroDeModelo(err);
      if (!motivo) throw err;
      return this.resultadoDeFalhaDeModelo(input, motivo, err);
    }
  }

  /**
   * O modelo do agente não respondeu por culpa DELE (descontinuado, parâmetro
   * recusado). Em vez de silêncio: rastro + aviso aos admins e um resultado
   * que manda o lead para a equipe — o fluxo envia a mensagem de transferência.
   */
  private async resultadoDeFalhaDeModelo(
    input: RunAgentInput,
    motivo: MotivoDeErroDeModelo,
    err: unknown
  ): Promise<RunAgentResult> {
    const erro = err instanceof Error ? err.message : String(err);
    const agent = await prisma.aiAgent
      .findFirst({ where: { id: input.agentId, accountId: input.accountId } })
      .catch(() => null);
    const provider = ((agent?.provider as AiProviderName | undefined) ?? 'openai') as AiProviderName;
    const model = agent?.model ?? '';
    try {
      const { registrarFalhaDeModelo } = await import('./modelos-alerta.service');
      await registrarFalhaDeModelo({
        accountId: input.accountId,
        agentId: input.agentId,
        agente: agent?.name ?? input.agentId,
        model: model || '(padrão do provedor)',
        motivo,
        erro,
        conversationId: input.conversationId,
        // Simulador e modo sombra não são lead de verdade: rastro sim, push não.
        avisar: input.shadow !== true,
      });
    } catch (e) {
      logger.error('[ai-agent] não foi possível registrar a falha do modelo', {
        error: e instanceof Error ? e.message : String(e),
      });
    }
    return {
      text: '',
      efeitos: {},
      structured: { rota: 'humano', transferir_para_humano: true, mensagem_de_resposta: '' },
      checagemDeSaida: null,
      toolCalls: [],
      execucoesDeFerramentas: [],
      hits: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        usdEstimate: 0,
        priced: true,
        entrada: 0,
        entradaCache: 0,
        saida: 0,
        custo: { entrada: 0, entradaCache: 0, saida: 0, total: 0 },
      },
      model,
      provider,
      attempts: 0,
      rota: 'humano',
      motivoTransferencia: motivo,
      erroDoModelo: erro.slice(0, 300),
    };
  }

  private async rodar(input: RunAgentInput, controle: ControleDoTurno): Promise<RunAgentResult> {
    const prazoEm = input.prazoEm ?? Date.now() + PRAZO_DO_TURNO_MS;
    const prazoEstourou = () => Date.now() > prazoEm;

    const agent = await this.get(input.accountId, input.agentId);
    if (!agent.active) {
      throw new AppError(`O agente "${agent.name}" está desativado.`, 409);
    }

    const userMessage = input.userMessage?.trim();
    if (!userMessage) throw new ValidationError('Mensagem vazia');

    // RAG: busca com a mensagem do lead. Falha na busca não derruba o
    // atendimento — o agente responde sem a base e o motivo fica no log.
    let hits: SearchHit[] = [];
    // Zero trechos tem DOIS motivos, e o agente precisa dizer coisas diferentes:
    // "não achei nada sobre isso" ≠ "não consegui consultar agora". Tratar os
    // dois como silêncio é o que deixava a IA improvisar preço.
    let motivoSemTrechos: MotivoSemTrechos = 'nada_relevante';
    let overview: BaseOverview | null = null;
    if (agent.knowledgeBaseId) {
      try {
        // O mapa da base (contexto + índice) vem junto da busca: os dois saem
        // do mesmo cache, então isto não é uma ida a mais ao banco.
        [hits, overview] = await Promise.all([
          search(input.accountId, agent.knowledgeBaseId, userMessage),
          loadOverview(input.accountId, agent.knowledgeBaseId),
        ]);
      } catch (err) {
        motivoSemTrechos = 'busca_indisponivel';
        logger.warn('[ai-agent] busca na base de conhecimento falhou; seguindo sem RAG', {
          agentId: agent.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // O histórico vem ANTES do prompt: é ele que produz o resumo do trecho que
    // saiu da janela, e o resumo entra no prompt.
    const historico = await this.loadHistory(
      input.accountId,
      input.conversationId,
      agent.historyLimit,
      agent,
      input.preloadedHistory
    );

    // Os campos que o admin declarou pra ESTE agente. Lidos uma vez: valem no
    // prompt (a ficha, com os buracos) e na forma da ferramenta (o enum).
    const camposDeMemoria = lerCamposDeMemoria(agent.memoryFields);

    // MEMÓRIA É NATIVA: `lembrar` vai SEMPRE ao modelo, esteja ou não na lista
    // de ferramentas do agente. Anotar o que o lead disse não é opcional num
    // atendimento — e "declarei os campos mas esqueci de ligar a ferramenta"
    // era um estado silencioso em que nada se gravava.
    const toolNames = Array.from(
      new Set(['lembrar', ...(Array.isArray(agent.tools) ? (agent.tools as string[]) : [])])
    );
    const temFerramentaLembrar = true;

    // Memória vencida não entra no prompt. Fica no banco: `lembrar` gravando o
    // mesmo campo renova, e o valor antigo segue auditável.
    const memory = semExpiradas(input.memory);

    // ETAPAS REAIS DO FUNIL. O schema do agente carregava seis slugs fixos que
    // não existiam em conta nenhuma: o modelo devolvia "agendado", o fluxo
    // criava uma etiqueta nova com esse nome, e o kanban de verdade ficava
    // intocado. A verdade é o cadastro da conta — o enum e o prompt saem dele.
    const schemaBruto = agent.outputSchema as Record<string, unknown> | null;
    const etapas = schemaTemEtapa(schemaBruto) ? await carregarEtapasDoFunil(input.accountId) : [];
    const schema = aplicarEtapasNoSchema(schemaBruto, etapas);

    // QUE DIA É HOJE. O agente não sabia: "amanhã", "sexta" e "semana que vem"
    // não tinham referência — e com agenda isso vira reunião no dia errado.
    // O fuso é o da conta, que é o que o lead e a profissional vivem.
    const timezone = await this.timezoneDaConta(input.accountId);
    const agora = agoraPorExtenso(new Date(), timezone);

    // CONTEXTO DO DISPARO (ETAPA D): se a conversa nasceu de um disparo, o
    // agente precisa saber o que foi mandado e quando — senão trata "sim,
    // quero" como se fosse a primeira frase da história. Best-effort: nunca
    // trava o atendimento.
    let contextoDoDisparo: string | null = null;
    if (input.conversationId) {
      try {
        contextoDoDisparo = await contextoDoDisparoParaAgente(input.conversationId);
      } catch (err) {
        logger.warn('[ai-agent] contexto do disparo indisponível; seguindo sem', {
          conversationId: input.conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // A AGENDA COMO HABILIDADE: ligada, as seis ferramentas entram sozinhas —
    // não passam pela whitelist `tools`, porque não são opcionais uma a uma.
    const agenda = lerAgendaDoAgente(agent.agenda);
    let ferramentasDeAgenda: ChatToolDef[] = [];
    let catalogoDeAgenda: CatalogoDoAgente | null = null;
    // O ESTADO DA AGENDA (E2.1): oferta, reserva pendente, consulta marcada e
    // valor já dito, calculados pelo CÓDIGO a cada turno e entregues como bloco
    // <estado> DEPOIS do histórico. O histórico só leva as falas — sem isto o
    // "o segundo" do lead virava id inventado, e o "confirmo" de quem já
    // estava marcado virava segunda marcação. Best-effort: falhar numa leitura
    // não derruba o atendimento (a linha sai como "nenhum").
    let estadoDaAgenda: string | null = null;
    // E3.2 — o que a conversa já tinha ANTES do turno: o verificador de efeito
    // deixa passar a frase que só repete reserva/agendamento que existe.
    let haReservaPendente = false;
    let reservaPendenteInicio: Date | null = null;
    let haAgendamentoMarcado = false;
    // E4.4 — a fase que o código calculou (alimenta o <fase_ativa> quando a opção está ligada).
    let faseDaConversa: FaseDaConversa | null = null;
    // Item 5 (spec 16/12): a oferta de ANTES do turno. Só fica definida quando a leitura deu certo — sem
    // ela não há como devolver a anterior, e aí o fim do turno não mexe na oferta.
    let ofertaAntesDoTurno: OfertaAntesDoTurno | null = null;
    if (agenda) {
      try {
        const def = await definicoesDasFerramentasDeAgenda(input.accountId, agenda);
        ferramentasDeAgenda = def.tools;
        catalogoDeAgenda = def.catalogo;
      } catch (err) {
        logger.warn('[ai-agent] não foi possível montar as ferramentas de agenda; seguindo sem', {
          agentId: agent.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (ferramentasDeAgenda.length > 0) {
        const tzDaAgenda = catalogoDeAgenda?.timezone ?? timezone;
        const lugar: LugarDaOferta = {
          accountId: input.accountId,
          conversationId: input.conversationId ?? null,
          chaveDeSombra: input.chaveDeSombra ?? null,
          shadow: input.shadow === true,
        };
        const temOndeLer = Boolean(input.conversationId || input.chaveDeSombra);
        const avisar = (o: string, err: unknown) =>
          logger.warn(`[ai-agent] não foi possível ler ${o} da conversa; seguindo sem`, {
            conversationId: input.conversationId,
            error: err instanceof Error ? err.message : String(err),
          });
        let pendente: Awaited<ReturnType<typeof agendaService.reservaPendente>> = null;
        let marcadas: Awaited<ReturnType<typeof agendaService.consultasMarcadas>> = [];
        let ofertaGuardada: Awaited<ReturnType<typeof agendaService.ofertaDaConversa>> = null;
        if (temOndeLer) {
          try {
            pendente = await agendaService.reservaPendente(lugar);
          } catch (err) {
            avisar('a reserva pendente', err);
          }
          try {
            marcadas = await agendaService.consultasMarcadas(lugar);
          } catch (err) {
            avisar('as consultas marcadas', err);
          }
          try {
            ofertaGuardada = await agendaService.ofertaDaConversa(lugar);
            ofertaAntesDoTurno = { lugar, tz: tzDaAgenda, oferta: ofertaGuardada };
          } catch (err) {
            avisar('a oferta de horários', err);
          }
        }
        haReservaPendente = !!pendente;
        reservaPendenteInicio = pendente?.inicio ?? null;
        haAgendamentoMarcado = marcadas.length > 0;
        // O valor do serviço reservado já foi dito? Só tem o que conferir com reserva de serviço com preço.
        let valorJaInformado: 'sim' | 'não' | 'não se aplica' = 'não se aplica';
        const valorDoServico = pendente
          ? (catalogoDeAgenda?.servicos.find((sv) => sv.id === pendente!.produtoId)?.valorPadrao ?? 0)
          : 0;
        if (pendente && valorDoServico > 0) {
          try {
            valorJaInformado = (await agendaService.valorJaDito({ ...lugar, pendente, valor: valorDoServico }))
              ? 'sim'
              : 'não';
          } catch (err) {
            avisar('o valor já informado', err);
            valorJaInformado = 'não';
          }
        }
        const agoraDoEstado = new Date();
        const ofertaLida = lerOferta(ofertaGuardada, agoraDoEstado);
        faseDaConversa = faseDoEstado({ oferta: ofertaLida, pendente, marcadas });
        estadoDaAgenda = formatarEstado({
          tz: tzDaAgenda,
          agora: agoraDoEstado,
          oferta: ofertaLida,
          pendente,
          marcadas,
          valorJaInformado,
        });
      }
    }

    const porEtapa = this.blocosPorEtapa(agent, faseDaConversa);
    const { fixo: system, dinamico: blocoDinamico } = this.montarBlocosDoSystem({
      agent,
      faseAtiva: porEtapa.faseAtiva,
      lembrete: porEtapa.lembrete,
      agora,
      hits,
      camposDeMemoria,
      temFerramentaLembrar,
      motivoSemTrechos,
      overview,
      etapas,
      contato: input.contato,
      contextoDoDisparo,
      variables: input.variables,
      memory,
      // Só o que é de todos, mais o que é privado DESTE agente. O rascunho de
      // trabalho dos outros não entra — é ruído que custa token e confunde.
      session: escoparSessao(input.session, agent.id),
      // Resumo passado de fora (delegação) tem precedência; senão o que o
      // próprio agente calculou ao carregar o histórico.
      historySummary: input.historySummary ?? historico.summary,
    });

    const messages: ChatMessage[] = [
      ...historico.messages,
      { role: 'user', content: userMessage },
      // O <estado> da agenda vai no FIM, depois do histórico e da fala do lead:
      // o prompt fixo (prefixo do cache) não muda entre turnos, e o dado novo
      // fica onde o modelo olha para responder.
      // E4.3: o bloco dinâmico (data/hora, quem é a pessoa, memória, resumo, trechos
      // da base) fica depois do histórico e antes do <estado>, que é o último.
      ...(blocoDinamico ? [{ role: 'system' as const, content: blocoDinamico }] : []),
      ...(estadoDaAgenda ? [{ role: 'system' as const, content: estadoDaAgenda }] : []),
    ];

    const tools: ChatToolDef[] = toolNames
      .filter((n) => AVAILABLE_TOOLS[n])
      // `lembrar` deixa de ser definição estática quando o agente declara
      // campos: aí `campo` é enum e a descrição lista chave por chave. Sem
      // campos declarados vale a definição do catálogo, campo livre — que é o
      // que roda em produção hoje.
      .map((n) =>
        n === 'lembrar' && camposDeMemoria.length > 0
          ? definicaoDoLembrarDeclarado(camposDeMemoria)
          : AVAILABLE_TOOLS[n].definition
      );

    // DELEGAÇÃO: o roster de especialistas vira uma ferramenta cujo enum são os
    // nomes deles. Construída aqui (e não no catálogo estático) porque depende
    // de QUAIS agentes este coordenador pode consultar.
    const depth = input.depth ?? 0;
    // SOMBRA: nada é enviado nem gravado, e a trava do valor da agenda
    // (`agenda.exigirReserva`) precisa saber o que o agente disse ao lead
    // depois de reservar. A fala do turno fica anotada no calendário em
    // memória da conversa — só a de quem fala com o lead (depth 0), e só se a
    // conversa já reservou algo (senão `registrarFala` não guarda nada).
    const anotarFalaEmSombra = (fala: string): void => {
      if (input.shadow !== true || depth !== 0) return;
      const chave = input.chaveDeSombra ?? input.conversationId;
      if (chave) calendarioSombra.registrarFala(chave, fala);
    };
    const subIds = Array.isArray(agent.subAgentIds) ? (agent.subAgentIds as string[]) : [];
    let especialistas: { id: string; name: string; description: string | null }[] = [];

    if (subIds.length > 0 && depth < MAX_AGENT_DEPTH) {
      especialistas = await prisma.aiAgent.findMany({
        where: { id: { in: subIds }, accountId: input.accountId, active: true },
        select: { id: true, name: true, description: true },
      });
      if (especialistas.length > 0) {
        tools.push({
          name: FERRAMENTA_CONSULTA,
          description:
            'Consulta um especialista quando a pergunta sai do seu escopo. Ele responde ' +
            'só a você — o lead não vê. Use a resposta para compor a SUA resposta.\n' +
            especialistas.map((e) => `- ${e.name}: ${e.description ?? 'sem descrição'}`).join('\n'),
          parameters: {
            type: 'object',
            properties: {
              especialista: { type: 'string', enum: especialistas.map((e) => e.name) },
              pergunta: {
                type: 'string',
                description: 'O que você precisa saber, com o contexto necessário.',
              },
            },
            required: ['especialista', 'pergunta'],
          },
        });
      }
    }

    // Item 5: sem agenda própria, o coordenador ainda muda a oferta da conversa pela consulta de um
    // especialista (que roda com a mesma conversa). Quem fecha o turno é sempre quem fala com o lead.
    if (depth === 0 && !ofertaAntesDoTurno && especialistas.length > 0 && (input.conversationId || input.chaveDeSombra)) {
      const lugar: LugarDaOferta = {
        accountId: input.accountId,
        conversationId: input.conversationId ?? null,
        chaveDeSombra: input.chaveDeSombra ?? null,
        shadow: input.shadow === true,
      };
      try {
        ofertaAntesDoTurno = { lugar, tz: timezone, oferta: await agendaService.ofertaDaConversa(lugar) };
      } catch (err) {
        logger.warn('[ai-agent] não foi possível ler a oferta de horários da conversa; o turno não mexe nela', {
          conversationId: input.conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (depth === 0) controle.ofertaAntes = ofertaAntesDoTurno;

    // FERRAMENTAS HTTP DO PRÓPRIO AGENTE.
    //
    // É o que fecha a distância pro n8n: em vez de 400 integrações, uma
    // ferramenta que o admin descreve. Entram junto das de sistema, e o modelo
    // escolhe entre todas pela descrição — por isso o campo "quando usar" é o
    // que decide se ela é chamada.
    const httpTools: HttpToolConfig[] = lerHttpTools(agent.httpTools);
    for (const t of httpTools) tools.push(definicaoDaHttpTool(t));
    tools.push(...ferramentasDeAgenda);
    // E5.3: `ferramentas.<nome>.complemento` do spec entra na descrição enviada ao modelo.
    const toolsParaOModelo = aplicarComplementos(tools, agent.spec);

    const usageTotal: ChatUsage = usageVazio();
    const allToolCalls: ChatToolCall[] = [];
    const execucoes: ExecucaoDeFerramenta[] = [];
    const efeitos: Record<string, unknown> = {};

    const callModel = async (opts: { semFerramentas?: boolean; forcarFerramenta?: string } = {}) => {
      const res = await chat({
        accountId: input.accountId,
        provider: agent.provider as AiProviderName,
        model: agent.model ?? undefined,
        system,
        messages,
        tools: toolsParaOModelo.length > 0 ? toolsParaOModelo : undefined,
        toolChoice: opts.semFerramentas ? 'none' : opts.forcarFerramenta ? { nome: opts.forcarFerramenta } : undefined,
        jsonSchema: schema ? { name: 'resposta_do_agente', schema } : undefined,
        temperature: Number(agent.temperature),
        maxTokens: agent.maxTokens,
        reasoningEffort: (agent.raciocinio as ReasoningEffort | null) ?? null,
        verbosity: lerVerbosidadeDoSpec(agent.spec),
      });
      somarUsage(usageTotal, res.usage);
      return res;
    };

    // Uma chamada de ferramenta → o texto que o modelo recebe de volta. Toda
    // falha vira frase: o modelo lê o erro e decide (tentar de novo, pedir um
    // instante) — nunca uma exceção no meio do atendimento.
    const executarChamada = async (call: ChatToolCall): Promise<string> => {
      // E6.5: injeção de erro do simulador (só em sombra).
      if (input.shadow === true && input.resultadosForcados?.has(call.name)) {
        const forcado = input.resultadosForcados.get(call.name) as string;
        input.resultadosForcados.delete(call.name);
        return forcado;
      }
      if (call.name === FERRAMENTA_CONSULTA) {
        return this.consultarEspecialista(input.accountId, especialistas, call.arguments, {
          conversationId: input.conversationId,
          contactId: input.contactId,
          memory,
          session: input.session,
          contato: input.contato,
          historySummary: input.historySummary ?? historico.summary,
          // O mesmo histórico que este agente está usando. São 3 consultas
          // a menos por consulta, e os dois passam a ler exatamente a
          // mesma conversa — sem a janela entre as duas leituras.
          history: historico.messages,
          depth: depth + 1,
          // Em sombra o especialista também finge: sem isto ele reservava e
          // agendava DE VERDADE durante a simulação do coordenador.
          shadow: input.shadow === true,
          chaveDeSombra: input.chaveDeSombra ?? null,
          prazoEm,
        });
      }

      // Ferramenta do próprio agente vem antes da whitelist de sistema: o
      // admin nomeia as dele, e um nome que colida com `lembrar` seria
      // confuso — a validação no create/update impede isso.
      const propria = httpTools.find((t) => t.nome === call.name);
      if (propria) return executarHttpTool(propria, call.arguments);

      // AGENDA. Só existe se a habilidade está ligada — e a resposta é
      // sempre uma frase, inclusive nas recusas, porque é o que o modelo
      // vai repassar ao lead.
      if (agenda && catalogoDeAgenda && ehFerramentaDeAgenda(call.name)) {
        try {
          return await executarFerramentaDeAgenda(
            call.name,
            call.arguments,
            {
              accountId: input.accountId,
              contactId: input.contactId ?? null,
              conversationId: input.conversationId ?? null,
              shadow: input.shadow === true,
              chaveDeSombra: input.chaveDeSombra ?? null,
              efeitos,
            },
            agenda,
            catalogoDeAgenda
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn('[ai-agent] ferramenta de agenda falhou', { agentId: agent.id, tool: call.name, error: msg });
          return `Não consegui agora (${msg}). Não diga ao lead que está feito; peça um instante e tente de novo.`;
        }
      }

      const tool = AVAILABLE_TOOLS[call.name];
      if (!tool) return `Ferramenta "${call.name}" não está disponível.`;
      try {
        return await tool.execute(call.arguments, {
          accountId: input.accountId,
          agent,
          contactId: input.contactId,
          // Campo de escopo `sessao` grava na CONVERSA — sem o id dela a
          // ferramenta não teria onde pôr.
          conversationId: input.conversationId,
          camposDeMemoria,
          chaveDeSombra: input.shadow === true && !input.contactId ? (input.chaveDeSombra ?? null) : null,
        });
      } catch (err) {
        return `Erro ao executar: ${err instanceof Error ? err.message : String(err)}`;
      }
    };

    // O que CONTA no teto. Ver TETO_DE_FERRAMENTAS.
    const consultasVistas = new Set<string>();
    const contaNoTeto = (call: ChatToolCall): boolean => {
      if (call.name === 'lembrar') return false;
      if (call.name === 'consultar_horarios') {
        const args = call.arguments ?? {};
        const assinatura = JSON.stringify(args, Object.keys(args).sort());
        if (!consultasVistas.has(assinatura)) {
          consultasVistas.add(assinatura);
          return false;
        }
      }
      return true;
    };

    let contadas = 0;

    // As rodadas de ferramenta, a partir de uma resposta do modelo. Função porque o
    // verificador (E3.2) refaz o turno COM ferramentas: o modelo pode precisar
    // chamar `agendar`, e o teto de chamadas vale pelo turno inteiro.
    const laco = async (inicial: Awaited<ReturnType<typeof callModel>>) => {
      let res = inicial;

      // Rodadas de ferramenta, com teto: um agente que insiste em chamar a mesma
      // ferramenta trava a conversa em vez de responder.
      for (let round = 0; res.toolCalls.length > 0; round++) {
        const semPrazo = prazoEstourou();
        if (round >= MAX_TOOL_ROUNDS || contadas >= TETO_DE_FERRAMENTAS || semPrazo) {
          // Teto (ou prazo). As chamadas pendentes recebem o aviso no lugar do
          // resultado e a rodada final vai SEM ferramentas — senão o modelo
          // devolvia outra chamada e o lead recebia texto vazio.
          logger.warn(
            semPrazo
              ? '[ai-agent] prazo do turno estourou; pedindo resposta final'
              : '[ai-agent] teto de ferramentas atingido; pedindo resposta final',
            {
              agentId: agent.id,
              contadas,
              rodadas: round,
              pendentes: res.toolCalls.map((c) => c.name),
            }
          );
          messages.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls, estado: res.estado });
          for (const call of res.toolCalls) {
            messages.push({ role: 'tool', content: semPrazo ? AVISO_DE_PRAZO : AVISO_DE_TETO, toolCallId: call.id });
          }
          res = await callModel({ semFerramentas: true });
          break;
        }

        messages.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls, estado: res.estado });

        for (const call of res.toolCalls) {
          // O prazo acabou no meio da rodada (uma ferramenta lenta): as que
          // faltam NÃO começam — iniciar agora é o que gerava o turno órfão.
          if (prazoEstourou()) {
            messages.push({ role: 'tool', content: AVISO_DE_PRAZO, toolCallId: call.id });
            continue;
          }
          allToolCalls.push(call);
          const saida = await executarChamada(call);
          execucoes.push({ id: call.id, nome: call.name, argumentos: call.arguments ?? {}, resultado: saida });
          messages.push({ role: 'tool', content: saida, toolCallId: call.id });
          if (contaNoTeto(call)) contadas++;
        }

        // O prazo acabou durante a rodada: esta ida ao modelo já é a final, sem ferramentas.
        res = await callModel({ semFerramentas: prazoEstourou() });
      }
      return res;
    };

    let res = await laco(await callModel());

    // VERIFICADOR DE SAÍDA (E3.2–E3.4; `regras.nuncaDizer` desde 02/12). O que o
    // agente escreveu é conferido por código ANTES de ir ao lead — as regras
    // estão em `ai/checagem-de-saida.ts` (efeito anunciado sem ferramenta com
    // sucesso, termo vetado, valor fora do permitido, mensagem de transferência,
    // e a decisão `humano` sem motivo). Só de quem fala com o lead (depth 0): o
    // especialista responde ao coordenador, e é a resposta do coordenador que é conferida.
    //
    // UMA regeneração por turno, somando todas as regras. Se há regra de efeito
    // entre as que falharam, o turno é refeito COM ferramentas (o modelo pode
    // precisar chamar `agendar`); senão a ida é sem ferramentas, só reescrita —
    // e com schema a reescrita troca SÓ `mensagem_de_resposta` (rota, etapa e
    // resumo ficam os da primeira resposta), salvo a devolução de
    // `humano_sem_motivo`, que pede o JSON inteiro (o modelo pode mudar de rota).
    // Na segunda falha o código corrige sozinho: ver `tratarSegundaFalha`.
    const regrasDeSaida = depth === 0 ? lerRegrasDeSaida(agent.spec) : { nuncaDizer: [] };
    const temSpec = depth === 0 && !!agent.spec && typeof agent.spec === 'object' && !Array.isArray(agent.spec);
    const pedeMotivo = depth === 0 && !!schema && schemaPedeMotivoDeTransferencia(schema);
    const mensagemFixa = mensagemDeTransferenciaDoSpec(agent.spec);
    const verificador: RegistroDoVerificador[] = [];

    const contextoDaFala = (rota: string | null): ContextoDaFala => ({
      rota,
      // Com especialista consultado no turno, o que ele fez na agenda não aparece
      // aqui (só a fala dele volta ao coordenador): a regra de efeito não se aplica.
      agendaLigada: depth === 0 && !!agenda && !allToolCalls.some((c) => c.name === FERRAMENTA_CONSULTA),
      efeitos: efeitosDoTurno(execucoes, efeitos, {
        reservaPendente: haReservaPendente,
        agendamentoExistente: haAgendamentoMarcado,
      }),
      valoresPermitidos: temSpec
        ? valoresPermitidosDoAgente(agent.spec, {
            catalogo: (catalogoDeAgenda?.servicos ?? []).map((sv) => sv.valorPadrao ?? 0),
            // O que o lead disse e o que as ferramentas devolveram neste turno: ecoar não é inventar.
            // Inclui o prompt de sistema (roteiro, sobre, políticas e os trechos da base já
            // injetados nele): valor que a plataforma deu ao agente não é valor inventado.
            texto: [userMessage, system, ...execucoes.map((x) => x.resultado)],
          })
        : null,
      verificarTransferencia: temSpec,
      // E3.5: de onde uma data pode vir — a plataforma e a conversa, nunca a cabeça do modelo.
      textosComDatas:
        depth === 0 && !!agenda
          ? [
              userMessage,
              agora,
              // "amanhã" é conta de calendário que o modelo faz bem: hoje e amanhã valem.
              partesDoHorario(new Date(Date.now() + 24 * 60 * 60 * 1000), catalogoDeAgenda?.timezone ?? timezone).data,
              system,
              estadoDaAgenda ?? '',
              ...historico.messages.map((m) => (typeof m.content === 'string' ? m.content : '')),
              ...execucoes.map((x) => x.resultado),
              // PLT-05: "quinta" dito pelo lead (no turno ou antes) vale como a data que `quando` resolve.
              ...datasDitasPeloLead(
                [userMessage, ...historico.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : ''))],
                new Date(),
                catalogoDeAgenda?.timezone ?? timezone
              ),
            ]
          : null,
      // Correções 17/12 (item 3): sem fala do agente no histórico, esta é a primeira resposta da conversa.
      primeiraResposta:
        depth === 0 && !historico.messages.some((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim() !== ''),
    });

    const rotaDe = (e: Record<string, unknown> | null): string | null =>
      e && typeof e.rota === 'string' ? e.rota : e?.transferir_para_humano === true ? 'humano' : null;

    const avaliar = (fala: string | null, e: Record<string, unknown> | null) => {
      if (depth !== 0) return { achados: [] as Achado[], semMotivo: null as FalhaDeSaida | null };
      return {
        achados: fala ? verificarFala(fala, contextoDaFala(rotaDe(e)), regrasDeSaida) : [],
        semMotivo: pedeMotivo && e ? conferirDecisao(e) : null,
      };
    };
    type Avaliacao = ReturnType<typeof avaliar>;
    const quebrou = (a: Avaliacao): boolean => a.achados.length > 0 || a.semMotivo !== null;
    // Há o que pedir ao modelo? `nome_de_ferramenta` o código corrige sozinho (a frase sai).
    const pedeRefazer = (a: Avaliacao): boolean => a.achados.some((x) => !x.semRefazer) || a.semMotivo !== null;

    /**
     * A regeneração (uma por turno). Devolve o modelo para refazer e, se a
     * resposta nova é aproveitável, a nova saída; `null` = ficou a primeira.
     */
    const regenerar = async (
      av: Avaliacao,
      respostaAnterior: string
    ): Promise<{ res: Awaited<ReturnType<typeof callModel>>; estruturado: Record<string, unknown> | null; fala: string } | null> => {
      const comFerramentas = av.achados.some((a) => REGRAS_COM_FERRAMENTA.includes(a.regra));
      const inteira = comFerramentas || av.semMotivo !== null || !schema;
      // Retorno 15/12 (gpt-4.1, 8 de 54): o lead confirmou a reserva pendente, o modelo escreveu
      // "Marcado" sem chamar `agendar`, e o refazer só reescrevia "Posso marcar?" — laço. Com reserva
      // pendente de turno anterior, intenção de agendar e nada de agenda tentado neste turno, o
      // refazer roda com `agendar` OBRIGATÓRIO (tool_choice), e a devolução pede a ferramenta.
      // PLT-04: e só quando a ÚLTIMA fala do agente pediu a confirmação daquela reserva e o lead não pediu
      // outro dia/hora/período ("sim" a "quer ver outro dia?" ou "prefiro à tarde" não marcam a reserva antiga).
      const ultimaDoAgente = [...historico.messages]
        .reverse()
        .find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim())?.content as string | undefined;
      const forcarAgendar =
        av.achados.some((a) => a.regra === 'marcado_sem_agendar') &&
        haReservaPendente &&
        reservaPendenteInicio !== null &&
        toolsParaOModelo.some((t) => t.name === 'agendar') &&
        !allToolCalls.some((c) => c.name === 'agendar' || c.name === 'reservar') &&
        (estruturadoAtual?.intencao === undefined || estruturadoAtual?.intencao === 'agendar') &&
        ultimaFalaPediuConfirmacao(ultimaDoAgente) &&
        !leadPedeOutroHorario(userMessage, reservaPendenteInicio, new Date(), catalogoDeAgenda?.timezone ?? timezone);
      const devolucao = devolucaoJunta([
        ...av.achados
          .filter((a) => !a.semRefazer)
          .map((a) => (forcarAgendar && a.regra === 'marcado_sem_agendar' ? DEVOLUCAO_AGENDAR_CONFIRMADO : a.devolucao)),
        ...(av.semMotivo ? [av.semMotivo.devolucao] : []),
      ]);
      logger.warn('[verificador] resposta quebrou regra; refazendo o turno uma vez', {
        agentId: agent.id,
        conversationId: input.conversationId,
        regras: [...av.achados.map((a) => a.regra), ...(av.semMotivo ? ['humano_sem_motivo'] : [])],
        trechos: av.achados.map((a) => a.trecho),
        comFerramentas,
        forcarAgendar,
      });
      messages.push({ role: 'assistant', content: respostaAnterior });
      messages.push({ role: 'user', content: devolucao });
      try {
        let nova = await callModel({ semFerramentas: !comFerramentas, forcarFerramenta: forcarAgendar ? 'agendar' : undefined });
        if (comFerramentas) nova = await laco(nova);
        // PLT-03: a resposta refeita entra nas tentativas mesmo se for descartada (fora do schema, vazia).
        refeitaBruta = { texto: nova.text, ate: allToolCalls.length };
        if (!schema) {
          const t = nova.text.trim();
          return t ? { res: nova, estruturado: null, fala: nova.text } : null;
        }
        if (inteira) {
          const candidato = completarOmitidos(completarNulos(extractJson(nova.text), schema), schema);
          if (!candidato || typeof candidato !== 'object' || !validateAgainstSchema(candidato, schema).valid) return null;
          const c = candidato as Record<string, unknown>;
          return { res: nova, estruturado: c, fala: typeof c.mensagem_de_resposta === 'string' ? c.mensagem_de_resposta : '' };
        }
        const novaFala = (extractJson(nova.text) as Record<string, unknown> | null)?.mensagem_de_resposta;
        if (typeof novaFala !== 'string' || novaFala.trim() === '') return null;
        const candidato = { ...(estruturadoAtual ?? {}), mensagem_de_resposta: novaFala };
        if (!validateAgainstSchema(candidato, schema).valid) return null;
        return { res: nova, estruturado: candidato, fala: novaFala };
      } catch (err) {
        logger.warn('[verificador] o turno refeito falhou; vale o tratamento da segunda falha', {
          agentId: agent.id,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    };

    // PLT-03: onde terminam as chamadas da 1ª resposta e o que a refeita devolveu.
    let chamadasDaPrimeira = 0;
    let refeitaBruta: { texto: string; ate: number } | null = null;

    // O que o motor guarda do turno enquanto o verificador trabalha.
    let estruturadoAtual: Record<string, unknown> | null = null;
    let falaAtual: string | null = null;
    let motivoInternoDeTransferencia: typeof MOTIVO_INTERNO_VERIFICADOR | undefined;
    let checagemDeSaida: ChecagemDeSaida | null = null;
    let checagemDaDecisao: ChecagemDaDecisao | null = null;
    let textoFinal = res.text;
    let attempts = 1;

    if (schema) {
      let parsed = completarOmitidos(completarNulos(extractJson(res.text), schema), schema);
      let check = validateAgainstSchema(parsed, schema);

      // Autocorreção — equivale ao `Auto-fixing Output Parser` do n8n. Uma rodada
      // só: se o modelo erra o formato duas vezes, o problema é o schema ou o
      // prompt, e insistir só queima token.
      if (!check.valid) {
        attempts = 2;
        logger.warn('[ai-agent] saída fora do schema; tentando autocorreção', {
          agentId: agent.id,
          errors: check.errors.slice(0, 5),
        });
        messages.push({ role: 'assistant', content: res.text });
        messages.push({
          role: 'user',
          content:
            'Sua resposta anterior não seguiu o formato exigido:\n' +
            check.errors.map((e) => `- ${e}`).join('\n') +
            '\n\nResponda de novo APENAS com o JSON válido, sem texto ao redor.',
        });
        res = await callModel();
        parsed = completarOmitidos(completarNulos(extractJson(res.text), schema), schema);
        check = validateAgainstSchema(parsed, schema);
      }

      if (!check.valid) {
        throw new AppError(
          `O agente "${agent.name}" não devolveu a saída no formato esperado: ${check.errors.join('; ')}`,
          502
        );
      }

      // O que vai ao lead é `mensagem_de_resposta` (a mesma leitura do bloco
      // "Atender com IA"); sem esse campo, o texto inteiro.
      estruturadoAtual = parsed as Record<string, unknown>;
      textoFinal = res.text;
      falaAtual = typeof estruturadoAtual.mensagem_de_resposta === 'string' ? estruturadoAtual.mensagem_de_resposta : null;
    } else {
      falaAtual = res.text;
    }

    const falaOriginal = falaAtual;
    const original = {
      rota: typeof estruturadoAtual?.rota === 'string' ? estruturadoAtual.rota : null,
      motivo_transferencia:
        typeof estruturadoAtual?.motivo_transferencia === 'string' ? estruturadoAtual.motivo_transferencia : null,
    };
    chamadasDaPrimeira = allToolCalls.length;
    const primeira = avaliar(falaAtual, estruturadoAtual);
    let avaliacao = primeira;
    let refeitaAproveitada = false;
    let falaDaRefeita: string | null = null;

    if (pedeRefazer(primeira)) {
      if (prazoEstourou()) {
        // Depois do prazo, a única ida ao modelo permitida já foi feita (a final,
        // sem ferramentas): mais uma estouraria o tempo do nó do fluxo.
        logger.warn('[verificador] resposta quebrou regra, mas o prazo do turno acabou; sem refazer', {
          agentId: agent.id,
          regras: primeira.achados.map((a) => a.regra),
        });
      } else {
        const nova = await regenerar(primeira, schema ? textoFinal : (falaAtual ?? ''));
        if (nova) {
          refeitaAproveitada = true;
          res = nova.res;
          if (schema && nova.estruturado) {
            estruturadoAtual = nova.estruturado;
            textoFinal = JSON.stringify(nova.estruturado);
          }
          falaAtual = nova.fala;
          falaDaRefeita = nova.fala;
          avaliacao = avaliar(falaAtual, estruturadoAtual);
          // O que foi quebrado na primeira e corrigido na segunda fica registrado como `refez`.
          for (const a of primeira.achados) {
            if (a.semRefazer) continue;
            if (!avaliacao.achados.some((b) => b.regra === a.regra)) verificador.push({ regra: a.regra, trecho: a.trecho, acao: 'refez' });
          }
          if (primeira.semMotivo && !avaliacao.semMotivo) {
            verificador.push({ regra: 'humano_sem_motivo', trecho: 'rota humano sem motivo_transferencia', acao: 'refez' });
          }
        }
      }
    }

    // SEGUNDA FALHA: o que ainda está quebrado é tratado por código, sem outra ida ao modelo.
    if (quebrou(avaliacao)) {
      // `ia_nao_declarada` é tratada à parte, no fim: o código põe a apresentação na frente da fala final.
      const iaNaoDeclarada = avaliacao.achados.find((a) => a.regra === 'ia_nao_declarada');
      const restantes = avaliacao.achados.filter((a) => a.regra !== 'ia_nao_declarada');
      const rotaHumana = rotaDe(estruturadoAtual) === 'humano';
      const motivoValido = typeof estruturadoAtual?.motivo_transferencia === 'string' && !!estruturadoAtual.motivo_transferencia;
      let fala = falaAtual ?? '';
      let acao: RegistroDoVerificador['acao'] | null = null;
      let transferir = false;

      if (restantes.some((a) => REGRAS_COM_FERRAMENTA.includes(a.regra))) {
        // O lead não pode receber "marcado" sem a ferramenta, nem promessa que ninguém cumpre,
        // nem data que a agenda não deu: a mensagem não sai (E3.5).
        transferir = true;
        acao = 'transferiu';
      } else if (restantes.some((a) => a.regra === 'transferencia_mal_formada')) {
        fala = mensagemFixa;
        acao = 'mensagem_fixa';
      } else if (restantes.length > 0) {
        const termos = restantes.flatMap((a) => a.termos ?? []);
        const permitidos = restantes.some((a) => a.regra === 'valor_nao_permitido')
          ? (contextoDaFala(rotaDe(estruturadoAtual)).valoresPermitidos ?? [])
          : null;
        const tiraNomes = restantes.some((a) => a.regra === 'nome_de_ferramenta');
        fala = removerFrases(
          fala,
          (f) =>
            fraseTemTermoVetado(f, termos) ||
            (permitidos !== null && valoresForaDaLista(f, permitidos).length > 0) ||
            (tiraNomes && fraseCitaFerramenta(f))
        );
        acao = 'frase_removida';
        if (!fala) {
          transferir = true;
          acao = 'transferiu';
        }
      }

      if (transferir) fala = mensagemFixa;
      // Correções 17/12 (item 3): a primeira resposta não se declarou nem depois de refeita — o código põe
      // "Aqui é <agente>, assistente virtual de <negócio>." na frente (também da mensagem fixa).
      let prefixou = false;
      if (iaNaoDeclarada && regrasDeSaida.declararIA && !falaDeclaraIA(fala)) {
        fala = `${prefixoDeIA(regrasDeSaida.declararIA)} ${fala}`.trim();
        prefixou = true;
        verificador.push({ regra: 'ia_nao_declarada', trecho: iaNaoDeclarada.trecho, acao: 'prefixou' });
        logger.warn('[verificador] primeira resposta sem se declarar IA nas duas tentativas; o código pôs a apresentação', {
          agentId: agent.id,
          conversationId: input.conversationId,
        });
      }
      if (acao) {
        for (const a of restantes) verificador.push({ regra: a.regra, trecho: a.trecho, acao });
        logger.warn('[verificador] segunda falha; o código corrigiu a resposta', {
          agentId: agent.id,
          conversationId: input.conversationId,
          acao,
          regras: restantes.map((a) => a.regra),
          trechos: restantes.map((a) => a.trecho),
        });
      }

      // Mensagem trocada: vale na saída estruturada e no texto.
      if (acao || prefixou) {
        if (estruturadoAtual) {
          estruturadoAtual = { ...estruturadoAtual, mensagem_de_resposta: fala };
        } else if (transferir) {
          estruturadoAtual = { mensagem_de_resposta: fala };
        }
        falaAtual = fala;
      }
      // A rota vira `humano` com o motivo interno — salvo quando o modelo já
      // tinha escolhido humano COM motivo (aí só a mensagem muda).
      if (transferir && !(rotaHumana && motivoValido)) {
        motivoInternoDeTransferencia = MOTIVO_INTERNO_VERIFICADOR;
        estruturadoAtual = {
          ...(estruturadoAtual ?? {}),
          rota: 'humano',
          transferir_para_humano: true,
          ...(pedeMotivo ? { motivo_transferencia: MOTIVO_INTERNO_VERIFICADOR } : {}),
        };
      } else if (transferir) {
        estruturadoAtual = { ...(estruturadoAtual ?? {}), transferir_para_humano: true };
      }
      if (schema || transferir) textoFinal = estruturadoAtual ? JSON.stringify(estruturadoAtual) : falaAtual ?? '';

      // humano_sem_motivo na segunda resposta: a decisão fica a do modelo (humano) com o motivo interno.
      if (avaliacao.semMotivo && !motivoInternoDeTransferencia) {
        motivoInternoDeTransferencia = MOTIVO_INTERNO_VERIFICADOR;
        verificador.push({ regra: 'humano_sem_motivo', trecho: 'rota humano sem motivo_transferencia', acao: 'transferiu' });
        logger.warn('[ai-agent] humano sem motivo nas duas respostas; transfere com motivo interno "verificador"', {
          agentId: agent.id,
        });
      }
    }

    // Registros de compatibilidade (o relatório do simulador e testes antigos leem estes dois).
    const termoNaPrimeira = primeira.achados.find((a) => a.regra === 'termo_vetado');
    if (termoNaPrimeira && falaOriginal) {
      checagemDeSaida = {
        regra: 'termo_vetado',
        termos: termoNaPrimeira.termos ?? [],
        resolveu: !avaliacao.achados.some((a) => a.regra === 'termo_vetado') && !verificador.some((v) => v.regra === 'termo_vetado' && v.acao !== 'refez'),
        respostaOriginal: falaOriginal,
      };
    }
    if (primeira.semMotivo) {
      const resolveu = !avaliacao.semMotivo;
      checagemDaDecisao = {
        regra: 'humano_sem_motivo',
        resolveu,
        motivoInterno: resolveu ? null : MOTIVO_INTERNO_VERIFICADOR,
        respostaOriginal: original,
      };
    }
    // PLT-03: as respostas do turno, em ordem, para provar caso a caso o que o verificador viu.
    let tentativas: TentativaDoVerificador[] | undefined;
    if (verificador.length > 0) {
      const chamadas = (de: number, ate: number) =>
        allToolCalls.slice(de, ate).map((c) => ({ nome: c.name, argumentos: c.arguments ?? {} }));
      const regrasDe = (a: Avaliacao) => [...a.achados.map((x) => x.regra), ...(a.semMotivo ? ['humano_sem_motivo' as const] : [])];
      tentativas = [{ texto: falaOriginal, toolCalls: chamadas(0, chamadasDaPrimeira), regras: regrasDe(primeira) }];
      if (refeitaBruta) {
        const r = refeitaBruta as { texto: string; ate: number };
        tentativas.push({
          texto: refeitaAproveitada ? falaDaRefeita : r.texto,
          toolCalls: chamadas(chamadasDaPrimeira, r.ate),
          regras: refeitaAproveitada ? regrasDe(avaliacao) : [],
          ...(refeitaAproveitada ? {} : { descartada: true as const }),
        });
      }
      const acaoFinal = verificador[verificador.length - 1]?.acao;
      if (acaoFinal === 'frase_removida' || acaoFinal === 'mensagem_fixa' || acaoFinal === 'prefixou') {
        tentativas.push({ texto: falaAtual, toolCalls: [], regras: [], porCodigo: true });
      }
      logger.info('[verificador] turno com regra quebrada', {
        agentId: agent.id,
        conversationId: input.conversationId,
        verificador,
        tentativas,
      });
    }

    anotarFalaEmSombra(falaAtual && falaAtual.trim() ? falaAtual : textoFinal);

    // Item 5 (spec 16/12): a oferta que fica é a que o lead VIU. A consulta deste turno (do agente ou de
    // um especialista) gravou a lista inteira, para `reservar(opcao=N)` valer no mesmo turno. Quem entrega
    // o texto fecha o turno: o bloco do fluxo, depois do envio (`adiarOferta`), ou aqui (simulador,
    // playground), com a fala final — a que o simulador mostra como resposta.
    let ofertaDoTurno: OfertaDoTurno | undefined;
    if (depth === 0 && ofertaAntesDoTurno) {
      try {
        const t = await this.ofertaGravadaNoTurno(ofertaAntesDoTurno);
        if (t && input.adiarOferta) ofertaDoTurno = t;
        else if (t) await agendaService.fecharOfertaDoTurno(t, falaAtual ?? (schema ? '' : textoFinal), 'consultada');
      } catch (err) {
        logger.warn('[ai-agent] não foi possível ajustar a oferta ao que o lead viu; fica a da consulta', {
          conversationId: input.conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      text: schema ? textoFinal : (falaAtual ?? ''),
      efeitos,
      structured: schema || estruturadoAtual ? estruturadoAtual : null,
      toolCalls: allToolCalls,
      execucoesDeFerramentas: execucoes,
      hits,
      usage: usageTotal,
      model: res.model,
      provider: res.provider,
      attempts,
      checagemDeSaida,
      estado: estadoDaAgenda,
      checagemDaDecisao,
      motivoInternoDeTransferencia,
      verificador,
      ...(tentativas ? { tentativas } : {}),
      ...(ofertaDoTurno ? { ofertaDoTurno } : {}),
    };
  }

  /**
   * Item 5 — a oferta que este turno gravou (consulta do agente ou de um especialista), ou `null` quando
   * a gravada é a mesma de antes (nenhuma consulta com resultado). Cada gravação tem o seu instante de
   * consulta: é por ele que se sabe se mudou.
   */
  private async ofertaGravadaNoTurno(antes: OfertaAntesDoTurno): Promise<OfertaDoTurno | null> {
    const agora = await agendaService.ofertaDaConversa(antes.lugar);
    if (!agora || agora.horarios.length === 0) return null;
    if (antes.oferta && agora.consultadoEm.getTime() === antes.oferta.consultadoEm.getTime()) return null;
    return { lugar: antes.lugar, tz: antes.tz, antes: antes.oferta, consultada: agora };
  }

  /** Item 5 — o turno caiu depois de consultar: volta a oferta de antes (troca condicional, best-effort). */
  private async desfazerOfertaDoTurno(controle: ControleDoTurno): Promise<void> {
    const antes = controle.ofertaAntes;
    if (!antes) return;
    try {
      const t = await this.ofertaGravadaNoTurno(antes);
      if (t) await agendaService.trocarOfertaSe({ lugar: t.lugar, esperado: t.consultada.consultadoEm, nova: t.antes });
    } catch (err) {
      logger.warn('[ai-agent] turno interrompido: não foi possível voltar a oferta de antes', {
        conversationId: antes.lugar.conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Roda um especialista a pedido do coordenador e devolve a resposta em texto.
   *
   * O especialista recebe a mesma memória e o mesmo histórico — ele precisa do
   * contexto pra responder direito. O que ele NÃO recebe é o direito de
   * delegar: `depth` já vem incrementado, e no próximo nível a ferramenta nem
   * é oferecida.
   */
  private async consultarEspecialista(
    accountId: string,
    disponiveis: { id: string; name: string }[],
    args: Record<string, unknown>,
    ctx: {
      conversationId?: string;
      contactId?: string | null;
      memory?: Record<string, unknown>;
      session?: Record<string, unknown>;
      contato?: ContatoResumo | null;
      historySummary?: string | null;
      /** O histórico que o coordenador já carregou. Evita a releitura. */
      history?: ChatMessage[];
      depth: number;
      /** Sombra: o especialista herda o modo e a chave do calendário fingido do coordenador. */
      shadow?: boolean;
      chaveDeSombra?: string | null;
      /** O prazo do turno do coordenador. */
      prazoEm?: number;
    }
  ): Promise<string> {
    const nome = typeof args.especialista === 'string' ? args.especialista : '';
    const pergunta = typeof args.pergunta === 'string' ? args.pergunta.trim() : '';

    const alvo = disponiveis.find((e) => e.name.toLowerCase() === nome.toLowerCase());
    if (!alvo) {
      return `Especialista "${nome}" não está disponível. Opções: ${disponiveis
        .map((e) => e.name)
        .join(', ')}.`;
    }
    if (!pergunta) return 'Informe a pergunta para o especialista.';

    try {
      const r = await this.run({
        accountId,
        agentId: alvo.id,
        userMessage: pergunta,
        conversationId: ctx.conversationId,
        contactId: ctx.contactId,
        memory: ctx.memory,
        session: ctx.session,
        contato: ctx.contato,
        // O resumo já calculado é repassado pra que o especialista não gaste
        // outra chamada resumindo a mesma conversa.
        historySummary: ctx.historySummary,
        // E o histórico junto: sem isto ele relê do banco a mesma conversa que
        // o coordenador acabou de ler.
        preloadedHistory: ctx.history,
        depth: ctx.depth,
        shadow: ctx.shadow === true,
        chaveDeSombra: ctx.chaveDeSombra ?? null,
        prazoEm: ctx.prazoEm,
      });
      logger.info('[ai-agent] especialista consultado', {
        especialista: alvo.name,
        custoUsd: r.usage.usdEstimate,
      });
      // Saída estruturada vira JSON legível; texto puro vai como está.
      return r.structured ? JSON.stringify(r.structured) : r.text;
    } catch (err) {
      // Especialista que falha não derruba o coordenador — ele segue com o que
      // tem e o motivo fica no log do passo.
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('[ai-agent] consulta ao especialista falhou', { especialista: alvo.name, error: msg });
      return `Não foi possível consultar ${alvo.name}: ${msg}`;
    }
  }

  /**
   * Fuso da conta — é nele que o lead e a profissional vivem. Falha ao ler não
   * derruba o atendimento: cai no fuso padrão e o motivo fica no log.
   */
  private async timezoneDaConta(accountId: string): Promise<string> {
    try {
      const conta = await prisma.account.findUnique({ where: { id: accountId }, select: { timezone: true } });
      return conta?.timezone?.trim() || 'America/Sao_Paulo';
    } catch (err) {
      logger.warn('[ai-agent] não foi possível ler o fuso da conta; usando o padrão', {
        accountId,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'America/Sao_Paulo';
    }
  }

  /**
   * Objeto em vez de posicionais: com o índice e o contexto do negócio seriam
   * oito argumentos em sequência, e trocar dois de lugar por engano passaria
   * pelo compilador — todos são string ou objeto.
   */
  /**
   * O system FIXO do agente (E4.3): o prompt provisionado, as etapas do funil,
   * o contexto do negócio (uma vez só — E4.2) e o índice da base. Nada que
   * mude por turno ou por pessoa: é o prefixo que o cache do provider reaproveita.
   * O que varia (data/hora, quem é a pessoa, memória, resumo, trechos, <estado>)
   * vai DEPOIS do histórico: `buildBlocoDinamico`.
   */
  /**
   * E4.4 + E4.3 (lembrete) — só com `agente.promptPorEtapa` no spec (e papel sdr
   * com agenda): o texto da fase ativa e o lembrete curto das regras. Desligado
   * (o padrão) ou spec ilegível: `null`/`null`, e o prompt é o de sempre.
   * Sem a fase calculada (agenda sem ferramentas neste turno) vale `descoberta`,
   * para o roteiro que saiu do prompt fixo não sumir.
   */
  private blocosPorEtapa(
    agent: AiAgent,
    fase: FaseDaConversa | null
  ): { faseAtiva: string | null; lembrete: string | null } {
    const bruto = agent.spec as { agente?: { promptPorEtapa?: unknown } } | null;
    if (!bruto || typeof bruto !== 'object' || bruto.agente?.promptPorEtapa !== true) {
      return { faseAtiva: null, lembrete: null };
    }
    try {
      const spec = validarSpec(bruto);
      if (!promptPorEtapaAtivo(spec)) return { faseAtiva: null, lembrete: null };
      return { faseAtiva: textoDaFaseAtiva(spec, fase ?? 'descoberta'), lembrete: lembreteDasRegras(spec) };
    } catch (err) {
      logger.warn('[ai-agent] promptPorEtapa ligado, mas o spec não validou; seguindo sem', {
        agentId: agent.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return { faseAtiva: null, lembrete: null };
    }
  }

  private montarBlocosDoSystem(p: {
    agent: AiAgent;
    /** E4.4: o bloco `<fase_ativa>` (null = opção desligada). */
    faseAtiva?: string | null;
    /** E4.3: lembrete curto das regras, no fim do bloco dinâmico (null = sem). */
    lembrete?: string | null;
    /** Data e hora de agora, por extenso, no fuso da conta. */
    agora?: string;
    hits: SearchHit[];
    /** Campos declarados deste agente. Vazio = prompt igual ao de antes. */
    camposDeMemoria?: CampoDeMemoria[];
    /**
     * `lembrar` está entre as ferramentas ENVIADAS ao provider nesta execução?
     * Campos declarados e ferramentas são telas diferentes: declarar campo e
     * não ter a ferramenta é um estado alcançável, e a ficha precisa saber.
     */
    temFerramentaLembrar?: boolean;
    /** Por que não vieram trechos. Só importa quando `hits` está vazio. */
    motivoSemTrechos?: MotivoSemTrechos;
    /** Mapa da base. Null quando o agente não tem base vinculada. */
    overview?: BaseOverview | null;
    /** Etapas reais do funil da conta. Vazio = o schema não pede etapa, ou a conta não tem. */
    etapas?: EtapaDoFunil[];
    /** Cadastro e histórico do contato — o bloco "QUEM É ESTA PESSOA". */
    contato?: ContatoResumo | null;
    /** A conversa nasceu de um disparo: o que foi mandado e quando (ETAPA D). */
    contextoDoDisparo?: string | null;
    variables?: Record<string, string>;
    memory?: Record<string, unknown>;
    session?: Record<string, unknown>;
    historySummary?: string | null;
  }): { fixo: string; dinamico: string } {
    const { agent, hits, variables, memory, session, historySummary } = p;
    const campos = p.camposDeMemoria ?? [];
    // O que a ficha já mostra não se repete nos blocos genéricos: o mesmo fato
    // duas vezes no prompt custa token e sugere ao modelo que são dois fatos.
    //
    // POR ESCOPO, e não um Set plano pros dois blocos: a ficha lê cada campo no
    // escopo em que foi declarado, então só ali ela consegue mostrar o valor.
    // Omitir `nome` do bloco da memória longa porque `nome` foi declarado como
    // `sessao` apagava do prompt um "João" que estava gravado no contato — a
    // ficha marcava "(ainda não sei)" e o agente perguntava o nome de quem já
    // conhecia.
    const naFichaPelaMemoria = chavesDeclaradas(campos, 'memoria');
    const naFichaPelaSessao = chavesDeclaradas(campos, 'sessao');
    let prompt = agent.systemPrompt;

    if (variables) {
      for (const [key, value] of Object.entries(variables)) {
        // Escapa a chave: nome de variável com regex dentro quebraria o replace.
        prompt = prompt.replace(
          new RegExp(`\\{\\{\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\}\\}`, 'g'),
          value
        );
      }
    }

    // FIXO: o que é igual em todo turno e conversa do agente. DINÂMICO: o que
    // muda por turno ou por pessoa, entregue depois do histórico (E4.3).
    const fixo: string[] = [prompt];
    const dinamico: string[] = [];
    const blocos = dinamico;

    // Data e hora de AGORA, antes de tudo que fala de tempo. Sem isto o modelo
    // chuta o ano do treinamento e "amanhã" vira qualquer dia.
    if (p.agora) {
      blocos.push(
        `AGORA\n\nHoje é ${p.agora}. Toda referência a dia ou hora ("amanhã", "sexta", ` +
          '"semana que vem") parte daqui. Nunca invente data: se precisar de horário, consulte a agenda.'
        // O estado da agenda (oferta, reserva, marcação) NÃO fica aqui: é o
        // bloco <estado>, depois do histórico (E2.1).
      );
    }

    // As etapas vêm logo depois do prompt: são instrução de FORMATO da saída
    // (o nome exato que o kanban reconhece), não contexto sobre o lead.
    const funil = formatEtapasDoFunil(p.etapas ?? []);
    if (funil) fixo.push(funil);

    // FOLLOW-UP (E4.2): a seção não vai mais no prompt de atendimento. No nó de
    // follow-up o objetivo do toque chega em `objetivo_do_passo`; é só então que
    // a instrução entra. Prompt antigo que ainda traz a seção (e já recebeu o
    // objetivo no lugar do placeholder) não duplica.
    const objetivoDoPasso = variables?.objetivo_do_passo?.trim();
    if (objetivoDoPasso && !prompt.includes(objetivoDoPasso)) {
      blocos.push('FOLLOW-UP\n\n' + FOLLOWUP_PROMPT_HINT.replace('{{objetivo_do_passo}}', objetivoDoPasso));
    }

    // A ordem é do mais específico pro mais genérico, porque é assim que o
    // modelo pondera: fato sobre ESTA pessoa vale mais que estado da conversa,
    // que vale mais que material do negócio.
    //
    // Quem é a pessoa vem ANTES do que anotamos sobre ela: cadastro e histórico
    // são o que o CRM sabe sem ninguém ter pedido — é o que faz o lead que
    // volta em março ser recebido como quem volta.
    const quem = formatContatoBlock(p.contato);
    if (quem) blocos.push(quem);

    // Logo depois de quem é a pessoa: POR QUE ela está falando com a gente.
    // A primeira mensagem dela é resposta a algo que nós mandamos.
    if (p.contextoDoDisparo && p.contextoDoDisparo.trim()) {
      blocos.push(
        'CONTEXTO DO DISPARO\n\n' +
          p.contextoDoDisparo.trim() +
          ' Responda como quem continua essa conversa — não se apresente do zero nem repita a oferta inteira.'
      );
    }

    const longo = formatMemoryBlock(
      memory,
      'O QUE SABEMOS SOBRE ESTA PESSOA (vale entre conversas)',
      'Não pergunte de novo o que já está aqui.',
      naFichaPelaMemoria
    );
    if (longo) blocos.push(longo);

    const curto = formatMemoryBlock(
      session,
      'ONDE ESTAMOS NESTA CONVERSA',
      'Continue de onde parou; não recomece o roteiro.',
      naFichaPelaSessao
    );
    if (curto) blocos.push(curto);

    // A FICHA — os campos declarados, INCLUSIVE os vazios.
    //
    // É o vazio que importa: os blocos acima só mostram o que já se sabe, então
    // o agente nunca enxerga o buraco. Aqui ele vê a lista inteira e sabe o que
    // ainda falta apurar. Sem campos declarados o bloco não existe, e o prompt
    // fica idêntico ao de antes.
    const ficha = formatFichaDeMemoria(
      campos,
      { memoria: memory, sessao: session },
      valorDaMemoria,
      // `lembrar` é nativa: vai sempre ao provider, então a ficha sempre pode
      // mandar registrar. O parâmetro segue existindo para quem montar o
      // prompt fora deste caminho.
      p.temFerramentaLembrar ?? true
    );
    if (ficha) blocos.push(ficha);

    if (historySummary && historySummary.trim()) {
      blocos.push(
        'RESUMO DO QUE JÁ FOI CONVERSADO ANTES DAS ÚLTIMAS MENSAGENS\n\n' +
          historySummary.trim()
      );
    }

    // MATERIAL DO NEGÓCIO, do mais estável ao mais volátil: quem somos →
    // o que sabemos → o que é relevante nesta mensagem. O índice precisa vir
    // ANTES dos trechos: é ele que diz ao agente que existe assunto além do
    // que a busca trouxe, e a instrução do bloco seguinte se refere a ele.
    if (p.overview) {
      // `negocio.sobre` UMA vez (E4.2): o prompt provisionado já traz a seção
      // SOBRE O NEGÓCIO com o mesmo texto que o provisionamento grava como
      // `businessContext`; repetir só gasta token e dobra o peso do texto.
      const ctxNegocio = p.overview.businessContext?.trim() ?? '';
      const jaNoPrompt = ctxNegocio !== '' && prompt.includes(ctxNegocio.slice(0, 120));
      const negocio = jaNoPrompt ? '' : formatBusinessContext(p.overview);
      if (negocio) fixo.push(negocio);

      const indice = formatBaseIndex(p.overview);
      if (indice) fixo.push(indice);
    }

    // Sem base vinculada não há bloco nenhum — nem o aviso de vazio, que só faz
    // sentido quando existe base para consultar.
    if (agent.knowledgeBaseId) {
      blocos.push(formatHitsForPrompt(hits, p.motivoSemTrechos ?? 'nada_relevante'));
    }

    // E4.4: a fase em que a conversa está; E4.3: o lembrete, por último.
    if (p.faseAtiva) blocos.push(p.faseAtiva);
    if (p.lembrete) blocos.push(p.lembrete);

    return { fixo: fixo.join('\n\n---\n\n'), dinamico: dinamico.join('\n\n---\n\n') };
  }

  /**
   * Histórico vem das `Message` que já existem — o chat do CRM É a memória.
   * Guardar uma cópia (como o `Postgres Chat Memory` do n8n faz) criaria duas
   * versões da mesma conversa, que divergem no primeiro erro de sincronia.
   */
  private async loadHistory(
    accountId: string,
    conversationId: string | undefined,
    limit: number,
    agent: AiAgent,
    preloaded?: ChatMessage[] | null
  ): Promise<{ messages: ChatMessage[]; summary: string | null }> {
    // Já veio pronto de quem chamou: nada a buscar. O resumo vem junto, pela
    // mesma via (`historySummary`), então não há o que recalcular aqui.
    //
    // Vem ANTES da checagem de conversa: a simulação em lote do provisionamento
    // roda o agente sem conversa nenhuma no banco, acumulando o histórico em
    // memória — e esse histórico precisa valer.
    if (preloaded) return { messages: preloaded, summary: null };

    if (!conversationId || limit <= 0) return { messages: [], summary: null };

    const conversation = await prisma.conversation.findFirst({
      where: { id: conversationId, accountId },
      select: { id: true, customAttributes: true },
    });
    if (!conversation) throw new NotFoundError('Conversa');

    const filtro = {
      conversationId,
      deletedAt: null,
      isPrivate: false, // nota interna não vai pro modelo
      contentType: { not: 'system_note' },
      content: { not: null },
    };

    const total = await prisma.message.count({ where: filtro });

    const rows = await prisma.message.findMany({
      where: filtro,
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { senderType: true, content: true },
    });

    const messages = rows
      .reverse()
      .filter((m) => (m.content ?? '').trim().length > 0)
      .map((m) => ({
        role: m.senderType === 'customer' ? ('user' as const) : ('assistant' as const),
        content: m.content as string,
      }));

    // Nada saiu da janela: o histórico completo já está nas mensagens.
    const forintam = Math.max(total - limit, 0);
    if (forintam === 0) return { messages, summary: null };

    const attrs = (conversation.customAttributes ?? {}) as Record<string, unknown>;
    const guardado = (attrs[CHAVE_RESUMO] ?? null) as
      | { texto?: string; cobertas?: number }
      | null;
    const cobertas = Number(guardado?.cobertas ?? 0);

    // O resumo ainda cobre o que saiu da janela — não gasta chamada.
    if (forintam - cobertas < RESUMO_A_CADA) {
      return { messages, summary: guardado?.texto ?? null };
    }

    const texto = await this.refreshSummary({
      accountId,
      conversationId,
      agent,
      filtro,
      de: cobertas,
      ate: forintam,
      anterior: guardado?.texto ?? null,
      attrs,
    });
    return { messages, summary: texto };
  }

  /**
   * Comprime o trecho que saiu da janela num resumo corrido e guarda nos
   * atributos da conversa.
   *
   * Sem isso, uma conversa longa perde o começo — justamente onde costuma estar
   * a qualificação. O resumo é acumulativo: o anterior entra como base pra que
   * nada se perca a cada compressão.
   */
  private async refreshSummary(p: {
    accountId: string;
    conversationId: string;
    agent: AiAgent;
    filtro: Record<string, unknown>;
    de: number;
    ate: number;
    anterior: string | null;
    attrs: Record<string, unknown>;
  }): Promise<string | null> {
    try {
      const antigas = await prisma.message.findMany({
        where: p.filtro,
        orderBy: { createdAt: 'asc' },
        skip: p.de,
        take: p.ate - p.de,
        select: { senderType: true, content: true },
      });
      if (antigas.length === 0) return p.anterior;

      const transcricao = antigas
        .map((m) => `${m.senderType === 'customer' ? 'Lead' : 'Nós'}: ${m.content}`)
        .join('\n');

      const r = await chat({
        accountId: p.accountId,
        provider: p.agent.provider as AiProviderName,
        // Modelo padrão do provider de propósito: resumir é tarefa barata e não
        // precisa do modelo caro que o agente usa pra atender.
        system:
          'Resuma a conversa preservando o que muda decisão: dados apurados do lead, ' +
          'objeções, combinados e pendências. Descarte cortesia e repetição. ' +
          'Português, terceira pessoa, no máximo 200 palavras.',
        messages: [
          {
            role: 'user',
            content: p.anterior
              ? `Resumo até aqui:\n${p.anterior}\n\nContinuação da conversa:\n${transcricao}\n\nDevolva o resumo atualizado, incorporando os dois.`
              : `Conversa:\n${transcricao}`,
          },
        ],
        maxTokens: 400,
      });

      const texto = r.text.trim();
      if (!texto) return p.anterior;

      await prisma.conversation.update({
        where: { id: p.conversationId },
        data: {
          customAttributes: {
            ...p.attrs,
            [CHAVE_RESUMO]: { texto, cobertas: p.ate },
          } as object,
        },
      });
      logger.info('[ai-agent] resumo do histórico atualizado', {
        conversationId: p.conversationId,
        mensagensCobertas: p.ate,
      });
      return texto;
    } catch (err) {
      // Resumir é melhoria de contexto, não requisito: se falhar, o agente
      // atende com a janela recente e o motivo fica no log.
      logger.warn('[ai-agent] não foi possível resumir o histórico', {
        conversationId: p.conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
      return p.anterior;
    }
  }
}

/**
 * Transforma um conjunto de fatos num bloco legível pro modelo.
 *
 * Valor vazio é descartado: dizer "faturamento: (não informado)" gasta token e
 * confunde o agente, que passa a tratar a ausência como fato apurado.
 * Chaves internas (prefixo `_`) ficam de fora — são controle nosso, não fato
 * sobre o lead.
 */
/** Prefixo das chaves privadas de um agente na memória de conversa. */
const PREFIXO_PRIVADO = '_agente.';


/**
 * Separa o que é de todos do que é só deste agente.
 *
 * Chaves `_agente.<id>.*` são estado de trabalho privado: a triagem não precisa
 * saber que o agendamento está no passo "escolhendo horário". Com quatro
 * agentes, sem esta separação o prompt de cada um enche do rascunho dos outros.
 */
function escoparSessao(
  dados: Record<string, unknown> | undefined,
  agentId: string
): Record<string, unknown> {
  if (!dados) return {};
  const meuPrefixo = `${PREFIXO_PRIVADO}${agentId}.`;
  const saida: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(dados)) {
    if (k.startsWith(meuPrefixo)) {
      saida[k.slice(meuPrefixo.length)] = v;
    } else if (!k.startsWith('_')) {
      saida[k] = v;
    }
  }
  return saida;
}

/**
 * O bloco "QUEM É ESTA PESSOA". Só entra o que está preenchido: linha com
 * "(não informado)" gasta token e vira fato apurado na cabeça do modelo.
 */
function formatContatoBlock(c: ContatoResumo | null | undefined): string {
  if (!c) return '';
  const txt = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
  const data = (v: Date | string | null | undefined): string | null => {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isFinite(d.getTime()) ? d.toLocaleDateString('pt-BR') : null;
  };

  const linhas: string[] = [];
  const nome = txt(c.nome);
  if (nome) linhas.push(`- nome: ${nome}`);
  const telefone = txt(c.telefone);
  if (telefone) linhas.push(`- telefone: ${telefone}`);
  const cidade = txt(c.cidade);
  const estado = txt(c.estado);
  if (cidade || estado) linhas.push(`- cidade: ${[cidade, estado].filter(Boolean).join(' / ')}`);
  const nicho = txt(c.nicho);
  if (nicho) linhas.push(`- segmento: ${nicho}`);
  const origem = txt(c.origem);
  if (origem) linhas.push(`- origem: ${origem}`);
  const desde = data(c.clienteDesde);
  if (desde) linhas.push(`- no CRM desde: ${desde}`);

  const anteriores = typeof c.conversasAnteriores === 'number' ? c.conversasAnteriores : null;
  if (anteriores !== null && anteriores > 0) {
    linhas.push(`- conversas anteriores: ${anteriores}`);
  }
  if (c.ultimaConversa) {
    const partes: string[] = [];
    const em = data(c.ultimaConversa.em ?? null);
    if (em) partes.push(`em ${em}`);
    const etapa = txt(c.ultimaConversa.etapa);
    if (etapa) partes.push(`etapa "${etapa}"`);
    const resumo = txt(c.ultimaConversa.resumo);
    const cabecalho = partes.length > 0 ? ` (${partes.join(', ')})` : '';
    if (resumo) linhas.push(`- última conversa${cabecalho}: ${resumo}`);
    else if (partes.length > 0) linhas.push(`- última conversa${cabecalho}`);
  }

  if (linhas.length === 0) return '';

  const instrucao =
    anteriores !== null && anteriores > 0
      ? 'Já conversamos antes: receba como quem volta, não como desconhecido, e não peça de novo o que está aqui.'
      : 'Não pergunte o que já está aqui.';
  return `QUEM É ESTA PESSOA\n${instrucao}\n\n${linhas.join('\n')}`;
}

/** As etapas do funil como o modelo deve escrevê-las: pelo slug, na ordem. */
function formatEtapasDoFunil(etapas: EtapaDoFunil[]): string {
  if (etapas.length === 0) return '';
  return (
    'ETAPAS DO FUNIL (use o nome exato)\n' +
    'Em `etapa`, responda com um destes nomes, exatamente como escrito à esquerda.\n\n' +
    etapas.map((e) => `- ${e.slug} — ${e.name}`).join('\n')
  );
}

/** O schema pede `etapa`? Só aí vale a pena buscar o funil. */
function schemaTemEtapa(schema: Record<string, unknown> | null): boolean {
  const props = schema?.properties as Record<string, unknown> | undefined;
  return !!props && typeof props === 'object' && 'etapa' in props;
}

/** Etapas ativas da conta, na ordem do funil — escopo por conta, sempre. */
async function carregarEtapasDoFunil(accountId: string): Promise<EtapaDoFunil[]> {
  const rows = await prisma.tag.findMany({
    where: { accountId, type: 'stage', ativo: true },
    orderBy: { ordem: 'asc' },
    select: { slug: true, name: true },
  });
  return rows.map((r) => ({ slug: r.slug, name: r.name }));
}

/**
 * Troca o enum de `etapa` pelos slugs reais. Sem etapa cadastrada, a
 * propriedade SAI do schema: o modelo não pode inventar uma etapa que o kanban
 * não tem. O schema gravado no agente não muda — a substituição é por execução.
 */
function aplicarEtapasNoSchema(
  schema: Record<string, unknown> | null,
  etapas: EtapaDoFunil[]
): Record<string, unknown> | null {
  if (!schema || !schemaTemEtapa(schema)) return schema;
  const props = { ...(schema.properties as Record<string, unknown>) };
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : undefined;

  if (etapas.length === 0) {
    delete props.etapa;
    return {
      ...schema,
      properties: props,
      ...(required ? { required: required.filter((r) => r !== 'etapa') } : {}),
    };
  }

  const etapa = { ...((props.etapa as Record<string, unknown>) ?? {}) };
  etapa.type = 'string';
  etapa.enum = etapas.map((e) => e.slug);
  props.etapa = etapa;
  return { ...schema, properties: props };
}

function formatMemoryBlock(
  dados: Record<string, unknown> | undefined,
  titulo: string,
  instrucao: string,
  /** Chaves que a ficha dos campos declarados já vai mostrar. */
  omitir?: Set<string>
): string {
  if (!dados) return '';
  const linhas = Object.entries(dados)
    .filter(([k]) => !k.startsWith('_'))
    .filter(([k]) => !omitir?.has(k))
    .map(([k, v]) => [k, valorDaMemoria(v)] as const)
    .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
    .map(([k, v]) => `- ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  if (linhas.length === 0) return '';
  return `${titulo}\n${instrucao}\n\n${linhas.join('\n')}`;
}

// ============================================
// Ferramentas disponíveis (whitelist)
// ============================================
// Fase 1 entrega só a busca na base — é a única que não depende do motor de
// fluxo. As ações de CRM (agendar, aplicar etapa, transferir) entram na Fase 2,
// junto com o executor de nós; a whitelist e o loop já estão prontos pra elas.

interface ToolContext {
  accountId: string;
  agent: AiAgent;
  /** Dono da memória de longo prazo. Sem ele, `lembrar` não tem onde gravar. */
  contactId?: string | null;
  /** Dono da memória de curto prazo — destino dos campos de escopo `sessao`. */
  conversationId?: string | null;
  /** Campos declarados do agente. Vazio = campo livre, como antes. */
  camposDeMemoria?: CampoDeMemoria[];
  /** E6.7 — simulador: sem contato nem conversa reais, `lembrar` grava na memória em RAM desta chave. */
  chaveDeSombra?: string | null;
}

interface AgentTool {
  definition: ChatToolDef;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
}

export const AVAILABLE_TOOLS: Record<string, AgentTool> = {
  lembrar: {
    definition: {
      name: 'lembrar',
      description:
        'Guarda um fato sobre esta PESSOA para as próximas conversas — faturamento, ' +
        'segmento, quem decide, a dor principal, o que já foi combinado. Use quando o ' +
        'lead informar algo que você não vai querer perguntar de novo. Não use para ' +
        'coisa passageira do papo de agora.',
      parameters: {
        type: 'object',
        properties: {
          campo: {
            type: 'string',
            description: 'Nome curto e estável do fato. Ex: faturamento_mensal, decisor, segmento.',
          },
          valor: { type: 'string', description: 'O fato, em poucas palavras.' },
        },
        required: ['campo', 'valor'],
      },
    },
    async execute(args, ctx) {
      const campo = typeof args.campo === 'string' ? args.campo.trim() : '';
      const valor = typeof args.valor === 'string' ? args.valor.trim() : '';
      if (!campo) return 'Informe o campo e o valor a lembrar.';
      // Item 7 (spec 16/12): "não informado", "ainda não", "?"... não é fato — gravado, enche o campo do
      // CRM e a ficha para de mostrar o buraco, e a pergunta deixa de ser feita.
      if (valorDeMemoriaVazio(valor)) return 'Não guardado: valor vazio';
      // `_` é reservado pra controle interno (resumo, marcadores); não pode ser
      // sobrescrito por um campo que o modelo inventou.
      if (campo.startsWith('_')) return 'Nome de campo inválido.';
      // E a reserva que não tem `_`: as bandeiras do atendimento na conversa
      // (`human_active` e companhia). A validação do cadastro já recusa, e a
      // leitura tolerante já descarta — esta é a guarda no ponto de ESCRITA,
      // que é onde o estrago aconteceria. Vale também no campo livre, onde o
      // nome vem do modelo.
      if (ehChaveReservada(campo)) {
        return `"${campo}" é um nome usado pelo atendimento — escolha outro campo.`;
      }

      const campos = ctx.camposDeMemoria ?? [];

      // COM CAMPOS DECLARADOS: só as chaves declaradas entram, e o escopo diz
      // onde gravar. O enum já barra no provider; esta checagem existe porque
      // nem todo modelo respeita enum, e memória com chave inventada é
      // exatamente o que os campos declarados vieram impedir.
      //
      // SEM CAMPOS DECLARADOS: nada muda — campo livre, gravando no contato.
      // É o caso de toda a produção de hoje.
      const escopo = campos.length > 0 ? escopoDaChave(campos, campo) : 'memoria';
      if (!escopo) {
        return (
          `"${campo}" não é um campo deste atendimento. ` +
          `Use um destes: ${campos.map((c) => c.chave).join(', ')}.`
        );
      }

      // A autoria acompanha o valor nos dois escopos: com vários agentes
      // escrevendo na mesma memória, um fato errado contamina todos, e sem
      // isto não há como descobrir de qual deles veio.
      const registro = { v: valor, por: ctx.agent.name, em: new Date().toISOString() };

      // E6.7 — simulador: grava e devolve a memória como em produção (só em RAM), em vez de
      // "nada foi guardado" — senão a memória não é testada e o modelo repete a chamada.
      // Correções 17/12 (item 4): o mesmo valor que já está guardado não é gravado de novo (5 de 10
      // conversas do teste regravavam igual — custo, e o "por/em" do registro perdia o autor original).
      const jaGuardado = `Já estava guardado (nada mudou): ${campo} = ${valor}`;

      if (ctx.chaveDeSombra && !(escopo === 'sessao' ? ctx.conversationId : ctx.contactId)) {
        if (mesmoValorGuardado(calendarioSombra.memoria(ctx.chaveDeSombra, escopo === 'sessao' ? 'sessao' : 'memoria')[campo], valor)) return jaGuardado;
        calendarioSombra.gravarMemoria(ctx.chaveDeSombra, escopo === 'sessao' ? 'sessao' : 'memoria', campo, registro);
        return escopo === 'sessao' ? `Guardado nesta conversa: ${campo} = ${valor}` : `Guardado: ${campo} = ${valor}`;
      }

      if (escopo === 'sessao') {
        if (!ctx.conversationId) {
          return 'Este campo vale só para a conversa, e não há conversa aqui — nada foi guardado.';
        }
        const conversa = await prisma.conversation.findFirst({
          where: { id: ctx.conversationId, accountId: ctx.accountId },
          select: { customAttributes: true },
        });
        if (!conversa) return 'Conversa não encontrada.';

        const attrsConversa = (conversa.customAttributes ?? {}) as Record<string, unknown>;
        if (mesmoValorGuardado(attrsConversa[campo], valor)) return jaGuardado;
        // Chave CRUA, sem o prefixo `_agente.<id>.` de rascunho privado: campo
        // declarado é dado do atendimento, tem que ser legível por outro
        // agente e por relatório. O prefixo é pro que só interessa a um agente
        // — e `escoparSessao` já deixa passar a chave crua pra todo mundo.
        await prisma.conversation.update({
          where: { id: ctx.conversationId },
          data: { customAttributes: { ...attrsConversa, [campo]: registro } as object },
        });
        return `Guardado nesta conversa: ${campo} = ${valor}`;
      }

      if (!ctx.contactId) return 'Esta conversa ainda não tem contato vinculado — nada foi guardado.';

      const contato = await prisma.contact.findFirst({
        where: { id: ctx.contactId, accountId: ctx.accountId },
        select: { customAttributes: true },
      });
      if (!contato) return 'Contato não encontrado.';

      const attrs = (contato.customAttributes ?? {}) as Record<string, unknown>;
      if (mesmoValorGuardado(attrs[campo], valor)) return jaGuardado;
      await prisma.contact.update({
        where: { id: ctx.contactId },
        data: { customAttributes: { ...attrs, [campo]: registro } as object },
      });
      return `Guardado: ${campo} = ${valor}`;
    },
  },

  buscar_conhecimento: {
    definition: {
      name: 'buscar_conhecimento',
      description:
        'Busca informações sobre o negócio na base de conhecimento. Use quando o lead ' +
        'perguntar algo específico sobre produto, preço, processo ou política que você não tenha certeza.',
      parameters: {
        type: 'object',
        properties: {
          pergunta: {
            type: 'string',
            description: 'A pergunta ou termo a buscar, em linguagem natural.',
          },
        },
        required: ['pergunta'],
      },
    },
    async execute(args, ctx) {
      const pergunta = typeof args.pergunta === 'string' ? args.pergunta : '';
      if (!pergunta.trim()) return 'Informe a pergunta a buscar.';
      if (!ctx.agent.knowledgeBaseId) return 'Este agente não tem base de conhecimento vinculada.';

      const hits = await search(ctx.accountId, ctx.agent.knowledgeBaseId, pergunta);
      if (hits.length === 0) return 'Nenhum trecho relevante encontrado na base.';
      return hits
        .map((h, i) => `[${i + 1}] (${h.docTitle || 'sem título'})\n${h.content}`)
        .join('\n\n---\n\n');
    },
  },
};

export const aiAgentService = new AiAgentService();
