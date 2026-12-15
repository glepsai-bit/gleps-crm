import type { NextFunction, Response } from 'express';
import { z } from 'zod';
import type { AuthenticatedRequest } from '../types';
import { followupPolitica } from '../services/flow/followup-politica';
import { ValidationError } from '../utils/errors';

/**
 * E7.4 — política de envio do follow-up da conta (super admin).
 * GET/PUT /admin/provisionar/conta/:accountId/followup
 * Corpo do PUT (todos opcionais; o que faltar fica como está):
 * { janela?: { inicio, fim, dias? }, tetoDiario?: number, bloquearForaDe24h?: boolean }
 */
const idSchema = z.string().uuid();

export const followupPoliticaController = {
  async obter(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const accountId = idSchema.safeParse(req.params.accountId);
      if (!accountId.success) throw new ValidationError('accountId inválido');
      res.json({ data: await followupPolitica.obter(accountId.data) });
    } catch (error) {
      next(error);
    }
  },

  async salvar(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const accountId = idSchema.safeParse(req.params.accountId);
      if (!accountId.success) throw new ValidationError('accountId inválido');
      res.json({ data: await followupPolitica.salvar(accountId.data, req.body) });
    } catch (error) {
      next(error);
    }
  },
};
