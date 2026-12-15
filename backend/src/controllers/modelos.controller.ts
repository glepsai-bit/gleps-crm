import { Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest } from '../types';
import { prisma } from '../config/database';
import { ValidationError } from '../utils/errors';
import {
  invalidarCacheDeCapacidades,
  linhaParaCapacidades,
  NIVEIS_DE_RACIOCINIO,
} from '../services/ai/capacidades';

/**
 * E1.2 — tabela de capacidades por modelo (`modelos_ia`), super admin.
 * `GET /api/admin/modelos` lê tudo; `PUT /api/admin/modelos/:model` faz upsert e invalida o cache.
 * Modelo novo da OpenAI entra aqui, sem deploy.
 */

const preco = (nome: string) =>
  z
    .number({ invalid_type_error: `${nome} precisa ser número (US$ por 1M de tokens) ou null` })
    .min(0, `${nome} não pode ser negativo`)
    .max(100_000, `${nome} fora do razoável`)
    .nullable()
    .optional();

const corpoSchema = z.object({
  provider: z.enum(['openai', 'anthropic'], { errorMap: () => ({ message: 'provider precisa ser openai ou anthropic' }) }).optional(),
  aceitaTemperature: z.boolean({ invalid_type_error: 'aceitaTemperature precisa ser true ou false' }).optional(),
  parametroLimite: z
    .enum(['max_tokens', 'max_completion_tokens'], {
      errorMap: () => ({ message: 'parametroLimite precisa ser max_tokens ou max_completion_tokens' }),
    })
    .optional(),
  niveisRaciocinio: z
    .array(z.enum(NIVEIS_DE_RACIOCINIO as unknown as [string, ...string[]], {
      errorMap: () => ({ message: `niveisRaciocinio aceita: ${NIVEIS_DE_RACIOCINIO.join(', ')}` }),
    }))
    .max(NIVEIS_DE_RACIOCINIO.length)
    .optional(),
  raciocinioComFerramentas: z
    .enum(['chat', 'responses', 'nao'], { errorMap: () => ({ message: 'raciocinioComFerramentas precisa ser chat, responses ou nao' }) })
    .optional(),
  aceitaVerbosity: z.boolean().optional(),
  precoEntrada: preco('precoEntrada'),
  precoEntradaCache: preco('precoEntradaCache'),
  precoSaida: preco('precoSaida'),
  descontinuaEm: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'descontinuaEm precisa ser AAAA-MM-DD')
    .nullable()
    .optional(),
});

export const modelosController = {
  async listar(_req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const linhas = await prisma.modeloIa.findMany({ orderBy: [{ provider: 'asc' }, { model: 'asc' }] });
      res.json({ data: linhas.map((l) => ({ ...linhaParaCapacidades(l), atualizadoEm: l.atualizadoEm })) });
    } catch (err) {
      next(err);
    }
  },

  async salvar(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const model = decodeURIComponent(String(req.params.model ?? '')).trim();
      if (!model || model.length > 120) throw new ValidationError('model precisa ter de 1 a 120 caracteres');
      const c = corpoSchema.parse(req.body ?? {});
      const data = {
        ...(c.provider !== undefined && { provider: c.provider }),
        ...(c.aceitaTemperature !== undefined && { aceitaTemperature: c.aceitaTemperature }),
        ...(c.parametroLimite !== undefined && { parametroLimite: c.parametroLimite }),
        ...(c.niveisRaciocinio !== undefined && { niveisRaciocinio: c.niveisRaciocinio }),
        ...(c.raciocinioComFerramentas !== undefined && { raciocinioComFerramentas: c.raciocinioComFerramentas }),
        ...(c.aceitaVerbosity !== undefined && { aceitaVerbosity: c.aceitaVerbosity }),
        ...(c.precoEntrada !== undefined && { precoEntrada: c.precoEntrada }),
        ...(c.precoEntradaCache !== undefined && { precoEntradaCache: c.precoEntradaCache }),
        ...(c.precoSaida !== undefined && { precoSaida: c.precoSaida }),
        ...(c.descontinuaEm !== undefined && {
          descontinuaEm: c.descontinuaEm ? new Date(`${c.descontinuaEm}T00:00:00.000Z`) : null,
        }),
        atualizadoEm: new Date(),
      };
      const linha = await prisma.modeloIa.upsert({ where: { model }, create: { model, ...data }, update: data });
      invalidarCacheDeCapacidades();
      res.json({ data: { ...linhaParaCapacidades(linha), atualizadoEm: linha.atualizadoEm } });
    } catch (err) {
      next(err);
    }
  },
};
