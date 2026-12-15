/**
 * T-038 — o agente editado por cima do canvas.
 *
 * Estes testes existem por causa de um bug que passou em produção: incluir uma
 * rota nova reescrevia o enum de `rota` SÓ com a rota nova. Como o backend
 * resolve a saída por `rota` antes de olhar qualquer outro campo, o modelo —
 * proibido de dizer respondeu/humano/encerrou — mandava TODA conversa pelo
 * desvio. As três saídas de sempre morriam sem erro nenhum na tela.
 *
 * `comRotas` não é exportada de propósito (o texto do formato é a única fonte
 * de verdade), então o que se trava aqui é o que de fato importa: o payload que
 * sai para a API depois do usuário mexer na interface.
 *
 * Segunda leva: o enum de `etapa` era uma lista fixa que não existia em conta
 * nenhuma; o "quando usar" de cada rota vai na descrição que o modelo lê; e a
 * memória virou nativa — `lembrar` deixou de ser um toggle.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PainelAgente } from './PainelAgente';
import {
  aiService,
  type AiAgent,
  type AiAgentInput,
  type AiStatus,
} from '@/services/ai.backend.service';
import { tagsBackendService } from '@/services/tags.backend.service';
import { teamsBackendService, type TeamWithMembers } from '@/services/teams.backend.service';
import {
  agendaBackendService,
  type AgendaConfiguracaoResponse,
  type ProfissionalDaAgenda,
} from '@/services/agenda.backend.service';
import type { Tag } from '@/services/tags.cloud.service';

vi.mock('@/services/ai.backend.service', () => ({
  aiService: {
    getStatus: vi.fn(),
    listAgents: vi.fn(),
    createAgent: vi.fn(),
    updateAgent: vi.fn(),
    deleteAgent: vi.fn(),
  },
}));

vi.mock('@/services/tags.backend.service', () => ({
  tagsBackendService: { listStageTags: vi.fn() },
}));

vi.mock('@/services/teams.backend.service', () => ({
  teamsBackendService: { listTeams: vi.fn() },
}));

vi.mock('@/services/agenda.backend.service', () => ({
  agendaBackendService: { getConfiguracao: vi.fn() },
}));

// O backend escopa pelo JWT; o hook só precisa de um account_id qualquer.
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { account_id: 'acc1' }, account: null }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { toast } from 'sonner';

const servico = vi.mocked(aiService);
const etapasApi = vi.mocked(tagsBackendService);
const timesApi = vi.mocked(teamsBackendService);
const agendaApi = vi.mocked(agendaBackendService);
const avisos = vi.mocked(toast);

const STATUS: AiStatus = {
  providers: { openai: true, anthropic: true },
  knowledgeBaseReady: true,
  transcriptionReady: true,
  tools: [],
};

const FERRAMENTAS: AiStatus['tools'] = [
  { name: 'lembrar', description: 'Guarda um fato sobre a pessoa.' },
  { name: 'buscar_conhecimento', description: 'Consulta a base de conhecimento.' },
];

/** Os seis slugs que o painel antigo inventava. Agora só valem se o funil os tiver. */
const ETAPAS = [
  'novo-lead',
  'em-atendimento',
  'aguardando-resposta',
  'agendado',
  'convertido',
  'perdido',
];

