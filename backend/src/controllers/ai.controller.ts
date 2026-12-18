import { Response, NextFunction } from 'express';
import { z } from 'zod';
import { aiAgentService, AVAILABLE_TOOLS } from '../services/ai-agent.service';
import { alertasDaConta, alertasDoAgente } from '../services/modelos-alerta.service';
import { knowledgeService } from '../services/knowledge.service';
import { hasProvider } from '../services/ai/client-factory';
import { search as searchKnowledge } from '../services/ai/knowledge-index';
import { AuthenticatedRequest } from '../types';
import { ValidationError } from '../utils/errors';

/**
 * T-027 Fase 1 — Atendimento IA: agentes + base de conhecimento.
 *
 * Escopo por accountId em toda rota (ver ai.routes.ts). O playground executa o
 * agente de verdade contra a chave da conta — é o que dá confiança pra ligar em
 * produção sem descobrir o erro no primeiro lead real.
 */

const PROVIDERS = ['openai', 'anthropic'] as const;
const ROLES = ['classifier', 'responder', 'custom'] as const;

const agentCreateSchema = z.object({
  name: z.string().min(1, 'Nome é obrigatório').max(120),
  description: z.string().max(2000).optional().nullable(),
  role: z.enum(ROLES).optional(),
  systemPrompt: z.string().min(1, 'O prompt do agente é obrigatório'),
  provider: z.enum(PROVIDERS).optional(),
  model: z.string().max(80).optional().nullable(),
  temperature: z.number().min(0).max(2).optional(),
  // ETAPA G — esforço de raciocínio (gpt-5*, o1*, o3*, o4*). null = padrão.
  raciocinio: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional().nullable(),
  maxTokens: z.number().int().min(64).max(32_000).optional(),
  historyLimit: z.number().int().min(0).max(60).optional(),
  knowledgeBaseId: z.string().uuid().optional().nullable(),
  tools: z.array(z.string()).optional(),
  outputSchema: z.record(z.unknown()).optional().nullable(),
  subAgentIds: z.array(z.string().uuid()).max(8).optional().nullable(),
  active: z.boolean().optional(),
  // Validado em profundidade no service (`lerHttpTools`), que é quem conhece
  // as regras — aqui só garantimos que é uma lista.
  httpTools: z.array(z.record(z.unknown())).max(20).optional().nullable(),
  // T-039 — a agenda como habilidade. Forma aqui; quem pode/o quê, no service.
  agenda: z
    .object({
      ativo: z.boolean(),
      profissionalIds: z.array(z.string().uuid()).max(50).optional(),
      produtoIds: z.array(z.string().uuid()).max(100).optional(),
      // Trava para marcar (vem do spec do provisionamento). A tela não edita,
      // mas devolve o que leu: sem o campo aqui, salvar o agente pela tela
      // desligaria a trava em silêncio.
      exigirReserva: z.boolean().optional(),
      // Correções 17/12 — feriados e bloqueios (vêm do spec). Mesma razão do exigirReserva: sem os
      // campos aqui, salvar pela tela apagaria os bloqueios em silêncio. As regras, no service.
      feriadosNacionais: z.boolean().optional(),
      bloqueios: z.array(z.record(z.unknown())).max(100).optional(),
    })
    .optional()
    .nullable(),
  // T-037 — campos de memória que o agente mantém. Mesma divisão de trabalho do
  // httpTools: aqui só a forma, e as regras de chave/escopo no service
  // (`validarCamposDeMemoria`), que é quem as conhece e quem explica o erro.
  memoryFields: z
    .array(
      z.object({
        chave: z.string(),
        descricao: z.string(),
        escopo: z.enum(['memoria', 'sessao']).optional(),
      })
    )
    .max(40)
    .optional()
    .nullable(),
});

const agentUpdateSchema = agentCreateSchema.partial();

