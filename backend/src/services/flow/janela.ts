/**
 * Janela de horário — "é horário de falar?" e "quando volta a ser?".
 *
 * Vive fora de `nodes.ts` porque a guarda do fluxo, o nó de espera e a política
 * de envio do follow-up (`followup-politica.ts`, E7.4) respondem à mesma
 * pergunta, e `nodes.ts` importa a política — sem este módulo seria um ciclo.
 */

export function dentroDoHorario(
  h: {
    inicio?: string;
    fim?: string;
    dias?: number[];
    timezone?: string;
  },
  // Data explícita: a guarda pergunta "é horário agora?", o agendamento
  // pergunta "e às 9h de quinta?". Mesma regra, momentos diferentes.
  quando: Date = new Date()
): boolean {
  const tz = h.timezone || 'America/Sao_Paulo';
  const agora = quando;
  // Intl é o jeito de obter hora local no fuso da conta sem trazer date-fns-tz.
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const partes = Object.fromEntries(fmt.formatToParts(agora).map((p) => [p.type, p.value]));
  const minutos = Number(partes.hour) * 60 + Number(partes.minute);

  const mapaDia: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dia = mapaDia[String(partes.weekday)] ?? agora.getDay();
  const dias = Array.isArray(h.dias) && h.dias.length > 0 ? h.dias : [1, 2, 3, 4, 5];
  if (!dias.includes(dia)) return false;

  const paraMin = (s: string) => {
    const [hh, mm] = s.split(':').map(Number);
    return (hh || 0) * 60 + (mm || 0);
  };
  return minutos >= paraMin(h.inicio!) && minutos <= paraMin(h.fim!);
}

export interface JanelaComercial {
  inicio?: string;
  fim?: string;
  dias?: number[];
  timezone?: string;
}

/**
 * Empurra a data para dentro do expediente.
 *
 * Follow-up às 3h da manhã é pior que follow-up nenhum: acorda o lead, marca a
 * empresa como robô e é o tipo de coisa que gera bloqueio em vez de resposta.
 * Anda de meia em meia hora até achar a janela — bruto, mas atravessa fim de
 * semana e feriado configurado sem virar aritmética de calendário.
 */
export function proximaJanelaUtil(quando: Date, h: JanelaComercial): Date {
  const PASSO_MS = 30 * 60_000;
  const MAX_TENTATIVAS = 24 * 2 * 10; // dez dias de busca; então desiste e manda
  let d = new Date(quando);
  for (let i = 0; i < MAX_TENTATIVAS; i++) {
    if (dentroDoHorario({ ...h }, d)) return d;
    d = new Date(d.getTime() + PASSO_MS);
  }
  return quando;
}
