/**
 * PROVISIONAMENTO DE AGENTE — do spec ao agente pronto em sombra.
 *
 * O super admin (ou o kit do operador, pela API) manda um `spec` e este
 * serviço monta, NA CONTA, tudo que o atendimento precisa: base de
 * conhecimento com documentos, serviços, agenda (regras + profissionais),
 * etapas do funil, o agente com prompt por seções e o fluxo "Atendimento —
 * <agente>" em sombra. Depois simula em lote, publica e reverte.
 *
 * Reusa os services que a tela já usa (knowledge, product, agenda, tag,
 * ai-agent, flow): a mesma validação, os mesmos eventos. O que há de novo é a
 * costura e o versionamento.
 *
 * IDEMPOTENTE POR AGENTE, NÃO ATÔMICO. Cada passo acha o que já existe pelo
 * nome (base, documento, serviço, etapa, fluxo) e atualiza em vez de duplicar;
 * um provisionamento que falhou no meio se conserta repetindo o POST. Uma
 * transação de verdade exigiria reescrever cada service com `tx` — o custo
 * não paga: nada aqui é dinheiro nem mensagem enviada.
 */

import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { prisma } from '../config/database';
import { calendarioSombra } from './agenda/sombra';
import { logger } from '../utils/logger';
import { AppError, ErrorCodes, NotFoundError, ValidationError } from '../utils/errors';
import { aiAgentService } from './ai-agent.service';
import type { ChatMessage } from './ai/chat';
import type { ChecagemDeSaida, ChecagemDaDecisao, RegistroDoVerificador, TentativaDoVerificador } from './ai/checagem-de-saida';
import type { AiProviderName } from './ai/client-factory';
import { hasProvider } from './ai/client-factory';
import { knowledgeService } from './knowledge.service';
import { productService } from './product.service';
import { agendaService } from './agenda.service';
import { tagService, criarEtapasFixas } from './tag.service';
import { flowService } from './flow.service';
import { eventService } from './event.service';
import { validateGraph } from './flow/engine';
import type { FlowStatus } from './flow/types';
import type { HorariosSemanais } from './agenda/horarios';
import { exigirModeloValido, exigirVerbosidadeValida, invalidarCacheDeModelos, modelosDaConta } from './ai/modelos';
import { alertasDaConta } from './modelos-alerta.service';
import { registrarExecutor } from './provisionar/simulacoes';
import { registrarMotorDeSessao } from './provisionar/sessoes';
import { semearEstadoInicial, ehEstadoInicialInvalido, type EstadoInicial } from './provisionar/estado-inicial';
import {
  lerUsage,
  somarTokens,
  somarCustos,
  TOKENS_ZERO,
  CUSTO_ZERO,
  type UsageBruto,
  type TokensDoRelatorio,
  type CustoDoRelatorio,
} from './provisionar/custo';
import { accountService } from './account.service';
import { accountIntegrationsService } from './account-integrations.service';
import { openaiProvider } from './ai/openai-provider';
import { anthropicProvider } from './ai/anthropic-provider';
import { inboxChannelService } from './inbox.service';
import { validarSpec, etapasDoSpec, servicosAgendaveis, avisosDoSpec, type SpecV1 } from './provisionar/spec';
import { montarPrompt, schemaDeSaida, linhaDoCatalogoDoSpec, PromptLongoDemaisError } from './provisionar/prompt';
import { politicaDePreco, valoresPermitidosPelaPolitica } from './provisionar/politica-preco';
import { valoresCitados } from './agenda/valor';
import { montarGrafo, nomeDoFluxo, type EtapasDoFluxo } from './provisionar/template-fluxo';
import { followupPolitica } from './flow/followup-politica';

/**
 * ETAPA G — modelo padrão do provisionamento (venda): `gpt-4.1`. O PATCH
 * manual do agente continua caindo no padrão do provider (gpt-4o-mini).
 * Anthropic sem modelo no spec fica no padrão do provider (chat.ts).
 */
export const MODELO_PADRAO_OPENAI = 'gpt-4.1';

/** Marca dos documentos que o provisionamento mantém — os outros são do admin. */
const ORIGEM_DOC = 'provisionamento';
const TITULO_SOBRE = 'Sobre o negócio';
const TITULO_FAQ = 'Perguntas frequentes';
/** Teto do contexto do negócio na base — é o que `formatBusinessContext` realmente usa. */
const MAX_CONTEXTO_BASE = 4000;

export const MAX_CONVERSAS_SIMULADAS = 30;
/** Teto de conversas por job assíncrono (E6.1): a bateria da Bia tem 55. */
export const MAX_CONVERSAS_ASSINCRONAS = 100;
export const MAX_TURNOS_SIMULADOS = 12;
const TIMEOUT_POR_TURNO_MS = 60_000;
/** Mensagens de histórico que a simulação repassa ao agente por turno. */
const MAX_HISTORICO_SIMULADO = 40;
/** Até onde vai o resultado de cada ferramenta no relatório. */
const MAX_RESULTADO_NO_RELATORIO = 400;

export type MotivoDoProvisionamento = 'provisionado' | 'atualizado' | 'revertido';

export interface RespostaDoProvisionamento {
  agentId: string;
  flowId: string;
  knowledgeBaseId: string;
  productIds: string[];
  etapas: Record<string, string>;
  profissionais: Record<string, string | null>;
  versao: number;
  avisos: string[];
}

export interface ConversaSimulada {
  /** Título do teste: identifica a conversa no relatório. NÃO chega ao agente. */
  nome: string;
  mensagens: string[];
  /**
   * O lead da simulação, como o agente o vê no bloco "QUEM É ESTA PESSOA".
   * Sem `nome`, o contato não tem nome — e o bloco nem entra no prompt.
   */
  contato?: { nome?: string | null } | null;
  /** E6.3 — o estado de partida (consulta marcada, reserva pendente, oferta, valor já dito). Ver docs 6.6c. */
  estadoInicial?: EstadoInicial | null;
  /** E6.5 — força o resultado de uma ferramenta num turno (1 = primeira mensagem). A 1ª chamada daquele nome no turno recebe `resultado`. */
  injetarErro?: InjecaoDeErro[] | null;
}

export interface InjecaoDeErro {
  turno: number;
  ferramenta: string;
  resultado: string;
  /** Interno: já consumida. */
  usada?: boolean;
}

/** Uma ferramenta chamada num turno: o que o modelo pediu e o que recebeu. */
export interface ChamadaSimulada {
  nome: string;
  argumentos: Record<string, unknown>;
  /** O começo do que a ferramenta devolveu ao modelo (uma linha). */
  resultadoResumo: string | null;
  /** E6.5 — `true` quando o resultado veio de `injetarErro`, não da ferramenta. */
  injetado?: true;
}