const runSchema = z.object({
  message: z.string().min(1, 'Mensagem é obrigatória'),
  conversationId: z.string().uuid().optional(),
  variables: z.record(z.string()).optional(),
});

const baseSchema = z.object({
  name: z.string().min(1, 'Nome é obrigatório').max(120),
  description: z.string().max(2000).optional().nullable(),
  // Teto de 8000: o contexto vai em TODA mensagem do agente. Deixar crescer
  // sem limite faria cada resposta custar o dobro sem ninguém perceber.
  businessContext: z.string().max(8000).optional().nullable(),
});

const docSchema = z.object({
  title: z.string().min(1, 'Título é obrigatório').max(300),
  content: z.string().min(1, 'Conteúdo é obrigatório'),
  sourceType: z.enum(['text', 'file', 'url']).optional(),
  sourceRef: z.string().max(2000).optional().nullable(),
});

const docUpdateSchema = docSchema.partial();

/** Título opcional no multipart do upload — sem ele vale o nome do arquivo. */
const docUploadSchema = z.object({
  title: z.string().max(300).optional().nullable(),
});

const docUrlSchema = z.object({
  url: z.string().min(1, 'Endereço é obrigatório').max(2000),
  title: z.string().max(300).optional().nullable(),
});

const searchSchema = z.object({
  query: z.string().min(1, 'Consulta é obrigatória'),
  topK: z.coerce.number().int().min(1).max(20).optional(),
});

export class AiController {
  // ============================================
  // Status
  // ============================================

  /**
   * GET /ai/status
   * Quais providers a conta consegue usar. A tela precisa disso pra explicar
   * por que a indexação falha quando só há chave Anthropic (embeddings são
   * exclusivos da OpenAI).
   */
  async status(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const accountId = req.user!.accountId!;
      const [openai, anthropic] = await Promise.all([
        hasProvider(accountId, 'openai'),
        hasProvider(accountId, 'anthropic'),
      ]);

      res.json({
        data: {
          providers: { openai, anthropic },
          knowledgeBaseReady: openai,
          transcriptionReady: openai,
          tools: Object.entries(AVAILABLE_TOOLS).map(([name, t]) => ({
            name,
            description: t.definition.description,
          })),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // ============================================
  // Agentes
  // ============================================

  async listAgents(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const accountId = req.user!.accountId!;
      const [agentes, alertas] = await Promise.all([aiAgentService.list(accountId), alertasDaConta(accountId)]);
      res.json({
        data: agentes.map((a) => ({ ...a, alertasModelo: alertas.filter((x) => x.agentId === a.id) })),
      });
    } catch (error) {
      next(error);
    }
  }

  async getAgent(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const accountId = req.user!.accountId!;
      const id = req.params.id as string;
      const agent = await aiAgentService.get(accountId, id);
      res.json({ data: { ...agent, alertasModelo: await alertasDoAgente(accountId, id) } });
    } catch (error) {
      next(error);
    }
  }

  async createAgent(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = agentCreateSchema.parse(req.body);
      const agent = await aiAgentService.create(req.user!.accountId!, body);
      res.status(201).json({ data: agent });
    } catch (error) {
      next(error);
    }
  }

  async updateAgent(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = agentUpdateSchema.parse(req.body);
      // E8.1: caminho manual — não troca modelo/raciocínio por campo vazio e
      // audita a mudança explícita em agente provisionado.
      const agent = await aiAgentService.updateManual(
        req.user!.accountId!,
        (req.params.id as string),
        body,
        req.user!.id
      );
      res.json({ data: agent });
    } catch (error) {
      next(error);
    }
  }