function etapa(slug: string, name: string, ordem: number): Tag {
  return {
    id: `tag-${slug}`,
    account_id: 'acc1',
    funnel_id: 'f1',
    name,
    slug,
    type: 'stage',
    color: '#000',
    ordem,
    ativo: true,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

/** O funil "de sempre": as seis etapas com os slugs que os formatos antigos usam. */
const FUNIL_PADRAO: Tag[] = ETAPAS.map((slug, i) =>
  etapa(slug, slug.replace(/-/g, ' '), i)
);

function time(over: Partial<TeamWithMembers> = {}): TeamWithMembers {
  return {
    id: 't1',
    accountId: 'acc1',
    name: 'Financeiro',
    description: null,
    allowAutoAssign: true,
    sharedVisibility: true,
    businessHours: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    members: [],
    ...over,
  };
}

function profissional(over: Partial<ProfissionalDaAgenda> = {}): ProfissionalDaAgenda {
  return {
    userId: 'u1',
    nome: 'Dra. Marina',
    email: 'marina@clinica.com',
    ativo: true,
    horarios: { '1': [{ inicio: '09:00', fim: '18:00' }] },
    intervaloMinutos: 15,
    google: { conectado: true, email: 'marina@gmail.com', podeEscrever: true, precisaReconectar: false, motivo: null },
    ...over,
  };
}

const CONFIG_AGENDA: AgendaConfiguracaoResponse = {
  configuracao: {
    antecedenciaMinimaMinutos: 120,
    janelaMaximaDias: 14,
    passoMinutos: 15,
    holdMinutos: 5,
    etapaAoAgendar: null,
  },
  profissionais: [profissional()],
  servicos: [{ id: 'p1', nome: 'Botox', duracaoMinutos: 30, ativo: true }],
};

function agente(over: Partial<AiAgent> = {}): AiAgent {
  return {
    id: 'a1',
    name: 'Marcus SDR',
    description: 'Qualifica lead novo de WhatsApp',
    // O tipo do service ainda tem `role` (compatibilidade); o painel não lê nem envia.
    role: 'responder',
    systemPrompt: 'Você se chama Marcus.',
    provider: 'openai',
    model: 'gpt-4o-mini',
    temperature: 0.7,
    maxTokens: 1024,
    historyLimit: 20,
    knowledgeBaseId: null,
    knowledgeBase: null,
    tools: [],
    outputSchema: null,
    subAgentIds: [],
    agenda: null,
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

/** Formato completo, do jeito que o backend sugere — sem `rota`. */
const ESQUEMA_SADIO: Record<string, unknown> = {
  type: 'object',
  properties: {
    mensagem_de_resposta: { type: 'string', description: 'O que enviar ao lead.' },
    etapa: { type: 'string', enum: ETAPAS, description: 'Etapa do funil.' },
    transferir_para_humano: { type: 'boolean', description: 'Pediu humano.' },
    resolver_conversa: { type: 'boolean', description: 'Acabou.' },
  },
  required: ['mensagem_de_resposta', 'etapa', 'transferir_para_humano'],
};

function esquemaComRota(rota: Record<string, unknown>): Record<string, unknown> {
  return {
    ...ESQUEMA_SADIO,
    properties: { ...(ESQUEMA_SADIO.properties as Record<string, unknown>), rota },
  };
}

interface EsquemaLido {
  properties: Record<string, Record<string, unknown> | undefined>;
  required: string[];
}

/** Lê o formato que foi ENVIADO para a API, sem `any` e sem confiar em forma. */
function esquemaEnviado(input: AiAgentInput | undefined): EsquemaLido {
  const bruto = input?.outputSchema;
  if (!bruto || typeof bruto !== 'object') {
    throw new Error('nenhum formato de resposta foi enviado para a API');
  }
  const props = bruto.properties;
  const required = bruto.required;
  return {
    properties:
      props && typeof props === 'object'
        ? (props as Record<string, Record<string, unknown> | undefined>)
        : {},
    required: Array.isArray(required)
      ? required.filter((c): c is string => typeof c === 'string')
      : [],
  };
}

function enumDaRota(esquema: EsquemaLido): string[] {
  const lista = esquema.properties.rota?.enum;
  return Array.isArray(lista) ? lista.filter((v): v is string => typeof v === 'string') : [];
}

function ultimoUpdate(): AiAgentInput | undefined {
  return servico.updateAgent.mock.calls.at(-1)?.[1];
}

function renderPainel(agentId: string | null = 'a1') {
  const onEscolher = vi.fn();
  const onFechar = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <PainelAgente agentId={agentId} onEscolher={onEscolher} onFechar={onFechar} />
    </QueryClientProvider>
  );
  return { ...utils, onEscolher, onFechar };
}

/** Espera o formulário aparecer — antes disso só existe o esqueleto de carga. */
function esperarFormulario() {
  return screen.findByLabelText('Nome');
}

/** Espera as etapas do funil chegarem: é delas que sai o enum gravado. */
function esperarEtapas() {
  return screen.findByTestId('pa-etapas');
}

function incluirRota(nome: string) {
  fireEvent.change(screen.getByPlaceholderText('financeiro'), { target: { value: nome } });
  fireEvent.click(screen.getByRole('button', { name: 'Incluir' }));
}

async function salvar() {
  fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));
  await waitFor(() => expect(servico.updateAgent).toHaveBeenCalled());
}

// O Select do Radix, aberto em jsdom, precisa de três coisas que o jsdom não
// tem (scrollIntoView, pointer capture e ResizeObserver) — mesmas do CamposDoNo.
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
  class ResizeObserverFalso {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(window, 'ResizeObserver', { writable: true, value: ResizeObserverFalso });
});

beforeEach(() => {
  vi.clearAllMocks();
  servico.getStatus.mockResolvedValue(STATUS);
  servico.listAgents.mockResolvedValue([agente()]);
  servico.updateAgent.mockImplementation((id, input) =>
    Promise.resolve(agente({ id, ...(input as Partial<AiAgent>) }))
  );
  servico.createAgent.mockImplementation((input) =>
    Promise.resolve(agente({ id: 'novo', ...(input as Partial<AiAgent>) }))
  );
  etapasApi.listStageTags.mockResolvedValue(FUNIL_PADRAO);
  timesApi.listTeams.mockResolvedValue([]);
  agendaApi.getConfiguracao.mockResolvedValue(CONFIG_AGENDA);
});

