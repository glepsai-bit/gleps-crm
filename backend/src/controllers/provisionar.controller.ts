import { Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest } from '../types';
import { ValidationError } from '../utils/errors';
import {
  provisionarService,
  MAX_CONVERSAS_SIMULADAS,
  MAX_CONVERSAS_ASSINCRONAS,
  MAX_TURNOS_SIMULADOS,
} from '../services/provisionar.service';
import { specSchema, parseEmPortugues, SEGMENTOS, type Segmento } from '../services/provisionar/spec';
import { simulacoesService } from '../services/provisionar/simulacoes';
import { sessoesService } from '../services/provisionar/sessoes';
import { conversasTeste } from '../services/provisionar/conversas-teste';
import {
  conversasReaisDoAgente,
  lerDataDaConsulta,
  LIMITE_MAXIMO_DE_CONVERSAS,
  PAGINA_MAXIMA,
} from '../services/provisionar/conversas-reais';

/**
 * PROVISIONAMENTO DE AGENTE — só super admin (ver provisionar.routes.ts).
 *
 * O `accountId` vem no corpo do POST porque o super admin não tem conta: ele
 * provisiona NA conta do cliente. Nas rotas por `:agentId`, a conta é a do
 * agente.
 *
 * Toda validação de forma é zod com mensagem em português; o error.middleware
 * devolve 400 com `fieldErrors` por caminho (`spec.negocio.nome — …`).
 */

const uuid = (nome: string) => z.string().uuid(`${nome} precisa ser um uuid`);

const criarSchema = z.object({
  accountId: uuid('accountId'),
  agentId: uuid('agentId').optional().nullable(),
  spec: specSchema,
});

const atualizarSchema = z.object({ spec: specSchema });

const reverterSchema = z.object({
  versao: z.number({ invalid_type_error: 'versao precisa ser número' }).int('versao precisa ser inteiro').min(1, 'versao começa em 1'),
});

const publicarSchema = z.object({
  status: z.enum(['draft', 'shadow', 'active'], {
    errorMap: () => ({ message: 'status precisa ser draft, shadow ou active' }),
  }),
});

/** PUT /admin/provisionar/conta/:accountId/ia — ETAPA G (P2-14). */
const iaSchema = z.object({
  provider: z.enum(['openai', 'anthropic'], {
    errorMap: () => ({ message: 'provider precisa ser openai ou anthropic' }),
  }),
  apiKey: z
    .string({ required_error: 'apiKey é obrigatória', invalid_type_error: 'apiKey precisa ser texto' })
    .trim()
    .min(8, 'apiKey curta demais')
    .max(500, 'apiKey passa de 500 caracteres')
    .refine((v) => !v.startsWith('••••') && v !== '***SET***', 'apiKey veio mascarada — mande a chave real'),
  model: z
    .string({ invalid_type_error: 'model precisa ser texto' })
    .trim()
    .max(80, 'model passa de 80 caracteres')
    .optional()
    .nullable(),
});

const horarioInicialSchema = z
  .object({
    servico: z.string().trim().min(1, 'servico é obrigatório').max(120),
    inicio: z.string().trim().min(1, 'inicio é obrigatório (ISO 8601)').max(40),
    profissional: z.string().trim().min(1, 'profissional é obrigatório').max(120),
  })
  .strict('só aceita servico, inicio e profissional');

// PLT-02: a reserva do estado inicial pode começar vencida e/ou com o horário tomado por outra pessoa.
const reservaInicialSchema = z
  .object({
    servico: z.string().trim().min(1, 'servico é obrigatório').max(120),
    inicio: z.string().trim().min(1, 'inicio é obrigatório (ISO 8601)').max(40),
    profissional: z.string().trim().min(1, 'profissional é obrigatório').max(120),
    vencidaHaMinutos: z
      .number({ invalid_type_error: 'vencidaHaMinutos precisa ser número' })
      .int('vencidaHaMinutos precisa ser inteiro')
      .min(1, 'vencidaHaMinutos vai de 1 a 1440')
      .max(1440, 'vencidaHaMinutos vai de 1 a 1440')
      .nullish(),
    horarioOcupado: z.boolean({ invalid_type_error: 'horarioOcupado precisa ser true ou false' }).nullish(),
  })
  .strict('só aceita servico, inicio, profissional, vencidaHaMinutos e horarioOcupado');

