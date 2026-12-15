import { Router } from 'express';
import { modelosController } from '../controllers/modelos.controller';
import { authenticate, requireSuperAdmin } from '../middlewares/auth.middleware';

/**
 * TABELA DE CAPACIDADES POR MODELO — `/api/admin/modelos` (super admin).
 * Sem `requireAccountId`: a tabela é da plataforma, não de uma conta.
 */
const router = Router();

router.use(authenticate, requireSuperAdmin);

router.get('/', (req, res, next) => modelosController.listar(req, res, next));
router.put('/:model', (req, res, next) => modelosController.salvar(req, res, next));

export default router;