describe('enum de rota — o bug que mandava toda conversa pelo desvio', () => {
  it('incluir uma rota nova MANTÉM respondeu, humano e encerrou no enum', async () => {
    servico.listAgents.mockResolvedValue([agente({ outputSchema: ESQUEMA_SADIO })]);
    renderPainel();
    await esperarFormulario();

    incluirRota('financeiro');
    expect(screen.getByText('financeiro')).toBeInTheDocument();

    await salvar();

    // As fixas NA FRENTE e a nova no fim: é esta lista que o backend lê para
    // decidir a saída do bloco.
    expect(enumDaRota(esquemaEnviado(ultimoUpdate()))).toEqual([
      'respondeu',
      'humano',
      'encerrou',
      'financeiro',
    ]);
  });

  it('remover a última rota tira `rota` do formato em vez de deixar enum vazio', async () => {
    servico.listAgents.mockResolvedValue([
      agente({
        outputSchema: esquemaComRota({
          type: 'string',
          enum: ['respondeu', 'humano', 'encerrou', 'financeiro'],
        }),
      }),
    ]);
    renderPainel();
    await esperarFormulario();

    fireEvent.click(screen.getByRole('button', { name: 'Remover financeiro' }));
    await salvar();

    expect(esquemaEnviado(ultimoUpdate()).properties.rota).toBeUndefined();
  });

  it('segunda rota não apaga a primeira', async () => {
    servico.listAgents.mockResolvedValue([agente({ outputSchema: ESQUEMA_SADIO })]);
    renderPainel();
    await esperarFormulario();

    incluirRota('financeiro');
    incluirRota('suporte');

    await salvar();

    expect(enumDaRota(esquemaEnviado(ultimoUpdate()))).toEqual([
      'respondeu',
      'humano',
      'encerrou',
      'financeiro',
      'suporte',
    ]);
  });
});

describe('`rota` nunca é obrigatória', () => {
  it('sai de `required` mesmo quando o formato salvo a exigia', async () => {
    servico.listAgents.mockResolvedValue([
      agente({
        outputSchema: {
          ...esquemaComRota({
            type: 'string',
            enum: ['respondeu', 'humano', 'encerrou', 'financeiro'],
          }),
          // Formato legado: exigia a rota em toda mensagem.
          required: ['mensagem_de_resposta', 'rota'],
        },
      }),
    ]);
    renderPainel();
    await esperarFormulario();

    incluirRota('suporte');
    await salvar();

    const esquema = esquemaEnviado(ultimoUpdate());
    expect(esquema.required).not.toContain('rota');
    expect(esquema.required).toContain('mensagem_de_resposta');
  });
});

describe('formato padrão criado pelo painel', () => {
  it('agente sem formato ganha mensagem_de_resposta, etapa, humano e encerrou', async () => {
    servico.listAgents.mockResolvedValue([agente({ outputSchema: null })]);
    renderPainel();
    await esperarFormulario();
    await esperarEtapas();

    // Só a rota é criada pela interface; o resto do formato vem do padrão.
    incluirRota('financeiro');
    await salvar();

    const esquema = esquemaEnviado(ultimoUpdate());
    // Campo fora do formato = campo que o modelo fica PROIBIDO de emitir, por
    // causa do additionalProperties:false do modo estrito.
    expect(Object.keys(esquema.properties).sort()).toEqual(
      ['etapa', 'mensagem_de_resposta', 'resolver_conversa', 'rota', 'transferir_para_humano'].sort()
    );
    expect(esquema.properties.etapa?.enum).toEqual(ETAPAS);
    expect(esquema.required).toEqual([
      'mensagem_de_resposta',
      'etapa',
      'transferir_para_humano',
    ]);
  });
});

describe('formato com enum de rota quebrado', () => {
  const SO_O_DESVIO = esquemaComRota({ type: 'string', enum: ['financeiro'] });

  it('avisa, ao abrir, quais saídas fixas o enum não deixa o agente dizer', async () => {
    servico.listAgents.mockResolvedValue([agente({ outputSchema: SO_O_DESVIO })]);
    renderPainel();
    await esperarFormulario();

    const aviso = screen.getByText(/não deixa o agente dizer/i);
    expect(within(aviso).getByText('respondeu')).toBeInTheDocument();
    expect(within(aviso).getByText('humano')).toBeInTheDocument();
    expect(within(aviso).getByText('encerrou')).toBeInTheDocument();
  });

  it('"Repor as saídas fixas" conserta o enum e o aviso some', async () => {
    servico.listAgents.mockResolvedValue([agente({ outputSchema: SO_O_DESVIO })]);
    renderPainel();
    await esperarFormulario();

    fireEvent.click(screen.getByRole('button', { name: 'Repor as saídas fixas' }));
    expect(screen.queryByText(/não deixa o agente dizer/i)).toBeNull();

    await salvar();
    expect(enumDaRota(esquemaEnviado(ultimoUpdate()))).toEqual([
      'respondeu',
      'humano',
      'encerrou',
      'financeiro',
    ]);
  });

  it('formato sem os sinais de saída avisa só o que falta de verdade', async () => {
    servico.listAgents.mockResolvedValue([
      agente({
        outputSchema: {
          type: 'object',
          properties: {
            mensagem_de_resposta: { type: 'string' },
            transferir_para_humano: { type: 'boolean' },
            resolver_conversa: { type: 'boolean' },
          },
          required: ['mensagem_de_resposta'],
        },
      }),
    ]);
    renderPainel();
    await esperarFormulario();
    await esperarEtapas();

    const aviso = screen.getByText(/O formato não declara/i);
    expect(within(aviso).getByText('etapa')).toBeInTheDocument();
    expect(aviso.textContent).toContain('a etapa deixa de subir pro funil');
    // As outras duas consequências NÃO podem ser afirmadas: os campos estão lá.
    expect(aviso.textContent).not.toContain('a saída humano fica morta');
    expect(aviso.textContent).not.toContain('a saída encerrou fica morta');

    fireEvent.click(screen.getByRole('button', { name: 'Incluir os campos' }));
    await salvar();
    expect(esquemaEnviado(ultimoUpdate()).properties.etapa?.enum).toEqual(ETAPAS);
  });
});