// E6.3 — o estado de partida da conversa simulada.
const estadoInicialSchema = z
  .object({
    agendamento: horarioInicialSchema.nullish(),
    reservaPendente: reservaInicialSchema.nullish(),
    oferta: z
      .array(
        z
          .object({
            inicio: z.string().trim().min(1, 'inicio é obrigatório (ISO 8601)').max(40),
            profissional: z.string().trim().min(1, 'profissional é obrigatório').max(120),
            servico: z.string().trim().min(1).max(120).optional(),
          })
          .strict('só aceita inicio, profissional e servico')
      )
      .max(8, 'a oferta tem no máximo 8 horários')
      .nullish(),
    valorJaInformado: z.boolean({ invalid_type_error: 'valorJaInformado precisa ser true ou false' }).nullish(),
  })
  .strict('estadoInicial só aceita agendamento, reservaPendente, oferta e valorJaInformado');

// E6.5 — resultado forçado de ferramenta num turno (1 = primeira mensagem do lead).
const injetarErroSchema = z
  .array(
    z
      .object({
        turno: z.number({ invalid_type_error: 'turno precisa ser número' }).int().min(1, 'turno começa em 1').max(40, 'turno passa de 40'),
        ferramenta: z.string().trim().min(1, 'ferramenta é obrigatória').max(80),
        resultado: z.string().min(1, 'resultado é obrigatório').max(2000, 'resultado passa de 2000 caracteres'),
      })
      .strict('injetarErro só aceita turno, ferramenta e resultado')
  )
  .max(20, 'no máximo 20 injeções por conversa');

const contatoSimuladoSchema = z
  .object({
    nome: z
      .string({ invalid_type_error: 'contato.nome precisa ser texto' })
      .trim()
      .min(1, 'contato.nome vazio: omita o campo para simular um contato sem nome')
      .max(80, 'contato.nome passa de 80 caracteres')
      .nullish(),
  })
  .strict('contato só aceita o campo nome');

const sessaoSchema = z.object({
  nome: z.string().trim().min(1).max(80).optional(),
  contato: contatoSimuladoSchema.nullish(),
  estadoInicial: estadoInicialSchema.nullish(),
  injetarErro: injetarErroSchema.nullish(),
});

const sessaoMensagemSchema = z.object({
  mensagem: z.string().trim().min(1, 'mensagem vazia').max(2000, 'mensagem passa de 2000 caracteres'),
});

const simularSchema = z.object({
  conversas: z
    .array(
      z.object({
        // Título do teste: só identifica a conversa no relatório. NÃO vai ao agente.
        nome: z.string().trim().min(1, 'nome da conversa é obrigatório').max(80, 'nome da conversa passa de 80 caracteres'),
        mensagens: z
          .array(z.string().trim().min(1, 'mensagem vazia').max(2000, 'mensagem passa de 2000 caracteres'))
          .min(1, 'cada conversa precisa de ao menos uma mensagem')
          .max(MAX_TURNOS_SIMULADOS, `no máximo ${MAX_TURNOS_SIMULADOS} mensagens por conversa`),
        // O lead como o agente o vê (02/12). Opcional: sem `contato.nome`, o
        // contato não tem nome. Chave desconhecida é erro — um `name` engolido
        // em silêncio simularia um lead sem nome sem ninguém perceber.
        contato: z
          .object({
            nome: z
              .string({ invalid_type_error: 'contato.nome precisa ser texto' })
              .trim()
              .min(1, 'contato.nome vazio: omita o campo para simular um contato sem nome')
              .max(80, 'contato.nome passa de 80 caracteres')
              .nullish(),
          })
          .strict('contato só aceita o campo nome')
          .nullish(),
        // E6.3 / E6.5 — ver docs/PROVISIONAMENTO.md 6.6c.
        estadoInicial: estadoInicialSchema.nullish(),
        injetarErro: injetarErroSchema.nullish(),
      })
    )
    .min(1, 'informe ao menos uma conversa')
    // O teto do modo síncrono (30) é conferido abaixo; o do job é o maior.
    .max(MAX_CONVERSAS_ASSINCRONAS, `no máximo ${MAX_CONVERSAS_ASSINCRONAS} conversas por simulação`),
  maxTurnos: z
    .number({ invalid_type_error: 'maxTurnos precisa ser número' })
    .int()
    .min(1, 'maxTurnos vai de 1 a 12')
    .max(MAX_TURNOS_SIMULADOS, 'maxTurnos vai de 1 a 12')
    .optional(),
  assincrono: z.boolean({ invalid_type_error: 'assincrono precisa ser true ou false' }).optional(),
});