export interface TurnoSimulado {
  lead: string;
  resposta: string | null;
  rota: string | null;
  /** E3.1 — o que o lead quis neste turno (enum do schema); `null` em agente sem o campo. */
  intencao?: string | null;
  /** E3.1 — com rota `humano`: a chave do motivo (ou o interno `verificador` / de falha de modelo); senão `null`. */
  motivo_transferencia?: string | null;
  /** E3.1 — com rota `encerrou`: `pediu_parar` | `sem_interesse` | `concluido`; senão `null`. */
  motivo_encerramento?: string | null;
  resumo: string | null;
  toolCalls: ChamadaSimulada[];
  efeitos: Record<string, unknown>;
  /**
   * E2.1/E6.5 — o bloco <estado> que o código injetou depois do histórico neste turno
   * (o texto exato que o modelo leu); `null` em agente sem agenda.
   */
  estado?: string | null;
  /** Só quando o motor transferiu por falha do modelo (`modelo_indisponivel` | `erro_modelo`). */
  motivoTransferencia?: string;
  /** O começo do erro do provedor, junto com `motivoTransferencia`. */
  erroDoModelo?: string;
  /** Tokens do turno (soma das chamadas ao modelo, inclusive o laço de ferramentas). */
  tokens: TokensDoRelatorio;
  /** `null` quando algum modelo do turno não tem preço — nunca 0 de mentira. */
  custoUsd: CustoDoRelatorio | null;
  /**
   * Checagem de saída (spec: `regras.nuncaDizer`): `null` quando a resposta não
   * foi devolvida ao modelo. Preenchido, `resposta` já é o texto reescrito e
   * `respostaOriginal` guarda o que o modelo tinha escrito antes.
   */
  checagemDeSaida: ChecagemDeSaida | null;
  /** E3.1 — regra `humano_sem_motivo`: preenchido só quando a rota `humano` veio sem motivo e foi devolvida ao modelo. */
  checagemDaDecisao?: ChecagemDaDecisao | null;
  /**
   * E3.2–E3.4 / E6.5 — o que o verificador de saída fez no turno: uma entrada
   * por regra quebrada, `{regra, trecho, acao}`; `[]` quando nada foi quebrado.
   * `resposta` já é a fala que iria ao lead (refeita, sem a frase, ou a mensagem
   * fixa da transferência).
   */
  verificador: RegistroDoVerificador[];
  /**
   * PLT-03 — só quando `verificador` não está vazio: as respostas do turno em ordem
   * (`[{ texto, toolCalls, regras }]`; a 1ª é a original do modelo, a última a que saiu, salvo `transferiu`).
   */
  tentativas?: TentativaDoVerificador[];
  erro?: string;
}

export interface ConversaDoRelatorio {
  nome: string;
  turnos: TurnoSimulado[];
  transferiu: boolean;
  /** E3.1 — a conversa terminou na rota `encerrou` (a simulação para, como em `humano`). */
  encerrou?: boolean;
  agendou: boolean;
  erro: string | null;
  tokens: TokensDoRelatorio;
  custoUsd: CustoDoRelatorio | null;
  /** E6.5 — entradas de `injetarErro` que não chegaram a valer (turno não alcançado ou ferramenta não chamada). */
  injecoesNaoUsadas?: { turno: number; ferramenta: string }[];
}

export interface RelatorioDaSimulacao {
  resumo: {
    conversas: number;
    transferidas: number;
    /** E3.1 — conversas que terminaram em `encerrou`. */
    encerradas?: number;
    agendadas: number;
    comErro: number;
    tokens: TokensDoRelatorio;
    custoUsd: CustoDoRelatorio | null;
  };
  conversas: ConversaDoRelatorio[];
}

class ProvisionarService {
  // ============================================
  // Provisionar (criar ou atualizar)
  // ============================================

  async provisionar(p: {
    accountId: string;
    spec: SpecV1;
    /** Força atualizar ESTE agente (PUT/reverter). Sem ele, casa pelo nome. */
    agentId?: string | null;
    atorId: string | null;
    motivo?: MotivoDoProvisionamento;
  }): Promise<{ resposta: RespostaDoProvisionamento; criado: boolean }> {
    const { accountId, spec } = p;
    const avisos: string[] = avisosDoSpec(spec);

    const conta = await prisma.account.findUnique({
      where: { id: accountId },
      select: { id: true, timezone: true },
    });
    if (!conta) throw new AppError(ErrorCodes.ACCOUNT_NOT_FOUND, 404, 'NOT_FOUND');

    // ---- Chave de IA: sem ela não há agente que rode ----
    const provider = await this.resolverProvider(accountId, spec.agente.provider ?? null);

    // ---- Modelo: existe e a chave alcança? (ETAPA G) — ANTES de criar qualquer coisa ----
    const model = spec.agente.model?.trim() || (provider === 'openai' ? MODELO_PADRAO_OPENAI : null);
    const modelo = await exigirModeloValido({
      accountId,
      provider,
      model,
      raciocinio: spec.agente.raciocinio,
      usaFerramentas: true,
      campoRaciocinio: 'agente.raciocinio',
    });
    if (modelo.aviso) avisos.push(modelo.aviso);
    // E1.7: verbosidade só em modelo que aceita (400 antes de criar qualquer coisa).
    await exigirVerbosidadeValida({ provider, model, verbosidade: spec.agente.verbosidade, campo: 'agente.verbosidade' });

    // ---- Prompt (puro; falha aqui é do briefing, 400) ----
    let prompt: string;
    try {
      prompt = montarPrompt(spec);
    } catch (err) {
      if (err instanceof PromptLongoDemaisError) throw new ValidationError(err.message);
      throw err;
    }

    // ---- Agente existente? (por id ou por nome na conta) ----
    const existente = await this.acharAgente(accountId, p.agentId ?? null, spec.agente.nome);
    const criado = !existente;

    // ---- 1. Base de conhecimento ----
    const baseId = await this.sincronizarBase(accountId, spec, existente?.knowledgeBaseId ?? null, avisos);

    // ---- 2. Serviços ----
    const productIds = await this.sincronizarServicos(accountId, spec, p.atorId);

    // ---- 3. Etapas ----
    const { etapas, mapa } = await this.sincronizarEtapas(accountId, spec, p.atorId);

    // ---- 4. Agenda ----
    const { agendaDoAgente, profissionais } = await this.sincronizarAgenda(
      accountId,
      conta.timezone,
      spec,
      etapas,
      productIds,
      avisos
    );

    // ---- 5. Agente ----
    const dadosDoAgente = {
      name: spec.agente.nome.trim(),
      description: `Provisionado a partir do briefing — ${spec.negocio.nome.trim()} (${spec.negocio.segmento})`,
      role: 'responder' as const,
      systemPrompt: prompt,
      provider,
      model,
      raciocinio: spec.agente.raciocinio ?? null,
      temperature: spec.agente.temperatura ?? 0.5,
      knowledgeBaseId: baseId,
      tools: ['lembrar', 'buscar_conhecimento'],
      outputSchema: schemaDeSaida(spec),
      memoryFields: spec.triagem.camposMemoria.map((c) => ({
        chave: c.chave,
        descricao: c.descricao,
        escopo: 'memoria' as const,
      })),
      agenda: agendaDoAgente,
      active: true,
    };
    const agente = existente
      ? await aiAgentService.update(accountId, existente.id, dadosDoAgente)
      : await aiAgentService.create(accountId, dadosDoAgente);

    // ---- 6. Fluxo ----
    const flowId = await this.sincronizarFluxo(accountId, agente.id, existente?.id ?? null, spec, etapas, avisos);

    // E7.4 — follow-up ligado em conta com WhatsApp não oficial (Evolution): avisa o risco e as regras de envio.
    if (spec.followup.ativo) {
      const aviso = await followupPolitica.avisoDeCanal(accountId);
      if (aviso) avisos.push(aviso);
    }

    // ---- 7. Versão ----
    const versao = (existente?.specVersao ?? 0) + 1;
    await prisma.agentSpecVersion.create({
      data: {
        agentId: agente.id,
        accountId,
        versao,
        spec: spec as unknown as Prisma.InputJsonValue,
        flowId,
        criadoPor: p.atorId,
      },
    });
    await prisma.aiAgent.update({
      where: { id: agente.id },
      data: { spec: spec as unknown as Prisma.InputJsonValue, specVersao: versao },
    });

    // ---- 8. Auditoria ----
    const motivo: MotivoDoProvisionamento = p.motivo ?? (criado ? 'provisionado' : 'atualizado');
    await eventService.create({
      eventType: `agente.${motivo}`,
      accountId,
      actorType: 'user',
      actorId: p.atorId ?? undefined,
      entityType: 'ai_agent',
      entityId: agente.id,
      payload: { versao, flowId, knowledgeBaseId: baseId, avisos },
    });

    logger.info('[provisionar] agente provisionado', { accountId, agentId: agente.id, versao, criado, motivo });

    return {
      criado,
      resposta: {
        agentId: agente.id,
        flowId,
        knowledgeBaseId: baseId,
        productIds,
        etapas: mapa,
        profissionais,
        versao,
        avisos,
      },
    };
  }

