/**
 * T-028 Fase 2 — catálogo de nós do fluxo de atendimento.
 *
 * Catálogo FECHADO de propósito. O n8n é genérico porque precisa servir
 * qualquer automação; aqui o domínio é um só, e cada nó a mais é uma forma a
 * mais do cliente configurar errado o próprio atendimento às 2h da manhã.
 *
 * Cada nó chama o service que já existe no CRM — o motor não dá a volta por
 * HTTP como o n8n faz hoje. Isso elimina 17 chamadas de rede por atendimento e,
 * mais importante, faz as regras de negócio (opt-out, consent, rate-limit,
 * circuit breaker de humano) valerem sem depender de quem chamou.
 */

import { prisma } from '../../config/database';
import { montarTurnoSeguro } from '../provisionar/turno';
import { lerOfertaDoTurno, serializarOfertaDoTurno, type OfertaDoTurno } from '../agenda/oferta-do-turno';
import { logger } from '../../utils/logger';
import { safeFetch } from '../../utils/ssrf-guard';
import { conversationService } from '../conversation.service';
import { whatsappSendService } from '../whatsapp-send.service';
import { whatsappConsentService } from '../whatsapp-consent.service';
import { INTENCOES_DE_TRANSFERENCIA_INDEVIDA } from '../ai/saida-do-agente';
import { agentAvailabilityService } from '../agent-availability.service';
import { attachmentStorageService } from '../attachment-storage.service';
import { teamService } from '../team.service';
import { dentroDoHorario, proximaJanelaUtil, type JanelaComercial } from './janela';
import { followupPolitica } from './followup-politica';
import { planejarLembrete, type LembreteGuardado } from './lembrete';
import { aiAgentService, type ContatoResumo } from '../ai-agent.service';
import { agendaService, type ReuniaoMarcada } from '../agenda.service';
import { transcribe } from '../ai/transcription';
import {
  type FlowNode,
  type NodeContext,
  type NodeDefinition,
  type NodeResult,
  type BufferedMessage,
  interpolate,
  readPath,
  bufferedText,
} from './types';
import fs from 'fs/promises';

const cfg = (node: FlowNode): Record<string, unknown> => node.config ?? {};
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const bool = (v: unknown, fallback = false): boolean => (typeof v === 'boolean' ? v : fallback);

// ============================================
// Gatilho
// ============================================

const triggerMessageReceived: NodeDefinition = {
  type: 'trigger.message_received',
  label: 'Mensagem recebida',
  description: 'Dispara quando o lead manda mensagem no WhatsApp.',
  branches: [{ key: 'default', label: '' }],
  mutates: false,
  async execute(_node, ctx) {
    const msgs = Array.isArray(ctx.vars.mensagens) ? (ctx.vars.mensagens as BufferedMessage[]) : [];
    return {
      output: {
        mensagensAgrupadas: msgs.length,
        texto: bufferedText(ctx.vars).slice(0, 500),
      },
    };
  },
};

/**
 * Gatilho externo: um sistema de fora chama e o atendimento começa.
 *
 * Existe porque nem todo dado nasce no CRM. Academia usa Pacto, clínica usa
 * outro — a verdade sobre aniversário, plano vencendo ou falta há 15 dias mora
 * lá, e ninguém vai migrar de sistema por causa disso. O corpo da chamada fica
 * em `{{webhook.*}}` e o nó de Condição roteia por qualquer campo dele.
 */
const triggerWebhook: NodeDefinition = {
  type: 'trigger.webhook',
  label: 'Chamada externa (webhook)',
  description:
    'Dispara quando um sistema de fora chama a URL desta integração. Os dados ' +
    'enviados ficam disponíveis como {{webhook.campo}} nos passos seguintes.',
  branches: [{ key: 'default', label: '' }],
  mutates: false,
  async execute(_node, ctx) {
    const payload = (ctx.vars.webhook ?? {}) as Record<string, unknown>;
    return {
      output: {
        campos: Object.keys(payload).slice(0, 40),
        evento: typeof payload.evento === 'string' ? payload.evento : null,
      },
    };
  },
};

/**
 * T-037 — a base de conhecimento como bloco no canvas.
 *
 * Não é um passo: não executa nada. Existe pra que a base apareça no desenho,
 * ligada ao agente que a usa, em vez de ser um seletor escondido num painel.
 * É o que tira a terceira aba — dá pra ver de relance qual base cada agente
 * consulta, e com base própria por agente isso deixa de ser detalhe.
 *
 * A aresta dele até um bloco de agente é lida na hora de salvar e vira o
 * `knowledgeBaseId` do agente. Se o motor topar com ele numa sequência (alguém
 * ligou errado), ele apenas segue adiante — bloco de fonte não interrompe
 * atendimento.
 */
const knowledgeSource: NodeDefinition = {
  type: 'source.knowledge',
  label: 'Base de conhecimento',
  description:
    'Mostra no desenho qual base o agente consulta. Ligue a saída dela na entrada ' +
    'tracejada, na lateral esquerda do bloco de atendimento.',
  branches: [{ key: 'default', label: '' }],
  mutates: false,
  async execute(node) {
    return { output: { baseId: str(cfg(node).baseId) || null, fonte: true } };
  },
};

// ============================================
// Guardas — o que impede a IA de atropelar
// ============================================

const guardConditions: NodeDefinition = {
  type: 'guard.conditions',
  label: 'Só continuar se',
  description:
    'Interrompe o fluxo quando um humano assumiu, a conversa já foi resolvida, ' +
    'está fora do horário ou tem etiqueta de bloqueio. No follow-up, também ' +
    'quando o lead está esperando resposta ou os toques acabaram.',
  branches: [
    { key: 'default', label: 'Pode seguir' },
    { key: 'bloqueado', label: 'Bloqueado' },
  ],
  mutates: false,
  async execute(node, ctx) {
    const c = cfg(node);
    const conversation = await prisma.conversation.findFirst({
      where: { id: ctx.conversationId, accountId: ctx.accountId },
      select: {
        status: true,
        assigneeId: true,
        customAttributes: true,
        labels: { select: { tag: { select: { slug: true, name: true } } } },
        // Quem falou por último decide se cabe follow-up. Uma mensagem basta.
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { senderType: true },
        },
      },
    });
    if (!conversation) {
      return { stop: true, stopReason: 'conversa_nao_encontrada' };
    }

    const motivos: string[] = [];

    // Humano assumiu: assignee humano OU marcação de atividade humana recente.
    // É a guarda mais importante — sem ela a IA responde por cima do atendente.
    if (bool(c.humanoAssumiu, true)) {
      const attrs = (conversation.customAttributes ?? {}) as Record<string, unknown>;
      const humanAt = attrs.human_active_at ?? attrs.humanActiveAt;
      const janelaMin = num(c.janelaHumanoMinutos, 30);
      if (conversation.assigneeId) motivos.push('humano_atribuido');
      else if (typeof humanAt === 'string') {
        const idadeMs = Date.now() - new Date(humanAt).getTime();
        if (Number.isFinite(idadeMs) && idadeMs < janelaMin * 60_000) {
          motivos.push('humano_ativo_recente');
        }
      }
    }

    if (bool(c.conversaResolvida, true) && conversation.status === 'resolved') {
      motivos.push('conversa_resolvida');
    }

    // ---- Condições de follow-up ----
    // Desligadas por padrão: fluxo de atendimento comum não deve mudar de
    // comportamento por causa disto.

    // A ÚLTIMA MENSAGEM É DO LEAD.
    // Ele está esperando RESPOSTA, não cobrança. Mandar "conseguiu ver?" pra
    // quem acabou de escrever é o erro que faz o lead bloquear o número. Se
    // ninguém respondeu, o problema é de atendimento, não de cadência.
    if (bool(c.leadFalouPorUltimo, false)) {
      const ultimo = conversation.messages[0]?.senderType;
      if (ultimo === 'customer') motivos.push('lead_aguarda_resposta');
      // Sem mensagem nenhuma também não cabe follow-up: não há o que retomar.
      if (!ultimo) motivos.push('conversa_sem_historico');
    }

    // TETO DE TOQUES.
    // O quarto toque não converte — só marca o número como incômodo. O
    // contador vem do run (quantas vezes já acordou), não do grafo: o mesmo
    // desenho serve pra três ou pra cinco toques. O número já conta ESTE
    // toque (1 no primeiro), então com teto N saem os toques 1..N e só o N+1 é
    // barrado — com `>=` o último toque nunca saía, e com um toque só nenhum.
    // Os despertares do envio adiado não contam (`numeroDoToque`).
    const maxToques = num(c.maxToques, 0);
    if (maxToques > 0) {
      const toque = numeroDoToque(ctx.vars);
      if (toque > maxToques) motivos.push(`teto_de_toques:${toque}`);
    }

    const bloqueadoras = Array.isArray(c.etiquetasBloqueio)
      ? (c.etiquetasBloqueio as string[]).map((t) => t.toLowerCase())
      : [];
    if (bloqueadoras.length > 0) {
      const tags = conversation.labels.map((l) => l.tag.slug.toLowerCase());
      const nomes = conversation.labels.map((l) => l.tag.name.toLowerCase());
      const achou = bloqueadoras.find((b) => tags.includes(b) || nomes.includes(b));
      if (achou) motivos.push(`etiqueta_bloqueio:${achou}`);
    }

    const horario = c.horarioComercial as
      | { inicio?: string; fim?: string; dias?: number[]; timezone?: string }
      | undefined;
    if (horario?.inicio && horario?.fim) {
      if (!dentroDoHorario(horario)) motivos.push('fora_do_horario');
    }

    if (motivos.length > 0) {
      return {
        branch: 'bloqueado',
        stop: !temSaida(node, 'bloqueado', ctx),
        stopReason: motivos.join(','),
        output: { bloqueado: true, motivos },
      };
    }
    return { output: { bloqueado: false } };
  },
};