// Item 4 (spec 16/12) — leitura das conversas reais do agente. `de`/`ate`: `AAAA-MM-DD` (o dia inteiro, no
// fuso da CONTA — quem resolve é o serviço, que acha a conta pelo agente) ou data e hora com fuso explícito.
// Data e hora sem fuso cairia no fuso do servidor: 400, em vez de uma janela que ninguém pediu.
const dataDaQuery = (campo: string) =>
  z
    .string({ invalid_type_error: `${campo} inválido: informe uma data só` })
    .transform((v, ctx) => {
      const data = lerDataDaConsulta(v);
      if (data) return data;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        // O "+" do fuso escrito cru na URL chega como espaço (`…T09:00:00 03:00`): a dica certa poupa a caça.
        message: /T[\d:.]+ \d{2}:?\d{2}$/.test(v.trim())
          ? `${campo} inválido: o "+" do fuso chegou como espaço — na URL, escreva %2B (ex.: 2026-12-16T09:00:00%2B09:00)`
          : `${campo} inválido: use AAAA-MM-DD (o dia inteiro, no fuso da conta) ou data e hora com fuso (ex.: 2026-12-16T09:00:00-03:00 ou 2026-12-16T12:00:00Z)`,
      });
      return z.NEVER;
    })
    .optional();
// Sem `de` antes de `ate` aqui: o `ate` dia solto é o FIM do dia no fuso da conta — só o serviço compara
// (400 "de precisa ser antes de ate").
const conversasReaisSchema = z.object({
  de: dataDaQuery('de'),
  ate: dataDaQuery('ate'),
  limite: z.coerce
    .number({ invalid_type_error: 'limite precisa ser número' })
    .int('limite precisa ser inteiro')
    .min(1, `limite vai de 1 a ${LIMITE_MAXIMO_DE_CONVERSAS}`)
    .max(LIMITE_MAXIMO_DE_CONVERSAS, `limite vai de 1 a ${LIMITE_MAXIMO_DE_CONVERSAS}`)
    .optional(),
  pagina: z.coerce
    .number({ invalid_type_error: 'pagina precisa ser número' })
    .int('pagina precisa ser inteiro')
    .min(1, `pagina vai de 1 a ${PAGINA_MAXIMA}`)
    .max(PAGINA_MAXIMA, `pagina vai de 1 a ${PAGINA_MAXIMA}`)
    .optional(),
});

