/**
 * PROVISIONAMENTO — a especificação (`spec`), versão 1.1.
 *
 * É o contrato entre o kit do operador (outra pasta, só fala pela API) e a
 * plataforma: um briefing estruturado que o provisionamento transforma em base
 * de conhecimento, serviços, agenda, etapas, prompt por seções e fluxo.
 *
 * v1.1 (ETAPA G, 14/10) é ADITIVA: todo campo novo tem default, e um spec v1
 * continua passando sem mudança. O que entrou:
 * - `agente.papel` (sdr | recepcao | suporte) e `agente.raciocinio` (esforço
 *   de raciocínio dos modelos que aceitam);
 * - bloco `vendas` (só com papel sdr) → seção COMO VENDER do prompt;
 * - `servicos[].unidade` e `servicos[].agendavel` (catálogo completo no
 *   prompt; só o agendável vira serviço de agenda); teto 200;
 * - `followup.tentativas` (intervalos por toque), `followup.janela` e
 *   `followup.mensagens` — `aposHoras`/`maxTentativas` seguem aceitos e viram
 *   tentativas iguais.
 *
 * v1.2 (onda 3, E5) é ADITIVA como a v1.1: spec v1/v1.1 passa igual e gera o
 * mesmo conteúdo de prompt. Campos novos, todos opcionais: `agente.persona`,
 * `exemplos[]`, `naoAtende[]`, `vendas.roteiro[]` com objetos,
 * `regras.sempreTransferir[]` com `{ chave, texto }` e `politicas.preco`.
 *
 * Toda mensagem de erro em português, porque quem lê é o operador montando o
 * JSON — e a mensagem do zod volta no 400 como `field — message`.
 */

import { z } from 'zod';
import { validarBloqueios } from '../agenda/feriados';
import { FERRAMENTAS_COM_COMPLEMENTO, MAX_COMPLEMENTO_DA_FERRAMENTA } from './ajustes-do-spec';
import { MAX_TERMOS_VETADOS, MAX_TAMANHO_DO_TERMO, MIN_TAMANHO_DO_TERMO } from '../ai/checagem-de-saida';

export const SEGMENTOS = ['clinica', 'estetica', 'academia', 'servicos', 'outro'] as const;
export type Segmento = (typeof SEGMENTOS)[number];

export const TONS = ['acolhedor', 'direto', 'formal', 'descontraido'] as const;
export type Tom = (typeof TONS)[number];

/** v1.1 — o papel do agente muda a identidade e liga a seção COMO VENDER. */
export const PAPEIS = ['sdr', 'recepcao', 'suporte'] as const;
export type Papel = (typeof PAPEIS)[number];

/** v1.1 — esforço de raciocínio (só os modelos que aceitam; o motor ignora nos outros). */
export const RACIOCINIOS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Raciocinio = (typeof RACIOCINIOS)[number];

/** v1.1 — unidade de cobrança do item do catálogo. */
export const UNIDADES = ['sessao', 'mes', 'pacote', 'unidade', 'hora', 'avaliacao'] as const;
export type Unidade = (typeof UNIDADES)[number];

export const OBJETIVOS_DE_VENDA = ['agendar avaliacao', 'fechar', 'qualificar'] as const;
export type ObjetivoDeVenda = (typeof OBJETIVOS_DE_VENDA)[number];

export const MAX_SERVICOS = 200;
export const MAX_FAQ = 200;
export const MAX_TEXTOS = 60;
export const MAX_ROTEIRO = 12;
export const MAX_OBJECOES = 20;
export const MAX_TENTATIVAS = 5;
export const MAX_EXEMPLOS = 5;
export const MAX_NAO_ATENDE = 5;
export const MAX_CHARS_POR_EXEMPLO = 800;

/** v1.2 — como a política de preço limita o que o agente diz. */
export const MODOS_DE_PRECO = ['informar', 'faixa', 'so_da_etapa_agendada', 'nunca'] as const;
/** Correções 17/12 — `politicas.ia.modo`. */
export const MODOS_DE_IA = ['se_perguntarem', 'declarar'] as const;
export type ModoDePreco = (typeof MODOS_DE_PRECO)[number];

/** v1.2 — chaves que o motor já usa em `motivo_transferencia`; o cliente não as reaproveita. */
const CHAVES_RESERVADAS = ['fora_do_escopo', 'modelo_indisponivel', 'erro_modelo', 'verificador'];
export const JANELA_PADRAO_FOLLOWUP = { inicio: '08:00', fim: '20:00' } as const;