describe('etapas vêm do funil real, não de uma lista fixa', () => {
  const FUNIL_DA_CONTA: Tag[] = [
    etapa('contato-feito', 'Contato feito', 0),
    etapa('proposta', 'Proposta', 1),
    etapa('fechado', 'Fechado', 2),
  ];

  it('mostra as etapas da conta como chips, na ordem do funil, e diz de onde vêm', async () => {
    etapasApi.listStageTags.mockResolvedValue(FUNIL_DA_CONTA);
    renderPainel();
    await esperarFormulario();

    const chips = await esperarEtapas();
    expect(within(chips).getAllByText(/./).map((c) => c.textContent)).toEqual([
      'Contato feito',
      'Proposta',
      'Fechado',
    ]);
    expect(screen.getByText(/Vêm do seu funil do Kanban\. Para mudar, edite o funil\./)).toBeInTheDocument();
    // Somente leitura: não existe campo pra digitar etapa.
    expect(screen.queryByRole('button', { name: /Remover Proposta/ })).toBeNull();
  });

  it('o enum gravado é o do funil — um formato antigo com os seis fixos é corrigido ao salvar', async () => {
    etapasApi.listStageTags.mockResolvedValue(FUNIL_DA_CONTA);
    servico.listAgents.mockResolvedValue([agente({ outputSchema: ESQUEMA_SADIO })]);
    renderPainel();
    await esperarFormulario();
    await esperarEtapas();

    // Qualquer mudança serve; o que interessa é o que sai no salvar.
    fireEvent.change(screen.getByLabelText('Nome'), { target: { value: 'Marcus' } });
    await salvar();

    expect(esquemaEnviado(ultimoUpdate()).properties.etapa?.enum).toEqual([
      'contato-feito',
      'proposta',
      'fechado',
    ]);
  });

  it('conta sem etapa: avisa em destaque e não grava enum nenhum', async () => {
    etapasApi.listStageTags.mockResolvedValue([]);
    servico.listAgents.mockResolvedValue([agente({ outputSchema: ESQUEMA_SADIO })]);
    renderPainel();
    await esperarFormulario();

    expect(await screen.findByText(/Seu funil não tem etapa nenhuma/)).toBeInTheDocument();

    await salvar();
    const etapaGravada = esquemaEnviado(ultimoUpdate()).properties.etapa;
    // A propriedade fica (o motor decide o que fazer com ela); a lista falsa não.
    expect(etapaGravada).toBeDefined();
    expect(etapaGravada?.enum).toBeUndefined();
  });

  it('se a lista de etapas falhar, o enum salvo não é tocado', async () => {
    etapasApi.listStageTags.mockRejectedValue(new Error('rede fora'));
    servico.listAgents.mockResolvedValue([agente({ outputSchema: ESQUEMA_SADIO })]);
    renderPainel();
    await esperarFormulario();
    expect(await screen.findByText(/Não consegui carregar as etapas do funil/)).toBeInTheDocument();

    await salvar();
    expect(esquemaEnviado(ultimoUpdate()).properties.etapa?.enum).toEqual(ETAPAS);
  });
});

describe('"quando usar" de cada rota', () => {
  const FRASE =
    'Por onde a conversa segue. Use respondeu, humano ou encerrou quando for um atendimento comum.';

  it('vai na descrição de `rota`, uma linha por rota, depois da frase padrão', async () => {
    servico.listAgents.mockResolvedValue([agente({ outputSchema: ESQUEMA_SADIO })]);
    renderPainel();
    await esperarFormulario();

    incluirRota('financeiro');
    incluirRota('suporte');
    fireEvent.change(screen.getByLabelText('Quando usar financeiro'), {
      target: { value: 'boleto, nota fiscal e cobrança' },
    });
    // Rota sem "quando usar" não ganha linha vazia.
    await salvar();

    expect(esquemaEnviado(ultimoUpdate()).properties.rota?.description).toBe(
      `${FRASE}\n- financeiro: boleto, nota fiscal e cobrança`
    );
  });

  it('volta preenchido ao abrir um formato salvo', async () => {
    servico.listAgents.mockResolvedValue([
      agente({
        outputSchema: esquemaComRota({
          type: 'string',
          enum: ['respondeu', 'humano', 'encerrou', 'financeiro', 'suporte'],
          description: `${FRASE}\n- financeiro: boleto\n- suporte: problema técnico no que já comprou`,
        }),
      }),
    ]);
    renderPainel();
    await esperarFormulario();

    expect(screen.getByLabelText('Quando usar financeiro')).toHaveValue('boleto');
    expect(screen.getByLabelText('Quando usar suporte')).toHaveValue(
      'problema técnico no que já comprou'
    );
  });

  it('o espaço no fim não some enquanto se digita', async () => {
    servico.listAgents.mockResolvedValue([agente({ outputSchema: ESQUEMA_SADIO })]);
    renderPainel();
    await esperarFormulario();

    incluirRota('financeiro');
    const campo = screen.getByLabelText('Quando usar financeiro');
    fireEvent.change(campo, { target: { value: 'boleto ' } });
    // Aparar aqui faria "boleto " virar "boleto" e a próxima letra grudar.
    expect(campo).toHaveValue('boleto ');

    fireEvent.blur(campo);
    expect(campo).toHaveValue('boleto');
  });
});

