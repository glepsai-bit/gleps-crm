import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  AlertasDeModelo,
  AvisoProvisionado,
  ehProvisionado,
  semModeloInalterado,
  AVISO_PROVISIONADO,
} from './AlertasDeModelo';

describe('AlertasDeModelo', () => {
  it('mostra "sai em N dias" com a data em formato brasileiro', () => {
    render(
      <AlertasDeModelo
        alertas={[{ agentId: 'a', model: 'gpt-4.1', situacao: 'sai_em_breve', data: '2027-01-14', diasRestantes: 30 }]}
      />
    );
    expect(screen.getByRole('alert').textContent).toContain('gpt-4.1 sai do ar em 14/01/2027 (30 dias)');
  });
  it('indisponível avisa que os leads vão para a equipe', () => {
    render(<AlertasDeModelo alertas={[{ agentId: 'a', model: 'gpt-5-mini', situacao: 'indisponivel', data: null }]} />);
    expect(screen.getByRole('alert').textContent).toContain('gpt-5-mini está indisponível');
  });
  it('sem alertas não renderiza nada', () => {
    const { container } = render(<AlertasDeModelo alertas={[]} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('AvisoProvisionado', () => {
  it('traz o texto do kit', () => {
    render(<AvisoProvisionado />);
    expect(screen.getByTestId('aviso-provisionado').textContent).toContain(AVISO_PROVISIONADO);
  });
  it('ehProvisionado olha specVersao', () => {
    expect(ehProvisionado({ specVersao: 3 })).toBe(true);
    expect(ehProvisionado({ specVersao: 0 })).toBe(false);
    expect(ehProvisionado(null)).toBe(false);
  });
});

describe('semModeloInalterado (E8.1)', () => {
  const agente = { model: 'gpt-5-mini', raciocinio: 'low' as const, provider: 'openai' as const };
  it('não manda model/raciocinio quando não mudaram', () => {
    const r = semModeloInalterado({ name: 'x', model: 'gpt-5-mini', raciocinio: 'low', provider: 'openai' }, agente);
    expect(r).toEqual({ name: 'x', provider: 'openai' });
  });
  it('manda o que mudou', () => {
    const r = semModeloInalterado({ model: 'gpt-5.2', raciocinio: 'low', provider: 'openai' }, agente);
    expect(r.model).toBe('gpt-5.2');
    expect('raciocinio' in r).toBe(false);
  });
  it('model vazio contra agente sem modelo é "não mudou"', () => {
    const r = semModeloInalterado({ model: null }, { model: null, raciocinio: null, provider: 'openai' });
    expect('model' in r).toBe(false);
  });
  it('trocar o provedor manda o modelo (vazio = padrão do novo provedor)', () => {
    const r = semModeloInalterado({ provider: 'anthropic', model: null, raciocinio: null }, agente);
    expect(r).toHaveProperty('model', null);
  });
});