const texto = (max: number, nome: string) =>
  z
    .string({ required_error: `${nome} é obrigatório`, invalid_type_error: `${nome} precisa ser texto` })
    .trim()
    .min(1, `${nome} é obrigatório`)
    .max(max, `${nome} passa de ${max.toLocaleString('pt-BR')} caracteres`);

const textoOpcional = (max: number, nome: string) =>
  z
    .string({ invalid_type_error: `${nome} precisa ser texto` })
    .trim()
    .max(max, `${nome} passa de ${max.toLocaleString('pt-BR')} caracteres`)
    .optional()
    .nullable();

const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

const horarioSchema = z
  .object({
    dias: z
      .array(z.number().int().min(0, 'dia da semana vai de 0 a 6').max(6, 'dia da semana vai de 0 a 6'))
      .min(1, 'informe ao menos um dia da semana (0 = domingo … 6 = sábado)'),
    inicio: z.string().regex(HORA, 'inicio precisa ser HH:MM'),
    fim: z.string().regex(HORA, 'fim precisa ser HH:MM'),
  })
  .refine((h) => h.inicio < h.fim, { message: 'fim precisa vir depois de inicio', path: ['fim'] });

const janelaSchema = z
  .object({
    inicio: z.string().regex(HORA, 'janela.inicio precisa ser HH:MM'),
    fim: z.string().regex(HORA, 'janela.fim precisa ser HH:MM'),
  })
  .refine((j) => j.inicio < j.fim, { message: 'janela.fim precisa vir depois de janela.inicio', path: ['fim'] });

/**
 * v1.1 — item do catálogo. `duracaoMinutos` passou a ser opcional: plano
 * mensal e pacote têm preço mas não têm "duração de atendimento". Só o item
 * agendável (padrão: tem duração) vira serviço de agenda; TODOS entram na
 * seção CATÁLOGO do prompt.
 */
const servicoSchema = z
  .object({
    nome: texto(120, 'nome do serviço'),
    duracaoMinutos: z
      .number({ invalid_type_error: 'duracaoMinutos precisa ser número' })
      .int('duracaoMinutos precisa ser inteiro')
      .min(5, 'duracaoMinutos precisa ser entre 5 e 600')
      .max(600, 'duracaoMinutos precisa ser entre 5 e 600')
      .optional()
      .nullable(),
    // Ausente/null = "valor sob consulta" (o agente não inventa); 0 = gratuito.
    valorPadrao: z
      .number({ invalid_type_error: 'valorPadrao precisa ser número' })
      .min(0, 'valorPadrao não pode ser negativo')
      .max(9_999_999, 'valorPadrao alto demais')
      .optional()
      .nullable(),
    unidade: z
      .enum(UNIDADES, { errorMap: () => ({ message: `unidade precisa ser um de: ${UNIDADES.join(', ')}` }) })
      .optional()
      .nullable(),
    agendavel: z.boolean({ invalid_type_error: 'agendavel precisa ser true ou false' }).optional(),
    descricao: textoOpcional(600, 'descricao do serviço'),
  })
  .transform((s) => ({ ...s, valorPadrao: s.valorPadrao ?? null, agendavel: s.agendavel ?? s.duracaoMinutos != null }))
  .superRefine((s, ctx) => {
    if (s.agendavel && s.duracaoMinutos == null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['duracaoMinutos'],
        message: 'serviço agendável precisa de duracaoMinutos (5 a 600) — ou marque agendavel: false',
      });
    }
  });

const campoMemoriaSchema = z.object({
  chave: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_]{1,48}$/, 'chave precisa ser minúscula, sem espaço, começando por letra (ex.: motivo_contato)'),
  descricao: texto(400, 'descricao do campo de memória'),
});

const linkSchema = z.object({
  rotulo: texto(80, 'rotulo do link'),
  url: z.string().trim().url('url precisa ser um endereço completo (https://…)').max(500),
});

const listaDeTextos = (max: number, maxCada: number, nome: string) =>
  z.array(texto(maxCada, nome)).max(max, `${nome}: no máximo ${max} itens`).optional().default([]);

/**
 * 02/12 — `regras.nuncaDizer`: palavras e expressões que o cliente vetou.
 * Curto de propósito (é um termo, não uma regra): a regra por extenso continua
 * em `regras.limites`.
 */