  async deleteAgent(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      await aiAgentService.delete(req.user!.accountId!, (req.params.id as string));
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /ai/agents/:id/run — playground.
   * Executa o agente de verdade (gasta token da conta) e devolve, junto da
   * resposta, os trechos do RAG usados e o custo — sem isso o admin não tem
   * como saber se o prompt está pegando o conhecimento certo.
   */
  async runAgent(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = runSchema.parse(req.body);
      const result = await aiAgentService.run({
        accountId: req.user!.accountId!,
        agentId: (req.params.id as string),
        userMessage: body.message,
        conversationId: body.conversationId,
        variables: body.variables,
      });
      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  }

  // ============================================
  // Bases de conhecimento
  // ============================================

  async listBases(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({ data: await knowledgeService.listBases(req.user!.accountId!) });
    } catch (error) {
      next(error);
    }
  }

  async createBase(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = baseSchema.parse(req.body);
      const base = await knowledgeService.createBase(req.user!.accountId!, body);
      res.status(201).json({ data: base });
    } catch (error) {
      next(error);
    }
  }

  async updateBase(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = baseSchema.partial().parse(req.body);
      const base = await knowledgeService.updateBase(req.user!.accountId!, (req.params.id as string), body);
      res.json({ data: base });
    } catch (error) {
      next(error);
    }
  }

  async deleteBase(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      await knowledgeService.deleteBase(req.user!.accountId!, (req.params.id as string));
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  }

  /** GET /ai/knowledge/:baseId/search — inspeção do RAG sem gastar o agente. */
  async searchBase(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const query = searchSchema.parse(req.query);
      const hits = await searchKnowledge(
        req.user!.accountId!,
        (req.params.baseId as string),
        query.query,
        query.topK ?? 6
      );
      res.json({ data: hits });
    } catch (error) {
      next(error);
    }
  }

  // ============================================
  // Documentos
  // ============================================

  async listDocs(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        data: await knowledgeService.listDocs(req.user!.accountId!, (req.params.baseId as string)),
      });
    } catch (error) {
      next(error);
    }
  }

  async createDoc(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = docSchema.parse(req.body);
      const doc = await knowledgeService.createDoc(
        req.user!.accountId!,
        (req.params.baseId as string),
        body
      );
      res.status(201).json({ data: doc });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /ai/bases/:baseId/docs/upload — multipart, campo `file`.
   * PDF/Word viram texto no servidor; o que não rende texto é 422, nunca doc
   * vazio. `req.file` vem do multer configurado na rota.
   */
  async uploadDoc(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = docUploadSchema.parse(req.body ?? {});
      const file = req.file;
      if (!file) {
        throw new ValidationError('Envie o arquivo no campo "file" (multipart/form-data).');
      }
      const doc = await knowledgeService.createDocFromFile(
        req.user!.accountId!,
        req.params.baseId as string,
        // Multer lê o nome como latin1; sem isso "Preços.pdf" vira "PreÃ§os.pdf".
        { originalname: Buffer.from(file.originalname, 'latin1').toString('utf8'), buffer: file.buffer },
        body.title
      );
      res.status(201).json({ data: doc });
    } catch (error) {
      next(error);
    }
  }

  /** POST /ai/bases/:baseId/docs/url — body { url, title? }. */
  async importDocFromUrl(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = docUrlSchema.parse(req.body);
      const doc = await knowledgeService.createDocFromUrl(
        req.user!.accountId!,
        req.params.baseId as string,
        body.url,
        body.title
      );
      res.status(201).json({ data: doc });
    } catch (error) {
      next(error);
    }
  }

  async updateDoc(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = docUpdateSchema.parse(req.body);
      const doc = await knowledgeService.updateDoc(req.user!.accountId!, (req.params.docId as string), body);
      res.json({ data: doc });
    } catch (error) {
      next(error);
    }
  }

  async deleteDoc(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      await knowledgeService.deleteDoc(req.user!.accountId!, (req.params.docId as string));
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  }

  async reindexDoc(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const doc = await knowledgeService.reindexDoc(req.user!.accountId!, (req.params.docId as string));
      res.json({ data: doc });
    } catch (error) {
      next(error);
    }
  }
}

export const aiController = new AiController();