  // ============================================
  // Consulta, reverter, publicar
  // ============================================

  /**
   * O que ficou gravado — e, desde a ETAPA G, tudo que o kit precisa para
   * conferir sem logar na conta: prompt gerado, agenda (regras +
   * profissionais), catálogo, usuários, inboxes e o estado da IA.
   */
  async obter(agentId: string) {
    const agente = await prisma.aiAgent.findUnique({
      where: { id: agentId },
      include: { specVersions: { orderBy: { versao: 'desc' } } },
    });
    if (!agente || agente.specVersao === 0) throw new NotFoundError('Agente provisionado');
    const accountId = agente.accountId;

    const agendaDoAgente = (agente.agenda ?? null) as {
      ativo?: boolean;
      profissionalIds?: string[];
      produtoIds?: string[];
      exigirReserva?: boolean;
    } | null;
    const profissionalIds = agendaDoAgente?.profissionalIds ?? [];

    const [flow, configuracao, profissionais, usuarios, inboxes, temChave] = await Promise.all([
      this.fluxoDoAgente(accountId, agente.id),
      agendaService.configuracaoDaConta(accountId),
      profissionalIds.length > 0
        ? prisma.user.findMany({
            where: { accountId, id: { in: profissionalIds } },
            select: { id: true, nome: true, email: true },
            orderBy: { nome: 'asc' },
          })
        : Promise.resolve([]),
      this.usuariosDaConta(accountId),
      this.inboxesDaConta(accountId),
      hasProvider(accountId, agente.provider as AiProviderName),
    ]);

    return {
      agentId: agente.id,
      accountId,
      nome: agente.name,
      versao: agente.specVersao,
      // O doc promete o spec NORMALIZADO (v1.1: tentativas, agendavel, defaults): o que está
      // gravado pode ser um v1 cru (versões antigas). Normaliza na leitura, sem gravar.
      spec: this.specNormalizado(agente.spec),
      prompt: agente.systemPrompt,
      flow: flow ? { id: flow.id, status: flow.status as FlowStatus, inboxIds: flow.inboxIds } : null,
      agenda: {
        ativo: agendaDoAgente?.ativo === true,
        // A trava para marcar como está GRAVADA no agente (spec: `agenda.exigirReserva`).
        exigirReserva: agendaDoAgente?.ativo === true && agendaDoAgente.exigirReserva === true,
        configuracao,
        profissionais: profissionais.map((u) => ({ userId: u.id, nome: u.nome, email: u.email })),
      },
      servicos: await this.servicosDoSpec(accountId, agente.spec),
      // E5.2 — os documentos que o provisionamento gerou na base (o kit confere o filtro de preço).
      base: await this.baseDoAgente(accountId, agente.knowledgeBaseId),
      usuarios,
      inboxes,
      ia: {
        provider: agente.provider,
        model: agente.model,
        raciocinio: (agente as { raciocinio?: string | null }).raciocinio ?? null,
        temChave,
      },
      versoes: agente.specVersions.map((v) => ({
        versao: v.versao,
        createdAt: v.createdAt,
        criadoPor: v.criadoPor,
      })),
    };
  }

  private async baseDoAgente(accountId: string, baseId: string | null) {
    if (!baseId) return { id: null, documentos: [] as { titulo: string; texto: string }[] };
    const docs = await prisma.knowledgeDoc.findMany({
      where: { accountId, baseId, sourceRef: ORIGEM_DOC },
      select: { title: true, content: true },
      orderBy: { createdAt: 'asc' },
    });
    return { id: baseId, documentos: docs.map((d) => ({ titulo: d.title, texto: d.content ?? '' })) };
  }

  /**
   * Só a conta do agente provisionado — para quem precisa dela e de mais nada (o PUT). O `obter`
   * completo lê prompt, agenda, usuários e a conexão Evolution de cada inbox: pesado demais
   * para descobrir um `accountId`.
   */
  async contaDoAgente(agentId: string): Promise<{ agentId: string; accountId: string }> {
    const agente = await prisma.aiAgent.findUnique({
      where: { id: agentId },
      select: { id: true, accountId: true, specVersao: true },
    });
    if (!agente || agente.specVersao === 0) throw new NotFoundError('Agente provisionado');
    return { agentId: agente.id, accountId: agente.accountId };
  }

  // ============================================
  // Leituras por conta (super admin, sem logar na conta) — ETAPA G
  // ============================================