const listaDeTermosVetados = () =>
  z
    .array(
      z
        .string({
          required_error: 'termo de nuncaDizer é obrigatório',
          invalid_type_error: 'termo de nuncaDizer precisa ser texto',
        })
        .trim()
        .min(MIN_TAMANHO_DO_TERMO, `termo de nuncaDizer precisa ter ao menos ${MIN_TAMANHO_DO_TERMO} caracteres`)
        .max(MAX_TAMANHO_DO_TERMO, `termo de nuncaDizer passa de ${MAX_TAMANHO_DO_TERMO} caracteres`),
      { invalid_type_error: 'regras.nuncaDizer precisa ser uma lista de termos' }
    )
    .max(MAX_TERMOS_VETADOS, `nuncaDizer: no máximo ${MAX_TERMOS_VETADOS} termos`)
    .optional()
    .default([]);

/** v1.2 — etapa do roteiro com o que o agente precisa para pular, sair e exemplificar. */
const etapaEstruturadaSchema = z.object({
  etapa: texto(80, 'etapa do roteiro'),
  objetivo: texto(300, 'objetivo da etapa'),
  exemplo: textoOpcional(300, 'exemplo da etapa'),
  saiQuando: textoOpcional(200, 'saiQuando da etapa'),
  pulaSe: textoOpcional(200, 'pulaSe da etapa'),
});

/** v1.1 — o bloco de vendas (só com `agente.papel: "sdr"`). */
const vendasSchema = z.object({
  objetivo: z
    .enum(OBJETIVOS_DE_VENDA, {
      errorMap: () => ({ message: `vendas.objetivo precisa ser um de: ${OBJETIVOS_DE_VENDA.join(', ')}` }),
    })
    .optional()
    .default('agendar avaliacao'),
  // v1.2 — string (como sempre) OU objeto estruturado; os dois podem se misturar.
  roteiro: z
    .array(z.union([texto(300, 'etapa do roteiro'), etapaEstruturadaSchema]))
    .max(MAX_ROTEIRO, `vendas.roteiro: no máximo ${MAX_ROTEIRO} etapas`)
    .optional()
    .default([]),
  objecoes: z
    .array(z.object({ objecao: texto(300, 'objecao'), resposta: texto(600, 'resposta da objeção') }))
    .max(MAX_OBJECOES, `vendas.objecoes: no máximo ${MAX_OBJECOES}`)
    .optional()
    .default([]),
  gatilhos: listaDeTextos(12, 200, 'gatilho'),
  fechamento: textoOpcional(500, 'vendas.fechamento'),
});

/** v1.2 — a persona sai de `regras.limites`: tem seção própria no prompt. */
const personaSchema = z
  .object({
    personalidade: textoOpcional(500, 'persona.personalidade'),
    tom: textoOpcional(400, 'persona.tom'),
    tamanho: textoOpcional(200, 'persona.tamanho'),
    variedade: textoOpcional(300, 'persona.variedade'),
  })
  .transform((p) => ({
    personalidade: p.personalidade?.trim() || null,
    tom: p.tom?.trim() || null,
    tamanho: p.tamanho?.trim() || null,
    variedade: p.variedade?.trim() || null,
  }));

const exemploSchema = z
  .object({
    caso: texto(60, 'caso do exemplo'),
    dialogo: z
      .array(z.object({ lead: texto(400, 'fala do lead'), agente: texto(400, 'fala do agente') }), {
        required_error: 'dialogo do exemplo é obrigatório',
      })
      .min(1, 'dialogo precisa ter ao menos uma troca (lead e agente)')
      .max(6, 'dialogo: no máximo 6 trocas'),
  })
  .superRefine((e, ctx) => {
    const total = e.caso.length + e.dialogo.reduce((n, d) => n + d.lead.length + d.agente.length, 0);
    if (total > MAX_CHARS_POR_EXEMPLO) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `cada exemplo passa de ${MAX_CHARS_POR_EXEMPLO} caracteres (tem ${total}); encurte o diálogo`,
      });
    }
  });

const naoAtendeSchema = z.object({
  situacao: texto(200, 'situacao de naoAtende'),
  resposta: texto(300, 'resposta de naoAtende'),
});