/**
 * O nó só encerra o run se o grafo não tiver um caminho pro ramo 'bloqueado'.
 * Se o usuário desenhou uma saída pra esse caso (ex.: avisar que está fora do
 * horário), o fluxo segue por ela.
 */
function temSaida(node: FlowNode, branch: string, ctx: NodeContext): boolean {
  const edges = (ctx.vars.__edges as { source: string; branch?: string | null }[]) ?? [];
  return edges.some((e) => e.source === node.id && e.branch === branch);
}

// ============================================
// Agrupamento e mídia
// ============================================

const bufferDebounce: NodeDefinition = {
  type: 'buffer.debounce',
  label: 'Agrupar mensagens',
  description:
    'Espera o lead terminar de digitar antes de responder. Mensagens que chegam ' +
    'durante a espera entram na mesma resposta.',
  branches: [{ key: 'default', label: '' }],
  mutates: false,
  async execute(node, ctx) {
    // A espera em si acontece ANTES do run começar: o gatilho lê `segundos`
    // daqui e agenda o run pra frente, e cada mensagem nova empurra o horário.
    // Quando o motor chega neste nó, o agrupamento já terminou — o nó existe
    // pra configurar a janela e pra registrar quantas mensagens juntou.
    const msgs = Array.isArray(ctx.vars.mensagens) ? (ctx.vars.mensagens as BufferedMessage[]) : [];
    return {
      output: {
        janelaSegundos: num(cfg(node).segundos, 15),
        mensagensAgrupadas: msgs.length,
      },
    };
  },
};