export class ProvisionarController {
  /** GET /admin/provisionar/agente/:agentId/conversas — as conversas reais, no formato do relatório do simulador. */
  async conversasReais(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const agentId = parseEmPortugues(uuid('agentId'), req.params.agentId);
      const q = parseEmPortugues(conversasReaisSchema, req.query ?? {});
      res.json({ data: await conversasReaisDoAgente(agentId, q) });
    } catch (error) {
      next(error);
    }
  }

  /** POST /admin/provisionar/agente — 201 criado | 200 atualizado. */
  async criar(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = parseEmPortugues(criarSchema, req.body);
      const { resposta, criado } = await provisionarService.provisionar({
        accountId: body.accountId,
        spec: body.spec,
        agentId: body.agentId ?? null,
        atorId: req.user!.id,
      });
      res.status(criado ? 201 : 200).json({ data: resposta });
    } catch (error) {
      next(error);
    }
  }

  /** GET /admin/provisionar/agente/:agentId */
  async obter(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({ data: await provisionarService.obter(req.params.agentId as string) });
    } catch (error) {
      next(error);
    }
  }

  /** PUT /admin/provisionar/agente/:agentId — re-provisiona (modo atualizar). */
  async atualizar(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = parseEmPortugues(atualizarSchema, req.body);
      const agente = await provisionarService.contaDoAgente(req.params.agentId as string);
      const { resposta } = await provisionarService.provisionar({
        accountId: agente.accountId,
        spec: body.spec,
        agentId: agente.agentId,
        atorId: req.user!.id,
        motivo: 'atualizado',
      });
      res.json({ data: resposta });
    } catch (error) {
      next(error);
    }
  }

  /** POST /admin/provisionar/agente/:agentId/reverter — body { versao }. */
  async reverter(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = parseEmPortugues(reverterSchema, req.body);
      const { resposta } = await provisionarService.reverter(req.params.agentId as string, body.versao, req.user!.id);
      res.json({ data: resposta });
    } catch (error) {
      next(error);
    }
  }

  /** POST /admin/provisionar/agente/:agentId/publicar — body { status }. */
  async publicar(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = parseEmPortugues(publicarSchema, req.body);
      res.json({ data: await provisionarService.publicar(req.params.agentId as string, body.status) });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /admin/provisionar/agente/:agentId/simular — body { conversas, maxTurnos?, assincrono? }.
   * Síncrono (padrão): ≤ 30 conversas, devolve o relatório. `assincrono: true`: ≤ 100
   * conversas, 202 `{ jobId }` na hora.
   */
  async simular(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = parseEmPortugues(simularSchema, req.body);
      if (body.assincrono) {
        await this.criarSimulacao(req, res, body);
        return;
      }
      if (body.conversas.length > MAX_CONVERSAS_SIMULADAS) {
        throw new ValidationError(
          `no máximo ${MAX_CONVERSAS_SIMULADAS} conversas por chamada síncrona — use "assincrono": true (até ${MAX_CONVERSAS_ASSINCRONAS})`
        );
      }
      const relatorio = await provisionarService.simular(req.params.agentId as string, body.conversas, body.maxTurnos);
      res.json({ data: relatorio });
    } catch (error) {
      next(error);
    }
  }

  /** POST /admin/provisionar/agente/:agentId/simulacoes — mesmo corpo; sempre assíncrono. */
  async simulacoesCriar(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = parseEmPortugues(simularSchema, req.body);
      await this.criarSimulacao(req, res, body);
    } catch (error) {
      next(error);
    }
  }

  private async criarSimulacao(req: AuthenticatedRequest, res: Response, body: z.infer<typeof simularSchema>): Promise<void> {
    const agente = await provisionarService.agenteParaSimular(req.params.agentId as string);
    const { jobId } = await simulacoesService.criar({
      accountId: agente.accountId,
      agentId: agente.agentId,
      conversas: body.conversas,
      maxTurnos: Math.min(body.maxTurnos ?? MAX_TURNOS_SIMULADOS, MAX_TURNOS_SIMULADOS),
      atorId: req.user!.id,
    });
    res.status(202).json({ data: { jobId } });
  }

  /** GET /admin/provisionar/agente/:agentId/simulacoes/:jobId (e o alias /simular/:jobId). */
  async simulacaoObter(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const jobId = parseEmPortugues(uuid('jobId'), req.params.jobId);
      res.json({ data: await simulacoesService.obter(req.params.agentId as string, jobId) });
    } catch (error) {
      next(error);
    }
  }

  /** E6.6 — POST …/simular/sessao: abre uma conversa mantida entre chamadas. */
  async sessaoCriar(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = parseEmPortugues(sessaoSchema, req.body ?? {});
      const agente = await provisionarService.agenteParaSimular(req.params.agentId as string);
      const sessao = await sessoesService.criar({
        accountId: agente.accountId,
        agentId: agente.agentId,
        nome: body.nome ?? null,
        contato: body.contato ?? null,
        estadoInicial: body.estadoInicial ?? null,
        injetarErro: body.injetarErro ?? null,
      });
      res.status(201).json({ data: sessao });
    } catch (error) {
      next(error);
    }
  }

  /** E6.6 — POST …/simular/sessao/:id/mensagem — { mensagem }. */
  async sessaoMensagem(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = parseEmPortugues(uuid('sessaoId'), req.params.id);
      const body = parseEmPortugues(sessaoMensagemSchema, req.body ?? {});
      res.json({ data: await sessoesService.mensagem(req.params.agentId as string, id, body.mensagem) });
    } catch (error) {
      next(error);
    }
  }

  /** E6.6 — GET …/simular/sessao/:id. */
  async sessaoObter(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = parseEmPortugues(uuid('sessaoId'), req.params.id);
      res.json({ data: sessoesService.obter(req.params.agentId as string, id) });
    } catch (error) {
      next(error);
    }
  }

  /** E6.6 — DELETE …/simular/sessao/:id. */
  async sessaoEncerrar(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = parseEmPortugues(uuid('sessaoId'), req.params.id);
      sessoesService.encerrar(req.params.agentId as string, id);
      res.json({ data: { encerrada: true } });
    } catch (error) {
      next(error);
    }
  }

  /** GET /admin/provisionar/conta/:accountId — conta (mascarada), usuários, inboxes, IA, agentes. */
  async conta(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const accountId = parseEmPortugues(uuid('accountId'), req.params.accountId);
      res.json({ data: await provisionarService.conta(accountId) });
    } catch (error) {
      next(error);
    }
  }

  /** PUT /admin/provisionar/conta/:accountId/ia — body { provider, apiKey, model? }. */
  async salvarIa(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const accountId = parseEmPortugues(uuid('accountId'), req.params.accountId);
      const body = parseEmPortugues(iaSchema, req.body);
      res.json({ data: await provisionarService.salvarChaveIa(accountId, body, req.user!.id) });
    } catch (error) {
      next(error);
    }
  }

  /** GET /admin/provisionar/conversas-teste/:segmento */
  async conversasTeste(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const segmento = String(req.params.segmento ?? '').toLowerCase();
      if (!(SEGMENTOS as readonly string[]).includes(segmento)) {
        throw new ValidationError(`Segmento inválido. Use um de: ${SEGMENTOS.join(', ')}`);
      }
      res.json({ data: conversasTeste(segmento as Segmento) });
    } catch (error) {
      next(error);
    }
  }
}

export const provisionarController = new ProvisionarController();