/** v1.2 — item de `sempreTransferir`: texto, ou `{ chave, texto }` (`quando` é aceito como sinônimo de `texto`). */
const itemSempreTransferirTexto = texto(200, 'item de sempreTransferir');
const itemSempreTransferirObjeto = z
  .object({
    chave: z
      .string({ required_error: 'chave é obrigatória' })
      .trim()
      .regex(/^[a-z][a-z0-9_]{0,39}$/, 'chave precisa ser minúscula, sem espaço, começando por letra (ex.: cobranca)'),
    texto: textoOpcional(200, 'texto da regra de transferência'),
    quando: textoOpcional(200, 'quando da regra de transferência'),
  })
  .superRefine((o, ctx) => {
    if (!o.texto?.trim() && !o.quando?.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['texto'], message: 'informe o texto da regra de transferência' });
    }
    if (CHAVES_RESERVADAS.includes(o.chave) || /^item_\d+$/.test(o.chave)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['chave'], message: `a chave "${o.chave}" é reservada; escolha outra` });
    }
  })
  .transform((o) => ({ chave: o.chave, texto: (o.texto?.trim() || o.quando?.trim()) as string }));

// Não é `z.union`: ele esconde o motivo atrás de "Invalid input".
const itemSempreTransferirSchema = z.any().transform((v, ctx): string | { chave: string; texto: string } => {
  const r =
    typeof v === 'string' ? itemSempreTransferirTexto.safeParse(v) : itemSempreTransferirObjeto.safeParse(v);
  if (!r.success) {
    for (const i of r.error.issues) ctx.addIssue({ ...i });
    return z.NEVER;
  }
  return r.data;
});

/** v1.2 — política de preço. */
const politicaDePrecoSchema = z.object({
  modo: z.enum(MODOS_DE_PRECO, {
    errorMap: () => ({ message: `politicas.preco.modo precisa ser um de: ${MODOS_DE_PRECO.join(', ')}` }),
  }),
  frasePivo: textoOpcional(300, 'politicas.preco.frasePivo'),
  motivo: textoOpcional(300, 'politicas.preco.motivo'),
});

// ---- Follow-up v1.1: intervalos por toque + compatibilidade com v1 ----

const INTERVALO = /^(\d{1,3})\s*([hd])$/i;

/** "2h" → 2, "1d" → 24, "3d" → 72. Lança se não for intervalo. */
export function horasDoIntervalo(intervalo: string): number {
  const m = INTERVALO.exec(intervalo.trim());
  if (!m) throw new Error(`intervalo inválido: ${intervalo}`);
  const n = Number(m[1]);
  return m[2].toLowerCase() === 'd' ? n * 24 : n;
}

/** "2h" e "1d" como o operador escreveu (sem espaço, minúsculo). */
function normalizarIntervalo(intervalo: string): string {
  const m = INTERVALO.exec(intervalo.trim())!;
  return `${Number(m[1])}${m[2].toLowerCase()}`;
}

const intervaloSchema = z
  .string({ invalid_type_error: 'intervalo precisa ser texto como "2h" ou "1d"' })
  .trim()
  .regex(INTERVALO, 'intervalo precisa ser como "2h", "1d" ou "3d"')
  .refine(
    (v) => {
      // O zod roda o refine mesmo quando o regex já falhou: formato inválido
      // passa aqui (o erro do regex é o que o operador precisa ler).
      if (!INTERVALO.test(v)) return true;
      const h = horasDoIntervalo(v);
      return h >= 1 && h <= 720;
    },
    'intervalo vai de 1h a 30d'
  );

const MENSAGEM_PADRAO_FOLLOWUP = 'Oi {{nome}}, ficou alguma dúvida? Posso ajudar.';