const mediaTranscribe: NodeDefinition = {
  type: 'media.transcribe',
  label: 'Transcrever áudio',
  description: 'Converte os áudios recebidos em texto e junta ao conteúdo da mensagem.',
  branches: [{ key: 'default', label: '' }],
  mutates: false,
  async execute(node, ctx) {
    const msgs = Array.isArray(ctx.vars.mensagens) ? (ctx.vars.mensagens as BufferedMessage[]) : [];
    const audios = msgs.filter((m) => m.contentType === 'audio');
    if (audios.length === 0) return { output: { audios: 0 } };

    const idioma = str(cfg(node).idioma, 'pt');
    const transcricoes: string[] = [];

    for (const msg of audios) {
      try {
        const att = await prisma.attachment.findFirst({
          where: { messageId: msg.id },
          select: { id: true },
        });
        if (!att) continue;

        const material = await attachmentStorageService.materialize(att.id);
        if (!material) continue;

        const buffer = await fs.readFile(material.absolutePath);
        const r = await transcribe(
          ctx.accountId,
          buffer,
          material.mimeType ?? 'audio/ogg',
          idioma
        );
        if (r.text) transcricoes.push(r.text);
      } catch (err) {
        // Áudio que não transcreve não pode derrubar o atendimento: a IA
        // responde com o que tem (texto das outras mensagens) e o motivo fica
        // no passo, visível na tela de execuções.
        logger.warn('[flow] falha ao transcrever áudio', {
          messageId: msg.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (transcricoes.length === 0) return { output: { audios: audios.length, transcritos: 0 } };

    // As transcrições entram como mensagens do lead, na ordem — daí pra frente
    // o resto do fluxo trata áudio e texto igual.
    const novas: BufferedMessage[] = transcricoes.map((t, i) => ({
      id: `transcricao-${i}`,
      content: t,
      contentType: 'text',
      createdAt: new Date().toISOString(),
    }));

    return {
      vars: { mensagens: [...msgs.filter((m) => m.contentType !== 'audio'), ...novas] },
      output: { audios: audios.length, transcritos: transcricoes.length },
    };
  },
};

// ============================================
// Agente de IA
// ============================================

const aiAgentNode: NodeDefinition = {
  type: 'ai.agent',
  label: 'Agente de IA',
  description:
    'Roda um agente configurado (prompt + base de conhecimento) sobre a conversa. ' +
    'A saída fica disponível para os nós seguintes.',
  branches: [{ key: 'default', label: '' }],
  // Não muta o CRM: só produz texto. Por isso roda igual no modo sombra — é
  // exatamente o que se quer comparar com o n8n.
  mutates: false,
  async execute(node, ctx) {
    const c = cfg(node);
    const agentId = str(c.agentId);
    if (!agentId) return { stop: true, stopReason: 'agente_nao_configurado' };

    const texto = bufferedText(ctx.vars);
    if (!texto.trim()) return { stop: true, stopReason: 'mensagem_vazia' };

    const saidaEm = str(c.salvarEm, 'agente');
    // Item 4 (spec 16/12): num toque de follow-up o run ACORDOU sem fala nova do lead — `mensagens` ainda
    // guarda a que abriu o run (fala nova cancela o run que dorme). O turno do relatório sai com `lead`
    // vazio e o número do toque.
    const toque = numeroDoToque(ctx.vars);
    const lead = toque > 0 ? '' : texto;

    const r = await aiAgentService.run({
      accountId: ctx.accountId,
      agentId,
      tratarErroDeModelo: true,
      // Item 5: este bloco só escreve; quem envia (o "Responder no WhatsApp") fecha a oferta do turno.
      adiarOferta: true,
      userMessage: texto,
      conversationId: ctx.conversationId,
      // As duas memórias entram no contexto do agente — e dos especialistas
      // que ele consultar.
      memory: (ctx.vars.memoria ?? {}) as Record<string, unknown>,
      session: (ctx.vars.sessao ?? {}) as Record<string, unknown>,
      contactId: (ctx.vars.__contactId ?? null) as string | null,
      contato: (ctx.vars.__contato ?? null) as ContatoResumo | null,
      // Mesmo em sombra o agente de um toque de follow-up pode ter a agenda
      // ligada: sem repassar o modo, uma marcação feita aqui seria real.
      shadow: ctx.shadow,
      variables: {
        ...Object.fromEntries(
          Object.entries(ctx.vars)
            .filter(([k, v]) => !k.startsWith('__') && typeof v === 'string')
            .map(([k, v]) => [k, v as string])
        ),
        // O OBJETIVO DESTE PASSO, configurado no nó.
        //
        // É o que torna a cadência de follow-up uma sequência de objetivos e
        // não de textos prontos: o mesmo agente, com o mesmo histórico e a
        // mesma memória, escrevendo com uma intenção diferente a cada toque.
        // O prompt referencia com {{objetivo_do_passo}}.
        objetivo_do_passo: str(c.objetivo),
      },
    });

    // E1.5 — o modelo do agente falhou (descontinuado / parâmetro recusado): não
    // há texto a repassar. O passo para com o motivo à vista (o admin já foi
    // avisado pelo ai-agent.service) em vez de seguir adiante com saída vazia.
    // Ninguém transfere aqui (o bloco só escreve): o turno sai sem rota, parado por `falha_do_modelo`.
    if (r.motivoTransferencia) {
      return {
        stop: true,
        stopReason: r.motivoTransferencia,
        output: {
          agente: agentId,
          modelo: r.model,
          motivo: r.motivoTransferencia,
          erro: r.erroDoModelo,
          saiuPor: null,
          parouPor: 'falha_do_modelo',
          ...(toque > 0 ? { toque } : {}),
          turno: montarTurnoSeguro(lead, r, { resposta: null, rota: null }),
        },
      };
    }

    // Item 5 (spec 16/12): a consulta deste turno gravou a lista inteira, mas o texto deste bloco só chega
    // ao lead pelo "Responder no WhatsApp" seguinte — que pode ser barrado, adiado ou nem rodar (o lead
    // respondeu e o run foi cancelado). Até o envio vale a oferta de antes do turno; a descrição do turno
    // fica nas variáveis do run para quem enviar fechar com o texto que saiu.
    if (r.ofertaDoTurno) await voltarOfertaDeAntes(ctx, r.ofertaDoTurno);

    // E7.1 — o lead respondeu ao toque pedindo para parar (ou sem interesse): o
    // agente devolveu a rota `encerrou`. Tratar como o bloco "Atender": cancela
    // o que ainda dorme na conversa e, com `pediu_parar`, registra o opt-out. O
    // fluxo PARA aqui — o toque seguinte (o texto desta rodada incluído) não sai.
    if (r.structured?.rota === 'encerrou') {
      const motivoDoEncerramento =
        typeof r.structured.motivo_encerramento === 'string' && r.structured.motivo_encerramento
          ? r.structured.motivo_encerramento
          : null;
      const encerramento = await tratarEncerramento(ctx, motivoDoEncerramento);
      return {
        stop: true,
        stopReason: 'conversa_encerrada_pelo_agente',
        // O texto desta rodada não sai (o fluxo para aqui): a oferta fica a de antes, que já voltou acima.
        vars: { [saidaEm]: r.structured, [`${saidaEm}_texto`]: '' },
        output: {
          agente: agentId,
          modelo: r.model,
          rota: 'encerrou',
          motivoEncerramento: motivoDoEncerramento,
          encerramento,
          simulado: ctx.shadow || undefined,
          saiuPor: 'encerrou',
          ...(toque > 0 ? { toque } : {}),
          turno: montarTurnoSeguro(lead, r, { resposta: null }),
        },
      };
    }

    // A saída estruturada vira variável de primeira classe: os nós seguintes
    // leem {{agente.etapa}}, {{agente.mensagem_de_resposta}} etc.
    const valor = r.structured ?? { texto: r.text };

    // Item 5: só quem consultou deixa a descrição — um segundo "Agente de IA" no mesmo toque (um
    // classificador) não apaga a do primeiro. Ela leva a fala deste bloco: só o envio que ENTREGA esta fala
    // fecha a oferta (não o aviso fixo, nem o texto de um toque seguinte).
    const fala = typeof r.structured?.mensagem_de_resposta === 'string' ? r.structured.mensagem_de_resposta : r.text;
    return {
      vars: {
        [saidaEm]: valor,
        [`${saidaEm}_texto`]: r.text,
        ...(r.ofertaDoTurno ? { __ofertaDoToque: { ...serializarOfertaDoTurno(r.ofertaDoTurno), fala } } : {}),
      },
      output: {
        agente: agentId,
        modelo: r.model,
        tentativas: r.attempts,
        trechosUsados: r.hits.length,
        consultasAEspecialistas: r.toolCalls.filter((t) => t.name === 'consultar_especialista')
          .length,
        custoUsd: Number(r.usage.usdEstimate.toFixed(6)),
        tokens: r.usage.inputTokens + r.usage.outputTokens,
        resposta: r.text.slice(0, 1000),
        estruturado: r.structured,
        ...(r.verificador?.length ? { verificador: r.verificador } : {}),
        ...(r.tentativas?.length ? { tentativasDoVerificador: r.tentativas } : {}),
        // O bloco não tem portas: a saída é o texto, que o envio seguinte entrega (ou não).
        saiuPor: null,
        ...(toque > 0 ? { toque } : {}),
        turno: montarTurnoSeguro(lead, r),
      },
    };
  },
};

/**
 * T-035 — ATENDER COM IA: o bloco composto.
 *
 * Faz num passo o que hoje são seis: roda o agente, aplica a etapa no funil e
 * responde ao lead. Os seis eram SEMPRE os mesmos seis — o n8n é granular
 * porque serve qualquer automação; aqui o domínio é um só, e cada bloco a mais
 * é uma peça a mais pra montar e desalinhar.
 *
 * A decisão do agente deixa de ser variável lida por um nó de condição solto e
 * vira PORTA DE SAÍDA. A decisão já estava lá dentro; só não aparecia.
 *
 * Reusa os services existentes — não duplica regra. O envio passa pelo mesmo
 * caminho de sempre, então opt-out, consentimento, limite por telefone e o
 * bloqueio de IA quando há humano ativo continuam valendo sozinhos.
 */
const aiAtender: NodeDefinition = {
  type: 'ai.atender',
  label: 'Atender com IA',
  description:
    'Roda o agente, aplica a etapa no funil e responde ao lead. As decisões dele ' +
    'viram as saídas do bloco.',
  branches: [
    { key: 'respondeu', label: 'Respondeu' },
    { key: 'humano', label: 'Pediu humano' },
    { key: 'encerrou', label: 'Encerrou' },
    // T-039 — o agente marcou uma reunião nesta rodada. É por aqui que o
    // lembrete entra: "Aguardar até X horas antes" → "Responder no WhatsApp".
    { key: 'agendou', label: 'Agendou' },
  ],
  mutates: true,
  async execute(node, ctx) {
    const c = cfg(node);
    const agentId = str(c.agentId);
    if (!agentId) return { stop: true, stopReason: 'agente_nao_configurado' };

    const texto = bufferedText(ctx.vars);
    if (!texto.trim()) return { stop: true, stopReason: 'mensagem_vazia' };

    const saidaEm = str(c.salvarEm, 'agente');

    const r = await aiAgentService.run({
      accountId: ctx.accountId,
      agentId,
      tratarErroDeModelo: true,
      // Item 5: este bloco envia; a oferta do turno fecha aqui, depois do envio (ver o `finally` abaixo).
      adiarOferta: true,
      userMessage: texto,
      conversationId: ctx.conversationId,
      memory: (ctx.vars.memoria ?? {}) as Record<string, unknown>,
      session: (ctx.vars.sessao ?? {}) as Record<string, unknown>,
      contactId: (ctx.vars.__contactId ?? null) as string | null,
      contato: (ctx.vars.__contato ?? null) as ContatoResumo | null,
      // Em sombra as ferramentas de agenda fingem: o simulador mostra a
      // marcação como ela aconteceria, sem gravar no Google nem no CRM.
      shadow: ctx.shadow,
      variables: {
        ...Object.fromEntries(
          Object.entries(ctx.vars)
            .filter(([k, v]) => !k.startsWith('__') && typeof v === 'string')
            .map(([k, v]) => [k, v as string])
        ),
        objetivo_do_passo: str(c.objetivo),
      },
    });

    // Item 5 (spec 16/12): a consulta deste turno gravou a lista inteira de horários. Em QUALQUER saída
    // deste bloco — inclusive exceção — o turno fecha com o que de fato chegou ao lead (`entrega.texto`;
    // vazio = nada chegou, e volta a oferta de antes).
    const entrega = { texto: '' };
    try {
      // ---- MODELO FORA DO AR (E1.5) ----
      //
      // Descontinuado (404) ou parâmetro recusado (400): nunca silêncio. O lead
      // recebe a mensagem de transferência do spec e sai pela porta `humano`
      // (o bloco seguinte do fluxo atribui a conversa). O motivo interno fica em
      // `output.motivo` e em `vars.transferencia.motivo` — o campo formal de
      // motivo na conversa é da E3.1. O admin já foi avisado pelo ai-agent.service.
      if (r.motivoTransferencia) {
        const aviso = interpolate(str(c.mensagemAoTransferir), ctx.vars).trim();
        const envioDoAviso = aviso ? await enviar(ctx, aviso) : null;
        if (aviso && !envioDoAviso?.pararPor) entrega.texto = aviso;
        return {
          branch: 'humano',
          vars: {
            [saidaEm]: r.structured,
            [`${saidaEm}_texto`]: '',
            transferencia: { textoDoAgenteEnviado: false, motivo: r.motivoTransferencia },
          },
          output: {
            rota: 'humano',
            motivo: r.motivoTransferencia,
            erro: r.erroDoModelo,
            modelo: r.model,
            texto: aviso || null,
            textoDoAgenteEnviado: false,
            simulado: ctx.shadow || undefined,
            custoUsd: 0,
            saiuPor: 'humano',
            // O aviso não chegou ao lead (humano já tinha assumido, envio falhou): o porquê.
            ...(envioDoAviso?.pararPor ? { parouPor: envioDoAviso.pararPor } : {}),
            // Item 4 (spec 16/12): o turno no formato do relatório do simulador; `resposta` = o que o lead recebeu.
            turno: montarTurnoSeguro(texto, r, { resposta: entrega.texto || null, rota: 'humano' }),
          },
        };
      }

      const saida = (r.structured ?? { mensagem_de_resposta: r.text }) as Record<string, unknown>;
      const vars = { [saidaEm]: saida, [`${saidaEm}_texto`]: r.text };

      const rota = typeof saida.rota === 'string' ? saida.rota : null;
      const resposta = str(saida.mensagem_de_resposta, r.text).trim();
      // E3.1 — campos novos do schema provisionado. Agente antigo não os traz: null.
      const intencao = typeof saida.intencao === 'string' ? saida.intencao : null;
      const motivoDaTransferencia =
        r.motivoInternoDeTransferencia ??
        (typeof saida.motivo_transferencia === 'string' && saida.motivo_transferencia ? saida.motivo_transferencia : null);
      const motivoDoEncerramento =
        typeof saida.motivo_encerramento === 'string' && saida.motivo_encerramento ? saida.motivo_encerramento : null;

      // ---- TRAVA DE ASSUNTO SEMPRE-HUMANO ----
      //
      // Vem ANTES de qualquer envio. Cobrança, jurídico, cancelamento: assuntos
      // em que mesmo uma resposta correta é a decisão errada. O prompt não serve
      // aqui — a IA pode julgar que dá conta. Isto é código conferindo a
      // classificação dela, e o texto que ela escreveu é DESCARTADO: ele foi
      // escrito para atender, não para transferir.
      const sempreHumano = Array.isArray(c.rotasSempreHumano)
        ? (c.rotasSempreHumano as string[]).map((x) => String(x).toLowerCase())
        : [];
      if (rota && sempreHumano.includes(rota.toLowerCase())) {
        // Interpolada como o "Responder no WhatsApp" fazia ({{memoria.nome}} etc.): a frase
        // fixa do spec é texto do operador e pode levar variável.
        const aviso = interpolate(str(c.mensagemAoTransferir), ctx.vars).trim();
        // ETAPA G — `enviarTextoAoTransferir`: o texto que o agente escreveu
        // vai ANTES da transferência ("isso é urgência, procure o pronto
        // atendimento; estou te passando pra equipe"). Desligado (padrão),
        // vale a regra de sempre: o texto é descartado e só o aviso fixo sai.
        // Ligado, o aviso fixo só sai quando o agente não escreveu nada — o
        // lead não recebe duas despedidas.
        const textoDoAgenteEnviado = bool(c.enviarTextoAoTransferir, false) && resposta.length > 0;
        const textoEnviado = textoDoAgenteEnviado ? resposta : aviso;
        const envioAoTransferir = textoEnviado ? await enviar(ctx, textoEnviado) : null;
        if (textoEnviado && !envioAoTransferir?.pararPor) entrega.texto = textoEnviado;
        return {
          branch: 'humano',
          // Quem vem depois (o bloco "Avisar o lead" do template) lê daqui se
          // o lead já foi avisado pelo próprio agente.
          vars: {
            ...vars,
            transferencia: { textoDoAgenteEnviado, ...(motivoDaTransferencia ? { motivo: motivoDaTransferencia } : {}) },
          },
          output: {
            rota,
            motivo: 'assunto_sempre_humano',
            // E3.1 — por que (a chave do schema, ou o motivo interno `verificador`) e com que intenção.
            intencao,
            motivoTransferencia: motivoDaTransferencia,
            ...alertaDeTransferenciaIndevida(intencao, motivoDaTransferencia, ctx),
            // `texto` é o que o lead REALMENTE recebeu — o texto do agente (se
            // ligado) ou o aviso de transferência. É por esta chave que o
            // simulador descobre o que foi dito; sem ela o lead recebia o aviso
            // e a tela de teste não mostrava nada.
            texto: textoEnviado || null,
            textoDoAgenteEnviado,
            ...(textoDoAgenteEnviado ? {} : { respostaDescartada: resposta.slice(0, 200) }),
            ...(r.verificador?.length ? { verificador: r.verificador } : {}),
            ...(r.tentativas?.length ? { tentativasDoVerificador: r.tentativas } : {}),
            custoUsd: Number(r.usage.usdEstimate.toFixed(6)),
            saiuPor: 'humano',
            ...(envioAoTransferir?.pararPor ? { parouPor: envioAoTransferir.pararPor } : {}),
            turno: montarTurnoSeguro(texto, r, { resposta: entrega.texto || null }),
          },
        };
      }

      // ---- ETAPA NO FUNIL ----
      const etapaConfig = str(c.etapa);
      const etapa = interpolate(
        etapaConfig || (typeof saida.etapa === 'string' ? saida.etapa : ''),
        ctx.vars
      ).trim();
      const etapaResultado = etapa ? await aplicarEtapaDoFunil(ctx, etapa) : null;

      // ---- RESPOSTA ----
      const envio = resposta ? await enviar(ctx, resposta) : null;
      if (envio?.pararPor) {
        return {
          branch: 'respondeu',
          vars,
          stop: true,
          stopReason: envio.pararPor,
          output: {
            texto: resposta,
            ...etapaResultado,
            // Parou sem entregar: nenhuma porta foi tomada.
            saiuPor: null,
            parouPor: envio.pararPor,
            turno: montarTurnoSeguro(texto, r, { resposta: null }),
          },
        };
      }
      if (envio) entrega.texto = resposta;

      // ---- MARCOU REUNIÃO? ----
      //
      // A ferramenta `agendar` gravou o efeito; o bloco vira isso em saída e em
      // variável. A etapa "ao agendar" vem das REGRAS DA CONTA e é aplicada por
      // código — não depende de o modelo lembrar de devolver `etapa`. Só entra
      // se o modelo não aplicou outra nesta rodada.
      const reuniao = (r.efeitos?.agendou ?? null) as ReuniaoMarcada | null;
      let etapaDaAgenda: Awaited<ReturnType<typeof aplicarEtapaDoFunil>> | null = null;
      if (reuniao?.etapa && !etapaResultado?.etapa) {
        etapaDaAgenda = await aplicarEtapaDoFunil(ctx, reuniao.etapa);
      }

      // ---- PARA ONDE IR ----
      //
      // Reunião marcada vence tudo: o lembrete precisa nascer, e isso só acontece
      // pela porta `agendou`. Depois a rota PRÓPRIA do agente (financeiro,
      // agendamento...): é a decisão mais específica. Depois os dois sinais
      // clássicos. Uma rota com o nome de porta fixa ("respondeu") NÃO vence os
      // sinais: o modelo devolvia `rota: "respondeu"` junto de
      // `transferir_para_humano: true`, a rota ganhava e o lead que pediu humano
      // ficava com a IA.
      const pediuHumano = saida.transferir_para_humano === true;
      const encerrou = saida.resolver_conversa === true;
      const fixa = ['respondeu', 'humano', 'encerrou', 'agendou'];
      const rotaPropria = rota && !fixa.includes(rota) ? rota : null;
      const branch = reuniao
        ? 'agendou'
        : (rotaPropria ?? (pediuHumano ? 'humano' : encerrou ? 'encerrou' : (rota ?? 'respondeu')));

      // ---- ENCERROU (E3.1 / E7.1) ----
      //
      // A resposta de despedida já saiu acima (o opt-out vem DEPOIS dela: depois
      // do opt-out o envio recusa). Aqui o código cancela o que ainda estava
      // agendado e, com `pediu_parar`, tira o telefone das mensagens automáticas.
      const encerramento =
        branch === 'encerrou' ? await tratarEncerramento(ctx, motivoDoEncerramento) : null;

      return {
        branch,
        vars: reuniao ? { ...vars, agenda: reuniao } : vars,
        output: {
          texto: resposta.slice(0, 1000),
          intencao,
          motivoTransferencia: branch === 'humano' ? motivoDaTransferencia : undefined,
          motivoEncerramento: branch === 'encerrou' ? motivoDoEncerramento : undefined,
          ...(branch === 'humano' ? alertaDeTransferenciaIndevida(intencao, motivoDaTransferencia, ctx) : {}),
          ...(encerramento ? { encerramento } : {}),
          ...etapaResultado,
          ...(etapaDaAgenda ? { etapaDaAgenda } : {}),
          rota,
          ...(r.verificador?.length ? { verificador: r.verificador } : {}),
          ...(r.tentativas?.length ? { tentativasDoVerificador: r.tentativas } : {}),
          saiuPor: branch,
          simulado: ctx.shadow || undefined,
          ferramentas: r.toolCalls.length > 0 ? r.toolCalls.map((t) => t.name) : undefined,
          agendou: reuniao
            ? { quando: reuniao.rotulo, profissional: reuniao.profissional, servico: reuniao.servico, simulado: reuniao.simulado }
            : undefined,
          consultasAEspecialistas: r.toolCalls.filter((t) => t.name === 'consultar_especialista')
            .length,
          custoUsd: Number(r.usage.usdEstimate.toFixed(6)),
          tokens: r.usage.inputTokens + r.usage.outputTokens,
          turno: montarTurnoSeguro(texto, r, { resposta: resposta || null }),
        },
      };
    } finally {
      if (r.ofertaDoTurno) await fecharOfertaDoTurno(ctx, r.ofertaDoTurno, entrega.texto, 'consultada');
    }
  },
};

/**
 * E3.1 — transferência com intenção de quem queria ser atendido (agendar, dúvida,
 * preço, objeção) é a transferência que provavelmente não devia ter acontecido.
 * Não bloqueia: marca no passo e no log para a medição. Só vale com motivo que
 * não seja o de uma regra de `sempreTransferir` (item_N) — quem transfere por
 * regra do cliente transfere certo mesmo perguntando preço.
 */
function alertaDeTransferenciaIndevida(
  intencao: string | null,
  motivo: string | null,
  ctx: NodeContext
): { alertaTransferenciaIndevida?: true } {
  if (!intencao || !INTENCOES_DE_TRANSFERENCIA_INDEVIDA.includes(intencao)) return {};
  // Qualquer chave que não seja `fora_do_escopo` vem de uma regra do cliente (item_N ou a chave dele, v1.2).
  if (motivo && motivo !== 'fora_do_escopo') return {};
  logger.warn('[flow] transferência com intenção de atendimento', {
    conversationId: ctx.conversationId,
    intencao,
    motivo,
  });
  return { alertaTransferenciaIndevida: true };
}

/**
 * E7.1 — a conversa foi encerrada pelo agente (rota `encerrou`).
 *
 * - Cancela os toques de follow-up que ainda dormiam na conversa (a mensagem do
 *   lead já cancela os do turno anterior; isto fecha a corrida com o worker e
 *   qualquer outro run dormindo). O lembrete de reunião (run ancorado a evento)
 *   NÃO é follow-up e fica.
 * - `pediu_parar`: opt-out do telefone — o envio (follow-up, disparo, campanha)
 *   já consulta `isOptedOut`. `sem_interesse` e `concluido`: só o cancelamento.
 *
 * Falhar aqui não derruba o passo (a conversa tem que fechar), mas o resultado
 * volta em `output.encerramento` para a tela de execuções mostrar.
 */
async function tratarEncerramento(
  ctx: NodeContext,
  motivo: string | null
): Promise<{
  motivo: string | null;
  followupsCancelados: number;
  optOut: 'registrado' | 'ja_estava' | 'simulado' | 'sem_telefone' | 'falhou' | null;
}> {
  const pediuParar = motivo === 'pediu_parar';
  if (ctx.shadow) {
    return { motivo, followupsCancelados: 0, optOut: pediuParar ? 'simulado' : null };
  }

  let followupsCancelados = 0;
  try {
    const r = await prisma.flowRun.updateMany({
      where: {
        conversationId: ctx.conversationId,
        accountId: ctx.accountId,
        status: 'sleeping',
        agendaEventoId: null,
        id: { not: ctx.runId },
      },
      data: { status: 'skipped', stopReason: 'conversa_encerrada', runAfter: null, resumeNodeId: null, finishedAt: new Date() },
    });
    followupsCancelados = r.count;
  } catch (err) {
    logger.warn('[flow] não foi possível cancelar o follow-up ao encerrar', {
      conversationId: ctx.conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (!pediuParar) return { motivo, followupsCancelados, optOut: null };

  try {
    const conversa = await prisma.conversation.findFirst({
      where: { id: ctx.conversationId, accountId: ctx.accountId },
      select: { contact: { select: { id: true, telefone: true } } },
    });
    const telefone = conversa?.contact?.telefone;
    if (!telefone) return { motivo, followupsCancelados, optOut: 'sem_telefone' };
    if (await whatsappConsentService.isOptedOut(ctx.accountId, telefone)) {
      return { motivo, followupsCancelados, optOut: 'ja_estava' };
    }
    await whatsappConsentService.optOut(ctx.accountId, telefone, {
      contactId: conversa?.contact?.id,
      source: 'agente_encerrou',
      reason: 'Pediu para parar de receber mensagens (agente: encerrou/pediu_parar)',
    });
    return { motivo, followupsCancelados, optOut: 'registrado' };
  } catch (err) {
    logger.error('[flow] pediu_parar: o opt-out NÃO foi registrado', {
      conversationId: ctx.conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { motivo, followupsCancelados, optOut: 'falhou' };
  }
}

/**
 * Aplica uma etapa do FUNIL REAL à conversa — ou recusa, se ela não existe.
 *
 * Estrito de propósito. O caminho antigo (`resolveOrCreateTagByLabel`) criava
 * a etiqueta quando não achava: o modelo escrevia "agendado", nascia uma
 * etiqueta "agendado" fora do funil, e o kanban de verdade ficava intocado —
 * sem erro em lugar nenhum. Agora a etapa precisa existir na conta, por slug
 * ou por nome; senão nada é criado e o passo diz `etapa_desconhecida`.
 *
 * Em sombra a resolução acontece do mesmo jeito (só a escrita é suprimida):
 * o simulador precisa mostrar a mesma recusa que aconteceria em produção.
 */
async function aplicarEtapaDoFunil(
  ctx: NodeContext,
  etapa: string
): Promise<{ etapa: string | null; motivo?: string; tagId?: string; simulado?: true }> {
  const stage = await prisma.tag.findFirst({
    where: {
      accountId: ctx.accountId,
      type: 'stage',
      ativo: true,
      OR: [
        { slug: { equals: etapa, mode: 'insensitive' } },
        { name: { equals: etapa, mode: 'insensitive' } },
      ],
    },
    select: { id: true, slug: true },
  });

  if (!stage) {
    logger.warn('[flow] etapa desconhecida — nenhuma etiqueta criada', {
      accountId: ctx.accountId,
      conversationId: ctx.conversationId,
      etapa,
    });
    return { etapa, motivo: 'etapa_desconhecida' };
  }

  if (ctx.shadow) return { etapa: stage.slug, tagId: stage.id, simulado: true };

  await conversationService.addLabel(ctx.conversationId, ctx.accountId, stage.id, ctx.actorId);
  return { etapa: stage.slug, tagId: stage.id };
}

/**
 * Envia, com a mesma revalidação do nó de resposta.
 *
 * A janela de agrupamento dura segundos e a conversa pode ter mudado — um
 * atendente pode ter assumido depois que o fluxo começou. Conferir de novo
 * imediatamente antes de enviar é o que impede a IA de falar por cima dele.
 */
/**
 * Tipos que FALAM com o lead. Cada um grava em `output.texto` o que mandou, e
 * é por aqui que o simulador descobre o que foi dito.
 *
 * Vive exportado, e não como string solta dentro do simulador, porque foi
 * assim que o bug nasceu: o composto `ai.atender` passou a enviar e o
 * simulador continuou procurando só `chat.reply` — o fluxo NOVO aparecia mudo
 * na tela de teste enquanto o antigo parecia o único que funcionava. Quem
 * criar um bloco que envia precisa entrar nesta lista.
 */
export const TIPOS_QUE_ENVIAM: readonly string[] = ['chat.reply', 'ai.atender'];

/**
 * Item 5 (spec 16/12) — fecha o turno que consultou horários com o texto que o lead RECEBEU (vazio = nada
 * chegou a ele). Nunca derruba o atendimento: falhou, a oferta fica como estava gravada.
 */
async function fecharOfertaDoTurno(
  ctx: NodeContext,
  t: OfertaDoTurno,
  entregue: string,
  gravada: 'consultada' | 'antes'
): Promise<'sem_horario' | 'incerto' | 'vistos' | null> {
  try {
    const r = await agendaService.fecharOfertaDoTurno(t, entregue, gravada);
    return r.leitura.tipo;
  } catch (err) {
    logger.warn('[flow] não foi possível ajustar a oferta de horários ao que o lead viu', {
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Item 5 — o texto do "Agente de IA" ainda não saiu: até o envio vale a oferta de antes do turno. */
async function voltarOfertaDeAntes(ctx: NodeContext, t: OfertaDoTurno): Promise<void> {
  try {
    await agendaService.trocarOfertaSe({ lugar: t.lugar, esperado: t.consultada.consultadoEm, nova: t.antes });
  } catch (err) {
    logger.warn('[flow] não foi possível voltar a oferta de antes até o envio do toque', {
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Para comparar a fala do agente com o texto enviado (a interpolação só junta texto em volta). */
const semEspacosExtras = (t: string): string => t.replace(/\s+/g, ' ').trim();

/**
 * Item 5 — o "Responder no WhatsApp" entregou `texto`: se é a fala de um "Agente de IA" deste run que
 * consultou horários, fica a oferta que o texto mostra (fala sem horário da oferta: fica a de antes, que
 * já está gravada). Devolve `true` quando a descrição deve ser limpa (a fala saiu e o turno fechou, ou a
 * descrição não é desta conversa); um envio que não leva a fala (um aviso fixo antes da resposta) a deixa
 * para o envio seguinte, e uma falha ao gravar também (o próximo envio da mesma fala tenta de novo).
 */
async function fecharOfertaDoToque(ctx: NodeContext, texto: string): Promise<boolean> {
  const bruta = ctx.vars.__ofertaDoToque as { fala?: unknown } | null | undefined;
  const lida = lerOfertaDoTurno(bruta);
  if (!lida) return false;
  // O LUGAR nunca vem das variáveis: um bloco do fluxo pode gravar qualquer coisa nelas (o "Chamar API"
  // aceita qualquer `salvarEm`). A oferta trocada é sempre a desta conversa, desta conta, neste modo.
  if (lida.lugar.accountId !== ctx.accountId || lida.lugar.conversationId !== ctx.conversationId || lida.lugar.shadow !== ctx.shadow) {
    logger.warn('[flow] descrição da oferta do toque não é desta conversa; ignorada', {
      conversationId: ctx.conversationId,
      runId: ctx.runId,
    });
    return true;
  }
  const fala = typeof bruta?.fala === 'string' ? semEspacosExtras(bruta.fala) : '';
  if (!fala || !semEspacosExtras(texto).includes(fala)) return false;
  const t: OfertaDoTurno = {
    ...lida,
    lugar: { accountId: ctx.accountId, conversationId: ctx.conversationId, chaveDeSombra: null, shadow: ctx.shadow },
  };
  return (await fecharOfertaDoTurno(ctx, t, texto, 'antes')) !== null;
}

/**
 * Qual toque da cadência é este (1 no primeiro). `__toque` é quantas vezes o run acordou (`wakeCount`);
 * o envio de um toque adiado pela política (E7.4: janela de horário, teto) também acorda o run — no
 * mesmo bloco — e `__fuAdiado` conta esses despertares (só cresce). Sem descontar, depois de um adiamento
 * a guarda `maxToques` barrava o último toque e o relatório numerava errado os seguintes.
 */
export function numeroDoToque(vars: Record<string, unknown>): number {
  return Math.max(0, num(vars.__toque, 0) - num(vars.__fuAdiado, 0));
}

async function enviar(
  ctx: NodeContext,
  texto: string
): Promise<{ pararPor?: string; messageId?: string }> {
  if (ctx.shadow) return {};

  const atual = await prisma.conversation.findFirst({
    where: { id: ctx.conversationId, accountId: ctx.accountId },
    select: { assigneeId: true },
  });
  if (atual?.assigneeId) return { pararPor: 'humano_assumiu_durante_o_fluxo' };

  const r = await whatsappSendService.send(ctx.accountId, {
    conversationId: ctx.conversationId,
    type: 'text',
    content: texto,
    sender_type: 'ai_bot',
    metadata: { flowId: ctx.flowId, runId: ctx.runId },
  });

  return r.status === 'failed'
    ? { pararPor: `envio_falhou:${r.error?.code ?? 'erro'}` }
    : { messageId: r.messageId };
}

// ============================================
// Lógica
// ============================================

const logicSwitch: NodeDefinition = {
  type: 'logic.switch',
  label: 'Condição',
  description: 'Segue caminhos diferentes conforme o valor de uma variável.',
  branches: [{ key: 'default', label: 'Senão' }],
  mutates: false,
  async execute(node, ctx) {
    const c = cfg(node);
    const caminho = str(c.variavel);
    const bruto = readPath(ctx.vars, caminho);
    const valor = typeof bruto === 'string' ? bruto : JSON.stringify(bruto ?? null);

    const casos = Array.isArray(c.casos)
      ? (c.casos as { valor: string; branch: string }[])
      : [];
    const achou = casos.find(
      (caso) => String(caso.valor).toLowerCase() === String(valor).toLowerCase()
    );

    return {
      branch: achou?.branch,
      output: { variavel: caminho, valor, ramo: achou?.branch ?? 'default' },
    };
  },
};

// ============================================
// Ações no CRM
// ============================================

const crmApplyStage: NodeDefinition = {
  type: 'crm.apply_stage',
  label: 'Aplicar etapa',
  description: 'Aplica uma etiqueta/etapa do funil à conversa (aparece no kanban).',
  branches: [{ key: 'default', label: '' }],
  mutates: true,
  async execute(node, ctx) {
    const c = cfg(node);
    const etapa = interpolate(str(c.etapa), ctx.vars).trim();
    if (!etapa) return { output: { pulado: 'etapa_vazia' } };

    return { output: await aplicarEtapaDoFunil(ctx, etapa) };
  },
};

const crmUpdateContact: NodeDefinition = {
  type: 'crm.update_contact',
  label: 'Salvar informações',
  description:
    'Grava o que a IA apurou. Em "lead" o dado vale para SEMPRE, entre conversas ' +
    '({{memoria.campo}}). Em "conversa" vale só até esta conversa encerrar ' +
    '({{sessao.campo}}).',
  branches: [{ key: 'default', label: '' }],
  mutates: true,
  async execute(node, ctx) {
    const c = cfg(node);
    const campos = (c.campos ?? {}) as Record<string, string>;
    const valores: Record<string, unknown> = {};
    for (const [chave, template] of Object.entries(campos)) {
      const v = interpolate(String(template), ctx.vars).trim();
      if (v) valores[chave] = v;
    }
    if (Object.keys(valores).length === 0) return { output: { pulado: 'nada_a_salvar' } };

    // 'lead' = longo prazo (fica no contato, sobrevive à conversa).
    // 'conversa' = curto prazo (morre junto com ela).
    const destino = str(c.destino, 'lead') === 'conversa' ? 'conversa' : 'lead';
    const contactId = (ctx.vars.__contactId ?? null) as string | null;

    if (ctx.shadow) return { output: { simulado: true, destino, valores } };

    if (destino === 'conversa' || !contactId) {
      await conversationService.setCustomAttributes(
        ctx.conversationId,
        ctx.accountId,
        valores,
        ctx.actorId
      );
      // Reflete no run atual: um nó seguinte que leia {{sessao.x}} tem que ver
      // o que acabou de ser gravado.
      return {
        vars: { sessao: { ...((ctx.vars.sessao ?? {}) as Record<string, unknown>), ...valores } },
        output: { destino: contactId ? destino : 'conversa (sem contato vinculado)', valores },
      };
    }

    const contato = await prisma.contact.findFirst({
      where: { id: contactId, accountId: ctx.accountId },
      select: { customAttributes: true },
    });
    const atuais = (contato?.customAttributes ?? {}) as Record<string, unknown>;
    await prisma.contact.update({
      where: { id: contactId },
      data: { customAttributes: { ...atuais, ...valores } as object },
    });

    return {
      vars: { memoria: { ...((ctx.vars.memoria ?? {}) as Record<string, unknown>), ...valores } },
      output: { destino, valores },
    };
  },
};

/**
 * O bloco de envio de um toque de follow-up: o `fuN_envia` do template (ids
 * fixos, é o que faz agente antigo ser pego sem re-provisionar) ou qualquer
 * `chat.reply` com `followup: true` no config.
 */
export function ehEnvioDeFollowup(node: FlowNode): boolean {
  return /^fu\d+_envia$/.test(node.id) || cfg(node).followup === true;
}

/** Quantas vezes um toque pode ser adiado (janela de horário, teto) antes de ser descartado. */
const MAX_ADIAMENTOS_DO_TOQUE = 3;

/**
 * E7.4 — antes de enviar o toque: janela de 24 h, janela de horário e teto
 * diário da conta (ver `followup-politica.ts`). Devolve o resultado do nó
 * quando o envio é barrado (adiado ou descartado), ou null para enviar.
 */
async function barrarFollowup(ctx: NodeContext, texto: string): Promise<NodeResult | null> {
  const a = await followupPolitica.avaliar(ctx.accountId, ctx.conversationId);
  const v = a.veredito;
  if (v.ok) return null;

  const adiamentos = num(ctx.vars.__fuAdiado, 0);
  const base = {
    texto,
    barrado: v.motivo,
    detalhe: v.detalhe,
    canal: a.canal,
    enviadosHoje: a.enviadosHoje,
    tetoDiario: a.tetoDiario,
  };
  logger.info('[flow] toque de follow-up não enviado', {
    accountId: ctx.accountId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    motivo: v.motivo,
    detalhe: v.detalhe,
  });

  if (v.retomarEm && adiamentos < MAX_ADIAMENTOS_DO_TOQUE) {
    // Dorme e acorda NESTE bloco (como o lembrete): a conversa pode ter mudado,
    // e a mensagem do lead cancela os runs que dormem.
    return {
      sleep: { until: v.retomarEm, retomarAqui: true },
      vars: { __fuAdiado: adiamentos + 1 },
      output: { ...base, adiadoPara: v.retomarEm.toISOString() },
    };
  }
  return { stop: true, stopReason: `followup_${v.motivo}`, output: base };
}

const chatReply: NodeDefinition = {
  type: 'chat.reply',
  label: 'Responder no WhatsApp',
  description: 'Envia a resposta ao lead como mensagem da IA.',
  branches: [{ key: 'default', label: '' }],
  mutates: true,
  async execute(node, ctx) {
    const c = cfg(node);
    // ETAPA G — `soSeAgenteNaoFalou`: o aviso fixo de transferência só sai
    // quando o bloco "Atender com IA" NÃO mandou o texto do próprio agente
    // (ver `enviarTextoAoTransferir`). Sem isto o lead recebia a orientação
    // do agente E a frase fixa, uma atrás da outra.
    if (bool(c.soSeAgenteNaoFalou, false)) {
      const t = ctx.vars.transferencia as { textoDoAgenteEnviado?: boolean } | undefined;
      if (t?.textoDoAgenteEnviado === true) return { output: { pulado: 'agente_ja_avisou' } };
    }
    const texto = interpolate(str(c.texto, '{{agente.mensagem_de_resposta}}'), ctx.vars).trim();
    if (!texto) return { output: { pulado: 'resposta_vazia' } };

    if (ctx.shadow) {
      const fechou = await fecharOfertaDoToque(ctx, texto);
      return { ...(fechou ? { vars: { __ofertaDoToque: null } } : {}), output: { simulado: true, texto } };
    }

    // REVALIDAÇÃO: a janela de agrupamento dura segundos e a conversa pode ter
    // mudado nesse meio-tempo — um atendente pode ter assumido depois que o
    // fluxo começou. Checar de novo aqui, imediatamente antes de enviar, é o
    // que impede a IA de falar por cima do humano.
    const atual = await prisma.conversation.findFirst({
      where: { id: ctx.conversationId, accountId: ctx.accountId },
      select: { assigneeId: true, status: true },
    });
    if (atual?.assigneeId) {
      return { stop: true, stopReason: 'humano_assumiu_durante_o_fluxo', output: { texto } };
    }

    // E7.4 — POLÍTICA DE ENVIO DO FOLLOW-UP, conferida aqui, no envio, para
    // todos os agentes (inclusive os provisionados antes da regra existir).
    const ehFollowup = ehEnvioDeFollowup(node);
    if (ehFollowup) {
      const barrado = await barrarFollowup(ctx, texto);
      if (barrado) return barrado;
    }

    const r = await whatsappSendService.send(ctx.accountId, {
      conversationId: ctx.conversationId,
      type: 'text',
      content: texto,
      sender_type: 'ai_bot',
      metadata: { flowId: ctx.flowId, runId: ctx.runId, ...(ehFollowup ? { followup: true } : {}) },
    });

    // Item 5: o texto saiu — se foi o de um "Agente de IA" que consultou horários, fica a oferta que ele mostra.
    const fechou = r.status !== 'failed' && (await fecharOfertaDoToque(ctx, texto));
    return {
      stop: r.status === 'failed',
      stopReason: r.status === 'failed' ? `envio_falhou:${r.error?.code ?? 'erro'}` : undefined,
      ...(fechou ? { vars: { __ofertaDoToque: null } } : {}),
      output: { texto, messageId: r.messageId, status: r.status, erro: r.error ?? null },
    };
  },
};

/**
 * Já tem humano na conversa? Atendente atribuído, ou atividade humana recente
 * (`human_active_at`, na mesma janela de 30 min da guarda de entrada).
 */
async function humanoJaTemAConversa(ctx: NodeContext): Promise<{ assigneeId: string | null } | null> {
  const atual = await prisma.conversation.findFirst({
    where: { id: ctx.conversationId, accountId: ctx.accountId },
    select: { assigneeId: true, customAttributes: true },
  });
  if (!atual) return null;
  if (atual.assigneeId) return { assigneeId: atual.assigneeId };
  const attrs = (atual.customAttributes ?? {}) as Record<string, unknown>;
  const humanAt = attrs.human_active_at ?? attrs.humanActiveAt;
  if (typeof humanAt === 'string') {
    const idadeMs = Date.now() - new Date(humanAt).getTime();
    if (Number.isFinite(idadeMs) && idadeMs < 30 * 60_000) return { assigneeId: null };
  }
  return null;
}

const chatAssignHuman: NodeDefinition = {
  type: 'chat.assign_human',
  label: 'Transferir para humano',
  description:
    'Atribui a conversa a um atendente disponível e reabre para atendimento. Com um ' +
    'time escolhido, só atendentes daquele time entram.',
  branches: [
    { key: 'default', label: 'Transferiu' },
    { key: 'sem_atendente', label: 'Ninguém disponível' },
  ],
  mutates: true,
  async execute(node, ctx) {
    const teamId = str(cfg(node).teamId).trim() || null;

    // UM HUMANO PODE TER ASSUMIDO DURANTE O TURNO (o agrupamento e o agente levam
    // segundos). Atribuir por cima o tiraria da conversa — o bloco "Avisar o lead",
    // que já conferia isso antes de falar, saiu do desenho. A etapa (aplicada antes
    // deste bloco) fica registrada; a conversa continua com quem já está nela.
    if (!ctx.shadow) {
      const humano = await humanoJaTemAConversa(ctx);
      if (humano) {
        return {
          output: { transferido: false, motivo: 'humano_ja_assumiu', atendenteId: humano.assigneeId },
        };
      }
    }

    const disponiveis = await agentAvailabilityService.listOnline(ctx.accountId);

    // ---- SEM TIME: o comportamento de sempre ----
    if (!teamId) {
      if (disponiveis.length === 0) {
        return {
          branch: 'sem_atendente',
          output: { transferido: false, motivo: 'nenhum_atendente_online' },
        };
      }

      // Sorteio simples, como o `Sortear_Agente1` do n8n. Distribuição por
      // carga fica pra quando houver dado de carga confiável — sorteio é
      // previsível e não cria fila fantasma.
      const escolhido = disponiveis[Math.floor(Math.random() * disponiveis.length)];

      if (ctx.shadow) {
        return { output: { simulado: true, atendente: escolhido.email, assigneeId: escolhido.id } };
      }

      await conversationService.assign(
        ctx.conversationId,
        ctx.accountId,
        escolhido.id,
        ctx.actorId
      );
      await conversationService.updateStatus(ctx.conversationId, ctx.accountId, 'open', ctx.actorId);

      return {
        output: { atendente: escolhido.email, atendenteId: escolhido.id, assigneeId: escolhido.id },
      };
    }

    // ---- COM TIME: é o que transforma "rota" em "departamento" ----
    //
    // `financeiro → time Financeiro` só é possível se o bloco souber de time.
    // Time de outra conta (ou apagado) não derruba o atendimento: cai em
    // "ninguém disponível", que é a porta que o desenho já trata.
    const time = await prisma.team.findFirst({
      where: { id: teamId, accountId: ctx.accountId },
      select: {
        id: true,
        name: true,
        members: { where: { user: { status: 'active' } }, select: { userId: true } },
      },
    });
    if (!time) {
      logger.warn('[flow] time da transferência não existe nesta conta', {
        accountId: ctx.accountId,
        teamId,
      });
      return {
        branch: 'sem_atendente',
        output: { transferido: false, motivo: 'time_nao_encontrado', teamId },
      };
    }

    // 1º online ∩ membros ativos do time; 2º rodízio do time (quem está
    // online é preferência, não exigência — o time existe pra receber a
    // conversa mesmo quando ninguém está com a tela aberta).
    const membros = new Set(time.members.map((m) => m.userId));
    const onlineDoTime = disponiveis.filter((u) => membros.has(u.id));
    let escolhido: { id: string; email: string } | null =
      onlineDoTime.length > 0
        ? onlineDoTime[Math.floor(Math.random() * onlineDoTime.length)]
        : null;
    let criterio: 'online_do_time' | 'rodizio_do_time' = 'online_do_time';

    if (!escolhido) {
      const rodizio = await teamService.pickAssignee(time.id, ctx.accountId);
      if (rodizio) {
        escolhido = { id: rodizio.id, email: rodizio.email };
        criterio = 'rodizio_do_time';
      }
    }

    if (!escolhido) {
      return {
        branch: 'sem_atendente',
        output: {
          transferido: false,
          motivo: 'time_sem_atendente',
          teamId: time.id,
          teamNome: time.name,
        },
      };
    }

    const saida = {
      teamId: time.id,
      teamNome: time.name,
      assigneeId: escolhido.id,
      atendente: escolhido.email,
      atendenteId: escolhido.id,
      criterio,
    };

    if (ctx.shadow) return { output: { simulado: true, ...saida } };

    await conversationService.assignToTeam(ctx.conversationId, ctx.accountId, time.id, ctx.actorId);
    await conversationService.assign(ctx.conversationId, ctx.accountId, escolhido.id, ctx.actorId);
    await conversationService.updateStatus(ctx.conversationId, ctx.accountId, 'open', ctx.actorId);

    return { output: saida };
  },
};

const chatResolve: NodeDefinition = {
  type: 'chat.resolve',
  label: 'Resolver conversa',
  description: 'Encerra a conversa marcando que foi resolvida pela IA.',
  branches: [{ key: 'default', label: '' }],
  mutates: true,
  async execute(node, ctx) {
    const c = cfg(node);
    const outcome = str(c.outcome, 'resolved') as 'resolved' | 'lost' | 'spam';

    if (ctx.shadow) return { output: { simulado: true, outcome } };

    // A conversa morre, o que se aprendeu nela não: resumo e etapa final vão
    // pro contato ANTES do resolve, e é daí que sai o "última conversa" de
    // quando a pessoa voltar. Falhar aqui não pode impedir o encerramento.
    const ultima = await guardarUltimaConversaNoContato(ctx).catch((err) => {
      logger.warn('[flow] não foi possível guardar a última conversa no contato', {
        conversationId: ctx.conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });

    await conversationService.resolve(ctx.conversationId, ctx.accountId, {
      resolvedBy: 'ai',
      userId: ctx.actorId,
      outcome,
      reason: str(c.motivo, 'Encerrada pelo fluxo de atendimento IA'),
      sendCsatToCustomer: bool(c.pedirCsat, false),
      resolvedByUserId: null,
    } as Parameters<typeof conversationService.resolve>[2]);

    return {
      stop: true,
      stopReason: 'conversa_resolvida',
      output: { outcome, ultimaConversa: ultima },
    };
  },
};

/** Chave de controle no contato: como terminou a última conversa. O `_` a tira da memória editável. */
const CHAVE_ULTIMA_CONVERSA = '_ultima_conversa';

/**
 * Copia `_resumo_conversa` (se houver) + etapa atual + data para
 * `Contact.customAttributes._ultima_conversa`.
 */
async function guardarUltimaConversaNoContato(
  ctx: NodeContext
): Promise<{ resumo: string | null; etapa: string | null; em: string } | null> {
  const conversa = await prisma.conversation.findFirst({
    where: { id: ctx.conversationId, accountId: ctx.accountId },
    select: {
      contactId: true,
      customAttributes: true,
      labels: { select: { tag: { select: { slug: true, type: true } } } },
    },
  });
  if (!conversa?.contactId) return null;

  const attrs = (conversa.customAttributes ?? {}) as Record<string, unknown>;
  const guardado = attrs._resumo_conversa as { texto?: unknown } | undefined;
  const resumo = typeof guardado?.texto === 'string' && guardado.texto.trim() ? guardado.texto.trim() : null;
  const etapa = conversa.labels.find((l) => l.tag.type === 'stage')?.tag.slug ?? null;
  const registro = { resumo, etapa, em: new Date().toISOString() };

  const contato = await prisma.contact.findFirst({
    where: { id: conversa.contactId, accountId: ctx.accountId },
    select: { customAttributes: true },
  });
  if (!contato) return null;

  const atuais = (contato.customAttributes ?? {}) as Record<string, unknown>;
  await prisma.contact.update({
    where: { id: conversa.contactId },
    data: { customAttributes: { ...atuais, [CHAVE_ULTIMA_CONVERSA]: registro } as object },
  });
  return registro;
}

// ============================================
// Integração externa
// ============================================

const httpRequest: NodeDefinition = {
  type: 'http.request',
  label: 'Chamar API externa',
  description: 'Faz uma requisição HTTP (para manter integrações que vivem fora do CRM).',
  branches: [
    { key: 'default', label: 'Sucesso' },
    { key: 'erro', label: 'Erro' },
  ],
  mutates: true,
  async execute(node, ctx) {
    const c = cfg(node);
    const url = interpolate(str(c.url), ctx.vars).trim();
    if (!url) return { branch: 'erro', output: { erro: 'url_vazia' } };

    const metodo = str(c.metodo, 'POST').toUpperCase();
    const corpo = c.corpo ? interpolate(JSON.stringify(c.corpo), ctx.vars) : undefined;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...((c.headers as Record<string, string>) ?? {}),
    };

    if (ctx.shadow) return { output: { simulado: true, url, metodo } };

    try {
      // safeFetch: o mesmo guarda de SSRF que o webhook outbound usa. A URL vem
      // de campo livre da tela, então não pode alcançar rede interna.
      const res = await safeFetch(url, {
        method: metodo,
        headers,
        body: metodo === 'GET' ? undefined : corpo,
        signal: AbortSignal.timeout(num(c.timeoutMs, 10_000)),
      });
      const texto = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(texto);
      } catch {
        /* resposta não-JSON é normal */
      }

      const salvarEm = str(c.salvarEm);
      return {
        branch: res.ok ? undefined : 'erro',
        vars: salvarEm && json ? { [salvarEm]: json } : undefined,
        output: { url, metodo, status: res.status, resposta: texto.slice(0, 2000) },
      };
    } catch (err) {
      return {
        branch: 'erro',
        output: { url, erro: err instanceof Error ? err.message : String(err) },
      };
    }
  },
};

const flowWait: NodeDefinition = {
  type: 'flow.wait',
  label: 'Esperar',
  description: 'Pausa antes do próximo passo.',
  branches: [{ key: 'default', label: '' }],
  mutates: false,
  async execute(node, ctx) {
    const segundos = Math.min(num(cfg(node).segundos, 5), 60);
    // No simulador a espera curta acontece DE VERDADE: é o ritmo que o lead vai
    // sentir, e pular aqui era o que fazia a simulação parecer mais rápida que
    // o atendimento. Só espera longa (acima do teto do simulador) é pulada.
    if (ctx.vars.__simulador && segundos > MAX_ESPERA_SIMULADOR_S) {
      return { output: { segundos, pulado: 'simulador', duracao: duracaoLegivel(segundos, 'segundos') } };
    }
    await new Promise((r) => setTimeout(r, segundos * 1000));
    return { output: { segundos } };
  },
};

/**
 * Espera longa: HORAS OU DIAS, dormindo.
 *
 * O `flow.wait` existente trava o processo e é limitado a 60s — serve pra dar
 * ritmo humano dentro de uma conversa. Este é outra coisa: suspende a execução
 * e devolve à fila na hora marcada. Segurar um processo por dois dias não é
 * opção, e o run precisa sobreviver a restart e a deploy.
 */
const flowAguardar: NodeDefinition = {
  type: 'flow.aguardar',
  label: 'Aguardar',
  description:
    'Espera e continua do ponto seguinte. Segundos dão ritmo dentro da conversa; ' +
    'horas ou dias suspendem o atendimento e retomam depois — é o que permite ' +
    'follow-up sem segurar processo nenhum.',
  branches: [{ key: 'default', label: '' }],
  mutates: false,
  async execute(node, ctx) {
    const c = cfg(node);
    if (str(c.modo) === 'antes_da_reuniao') return aguardarAntesDaReuniao(node, ctx);

    const valor = Math.max(1, num(c.valor, 1));
    const unidade = str(c.unidade, 'dias');
    const ms = valor * (UNIDADES[unidade] ?? UNIDADES.dias);

    // Teto de 60 dias: espera maior que isso não é follow-up, é campanha de
    // reativação — que tem outra régua de consentimento.
    let quando = new Date(Date.now() + Math.min(ms, 60 * UNIDADES.dias));

    // ESPERA CURTA: segura o processo, que é o que o antigo bloco "Esperar"
    // fazia. Acontece de verdade no simulador também — é o ritmo que o lead vai
    // sentir, e pular aqui fazia a simulação parecer mais rápida que o
    // atendimento real.
    if (unidade === 'segundos' && ms <= LIMITE_SEGURAR_MS) {
      await new Promise((r) => setTimeout(r, ms));
      return { output: { esperou: duracaoLegivel(valor, unidade) } };
    }

    // No simulador ninguém vai esperar dois dias olhando a tela. O passo diz
    // quanto tempo teria passado, pra tela mostrar "pulado (2 dias)".
    if (ctx.vars.__simulador) {
      return {
        output: {
          retomaEm: quando.toISOString(),
          pulado: 'simulador',
          duracao: duracaoLegivel(valor, unidade),
        },
      };
    }

    // Dispersão: sem isto, 200 follow-ups saem às 09:00:00 em ponto — que é
    // exatamente o padrão que marca o número como robô. Entra ANTES de
    // encaixar na janela: somada depois, empurrava um toque marcado para o
    // último minuto do expediente para fora dele, e a guarda o descartava.
    // (O encaixe anda de 30 em 30 min a partir de `quando`, então a dispersão
    // sobrevive a ele.)
    const jitterMs = Math.floor(Math.random() * num(c.dispersaoMinutos, 12) * 60_000);
    quando = new Date(quando.getTime() + jitterMs);

    const horario = c.horarioComercial as JanelaComercial | undefined;
    if (horario?.inicio && horario?.fim) {
      quando = proximaJanelaUtil(quando, horario);
    }

    return {
      sleep: { until: quando },
      output: { retomaEm: quando.toISOString(), esperou: `${valor} ${unidade}` },
    };
  },
};

/**
 * "Até X horas antes da reunião" — o lembrete.
 *
 * Diferente da espera por duração em três coisas, e as três são o que faz um
 * lembrete ser confiável:
 *
 * 1. O alvo é relativo à REUNIÃO, não a agora. Vem de `{{agenda.inicio}}`,
 *    que o bloco "Atender com IA" gravou ao sair por `agendou`.
 * 2. O run dorme e ACORDA NESTE MESMO BLOCO (`retomarAqui`), que confere a
 *    reunião de novo — no Google, se ela vive lá. Cancelada: o fluxo para
 *    aqui, sem lembrete órfão. Remarcada: dorme de novo pra nova hora.
 * 3. O run fica ancorado à reunião (`agendaEventoId`): o lead mandar
 *    mensagem cancela follow-up, mas não cancela lembrete.
 */
async function aguardarAntesDaReuniao(node: FlowNode, ctx: NodeContext): Promise<NodeResult> {
  const c = cfg(node);
  const horas = Math.min(Math.max(num(c.antesHoras, 24), 1), 24 * 7);
  // E7.2 — consulta marcada para menos de `antesHoras`: lembrete `antesHorasCurto`
  // antes (padrão 2 h); a menos de `minimoHoras` (padrão 3 h), nenhum. Ver lembrete.ts.
  const minimoHoras = Math.max(num(c.minimoHoras, 3), 0);
  const curtoHoras = Math.min(Math.max(num(c.antesHorasCurto, 2), 0.5), horas);
  const agenda = (ctx.vars.agenda ?? null) as ReuniaoMarcada | null;
  if (!agenda?.eventoId || !agenda.inicio) {
    return { stop: true, stopReason: 'sem_reuniao', output: { motivo: 'nenhuma reunião marcada neste atendimento' } };
  }

  // No simulador a reunião não foi gravada (sombra): a variável é a verdade.
  // Em produção, a reunião vive no banco e talvez no Google — é lá que se
  // confere se ela ainda existe e a que horas.
  let inicio = new Date(agenda.inicio);
  if (!ctx.vars.__simulador && !agenda.simulado) {
    const estado = await agendaService.estadoDaReuniao(ctx.accountId, agenda.eventoId);
    if (estado.status !== 'scheduled') {
      return {
        stop: true,
        stopReason: 'reuniao_cancelada',
        vars: { __aguardandoReuniao: null },
        output: { reuniao: agenda.rotulo, motivo: 'a reunião foi cancelada' },
      };
    }
    if (estado.inicio && estado.inicio.getTime() !== inicio.getTime()) inicio = estado.inicio;
  }

  // E7.3 — como o lead lê o nome do profissional: `nomeExibicao` ("Dra. Natiele")
  // ou, sem ele, o nome do usuário. Resolvido a cada passagem (a tela pode ter mudado).
  const profissionalExibicao = await nomeDeExibicao(ctx, agenda);
  const agendaAtual: ReuniaoMarcada & { profissionalExibicao: string } = {
    ...agenda,
    inicio: inicio.toISOString(),
    profissionalExibicao,
  };
  const legivel = duracaoLegivel(horas, 'horas');

  const plano = planejarLembrete({
    inicio,
    agora: new Date(),
    antesHoras: horas,
    curtoHoras,
    minimoHoras,
    eventoId: agenda.eventoId,
    guardado: (ctx.vars.__lembrete ?? null) as LembreteGuardado | null,
  });

  if (!plano.alvo) {
    return {
      stop: true,
      stopReason: 'sem_lembrete_antecedencia_curta',
      vars: { agenda: agendaAtual, __aguardandoReuniao: null, __lembrete: null },
      output: {
        reuniao: agendaAtual.rotulo,
        motivo: `a consulta é daqui a menos de ${minimoHoras} h: nenhum lembrete`,
      },
    };
  }
  const alvo = plano.alvo;
  const antes = plano.regra === 'curto' ? duracaoLegivel(curtoHoras, 'horas') : legivel;

  if (alvo.getTime() <= Date.now()) {
    // Já é hora (a retomada chegou no alvo): segue para o lembrete.
    return {
      vars: { agenda: agendaAtual, __aguardandoReuniao: null, __lembrete: null },
      output: { reuniao: agendaAtual.rotulo, antes, seguiu: 'ja_era_hora' },
    };
  }

  if (ctx.vars.__simulador) {
    return {
      vars: { agenda: agendaAtual },
      output: { reuniao: agendaAtual.rotulo, antes, regra: plano.regra, retomaEm: alvo.toISOString(), pulado: 'simulador', duracao: `${antes} antes da reunião` },
    };
  }

  const guardado: LembreteGuardado = { eventoId: agenda.eventoId, inicio: inicio.toISOString(), alvo: alvo.toISOString() };
  return {
    sleep: { until: alvo, retomarAqui: true },
    vars: { agenda: agendaAtual, __aguardandoReuniao: agenda.eventoId, __lembrete: guardado },
    output: { reuniao: agendaAtual.rotulo, antes, regra: plano.regra, retomaEm: alvo.toISOString(), esperou: `até ${antes} antes da reunião` },
  };
}

/** `nomeExibicao` do profissional (E7.3); sem ele, o nome do usuário que veio com a reunião. */
async function nomeDeExibicao(ctx: NodeContext, agenda: ReuniaoMarcada): Promise<string> {
  if (!agenda.profissionalId || ctx.vars.__simulador || agenda.simulado) return agenda.profissional;
  try {
    const p = await prisma.agendaProfissional.findFirst({
      where: { userId: agenda.profissionalId, accountId: ctx.accountId },
      select: { nomeExibicao: true },
    });
    return p?.nomeExibicao?.trim() || agenda.profissional;
  } catch (err) {
    logger.warn('[flow] não foi possível ler o nome de exibição do profissional', {
      accountId: ctx.accountId,
      error: err instanceof Error ? err.message : String(err),
    });
    return agenda.profissional;
  }
}

const UNIDADES: Record<string, number> = {
  segundos: 1_000,
  minutos: 60_000,
  horas: 3_600_000,
  dias: 86_400_000,
};

/**
 * Até aqui a espera SEGURA o processo; daí pra cima, dorme.
 *
 * São dois mecanismos e a escolha é técnica, não preferência de quem monta:
 * segurar por dois dias não é opção (o run precisa sobreviver a restart e
 * deploy), e dormir por cinco segundos custaria um ciclo do worker (até 5s)
 * sobre uma espera de 5s — o ritmo dentro da conversa iria pro brejo.
 *
 * Só vale pra unidade SEGUNDOS. Um minuto já é tempo demais pra prender um
 * processo, e quem escolhe "minutos" está pensando em cadência, não em ritmo
 * de conversa.
 */
const LIMITE_SEGURAR_MS = 60_000;

/** Acima disto o `flow.wait` é pulado no simulador em vez de segurar a tela. */
const MAX_ESPERA_SIMULADOR_S = 120;

/** "1 dia", "2 dias", "3 horas" — o texto que o card do simulador mostra. */
export function duracaoLegivel(valor: number, unidade: string): string {
  const singular: Record<string, string> = {
    segundos: 'segundo',
    minutos: 'minuto',
    horas: 'hora',
    dias: 'dia',
  };
  const conhecida = unidade in UNIDADES || unidade === 'segundos';
  const plural = conhecida ? unidade : 'dias';
  const nome = valor === 1 ? (singular[plural] ?? plural) : plural;
  return `${valor} ${nome}`;
}

// `proximaJanelaUtil` mudou para ./janela; segue exportada daqui para quem já importava.
export { proximaJanelaUtil };

// ============================================
// Registro
// ============================================

export const NODE_CATALOG: Record<string, NodeDefinition> = Object.fromEntries(
  [
    triggerMessageReceived,
    triggerWebhook,
    guardConditions,
    aiAtender,
    knowledgeSource,
    flowAguardar,
    bufferDebounce,
    mediaTranscribe,
    aiAgentNode,
    logicSwitch,
    crmApplyStage,
    crmUpdateContact,
    chatReply,
    chatAssignHuman,
    chatResolve,
    httpRequest,
    flowWait,
  ].map((d) => [d.type, d])
);

/** Catálogo para a tela montar a paleta de nós. */
export function listNodeTypes() {
  return Object.values(NODE_CATALOG).map((d) => ({
    type: d.type,
    label: d.label,
    description: d.description,
    branches: d.branches,
    mutates: d.mutates,
  }));
}

export type { NodeResult };
