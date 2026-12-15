import { describe, it, expect } from 'vitest';
import { classificarErroDeModelo } from './erro-modelo';
import { AppError } from '../../utils/errors';

const sdk = (status: number, message: string, code?: string) => Object.assign(new Error(message), { status, code });

describe('classificarErroDeModelo (E1.5)', () => {
  it('404 do provedor = modelo_indisponivel (o caso real: gpt-5-mini deprecated)', () => {
    expect(classificarErroDeModelo(sdk(404, "The model 'gpt-5-mini' has been deprecated"))).toBe('modelo_indisponivel');
  });
  it('400/403 dizendo que o modelo não existe ou não é acessível = modelo_indisponivel', () => {
    expect(classificarErroDeModelo(sdk(400, 'The model `x` does not exist', 'model_not_found'))).toBe('modelo_indisponivel');
    expect(classificarErroDeModelo(sdk(403, 'Project does not have access to model gpt-9'))).toBe('modelo_indisponivel');
  });
  it('400 de parâmetro = erro_modelo', () => {
    expect(classificarErroDeModelo(sdk(400, "Unsupported parameter: 'temperature' is not supported with this model."))).toBe('erro_modelo');
    expect(classificarErroDeModelo(sdk(400, "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens'"))).toBe('erro_modelo');
  });
  it('chave, cota e instabilidade NÃO transferem (401/429/5xx/rede)', () => {
    for (const s of [401, 429, 500, 503]) expect(classificarErroDeModelo(sdk(s, 'x'))).toBeNull();
    expect(classificarErroDeModelo(new Error('ECONNRESET'))).toBeNull();
  });
  it('erro nosso (AppError) nunca é erro de modelo, mesmo com 400/404', () => {
    expect(classificarErroDeModelo(new AppError('Nenhuma mensagem', 400))).toBeNull();
    expect(classificarErroDeModelo(new AppError('Conversa não encontrada', 404))).toBeNull();
  });
  it('lixo não explode', () => {
    expect(classificarErroDeModelo(null)).toBeNull();
    expect(classificarErroDeModelo('x')).toBeNull();
  });
});