const followupSchema = z
  .object({
    ativo: z.boolean({ invalid_type_error: 'followup.ativo precisa ser true ou false' }),
    /** v1.1 — um intervalo por toque. Substitui aposHoras/maxTentativas. */
    tentativas: z
      .array(intervaloSchema)
      .max(MAX_TENTATIVAS, `followup.tentativas: no máximo ${MAX_TENTATIVAS}`)
      .optional()
      .nullable(),
    /** v1.1 — janela em que o toque pode sair (padrão 08:00–20:00). */
    janela: janelaSchema.optional().nullable(),
    /** v1.1 — mensagem de referência por toque (sem → `mensagem` para todos). */
    mensagens: z
      .array(texto(500, 'mensagem de follow-up'))
      .max(MAX_TENTATIVAS, `followup.mensagens: no máximo ${MAX_TENTATIVAS}`)
      .optional()
      .nullable(),
    /** v1 — compatibilidade: vira `tentativas` iguais. */
    aposHoras: z
      .number({ invalid_type_error: 'aposHoras precisa ser número' })
      .int('aposHoras precisa ser inteiro')
      .min(1, 'aposHoras vai de 1 a 720')
      .max(720, 'aposHoras vai de 1 a 720')
      .optional()
      .nullable(),
    /** v1 — compatibilidade: quantidade de toques quando não há `tentativas`. */
    maxTentativas: z
      .number({ invalid_type_error: 'maxTentativas precisa ser número' })
      .int('maxTentativas precisa ser inteiro')
      .min(1, `maxTentativas vai de 1 a ${MAX_TENTATIVAS}`)
      .max(MAX_TENTATIVAS, `maxTentativas vai de 1 a ${MAX_TENTATIVAS}`)
      .optional()
      .nullable(),
    mensagem: texto(500, 'followup.mensagem').default(MENSAGEM_PADRAO_FOLLOWUP),
    /**
     * v1.5-onda4 (E7.5) — depois do ÚLTIMO toque sem resposta, o lead vai para a etapa Perdido (fixa da conta).
     * Desligado por padrão: decisão do dono do produto em aberto.
     */
    moverParaPerdido: z.boolean({ invalid_type_error: 'followup.moverParaPerdido precisa ser true ou false' }).optional().nullable(),
  })
  .transform((f) => {
    const tentativas =
      f.tentativas && f.tentativas.length > 0
        ? f.tentativas.map(normalizarIntervalo)
        : Array.from({ length: f.maxTentativas ?? 2 }, () => `${f.aposHoras ?? 24}h`);
    return {
      ativo: f.ativo,
      tentativas,
      janela: f.janela ?? { ...JANELA_PADRAO_FOLLOWUP },
      mensagem: f.mensagem,
      mensagens: f.mensagens ?? [],
      moverParaPerdido: f.moverParaPerdido === true,
      // Derivados, sempre coerentes com `tentativas` — quem lia v1 continua lendo.
      aposHoras: horasDoIntervalo(tentativas[0]),
      maxTentativas: tentativas.length,
    };
  });

