/**
 * E1.2 — `/api/admin/modelos` (super admin): lê a tabela inteira e faz upsert com invalidação do cache.
 */

import { describe, it, expect } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcryptjs';

import { prismaTest } from '../test/setup';
import { authHeader } from '../test/helpers';
import { createTestApp } from '../test/app';
import { capacidadesDe } from '../services/ai/capacidades';

const app = createTestApp();

async function tokenDe(role: 'admin' | 'super_admin') {
  const account = await prismaTest.account.create({ data: { nome: `Conta ${randomUUID().slice(0, 6)}` } });
  const user = await prismaTest.user.create({
    data: {
      accountId: account.id,
      nome: 'U',
      email: `mdl-${randomUUID().slice(0, 8)}@t.com`,
      passwordHash: await bcrypt.hash('x', 4),
      role,
      status: 'active',
      permissions: [],
    },
  });
  return jwt.sign(
    { sub: user.id, email: user.email, role, accountId: account.id, permissions: [] },
    process.env.JWT_SECRET as string,
    { expiresIn: '1h' }
  );
}

describe('/api/admin/modelos', () => {
  it('admin comum toma 403; super admin lista a tabela inteira', async () => {
    const admin = await tokenDe('admin');
    expect((await request(app).get('/api/admin/modelos').set(authHeader(admin))).status).toBe(403);

    const sa = await tokenDe('super_admin');
    const res = await request(app).get('/api/admin/modelos').set(authHeader(sa));
    expect(res.status).toBe(200);
    const luna = res.body.data.find((m: { model: string }) => m.model === 'gpt-6-luna');
    expect(luna).toMatchObject({ aceitaTemperature: false, parametroLimite: 'max_completion_tokens', precoEntrada: 0.1, cadastrado: true });
  });

  it('PUT cria/atualiza, valida o corpo e a mudança vale na hora (cache invalidado)', async () => {
    const sa = await tokenDe('super_admin');
    const modelo = 'gpt-7-rota-teste';
    try {
      expect((await capacidadesDe(modelo, 'openai')).cadastrado).toBe(false);

      const ruim = await request(app).put(`/api/admin/modelos/${modelo}`).set(authHeader(sa)).send({ parametroLimite: 'foo' });
      expect(ruim.status).toBe(400);

      const ok = await request(app)
        .put(`/api/admin/modelos/${modelo}`)
        .set(authHeader(sa))
        .send({ aceitaTemperature: true, parametroLimite: 'max_tokens', niveisRaciocinio: ['none', 'low'], raciocinioComFerramentas: 'chat', precoEntrada: 1.5, precoSaida: 6, descontinuaEm: '2027-06-30' });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ model: modelo, precoEntrada: 1.5, descontinuaEm: '2027-06-30', niveisRaciocinio: ['none', 'low'] });

      expect(await capacidadesDe(modelo, 'openai')).toMatchObject({ cadastrado: true, aceitaTemperature: true, precoSaida: 6 });

      const de = await request(app).put(`/api/admin/modelos/${modelo}`).set(authHeader(sa)).send({ precoSaida: null });
      expect(de.body.data.precoSaida).toBeNull();
      expect(await capacidadesDe(modelo, 'openai')).toMatchObject({ precoSaida: null });
    } finally {
      await prismaTest.modeloIa.deleteMany({ where: { model: modelo } });
    }
  });
});
