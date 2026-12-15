/**
 * Modelo do agente (E1.5 + E8.1), igual nas duas telas — `PainelAgente` e
 * `AdminIaAgentesPage`:
 *  - `AlertasDeModelo`: "sai em N dias" / "indisponível", vindos do job diário.
 *  - `AvisoProvisionado`: modelo e raciocínio de agente provisionado são do kit.
 *  - `semModeloInalterado`: a tela só manda `model`/`raciocinio` quando mudaram.
 */
import { AlertTriangle, Lock } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { AiAgent, AiAgentInput } from '@/services/ai.backend.service';

export const AVISO_PROVISIONADO =
  'provisionado pelo kit; mudanças serão sobrescritas na próxima versão';

/** Agente montado pelo kit (versão de spec > 0). */
export const ehProvisionado = (agente: Pick<AiAgent, 'specVersao'> | null | undefined): boolean =>
  (agente?.specVersao ?? 0) > 0;

const dataBr = (iso: string) => iso.split('-').reverse().join('/');

export function textoDoAlerta(a: NonNullable<AiAgent['alertasModelo']>[number]): string {
  if (a.situacao === 'indisponivel') {
    return `O modelo ${a.model} está indisponível: os leads deste agente estão sendo transferidos para a equipe. Troque o modelo.`;
  }
  const quando = a.data ? ` em ${dataBr(a.data)}` : '';
  const dias =
    a.diasRestantes !== null && a.diasRestantes !== undefined ? ` (${a.diasRestantes} dias)` : '';
  return `O modelo ${a.model} sai do ar${quando}${dias}. Planeje a troca.`;
}

export function AlertasDeModelo({
  alertas,
  className,
}: {
  alertas: AiAgent['alertasModelo'];
  className?: string;
}) {
  if (!alertas || alertas.length === 0) return null;
  return (
    <div className={cn('space-y-1.5', className)} data-testid="alertas-modelo">
      {alertas.map((a) => (
        <div
          key={`${a.agentId}-${a.situacao}`}
          role="alert"
          className={cn(
            'flex items-start gap-2 rounded-md border p-2.5 text-xs',
            a.situacao === 'indisponivel'
              ? 'border-destructive/40 bg-destructive/10 text-destructive'
              : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400'
          )}
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{textoDoAlerta(a)}</span>
        </div>
      ))}
    </div>
  );
}

export function AvisoProvisionado({ className }: { className?: string }) {
  return (
    <p
      className={cn('flex items-start gap-1.5 text-xs text-muted-foreground', className)}
      data-testid="aviso-provisionado"
    >
      <Lock className="mt-0.5 h-3 w-3 shrink-0" />
      <span>Modelo e raciocínio: {AVISO_PROVISIONADO}.</span>
    </p>
  );
}

/**
 * Tira `model` e `raciocinio` do envio quando não mudaram em relação ao agente
 * gravado — salvar outro campo não pode tocar nos dois (E8.1). Comparação
 * normalizada: `''` e `null` são o mesmo "vazio".
 */
export function semModeloInalterado(
  payload: AiAgentInput,
  agente: Pick<AiAgent, 'model' | 'raciocinio' | 'provider'> | null | undefined
): AiAgentInput {
  if (!agente) return payload;
  const out = { ...payload };
  const norm = (v: string | null | undefined) => (v?.trim() ? v.trim() : null);
  const trocouProvedor = out.provider !== undefined && out.provider !== agente.provider;
  if (!trocouProvedor && norm(out.model) === norm(agente.model)) delete out.model;
  if (!trocouProvedor && (out.raciocinio ?? null) === (agente.raciocinio ?? null)) delete out.raciocinio;
  return out;
}