export const specSchema = z
  .object({
    versao: z
      .union([z.literal(1), z.literal(1.1), z.literal('1.1'), z.literal(1.2), z.literal('1.2')], {
        errorMap: () => ({ message: 'versao precisa ser 1, 1.1 ou 1.2' }),
      })
      .transform((v) => (v === '1.1' ? 1.1 : v === '1.2' ? 1.2 : v)),
    negocio: z.object({
      nome: texto(120, 'negocio.nome'),
      segmento: z.enum(SEGMENTOS, {
        errorMap: () => ({ message: `segmento precisa ser um de: ${SEGMENTOS.join(', ')}` }),
      }),
      sobre: texto(8000, 'negocio.sobre'),
      endereco: textoOpcional(300, 'negocio.endereco'),
      contato: textoOpcional(300, 'negocio.contato'),
      diferenciais: listaDeTextos(20, 200, 'diferencial'),
    }),
    agente: z.object({
      nome: texto(60, 'agente.nome'),
      // v1.2 — com `persona`, o tom não é obrigatório (e é ignorado no prompt).
      tom: z
        .enum(TONS, {
          errorMap: () => ({ message: `tom precisa ser um de: ${TONS.join(', ')}` }),
        })
        .optional(),
      persona: personaSchema.optional().nullable(),
      papel: z
        .enum(PAPEIS, { errorMap: () => ({ message: `papel precisa ser um de: ${PAPEIS.join(', ')}` }) })
        .optional()
        .default('recepcao'),
      apresentacao: textoOpcional(300, 'agente.apresentacao'),
      provider: z
        .enum(['openai', 'anthropic'], {
          errorMap: () => ({ message: 'provider precisa ser openai ou anthropic' }),
        })
        .optional()
        .nullable(),
      model: textoOpcional(80, 'agente.model'),
      // v1.5 (E4.4) — experimento: o roteiro de venda sai do prompt fixo e a fase ativa
      // (descoberta | oferta | agendado) entra no bloco dinâmico. Desligado por padrão.
      promptPorEtapa: z.boolean().optional(),
      raciocinio: z
        .enum(RACIOCINIOS, {
          errorMap: () => ({ message: `raciocinio precisa ser um de: ${RACIOCINIOS.join(', ')}` }),
        })
        .optional()
        .nullable(),
      // v1.5 (E1.7) — `verbosity` do modelo; 400 se o modelo não aceita (tabela de capacidades).
      verbosidade: z
        .enum(['low', 'medium', 'high'], {
          errorMap: () => ({ message: 'verbosidade precisa ser um de: low, medium, high' }),
        })
        .optional()
        .nullable(),
      temperatura: z
        .number({ invalid_type_error: 'temperatura precisa ser número' })
        .min(0, 'temperatura vai de 0 a 2')
        .max(2, 'temperatura vai de 0 a 2')
        .optional()
        .nullable(),
    }),
    vendas: vendasSchema.optional().nullable(),
    servicos: z.array(servicoSchema).max(MAX_SERVICOS, `servicos: no máximo ${MAX_SERVICOS}`).optional().default([]),
    agenda: z
      .object({
        ativo: z.boolean({ invalid_type_error: 'agenda.ativo precisa ser true ou false' }),
        fuso: textoOpcional(60, 'agenda.fuso'),
        horarios: z.array(horarioSchema).max(14, 'agenda.horarios: no máximo 14 faixas').optional().default([]),
        profissionais: z
          .array(
            z.object({
              email: z.string().trim().email('e-mail do profissional inválido'),
              // E7.3 — como o lead lê o nome no lembrete ("Dra. Natiele"); ausente = nome do usuário.
              nomeExibicao: textoOpcional(120, 'agenda.profissionais[].nomeExibicao'),
            })
          )
          .max(50, 'agenda.profissionais: no máximo 50')
          .optional()
          .default([]),
        antecedenciaMinimaHoras: z
          .number({ invalid_type_error: 'antecedenciaMinimaHoras precisa ser número' })
          .min(0, 'antecedenciaMinimaHoras vai de 0 a 168')
          .max(168, 'antecedenciaMinimaHoras vai de 0 a 168')
          .optional()
          .default(2),
        // TRAVA PARA MARCAR. Ligada: `agendar` só confirma a reserva pendente da
        // conversa; e serviço com `valorPadrao` > 0 só é marcado depois de o
        // agente ter dito esse valor ao lead numa mensagem posterior à reserva.
        // AUSENTE = calculado (onda 2): ligada quando algum serviço agendável
        // tem `valorPadrao` > 0; `true`/`false` explícito vence. O que sai de
        // `validarSpec` já traz o valor efetivo (ver `resolverExigirReserva`).
        exigirReserva: z.boolean({ invalid_type_error: 'agenda.exigirReserva precisa ser true ou false' }).optional(),
        // Correções 17/12 (item 2): feriados nacionais (os móveis incluídos) fechados por padrão;
        // `false` desliga. `bloqueios[]`: recesso, feriado local — { inicio, fim, motivo }, AAAA-MM-DD.
        feriadosNacionais: z.boolean({ invalid_type_error: 'agenda.feriadosNacionais precisa ser true ou false' }).optional(),
        bloqueios: z
          .unknown()
          .optional()
          .transform((v, ctx) => {
            const { bloqueios, erros } = validarBloqueios(v);
            for (const message of erros) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
            return bloqueios;
          }),
      })
      .optional()
      .default({ ativo: false, horarios: [], profissionais: [], antecedenciaMinimaHoras: 2 }),
    triagem: z
      .object({
        perguntas: listaDeTextos(12, 200, 'pergunta de triagem'),
        camposMemoria: z.array(campoMemoriaSchema).max(40, 'camposMemoria: no máximo 40').optional().default([]),
      })
      .optional()
      .default({ perguntas: [], camposMemoria: [] }),
    regras: z
      .object({
        nuncaResponder: listaDeTextos(30, 200, 'item de nuncaResponder'),
        sempreTransferir: z
          .array(itemSempreTransferirSchema)
          .max(30, 'item de sempreTransferir: no máximo 30 itens')
          .optional()
          .default([]),
        limites: listaDeTextos(30, 300, 'limite'),
        linksUteis: z.array(linkSchema).max(20, 'linksUteis: no máximo 20').optional().default([]),
        // 02/12 — termos que o cliente vetou ("gratuita", "sem compromisso").
        // NÃO vira texto de prompt: liga a checagem de saída — a resposta que
        // traz um termo da lista (sem "não" logo antes) volta ao modelo uma
        // vez para reescrever. Ver `ai/checagem-de-saida.ts`.
        nuncaDizer: listaDeTermosVetados(),
      })
      .optional()
      .default({ nuncaResponder: [], sempreTransferir: [], limites: [], linksUteis: [], nuncaDizer: [] }),
    // v1.2 — o que antes ia para `regras.limites`.
    exemplos: z.array(exemploSchema).max(MAX_EXEMPLOS, `exemplos: no máximo ${MAX_EXEMPLOS}`).optional().default([]),
    naoAtende: z.array(naoAtendeSchema).max(MAX_NAO_ATENDE, `naoAtende: no máximo ${MAX_NAO_ATENDE}`).optional().default([]),
    politicas: z
      .object({
        preco: politicaDePrecoSchema.optional().nullable(),
        // Correções 17/12 (item 3): "se_perguntarem" (padrão, o de sempre) ou "declarar" — a Resolução
        // CFM 2.454/2026 obriga clínica médica a dizer que é IA na primeira mensagem.
        ia: z
          .object({
            modo: z.enum(MODOS_DE_IA, {
              errorMap: () => ({ message: `politicas.ia.modo precisa ser um de: ${MODOS_DE_IA.join(', ')}` }),
            }),
          })
          .optional()
          .nullable(),
      })
      .optional()
      .nullable(),
    funil: z
      .object({
        etapaAoAtender: texto(100, 'funil.etapaAoAtender').default('Em atendimento'),
        etapaAoAgendar: texto(100, 'funil.etapaAoAgendar').default('Agendado'),
        etapaAoTransferir: texto(100, 'funil.etapaAoTransferir').default('Com humano'),
      })
      .optional()
      .default({ etapaAoAtender: 'Em atendimento', etapaAoAgendar: 'Agendado', etapaAoTransferir: 'Com humano' }),
    transferencia: z
      .object({
        mensagemAoCliente: texto(500, 'transferencia.mensagemAoCliente').default(
          'Vou chamar alguém da equipe para te ajudar, um instante.'
        ),
      })
      .optional()
      .default({ mensagemAoCliente: 'Vou chamar alguém da equipe para te ajudar, um instante.' }),
    followup: followupSchema.optional().default({ ativo: false }),
    // v1.5 (E5.3) — ajuste da descrição de ferramentas: `{ "consultar_horarios": { "complemento": "..." } }`.
    ferramentas: z
      .record(z.object({ complemento: texto(MAX_COMPLEMENTO_DA_FERRAMENTA, 'ferramentas.complemento') }))
      .optional()
      .nullable(),
    conhecimento: z
      .object({
        textos: z
          .array(z.object({ titulo: texto(300, 'titulo do texto'), conteudo: texto(100_000, 'conteudo do texto') }))
          .max(MAX_TEXTOS, `conhecimento.textos: no máximo ${MAX_TEXTOS}`)
          .optional()
          .default([]),
        faq: z
          .array(z.object({ pergunta: texto(500, 'pergunta do FAQ'), resposta: texto(2000, 'resposta do FAQ') }))
          .max(MAX_FAQ, `conhecimento.faq: no máximo ${MAX_FAQ}`)
          .optional()
          .default([]),
      })
      .optional()
      .default({ textos: [], faq: [] }),
    inboxIds: z.array(z.string().uuid('inboxIds precisa conter ids (uuid)')).max(50).optional().nullable(),
  })
  .superRefine((spec, ctx) => {
    // `vendas` descreve como vender; só faz sentido em quem vende.
    if (spec.vendas && spec.agente?.papel !== 'sdr') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['vendas'],
        message: 'vendas só é aceito com agente.papel = "sdr" (o padrão é "recepcao")',
      });
    }
    if (!spec.agente?.tom && !spec.agente?.persona) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['agente', 'tom'],
        message: `tom precisa ser um de: ${TONS.join(', ')}`,
      });
    }
    for (const nome of Object.keys(spec.ferramentas ?? {})) {
      if (!(FERRAMENTAS_COM_COMPLEMENTO as readonly string[]).includes(nome)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ferramentas', nome],
          message: `ferramentas: "${nome}" não é uma ferramenta que aceita complemento. Aceitas: ${FERRAMENTAS_COM_COMPLEMENTO.join(', ')}`,
        });
      }
    }
    // Chave de transferência repetida faria dois itens virarem o mesmo motivo.
    const vistas = new Set<string>();
    spec.regras?.sempreTransferir?.forEach((item, i) => {
      if (typeof item === 'string') return;
      if (vistas.has(item.chave)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['regras', 'sempreTransferir', i, 'chave'],
          message: `a chave "${item.chave}" aparece mais de uma vez`,
        });
      }
      vistas.add(item.chave);
    });
  })
  .transform((spec) => resolverExigirReserva({ ...spec, agente: { ...spec.agente, tom: spec.agente.tom ?? ('acolhedor' as Tom) } }));