describe('times da conta viram sugestão de rota', () => {
  it('um clique no time cria a rota com o slug do nome', async () => {
    timesApi.listTeams.mockResolvedValue([
      time({ id: 't1', name: 'Financeiro' }),
      time({ id: 't2', name: 'Pós-venda' }),
    ]);
    servico.listAgents.mockResolvedValue([agente({ outputSchema: ESQUEMA_SADIO })]);
    renderPainel();
    await esperarFormulario();

    fireEvent.click(await screen.findByRole('button', { name: 'Pós-venda' }));

    // Virou rota (com o campo de "quando usar") e deixou de ser sugestão.
    expect(screen.getByLabelText('Quando usar pos_venda')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pós-venda' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Financeiro' })).toBeInTheDocument();

    await salvar();
    expect(enumDaRota(esquemaEnviado(ultimoUpdate()))).toEqual([
      'respondeu',
      'humano',
      'encerrou',
      'pos_venda',
    ]);
  });

  it('time cujo nome já é rota não aparece como sugestão', async () => {
    timesApi.listTeams.mockResolvedValue([time({ id: 't1', name: 'Financeiro' })]);
    servico.listAgents.mockResolvedValue([
      agente({
        outputSchema: esquemaComRota({
          type: 'string',
          enum: ['respondeu', 'humano', 'encerrou', 'financeiro'],
        }),
      }),
    ]);
    renderPainel();
    await esperarFormulario();
    await waitFor(() => expect(timesApi.listTeams).toHaveBeenCalled());

    expect(screen.queryByText(/Times da conta/)).toBeNull();
  });
});

describe('"Papel" saiu — o backend nunca leu', () => {
  it('não existe o campo e `role` não vai no payload', async () => {
    renderPainel();
    await esperarFormulario();

    expect(screen.queryByLabelText('Papel')).toBeNull();
    expect(screen.queryByText('Responde ao lead')).toBeNull();

    fireEvent.change(screen.getByLabelText('Nome'), { target: { value: 'Marcus' } });
    await salvar();

    const payload = ultimoUpdate();
    expect(payload).toBeDefined();
    expect(Object.keys(payload ?? {})).not.toContain('role');
    expect(payload?.name).toBe('Marcus');
  });
});

describe('ferramentas: memória nativa e base', () => {
  it('`lembrar` não é toggle — memória é sempre ativa e vale 60 dias', async () => {
    servico.getStatus.mockResolvedValue({ ...STATUS, tools: FERRAMENTAS });
    renderPainel();
    await esperarFormulario();

    await screen.findByRole('switch', { name: 'buscar_conhecimento' });
    expect(screen.queryByRole('switch', { name: 'lembrar' })).toBeNull();
    expect(screen.getByText('Memória — sempre ativa')).toBeInTheDocument();
    expect(screen.getByText(/por 60 dias/)).toBeInTheDocument();
  });

  function alertaDaBase(): HTMLElement | undefined {
    return screen
      .queryAllByRole('alert')
      .find((el) => /buscar_conhecimento/.test(el.textContent ?? ''));
  }

  it('busca ligada sem base: alerta em destaque com o que fazer', async () => {
    servico.getStatus.mockResolvedValue({ ...STATUS, tools: FERRAMENTAS });
    servico.listAgents.mockResolvedValue([
      agente({ tools: ['buscar_conhecimento'], knowledgeBaseId: null, knowledgeBase: null }),
    ]);
    renderPainel();
    await esperarFormulario();

    const alerta = alertaDaBase();
    expect(alerta).toBeDefined();
    expect(alerta?.textContent).toMatch(/está ligada, mas este agente não tem base/);
    expect(alerta?.textContent).toMatch(
      /Arraste o bloco Base de conhecimento e ligue na entrada tracejada, na lateral esquerda deste passo/
    );
  });

  it('com base ligada, não alerta — diz qual base consulta', async () => {
    servico.getStatus.mockResolvedValue({ ...STATUS, tools: FERRAMENTAS });
    servico.listAgents.mockResolvedValue([
      agente({
        tools: ['buscar_conhecimento'],
        knowledgeBaseId: 'b1',
        knowledgeBase: { id: 'b1', name: 'Preços' },
      }),
    ]);
    renderPainel();
    await esperarFormulario();

    expect(alertaDaBase()).toBeUndefined();
    expect(screen.getByText('Preços')).toBeInTheDocument();
  });

  it('busca desligada não alerta, mesmo sem base', async () => {
    servico.getStatus.mockResolvedValue({ ...STATUS, tools: FERRAMENTAS });
    servico.listAgents.mockResolvedValue([agente({ tools: [], knowledgeBaseId: null })]);
    renderPainel();
    await esperarFormulario();

    expect(alertaDaBase()).toBeUndefined();
  });
});