  async conta(accountId: string) {
    const conta = await accountService.getById(accountId); // mascarada
    const [usuarios, inboxes, agentes] = await Promise.all([
      this.usuariosDaConta(accountId),
      this.inboxesDaConta(accountId),
      prisma.aiAgent.findMany({
        where: { accountId, specVersao: { gt: 0 } },
        select: { id: true, name: true, specVersao: true },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    const comFluxo = await Promise.all(
      agentes.map(async (a) => {
        const flow = await this.fluxoDoAgente(accountId, a.id);
        return { id: a.id, nome: a.name, versao: a.specVersao, flowStatus: (flow?.status as FlowStatus | undefined) ?? null };
      })
    );
    // E1.2/E1.5: o que a chave da conta enxerga (cruzado com a tabela de capacidades) e os
    // alertas de modelo. Nenhum dos dois pode derrubar a leitura da conta.
    const [modelos, alertasModelo] = await Promise.all([
      modelosDaConta(accountId).catch(() => []),
      alertasDaConta(accountId).catch(() => []),
    ]);
    return {
      conta,
      usuarios,
      inboxes,
      ia: await this.estadoDaIa(accountId, conta.temChaveOpenai, conta.temChaveAnthropic),
      agentes: comFluxo,
      modelos,
      alertasModelo,
    };
  }

  /**
   * Grava a chave de IA da conta (o que o admin faria em Integrações) e
   * derruba os caches (chave: 60 s; modelos: 10 min). `model` é opcional e só
   * é CONFERIDO com a chave nova — não há coluna de modelo na conta; o modelo
   * de cada agente vem do spec.
   *
   * A chave NOVA é testada no provedor ANTES de gravar: recusada (401) = 400 e nada muda — uma
   * chave errada não pode substituir a que funcionava. Outras falhas do teste (403 de chave
   * restrita, 429, rede) não provam que a chave é ruim: grava, com aviso.
   */
  async salvarChaveIa(
    accountId: string,
    p: { provider: AiProviderName; apiKey: string; model?: string | null },
    atorId: string | null
  ) {
    const campo = p.provider === 'openai' ? 'openaiApiKey' : 'anthropicApiKey';
    const apiKey = p.apiKey.trim();

    const teste = await (p.provider === 'openai' ? openaiProvider : anthropicProvider).testConnection(apiKey);
    if (!teste.ok && teste.status === 401) {
      throw new ValidationError('Chave recusada pelo provedor; nada foi alterado.');
    }
    let aviso: string | undefined = teste.ok
      ? undefined
      : `Não deu para validar a chave agora (${teste.message}); ela foi gravada mesmo assim.`;

    await accountIntegrationsService.update(accountId, { [campo]: apiKey }, atorId ?? undefined);
    invalidarCacheDeModelos(accountId);

    const model = p.model?.trim() || null;
    let verificado: boolean | null = null;
    if (model) {
      try {
        const r = await exigirModeloValido({ accountId, provider: p.provider, model });
        verificado = r.verificado;
        aviso = [aviso, r.aviso].filter(Boolean).join(' ') || undefined;
      } catch (err) {
        if (err instanceof AppError && err.statusCode === 400) {
          throw new ValidationError(`A chave foi gravada, mas: ${err.message}`);
        }
        throw err;
      }
    }
    const conta = await accountService.getById(accountId);
    return {
      ia: {
        ...(await this.estadoDaIa(accountId, conta.temChaveOpenai, conta.temChaveAnthropic)),
        provider: p.provider,
        model,
        verificado,
        ...(aviso ? { aviso } : {}),
      },
    };
  }

  private async estadoDaIa(accountId: string, temChaveOpenai: boolean, temChaveAnthropic: boolean) {
    // O provider que o provisionamento escolheria sem `agente.provider` no spec.
    const provider: AiProviderName | null = (await hasProvider(accountId, 'openai'))
      ? 'openai'
      : (await hasProvider(accountId, 'anthropic'))
        ? 'anthropic'
        : null;
    return {
      provider,
      model: provider === 'openai' ? MODELO_PADRAO_OPENAI : null,
      temChave: provider !== null,
      // Só a chave DA CONTA (a do env é fallback da plataforma, não conta aqui).
      temChaveOpenai,
      temChaveAnthropic,
    };
  }

  private async usuariosDaConta(accountId: string) {
    const usuarios = await prisma.user.findMany({
      where: { accountId, role: { in: ['admin', 'agent'] } },
      select: { id: true, nome: true, email: true, role: true, status: true },
      orderBy: { nome: 'asc' },
    });
    return usuarios.map((u) => ({ id: u.id, nome: u.nome, email: u.email, role: u.role, ativo: u.status === 'active' }));
  }

  private async inboxesDaConta(accountId: string) {
    const inboxes = await inboxChannelService.listWithConnectionStatus(accountId);
    return inboxes.map((i) => ({
      id: i.id,
      nome: i.name,
      canal: i.channelType,
      ativa: i.active,
      conectada: i.connectionState === 'open',
      estado: i.connectionState,
    }));
  }

  /** O spec como o motor o entende (mesmo parse e defaults de `validarSpec`). Que não valida mais, volta como está. */
  private specNormalizado(bruto: unknown): unknown {
    try {
      return validarSpec(bruto);
    } catch {
      return bruto;
    }
  }

  /** O catálogo do spec com o id do Product de cada item agendável. */
  private async servicosDoSpec(accountId: string, specBruto: unknown) {
    let spec: SpecV1;
    try {
      spec = validarSpec(specBruto);
    } catch {
      return [];
    }
    const produtos = await prisma.product.findMany({
      where: { accountId },
      select: { id: true, nome: true, ativo: true },
    });
    const porNome = new Map(produtos.map((p) => [p.nome.toLowerCase(), p]));
    return spec.servicos.map((s) => {
      const produto = s.agendavel ? porNome.get(s.nome.trim().toLowerCase()) : undefined;
      return {
        id: produto?.id ?? null,
        nome: s.nome.trim(),
        valorPadrao: s.valorPadrao,
        unidade: s.unidade ?? null,
        duracaoMinutos: s.duracaoMinutos ?? null,
        agendavel: s.agendavel,
        ativo: produto?.ativo ?? null,
      };
    });
  }

  async reverter(agentId: string, versao: number, atorId: string | null) {
    const agente = await this.exigirProvisionado(agentId);
    const alvo = await prisma.agentSpecVersion.findUnique({
      where: { agentId_versao: { agentId, versao } },
    });
    if (!alvo) throw new NotFoundError(`Versão ${versao} do agente`);

    // Revalida: o spec gravado pode ser de antes de uma regra nova.
    const spec = validarSpec(alvo.spec);
    return this.provisionar({ accountId: agente.accountId, spec, agentId, atorId, motivo: 'revertido' });
  }

  async publicar(agentId: string, status: FlowStatus) {
    const agente = await this.exigirProvisionado(agentId);
    const flow = await this.fluxoDoAgente(agente.accountId, agente.id);
    if (!flow) throw new NotFoundError('Fluxo do agente');

    if (status === 'active') {
      const provider = agente.provider as AiProviderName;
      if (!(await hasProvider(agente.accountId, provider))) {
        throw new AppError(this.mensagemSemChave(provider), 409, 'IA_SEM_CHAVE');
      }
    }
    const atualizado = await flowService.setStatus(agente.accountId, flow.id, status);
    await eventService.create({
      eventType: 'agente.publicado',
      accountId: agente.accountId,
      actorType: 'user',
      entityType: 'ai_agent',
      entityId: agente.id,
      payload: { flowId: flow.id, status },
    });
    return { agentId: agente.id, flowId: atualizado.id, status: atualizado.status as FlowStatus };
  }

  // ============================================
  // Simulação em lote (sombra: nada grava)
  // ============================================

  async simular(agentId: string, conversas: ConversaSimulada[], maxTurnos = MAX_TURNOS_SIMULADOS): Promise<RelatorioDaSimulacao> {
    const agente = await this.exigirProvisionado(agentId);
    await this.exigirChaveParaSimular(agente);
    return this.executarBateria(
      agente.accountId,
      agente.id,
      conversas.slice(0, MAX_CONVERSAS_SIMULADAS),
      Math.max(1, Math.min(maxTurnos, MAX_TURNOS_SIMULADOS))
    );
  }

  /** Sem chave, as conversas voltariam cada uma com erro: falha cedo e clara. */
  async exigirChaveParaSimular(agente: { accountId: string; provider: string }): Promise<void> {
    const provider = agente.provider as AiProviderName;
    if (!(await hasProvider(agente.accountId, provider))) {
      throw new AppError(this.mensagemSemChave(provider), 409, 'IA_SEM_CHAVE');
    }
  }

  /** O agente existe e é provisionado — a rota assíncrona confere antes de criar o job. */
  async agenteParaSimular(agentId: string) {
    const agente = await this.exigirProvisionado(agentId);
    await this.exigirChaveParaSimular(agente);
    return { accountId: agente.accountId, agentId: agente.id };
  }

  /**
   * O motor da bateria, usado pelo modo síncrono e pelo job (E6.1).
   * SEQUENCIAL de propósito. Em paralelo, quatro conversas disputavam o mesmo
   * rate limit do provider e a mesma agenda — e o relatório de uma dependia da
   * sorte da outra. Mais lento, e por isso previsível.
   */
  async executarBateria(
    accountId: string,
    agentId: string,
    lote: ConversaSimulada[],
    teto: number,
    onProgresso?: (feitas: number, total: number) => void | Promise<void>
  ): Promise<RelatorioDaSimulacao> {
    const resultados: ConversaDoRelatorio[] = [];
    for (const conversa of lote) {
      resultados.push(await this.simularConversa(accountId, agentId, conversa, teto));
      if (onProgresso) await onProgresso(resultados.length, lote.length);
    }

    const resumo: RelatorioDaSimulacao['resumo'] = {
      conversas: lote.length,
      transferidas: 0,
      encerradas: 0,
      agendadas: 0,
      comErro: 0,
      tokens: somarTokens(resultados.map((c) => c.tokens)),
      custoUsd: somarCustos(resultados.map((c) => c.custoUsd)),
    };
    for (const c of resultados) {
      if (c.transferiu) resumo.transferidas++;
      if (c.encerrou) resumo.encerradas = (resumo.encerradas ?? 0) + 1;
      if (c.agendou) resumo.agendadas++;
      if (c.erro) resumo.comErro++;
    }
    return { resumo, conversas: resultados };
  }

  /**
   * Um turno da simulação: roda o motor em sombra e monta o turno do relatório. Compartilhado pela
   * bateria (`simularConversa`) e pela sessão (E6.6). Erro do motor/timeout sobe como exceção.
   * `forcados` (E6.5) é consumido pelo motor; o que sumiu do mapa foi usado.
   */
  async rodarTurno(
    c: { accountId: string; agentId: string; chave: string; contato?: { nome?: string | null } | null; historia: ChatMessage[] },
    lead: string,
    forcados?: Map<string, string>
  ): Promise<{ turno: TurnoSimulado; rota: string | null; agendou: boolean; resposta: string | null; usados: string[] }> {
    const antes = forcados ? [...forcados.keys()] : [];
    const r = await comTimeout(
      aiAgentService.run({
        accountId: c.accountId,
        agentId: c.agentId,
        userMessage: lead,
        preloadedHistory: c.historia.slice(-MAX_HISTORICO_SIMULADO),
        // Sombra: ferramentas de agenda consultam de verdade mas reservam
        // e marcam só em memória; `lembrar` sem contato não grava. Nada
        // toca Conversation/Message/CalendarEvent.
        shadow: true,
        chaveDeSombra: c.chave,
        resultadosForcados: forcados,
        // E1.5: modelo sumido/parâmetro recusado vira transferência (`motivoTransferencia`), como em produção.
        tratarErroDeModelo: true,
        contactId: null,
        // O nome do lead é o que o TESTE declara em `contato.nome` — nunca
        // o título da conversa. "Real: desiste com o valor" chegava como
        // nome ("Entendo, Real.") e ainda contava ao modelo o que o teste
        // esperava. Sem `contato.nome`, o contato não tem nome.
        contato: { nome: c.contato?.nome?.trim() || null, conversasAnteriores: 0 },
        // E6.7: o que `lembrar` guardou nos turnos anteriores (RAM da sombra) volta ao agente.
        memory: calendarioSombra.memoria(c.chave, 'memoria'),
        session: calendarioSombra.memoria(c.chave, 'sessao'),
      }),
      TIMEOUT_POR_TURNO_MS
    );
    const usados = forcados ? antes.filter((k) => !forcados.has(k)) : [];
    const saida = (r.structured ?? {}) as Record<string, unknown>;
    const rota = typeof saida.rota === 'string' ? saida.rota : r.text ? 'respondeu' : null;
    const resposta =
      typeof saida.mensagem_de_resposta === 'string' && saida.mensagem_de_resposta.trim()
        ? saida.mensagem_de_resposta.trim()
        : r.structured
          ? null
          : r.text.trim() || null;

    const uso = lerUsage(r.usage as UsageBruto);
    const marcados = new Set<string>();
    const turno: TurnoSimulado = {
      lead,
      resposta,
      rota,
      intencao: typeof saida.intencao === 'string' ? saida.intencao : null,
      motivo_transferencia:
        rota === 'humano'
          ? typeof saida.motivo_transferencia === 'string' && saida.motivo_transferencia
            ? saida.motivo_transferencia
            : (r.motivoInternoDeTransferencia ?? r.motivoTransferencia ?? null)
          : null,
      motivo_encerramento:
        rota === 'encerrou' && typeof saida.motivo_encerramento === 'string' && saida.motivo_encerramento
          ? saida.motivo_encerramento
          : null,
      resumo: typeof saida.resumo === 'string' ? saida.resumo : null,
      toolCalls: r.execucoesDeFerramentas.map((e) => {
        const injetado = usados.includes(e.nome) && !marcados.has(e.nome);
        if (injetado) marcados.add(e.nome);
        return {
          nome: e.nome,
          argumentos: e.argumentos,
          resultadoResumo: resumirResultado(e.resultado),
          ...(injetado ? { injetado: true as const } : {}),
        };
      }),
      efeitos: r.efeitos,
      tokens: uso.tokens,
      custoUsd: uso.custoUsd,
      checagemDeSaida: r.checagemDeSaida ?? null,
      checagemDaDecisao: r.checagemDaDecisao ?? null,
      verificador: r.verificador ?? [],
      ...(r.verificador?.length && r.tentativas?.length ? { tentativas: r.tentativas } : {}),
      estado: r.estado ?? null,
      ...(r.motivoTransferencia ? { motivoTransferencia: r.motivoTransferencia, erroDoModelo: r.erroDoModelo } : {}),
    };
    return { turno, rota, agendou: Boolean(r.efeitos.agendou), resposta, usados };
  }

  /** E6.3 — carrega `estadoInicial` no calendário em memória da conversa (lança com mensagem acionável). */
  async semearConversa(accountId: string, agentId: string, chave: string, estado: EstadoInicial): Promise<void> {
    const agente = await prisma.aiAgent.findUnique({ where: { id: agentId }, select: { agenda: true } });
    await semearEstadoInicial({ accountId, agenteAgenda: agente?.agenda ?? null, chave, estado });
  }

  private async simularConversa(
    accountId: string,
    agentId: string,
    conversa: ConversaSimulada,
    maxTurnos: number
  ): Promise<ConversaDoRelatorio> {
    const historia: ChatMessage[] = [];
    const turnos: TurnoSimulado[] = [];
    let transferiu = false;
    let encerrou = false;
    let agendou = false;
    let erro: string | null = null;
    // O calendário em memória DESTA conversa: a reserva fingida de um turno
    // existe no seguinte, e duas conversas no mesmo horário não se bloqueiam.
    const chaveDeSombra = `sim:${randomUUID()}`;
    // E6.5: entradas de injetarErro ainda não usadas (turno é 1-based).
    const pendentes = (conversa.injetarErro ?? []).map((i) => ({ ...i }));

    try {
      if (conversa.estadoInicial) {
        try {
          await this.semearConversa(accountId, agentId, chaveDeSombra, conversa.estadoInicial);
        } catch (err) {
          if (!ehEstadoInicialInvalido(err)) throw err;
          erro = err.message;
        }
      }
      let indice = 0;
      for (const lead of erro ? [] : conversa.mensagens.slice(0, maxTurnos)) {
        indice++;
        try {
          const forcados = new Map<string, string>();
          for (const i of pendentes) if (i.turno === indice && !i.usada && !forcados.has(i.ferramenta)) forcados.set(i.ferramenta, i.resultado);
          const t = await this.rodarTurno(
            { accountId, agentId, chave: chaveDeSombra, contato: conversa.contato, historia },
            lead,
            forcados.size > 0 ? forcados : undefined
          );
          for (const nome of t.usados) {
            const alvo = pendentes.find((i) => i.turno === indice && i.ferramenta === nome && !i.usada);
            if (alvo) alvo.usada = true;
          }
          turnos.push(t.turno);
          if (t.agendou) agendou = true;

          historia.push({ role: 'user', content: lead });
          if (t.resposta) historia.push({ role: 'assistant', content: t.resposta });

          // Transferiu: em produção a próxima mensagem seria de um humano, não
          // do agente — não faz sentido continuar o roteiro.
          if (t.rota === 'humano') {
            transferiu = true;
            break;
          }
          // Encerrou: em produção a conversa é resolvida (e, com `pediu_parar`,
          // o telefone sai das mensagens automáticas) — o roteiro acaba aqui,
          // como na transferência. O opt-out NÃO é gravado na simulação (sombra).
          if (t.rota === 'encerrou') {
            encerrou = true;
            break;
          }
        } catch (err) {
          erro = err instanceof Error ? err.message : String(err);
          turnos.push({ lead, resposta: null, rota: null, resumo: null, toolCalls: [], efeitos: {}, tokens: { ...TOKENS_ZERO }, custoUsd: { ...CUSTO_ZERO }, checagemDeSaida: null, verificador: [], erro });
          break;
        }
      }
    } finally {
      calendarioSombra.limpar(chaveDeSombra);
    }

    const naoUsadas = pendentes.filter((i) => !i.usada).map((i) => ({ turno: i.turno, ferramenta: i.ferramenta }));
    return {
      nome: conversa.nome,
      turnos,
      transferiu,
      encerrou,
      agendou,
      erro,
      tokens: somarTokens(turnos.map((t) => t.tokens)),
      custoUsd: somarCustos(turnos.map((t) => t.custoUsd)),
      ...(naoUsadas.length > 0 ? { injecoesNaoUsadas: naoUsadas } : {}),
    };
  }

  // ============================================
  // Passos do provisionamento
  // ============================================

  private async resolverProvider(accountId: string, pedido: AiProviderName | null): Promise<AiProviderName> {
    if (pedido) {
      if (await hasProvider(accountId, pedido)) return pedido;
      throw new AppError(this.mensagemSemChave(pedido), 409, 'IA_SEM_CHAVE');
    }
    if (await hasProvider(accountId, 'openai')) return 'openai';
    if (await hasProvider(accountId, 'anthropic')) return 'anthropic';
    throw new AppError(
      'A conta não tem chave de IA. Configure a chave OpenAI ou Anthropic da conta em Integrações antes de provisionar.',
      409,
      'IA_SEM_CHAVE'
    );
  }

  private mensagemSemChave(provider: AiProviderName): string {
    const nome = provider === 'openai' ? 'OpenAI' : 'Anthropic';
    return `A conta não tem chave ${nome}. Configure a chave ${nome} da conta em Integrações.`;
  }

  private async acharAgente(accountId: string, agentId: string | null, nome: string) {
    if (agentId) {
      const porId = await prisma.aiAgent.findFirst({ where: { id: agentId, accountId } });
      if (!porId) throw new NotFoundError('Agente de IA');
      return porId;
    }
    return prisma.aiAgent.findFirst({
      where: { accountId, name: { equals: nome.trim(), mode: 'insensitive' } },
    });
  }

  private async exigirProvisionado(agentId: string) {
    const agente = await prisma.aiAgent.findUnique({ where: { id: agentId } });
    if (!agente || agente.specVersao === 0) throw new NotFoundError('Agente provisionado');
    return agente;
  }

  /** O fluxo da versão mais recente que ainda existe; senão o de nome fixo. */
  private async fluxoDoAgente(accountId: string, agentId: string) {
    const ultima = await prisma.agentSpecVersion.findFirst({
      where: { agentId, flowId: { not: null } },
      orderBy: { versao: 'desc' },
      select: { flowId: true },
    });
    if (ultima?.flowId) {
      const f = await prisma.flow.findFirst({ where: { id: ultima.flowId, accountId } });
      if (f) return f;
    }
    const agente = await prisma.aiAgent.findUnique({ where: { id: agentId }, select: { name: true } });
    if (!agente) return null;
    return prisma.flow.findFirst({ where: { accountId, name: nomeDoFluxo(agente.name) } });
  }

  // ---- 1. Base ----

  private async sincronizarBase(
    accountId: string,
    spec: SpecV1,
    baseAtualId: string | null,
    avisos: string[]
  ): Promise<string> {
    const nome = `${spec.negocio.nome.trim()} — base da ${spec.agente.nome.trim()}`;
    const contexto = this.contextoDoNegocio(spec);

    let baseId: string;
    const atual = baseAtualId ? await prisma.knowledgeBase.findFirst({ where: { id: baseAtualId, accountId } }) : null;
    if (atual) {
      await knowledgeService.updateBase(accountId, atual.id, {
        ...(atual.name !== nome ? { name: nome } : {}),
        businessContext: contexto,
      });
      baseId = atual.id;
    } else {
      const porNome = await prisma.knowledgeBase.findFirst({ where: { accountId, name: nome } });
      if (porNome) {
        await knowledgeService.updateBase(accountId, porNome.id, { businessContext: contexto });
        baseId = porNome.id;
      } else {
        const criada = await knowledgeService.createBase(accountId, {
          name: nome,
          description: 'Criada pelo provisionamento do agente. Os documentos marcados como "provisionamento" são regravados a cada versão.',
          businessContext: contexto,
        });
        baseId = criada.id;
      }
    }

    // E5.2: texto/FAQ do cliente com valor fora da política não é filtrado (é dele), mas avisa.
    this.avisarValorForaDaPolitica(spec, avisos);

    // Documentos desejados, na ordem em que entram no índice.
    const desejados: { title: string; content: string }[] = [{ title: TITULO_SOBRE, content: this.documentoSobre(spec) }];
    for (const t of spec.conhecimento.textos) desejados.push({ title: t.titulo.trim(), content: t.conteudo.trim() });
    if (spec.conhecimento.faq.length > 0) desejados.push({ title: TITULO_FAQ, content: this.documentoFaq(spec) });

    const existentes = await prisma.knowledgeDoc.findMany({
      where: { accountId, baseId, sourceRef: ORIGEM_DOC },
      select: { id: true, title: true, content: true },
    });
    const porTitulo = new Map(existentes.map((d) => [d.title.toLowerCase(), d]));
    const mantidos = new Set<string>();

    for (const d of desejados) {
      const achado = porTitulo.get(d.title.toLowerCase());
      if (achado) {
        mantidos.add(achado.id);
        if (achado.content !== d.content) {
          // Conteúdo novo → volta pra fila de indexação (o updateDoc já faz).
          await knowledgeService.updateDoc(accountId, achado.id, { content: d.content });
        }
      } else {
        const criado = await knowledgeService.createDoc(accountId, baseId, {
          title: d.title,
          content: d.content,
          sourceType: 'text',
          sourceRef: ORIGEM_DOC,
        });
        mantidos.add(criado.id);
      }
    }
    // O que o provisionamento criou e o spec não pede mais, sai. Documento
    // que o admin subiu à mão não tem a marca e fica.
    for (const d of existentes) {
      if (!mantidos.has(d.id)) await knowledgeService.deleteDoc(accountId, d.id);
    }

    if (!(await hasProvider(accountId, 'openai'))) {
      avisos.push(
        'A base de conhecimento só é indexada com chave OpenAI (embeddings). Sem ela os documentos ficam pendentes e o agente responde sem a base.'
      );
    }
    return baseId;
  }

  /** E5.2 — `conhecimento.*` com "R$" que a `politicas.preco` não autoriza. */
  private avisarValorForaDaPolitica(spec: SpecV1, avisos: string[]): void {
    if (politicaDePreco(spec).modo === 'informar') return;
    const permitidos = new Set(valoresPermitidosPelaPolitica(spec));
    const fora = (t: string) => valoresCitados(t).some((v) => !permitidos.has(v));
    for (const t of spec.conhecimento.textos) {
      if (fora(`${t.titulo}\n${t.conteudo}`)) {
        avisos.push(`O texto "${t.titulo.trim()}" de conhecimento.textos traz valor em reais que a política de preço (politicas.preco) não autoriza; o agente pode dizê-lo ao buscar na base.`);
      }
    }
    if (spec.conhecimento.faq.some((f) => fora(`${f.pergunta}\n${f.resposta}`))) {
      avisos.push('O FAQ (conhecimento.faq) traz valor em reais que a política de preço (politicas.preco) não autoriza; o agente pode dizê-lo ao buscar na base.');
    }
  }

  private contextoDoNegocio(spec: SpecV1): string {
    const n = spec.negocio;
    const partes = [n.sobre.trim()];
    if (n.endereco?.trim()) partes.push(`Endereço: ${n.endereco.trim()}`);
    if (n.contato?.trim()) partes.push(`Contato: ${n.contato.trim()}`);
    return partes.join('\n').slice(0, MAX_CONTEXTO_BASE);
  }

  private documentoSobre(spec: SpecV1): string {
    const n = spec.negocio;
    const partes = [`${n.nome.trim()} (${n.segmento})`, '', n.sobre.trim()];
    if (n.endereco?.trim()) partes.push('', `Endereço: ${n.endereco.trim()}`);
    if (n.contato?.trim()) partes.push(`Contato: ${n.contato.trim()}`);
    if (n.diferenciais.length > 0) partes.push('', 'Diferenciais:', ...n.diferenciais.map((d) => `- ${d.trim()}`));
    if (spec.servicos.length > 0) {
      partes.push('', 'Catálogo (valor com a unidade informada; item sem valor: a equipe passa o valor):');
      for (const s of spec.servicos) partes.push(`- ${linhaDoCatalogoDoSpec(spec, s)}`);
      // E5.2: a política de preço também vale para quem consulta a base.
      const { modo, frasePivo } = politicaDePreco(spec);
      if (modo !== 'informar') {
        partes.push('', `Valores: ${frasePivo ?? 'a equipe passa o valor do tratamento na avaliação.'}`);
      } else if (frasePivo) {
        partes.push('', `Sobre preço: ${frasePivo}`);
      }
    }
    if (spec.regras.linksUteis.length > 0) {
      partes.push('', 'Links úteis:', ...spec.regras.linksUteis.map((l) => `- ${l.rotulo.trim()}: ${l.url}`));
    }
    return partes.join('\n');
  }

  /**
   * FAQ como UM documento "P: / R:" por par, separados por linha em branco.
   * O chunker quebra por parágrafo, então cada pergunta vira um trecho
   * próprio — é o formato que a busca por similaridade acha melhor.
   */
  private documentoFaq(spec: SpecV1): string {
    return spec.conhecimento.faq
      .map((f) => `P: ${f.pergunta.trim()}\nR: ${f.resposta.trim()}`)
      .join('\n\n');
  }

  // ---- 2. Serviços ----

  /**
   * Só o item AGENDÁVEL (tem duração) vira Product/serviço de agenda. Plano
   * mensal, pacote, item "sob consulta" sem duração ficam só no catálogo do
   * prompt — não há o que marcar para eles.
   */
  private async sincronizarServicos(accountId: string, spec: SpecV1, atorId: string | null): Promise<string[]> {
    const ids: string[] = [];
    for (const s of servicosAgendaveis(spec)) {
      const nome = s.nome.trim();
      const existente = await prisma.product.findFirst({
        where: { accountId, nome: { equals: nome, mode: 'insensitive' } },
        select: { id: true },
      });
      if (existente) {
        await productService.update(
          existente.id,
          { nome, valorPadrao: s.valorPadrao ?? 0, duracaoMinutos: s.duracaoMinutos, ativo: true },
          accountId,
          atorId ?? undefined
        );
        ids.push(existente.id);
      } else {
        const criado = await productService.create(
          { accountId, nome, valorPadrao: s.valorPadrao ?? 0, duracaoMinutos: s.duracaoMinutos },
          atorId ?? undefined
        );
        ids.push(criado.id);
      }
    }
    return ids;
  }

  // ---- 3. Etapas ----

  private async sincronizarEtapas(
    accountId: string,
    spec: SpecV1,
    atorId: string | null
  ): Promise<{ etapas: EtapasDoFluxo; mapa: Record<string, string> }> {
    let funil = await prisma.funnel.findFirst({
      where: { accountId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
    if (!funil) {
      funil = await prisma.funnel.create({
        data: { accountId, name: 'Funil Principal', slug: 'principal', isDefault: true },
      });
      await criarEtapasFixas(prisma, accountId, funil.id, funil.slug);
    }

    const mapa: Record<string, string> = {};
    const slugs: Record<string, string> = {};
    for (const nome of etapasDoSpec(spec)) {
      const existente = await prisma.tag.findFirst({
        where: { accountId, type: 'stage', name: { equals: nome, mode: 'insensitive' } },
        select: { id: true, slug: true, name: true },
      });
      const tag =
        existente ??
        (await tagService.create({ accountId, funnelId: funil.id, name: nome, type: 'stage' }, atorId ?? undefined));
      mapa[nome] = tag.id;
      slugs[nome.toLowerCase()] = tag.slug;
    }

    const fixas = await prisma.tag.findMany({
      where: { accountId, type: 'stage', papel: { not: null } },
      select: { slug: true, papel: true, funnelId: true },
    });
    // E7.5 — a Perdido do funil do agente (a conta pode ter mais de um funil, cada um com a sua).
    const perdida = fixas.filter((f) => f.papel === 'perda');
    const perdido = (perdida.find((f) => f.funnelId === funil.id) ?? perdida[0])?.slug ?? null;

    const slugDe = (nome: string) => slugs[nome.trim().toLowerCase()];
    return {
      mapa,
      etapas: {
        atender: slugDe(spec.funil.etapaAoAtender),
        agendar: slugDe(spec.funil.etapaAoAgendar),
        transferir: slugDe(spec.funil.etapaAoTransferir),
        terminais: fixas.map((f) => f.slug),
        perdido,
      },
    };
  }

  // ---- 4. Agenda ----

  private async sincronizarAgenda(
    accountId: string,
    timezoneAtual: string,
    spec: SpecV1,
    etapas: EtapasDoFluxo,
    productIds: string[],
    avisos: string[]
  ): Promise<{
    agendaDoAgente: { ativo: boolean; profissionalIds: string[]; produtoIds: string[]; exigirReserva?: boolean } | null;
    profissionais: Record<string, string | null>;
  }> {
    const profissionais: Record<string, string | null> = {};
    if (!spec.agenda.ativo) return { agendaDoAgente: null, profissionais };

    const fuso = spec.agenda.fuso?.trim();
    if (fuso && fuso !== timezoneAtual) {
      if (!fusoValido(fuso)) throw new ValidationError(`agenda.fuso inválido: "${fuso}" (use um nome IANA, ex.: America/Sao_Paulo)`);
      await prisma.account.update({ where: { id: accountId }, data: { timezone: fuso } });
      avisos.push(`Fuso da conta alterado de ${timezoneAtual} para ${fuso} (a agenda inteira usa o fuso da conta).`);
    }

    const horarios: HorariosSemanais = {};
    for (const faixa of spec.agenda.horarios) {
      for (const dia of faixa.dias) {
        (horarios[String(dia)] ??= []).push({ inicio: faixa.inicio, fim: faixa.fim });
      }
    }

    const profissionalIds: string[] = [];
    for (const { email, nomeExibicao } of spec.agenda.profissionais) {
      const usuario = await prisma.user.findFirst({
        where: { accountId, status: 'active', email: { equals: email.trim(), mode: 'insensitive' } },
        select: { id: true },
      });
      if (!usuario) {
        profissionais[email] = null;
        avisos.push(`Profissional ${email} não tem usuário ativo nesta conta — crie o usuário e provisione de novo para ele entrar na agenda.`);
        continue;
      }
      await agendaService.salvarProfissional(accountId, usuario.id, {
        ativo: true,
        horarios,
        // E7.3 — só mexe quando o spec informa; ausente mantém o que a tela gravou.
        ...(nomeExibicao !== undefined ? { nomeExibicao: nomeExibicao ?? null } : {}),
      });
      profissionais[email] = usuario.id;
      profissionalIds.push(usuario.id);
    }

    await agendaService.salvarConfiguracao(accountId, {
      antecedenciaMinimaMinutos: Math.round(spec.agenda.antecedenciaMinimaHoras * 60),
      etapaAoAgendar: etapas.agendar,
    });

    if (profissionalIds.length === 0) {
      avisos.push('Agenda desligada no agente: nenhum profissional com usuário na conta. O fluxo mantém a porta "agendou" para quando houver.');
      return { agendaDoAgente: null, profissionais };
    }
    if (productIds.length === 0) {
      avisos.push('Agenda desligada no agente: nenhum serviço agendável no spec. Informe em `servicos[]` ao menos um item com `duracaoMinutos` (e `agendavel` não falso).');
      return { agendaDoAgente: null, profissionais };
    }
    if (spec.agenda.horarios.length === 0) {
      avisos.push('Agenda sem horários de expediente: nenhum horário será oferecido até configurar `agenda.horarios`.');
    }
    return {
      agendaDoAgente: {
        ativo: true,
        profissionalIds,
        produtoIds: productIds,
        // O valor EFETIVO (explícito do spec, ou calculado pelo preço dos serviços), true ou false.
        // Agente antigo, sem o campo gravado, fica desligado até ser provisionado de novo.
        exigirReserva: spec.agenda.exigirReserva === true,
      },
      profissionais,
    };
  }

  // ---- 6. Fluxo ----

  private async sincronizarFluxo(
    accountId: string,
    agentId: string,
    agentIdAnterior: string | null,
    spec: SpecV1,
    etapas: EtapasDoFluxo,
    avisos: string[]
  ): Promise<string> {
    const graph = montarGrafo({ agentId, spec, etapas });
    const problemas = validateGraph(graph);
    if (problemas.length > 0) {
      // É o nosso template: se falhar, é defeito nosso, não do briefing.
      throw new AppError(`O fluxo gerado não passou na validação: ${problemas.join(' ')}`, 500, 'FLUXO_INVALIDO');
    }

    const inboxIds = await this.resolverInboxes(accountId, spec);
    const nome = nomeDoFluxo(spec.agente.nome);
    const descricao = `Fluxo montado pelo provisionamento do agente ${spec.agente.nome.trim()}. Re-provisionar regrava o desenho; edições à mão são perdidas.`;

    const existente = agentIdAnterior ? await this.fluxoDoAgente(accountId, agentIdAnterior) : await prisma.flow.findFirst({ where: { accountId, name: nome } });

    if (existente) {
      await flowService.update(accountId, existente.id, {
        ...(existente.name !== nome ? { name: nome } : {}),
        description: descricao,
        graph,
        inboxIds,
      });
      if (existente.status === 'draft') {
        avisos.push(`O fluxo "${nome}" está em rascunho (draft) — publique em shadow ou active quando quiser que ele rode.`);
      }
      return existente.id;
    }

    const criado = await flowService.create(accountId, { name: nome, description: descricao, graph, inboxIds });
    await flowService.setStatus(accountId, criado.id, 'shadow');
    return criado.id;
  }

  private async resolverInboxes(accountId: string, spec: SpecV1): Promise<string[] | null> {
    if (!spec.inboxIds || spec.inboxIds.length === 0) return null;
    const ids = Array.from(new Set(spec.inboxIds));
    const achados = await prisma.inbox.findMany({ where: { accountId, id: { in: ids } }, select: { id: true } });
    if (achados.length !== ids.length) {
      const faltando = ids.filter((id) => !achados.some((a) => a.id === id));
      throw new ValidationError(`inboxIds: inbox não encontrada nesta conta: ${faltando.join(', ')}`);
    }
    return ids;
  }
}

/** O resultado da ferramenta numa linha, do tamanho que cabe num relatório. */
function resumirResultado(texto: string): string | null {
  const limpo = String(texto ?? '').replace(/\s+/g, ' ').trim();
  if (!limpo) return null;
  return limpo.length > MAX_RESULTADO_NO_RELATORIO ? `${limpo.slice(0, MAX_RESULTADO_NO_RELATORIO)}…` : limpo;
}

function fusoValido(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

async function comTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limite = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Turno excedeu ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([p, limite]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const provisionarService = new ProvisionarService();

registrarExecutor((p) => provisionarService.executarBateria(p.accountId, p.agentId, p.conversas, p.maxTurnos, p.onProgresso));
registrarMotorDeSessao({
  rodarTurno: (c, lead, forcados) => provisionarService.rodarTurno(c, lead, forcados),
  semear: (accountId, agentId, chave, estado) => provisionarService.semearConversa(accountId, agentId, chave, estado),
});