/**
 * `agenda.exigirReserva` efetivo: o que o spec disse (true/false) ou, ausente,
 * ligado quando algum serviço AGENDÁVEL tem `valorPadrao` > 0 (preço vira
 * reserva → valor dito → marcar). Idempotente: o spec já resolvido volta igual.
 */
export function exigirReservaEfetivo(spec: {
  agenda: { exigirReserva?: boolean };
  servicos: { agendavel: boolean; duracaoMinutos?: number | null; valorPadrao?: number | null }[];
}): boolean {
  if (typeof spec.agenda.exigirReserva === 'boolean') return spec.agenda.exigirReserva;
  return spec.servicos.some((s) => s.agendavel && s.duracaoMinutos != null && (s.valorPadrao ?? 0) > 0);
}

function resolverExigirReserva<T extends { agenda: { exigirReserva?: boolean }; servicos: Parameters<typeof exigirReservaEfetivo>[0]['servicos'] }>(spec: T): T {
  return { ...spec, agenda: { ...spec.agenda, exigirReserva: exigirReservaEfetivo(spec) } };
}

export type SpecV1 = z.infer<typeof specSchema>;
/** O que o operador manda (antes dos defaults). */
export type SpecV1Entrada = z.input<typeof specSchema>;

/**
 * Rede de segurança contra o "Required" em inglês do zod.
 *
 * Campo obrigatório ausente sem `required_error` próprio (um objeto inteiro,
 * como `negocio` ou `agente`) vira "<caminho> é obrigatório". Mensagem que o
 * schema já define em português tem precedência: este mapa só age quando o
 * texto que chegaria ao operador seria o padrão em inglês.
 */