describe('campos numéricos', () => {
  it('apagar o conteúdo não trava o campo em 0', async () => {
    renderPainel();
    await esperarFormulario();

    const tokens = screen.getByLabelText('Resposta máx.') as HTMLInputElement;
    expect(tokens.value).toBe('1024');

    fireEvent.change(tokens, { target: { value: '' } });
    // O bug era aqui: `Number('')` é 0, e o campo passava a mostrar "0" —
    // impossível digitar "2048" porque cada tecla começava depois do zero.
    expect(tokens.value).toBe('');

    fireEvent.change(tokens, { target: { value: '2048' } });
    expect(tokens.value).toBe('2048');

    fireEvent.blur(tokens);
    expect(tokens.value).toBe('2048');
  });

  it('campo vazio volta ao padrão ao sair, não a 0', async () => {
    renderPainel();
    await esperarFormulario();

    const tokens = screen.getByLabelText('Resposta máx.') as HTMLInputElement;
    fireEvent.change(tokens, { target: { value: '' } });
    fireEvent.blur(tokens);
    expect(tokens.value).toBe('1024');
  });

  it('valor fora da faixa é barrado em português ANTES de chamar a API', async () => {
    // Valor fora da faixa que chega do próprio banco (registro antigo): o
    // usuário nem encosta no campo, então o ajuste do blur nunca roda e quem
    // segura é a conferência do salvar.
    servico.listAgents.mockResolvedValue([agente({ maxTokens: 999999 })]);
    renderPainel();
    await esperarFormulario();

    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }));

    expect(servico.updateAgent).not.toHaveBeenCalled();
    expect(avisos.error).toHaveBeenCalled();
    const mensagem = String(vi.mocked(avisos.error).mock.calls.at(-1)?.[0]);
    expect(mensagem).toContain('Resposta máx.');
    expect(mensagem).toMatch(/precisa ser um número entre/);
  });
});

describe('lista de agentes que falhou', () => {
  it('não se passa por "nenhum agente" nem por "agente excluído"', async () => {
    servico.listAgents.mockRejectedValue(new Error('rede fora'));
    renderPainel('a1');

    expect(await screen.findByText(/Não consegui carregar os agentes/i)).toBeInTheDocument();
    // As duas frases que induziriam o usuário a criar um agente duplicado.
    expect(screen.queryByText(/Nenhum agente neste passo/i)).toBeNull();
    expect(screen.queryByText(/não existe mais/i)).toBeNull();
    // E criar fica bloqueado enquanto a lista não chega.
    expect(screen.getByRole('button', { name: /Criar agente/i })).toBeDisabled();
  });

  it('com a lista OK, um agente realmente excluído continua sendo acusado', async () => {
    // Prova que o teste acima não passa por acidente: a mensagem existe e
    // aparece quando de fato deve.
    servico.listAgents.mockResolvedValue([agente({ id: 'outro' })]);
    renderPainel('a1');

    expect(
      await screen.findByText(/O agente deste passo não existe mais/i)
    ).toBeInTheDocument();
  });
});

describe('Agenda — habilidade do agente', () => {
  it('desligada por padrão, e liga mostrando os profissionais com agenda ativa', async () => {
    renderPainel();
    await esperarFormulario();

    const interruptor = screen.getByRole('switch', { name: 'Este agente pode marcar horários' });
    expect(interruptor).not.toBeChecked();
    expect(screen.queryByText('Dra. Marina')).toBeNull();

    fireEvent.click(interruptor);
    expect(interruptor).toBeChecked();
    expect(await screen.findByText('Dra. Marina')).toBeInTheDocument();
    expect(screen.getByText('Botox')).toBeInTheDocument();
    expect(screen.getByText('30 min')).toBeInTheDocument();
  });

  it('marcar um profissional e salvar grava a agenda no payload', async () => {
    renderPainel();
    await esperarFormulario();

    fireEvent.click(screen.getByRole('switch', { name: 'Este agente pode marcar horários' }));
    await screen.findByText('Dra. Marina');

    fireEvent.click(screen.getByRole('checkbox', { name: /Dra\. Marina/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Botox/ }));

    await salvar();

    const payload = ultimoUpdate();
    expect(payload?.agenda).toEqual({
      ativo: true,
      profissionalIds: ['u1'],
      produtoIds: ['p1'],
    });
  });

  it('profissional sem agenda ativa aparece desabilitado, ao lado dos que têm', async () => {
    agendaApi.getConfiguracao.mockResolvedValue({
      ...CONFIG_AGENDA,
      profissionais: [
        profissional({ userId: 'u1', nome: 'Dra. Marina', ativo: false }),
        profissional({ userId: 'u2', nome: 'Ana Paula', ativo: true }),
      ],
    });
    renderPainel();
    await esperarFormulario();

    fireEvent.click(screen.getByRole('switch', { name: 'Este agente pode marcar horários' }));
    const desabilitado = await screen.findByRole('checkbox', { name: /Dra\. Marina/ });
    expect(desabilitado).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /Ana Paula/ })).not.toBeDisabled();
  });

  it('sem nenhum profissional com agenda ativa, mostra o aviso com o link', async () => {
    agendaApi.getConfiguracao.mockResolvedValue({
      ...CONFIG_AGENDA,
      profissionais: [profissional({ ativo: false })],
    });
    renderPainel();
    await esperarFormulario();

    fireEvent.click(screen.getByRole('switch', { name: 'Este agente pode marcar horários' }));
    const aviso = await screen.findByRole('alert');
    expect(aviso).toHaveTextContent(/Nenhum profissional atende com hora marcada ainda/);
    expect(within(aviso).getByRole('link', { name: 'Regras da agenda' })).toHaveAttribute(
      'href',
      '/admin/ia/agenda'
    );
  });

  it('desligar a agenda salva `agenda: null`', async () => {
    servico.listAgents.mockResolvedValue([
      agente({ agenda: { ativo: true, profissionalIds: ['u1'], produtoIds: ['p1'] } }),
    ]);
    renderPainel();
    await esperarFormulario();

    const interruptor = screen.getByRole('switch', { name: 'Este agente pode marcar horários' });
    expect(interruptor).toBeChecked();

    fireEvent.click(interruptor);
    await salvar();

    expect(ultimoUpdate()?.agenda).toBeNull();
  });

  it('agenda ligada acrescenta "agendou" em Para onde ele encaminha', async () => {
    renderPainel();
    await esperarFormulario();

    expect(screen.queryByTitle('agendou')).toBeNull();

    fireEvent.click(screen.getByRole('switch', { name: 'Este agente pode marcar horários' }));
    expect(screen.getByTitle('agendou')).toBeInTheDocument();
  });
});

/**
 * Modelo e raciocínio — a lista de modelos saiu da tela e foi para o catálogo
 * único (`@/config/modelosIa`). Aqui se trava o que o admin enxerga e o que
 * sai para a API; a regra pura (quem raciocina, quanto custa) tem teste próprio.
 */
describe('modelo e raciocínio', () => {
  const gatilho = (nome: string) => screen.getByRole('combobox', { name: nome });

  /** Abre o Select pelo nome acessível do gatilho e escolhe a opção. */
  async function escolherNoSelect(nomeDoSelect: string, opcao: string | RegExp) {
    fireEvent.click(gatilho(nomeDoSelect));
    fireEvent.click(await screen.findByRole('option', { name: opcao }));
  }

  it('o Select oferece o catálogo, "nome — uso", e o padrão do provedor com o id real', async () => {
    renderPainel();
    await esperarFormulario();

    fireEvent.click(gatilho('Modelo'));
    const opcoes = (await screen.findAllByRole('option')).map((o) => o.textContent);

    expect(opcoes).toEqual([
      'Padrão do provedor (gpt-4o-mini)',
      'gpt-4.1 — recomendado para venda',
      'gpt-5-mini — custo-benefício, raciocínio',
      'gpt-5 — máxima qualidade, raciocínio',
      'gpt-4.1-mini — rápido',
      'gpt-5-nano — mais barato com raciocínio',
      'gpt-4o-mini — mais barato, fraco para venda',
      'gpt-4o',
      'o4-mini — raciocínio',
      'Outro modelo…',
    ]);
  });

  it('mostra o preço do modelo escolhido; no padrão do provedor, o do modelo que vai rodar', async () => {
    renderPainel();
    await esperarFormulario();
    // O agente do teste usa gpt-4o-mini.
    expect(screen.getByText('US$ 0,15 entrada / 0,60 saída por 1M tokens')).toBeInTheDocument();

    await escolherNoSelect('Modelo', 'gpt-4.1 — recomendado para venda');
    expect(screen.getByText('US$ 2,00 entrada / 8,00 saída por 1M tokens')).toBeInTheDocument();

    await escolherNoSelect('Modelo', 'Padrão do provedor (gpt-4o-mini)');
    expect(screen.getByText('US$ 0,15 entrada / 0,60 saída por 1M tokens')).toBeInTheDocument();
  });

  it('modelo sem preço (fora do catálogo) não mostra a linha de preço', async () => {
    servico.listAgents.mockResolvedValue([agente({ model: 'gpt-5.1' })]);
    renderPainel();
    await esperarFormulario();

    expect(gatilho('Modelo')).toHaveTextContent('Outro modelo…');
    expect(screen.queryByText(/por 1M tokens/)).toBeNull();
  });

  it('escolher gpt-5-mini mostra o seletor de Raciocínio em Baixo e salva raciocinio: "low"', async () => {
    renderPainel();
    await esperarFormulario();
    expect(screen.queryByRole('combobox', { name: 'Raciocínio' })).toBeNull();

    await escolherNoSelect('Modelo', 'gpt-5-mini — custo-benefício, raciocínio');

    expect(gatilho('Raciocínio')).toHaveTextContent('Baixo');
    await salvar();

    expect(ultimoUpdate()).toMatchObject({ model: 'gpt-5-mini', raciocinio: 'low' });
  });

  it('o nível escolhido vai no payload', async () => {
    renderPainel();
    await esperarFormulario();

    await escolherNoSelect('Modelo', 'gpt-5 — máxima qualidade, raciocínio');
    await escolherNoSelect('Raciocínio', 'Alto');
    await salvar();

    expect(ultimoUpdate()).toMatchObject({ model: 'gpt-5', raciocinio: 'high' });
  });

  it('modelo que não raciocina salva raciocinio: null; o nível escolhido sobrevive à ida e volta', async () => {
    renderPainel();
    await esperarFormulario();

    await escolherNoSelect('Modelo', 'gpt-5 — máxima qualidade, raciocínio');
    await escolherNoSelect('Raciocínio', 'Alto');

    await escolherNoSelect('Modelo', 'gpt-4.1 — recomendado para venda');
    expect(screen.queryByRole('combobox', { name: 'Raciocínio' })).toBeNull();

    await escolherNoSelect('Modelo', 'gpt-5 — máxima qualidade, raciocínio');
    expect(gatilho('Raciocínio')).toHaveTextContent('Alto');

    await escolherNoSelect('Modelo', 'gpt-4.1 — recomendado para venda');
    await salvar();

    // raciocinio continua null, como gravado: não vai no envio (E8.1).
    expect(ultimoUpdate()).toMatchObject({ model: 'gpt-4.1' });
    expect(ultimoUpdate()).not.toHaveProperty('raciocinio');
  });

  it('agente que já usa modelo de raciocínio abre com o nível gravado', async () => {
    servico.listAgents.mockResolvedValue([agente({ model: 'gpt-5', raciocinio: 'high' })]);
    renderPainel();
    await esperarFormulario();

    expect(gatilho('Raciocínio')).toHaveTextContent('Alto');
    await salvar();

    // E8.1: salvar sem mexer em modelo/raciocínio não os envia.
    expect(ultimoUpdate()).not.toHaveProperty('model');
    expect(ultimoUpdate()).not.toHaveProperty('raciocinio');
  });

  it('"Padrão do provedor" salva model: null', async () => {
    renderPainel();
    await esperarFormulario();

    await escolherNoSelect('Modelo', 'Padrão do provedor (gpt-4o-mini)');
    await salvar();

    expect(ultimoUpdate()).toMatchObject({ model: null });
    expect(ultimoUpdate()).not.toHaveProperty('raciocinio');
  });

  it('agente com modelo fora do catálogo abre em "Outro modelo…" com o id preenchido', async () => {
    servico.listAgents.mockResolvedValue([agente({ model: 'gpt-5.1', raciocinio: null })]);
    renderPainel();
    await esperarFormulario();

    expect(gatilho('Modelo')).toHaveTextContent('Outro modelo…');
    expect(screen.getByRole('textbox', { name: 'Id do modelo' })).toHaveValue('gpt-5.1');
    // gpt-5.1 raciocina e o agente ainda não tinha nível: aparece o padrão, que é o que se salva.
    expect(gatilho('Raciocínio')).toHaveTextContent('Baixo');

    await salvar();

    // O modelo não mudou (E8.1: não vai no envio); o nível padrão exibido é novo e vai.
    expect(ultimoUpdate()).not.toHaveProperty('model');
    expect(ultimoUpdate()).toMatchObject({ raciocinio: 'low' });
  });

  it('"Outro modelo…" aceita o id digitado e não sai do modo quando o id passa por um do catálogo', async () => {
    renderPainel();
    await esperarFormulario();
    expect(screen.queryByRole('textbox', { name: 'Id do modelo' })).toBeNull();

    await escolherNoSelect('Modelo', 'Outro modelo…');
    // Abre com o id que já estava, pronto para editar.
    expect(screen.getByRole('textbox', { name: 'Id do modelo' })).toHaveValue('gpt-4o-mini');

    // `gpt-5` existe no catálogo, mas é o caminho de `gpt-5.1`: o campo não pode sumir.
    fireEvent.change(screen.getByRole('textbox', { name: 'Id do modelo' }), { target: { value: 'gpt-5' } });
    expect(screen.getByRole('textbox', { name: 'Id do modelo' })).toHaveValue('gpt-5');
    expect(gatilho('Modelo')).toHaveTextContent('Outro modelo…');

    fireEvent.change(screen.getByRole('textbox', { name: 'Id do modelo' }), {
      target: { value: 'gpt-5.1-mini' },
    });
    expect(gatilho('Raciocínio')).toHaveTextContent('Baixo');
    await salvar();

    expect(ultimoUpdate()).toMatchObject({ model: 'gpt-5.1-mini', raciocinio: 'low' });
  });

  it('trocar para a Anthropic mostra o catálogo dela, o padrão com o id real e o preço', async () => {
    renderPainel();
    await esperarFormulario();

    await escolherNoSelect('Provedor', 'Anthropic');

    expect(gatilho('Modelo')).toHaveTextContent('Padrão do provedor (claude-haiku-4-5-20251001)');
    expect(screen.getByText('US$ 1,00 entrada / 5,00 saída por 1M tokens')).toBeInTheDocument();

    fireEvent.click(gatilho('Modelo'));
    const opcoes = (await screen.findAllByRole('option')).map((o) => o.textContent);
    expect(opcoes).toEqual([
      'Padrão do provedor (claude-haiku-4-5-20251001)',
      'claude-haiku-4-5 — rápido e barato',
      'claude-sonnet-5 — equilíbrio',
      'claude-opus-5 — mais capaz',
      'Outro modelo…',
    ]);
  });

  it('o 400 do backend (modelo que a chave não alcança) aparece no toast com a mensagem dele', async () => {
    const mensagem = 'O modelo "gpt-9" não existe ou a chave desta conta não tem acesso a ele.';
    servico.updateAgent.mockRejectedValue({ message: mensagem, status: 400 });
    renderPainel();
    await esperarFormulario();

    await escolherNoSelect('Modelo', 'Outro modelo…');
    fireEvent.change(screen.getByRole('textbox', { name: 'Id do modelo' }), { target: { value: 'gpt-9' } });
    await salvar();

    await waitFor(() => expect(avisos.error).toHaveBeenCalledWith(mensagem));
  });
});