export const mapaDeErrosEmPortugues: z.ZodErrorMap = (issue, ctx) => {
  if (issue.code === z.ZodIssueCode.invalid_type && issue.received === 'undefined' && ctx.defaultError === 'Required') {
    const caminho = issue.path.join('.');
    return { message: caminho ? `${caminho} é obrigatório` : 'corpo da requisição é obrigatório' };
  }
  return { message: ctx.defaultError };
};

/** `schema.parse` com o mapa acima — use em todo parse que recebe o spec. */
export function parseEmPortugues<T extends z.ZodTypeAny>(schema: T, bruto: unknown): z.infer<T> {
  return schema.parse(bruto, { errorMap: mapaDeErrosEmPortugues });
}

/**
 * Valida e normaliza. Lança o ZodError cru: o error.middleware já o transforma
 * em 400 com `fieldErrors` por caminho.
 */
export function validarSpec(bruto: unknown): SpecV1 {
  return parseEmPortugues(specSchema, bruto);
}

/** Os três nomes de etapa que o spec pede, sem repetição e sem vazio. */
export function etapasDoSpec(spec: SpecV1): string[] {
  const nomes = [spec.funil.etapaAoAtender, spec.funil.etapaAoAgendar, spec.funil.etapaAoTransferir]
    .map((n) => n.trim())
    .filter(Boolean);
  const vistos = new Set<string>();
  return nomes.filter((n) => {
    const k = n.toLowerCase();
    if (vistos.has(k)) return false;
    vistos.add(k);
    return true;
  });
}

/** Só os itens que viram serviço de agenda (Product com duração). */
export function servicosAgendaveis(spec: SpecV1): (SpecV1['servicos'][number] & { duracaoMinutos: number })[] {
  return spec.servicos.filter(
    (s): s is SpecV1['servicos'][number] & { duracaoMinutos: number } => s.agendavel && s.duracaoMinutos != null
  );
}

/** O texto do item de `sempreTransferir`, venha como string ou como `{ chave, texto }`. */
export function textoDaRegraDeTransferencia(item: string | { chave: string; texto: string }): string {
  return typeof item === 'string' ? item : item.texto;
}

/**
 * Avisos (nunca 400) sobre o spec: o que o provisionamento aceita, mas que
 * provavelmente não é o que o operador queria.
 */
export function avisosDoSpec(spec: SpecV1): string[] {
  const avisos: string[] = [];
  if (spec.agente.papel === 'sdr' && !spec.vendas) {
    avisos.push(
      'Papel "sdr" sem o bloco `vendas`: o agente usa o roteiro de venda padrão. Informe `vendas` (objetivo, roteiro, objeções) para o agente vender do seu jeito.'
    );
  }
  if (spec.agente.promptPorEtapa === true && !(spec.agente.papel === 'sdr' && spec.agenda.ativo)) {
    avisos.push(
      '`agente.promptPorEtapa` só vale para papel "sdr" com agenda ativa (a fase vem da agenda); foi ignorado e o prompt sai como sempre.'
    );
  }
  return avisos;
}
