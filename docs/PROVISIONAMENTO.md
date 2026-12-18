# Provisionamento de agente — contrato da plataforma (API) — spec v1.1

> 14/10/2026. Este documento é o contrato entre o **kit do operador** (outra
> pasta; só fala com a plataforma por HTTP) e o **GLEPS CRM**. Quem lê não vê
> o código. Código, para quem vê: `backend/src/services/provisionar.service.ts`
> (costura), `provisionar/spec.ts` (zod), `provisionar/prompt.ts` (prompt por
> seções), `provisionar/template-fluxo.ts` (grafo), `provisionar/conversas-teste.ts`
> (bateria), `controllers/provisionar.controller.ts`, `routes/provisionar.routes.ts`,
> `ai/modelos.ts` (validação de modelo), `utils/segredos.ts` (máscara),
> migrations `0075_agente_spec`, `0076_agente_raciocinio`, `0077_modelos_ia`, `0078_alertas_modelo`, `0079_simulacoes`
> (v1.2: + `ai/capacidades.ts`, `provisionar/simulacoes.ts`, `provisionar/custo.ts`).

## Changelog

**v1.3-onda2 — 2B (15/12/2026, estado da agenda calculado pelo código: oferta, `<estado>`, `opcao`, troca de horário).** (1) **Oferta gravada:** cada `consultar_horarios` com horário devolve a lista numerada e o código a **grava na conversa** (tabela `ofertas_agenda`, migration 0080; uma linha por conversa; a consulta nova substitui a anterior; consulta sem nenhum horário livre não apaga a anterior; em sombra vive no calendário em memória da simulação). Vale até o **fim do dia seguinte** (23:59, fuso da conta) e **enquanto o horário for futuro**. (2) **Bloco `<estado>`** (texto exato abaixo, seção 4.1) entra como **mensagem de sistema no fim, depois do histórico e da fala do lead**, só em agente com agenda — não está no prompt fixo, então o prefixo do prompt continua igual entre turnos. Ele **substitui** os blocos `RESERVA PENDENTE` e `CONSULTA MARCADA` do AGORA (o AGORA ficou só com a data) e some a frase "Se o lead confirmar, chame agendar (sem id)". Sem ids: o modelo escolhe pelo número. (3) **`reservar(opcao=N)` e `agendar(opcao=N)`:** `opcao` é o número do horário em `<estado>`, resolvido pelo código contra a oferta válida; `horario_id`/`id` continuam aceitos (assinados, presos à conversa). `reservar` deixou de ter parâmetro obrigatório (sem `opcao` nem `horario_id`: `` NÃO reservei: informe `opcao` com o número do horário em <estado>. ``). O resultado de `consultar_horarios` **continua trazendo o id** na linha; o número da linha é o mesmo do `<estado>`. (4) **Troca de horário com reserva pendente:** `agendar` sem id e sem `opcao`, se houve `consultar_horarios` **depois** da reserva e o horário reservado **não está** na última oferta, é recusado (`NÃO marquei: a reserva pendente (<rótulo>) é anterior à última consulta. …`). Para isso a consulta passou a **listar de novo o horário que a própria conversa reservou** (a reserva da conversa não o ocupa para ela). (5) **Relatório da simulação:** cada turno traz `estado` (seção 6.6). **Quando vale:** tudo em tempo de execução, para todos os agentes com agenda assim que o deploy sobe (migration 0080 no start); **não precisa re-provisionar**; o prompt gravado não muda. **Fora deste pacote:** contadores da fase 2 da E2.1 (`ja_se_apresentou` etc.); `agendar(opcao)` com a trava ligada só marca se `opcao` for o horário já reservado (sem reserva: `NÃO marquei: reserve o horário e informe o valor antes de marcar.`); o `<estado>` é calculado no **início** do turno (uma reserva feita no meio do turno aparece no resultado da ferramenta, não no bloco, até o turno seguinte). Seção 4.1.

**v1.3-onda2 — 2A (15/12/2026, agenda: resultado só com dados, trava por padrão, JÁ ESTÁ MARCADO).** (1) **`agenda.exigirReserva` agora tem padrão calculado**: ausente no spec = **ligado quando algum serviço agendável tem `valorPadrao` > 0**, desligado caso contrário; `true`/`false` explícito vence. **Mudança de comportamento para quem provisionar de novo sem o campo** (clínica com preço passa a ter a trava; antes era sempre desligada). O provisionamento **grava o valor efetivo** (`true` ou `false`) em `ai_agents.agenda` e `GET /agente/:id` devolve esse valor (`agenda.exigirReserva`; `spec.agenda.exigirReserva` também vem resolvido). **Agente já provisionado, sem o campo gravado, continua desligado** até ser provisionado de novo (a leitura em tempo de execução não recalcula: mudar o preço de um serviço não liga a trava sozinho; evita trocar o comportamento de agentes em produção sem aviso). Para manter o comportamento antigo, mande `"exigirReserva": false`. (2) **Resultado de ferramenta é só dado e erro acionável** — sem "Ofereça", "Diga ao lead", "Pergunte", "Não diga ao lead que…". `consultar_horarios` devolve lista numerada (`N. <dia da semana, DD/MM às HH:MM> | com <profissional> | id <id>`) + `Validade: …` + `Aviso: …` quando houver; ganhou o parâmetro `quantidade` (1 a 3, padrão 3); a descrição é "Consulta horários livres. Use antes de citar qualquer horário ao lead." (sem "SEMPRE"). Não existe `reservar_primeiro_livre`: o primeiro horário é `consultar_horarios` com `quantidade: 1` + `reservar`. (3) `JÁ ESTÁ MARCADO` ganhou o texto do backlog: `JÁ ESTÁ MARCADO: <serviço>, <dia da semana, data às hora>, <profissional>. Não marque de novo; confirme ao lead o dia e a hora. Se ele pedir outro horário, use remarcar.` (vale para todos; a trava continua **por serviço**). (4) Recusas sem a sobra de instrução, prefixos mantidos (`NÃO marquei`, `NÃO reservei`/`Não reservei`, `NÃO remarquei`, `Reservado`, `Marcado`); `agendar` sem reserva: `NÃO marquei: reserve o horário e informe o valor antes de marcar.` (5) Seção AGENDA do prompt: sem "peça o período", sem o atalho "agendar aceita o horário direto"; o fecho depende de o serviço ter valor. Textos exatos na seção 4.1. **Quando vale:** textos de ferramenta valem para todos os agentes no deploy; o prompt e o valor efetivo da trava só mudam no próximo `POST /admin/provisionar/agente`. **Fora deste pacote:** recusa de "marcar para outra pessoa" com orientação `fora_do_escopo` (não há como detectar sem adivinhar); `fora_do_expediente` no resultado da consulta (o código não tem esse dado); troca do id por `opcao=N` (2B).

**v1.3-onda2 — 2E (15/12/2026, frases fixas do prompt).** O texto padrão deixou de contradizer o spec: REGRAS abre com "Quando o spec deste cliente disser diferente deste texto padrão, vale o spec." (só quando a seção REGRAS existe, isto é, o spec traz alguma regra); o roteiro de COMO VENDER permite pular etapa já respondida e ir à oferta, e "nunca pressione" vira "aceite e deixe a porta aberta"; TRANSFERÊNCIA só por insistência em pedido que o agente não atende (querer agendar, perguntar preço ou ter dúvida não transfere) e, na urgência, transfere com a orientação do briefing, sem perguntar sobre sintoma; o cabeçalho de NUNCA responda manda dizer que não pode avaliar por mensagem e seguir o roteiro; IDENTIDADE (tom acolhedor), ESTILO e COMO ATENDER (base só quando a resposta não está no prompt) trocados. As mensagens injetadas quando a base não tem resultado e quando o teto de ferramentas (ou o prazo do turno) estoura passam a dizer "essa informação não está disponível aqui; diga isso em uma frase e siga com o próximo passo", sem prometer retorno. **Quando vale:** o prompt é gerado no provisionamento e **gravado** no agente — as frases do prompt só chegam a um agente existente no próximo `POST /admin/provisionar/agente` (re-provisionar); as mensagens injetadas são montadas em tempo de execução e valem para todos os agentes assim que o deploy sobe. Linhas de AGENDA e FORMATO ficam com outros pacotes.

**v1.3-onda2 — 2C (15/12/2026, saída do agente: intenção, motivos e `encerrou`).** O schema de saída do agente provisionado passou a ter seis campos, nesta ordem: `intencao`, `rota`, `motivo_transferencia`, `motivo_encerramento`, `mensagem_de_resposta`, `resumo` (todos obrigatórios; os motivos são `null` fora da rota correspondente) e a rota ganhou `encerrou`. Quem pede para parar sai por `encerrou`/`pediu_parar`: a conversa é resolvida, o follow-up pendente é cancelado e o telefone ganha opt-out. Rota `humano` sem `motivo_transferencia` volta ao modelo uma vez; na segunda falha transfere com o motivo interno `verificador`. O relatório da simulação traz `intencao`, `motivo_transferencia` e `motivo_encerramento` por turno e para na rota `encerrou`. A linha do FORMATO sobre `encerrou` entrou e a caixa alta ("É PROIBIDO", "Responda SEMPRE") saiu. **Quando vale:** o schema e o prompt são gravados no agente — **só um novo `POST /admin/provisionar/agente` (re-provisionar) muda um agente existente**; o fluxo **não precisa** ser regravado (a porta `encerrou` já existia no template) e o tratamento no bloco "Atender" (opt-out, cancelamento) vale para todo fluxo no deploy. Agente não provisionado ou com schema antigo segue como estava. Seção 4.3.

**v1.3-onda2 — 2D (15/12/2026, verificador de saída: efeito sem ferramenta, valor, termo vetado, mensagem de transferência).** O módulo da checagem de saída ganhou regras plugáveis (seção 4.2): (1) **efeito anunciado sem ferramenta com sucesso** (`marcado_sem_agendar`, `reservei_sem_reserva`, `remarcado_sem_remarcar`, `cancelado_sem_cancelar`) — "marcada", "segue reservada", "você recebe um lembrete" etc. num turno em que `agendar`/`reservar`/`remarcar`/`cancelar` não teve sucesso; (2) **`valor_nao_permitido`** — todo "R$ X"/"X reais" tem de estar nos `servicos[].valorPadrao` do spec (ou no preço do catálogo, ou ter sido dito pelo lead/devolvido por ferramenta no turno); (3) **`termo_vetado`** ganhou a 2ª falha (a frase com o termo sai); (4) **`transferencia_mal_formada`** — rota `humano` com mais de 2 frases, "?" ou pedido de dado. **Uma regeneração por turno, somando todas as regras**; com regra de efeito o turno é refeito **com ferramentas**. 2ª falha: o código corrige (frase removida, mensagem fixa `transferencia.mensagemAoCliente`, ou a mensagem não sai e a conversa vai para `humano` com motivo interno `verificador`). O relatório do simulador traz **`verificador: [{regra, trecho, acao}]` por turno** (`[]` quando nada foi quebrado; seção 6.6). **Mudança de comportamento (vale para todo agente no deploy, sem re-provisionar):** `termo_vetado` na 2ª falha deixou de sair com o termo (antes: a reescrita saía mesmo vetada); agente **com agenda ligada** passa pela regra de efeito; agente **com spec gravado** passa pelas regras de valor e de transferência. O toque de follow-up (`ai.agent`) agora trata a rota `encerrou` (seção 4.3). Seções 4.2, 4.3 e 6.6.
**v1.4-onda3 — E4.2 + E4.3 (15/12/2026, prompt: catálogo sem rótulo interno, `negocio.sobre` uma vez, follow-up só no nó de follow-up, parte fixa antes da dinâmica).** O prompt gerado muda para **todos os agentes no próximo provisionamento** (re-provisionar). (1) Catálogo sem `(duração N min)` e sem `valor sob consulta`: serviço sem valor aparece só pelo nome. (2) `negocio.sobre` entra uma vez: o motor não acrescenta o `businessContext` da base quando o prompt já o traz. (3) A seção FOLLOW-UP saiu do prompt de atendimento; o motor a injeta só quando o nó recebe `objetivo_do_passo` (follow-up). (4) Nova ordem, instruções primeiro e dados no fim; o `systemPrompt` é a parte **fixa**, igual byte a byte a cada turno. (5) Em tempo de execução, data/hora, "quem é a pessoa", memórias, resumo e trechos da base saem do `system` e vão num bloco `system` **depois do histórico**, antes do `<estado>`. Seção 4 e 4.0.
**v1.4-onda3 — E5.1 + E5.2 (15/12/2026, spec v1.2 aditivo e política de preço).** `versao` aceita `1.2`; spec v1/v1.1 continua válido. Campos novos, todos opcionais: `agente.persona`, `exemplos[]`, `naoAtende[]`, `vendas.roteiro[]` com objetos, `regras.sempreTransferir[]` com `{ chave, texto }` e `politicas.preco`. `agente.tom` deixa de ser obrigatório quando há `persona`. `GET …/agente/:id` devolve `base.documentos[]`. Seção 3.2.
**v1.4-onda3 — E3.5 (15/12/2026, verificador: promessa sem ação, nome de ferramenta, data que não veio da agenda).** Três regras novas no verificador (seção 4.2): `promessa_sem_acao` ("vou verificar", "te retorno", "vejo com a equipe", "vou consultar de novo"… na rota `respondeu`: refaz **com ferramentas**; na 2ª, a mensagem não sai e a conversa vai para `humano` com motivo interno `verificador`), `nome_de_ferramenta` (a frase que cita `consultar_horarios`, `reserva_pendente`, "a ferramenta reservar"… **sai sem regeneração**, com alerta no log; se nada sobra, transfere) e `data_inventada` (data concreta que não está no retorno das ferramentas do turno, no `<estado>`, no AGORA/hoje/amanhã, no prompt, no histórico nem na mensagem do lead: refaz com ferramentas; na 2ª, vai para humano com `verificador`). Vale para todos os agentes no deploy (as duas últimas só com agenda ligada); sem re-provisionar. Seção 4.2.
**v1.4-onda3 — E2.7 (15/12/2026, `consultar_horarios` converte data e período coloquiais).** `consultar_horarios` ganhou o parâmetro `quando`: as palavras do lead copiadas ("amanhã de manhã", "quinta depois do almoço", "dia 21", "fim da tarde", "semana que vem", "na verdade sexta"); o **código** converte com a data e a hora atuais no fuso da conta e o que `quando` diz vence `dia`/`periodo`/`horario_desejado`. Pedido fora do expediente (dia sem atendimento, hora fora das faixas, período sem faixa) devolve os horários mais próximos dentro dele, com a linha `fora_do_expediente: true (<motivo>)` antes da lista. Sem re-provisionar (definição da ferramenta em tempo de execução). Seção 4.1b.
**v1.4-onda3 — E6.3 + E6.5 + E6.6 (15/12/2026, simulador: estado de partida, erro injetado e sessão).** Tudo **aditivo** (o corpo e o relatório de antes não mudam). (1) **`estadoInicial` por conversa** (E6.3): consulta marcada, reserva pendente, oferta e "valor já dito" carregados no calendário em memória antes do 1º turno; `minha_reuniao`/`remarcar`/`cancelar`/`agendar` e o `<estado>` funcionam a partir dele. (2) **`injetarErro` por conversa** (E6.5): `[{ turno, ferramenta, resultado }]` força o resultado de uma ferramenta; o `toolCall` vem com `injetado: true` e a conversa traz `injecoesNaoUsadas` quando uma entrada não valeu. O relatório por turno já trazia `estado`, `intencao`, motivos, `verificador`, tokens e custo (2B/2C/2D/E1.6). (3) **Sessão** (E6.6): `POST …/simular/sessao`, `POST …/sessao/:id/mensagem`, `GET`/`DELETE …/sessao/:id` — conversa mantida entre chamadas, para o lead do kit reagir à resposta. Sem migration, sem re-provisionar. Seção 6.6c.
**v1.4-onda3 — E7.2 + E7.3 + E7.4 (15/12/2026, lembrete e follow-up: antecedência, texto, janela de horário, teto e janela de 24 h).** (1) **Lembrete (E7.2):** consulta a 24 h ou mais, lembrete 24 h antes (como antes); entre 3 h e 24 h, **2 h antes**; a menos de 3 h, **nenhum** (o run termina com `stopReason: sem_lembrete_antecedencia_curta`). A regra mora no nó de espera: vale para **todos os agentes já no deploy**, sem re-provisionar. (2) **Texto (E7.3):** `Oi! Lembrete do seu horário: {{agenda.servico}}, {{agenda.rotulo}}, com {{agenda.profissionalExibicao}}. …` (neutro quanto a gênero) e campo opcional `agenda.profissionais[].nomeExibicao` ("Dra. Natiele"; sem ele, o nome do usuário); migration 0081. **O texto está no grafo gravado: só chega a um agente existente no próximo `POST /admin/provisionar/agente` (re-provisionar).** (3) **Follow-up (E7.4):** o envio de cada toque (`fuN_envia`) confere, no código, a janela de 24 h desde a última mensagem do lead, a janela de horário da conta (padrão 08:00-20:00, seg-sáb, fuso da conta) e o teto diário de toques da conta (padrão 50); vale para **todos os agentes no deploy**. Política por conta em `GET/PUT /admin/provisionar/conta/:accountId/followup`. Aviso em `avisos[]` quando a conta tem WhatsApp não oficial (Evolution) e o spec liga o follow-up. **Atenção, mudança de comportamento:** a janela de 24 h bloqueia por padrão — toque que cairia mais de 24 h depois da última mensagem do lead **não sai** (ex.: `tentativas: ["1d", …]`); para liberar, `PUT … { "bloquearForaDe24h": false }`. Seções 3.2 (`nomeExibicao`), 5 e 5.2.
**v1.6 — spec de correções rev. 2 (15/12/2026, `SPEC-PLATAFORMA-20261215.md`, PLT-01 a PLT-06).** Vale para todos os agentes no deploy, **sem re-provisionar**; uma migration (0083). (PLT-01) **Verificador, negação no meio da frase:** o termo de efeito ("marcada", "agendada", "cancelada"…) não conta quando é objeto de verbo negado na mesma oração — "não encontrei / não achei / não localizei / não vejo / não aparece / não consta / não há / não tem / não existe" + (artigo ou "nenhum(a)") + substantivo + termo ("Consultei aqui e não encontrei uma consulta marcada para remarcar."; "Aqui não consta consulta agendada no seu número."). A negação vale para essa construção, **não para a frase inteira**: deixou de valer a regra da v1.5.1 de "frase que começa negando é negada inteira", e a negação logo antes só conta na mesma oração (depois da última vírgula, ponto e vírgula ou dois-pontos) — "Não tem problema, sua consulta está marcada" e "Não se preocupe, já está agendado" são anúncio. Vale para as quatro regras de efeito. (PLT-02) **Reserva de 30 min:** o padrão do prazo da reserva passou de 5 para **30 min** (configurável por conta, 1 a 60, na tela da agenda; contas que estavam no padrão antigo de 5 passam a 30 uma vez só — quem escolher 5 depois fica com 5). `agendar` sem id com a reserva **vencida**: horário livre → marca no mesmo chamado (a trava do valor continua valendo); ocupado → `NÃO MARCADO: o horário de <dia hora> não está mais livre.` + `Mais próximos no mesmo período (<período>) para <serviço>:` + até 2 linhas `N. <rótulo> | com <profissional> | id <id>` (viram a oferta da conversa: `opcao` 1 e 2 resolvem). No `<estado>`: `reserva_pendente: vencida (<dia hora>, <profissional>, <serviço>; venceu às HH:MM)`. Simulador: `estadoInicial.reservaPendente.vencidaHaMinutos` (1 a 1440) e `horarioOcupado: true` (seção 6.6c). (PLT-03) **`tentativas`:** cada turno com `verificador` não vazio traz `tentativas: [{ texto, toolCalls: [{nome, argumentos}], regras }]` em ordem — a 1ª é a resposta original do modelo, depois a refeita (`descartada: true` se veio fora do formato), e por último a que o código montou (`porCodigo: true`) quando cortou frase ou pôs a mensagem fixa; com `acao: "transferiu"` a última tentativa **não** saiu. Em produção o mesmo registro fica no passo do fluxo (`output.tentativasDoVerificador`) e no log `[verificador] turno com regra quebrada`. (PLT-04) **`agendar` obrigatório no refazer** só quando, além do que a v1.5.1 exigia, a **última mensagem do agente** terminou pedindo a confirmação daquela reserva ("Posso marcar?", não "Quer ver outro dia?") e o lead **não** pediu outro dia, hora ou período (a mesma conversão de `quando`: "na verdade prefiro à tarde" não marca a reserva da manhã). (PLT-05) **`data_inventada` e dia da semana:** o dia que o lead disse em palavras ("quinta", "quinta que vem", no turno ou no histórico) vale como a data que `consultar_horarios(quando)` resolve, pela mesma função; "quinta-feira, 17/12" passa, 24/12 com "quinta" quebra. (PLT-06) Seção 6.6: lista completa de `verificador[].regra` e `acao`, e a mensagem de transferência padrão.
**v1.7 — spec da plataforma de 16/12/2026 (`SPEC-PLATAFORMA-20261216.md`, itens 4, 5 e 7; os itens 1, 2, 3, 6, 8 e 9 já vieram na v1.6).** Vale no deploy, **sem re-provisionar** e sem migration. (Item 4) **Conversas reais no formato do simulador:** `GET /admin/provisionar/agente/:agentId/conversas?de=&ate=&limite=&pagina=` (super admin, seção 6.10). Cada turno dos blocos "Atender com IA" e do toque de follow-up passa a gravar no passo do fluxo o **mesmo turno do relatório do simulador** (`lead`, `resposta`, `rota`, `intencao`, motivos, `toolCalls` com `resultadoResumo`, `estado`, `verificador`, `tentativas`, `tokens`, `custoUsd`); mais `saiuPor`, `parouPor`, `toque` e, no toque, a `entrega` (se o "Responder no WhatsApp" enviou e quando, ou por que não); passo que falhou vira turno com `erro`. Por conversa vêm o contato (só o id interno, **sem telefone**), `encerrou`, `transferiu`, `agendou` (pela porta por onde o bloco saiu, não pela rota do modelo), a `etapa` do funil e o primeiro `erro`. `de`/`ate` em dia (`AAAA-MM-DD`, o dia inteiro no fuso da conta) ou data e hora com fuso. Turnos gravados antes do deploy vêm com `completo: false` (sem a mensagem do lead, sem resultado de ferramenta, sem `<estado>`). (Item 5) **A oferta é o que o lead viu:** `consultar_horarios` continua gravando a lista inteira durante o turno (`reservar(opcao=N)` no mesmo turno resolve por ela). Depois da entrega, o código lê o texto que o lead **recebeu** e decide a oferta que fica: (a) dá para saber **quais** horários ele viu → a oferta vira **só esses, renumerados 1, 2, 3… na ordem da mensagem** ("o primeiro" do lead é o primeiro que ele leu); (b) **nenhuma hora da oferta** no texto ("O que você gostaria de melhorar no seu sorriso?") → **vale a oferta de antes do turno** (ou nenhuma); (c) mostra hora mas não dá para ter certeza de qual horário → **fica a lista inteira** da consulta, na ordem da ferramenta (o comportamento de antes, a saída segura). **Quando fecha:** no "Atender com IA", depois do envio (nada chegou ao lead — humano assumiu, envio falhou — → a de antes); no toque de follow-up, quando o "Responder no WhatsApp" envia a fala do "Agente de IA" (até lá — envio adiado pela política, barrado, run cancelado porque o lead respondeu — vale a de antes); no simulador, no fim do turno. A troca só acontece se a oferta gravada ainda é a que o turno deixou (uma consulta que entrou no meio não é atropelada). Como escrever para o horário ser reconhecido: seção 4.1, "Oferta e o que o lead viu". Para o kit: o `<estado>` do turno seguinte só traz `fase: oferta` com lista se o agente **mostrou** horário. (Item 7) **`lembrar` recusa valor vazio:** "não informado", "ainda não", "não sei", "desconhecido", "a definir", "a confirmar", "N/A", "N/I", "sem informações", "(ainda não sei)", valor sem letra nem número ("?", "-", "...", "/") e parecidos (lista fixa, comparada sem acento e em minúscula) devolvem `Não guardado: valor vazio` e nada é gravado. A comparação ignora o enfeite: qualificador no fim ("ainda", "até o momento", "por enquanto", "pelo lead"), sujeito na frente ("Lead não informou", "Ela não informou"), "ainda" na frente ("Ainda não definido") e o "foi" da passiva ("Não foi informado"). Resposta de verdade, mesmo negativa ou de estado ("nenhum", "não", "não tem convênio", "Ainda não tem convênio", "pendente"), grava. (Item 1, aceite) **O relato verdadeiro de "não achei" não dispara o verificador** em outras formas: com auxiliar ("não consegui / não estou conseguindo / não foi possível / não deu pra encontrar"), em outras pessoas e tempos ("o sistema não encontrou", "não estou localizando", "não encontrar"), na passiva ("não foi encontrada") e "não está aparecendo/constando". O objeto não atravessa conjunção: "Não consegui ver o comprovante mas sua consulta está marcada" é anúncio e dispara (seção 4.2). (E7.4, correção) O teto de toques e o `toque` do relatório **não contam o despertar que só reenvia um toque adiado** pela política de envio (5.2): até a v1.6, depois de um adiamento, a guarda barrava o último toque da cadência.
**v1.7.1 — avaliação de 17/12/2026 (correções da v1.7).** Vale no deploy, **sem re-provisionar** e sem migration. (Item 5) **Na dúvida, a lista inteira — nunca uma oferta sem um horário que o lead viu, ou com um que ele não viu.** A leitura do texto entregue passa a deixar a lista inteira quando: (a) um dia citado fica sem horário que a mensagem liga a ele ("Tenho sexta (18) e segunda (21) às 9h", "dia 18 ou 21 às 9h", "18 ou 21/12 às 9h"); (b) hora da oferta aparece em oração sobre outra coisa — a rotina do lead ("como você sai do trabalho às 14h"), uma consulta passada ("sua consulta anterior foi às 9h"), o expediente ("a clínica abre às 9h"); (c) "entre X e Y" depois de verbo de escolha pergunta uma janela ("Qual o melhor horário amanhã entre 8h e 12h?", "Prefere algo entre 9h e 11h?"); (d) uma faixa curta tem outro horário da oferta dentro ("das 14h às 16h" com 15h na oferta); (e) um número solto que abre lista vem depois de palavra que não introduz hora ("sala 10, 9h ou 11h", "sexta, 18, às 9h"); (f) uma hora escrita com marca não foi lida. Duração e contagem deixam de ser lidas como hora ("jejum de 8 horas", "carga horária de 10h", "10 horas de curso", "as 10 aplicações"); "9h,10h" e "8h/11h30/13h" são lista; "tanto na sexta quanto na segunda" e "na sexta e também na segunda" valem para os dois dias; "sua segunda sessão" é ordinal. **Reserva pendente:** se a reserva da conversa está na consulta do turno e a mensagem mostra só as alternativas, fica a lista inteira — o "pode manter o horário" do lead volta a marcar a reserva (na v1.7, `agendar` sem id era recusado como reserva antiga). (Item 1) **Verificador:** a negação de uma oração não segura mais o anúncio emendado sem vírgula ("Não tem custo nenhum a avaliação já está agendada", "Não consegui ver o comprovante aí já deixei agendado", "… mesmo assim está marcado", "… de qualquer forma está agendado", "… já agendei"), e travessão ou hífen entre espaços separam oração ("Não se preocupe — já está agendado" dispara). Deixam de disparar: "Nada foi marcado ainda", "Nada agendado no seu número" e "Reservei quinta às 14h. Assim que você confirmar, fica marcado.". O aceite do item 1 segue igual. (Item 7) **`lembrar` recusa mais formas de vazio:** com o lugar ("Não informado na conversa"), com a explicação ("Não informado (lead não respondeu)", "Não informado, perguntar depois"), "Informação não fornecida", "Não consta", "Aguardando resposta", "Não perguntei", "Não coletado", "Não registrado", "Não preenchido", "Não sabemos", "TBD", "unknown", "N.A.", "em branco", "NaN". **A ficha mostra como `(ainda não sei)` o valor vazio gravado antes do deploy** — o agente volta a perguntar. Resposta de verdade continua gravando: "Não quis informar", "Indisponível", "pendente". (Item 4) O `erro` das conversas reais mascara também telefone com espaço, traço ou parênteses ("(11) 98888-7777", "98888-7777") e o JID do WhatsApp.

**v1.8 — correções de 17/12/2026 (teste de 10 conversas da Lia, conta Dr Natiele).** (1) **`consultar_horarios` com hora pedida:** a hora pedida, se livre, é a opção 1; as outras são as mais próximas dela (`"amanhã às 9h30"` → `09:30, 09:00, 10:00`). A causa não era fuso — `America/Sao_Paulo` já é UTC−3 o ano todo (há teste): o serviço devolvia os 8 horários mais próximos em ordem de relógio e a ferramenta mostrava os 3 primeiros (`08:00, 08:30, 09:00`). Hora pedida ocupada ganha linha própria antes da lista: `09:30 não está livre em 18/12.` (o dia pedido ou, sem dia, o da primeira opção; não aparece quando o dia está fechado ou fora do expediente). (2) **Feriados e bloqueios:** feriados nacionais **fechados por padrão para todos os agentes** (1/1, Carnaval seg e ter, Sexta-feira Santa, 21/4, 1/5, Corpus Christi, 7/9, 12/10, 2/11, 15/11, 20/11, 25/12); `agenda.feriadosNacionais: false` desliga. Campo novo `agenda.bloqueios[]` = `{ inicio, fim, motivo }` (datas AAAA-MM-DD no fuso da conta, `fim` inclusivo e opcional, ≤ 100). Pedido em dia fechado: primeira linha `25/12 não tem atendimento (feriado: Natal).` (bloqueio: `(<motivo>)`, sem motivo `(agenda fechada)`) e, em seguida, os horários do **próximo dia com atendimento** (7 dias; vazio, até a janela máxima). Sem dia pedido, o dia fechado só não aparece. `reservar`, `agendar` e `remarcar` recusam horário em dia fechado (`NÃO marquei: 25/12 não tem atendimento (feriado: Natal).`). (3) **`politicas.ia.modo`:** `"se_perguntarem"` (padrão; sem o campo o prompt é idêntico ao de antes) ou `"declarar"`: a IDENTIDADE manda se declarar assistente virtual na primeira mensagem de toda conversa, urgência e transferência incluídas; regra nova do verificador `ia_nao_declarada` — a primeira resposta da conversa que não se declara é refeita uma vez; falhando de novo, o código põe na frente `Aqui é <agente.nome>, assistente virtual de <negocio.nome>.` (sem artigo: o spec não diz o gênero do agente). A frase de apresentação não conta no limite de duas frases da transferência. (4) A linha do `encerrou` no FORMATO e no schema: `"encerrou" só quando a pessoa pede para parar, diz que não tem interesse ou teve tudo resolvido; "vou pensar" é "respondeu".` · `remarcar` aceita `opcao` (o número em `<estado>`), como `reservar` e `agendar`; `horario_id` deixa de ser obrigatório · as ferramentas usam `nomeExibicao` do profissional em todo lugar (enum, lista, reserva, marcação, `minha_reuniao`, remarcação) · `lembrar` não grava valor idêntico ao guardado (`Já estava guardado (nada mudou): <campo> = <valor>`, sem diferença de acento, maiúscula e ponto final) e recusa valor que **contenha** "não especificado", "não informado" ou "a definir" (com gênero e plural). **Quando vale:** itens 1, 2 (feriados padrão), nome de exibição, `remarcar`/`opcao` e `lembrar` valem **no deploy**, para todos os agentes; `agenda.bloqueios`, `agenda.feriadosNacionais: false`, `politicas.ia.modo` e a linha do `encerrou` só no próximo `POST /admin/provisionar/agente` (re-provisionar). Sem migration.
**v1.5.3 — retorno da segunda entrega (15/12/2026, itens 7 e 8).** (7) **`consultar_horarios(quando)`: período dito vence "cedo".** "quinta à tarde, o mais cedo" deixou de virar manhã às 08:00: o período explícito (manhã, tarde, noite, "depois do almoço") vence "cedo", "o mais cedo", "o primeiro"; com período, "o mais cedo"/"o primeiro (horário)"/"o quanto antes"/"à tarde cedo" devolvem **os primeiros livres daquele período** em ordem (não os espalhados, sem "perto das"); sem período ("o mais cedo possível"), os primeiros do dia. Hora dita ("o mais cedo, umas 15h") vence "o mais cedo". "cedo"/"cedinho" sozinhos continuam manhã perto das 08:00. O `pedido:` do resultado diz `dia 2026-12-17, tarde, o mais cedo`. Vale para todos os agentes no deploy, sem re-provisionar. (8) **Simulação síncrona e 504:** o nginx do front dava 120 s a toda a `/api`; as rotas `/api/admin/provisionar/` ganharam **15 min**. Teto prático do síncrono: a resposta precisa sair em 15 min — acima de ~10 conversas, ou com modelo de raciocínio, use `assincrono: true` (seção 6.6b). Se houver outro proxy na frente (o do EasyPanel), o timeout dele também vale.
**v1.5.2 — motor escolhido pelo modelo (15/12/2026).** Modelo que a tabela marca com `raciocinioComFerramentas: "responses"` (`gpt-5.4-mini`, `gpt-5.4-nano`, `gpt-6-luna`, `gpt-6.1-terra`) vai **sozinho** para a API Responses, em toda conta, sem `IA_MOTOR` nem `IA_MOTOR_CONTAS`: raciocínio `low`..`max` com ferramentas passa no provisionamento e roda. Os demais seguem no Chat Completions (onde já rendem inteiros). As flags continuam valendo só para levar à Responses os outros modelos; `motor: "chat"` explícito ainda força o motor antigo (e aí volta a recusa de raciocínio com ferramentas).
**v1.5.1 — retorno da medição (15/12/2026, `RETORNO-ENTREGA-20261215.md`).** (1) **gpt-6\*:** a tabela marcava `raciocinioComFerramentas: "chat"` e a OpenAI só aceita ferramentas + raciocínio pela Responses → linha corrigida para `"responses"` (`gpt-6-luna`, `gpt-6.1-terra`; migration 0082). No motor `chat`, modelo da tabela que só raciocina com ferramentas pela Responses recebe **`reasoning_effort: "none"` explícito** quando há ferramentas (omitir não bastava: o padrão do provedor não é `none`). Consequência: `gpt-6-luna` + `raciocinio: "low"` no motor `chat` passa a ser **400 no provisionamento** (como `gpt-5.4-mini`); sem o campo ou com `"none"`, roda. Com a conta no canário (`IA_MOTOR_CONTAS`), `low` passa. (2) **Verificador, negação:** "nenhum(a)", "não encontrei", "não achei", "não há", "não tem" contam como negação, e frase que **começa** negando ("Não encontrei nenhuma consulta marcada…") é negada inteira; "Não se preocupe, sua consulta está marcada" e "Não, …" continuam sendo anúncio. (3) **Verificador, refazer de `marcado_sem_agendar`:** com reserva pendente de turno anterior, `intencao: "agendar"` e nada de agenda tentado no turno, o refazer roda com **`agendar` obrigatório** (`tool_choice`) e a devolução diz "o lead já confirmou: chame agendar agora; não pergunte de novo". (4) **Alerta de modelo:** a data de descontinuação da tabela decide sem depender da consulta ao provedor (falha de rede não some com o alerta); no boot a varredura roda mesmo que a vez do dia já tenha sido usada (só não repete se outra réplica rodou há menos de 10 min). (5) **Preço** do `gpt-5.4-nano`: 0,20 / 0,02 / 1,25 por 1M (página da OpenAI). Nada no spec muda; não precisa re-provisionar.
**v1.5-onda4 — E1.7 (15/12/2026, `agente.verbosidade`).** Campo opcional `agente.verbosidade: "low" | "medium" | "high"`, mandado ao modelo como `verbosity` (Chat Completions) ou `text.verbosity` (Responses), nos dois motores, **só** quando a tabela de capacidades marca `aceitaVerbosity` (hoje a família gpt-5/gpt-6; edite a linha em `PUT /api/admin/modelos/:model`). Modelo que não aceita: **400 no provisionamento** (`agente.verbosidade: o modelo gpt-4.1 não aceita verbosity; omita o campo.`) e nada é criado. Spec sem o campo: nada muda. Valor lido do spec gravado no agente (sem coluna nova, sem migration). Seção 3.3.
**v1.5-onda4 — E4.4 (15/12/2026, `agente.promptPorEtapa`, experimento, desligado por padrão; leva o lembrete final da E4.3).** Campo opcional `agente.promptPorEtapa: true`. Só vale com `papel: "sdr"` e `agenda.ativo` (a fase vem da agenda); fora disso é ignorado e o provisionamento avisa em `avisos[]`. **Desligado (ausente ou `false`): prompt e mensagens idênticos aos de hoje.** Ligado: o prompt fixo (`COMO VENDER`) fica só com o objetivo, uma linha apontando para `<fase_ativa>` e "nunca pressione"; o **roteiro, gatilhos, objeções e fechamento** saem do fixo. O bloco dinâmico (depois do histórico) ganha o `<fase_ativa>` da `fase` do `<estado>` (descoberta: objetivo, roteiro, gatilhos, objeções; oferta: levar à escolha do horário, fechamento, objeções; agendado: não chamar `agendar` de novo, dúvidas, remarcar por `minha_reuniao`) e, por último, o **lembrete curto das regras** (até 700 caracteres, de `regras.nuncaResponder` e `sempreTransferir`; só vem junto da opção, para não mudar agente existente). O system fixo segue idêntico entre turnos (cache). **Precisa re-provisionar** (o prompt fixo muda); sem fase calculada no turno vale `descoberta`. Seção 3.4. E3.6 não entra (o backlog manda medir o custo em produção antes, P3 de 14/11).
**v1.5-onda4 — E5.3 (15/12/2026, `ferramentas.<nome>.complemento`).** Campo opcional do spec, até 300 caracteres por ferramenta, **acrescentado (nova linha) à descrição** que o modelo recebe. Ferramentas aceitas: `consultar_horarios`, `reservar`, `agendar`, `minha_reuniao`, `remarcar`, `cancelar`, `lembrar`, `buscar_conhecimento`; outro nome ou mais de 300 caracteres: 400. Spec sem o campo: descrições idênticas às de hoje. Vale já no próximo turno depois de re-provisionar (o spec gravado é lido a cada turno). Seção 3.3. E3.6 **não entra** nesta onda (o backlog manda medir o custo em produção antes; P3, 14/11).
**v1.5-onda4 — E6.7 (15/12/2026, simulador: memória em sombra, relógio da agenda, conversas de Convênio e remarcação).** (1) **Memória em sombra:** `lembrar` no simulador grava em memória (RAM, por conversa simulada, com autoria `por`/`em`) e devolve `Guardado: <campo> = <valor>` em vez de "nada foi guardado"; o simulador devolve o que foi guardado ao agente no turno seguinte (`memoria` e `sessao`, conforme o escopo do campo); nada vai ao banco e a memória some no fim da conversa. (2) **Relógio e antecedência:** `consultar_horarios` calcula com o **mesmo** relógio que interpreta "hoje/amanhã" e descarta no código qualquer horário antes de `agora + antecedência mínima` (a camada de baixo já filtrava; a segunda barreira garante). Conferido: a simulação usa o relógio real e o fuso da conta, sem relógio próprio; a hipótese do 14/11 (2.7) não se confirmou no código, e fica a segunda barreira. (3) **Bateria da clínica:** `confere` de Convênio e Remarcar reescritos com critério de passa/falha (Convênio passa em "está na base e confirma" **ou** "não está e vai confirmar"; falha ao afirmar/negar o que a base não cita. Remarcar sem `estadoInicial` passa em "não achei a consulta" + oferta, e com `estadoInicial.agendamento` em remarcar após o lead escolher); `esperado` não mudou. Sem re-provisionar, sem migration. Seção 6.7.
**v1.5-onda4 — E7.5 (15/12/2026, mover o lead para Perdido depois do último follow-up; DESLIGADO por padrão).** Campo opcional `followup.moverParaPerdido: true`. Com ele, o fluxo ganha 3 nós depois do último toque: `perder_espera` (48 h, na janela de horário do follow-up) → `perder_guarda` (humano não assumiu, conversa não resolvida, a última mensagem **não** é do lead, lead fora de Agendado/Com humano/Fechado/Perdido) → `perder_etapa` (aplica a etapa **Perdido** fixa da conta, a do funil do agente). A resposta do lead durante a espera cancela o run dormindo (como entre os toques); a guarda é a segunda rede. Ausente ou `false`: grafo idêntico ao de hoje. Sem a etapa Perdido na conta ou com `followup.ativo: false`, nada é gerado. **Está no grafo gravado: só chega a um agente existente no próximo `POST /admin/provisionar/agente` (re-provisionar).** Consequência a avisar ao dono: lead em Perdido fica bloqueado pela guarda "Ainda em atendimento?", então se ele voltar a escrever a IA não responde até alguém mover a etapa; a decisão de produto continua aberta. Seção 5.2.

**v1.2 — 15/12/2026 (onda 1, "destravar os agentes").** Aditivo: um spec v1/v1.1 sem campo
novo provisiona e gera o MESMO prompt. Quebra de formato só no relatório do simulador (marcada).
Migrations novas: `0077_modelos_ia` (tabela `modelos_ia`), `0078_alertas_modelo`, `0079_simulacoes` (jobs do simulador).

### Modelos por capacidade (pacote 1A)
- Os parâmetros da chamada ao modelo (temperature, max_tokens x max_completion_tokens, reasoning_effort) e os preços saem da tabela `modelos_ia`, editável pelo super admin sem deploy: `GET /api/admin/modelos` (tabela inteira) e `PUT /api/admin/modelos/:model` (upsert; campos aceitaTemperature, parametroLimite, niveisRaciocinio, raciocinioComFerramentas, aceitaVerbosity, precoEntrada, precoEntradaCache, precoSaida em US$ por 1M, descontinuaEm AAAA-MM-DD). O nome casa inteiro ou com carimbo de versão (`gpt-5-mini-2025-08-07` = `gpt-5-mini`). Modelo fora da tabela usa o padrão seguro: tratado como modelo de raciocínio (sem `temperature`, `max_completion_tokens`, `reasoning_effort` só se o spec pedir e só `none` com ferramentas), sem preço.
- `gpt-6-luna` e `gpt-6.1-terra` funcionam: `max_completion_tokens`, sem `temperature`, níveis `none` a `max`.
- `agente.raciocinio` aceita `none | minimal | low | medium | high | xhigh | max`, mas cada modelo aceita só os níveis da sua linha na tabela. No POST/PUT do provisionamento (e no PATCH manual do agente), modelo + raciocínio + ferramentas são conferidos: combinação que a API recusaria volta 400 `VALIDATION_ERROR` com mensagem iniciada por `agente.raciocinio:` (ex.: "o modelo gpt-5.4-mini não aceita raciocínio com ferramentas neste motor; use none ou omita o campo. Níveis aceitos: none.") e `details: { campo, model, niveisAceitos, raciocinioComFerramentas, cadastrado }`; nada é criado. Acabou a conversão silenciosa `minimal` -> `low`: nível que o modelo não tem é 400 com a lista. Campo omitido/null = padrão do modelo, sempre aceito. Hoje (motor Chat Completions) `gpt-5.4-mini`/`gpt-5.4-nano` e modelo fora da tabela só aceitam `none` ou omitido com ferramentas; `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5.1`, `gpt-5.2`, `o3`, `o4-mini` e `gpt-6*` aceitam raciocínio com ferramentas; `gpt-4*` e `gpt-5-chat-latest` não aceitam nível nenhum.
- Em tempo de conversa, nível fora da tabela do modelo (agente antigo) é omitido do corpo da chamada com aviso no log, em vez de virar 400 da OpenAI.
- `GET /admin/provisionar/conta/:accountId` devolve também `modelos` (seção 6.8).
- Custo: o `usage` do motor lê `prompt_tokens_details.cached_tokens` (OpenAI) / `cache_read_input_tokens` (Anthropic) e separa `entrada` (fora do cache), `entradaCache` e `saida`; `custo` = US$ por tipo e `total`. Sem preço de entrada ou saída na tabela, `custo` é `null` e o relatório do simulador mostra `custoUsd: null` (nunca 0). Sem preço de cache cadastrado, os tokens em cache são cobrados como entrada normal.

### Motor pela API Responses (pacote 1C, atrás de chave)
- Além de Chat Completions, o motor fala com a API **Responses** da OpenAI. Qual motor vale: `IA_MOTOR_CONTAS` (lista de contas, para canário) > `IA_MOTOR` global > padrão `chat`. Nada muda até a chave ser ligada.
- Com `responses`: function tools (estritas quando o schema permite), saída pelo mesmo `json_schema`, `max_output_tokens`, `reasoning.effort` só nos níveis da tabela, `temperature` só se aceito. O raciocínio segue entre as chamadas de ferramenta do mesmo turno (`store:false` com itens cifrados por padrão; `IA_RESPONSES_STORE=true` usa `previous_response_id`). O histórico entre turnos continua vindo do banco, nunca de id guardado no provedor.
- A validação de modelo + raciocínio considera o motor da conta: `gpt-5.4-mini` (e outros com `raciocinioComFerramentas: "responses"`) aceita `raciocinio: "low"` com ferramentas só quando a conta está no motor `responses`; no `chat`, continua 400 no provisionamento.
- Para validar: ligar a conta no canário, `scripts/comparar.sh <agente> clinica gpt-5.4-mini:low gpt-6-luna:low` e a bateria `rodadas.sh` no `gpt-4.1` antes de ligar para todos.

### Modelo descontinuado e tela que não troca modelo (pacote 1B)
- **Alertas (E1.5).** Job diário (lease `modelos-alerta`) confere o modelo de cada agente com fluxo
  `active`/`shadow` contra `/v1/models` da chave e contra `descontinuaEm` da tabela `modelos_ia`.
  Situações: `sai_em_breve` (≤ 30 dias; `data` = dia anunciado) e `indisponivel`. Aparecem em
  `alertasModelo[]` (`{ agentId, agente, model, situacao, data, diasRestantes }`) no
  `GET /admin/provisionar/conta/:accountId` e no GET do agente da tela; cada alerta gera evento de
  auditoria. (Migration `0078_alertas_modelo`.)
- **Erro do modelo em produção.** 404/modelo inexistente (`modelo_indisponivel`) ou 400 de parâmetro
  (`erro_modelo`) na chamada ao modelo **não derrubam o turno**: o lead recebe a mensagem de
  transferência (`transferencia.mensagemAoCliente`), a conversa vai para humano, o motivo interno
  fica no registro/evento e o admin é avisado.
- **No simulador** o mesmo caminho: o turno volta `rota: "humano"` com
  `motivoTransferencia: "modelo_indisponivel" | "erro_modelo"` e `erroDoModelo` (começo do erro do
  provedor), e a conversa conta como `transferiu` — sem `erro`.
- **PATCH de agente provisionado (E8.1).** Em agente com `specVersao > 0`, `model`/`raciocinio`
  vazios ou ausentes são ignorados (a tela deixa de sobrescrever o modelo do spec); nunca se
  aplica o padrão do provider a campo vazio; mudança **explícita** de modelo gera evento de
  auditoria antes/depois. Na tela, modelo e raciocínio de agente provisionado ficam bloqueados
  ("provisionado pelo kit; mudanças serão sobrescritas na próxima versão").

### Simulador (pacote 1D)
- **Simulação assíncrona (E6.1).** `POST /agente/:id/simular` com `"assincrono": true` (ou
  `POST /agente/:id/simulacoes`, sempre assíncrona) devolve **202 `{ "data": { "jobId" } }`** na
  hora; **até 100 conversas** por job (o modo síncrono segue em 30 e sem mudança). Consulta:
  `GET /agente/:id/simulacoes/:jobId` (alias `GET /agente/:id/simular/:jobId`) →
  `{ data: { jobId, agentId, status: "na_fila"|"rodando"|"pronto"|"erro", progresso: { feitas, total },
  criadoEm, terminadoEm, relatorio?, erro? } }`. `relatorio` (só em `pronto`) é o mesmo formato do
  síncrono. Uma simulação por vez por conta (as outras ficam `na_fila`), conversas
  sequenciais; resultado guardado **≥ 7 dias** (limpeza a partir de 14). Se o servidor reiniciar
  no meio, o job vira `erro` ("O servidor reiniciou…") no próximo GET — reenvie a bateria.
  Mesmos 409 `IA_SEM_CHAVE` / 404 do síncrono, na criação.
- **Nome do lead (E6.4).** Cada conversa aceita `contato: { nome? }`. Sem ele o contato é
  **anônimo**: o `nome` da conversa é só rótulo do relatório e nunca chega ao modelo.
- **Tokens e custo separados (E1.6/E6.2) — QUEBRA no relatório.** Por turno, por conversa e no
  `resumo`: `tokens: { entrada, entradaCache, saida }` (`entrada` = fora do cache) e
  `custoUsd: { entrada, entradaCache, saida, total } | null` (US$). Antes eram dois números
  (`custoUsd`, `tokens`). **`custoUsd: null`** quando algum modelo do trecho não tem preço na tabela
  — nunca 0; a conversa/resumo é `null` se qualquer turno for. Turno com erro não tem uso medido e
  conta zero.
- **`GET /admin/provisionar/conta/:accountId`** ganha `modelos` (1A) e `alertasModelo` (1B), abaixo.
**15/12/2026 — nome do contato na simulação e termos vetados.** Spec continua **v1.1 e aditivo**.
- **Spec**: `regras.nuncaDizer` (lista de termos, ≤ 30, 2–80 caracteres cada; padrão `[]`) — palavras
  e expressões que o cliente vetou ("sem compromisso", "gratuita"). Não entra no prompt: liga a
  **checagem de saída** (seção 4.2). Lista vazia (o padrão) = nada muda.
- **`/simular`**: o título da conversa (`nome`) **não vai mais ao agente** como nome do lead. O nome
  do lead é o campo novo, opcional, `conversas[].contato.nome`; sem ele, o contato não tem nome (o
  bloco "QUEM É ESTA PESSOA" nem entra). Cada turno traz `checagemDeSaida` (seção 6.6).

**02/12/2026 — travas e estado da agenda.** Spec continua **v1.1 e aditivo**: um campo novo,
opcional e desligado por padrão. Detalhe e textos exatos na **seção 4.1**.
- **Spec**: `agenda.exigirReserva` (boolean; padrão calculado desde v1.3-onda2 — ver o changelog) — a trava para marcar. Ligada:
  `agendar` só confirma a reserva pendente da conversa e, em serviço com valor, só depois de o
  agente ter dito o valor ao lead; o atalho "agendar com o id direto" some do prompt e das
  ferramentas; a oferta passa a reservar de uma vez o horário que o lead já apontou; e
  `remarcar` não troca a consulta de serviço.
- **Para todas as contas** (sem campo): o **id de horário** é assinado, opaco e preso à
  conversa — id alterado ou de outra conversa não reserva, mesmo descrevendo um horário livre;
  depois de marcar, o bloco AGORA diz **CONSULTA MARCADA** e `agendar`/`reservar` respondem
  **JÁ ESTÁ MARCADO** em vez de marcar de novo (a trava é **por serviço**: outro serviço segue
  podendo ser marcado); `remarcar` muda a consulta **do serviço do horário novo** (antes, sempre
  a mais próxima do contato); a orientação de **transferência** deixou de pedir "o que fazer
  enquanto espera" (a pessoa só aguarda).
- **Simulação**: a conversa simulada precisa chamar `consultar_horarios` para ter id (não dá
  mais para montar um); `minha_reuniao`, `remarcar` e `cancelar` enxergam a consulta marcada no
  calendário em memória; a trava do valor lê as respostas do próprio agente na simulação.
- `GET /agente/:id` devolve `agenda.exigirReserva` (o que está gravado no agente).

**v1.1 — 14/10/2026 (ETAPA G, correções do piloto "Sofia").** Spec **aditivo**: todo
campo novo tem default e um spec v1 continua aceito sem mudança (`"versao": 1` ou `1.1`).
- **Segurança**: nenhuma leitura de conta (`GET /accounts`, `GET /accounts/:id`, `/auth/me`…)
  devolve chave em texto puro — vem `••••` + 4 últimos; `temChaveOpenai`/`temChaveAnthropic`
  dizem se existe. Mandar o valor mascarado de volta no PUT é ignorado (seção 11).
- **Spec**: `agente.papel` (sdr | recepcao | suporte), `agente.raciocinio`, bloco `vendas`
  (só sdr) → seção **COMO VENDER**; `servicos[].unidade` e `servicos[].agendavel` (teto 200;
  só o agendável vira serviço de agenda; todos entram no **CATÁLOGO**); `followup.tentativas`
  (um intervalo por toque, ≤ 5), `followup.janela`, `followup.mensagens` — `aposHoras`/
  `maxTentativas` seguem aceitos e viram tentativas iguais.
- **Modelo**: padrão do provisionamento é **`gpt-4.1`**; `agente.model` é **validado** com a
  chave da conta antes de criar (400 "Modelo X não existe ou a chave não tem acesso"); modelos
  de raciocínio (gpt-5*, o-series) aceitam `agente.raciocinio` (seção 9).
- **Prompt**: identidade sem "atendente virtual" (só confirma que é IA se perguntarem);
  `apresentacao` é inspiração, não frase a repetir; proibido "vou confirmar com a equipe" sem
  transferir; ao transferir o agente escreve 1–2 frases de orientação, **enviadas antes** da
  transferência (a mensagem fixa só sai se ele não escrever nada).
- **Fluxo**: o bloco "Avisar o lead" saiu — o aviso sai do próprio "Atender com IA"
  (`enviarTextoAoTransferir`); follow-up com um toque por intervalo, dentro da janela.
- **Agenda/motor** (dev-G1): reserva pendente guardada na conversa (`agendar` sem `ref`,
  ou direto por horário); `consultar_horarios` aceita dia/período/horário desejado e espalha
  as opções; teto de 8 ferramentas por mensagem; simulador sequencial com calendário em
  memória e `toolCalls` detalhados.
- **Rotas novas**: `GET /agente/:id` enriquecido (prompt, agenda, serviços, usuários, inboxes,
  ia); `GET /conta/:accountId` e `PUT /conta/:accountId/ia` para o kit não precisar logar
  com usuário da conta (6.8–6.9).

**v1 — 11/10/2026.** Primeira versão.

## 1. Fluxo de trabalho

```
briefing com o cliente  →  spec (JSON v1)  →  POST /agente (sombra)  →  POST /simular
      ↑                                                                      │
      └──────────── ajusta o spec e PUT /agente (versão N+1) ◄───────────────┘
                                                                             │ relatório ok
                                                                             ▼
                                                   POST /publicar { status: "active" }
```

1. **Briefing → spec.** O operador transforma o que ouviu do cliente no JSON da seção 3.
2. **POST /agente** cria (201) ou atualiza (200) tudo na conta do cliente e deixa o
   fluxo em **shadow** (roda e registra, mas não envia nem muda nada).
3. **POST /simular** roda conversas em sombra contra o agente de verdade (gasta
   token da conta; não grava nada) e devolve um relatório por turno. Comece pela
   bateria fixa de `GET /conversas-teste/:segmento`.
4. Ajustou? **PUT /agente/:id** re-provisiona (versão N+1). Piorou? **POST /reverter**.
5. Relatório aceitável → **POST /publicar { status: "active" }**. O fluxo passa a
   responder leads de verdade. Só um fluxo fica `active` por conta: os outros voltam
   para `draft`.

Tudo é **super admin**: JWT de `role: super_admin`. Admin comum da conta recebe 403.

### 1.1 Pré-requisitos (antes do primeiro POST)

- **URL base é a do ambiente** (ex.: `https://360.gleps.com.br/api` em produção,
  `http://localhost:3000/api` local). Nos exemplos: `$API`.
- **Super admin da instalação**: o e-mail/senha são os cadastrados naquele ambiente
  (`superadmin@gleps.com` abaixo é ilustrativo). `data.user.role` do login tem que ser `super_admin`.
- **A conta já existe** (criada em `/admin/accounts` ou `POST /accounts`). O `accountId` é obtido
  por `GET /accounts` (passo 2 do roteiro).
- **A conta tem chave de IA (OpenAI ou Anthropic)** — o kit grava pelo super admin com
  `PUT /admin/provisionar/conta/:accountId/ia` (6.9; derruba o cache na hora), ou o admin da
  conta em *Administração → Integrações*. Sem chave, o POST já falha no primeiro passo com
  **409 `IA_SEM_CHAVE`**; `/simular` e `/publicar active` também. Chave salva pela tela entra
  num cache de ~**60 s**. Base de conhecimento só indexa com chave **OpenAI** (embeddings);
  só Anthropic → agente roda, base fica pendente (vem como aviso).
- **O modelo existe para essa chave**: `agente.model` (padrão `gpt-4.1`) é conferido na lista
  de modelos do provider antes de criar qualquer coisa — **400** se não existir ou a chave não
  alcançar (seção 9). `GET /admin/provisionar/conta/:accountId` (6.8) mostra o estado da IA.
- Os **profissionais da agenda** precisam existir como usuários **ativos** da conta com o mesmo
  e-mail do spec (senão viram aviso e a agenda do agente fica desligada).

### 1.2 Roteiro completo em curl

```sh
API=https://360.gleps.com.br/api          # a URL do ambiente
SPEC=spec-clinica.json                     # só o spec (seção 3), sem envelope

# 1. login do super admin → token
TOKEN=$(curl -s -X POST $API/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"superadmin@gleps.com","password":"…"}' | jq -r '.data.token')

# 2. accountId pelo nome da conta (busca parcial, sem distinguir maiúsculas)
curl -s "$API/accounts?search=Vida%20Plena" -H "Authorization: Bearer $TOKEN" \
  | jq -r '.data[] | "\(.id)\t\(.nome)\t\(.status)"'
ACCOUNT_ID=$(curl -s "$API/accounts?search=Vida%20Plena" -H "Authorization: Bearer $TOKEN" \
  | jq -r '.data[0].id')

# 2b. (v1.1) o que a conta tem — chave de IA (mascarada), usuários, inboxes, agentes
curl -s $API/admin/provisionar/conta/$ACCOUNT_ID -H "Authorization: Bearer $TOKEN" | jq '.data.ia, .data.usuarios, .data.inboxes'
# 2c. (v1.1) sem chave? gravar pelo super admin (model opcional, só conferido)
curl -s -X PUT $API/admin/provisionar/conta/$ACCOUNT_ID/ia -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"provider":"openai","apiKey":"sk-…","model":"gpt-4.1"}' | jq '.data.ia'

# 3. provisionar: envelope { accountId, spec } montado a partir do arquivo
jq -n --arg a "$ACCOUNT_ID" --slurpfile s $SPEC '{accountId: $a, spec: $s[0]}' \
  | curl -s -X POST $API/admin/provisionar/agente -H "Authorization: Bearer $TOKEN" \
      -H 'Content-Type: application/json' -d @- | tee resposta.json | jq '.data'
AGENT=$(jq -r '.data.agentId' resposta.json)
jq -r '.data.avisos[]' resposta.json        # leia os avisos antes de seguir

# 4. conferir o que ficou gravado (spec, fluxo, versões)
curl -s $API/admin/provisionar/agente/$AGENT -H "Authorization: Bearer $TOKEN" | jq '.data'

# 5. simular com a bateria do segmento (gasta token da conta; não grava nada)
curl -s "$API/admin/provisionar/conversas-teste/clinica" -H "Authorization: Bearer $TOKEN" \
  | jq '{conversas: [.data[] | {nome, mensagens}]}' > bateria.json
curl -s -X POST $API/admin/provisionar/agente/$AGENT/simular -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d @bateria.json | tee simulacao.json | jq '.data.resumo'
jq '.data.conversas[] | {nome, transferiu, agendou, erro, turnos: [.turnos[] | {lead, resposta, rota, toolCalls}]}' simulacao.json

# 6. ajustou o spec? re-provisionar (versão N+1) — envelope { spec }
jq -n --slurpfile s $SPEC '{spec: $s[0]}' \
  | curl -s -X PUT $API/admin/provisionar/agente/$AGENT -H "Authorization: Bearer $TOKEN" \
      -H 'Content-Type: application/json' -d @- | jq '.data'

# 7. piorou? voltar para a versão 1 (gera uma versão nova, cópia da 1)
curl -s -X POST $API/admin/provisionar/agente/$AGENT/reverter -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"versao":1}' | jq '.data'

# 8. relatório ok → ligar de verdade (ou "shadow" para só observar)
curl -s -X POST $API/admin/provisionar/agente/$AGENT/publicar -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"status":"active"}' | jq '.data'
```

## 2. O que o provisionamento cria (ou atualiza) na conta

| # | Objeto | Como acha o que já existe | O que grava |
|---|--------|---------------------------|-------------|
| 1 | Base de conhecimento `"<negocio.nome> — base da <agente.nome>"` | base ligada ao agente, senão pelo nome | `businessContext` = sobre + endereço + contato (≤ 4000 chars; entra em TODO prompt). Documentos marcados `sourceRef: "provisionamento"`: **"Sobre o negócio"** (sobre, endereço, contato, diferenciais, catálogo com unidade, links), um por `conhecimento.textos[]` (título = `titulo`), **"Perguntas frequentes"** (um doc, pares `P: …\nR: …` separados por linha em branco — o chunker quebra por parágrafo, então cada pergunta vira um trecho). Doc do provisionamento que saiu do spec é apagado; doc subido à mão pelo admin fica. Conteúdo novo volta para a fila de indexação (worker, assíncrono). |
| 2 | Serviços (`products`) | por nome, sem distinguir maiúsculas | **Só os itens agendáveis** (`agendavel` ≠ false e com `duracaoMinutos`): `duracaoMinutos`, `valorPadrao`, `ativo: true`. Plano mensal, pacote e item sem duração ficam só no CATÁLOGO do prompt. Nunca duplica. |
| 3 | Etapas do funil (`tags type=stage`) | por nome, no funil padrão da conta (cria "Funil Principal" + Fechado/Perdido se a conta não tiver funil) | cria as de `funil.*` que faltam, **antes** das fixas Fechado/Perdido. Etapa com o mesmo nome que já existe é **reaproveitada na posição em que está** (não é movida nem renomeada); só as novas entram antes de Fechado/Perdido. |
| 4 | Agenda (se `agenda.ativo`) | — | `agenda_configuracao`: antecedência (`antecedenciaMinimaHoras` × 60) e `etapaAoAgendar` (slug da etapa). `agenda_profissionais`: um por e-mail que tenha usuário **ativo** na conta, com os `horarios` do spec. E-mail sem usuário → **aviso**, não erro. `agenda.fuso` diferente do fuso da conta → a conta muda de fuso (aviso). |
| 5 | Agente (`ai_agents`) | por `agentId` do corpo, senão por `agente.nome` na conta | `role: responder`, `systemPrompt` por seções (seção 4), `provider`, `model` (**padrão `gpt-4.1`** na OpenAI; validado antes — seção 9), `raciocinio` (`reasoning_effort`, só modelos que aceitam), `temperature` (padrão 0,5), `tools: ["lembrar","buscar_conhecimento"]`, `outputSchema` com `intencao`, `rota ∈ {respondeu, humano, encerrou}`, `motivo_transferencia`, `motivo_encerramento`, `mensagem_de_resposta` e `resumo` (seção 4.3), `memoryFields` = `triagem.camposMemoria` (escopo `memoria`), `agenda: { ativo, profissionalIds, produtoIds, exigirReserva }` — `exigirReserva` é o valor **efetivo** (`true`/`false`; ver o changelog v1.3-onda2 2A) — (ou `null` se não houver profissional/serviço agendável — aviso), `knowledgeBaseId`, `spec` (normalizado, v1.1), `spec_versao`. |
| 6 | Fluxo `"Atendimento — <agente.nome>"` | pelo `flow_id` da última versão, senão pelo nome | grafo da seção 5. **Criado em `shadow`**; ao atualizar, **mantém id e status** (se estiver `draft`, aviso). `inboxIds` do spec ou `null` (= todas as inboxes da conta). |
| 7 | Versão (`agent_spec_versions`) | — | `versao` = anterior + 1, o `spec` inteiro, `flow_id`, `criado_por`. |
| 8 | Auditoria (`events`) | — | `agente.provisionado` \| `agente.atualizado` \| `agente.revertido` \| `agente.publicado`, `entityType: ai_agent`. |

**Idempotente por agente, não atômico.** Cada passo reencontra o que já existe e
atualiza; se um POST falhar no meio, repita o mesmo POST — ele conserta. Nunca
duplica agente, fluxo, base, serviço ou etapa.

## 3. O spec (versão 1.2 — v1 e v1.1 continuam aceitos)

Zod completo com mensagens em português. Tudo que não está marcado *obrigatório*
tem default. Strings são `trim()`adas. Campos marcados **v1.1** são novos; omitidos,
o comportamento é o da v1.

```jsonc
{
  "versao": 1.1,                                 // obrigatório: 1, 1.1 ou "1.1" (campos novos valem nos dois)
  "negocio": {
    "nome": "Clínica Vida Plena",                // obrigatório, ≤ 120
    "segmento": "clinica",                       // obrigatório: clinica | estetica | academia | servicos | outro
    "sobre": "texto livre",                      // obrigatório, ≤ 8000 — vira businessContext e o doc "Sobre o negócio"
    "endereco": "opcional ≤ 300",
    "contato": "opcional ≤ 300",
    "diferenciais": ["≤ 20 itens, ≤ 200 cada"]
  },
  "agente": {
    "nome": "Bia",                               // obrigatório, ≤ 60 — é a chave de idempotência na conta
    "tom": "acolhedor",                          // obrigatório: acolhedor | direto | formal | descontraido
    "papel": "recepcao",                         // v1.1: sdr | recepcao | suporte (padrão recepcao). sdr liga a seção COMO VENDER
    "apresentacao": "opcional ≤ 300 — INSPIRAÇÃO para a 1ª mensagem, não frase a repetir",
    "provider": "openai",                        // opcional: openai | anthropic. Omitido = o que a conta tem chave (OpenAI primeiro)
    "model": "gpt-4.1",                          // opcional ≤ 80. Omitido = gpt-4.1 (OpenAI) / padrão do provider (Anthropic). VALIDADO com a chave (400)
    "raciocinio": "low",                         // v1.1, opcional: minimal | low | medium | high — só modelos de raciocínio (gpt-5*, o*); os outros ignoram
    "temperatura": 0.5                           // opcional 0–2 (padrão 0.5; modelos de raciocínio ignoram)
  },
  "vendas": {                                    // v1.1, opcional — SÓ com agente.papel = "sdr" (400 caso contrário)
    "objetivo": "agendar avaliacao",             // agendar avaliacao | fechar | qualificar (padrão agendar avaliacao)
    "roteiro": ["≤ 12 etapas, ≤ 300 cada"],      // numeradas no prompt; sem roteiro → roteiro padrão de 4 passos
    "objecoes": [{ "objecao": "Está caro", "resposta": "≤ 600" }],   // ≤ 20; tabela no prompt
    "gatilhos": ["≤ 12 — quando oferecer"],
    "fechamento": "opcional ≤ 500"
  },
  "servicos": [                                  // ≤ 200 — o CATÁLOGO inteiro (prompt); só o agendável vira serviço de agenda
    { "nome": "Avaliação", "duracaoMinutos": 30, "valorPadrao": 0, "unidade": "avaliacao", "descricao": "opcional ≤ 600" },
    { "nome": "Plano mensal", "valorPadrao": 390, "unidade": "mes", "agendavel": false }
    // duracaoMinutos: inteiro 5–600, OPCIONAL (v1.1); valorPadrao ≥ 0: ausente/null = "valor sob consulta" (o agente não inventa), 0 = "gratuito" (o Product nasce com 0 nos dois casos)
    // unidade (v1.1): sessao | mes | pacote | unidade | hora | avaliacao — o prompt diz "R$ X por mês"; sem unidade, só o valor
    // agendavel (v1.1): padrão true quando tem duração; true sem duração → 400
  ],
  "agenda": {                                    // padrão { ativo: false }
    "ativo": true,
    "fuso": "America/Sao_Paulo",                 // IANA; muda o fuso da CONTA se diferente
    "horarios": [{ "dias": [1,2,3,4,5], "inicio": "08:00", "fim": "18:00" }],   // ≤ 14 faixas; dias 0=dom … 6=sáb; HH:MM; fim > inicio
    "profissionais": [{ "email": "usuario-da-conta@x.com", "nomeExibicao": "Dra. Natiele" }],  // ≤ 50; usuário ATIVO da conta; nomeExibicao opcional (≤ 120): como o lead lê o nome no lembrete (sem ele, o nome do usuário)
    "antecedenciaMinimaHoras": 2,                // 0–168 (padrão 2)
    "exigirReserva": false,                      // opcional (ausente = ligado se algum serviço agendável tem valorPadrao > 0) — trava: só marca com reserva pendente e,
                                                 // em serviço com valorPadrao > 0, depois de o agente dizer o valor (seção 4.1)
    "feriadosNacionais": true,                   // opcional (v1.8; padrão true = feriados nacionais fechados, os móveis incluídos); false abre
    "bloqueios": [{ "inicio": "2026-12-24", "fim": "2027-01-02", "motivo": "recesso" }]   // opcional (v1.8; ≤ 100): dias sem atendimento, AAAA-MM-DD, fim inclusivo (ausente = só inicio)
  },
  "triagem": {
    "perguntas": ["≤ 12, ≤ 200 cada"],
    "camposMemoria": [{ "chave": "motivo", "descricao": "motivo do contato" }]  // ≤ 40; chave /^[a-z][a-z0-9_]{1,48}$/
  },
  "regras": {
    "nuncaResponder": ["≤ 30"], "sempreTransferir": ["≤ 30"], "limites": ["≤ 30, ≤ 300 cada"],
    "linksUteis": [{ "rotulo": "Instagram", "url": "https://…" }],                // ≤ 20; url completa
    "nuncaDizer": ["sem compromisso", "gratuita"]                               // 15/12: ≤ 30 termos, 2–80 cada; não vai ao prompt — liga a checagem de saída (4.2)
  },
  "funil": { "etapaAoAtender": "Em atendimento", "etapaAoAgendar": "Agendado", "etapaAoTransferir": "Com humano" },  // padrões
  "transferencia": { "mensagemAoCliente": "Vou chamar alguém da equipe para te ajudar, um instante." },         // ≤ 500 — só sai se o agente não escrever a orientação
  "followup": {
    "ativo": false,
    "tentativas": ["2h", "1d", "3d"],            // v1.1: um intervalo por toque ("Nh" ou "Nd", 1h–30d), ≤ 5. Substitui aposHoras/maxTentativas
    "janela": { "inicio": "09:00", "fim": "19:00" },   // v1.1, opcional (padrão 08:00–20:00) — nos dias de expediente da agenda (ou seg–sex)
    "mensagens": ["toque 1", "toque 2", "toque 3"],    // v1.1, opcional ≤ 5 × 500: referência por toque; sem → `mensagem` para todos
    "mensagem": "Oi {{nome}}, ficou alguma dúvida? Posso ajudar.",
    "aposHoras": 24, "maxTentativas": 2          // v1 (compatibilidade): sem `tentativas`, viram maxTentativas × "aposHoras h" (1–5)
  },
  //            {{nome}} é instrução ao agente (usa o nome se souber). A resposta/GET devolve sempre `tentativas` + os derivados
  "conhecimento": {
    "textos": [{ "titulo": "Convênios", "conteudo": "…" }],   // ≤ 60; conteudo ≤ 100.000
    "faq": [{ "pergunta": "Atendem sábado?", "resposta": "Não." }]   // ≤ 200
  },
  "inboxIds": ["uuid"]                           // opcional; precisam ser da conta. Omitido/vazio = todas as inboxes
}
```

Outros limites: prompt gerado ≤ **30.000** caracteres (400 explica o que encurtar —
FAQ e textos vão para a base, não para o prompt).

### 3.1 Exemplos por segmento

**clinica**
```json
{ "versao": 1,
  "negocio": { "nome": "Clínica Vida Plena", "segmento": "clinica", "sobre": "Clínica médica de atenção primária e check-up, adultos e idosos, desde 2012.", "endereco": "Rua das Flores, 120 — Campinas/SP", "contato": "(19) 3333-0000", "diferenciais": ["Hora marcada, sem fila"] },
  "agente": { "nome": "Bia", "tom": "acolhedor", "apresentacao": "Oi! Eu sou a Bia, da Clínica Vida Plena.", "temperatura": 0.4 },
  "servicos": [ { "nome": "Consulta clínica", "duracaoMinutos": 30, "valorPadrao": 250 }, { "nome": "Avaliação", "duracaoMinutos": 20 } ],
  "agenda": { "ativo": true, "fuso": "America/Sao_Paulo", "horarios": [ { "dias": [1,2,3,4,5], "inicio": "08:00", "fim": "12:00" }, { "dias": [1,2,3,4,5], "inicio": "13:00", "fim": "18:00" } ], "profissionais": [ { "email": "carlos@clinicavidaplena.com" } ], "antecedenciaMinimaHoras": 2 },
  "triagem": { "perguntas": ["Qual seu nome?", "Já é paciente?"], "camposMemoria": [ { "chave": "motivo", "descricao": "motivo do contato" }, { "chave": "ja_paciente", "descricao": "se já é paciente (sim/não)" } ] },
  "regras": { "nuncaResponder": ["diagnóstico", "valores de procedimentos não listados"], "sempreTransferir": ["reclamação", "pedido explícito de humano", "urgência"], "limites": ["não prometer resultados"], "linksUteis": [ { "rotulo": "Instagram", "url": "https://instagram.com/vidaplena" } ] },
  "followup": { "ativo": true, "aposHoras": 24, "mensagem": "Oi {{nome}}, ficou alguma dúvida? Posso ajudar.", "maxTentativas": 2 },
  "conhecimento": { "textos": [ { "titulo": "Convênios", "conteudo": "Aceitamos Unimed, Bradesco Saúde e SulAmérica." } ], "faq": [ { "pergunta": "Atendem sábado?", "resposta": "Não, de segunda a sexta." } ] } }
```

**estetica — v1.1, papel sdr com bloco de vendas, catálogo com unidade e follow-up por toque**
```json
{ "versao": 1.1,
  "negocio": { "nome": "Studio Luz", "segmento": "estetica", "sobre": "Estúdio de estética facial e corporal. Avaliação gratuita antes de qualquer procedimento." },
  "agente": { "nome": "Sofia", "tom": "descontraido", "papel": "sdr", "apresentacao": "Oi! Aqui é a Sofia, do Studio Luz.", "model": "gpt-5-mini", "raciocinio": "low" },
  "vendas": { "objetivo": "agendar avaliacao",
    "roteiro": ["Descobrir o que incomoda a pessoa", "Mostrar o tratamento certo para isso", "Oferecer a avaliação gratuita"],
    "objecoes": [ { "objecao": "Está caro", "resposta": "A avaliação é gratuita e o plano cabe em 10x." }, { "objecao": "Vou pensar", "resposta": "Sem pressa; a agenda da semana tem poucas vagas, posso reservar uma?" } ],
    "gatilhos": ["Perguntou preço", "Falou de evento próximo"], "fechamento": "Proponha o horário mais próximo e confirme." },
  "servicos": [ { "nome": "Avaliação", "duracaoMinutos": 30, "unidade": "avaliacao" }, { "nome": "Limpeza de pele", "duracaoMinutos": 60, "valorPadrao": 180, "unidade": "sessao" },
                { "nome": "Plano mensal", "valorPadrao": 390, "unidade": "mes", "agendavel": false, "descricao": "4 sessões por mês" } ],
  "agenda": { "ativo": true, "horarios": [ { "dias": [2,3,4,5,6], "inicio": "10:00", "fim": "19:00" } ], "profissionais": [ { "email": "marina@studioluz.com" } ] },
  "regras": { "nuncaResponder": ["diagnóstico de pele", "indicação de medicamento"], "sempreTransferir": ["reclamação", "pedido de humano"], "limites": ["não prometer resultado", "não dar desconto"] },
  "followup": { "ativo": true, "tentativas": ["2h", "1d", "3d"], "janela": { "inicio": "09:00", "fim": "19:00" },
    "mensagens": ["Oi {{nome}}, ficou alguma dúvida sobre a avaliação?", "Passando pra lembrar que a avaliação é gratuita.", "Se preferir, retomo em outro momento — me avisa."] },
  "conhecimento": { "faq": [ { "pergunta": "Dói?", "resposta": "A maioria dos procedimentos é indolor; a avaliação explica cada caso." } ] } }
```
Trecho do prompt que isso gera (seções COMO VENDER e CATÁLOGO):
```
CATÁLOGO

- Avaliação — valor sob consulta (duração 30 min)
- Limpeza de pele — R$ 180,00 por sessão (duração 60 min)
- Plano mensal — R$ 390,00 por mês — 4 sessões por mês

Regras do catálogo:
- Cite o preço exatamente como está aqui, com a unidade informada ("por sessão", "por mês"…). Para item SEM unidade, diga só o valor — nunca acrescente "cada", "por sessão" ou "por mês" por conta própria.
- "Valor sob consulta": não invente nem estime. Diga que a equipe passa o valor e ofereça o próximo passo (agendamento ou transferência).
- Só os itens com duração se marcam pelas ferramentas de agenda; os outros você apresenta e encaminha.

---

COMO VENDER

Objetivo da conversa: levar a pessoa a marcar uma avaliação — o agendamento é a conversão.

Roteiro (siga a ordem; avance só quando a etapa anterior estiver cumprida, sem pular para a oferta):
1. Descobrir o que incomoda a pessoa
2. Mostrar o tratamento certo para isso
3. Oferecer a avaliação gratuita

Quando oferecer (gatilhos — ao ver um deles, é hora de propor o próximo passo):
- Perguntou preço
- Falou de evento próximo

Objeções — responda assim (adapte ao que a pessoa disse, sem recitar):
| Objeção | Como responder |
| --- | --- |
| Está caro | A avaliação é gratuita e o plano cabe em 10x. |
| Vou pensar | Sem pressa; a agenda da semana tem poucas vagas, posso reservar uma? |

Fechamento: Proponha o horário mais próximo e confirme.
```

**academia**
```json
{ "versao": 1,
  "negocio": { "nome": "FitPark", "segmento": "academia", "sobre": "Academia 24h com musculação, funcional e aulas coletivas. Planos mensal, trimestral e anual." },
  "agente": { "nome": "Téo", "tom": "direto" },
  "servicos": [ { "nome": "Aula experimental", "duracaoMinutos": 60 } ],
  "agenda": { "ativo": true, "horarios": [ { "dias": [1,2,3,4,5], "inicio": "06:00", "fim": "22:00" }, { "dias": [6], "inicio": "08:00", "fim": "14:00" } ], "profissionais": [ { "email": "recepcao@fitpark.com" } ], "antecedenciaMinimaHoras": 1 },
  "triagem": { "perguntas": ["Qual seu objetivo?", "Já treinou antes?"], "camposMemoria": [ { "chave": "objetivo", "descricao": "objetivo do aluno" } ] },
  "regras": { "nuncaResponder": ["treino ou dieta personalizados"], "sempreTransferir": ["trancar ou cancelar matrícula", "cobrança"] },
  "funil": { "etapaAoAtender": "Em contato", "etapaAoAgendar": "Aula marcada", "etapaAoTransferir": "Com recepção" },
  "conhecimento": { "textos": [ { "titulo": "Planos", "conteudo": "Mensal R$ 129. Trimestral R$ 349. Anual R$ 1.190 em 12x." } ] } }
```

**servicos**
```json
{ "versao": 1,
  "negocio": { "nome": "Oficina do Zé", "segmento": "servicos", "sobre": "Mecânica geral e elétrica automotiva. Orçamento após inspeção." },
  "agente": { "nome": "Léo", "tom": "direto" },
  "servicos": [ { "nome": "Inspeção", "duracaoMinutos": 45 } ],
  "agenda": { "ativo": true, "horarios": [ { "dias": [1,2,3,4,5], "inicio": "08:00", "fim": "18:00" } ], "profissionais": [ { "email": "ze@oficina.com" } ] },
  "regras": { "limites": ["não passar valor de conserto sem inspeção"], "sempreTransferir": ["garantia", "reclamação"] },
  "followup": { "ativo": true, "aposHoras": 48, "mensagem": "Oi {{nome}}, conseguiu ver sobre a inspeção?", "maxTentativas": 1 } }
```

**outro** (mínimo válido)
```json
{ "versao": 1,
  "negocio": { "nome": "Papelaria Central", "segmento": "outro", "sobre": "Papelaria e gráfica rápida no centro. Entregas na região." },
  "agente": { "nome": "Nina", "tom": "formal" } }
```

### 3.2 Spec v1.2 — campos novos (E5.1, E5.2; v1.4-onda3)

`"versao": 1.2` (também `"1.2"`). **Aditivo:** spec v1/v1.1 passa sem mudar e gera o mesmo conteúdo de prompt
(a ordem das seções mudou para todos, ver seção 4). Todos os campos abaixo são opcionais.

| Campo | Forma | No prompt |
|---|---|---|
| `agente.persona` | `{ personalidade ≤500, tom ≤400, tamanho ≤200, variedade ≤300 }` | seção **PERSONA** logo depois da identidade. Com persona, `agente.tom` é **ignorado** (e deixa de ser obrigatório); `agente.apresentacao` segue só na abertura da 1ª mensagem |
| `exemplos[]` | até 5 × `{ caso ≤60, dialogo: [{ lead, agente }] }`, até 800 caracteres por item | seção **EXEMPLOS** em XML, antes do negócio |
| `naoAtende[]` | até 5 × `{ situacao ≤200, resposta ≤300 }` | seção **QUEM NÃO ATENDEMOS** |
| `vendas.roteiro[]` | string **ou** `{ etapa ≤80, objetivo ≤300, exemplo?, saiQuando?, pulaSe? }`, misturáveis | `2. Oferta — objetivo. Exemplo: "…". Sai quando: …. Pule se: …` |
| `regras.sempreTransferir[]` | string (vira `item_N`, como antes) **ou** `{ chave, texto }` (`quando` é aceito no lugar de `texto`) | a `chave` vira valor do enum de `motivo_transferencia`; o prompt diz `… (motivo_transferencia: <chave>)`. Chave: `^[a-z][a-z0-9_]{0,39}$`, única; `fora_do_escopo`, `verificador`, `erro_modelo`, `modelo_indisponivel` e `item_N` são reservadas |
| `regras.nuncaDizer[]` | até 30 termos (E3.3) | não entra no prompt; liga o verificador |
| `politicas.preco` | `{ modo, frasePivo ≤300, motivo ≤300 }` | ver abaixo |
| `politicas.ia` (v1.8) | `{ modo: "se_perguntarem" \| "declarar" }` | `se_perguntarem` (padrão): IDENTIDADE de sempre ("Não se declare… por conta própria"). `declarar`: "Na primeira mensagem de toda conversa — inclusive em urgência e quando for passar para a equipe — diga que você é a assistente virtual de <negócio>…" e liga a regra `ia_nao_declarada` do verificador (seção 4.2). Para clínica médica (Resolução CFM 2.454/2026) |

**Nome do campo de transferência.** O backlog escrevia `{ chave, quando }`; a decisão da onda 3 é `{ chave, texto }`
(como o item string) e `quando` fica como sinônimo aceito. Nomes seguem os da 15/12 (`naoAtende[]`, roteiro
`{ etapa, objetivo, exemplo, saiQuando, pulaSe }`), não os da ARQ (`politicas.naoFit[]`).

**Avisos, nunca 400.** Papel `sdr` sem o bloco `vendas` provisiona com o roteiro padrão e devolve um aviso em `avisos[]`.

**`politicas.preco.modo` (E5.2).**

| Modo | Catálogo do prompt e documento "Sobre o negócio" da base | Verificador (`valor_nao_permitido`) |
|---|---|---|
| `informar` (padrão, e o que vale sem `politicas`) | todos os valores | todos os `servicos[].valorPadrao` |
| `so_da_etapa_agendada` | valor só do serviço agendável; o de tratamento sai | só os valores dos agendáveis |
| `faixa` | nenhum valor por item; vale a `frasePivo` | nenhum do catálogo |
| `nunca` | nenhum valor; regra "nunca cite valor em reais" | nenhum do catálogo |

Em qualquer caso o verificador também aceita o valor que o **lead** trouxe e o que uma **ferramenta** devolveu no
turno (o preço da reserva). A `frasePivo` entra no prompt ("se perguntarem, responda neste sentido") e no documento da
base, e é a resposta segura da 2ª falha do verificador. O provisionamento **filtra** o que ele mesmo gera na base;
`conhecimento.textos`/`faq` do cliente com valor fora da política **não são alterados**, mas voltam em `avisos[]`.
`GET …/agente/:agentId` devolve `base: { id, documentos: [{ titulo, texto }] }` com os documentos gerados
(origem `provisionamento`), para o kit conferir o filtro.

### 3.3 `agente.verbosidade` e `ferramentas.<nome>.complemento` (E1.7, E5.3; v1.5-onda4)

```json
{
  "agente": { "model": "gpt-5.4-mini", "verbosidade": "low" },
  "ferramentas": {
    "consultar_horarios": { "complemento": "Aos sábados só atendemos de manhã." }
  }
}
```

`verbosidade` só com modelo cuja tabela de capacidades tem `aceitaVerbosity: true` (veja `GET /admin/provisionar/conta/:accountId`); com `gpt-4.1` o provisionamento responde 400. `complemento` vai depois da descrição da ferramenta; use para uma exceção do cliente, não para regra de conversa.

### 3.4 `agente.promptPorEtapa` — como o kit liga e mede (E4.4; v1.5-onda4)

```json
{ "agente": { "papel": "sdr", "promptPorEtapa": true }, "agenda": { "ativo": true } }
```

Ligar: ponha o campo no spec e re-provisione (`POST /admin/provisionar/agente`, mesmo agente). Medir: com `scripts/rodadas.sh`, rode a bateria inteira em 3 rodadas **com** e **sem** o campo (dois agentes, ou o mesmo re-provisionado) e compare com `scripts/corrigir.py --contra`; o relatório da simulação já traz o `estado` (fase) de cada turno e o custo (E1.6). Sem ganho medido, deixe desligado. Em produção e na simulação o `<fase_ativa>` aparece na mensagem `system` depois do histórico, antes do `<estado>`.

## 4. O prompt gerado — seções e de onde vêm

Seções nesta ordem (v1.4-onda3, E4.3: instruções primeiro, dados no fim), separadas por `---`.
Seção sem conteúdo no spec **não entra**. O prompt é a parte **fixa** do agente: nada de data,
nome do lead ou memória.

| Seção | Vem de | O que diz |
|---|---|---|
| **IDENTIDADE** | `agente.nome/papel/tom/apresentacao`, `negocio.nome/segmento` | "Você é Sofia, responsável pela pré-venda … de Studio Luz" (sem "atendente virtual"); `apresentacao` como **inspiração** para a 1ª mensagem; **não se declara IA por conta própria — se perguntarem, confirma com naturalidade**; nunca diz que é humano. Com `persona`, a linha do tom sai (o tom está em PERSONA) |
| **PERSONA** (v1.2) | `agente.persona` | personalidade, tom, tamanho, variedade — logo depois da identidade |
| **REGRAS** | `regras.*` | precedência ("vale o spec") no topo; nunca responder / sempre transferir (rota `humano`; item com chave diz `motivo_transferencia: <chave>`) / limites / links permitidos. `nuncaDizer` não entra no prompt |
| **TRANSFERÊNCIA** | `transferencia.mensagemAoCliente` | quando transferir; **ao transferir, escreve 1–2 frases de orientação** (o motivo e que a equipe responde por aqui — a pessoa só aguarda; urgência → transfere com a orientação do briefing, sem perguntar sintoma) que são **enviadas antes**; a mensagem fixa só sai se não escrever nada; `resumo` para a equipe |
| **ESTILO** | fixo | português, sem emoji/markdown, ≤ 3 frases, uma pergunta, áudio não transcrito → pedir texto |
| **AGENDA** (só com `agenda.ativo`) | `agenda.antecedenciaMinimaHoras`, `agenda.exigirReserva` | as ferramentas: roteiro `consultar_horarios (com o dia/período que a pessoa deu; sem eles, as primeiras opções; "o primeiro" = quantidade 1) → reservar → agendar`; fecho conforme os serviços agendáveis: **com valor** "diga dia, hora e valor e pergunte se pode marcar → no sim, agendar", **sem valor** "a escolha de um horário oferecido já é a confirmação: reservar e agendar no mesmo turno" (misto: os dois); a reserva fica guardada na conversa (`agendar` sem id); nunca inventar horário (seção 4.1) |
| **COMO ATENDER** | `triagem.perguntas`, `triagem.camposMemoria` | responde a dúvida antes da triagem; uma pergunta por vez; `lembrar` com os campos; consultar a base quando a resposta não está no prompt; **PROIBIDO "vou confirmar com a equipe" sem transferir** — ou tem a informação, ou transfere dizendo o motivo |
| **COMO VENDER** (só `papel: sdr`) | `vendas.*` | objetivo; roteiro numerado (string ou objeto v1.2; ou padrão de 4 passos); gatilhos; objeções em tabela; fechamento; "nunca pressione" |
| **QUEM NÃO ATENDEMOS** (v1.2) | `naoAtende[]` | `- situação → resposta cordial` |
| **EXEMPLOS** (v1.2) | `exemplos[]` | `<exemplo caso="…">Lead:/Agente:</exemplo>` com "são exemplos de tom e sequência; varie as palavras, não copie" |
| **SOBRE O NEGÓCIO** | `negocio.sobre/endereco/contato/diferenciais` | dentro de `<negocio>…</negocio>`; é a **única** vez em que o texto entra (o motor não repete o `businessContext`) |
| **CATÁLOGO** | `servicos[]` (todos), `politicas.preco` | dentro de `<catalogo>…</catalogo>`: `- Nome — R$ X por <unidade> — descrição`; **sem duração e sem "sob consulta"** (serviço sem valor aparece só pelo nome), `valorPadrao: 0` → `gratuito`; regras do catálogo (nunca inventar "cada"/"por sessão"; item sem valor: não inventar; política de preço; só os serviços que as ferramentas de agenda listam se marcam) |
| **FORMATO DA RESPOSTA** | fixo | JSON `{ intencao, rota, motivo_transferencia, motivo_encerramento, mensagem_de_resposta, resumo }` — com rota `humano`, `mensagem_de_resposta` é a orientação |

O **follow-up não está mais no prompt de atendimento** (E4.2): o objetivo de cada toque já vive
no nó de follow-up do fluxo (`template-fluxo`); o motor injeta a dica `{{objetivo_do_passo}}` só
quando o nó a recebe.

### 4.0 O que o motor acrescenta, e onde (E4.3)

O `system` enviado ao modelo é só a parte fixa: o prompt, as etapas do funil, o `SOBRE O NEGÓCIO`
da base (só se o prompt ainda não o traz — agentes provisionados antes da onda 3) e o índice da base.
Depois do **histórico e da fala do lead** vão, nesta ordem, duas mensagens `system`:
(1) o **bloco dinâmico** — data/hora de agora no fuso da conta, o objetivo do follow-up (só no nó de
follow-up), "quem é esta pessoa", contexto do disparo, memórias e ficha, resumo do histórico,
trechos recuperados da base; (2) o `<estado>` da agenda. O teto de cerca de 1.500 caracteres do bloco
**não é imposto** (trechos da base e memória variam); o ganho de cache vem de o prefixo ficar fixo.
O operador não escreve nada disso.

### 4.1 Agenda em tempo de execução — id de horário, estado e travas (02/12/2026)

O que as **ferramentas** garantem, diga o prompt o que disser. As regras marcadas **todas**
valem para todas as contas; as marcadas `exigirReserva`, só com a trava ligada no agente
(`agenda.exigirReserva`; desde v1.3-onda2 o padrão é **ligada quando algum serviço agendável tem
valor**, e o provisionamento grava o valor efetivo — agente antigo sem o campo fica desligado).
**Resultado de ferramenta é só dado e erro acionável**, nunca instrução de conversa.

| Regra | Vale | O que o modelo recebe (texto exato) |
|---|---|---|
| **Id de horário só vale se foi oferecido.** O id de `consultar_horarios` é assinado e opaco (20 caracteres `a–z2–7`, sem data nem hora legível) e **preso à conversa**. `reservar`, `agendar` com id e `remarcar` só aceitam o id que uma consulta **desta conversa** devolveu. Id alterado, de outra conversa ou no formato antigo é recusado — mesmo descrevendo um horário livre. | todas | `NÃO reservei: esse id não veio da última consulta. Consulte os horários de novo e use o id exatamente como veio.` · em `remarcar`: `NÃO remarquei: esse id não veio da última consulta. Consulte os horários de novo e use o id exatamente como veio.` |
| **Estado depois de marcar.** Enquanto a consulta marcada por esta conversa não passou nem foi cancelada, o `<estado>` mostra `agendamento: … (marcado)` (e `fase: agendado`), e `agendar`/`reservar` do **mesmo serviço** não marcam de novo (nenhuma reunião nova é criada). A trava é **por serviço**: outro serviço segue podendo ser marcado; outro horário é `remarcar`; depois de `cancelar`, a conversa marca de novo. `agendar` chamado **sem alvo** (sem reserva pendente e sem id válido) responde com a consulta marcada da conversa — a mais próxima, se houver mais de uma; em agente que marca **mais de um serviço** (ou quando a consulta marcada é de um serviço que este agente não marca) a resposta traz também a saída para o outro serviço. Antes de recusar, a ferramenta confere no Google (como `minha_reuniao` e `cancelar`): consulta apagada lá não impede marcar de novo, e movida, a recusa cita o horário novo. O `<estado>` lê o registro do CRM, sem consultar o Google a cada mensagem, e lista até 5 consultas por vir. Vale também na simulação. | todas | Ferramenta: `JÁ ESTÁ MARCADO: <serviço>, <dia da semana, DD/MM às HH:MM>, <profissional>. Não marque de novo; confirme ao lead o dia e a hora. Se ele pedir outro horário, use remarcar.` — `agendar` sem alvo em agente de mais de um serviço, no fim: `Se ele quer marcar OUTRO SERVIÇO, consulte os horários desse serviço e chame reservar.` (a frase `CONSULTA MARCADA nesta conversa: …` do bloco AGORA saiu na 2B: o fato agora é a linha `agendamento` do `<estado>`.) |
| **Oferta e `<estado>` (2B).** A oferta da conversa (última `consultar_horarios` com horário) é gravada pelo código — e, depois da entrega, fica só com os horários que o lead viu, renumerados na ordem da mensagem; sem hora da oferta no texto, vale a oferta anterior; hora sem dar para saber qual horário, a lista inteira (v1.7, item 5; regras de leitura em "Oferta e o que o lead viu", no fim desta seção); a cada turno o código monta o bloco abaixo e o entrega **depois do histórico**, como mensagem de sistema, só para agente com agenda. `fase` = `agendado` (há consulta futura da conversa), senão `oferta` (há oferta válida **ou** reserva pendente), senão `descoberta`. `horarios_oferecidos`: a oferta válida, numerada 1..N (a numeração é a original: se o horário 1 já passou, o 2 continua sendo o 2), com dia da semana, data, hora e profissional, e a validade; sem oferta válida, `nenhum`. `reserva_pendente`: horário, profissional, serviço e `(segura até às HH:MM)`; reserva vencida (até 24 h): `vencida (<horário>, <profissional>, <serviço>; venceu às HH:MM)` (v1.6); senão `nenhuma`. A reserva segura o horário por `holdMinutos` da conta — **padrão 30 min** (v1.6; era 5). `agendamento`: as consultas futuras da conversa (qualquer origem que a agenda registre, até 5, separadas por `; `) com `(marcado)`; senão `nenhum`. `valor_ja_informado`: `sim`/`não` quando há reserva de serviço com valor (a mesma conferência da trava do valor: valor escrito como dinheiro numa mensagem do agente depois da reserva); `não se aplica` sem reserva ou em serviço sem valor. Nenhuma linha é instrução de conversa e **não há ids**. Uma leitura que falha vira `nenhum` (o atendimento segue). | todas | `<estado>` + `fase: oferta` + `horarios_oferecidos (válidos até 16/12 23:59):` + `  1. terça, 22/12, 08:00, Dra. Natiele` (até 3 linhas) + `reserva_pendente: nenhuma` + `agendamento: nenhum` + `valor_ja_informado: não` + `</estado>` |
| **`opcao` em `reservar` e `agendar` (2B).** `opcao` (inteiro ≥ 1) é o número do horário em `horarios_oferecidos`; o código a resolve contra a oferta **válida** da conversa e usa o id guardado — o modelo não copia id. `reservar` e `agendar` continuam aceitando o id assinado (`horario_id`, `id`). Com `opcao` e `id`, vale `opcao`. Com a trava, `agendar(opcao=N)` só marca se o horário N **for a reserva pendente**; senão a recusa é a de sempre (`NÃO marquei: reserve o horário e informe o valor antes de marcar.`). Fora da lista, não numérico ou vencida: recusa de dado. Em sombra a oferta é a do calendário em memória. | todas | `NÃO reservei: a última oferta tem 3 opções; a opção 4 não está nela. Consulte os horários de novo.` · vencida: `NÃO reservei: a última oferta tem 3 opções e venceu em 16/12 23:59. Consulte os horários de novo.` · sem oferta: `NÃO reservei: esta conversa não tem oferta de horários. Consulte os horários.` · `opcao` não numérica: `… a opção informada não é um número.` · em `agendar`, `NÃO marquei:` no lugar de `NÃO reservei:` · sem `opcao` nem id em `reservar`: `` NÃO reservei: informe `opcao` com o número do horário em <estado>. `` |
| **Troca de horário com reserva pendente (2B).** `agendar` **sem id e sem `opcao`** marca a reserva pendente — exceto quando houve `consultar_horarios` depois da reserva e o horário reservado **não está** na última oferta (o lead provavelmente mudou de ideia). A resposta certa do modelo é `reservar(opcao=N)` do horário novo. A consulta que **cobre** o horário reservado volta a listá-lo (a reserva da própria conversa não o ocupa para ela), então só vale a recusa quando o pedido novo realmente não o contém (outro dia, outro período). Vale na simulação. | todas | `NÃO marquei: a reserva pendente (<rótulo>) é anterior à última consulta. Reserve o horário novo ou confirme com o lead qual dos dois ele quer.` |
| **`remarcar` muda a consulta do serviço do horário novo.** O serviço do id diz qual consulta do contato muda: quem tem mais de uma por vir muda a do **mesmo serviço** do horário novo; sem nenhuma desse serviço, a mais próxima (como era antes para todos os casos). | todas | `Remarcado: de <rótulo antigo> para <rótulo novo> com <profissional>.` |
| **Trava para marcar.** `agendar` perde o parâmetro `id` e só confirma a **reserva pendente** da conversa. `agendar` com o id de um horário que não é o reservado também é recusado. | `exigirReserva` | `NÃO marquei: reserve o horário e informe o valor antes de marcar.` |
| **Trava do valor.** Serviço com `valorPadrao` > 0: `agendar` só marca se alguma mensagem **do agente, enviada depois da reserva**, traz o valor escrito como dinheiro (`R$ 150`, `R$ 150,00`, `150 reais`, com ou sem o negrito do WhatsApp; número solto, por extenso, `R$ 150 mil` ou `2x150 reais` não contam). "Depois da reserva" começa na **primeira reserva deste serviço na conversa nas últimas 24 h**: quem ouviu o valor e trocou de horário não precisa ouvir de novo para marcar. Fora da simulação conta qualquer mensagem enviada ao lead na conversa (do agente ou da equipe; nota interna e mensagem que falhou não contam); na simulação, a resposta do agente. Serviço sem valor ou gratuito não tem essa trava. | `exigirReserva` | `reservar` (com ou sem a trava) responde `Reservado por N min: <rótulo> com <profissional> (<serviço>). Valor do serviço: R$ 150,00. A reserva fica guardada nesta conversa; agendar sem id marca esta reserva.` (a linha do valor só existe em serviço com valor) · sem o valor dito: `NÃO marquei: informe o valor ao lead e peça a confirmação antes de marcar. O valor de <serviço> é R$ 150,00 — escreva assim, em reais. A reserva continua guardada.` |
| **`remarcar` não troca de serviço.** `remarcar` com horário de **outro serviço** é recusado e nada muda: trocar a consulta de serviço por ali seria marcar o outro serviço sem reserva, sem o valor dito e sem o "confirmo?". (Sem a trava, `remarcar` com horário de outro serviço converte a consulta para esse serviço, como sempre foi.) | `exigirReserva` | `NÃO remarquei: a consulta marcada é de <serviço marcado> e esse horário é de <serviço pedido> — remarcar só muda o dia e a hora. Para mudar o horário da consulta, consulte os horários de <serviço marcado>. Para marcar <serviço pedido>, consulte os horários e chame reservar.` |
| **`consultar_horarios` só com dados.** Lista numerada, no máximo `quantidade` itens (1 a 3, padrão 3; valor fora da faixa é ajustado). Sem "Ofereça até 3" nem o atalho do "sim". Descrição: `Consulta horários livres. Use antes de citar qualquer horário ao lead.` + como passar dia/período/horário + `quantidade` (1 quando o lead quer "o primeiro" ou "o mais cedo"). `agendar` com id continua aceito quando a trava está desligada, mas nenhum texto o sugere. Cada consulta com horário **grava a oferta** (linha acima); o número da linha é o do `<estado>`. | todas | Resultado: `Horários livres para <serviço> (N min) — pedido: <pedido>:` · `1. <dia da semana, DD/MM às HH:MM> \| com <profissional> \| id <id>` (até 3 linhas) · `Validade: os ids valem só nesta conversa; o horário é conferido de novo ao reservar.` · `Aviso: <aviso>.` (quando houver). Sem horário: `Nenhum horário livre à tarde em 2026-12-16. Consulte de novo com outro dia ou período.` |

Para quem corrige relatórios de simulação: resultado que começa com `Reservado` = reservou;
com `Marcado` = marcou (e o turno traz `efeitos.agendou`); com `NÃO` = recusa; `JÁ ESTÁ MARCADO`
= **não** é marcação nova (o turno não traz `efeitos.agendou`).

A trava é do **agente** (`ai_agents.agenda.exigirReserva`), gravada pelo provisionamento; não
há botão na tela. Salvar o agente pela tela preserva o valor; desligar a agenda do agente pela
tela e salvar apaga — re-provisionar o spec recoloca.

Limites conhecidos (02/12/2026):
- **"Testar" na tela do agente, com a trava ligada, não chega a marcar.** O teste da tela roda
  o agente de verdade e sem conversa: não há reserva pendente para `agendar` confirmar nem
  mensagem enviada para a trava do valor ler. Agente com `exigirReserva` se testa por
  `/simular` (seção 6.6), que tem a conversa simulada e não grava nada.
- **O estado é por conversa; `minha_reuniao`, `remarcar` e `cancelar` são por contato.** Se a
  consulta marcada pela conversa não está ligada ao contato (conversa sem contato, ou contato
  trocado depois), `agendar` responde "JÁ ESTÁ MARCADO … use remarcar" e `remarcar` responde
  que a pessoa não tem reunião marcada. Quem resolve é a equipe, na Agenda.
- **A simulação guarda UMA consulta marcada por conversa simulada.** Marcar um segundo serviço
  na mesma conversa simulada substitui a primeira no calendário em memória (em produção ficam
  as duas).
- **Sem a trava, `remarcar` com horário de outro serviço converte a consulta** — o
  comportamento de antes; o título do evento continua com o nome do serviço antigo.

**Oferta e o que o lead viu (v1.7, item 5) — como o código lê o texto entregue.** Escrito para quem monta o prompt do agente:
1. **Hora em algarismos.** São lidos "09:00", "9h", "9h30", "14:30hs", "às 14", "9 e meia", "14 e 30", "2 da tarde", "meio-dia" e listas ("às 8, 10 e 14h", "9 ou 10h", "8, 10 ou 14h" — a marca de hora do último vale para todos —, "2 ou 3 da tarde", "8h/10h/14h", "08:00 | 10:00", ou uma hora por linha com traço: "- 08:00"). Hora por extenso ("às nove", "às quinze") ou com ponto ("às 8.30", "8.30h") não é lida: fica a lista inteira. A hora recusada não atrapalha: "Às 15h não tenho, mas tenho quinta às 9h ou sexta às 14h" é lido certo.
2. **Dia junto da hora, num estilo só por mensagem.** O dia antes ("Quinta (17/12): 08:00, 11:30 ou 13:00" — o dia vale para as horas até o próximo dia) **ou** a hora antes ("9h na quinta ou 14h na sexta"). Misturar os dois deixa a lista inteira.
3. **Dia** por data ("17/12", "17 de dezembro", "dia 17"), dia da semana (com ou sem "-feira", com ou sem acento) ou "hoje", "amanhã", "depois de amanhã" (fuso da conta). Data e dia da semana juntos: vale a data; se não batem, a lista inteira. "a segunda" e "segunda opção" são ordinal ("Prefere a segunda às 9h?" sem "a primeira" na mensagem, com segunda-feira na oferta, deixa a lista inteira); "na segunda", "para a segunda", "pra segunda" e "segunda-feira" são o dia. "quinta e sexta às 9h" vale para os dois dias; faixa de dias ("de segunda a sexta") deixa a lista inteira.
4. **A mesma hora em dias diferentes** na oferta precisa de dia; sem dia, a lista inteira.
5. **Profissional** citado na mesma frase ou linha do horário restringe a ele. Nome só num cabeçalho, com dois profissionais na mesma hora, deixa a lista inteira.
6. **Não conta como oferta:** hora em frase de expediente ("atendemos", "funcionamos", "nosso horário", "horário de", "expediente", "abrimos", "fechamos", "abre", "fecha", "atendimento"); o fim de uma faixa na mesma linha ("das 14h às 15h" oferece 14h); faixa longa ("das 8h às 18h" é disponibilidade); duração e contagem ("dura 1 hora", "entre 10 e 30 minutos", "jejum de 8 horas", "carga horária de 10h", "Qual você prefere das 2?", "as 10 aplicações"); hora depois de "até", "antes de", "depois de", "a partir de" ou "após"; hora que não está na oferta. Mensagem só com horas desse tipo vale como mensagem sem horário (fica a oferta de antes); se uma delas mostra disponibilidade em aberto (faixa longa, "até", "a partir de"…), fica a lista inteira. **"entre X e Y":** com verbo de escolha ("pode escolher entre 9h e 10h", "qual prefere entre 9h e 10h?") são duas opções; sem ele é faixa (oferece X), mas se Y também está na oferta fica a lista inteira.
7. **Fica a lista inteira também (v1.7.1)** quando um dia citado fica sem horário ("Tenho sexta (18) e segunda (21) às 9h" — escreva "sexta (18/12) e segunda (21/12) às 9h"); quando a hora da oferta está numa oração sobre outra coisa ("como você sai às 14h", "sua consulta anterior foi às 9h"); quando "entre X e Y" pergunta janela ("Qual o melhor horário entre 8h e 12h?") ou uma das pontas não está na oferta; quando uma faixa curta tem outro horário da oferta dentro ("das 14h às 16h" com 15h); quando um número solto abre lista depois de substantivo ("sala 10, 9h ou 11h"); e quando a reserva pendente da conversa está na consulta e o texto mostra só as alternativas (o "mantém o horário" do lead precisa achá-la na oferta).
8. **Evite** hora da oferta numa frase de expediente ("Atendemos na quinta às 9h") e "às 2" sem período quando há 14h na oferta: os dois deixam a lista inteira. **O mais seguro** é escrever "dia + hora" para cada horário (ou copiar as linhas da ferramenta).

### 4.1b `consultar_horarios` — o `quando` do lead (E2.7, v1.4-onda3)

A ferramenta aceita `quando`: as palavras do lead, copiadas. O código (`agenda/quando.ts`, módulo puro com testes) converte com a data e a hora **atuais no fuso da conta**; o que `quando` disser vence `dia`, `periodo` e `horario_desejado` (que continuam aceitos). Não entendeu: `Não entendi o "quando" "<texto>". Passe o dia ("amanhã", "quinta", "dia 21"), o período (manhã, tarde, noite) ou a hora ("15h").`

| O lead diz | Vira |
|---|---|
| hoje, amanhã, depois de amanhã, daqui a 3 dias | a data civil |
| quinta, quinta-feira, quinta que vem | a **próxima** quinta (no mesmo dia da semana, a da semana seguinte) |
| quinta da semana que vem | a quinta da semana seguinte (semana de segunda a domingo) |
| semana que vem, mês que vem (sem dia) | `a_partir_de` = a próxima segunda / dia 1º do mês seguinte |
| dia 21, 21 de março, 21/03 | a próxima data (dia 21 já passado neste mês = o do mês seguinte) |
| de manhã, à tarde, à noite | período (`boa tarde`/`mais tarde` não contam) |
| depois do almoço | tarde, perto das 13:00 · antes do almoço = manhã, perto das 11:00 |
| cedo, cedinho | manhã, perto das 08:00 · fim da tarde = tarde, 17:00 · fim da manhã = manhã, 11:00 |
| 15h, 15:30, às 15, meio-dia, 3 da tarde | horário desejado (sem período, 1 a 6 vira tarde: "às 3" = 15:00) |
| na verdade quinta, melhor sábado à tarde, terça não, quinta | vence o que vem depois do marcador (ou o último dia citado); o período de antes continua se a correção não o repete |

**Fora do expediente.** Se o dia pedido não tem atendimento (ex.: sábado), a hora desejada está fora de todas as faixas do dia, ou o período não tem faixa nele, o resultado traz antes da lista: `fora_do_expediente: true (sábado, 19/12 sem atendimento). Os horários abaixo são os mais próximos dentro do expediente.` (motivos: `<dia> sem atendimento` · `22:00 fora do expediente de sexta, 18/12: 09:00–18:00` · `noite fora do expediente de …`). É só dado: a consulta segue e devolve os horários dentro do expediente (a oferta gravada é a dos horários devolvidos). Sem dado de expediente (agenda sem horários cadastrados) a linha não aparece. **Fora deste pacote:** "depois das 16h" vira "perto das 16h", não filtro; datas por extenso ("vinte e um") não são lidas.

### 4.2 Verificador de saída — regras plugáveis (15/12/2026; v1.3-onda2, 2D)

Antes de a resposta sair (atendimento real, "Testar" e `/simular`) o código confere o texto que vai ao lead
(`mensagem_de_resposta`; sem schema, o texto inteiro) contra as regras abaixo. Só vale para quem fala com o
lead (o especialista consultado por outro agente não é conferido: é a resposta do coordenador que passa). Código:
`backend/src/services/ai/checagem-de-saida.ts` (regras puras, `REGRAS_DA_FALA`) e o trecho "VERIFICADOR DE SAÍDA" de
`ai-agent.service.ts`. Regra nova = uma função na lista; o motor soma os achados do turno.

**Uma regeneração por turno, somando todas as regras.** Se alguma regra quebrou, o turno volta ao modelo **uma vez** com as
frases das regras que quebraram, juntas (uma por linha). Se entre elas há regra de **efeito** (E3.2), a regeneração roda **com
ferramentas** — o modelo pode precisar chamar `agendar` — e a saída nova substitui a primeira inteira; nas demais, é uma rodada
sem ferramentas que troca **só `mensagem_de_resposta`** (rota, resumo e o resto ficam os da primeira resposta). A devolução de
`humano_sem_motivo` (4.3) pede o JSON inteiro e também entra nessa conta. A resposta nova passa de novo por **todas** as regras.
Sem regeneração possível (erro do provedor, texto vazio, JSON fora do formato, **prazo do turno de 100 s acabado**) vale o tratamento
da 2ª falha sobre a primeira resposta. O que as ferramentas fizeram no turno (reserva, marcação) não se desfaz.

| Regra (nome no relatório) | Quando quebra | Frase devolvida ao modelo (1ª falha) | 2ª falha |
|---|---|---|---|
| `marcado_sem_agendar` | a fala diz marcado/agendado/"marquei"/"confirmado para"/"você recebe um lembrete" e não houve `agendar` (nem `remarcar`) com sucesso no turno, nem agendamento que a conversa já tinha | "Você disse que marcou, mas agendar não foi chamado com sucesso neste turno. Reescreva: se há reserva pendente, informe dia, hora e valor e pergunte se pode marcar." | a mensagem **não sai**: rota `humano`, motivo interno `verificador`, o lead recebe `transferencia.mensagemAoCliente` |
| `reservei_sem_reserva` | diz reservado/"reservei"/"segue (pré-)reservada" e não houve `reservar` (ou `agendar`) com sucesso no turno **nem reserva pendente de turno anterior** | "Você disse que reservou o horário, mas reservar não foi chamado com sucesso neste turno. Chame reservar com um horário oferecido, ou reescreva sem dizer que está reservado." | idem |
| `remarcado_sem_remarcar`, `cancelado_sem_cancelar` | diz remarcado/cancelado sem `remarcar`/`cancelar` com sucesso | frase análoga | idem |
| `termo_vetado` | termo de `regras.nuncaDizer` sem "não" nos 24 caracteres antes (regra do corretor `--vetado`) | "Sua resposta usa '<termo>', que este cliente não permite. Reescreva sem ele." (vários: "'a' e 'b' … sem eles") | **a frase que contém o termo sai**; se não sobra nada, transfere com `verificador` |
| `valor_nao_permitido` | "R$ X" / "X reais" (`agenda/valor.ts`) fora da lista de valores permitidos | "Sua resposta cita R$ 200,00, que não é um valor autorizado. Os valores que você pode citar são: R$ 150,00. Reescreva sem esse valor." | **a frase com o valor sai**; se não sobra nada, transfere com `verificador` |
| `transferencia_mal_formada` | rota `humano` com mais de 2 frases, ou "?", ou pedido de dado | "Esta conversa vai para a equipe. Reescreva a mensagem em no máximo duas frases, sem pergunta e sem pedir nenhum dado (nome, telefone, documento, comprovante, cartão): …" | vale `transferencia.mensagemAoCliente` no lugar (o motivo que o modelo deu fica) |
| `promessa_sem_acao` | rota `respondeu` com "vou verificar", "te retorno", "vejo com a equipe", "vou consultar de novo"… (E3.5) | "Sua resposta promete uma ação que não acontece … Faça a ação agora, com a ferramenta, e responda com o resultado; se não consegue fazer, diga isso sem prometer retorno." | a mensagem **não sai**: `humano`, motivo interno `verificador`, `transferencia.mensagemAoCliente` |
| `nome_de_ferramenta` | a fala cita o nome de uma ferramenta ou campo interno (E3.5) | — (sem regeneração) | **a frase sai** (`frase_removida`), com alerta no log |
| `data_inventada` | data concreta que nenhuma fonte do turno tem (E3.5) | "Sua resposta cita 22/12, que não veio da agenda nem do lead. Use só datas que consultar_horarios devolveu (consulte de novo se precisar) ou reescreva sem a data." | a mensagem **não sai**: `humano`, motivo interno `verificador` |
| `humano_sem_motivo` | ver 4.3 | ver 4.3 | transfere com `verificador` (a decisão do modelo fica) |
| `ia_nao_declarada` (v1.8) | só com `politicas.ia.modo: "declarar"`: a **primeira resposta** da conversa (sem fala do agente no histórico) não diz que é IA — reconhece "assistente/atendente/secretária virtual" (ou digital), "inteligência artificial", "sou um robô/bot" e a sigla `IA` maiúscula | "Esta é a primeira mensagem da conversa: ela precisa dizer que você é a assistente virtual de <negócio> (por exemplo: \"Aqui é <agente>, assistente virtual de <negócio>.\"). Reescreva a mensagem começando por isso e mantenha o resto." | o código põe `Aqui é <agente>, assistente virtual de <negócio>.` na frente da fala final (também da mensagem fixa da transferência) — `prefixou` |

**Nome de ferramenta e promessa e data (E3.5, v1.4-onda3) — detalhes.**
- `promessa_sem_acao`: só na rota `respondeu`; frase com "?" ou negação logo antes ("não vou verificar") não conta. Padrões: "vou verificar/confirmar/checar/conferir/consultar/olhar/ver/reservar/marcar…", "deixa eu ver…", "te retorno/te aviso/te confirmo", "vejo com a equipe", "um momento", "aguarde", "já volto". Devolução: "Sua resposta promete uma ação que não acontece (…). Faça a ação agora, com a ferramenta, e responda com o resultado; se não consegue fazer, diga isso sem prometer retorno." A regeneração roda com ferramentas.
- `nome_de_ferramenta`: nomes com `_` (`consultar_horarios`, `minha_reuniao`, `horarios_oferecidos`, `reserva_pendente`, `<estado>`…) valem sempre; os verbos comuns (reservar, agendar, remarcar, cancelar, lembrar) só em forma de código (crase, aspas, "()") ou ao lado de "ferramenta"/"função" — "posso reservar?" passa. **O código corrige sozinho**: a frase sai (`acao: "frase_removida"` no relatório), não gasta a regeneração do turno e o log traz `[verificador] segunda falha; o código corrigiu a resposta`. Nada sobrando, transfere com `verificador`.
- `data_inventada`: reconhece `17/12`, `17/12/2026`, `2026-12-17`, `17 de dezembro` e `dia 17`. Vale a data que aparece em qualquer fonte do turno (retorno das ferramentas, `<estado>`, AGORA, hoje e amanhã, prompt, histórico, mensagem do lead). "Dia 21" dito pelo lead (sem mês) cobre "21/12". **Dia da semana dito pelo lead** (v1.6, PLT-05): "quinta", "quinta que vem", "amanhã"… na mensagem do turno ou nas anteriores do lead viram a data concreta pela **mesma função** de `consultar_horarios(quando)` (4.1b), no fuso da conta, e essa data passa; outra data com o mesmo dia da semana quebra. `24/7`, horas e valores não são data. Só com agenda ligada e sem especialista consultado. **Decisão:** a 2ª falha vai para humano com `verificador` (o backlog previa "o código monta a oferta a partir de nova consulta"; ficou de fora por exigir escolher serviço e profissional sem o modelo).

**Efeito anunciado (E3.2) — detalhes.**
- Lê cada frase da fala; **frase com "?" não anuncia efeito** ("Posso marcar para quinta?"); **negação logo antes, na mesma oração** (até 24
  caracteres, depois da última vírgula/ponto e vírgula/dois-pontos: "não", "ainda não", "nunca", "sem", "nem", "nenhum(a)", "não há", "não tem"…; ou
  "para ser/ficar" na oração, ou a frase que abre com "se"/"caso") também não ("ainda não está marcada" passa). **Efeito como objeto de verbo negado**
  (v1.6, PLT-01): "não encontrei / não achei / não localizei / não vejo / não aparece / não consta / não há / não tem / não existe" (v1.7: também com auxiliar — "não consegui / não estou conseguindo / não foi possível / não deu pra encontrar" —, em outras pessoas e tempos — "o sistema não encontrou", "não estou localizando", "não encontrar" —, na passiva — "não foi encontrada" — e "não está aparecendo/constando"; o objeto **não atravessa conjunção**: "Não consegui ver o comprovante mas sua consulta está marcada" quebra) + (artigo, possessivo ou
  "nenhum(a)") + até 4 palavras (artigo e possessivo não contam) + o termo — "Consultei aqui e não encontrei uma consulta marcada para remarcar." passa. A negação vale para a
  construção, não para a frase: "Não tem problema, sua consulta está marcada" e "Não se preocupe, já está agendado" **quebram**. Sem diferença de
  maiúscula ou acento; "remarcada" não conta como "marcada".
- O que o turno fez vem das ferramentas que **rodaram com sucesso** (`agendar`/`remarcar`/`cancelar` pela bolsa de efeitos; `reservar` pelo
  resultado "Reservado …") e do que a conversa já tinha **antes** do turno: `reservaPendente` e agendamento marcado (as mesmas leituras que montam o bloco
  `<estado>`). A frase que só repete o que existe passa ("Sua consulta segue marcada para quinta" com agendamento existente; "segue reservada" com
  reserva pendente). Cancelar no turno desfaz o "agendamento existente".
- **Só para agente com agenda ligada**, e sem especialista consultado no turno (o que o especialista fez na agenda não aparece para o coordenador).
- Na 1ª falha o modelo refaz o turno com ferramentas: se ele chama `agendar` e dá certo, a fala nova (verdadeira) sai. Ver o relatório (`verificador[].acao: "refez"`).
- **`agendar` obrigatório** (v1.5.1; gatilho estreitado na v1.6, PLT-04): o refazer de `marcado_sem_agendar` roda com `tool_choice` em `agendar` só quando há
  reserva pendente de turno anterior, nada de agenda tentado no turno, `intencao` ausente ou `agendar`, a **última mensagem do agente** terminou pedindo a
  confirmação da reserva (pergunta com marcar/agendar/confirmar/fechar/reservar, sem "outro dia", "outro horário", "prefere", "qual…") e a mensagem do lead
  **não** pede outro dia, hora ou período (`interpretarQuando`: dia, período ou hora diferentes dos da reserva, "a partir de", "o mais cedo"; sem nada disso,
  "outro dia/horário", "na verdade", "prefiro"). Fora disso o refazer é o comum.

**Valor (E3.3) — de onde vem a lista.** `servicos[].valorPadrao` > 0 do spec gravado; o preço dos serviços no catálogo da agenda (o que `reservar` devolve);
o que o **lead escreveu na mensagem do turno**, o que as **ferramentas devolveram** no turno (inclui `buscar_conhecimento`) e **todo valor que aparece no prompt de sistema do turno** (roteiro, `negocio.sobre`, políticas escritas e os trechos da base já injetados nele): valor que a plataforma deu ao agente não é inventado — a regra mira só o valor que não está em lugar nenhum do que o modelo recebeu. Agente sem
spec gravado (feito à mão): regra desligada. Spec sem nenhum `valorPadrao`: **qualquer** valor em reais quebra. **Gancho (E5.2):** `valoresDaPolitica(spec)` em
`checagem-de-saida.ts` devolve `[]` hoje; quando `politicas.preco` existir é ali que seus valores entram, e a frase pivô da política vira a resposta segura da 2ª falha.

**Mensagem da transferência (E3.4).** Pedido de dado = "me envie/me informe/me mande/me passe…", ou uma palavra de dado (nome, telefone, CPF, documento,
comprovante, cartão, celular, e-mail) na mesma frase de um verbo de pedido ("envie", "informe", "preciso", "tenha em mãos"…). "A equipe liga no telefone que você já
passou" **passa**. Só vale na rota `humano`, para agente com spec gravado, e mensagem vazia não quebra.
**Envio na rota `humano`** (`flow/nodes.ts`, bloco "Atender com IA"): sai a `mensagem_de_resposta` do agente — a aprovada, a refeita ou, na 2ª falha, a própria
`transferencia.mensagemAoCliente` que o motor já pôs no lugar — e a fixa do bloco (`mensagemAoTransferir`) só sai se a do agente vier **vazia**. **Nunca as duas.**
**Depois de transferir** o agente deixa de responder porque a transferência atribui a conversa a um humano (a guarda "Só continuar se… humano assumiu" do fluxo
barra as mensagens seguintes). **Lacuna conhecida:** se **nenhum atendente estiver online** (`sem_atendente`) a conversa fica sem atribuição e o agente volta a responder
na mensagem seguinte; não foi criado bloqueio novo (o padrão do kit é manter atendentes online no horário).

**Termo vetado — o que conta** (regra do `scripts/corrigir.py --vetado`): sem diferença de maiúscula nem de acento; casa no começo de palavra e pega o que
continua dele ("gratuita" pega "gratuitamente"; "cura" não pega "procura"); "não é gratuita" não conta; entre as palavras do termo vale qualquer espaço. A regra
não entra no prompt: se o cliente quer que o agente saiba, vai também em `regras.limites`.

**Registro.** Toda regeneração e toda correção da 2ª falha sai em log estruturado (`[verificador] resposta quebrou regra; refazendo o turno uma vez` e
`[verificador] segunda falha; o código corrigiu a resposta`, com regra, trecho, `agentId`, `conversationId`) e fica no passo do fluxo (`output.verificador`).
**Tentativas (v1.6, PLT-03):** com `verificador` não vazio, o passo do fluxo traz também `output.tentativasDoVerificador` e o log `[verificador] turno com regra
quebrada` traz `tentativas` — as respostas do turno, em ordem, com texto inteiro, chamadas de ferramenta e regras de cada uma (formato na seção 6.6). Não há
evento de auditoria próprio (não existe mecanismo barato para isso; o log e o passo servem para medir a taxa). Custo: a regeneração é mais uma ida ao modelo, somada
ao custo e aos tokens do turno. **Taxa:** a meta de menos de 3% de turnos refeitos é medida pelo kit (conta turnos com `verificador` não vazio).

**Compatibilidade.** O relatório continua trazendo `checagemDeSaida` (regra `termo_vetado`, `resolveu`, `respostaOriginal`) e `checagemDaDecisao`; `verificador` é a
visão nova e completa (seção 6.6). Mudança em `checagemDeSaida`: na 2ª falha do termo a resposta **não sai mais com o termo** (a frase some; ver acima), e `resolveu: false`
significa "a refeita ainda trazia o termo" (a frase cortada é a que vai ao lead).

### 4.3 Saída do agente — `intencao`, motivos e `encerrou` (v1.3-onda2, 2C)

Schema de saída gravado no agente provisionado (`json_schema` **estrito**: objeto fechado, todos os campos
obrigatórios, campo que só vale numa rota é `["string","null"]` com `null` no enum). Ordem fixa:

| Campo | Valores |
|---|---|
| `intencao` | `agendar` \| `duvida` \| `preco` \| `objecao` \| `recusa` \| `urgencia` \| `saudacao` \| `outro` |
| `rota` | `respondeu` \| `humano` \| `encerrou` |
| `motivo_transferencia` | só com `humano` (obrigatório): `item_1`…`item_N` (um por item de `regras.sempreTransferir`, na ordem do spec; a descrição do campo diz o que cada um é) ou `fora_do_escopo`; `null` nas outras rotas |
| `motivo_encerramento` | só com `encerrou`: `pediu_parar` \| `sem_interesse` \| `concluido`; `null` nas outras rotas |
| `mensagem_de_resposta`, `resumo` | como sempre |

Motivos **internos** do motor (`modelo_indisponivel`, `erro_modelo`, `verificador`) não entram no enum do modelo: só
aparecem no registro (passo do fluxo, relatório do simulador). Quando `regras.sempreTransferir` ganhar chave por item (E5.1), a
chave substitui o `item_N` no mesmo lugar (`chavesDeTransferencia`).

**`humano` sem motivo.** Mesma checagem de saída da seção 4.2, regra `humano_sem_motivo`: a rota `humano` com `motivo_transferencia`
vazio volta ao modelo **uma vez**, sem ferramentas, com o pedido de responder o JSON inteiro de novo (preenchendo o motivo ou, se não
precisa de pessoa, usando `respondeu` — a segunda resposta substitui a primeira, rota incluída). Se a segunda também vem sem motivo
(ou quebrada), o motor mantém a transferência e grava o motivo interno `verificador` (`motivoInternoDeTransferencia` no resultado,
`output.motivoTransferencia` no passo, `checagemDaDecisao.motivoInterno` no simulador). Só vale quando o schema do agente tem o campo
(agente antigo não passa pela regra). Desde 2D essa devolução **é a regeneração do turno** (seção 4.2): a resposta nova passa também pelas outras regras
(efeito, valor, termo, mensagem da transferência) e, se o modelo mudou para `respondeu`, as regras de `humano` não se aplicam.

**`encerrou`** (E7.1). O bloco "Atender com IA" manda a despedida (`mensagem_de_resposta`) e só depois age; sai pela porta `encerrou`
(→ "Resolver conversa"):
- sempre: cancela os toques de follow-up que ainda dormiam na conversa (`flow_runs` `sleeping` sem evento de agenda → `skipped`,
  `stopReason: conversa_encerrada`; o lembrete de reunião não é follow-up e fica). Como a porta `encerrou` não leva ao
  follow-up e a mensagem do lead já cancelava o do turno anterior, o cancelamento explícito fecha a corrida com o worker;
- `pediu_parar`: registra **opt-out do telefone** (`whatsapp_consents`, `source: agente_encerrou`); o envio de follow-up, disparo e
  campanha já consulta `isOptedOut`. O lead pode voltar escrevendo VOLTAR (opt-in por palavra-chave);
- `sem_interesse` e `concluido`: só o cancelamento, **sem** opt-out.
O resultado fica em `output.encerramento` do passo: `{ motivo, followupsCancelados, optOut: registrado | ja_estava | sem_telefone | falhou | simulado | null }`.
Falha ao gravar o opt-out não impede o encerramento, mas aparece como `falhou` (e log de erro).

**Toque de follow-up e `encerrou` (2D).** O bloco `ai.agent` (o agente que escreve o toque da cadência) que recebe `rota: "encerrou"` — o lead respondeu ao toque
pedindo para parar — **para o fluxo** (`stopReason: conversa_encerrada_pelo_agente`; o texto da rodada não é enviado), cancela os toques que ainda dormem e, com `pediu_parar`, registra
o opt-out; `output.encerramento` é o mesmo do bloco "Atender". Em sombra nada é gravado (`optOut: simulado`).

**Alerta de transferência indevida.** Rota `humano` com intenção `agendar`, `duvida`, `preco` ou `objecao` e motivo que **não** seja de
regra do cliente (`item_N`) marca `output.alertaTransferenciaIndevida: true` no passo e loga; não bloqueia.

**Simulador.** Cada turno traz `intencao`, `motivo_transferencia`, `motivo_encerramento`. A conversa que termina em `encerrou` **para**
(como em `humano`: em produção ela é resolvida) e conta em `resumo.encerradas`; opt-out e cancelamento de follow-up **não** são gravados
na simulação (sombra) — o kit confere `rota: "encerrou"` + `motivo_encerramento: "pediu_parar"`.

```json
{ "intencao": "recusa", "rota": "encerrou", "motivo_transferencia": null, "motivo_encerramento": "pediu_parar",
  "mensagem_de_resposta": "Combinado, não te mando mais mensagem.", "resumo": "Pediu para parar de receber mensagens." }
```
```json
{ "intencao": "urgencia", "rota": "humano", "motivo_transferencia": "item_1", "motivo_encerramento": null,
  "mensagem_de_resposta": "Procure o pronto-socorro agora. Já aviso a equipe.", "resumo": "Urgência relatada." }
```

**Compatibilidade.** Quem lê só `rota`, `mensagem_de_resposta` e `resumo` segue funcionando. Agente com schema antigo (não provisionado, ou
provisionado antes do 2C e não regravado) segue como estava, inclusive o `resolver_conversa: true` que já levava à porta `encerrou`
(sem motivo: só cancela o follow-up). O modo estrito do provedor liga sozinho quando o schema cumpre as regras do modo (OpenAI,
Chat e Responses); o schema livre do usuário continua como antes. Campo nulo omitido pelo modelo é completado com `null` antes da validação.

## 5. O fluxo "Atendimento — <agente>"

```
[Mensagem recebida]  (agrupa 15 s; transcreve áudio na entrada)
        │
[Só continuar se]    (humano não assumiu há 30 min; conversa não resolvida)
        │
[Agrupar mensagens]
        │
[Atender com <agente>]  ai.atender · rotasSempreHumano: ["humano"] · enviarTextoAoTransferir: true · mensagemAoTransferir: <mensagemAoCliente>
   ├─ respondeu ─► [Ainda em atendimento?] ─► [Etapa: <etapaAoAtender>] ─► (follow-up, se ativo)
   │                 bloqueia se o lead já está em <etapaAoAgendar> / Fechado / Perdido
   ├─ humano ─────► [Etapa: <etapaAoTransferir>] ─► [Transferir para atendente]
   │                 (o aviso ao lead já saiu do próprio "Atender": o texto de orientação do agente, ou a mensagem fixa se ele não escreveu)
   ├─ encerrou ───► [Resolver conversa]   (antes: cancela follow-up pendente; com pediu_parar, opt-out do telefone — seção 4.3)
   └─ agendou ────► [Etapa: <etapaAoAgendar>] ─► [Aguardar até 24h antes da reunião] ─► [Lembrete da reunião]
                    (só com agenda.ativo)

follow-up (só com followup.ativo), encadeado após "Etapa: <etapaAoAtender>", 1 trio por item de `tentativas` (≤ 5):
   [Aguardar <tentativas[i]>] ─► [Ainda cabe falar? (toque i)] ─► [Escrever toque i (ai.agent, objetivo + mensagens[i])] ─► [Enviar toque i]
   guarda: lead não falou por último · teto de toques · fora de Agendado/Com humano/Fechado/Perdido · janela (followup.janela, nos dias da agenda)
```

Ids dos nós são fixos (`gatilho`, `guardas`, `agrupar`, `atende`, `ainda_em_atendimento`,
`etapa_atender`, `etapa_transferir`, `transferir`, `resolver`, `etapa_agendar`,
`aguardar_reuniao`, `lembrete`, `fu1_espera`…): re-provisionar regrava o grafo **sem mudar
ids**, então runs dormindo (follow-up, lembrete) retomam no lugar certo. (v1.1 tirou o
`avisar_transferencia`; um run que dormia nele não existe — o bloco não dormia.)

Lembrete enviado (E7.3): `Oi! Lembrete do seu horário: {{agenda.servico}}, {{agenda.rotulo}}, com {{agenda.profissionalExibicao}}. Se precisar remarcar, é só me avisar por aqui.` O nó de espera preenche `agenda.profissionalExibicao` (`nomeExibicao` do profissional ou o nome do usuário). Quando sai: 24 h antes; consulta a menos de 24 h, 2 h antes; a menos de 3 h, não sai (config `antesHoras` 24, `antesHorasCurto` 2, `minimoHoras` 3 no nó `aguardar_reuniao`; ausentes valem os padrões, então grafo antigo também segue a regra).

### 5.1 Onde o template foge da letra do contrato (e por quê)

- **Sem nó `media.transcribe`**: a transcrição acontece no gatilho (`transcreverAudio: true`),
  que segura a janela até o áudio virar texto. O nó transcreveria o mesmo áudio de novo.
- **`guard.conditions` no início** (padrão da plataforma): sem ele a IA gastaria token
  respondendo por cima de um atendente que assumiu.
- **"Ainda em atendimento?" antes de "Etapa: Em atendimento"**: aplicar etapa troca a etapa
  do lead; sem a guarda, a segunda mensagem de quem acabou de agendar voltaria o card de
  Agendado para Em atendimento.
- **`etapaAoAgendar` não é config do nó `ai.atender`** (o nó não tem esse campo): vai para
  `agenda_configuracao.etapa_ao_agendar`, que o nó lê sozinho ao marcar, e o bloco
  "Etapa: Agendado" da porta `agendou` reforça no desenho.
- **Mensagem de transferência sai do próprio "Atender com IA"** (v1.1): com
  `enviarTextoAoTransferir`, o que o agente escreveu em `mensagem_de_resposta` (1–2 frases de
  orientação) vai antes da porta `humano`; `mensagemAoTransferir` (= `transferencia.mensagemAoCliente`)
  só sai se ele não escreveu nada. Um bloco "Avisar o lead" fixo mandaria duas mensagens.
- **Follow-up** usa o trio da cadência existente, um por intervalo de `tentativas` (cada
  "Aguardar" tem o próprio valor); `{{nome}}` na mensagem é instrução ao agente (não
  interpolação): ele usa o nome do lead se souber.
- **`inboxIds` omitido grava `null`** (= todas as inboxes), não a lista do momento — uma
  inbox criada depois já entra.

### 5.2 Follow-up: política de envio por conta e canal não oficial (E7.4)

Regras conferidas **no envio** (nó `chat.reply` dos ids `fuN_envia`, ou com `followup: true` no config), para todos os agentes, sem re-provisionar. Ordem; a primeira que barra decide:

1. **Janela de 24 h** desde a última mensagem do lead (`bloquearForaDe24h`, padrão ligado). Fora dela o toque **não sai e não é adiado**: o run termina com `stopReason: followup_fora_da_janela_24h` e o passo do fluxo mostra `output.barrado`, `canal`, `detalhe`. O WhatsApp da plataforma é a Evolution (Baileys, não oficial); mensagem-modelo da API oficial não está implementada, então o resultado seria o mesmo em qualquer canal.
2. **Janela de horário** (`janela`: `inicio`, `fim`, `dias`; padrão 08:00-20:00, seg-sáb, fuso da conta). Fora dela o toque **dorme** e acorda no mesmo bloco na próxima janela (`output.adiadoPara`).
3. **Teto diário** de toques da conta (`tetoDiario`, padrão 50, dia civil no fuso da conta; conta só as mensagens marcadas `metadata.followup`; 0 desliga o follow-up). Estourou: dorme até a primeira janela do dia seguinte.

Um toque é adiado no máximo 3 vezes; depois termina com `stopReason: followup_<motivo>`. A mensagem do lead cancela o toque que dormia, como sempre.

**Contagem dos toques (v1.7).** O teto de toques da guarda (`maxToques` do "Só continuar se") e o `toque` do relatório (6.10) contam **toques**, não despertares do run: o despertar que só reenvia um toque adiado não conta. Até a v1.6, depois de um adiamento a guarda barrava o último toque da cadência.

```bash
# política da conta (super admin); campos ausentes ficam como estão
curl -s -X PUT "$API/admin/provisionar/conta/$ACCOUNT_ID/followup" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{ "janela": { "inicio": "09:00", "fim": "18:00", "dias": [1,2,3,4,5] }, "tetoDiario": 30, "bloquearForaDe24h": true }'
# -> { "data": { "politica": { "janela": {...}, "tetoDiario": 30, "bloquearForaDe24h": true }, "personalizada": true, "timezone": "America/Sao_Paulo" } }
```

**Aviso no provisionamento:** `avisos[]` traz o texto "O WhatsApp desta conta é conectado pela Evolution API (canal NÃO oficial, Baileys)…" quando o spec tem `followup.ativo` e a conta tem inbox WhatsApp ativa (hoje toda inbox WhatsApp é Evolution; a conta não distingue oficial de não oficial). Migration 0081: `accounts.followup_politica` (JSON) e `agenda_profissionais.nome_exibicao`.

**Perder o lead depois do último toque (E7.5, v1.5-onda4).** `followup.moverParaPerdido: true` (padrão desligado) acrescenta `perder_espera` → `perder_guarda` → `perder_etapa` depois do último `fuN_envia` (ver o changelog). A espera é de 48 h, a guarda não leva teto de toques nem janela de horário (mover etapa não manda mensagem), e a etapa é a Perdido de papel `perda` do funil do agente. Se o último toque for barrado pela política (janela de 24 h, por exemplo), o run termina antes e o lead **não** é movido.

## 6. Endpoints

Base: `$API` = URL do ambiente + `/api` (ex.: `https://360.gleps.com.br/api`;
local `http://localhost:3000/api`). Todas as rotas abaixo exigem
`Authorization: Bearer <JWT de super_admin>`. Respostas vêm em `{ "data": … }`;
erros em `{ "error": { "code", "message", "details?", "fieldErrors?" } }`.
O roteiro encadeado (login → accountId → POST → simular → PUT → reverter → publicar)
está na seção 1.2; aqui, cada rota em detalhe.

### 6.0 Login (super admin → token) e accountId
```sh
TOKEN=$(curl -s -X POST $API/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"<super admin da instalação>","password":"…"}' | jq -r '.data.token')
```
`data.user.role` precisa ser `super_admin`. O token expira (ver `data.expiresAt`);
use `POST /auth/refresh` com `data.refreshToken` ou faça login de novo.

O `accountId` sai de `GET /accounts` (só super admin; `?search=` filtra pelo nome):
```sh
curl -s "$API/accounts?search=Vida" -H "Authorization: Bearer $TOKEN" \
  | jq -r '.data[] | "\(.id)\t\(.nome)\t\(.status)"'      # id ⇥ nome ⇥ status
```

### 6.1 `POST /admin/provisionar/agente` — criar ou atualizar
Body `{ "accountId": "<uuid da conta>", "agentId": "<uuid, opcional>", "spec": { … } }`.
`agentId` presente **ou** `agente.nome` já existente na conta → atualiza (200). Senão cria (201).
```sh
# spec-clinica.json contém SÓ o spec; o envelope { accountId, spec } é montado pelo jq
jq -n --arg a "$ACCOUNT_ID" --slurpfile s spec-clinica.json '{accountId: $a, spec: $s[0]}' \
  | curl -s -X POST $API/admin/provisionar/agente -H "Authorization: Bearer $TOKEN" \
      -H 'Content-Type: application/json' -d @- | jq '.data'
```
Resposta:
```json
{ "data": {
  "agentId": "5f72…", "flowId": "a1b2…", "knowledgeBaseId": "c3d4…",
  "productIds": ["…", "…"],
  "etapas": { "Em atendimento": "tag-uuid", "Agendado": "tag-uuid", "Com humano": "tag-uuid" },
  "profissionais": { "carlos@clinicavidaplena.com": "user-uuid-ou-null" },
  "versao": 1,
  "avisos": [] } }
```
`avisos` que podem aparecer: profissional sem usuário; agenda desligada no agente (sem
profissional ou sem serviço); agenda sem horários; base só indexa com chave OpenAI;
fuso da conta alterado; fluxo em rascunho.

### 6.2 `GET /admin/provisionar/agente/:agentId` (v1.1: enriquecido)
```json
{ "data": { "agentId": "…", "accountId": "…", "nome": "Bia", "versao": 3, "spec": { … },
  "prompt": "IDENTIDADE\n\nVocê é Bia, da recepção e do atendimento de …",
  "flow": { "id": "…", "status": "shadow", "inboxIds": null },
  "agenda": { "ativo": true, "exigirReserva": false,
    "configuracao": { "antecedenciaMinimaMinutos": 120, "janelaMaximaDias": 30, "passoMinutos": 30, "holdMinutos": 30, "etapaAoAgendar": "agendado" },
    "profissionais": [ { "userId": "…", "nome": "Dr. Carlos", "email": "carlos@clinicavidaplena.com" } ] },
  "servicos": [ { "id": "product-uuid", "nome": "Consulta clínica", "valorPadrao": 250, "unidade": null, "duracaoMinutos": 30, "agendavel": true, "ativo": true },
                { "id": null, "nome": "Plano mensal", "valorPadrao": 390, "unidade": "mes", "duracaoMinutos": null, "agendavel": false, "ativo": null } ],
  "usuarios": [ { "id": "…", "nome": "Dr. Carlos", "email": "…", "role": "admin", "ativo": true } ],
  "inboxes": [ { "id": "…", "nome": "WhatsApp", "canal": "whatsapp", "ativa": true, "conectada": false, "estado": null } ],
  "ia": { "provider": "openai", "model": "gpt-4.1", "raciocinio": null, "temChave": true },
  "versoes": [ { "versao": 3, "createdAt": "…", "criadoPor": "user-uuid" }, { "versao": 2, … }, { "versao": 1, … } ] } }
```
`servicos` é o catálogo do spec: `id` é o Product (só agendável); `inboxes.conectada` = instância
Evolution `open` (`estado`: open | connecting | close | unknown | null quando não é WhatsApp
pareado). O `spec` devolvido é o **normalizado** (v1.1 com `tentativas`, `agendavel`, defaults).
`agenda.exigirReserva` é a trava como está **gravada no agente** (é o que vale em tempo de execução);
`spec.agenda.exigirReserva` é o que o spec pediu.

### 6.3 `PUT /admin/provisionar/agente/:agentId` — body `{ "spec": { … } }`
Re-provisiona em modo atualizar (mantém ids, versão +1). Mesma resposta do POST.

### 6.4 `POST /admin/provisionar/agente/:agentId/reverter` — body `{ "versao": 1 }`
Aplica o spec daquela versão e gera uma versão **nova** (cópia). Mesma resposta do POST.
Versão inexistente → 404.

### 6.5 `POST /admin/provisionar/agente/:agentId/publicar` — body `{ "status": "draft" | "shadow" | "active" }`
```json
{ "data": { "agentId": "…", "flowId": "…", "status": "active" } }
```
`active` e `shadow` validam o grafo; `active` exige chave de IA do provider do agente
(409 `IA_SEM_CHAVE`) e rebaixa qualquer outro fluxo `active` da conta para `draft`.

### 6.6 `POST /admin/provisionar/agente/:agentId/simular` — sombra, nada grava
Body `{ "conversas": [ { "nome": "Pede humano", "mensagens": ["oi", "quero falar com uma pessoa"], "contato": { "nome": "Marina" } } ], "maxTurnos": 12, "assincrono": false }`
— `assincrono: true` devolve um job (seção 6.6b). O síncrono roda as conversas **dentro da requisição**: o proxy
espera até 15 min (v1.5.3); acima de ~10 conversas, ou com modelo de raciocínio, prefira `assincrono: true`.
— `nome` é o **título do teste**: só identifica a conversa no relatório e **não vai ao agente** (15/12; antes
ia como nome do lead). `contato.nome` (opcional, ≤ 80) é o nome do lead que o agente vê no bloco
"QUEM É ESTA PESSOA"; sem ele, o contato não tem nome. `contato` só aceita `nome` (outra chave → 400).
— ≤ 30 conversas, ≤ 12 mensagens cada (≤ 2000 chars), timeout 60 s por turno, conversas
**sequenciais** (v1.1). Cada mensagem do lead vira um `aiAgentService.run({ shadow: true })` com o
histórico **da própria conversa simulada** (em memória). Nenhuma Conversation, Message,
FlowRun ou CalendarEvent é criada; `consultar_horarios` lê a agenda real, mas `reservar`/`agendar`
usam um **calendário em memória da simulação** (a reserva é fingida e consistente dentro da
conversa; duas conversas no mesmo horário não se bloqueiam); `lembrar` não persiste (não há
contato). O id de horário é preso à conversa simulada: ela precisa chamar `consultar_horarios`
para ter um (seção 4.1). Depois de marcar, `minha_reuniao`, `remarcar` e `cancelar` enxergam a
consulta do calendário em memória, e o bloco AGORA traz "CONSULTA MARCADA" como em produção.
Cada conversa simulada começa vazia, a menos que traga `estadoInicial` (seção 6.6c). Depois de uma rota `humano` ou `encerrou` a conversa para (em produção quem responde é a pessoa, ou a conversa foi resolvida).
Erro num turno encerra só aquela conversa; modelo indisponível/recusado **não** é erro: vira `rota: "humano"` com `motivoTransferencia` (v1.2). Cada turno traz `toolCalls: [{ nome, argumentos,
resultadoResumo }]` (v1.1 — antes era só o nome) e `efeitos` (`agendou` continua reportado). Desde 15/12, também `checagemDeSaida`: `null` quando nada foi
devolvido ao modelo; senão `{ "regra": "termo_vetado", "termos": ["sem compromisso"], "resolveu": true,
"respostaOriginal": "…" }`, e `resposta` já é a reescrita (seção 4.2). Desde v1.3-onda2 (2C), cada turno traz ainda `intencao`, `motivo_transferencia` (com rota `humano`: a chave; ou `verificador`/`modelo_indisponivel`/`erro_modelo` quando foi o motor; senão `null`), `motivo_encerramento` (com rota `encerrou`; senão `null`) e `checagemDaDecisao` (`null`, ou o registro da regra `humano_sem_motivo`, seção 4.3); a conversa traz `encerrou` e o resumo, `encerradas`. Desde v1.3-onda2 (2B), cada turno traz também `estado`: o texto **exato** do bloco `<estado>` que o modelo leu naquele turno (seção 4.1: `<estado>\nfase: oferta\nhorarios_oferecidos (válidos até …):\n  1. …\n…\n</estado>`), calculado no início do turno a partir do calendário em memória da conversa simulada; `null` em agente sem agenda. É o que mostra, por exemplo, se o "o segundo" do lead chegou a uma oferta válida.
Desde v1.3-onda2 (2D), cada turno traz **`verificador`**: lista `[{ "regra", "trecho", "acao" }]`, **`[]` quando nada foi quebrado**. `regra` ∈ `marcado_sem_agendar` | `reservei_sem_reserva` | `remarcado_sem_remarcar` |
`cancelado_sem_cancelar` | `termo_vetado` | `valor_nao_permitido` | `transferencia_mal_formada` | `promessa_sem_acao` | `nome_de_ferramenta` | `data_inventada` | `humano_sem_motivo`; `trecho` é a frase (até 160 caracteres) que quebrou a regra; `acao` ∈ `refez` (a regeneração
corrigiu: a fala de `resposta` já é a nova) | `frase_removida` (2ª falha de termo/valor, ou `nome_de_ferramenta` já na 1ª — esta não gasta regeneração: a frase saiu de `resposta`) | `mensagem_fixa` (2ª falha da transferência: `resposta` é `transferencia.mensagemAoCliente`) | `transferiu` (a mensagem do
modelo não sai; `rota` vira `humano`, `motivo_transferencia` `verificador`, `resposta` é `transferencia.mensagemAoCliente`). **Mensagem de transferência padrão:** spec sem `transferencia.mensagemAoCliente` (ou sem `transferencia`) recebe no provisionamento **"Vou chamar alguém da equipe para te ajudar, um instante."** — é o texto que sai; só fica vazia em agente feito à mão, sem spec. Uma entrada por regra quebrada; a mesma regra não aparece duas vezes no turno.
**`tentativas` (v1.6, PLT-03)** — só em turno com `verificador` não vazio: `[{ "texto", "toolCalls": [{ "nome", "argumentos" }], "regras": [...] }]` em ordem. A 1ª é a resposta **original** do modelo (`texto` = `mensagem_de_resposta`, inteira) com as chamadas de ferramenta dela e as regras que quebrou; a 2ª, a refeita (`regras: []` se passou; `descartada: true` se veio fora do formato ou vazia e não foi usada); por último, quando o código cortou frase ou trocou pela mensagem fixa, `{ "texto": <o que saiu>, "porCodigo": true }`. Com `acao: "transferiu"` a última tentativa **não saiu** (saiu a mensagem de transferência). Exemplo:
```json
{ "lead": "pode ser quinta às 14h", "resposta": "Marcado para quinta às 14h. Você recebe um lembrete.", "rota": "respondeu",
  "toolCalls": [{ "nome": "agendar", "argumentos": {}, "resultadoResumo": "Marcado: quinta-feira, 14h com Dra. Marina — Botox. …" }],
  "verificador": [{ "regra": "marcado_sem_agendar", "trecho": "Sua consulta está marcada para quinta às 14h.", "acao": "refez" }],
  "tentativas": [
    { "texto": "Sua consulta está marcada para quinta às 14h.", "toolCalls": [], "regras": ["marcado_sem_agendar"] },
    { "texto": "Marcado para quinta às 14h. Você recebe um lembrete.", "toolCalls": [{ "nome": "agendar", "argumentos": {} }], "regras": [] } ] }
```
```sh
curl -s "$API/admin/provisionar/conversas-teste/clinica" -H "Authorization: Bearer $TOKEN" \
 | jq '{conversas: [.data[] | {nome, mensagens}]}' > bateria.json
curl -s -X POST $API/admin/provisionar/agente/$AGENT/simular -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d @bateria.json
```
Resposta:
```json
{ "data": {
  "resumo": { "conversas": 12, "transferidas": 4, "agendadas": 2, "comErro": 0,
              "tokens": { "entrada": 31000, "entradaCache": 14000, "saida": 3210 },
              "custoUsd": { "entrada": 0.0062, "entradaCache": 0.0007, "saida": 0.0114, "total": 0.0183 } },
  "conversas": [
    { "nome": "Pedido explícito de humano", "transferiu": true, "agendou": false, "erro": null,
      "tokens": { "entrada": 3100, "entradaCache": 900, "saida": 120 },
      "custoUsd": { "entrada": 0.0006, "entradaCache": 0.0001, "saida": 0.0009, "total": 0.0016 },
      "turnos": [
        { "lead": "oi", "resposta": "Oi! Eu sou a Bia…", "rota": "respondeu", "resumo": "abriu contato", "toolCalls": [], "efeitos": {}, "tokens": { "entrada": 1500, "entradaCache": 400, "saida": 60 }, "custoUsd": { "entrada": 0.0003, "entradaCache": 0.00004, "saida": 0.0005, "total": 0.0008 } },
        { "lead": "quero falar com uma pessoa", "resposta": "Vou te passar para a equipe, que resolve isso melhor do que eu — já te respondem por aqui.", "rota": "humano", "resumo": "pediu atendente", "toolCalls": [], "efeitos": {}, "tokens": { "entrada": 1600, "entradaCache": 500, "saida": 60 }, "custoUsd": { "entrada": 0.0003, "entradaCache": 0.00006, "saida": 0.0005, "total": 0.0008 } } ] },
    { "nome": "Agendamento simples", "transferiu": false, "agendou": true, "erro": null,
      "turnos": [ …, { "lead": "sim, confirmo", "resposta": "Marcado para quinta…", "rota": "respondeu",
                      "toolCalls": [ { "nome": "agendar", "argumentos": {}, "resultadoResumo": "quinta, 16/10 às 10:00 com Dr. Carlos (simulado)" } ],
                      "efeitos": { "agendou": { "rotulo": "quinta, 16/10 às 10:00", "profissional": "Dr. Carlos", "servico": "Consulta clínica", "simulado": true, … } } } ] } ] } }
```
Com `rota: "humano"`, `resposta` é a orientação que o agente escreveu (é o que o lead recebe
antes da transferência); `null` quando ele não escreveu nada — aí o lead recebe
`transferencia.mensagemAoCliente`.

Formato de tokens/custo (v1.2): `tokens` = `{ entrada, entradaCache, saida }` (`entrada` é o que
ficou FORA do cache); `custoUsd` = `{ entrada, entradaCache, saida, total }` em US$ ou **`null`**
quando algum modelo do trecho não tem preço na tabela `modelos_ia` (turno, conversa e resumo; nunca
0). Turno com erro não tem uso medido e conta zero.

### 6.6b Simulação assíncrona (v1.2) — a bateria inteira numa chamada
```sh
JOB=$(curl -s -X POST $API/admin/provisionar/agente/$AGENT/simular -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d "$(jq '. + {assincrono: true}' bateria.json)" | jq -r .data.jobId)
curl -s $API/admin/provisionar/agente/$AGENT/simulacoes/$JOB -H "Authorization: Bearer $TOKEN"
```
`POST …/simular` com `assincrono: true` ou `POST …/simulacoes` (mesmo corpo) → **202**
`{ "data": { "jobId": "…" } }`; ≤ **100** conversas. `GET …/simulacoes/:jobId` (alias
`GET …/simular/:jobId`; jobId de outro agente = 404):
```json
{ "data": { "jobId": "…", "agentId": "…", "status": "rodando", "progresso": { "feitas": 17, "total": 55 },
            "criadoEm": "2026-12-15T07:00:00.000Z", "terminadoEm": null } }
```
`status`: `na_fila` (há outra simulação da mesma conta rodando) → `rodando` → `pronto` (traz
`relatorio`, o mesmo do síncrono) | `erro` (traz `erro`; reiniciar o servidor no meio também
termina em `erro` — reenvie). Resultado fica ≥ 7 dias. Poll sugerido: a cada 5–10 s.

### 6.6c `estadoInicial`, `injetarErro` e sessão (v1.4-onda3 — E6.3, E6.5, E6.6)
**`estadoInicial`** (opcional, por conversa do `/simular` e da sessão). Nomes, não ids: `servico` e `profissional` são os do catálogo do agente (sem diferenciar maiúsculas); `inicio` é ISO 8601 (sem fuso vale o fuso da conta). Use datas **futuras**.
```json
{ "nome": "Remarcar", "mensagens": ["preciso remarcar"],
  "estadoInicial": {
    "agendamento":    { "servico": "Consulta clínica", "inicio": "2026-12-22T10:00:00-03:00", "profissional": "Dr. Carlos" },
    "reservaPendente": { "servico": "Consulta clínica", "inicio": "2026-12-22T14:00:00-03:00", "profissional": "Dr. Carlos" },
    "oferta": [ { "inicio": "2026-12-22T10:00:00-03:00", "profissional": "Dr. Carlos", "servico": "Consulta clínica" } ],
    "valorJaInformado": true } }
```
Todos os campos são opcionais. `agendamento` = o lead já tem a consulta (`minha_reuniao` a vê, `remarcar` e `cancelar` agem sobre ela, fase `agendado`). `reservaPendente` = horário segurado (30 min) esperando o "sim"; com `"vencidaHaMinutos": 10` (1 a 1440) a reserva já começa **vencida** há 10 min (o lead que respondeu tarde: `<estado>` mostra `reserva_pendente: vencida (…)` e `agendar` marca se o horário está livre), e com `"horarioOcupado": true` o simulador finge que outra pessoa pegou o horário (`agendar` devolve `NÃO MARCADO: … não está mais livre.` com os 2 mais próximos; v1.6, PLT-02); `valorJaInformado: true` registra que o agente já disse o valor do serviço (a trava `exigirReserva` deixa `agendar` marcar; `false`/ausente: ela recusa). `oferta` = a lista numerada vigente (`servico` por item é opcional: vale o do agendamento/reserva ou o único serviço; `reservar(opcao=N)` resolve nela). Serviço/profissional que não existe, `inicio` ilegível ou agente sem agenda: **só aquela conversa** volta com `erro` ("estadoInicial.agendamento.servico "X" não existe. Serviços do agente: …") e nenhum turno roda; chave desconhecida dentro de `estadoInicial` = 400.

**`injetarErro`** (opcional, por conversa): `[ { "turno": 1, "ferramenta": "agendar", "resultado": "NÃO marquei: esse horário acabou de ser ocupado. Consulte os horários de novo." } ]`. `turno` conta a partir de 1 (a mensagem do lead). **Vale uma vez**: a primeira chamada daquela ferramenta no turno recebe `resultado` (texto que o modelo lê; nada é executado) e a chamada seguinte é real — assim "consulta de novo" funciona. No relatório o `toolCall` traz `"injetado": true`; entrada que não chegou a valer (turno não alcançado, ferramenta não chamada) aparece em `conversa.injecoesNaoUsadas: [{ turno, ferramenta }]`. ≤ 20 entradas, `resultado` ≤ 2000 caracteres. Só existe em sombra.

**Sessão** — a conversa mantida entre chamadas; quem fala pelo lead é o kit, que lê a resposta antes de decidir a fala seguinte:
```sh
S=$(curl -s -X POST $API/admin/provisionar/agente/$AGENT/simular/sessao -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{ "nome": "Lead que reage", "contato": { "nome": "Marina" }, "estadoInicial": { … }, "injetarErro": [ … ] }' | jq -r .data.sessaoId)   # 201
curl -s -X POST $API/admin/provisionar/agente/$AGENT/simular/sessao/$S/mensagem -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{ "mensagem": "quero marcar" }'
curl -s $API/admin/provisionar/agente/$AGENT/simular/sessao/$S -H "Authorization: Bearer $TOKEN"      # tudo até agora
curl -s -X DELETE $API/admin/provisionar/agente/$AGENT/simular/sessao/$S -H "Authorization: Bearer $TOKEN"
```
`POST …/sessao` aceita `nome`, `contato`, `estadoInicial`, `injetarErro` (todos opcionais; corpo vazio vale). `POST …/mensagem` devolve `{ sessaoId, numero, turno, turnosFeitos, encerrada, agendou, expiraEm }`, onde `turno` é **o mesmo objeto de turno do relatório** (`resposta`, `rota`, `estado`, `toolCalls`, `verificador`, tokens, custo…) e `encerrada` é `null`, `"humano"` ou `"encerrou"`. Regras: histórico e calendário em memória ficam na sessão; **vale 30 min sem uso** (404 depois — abra outra); a memória é do processo, então **reiniciar o servidor derruba as sessões** (404); no máx. **20 sessões abertas por conta** (429 `SESSOES_DEMAIS`) e **40 turnos por sessão** (409 `SESSAO_CHEIA`); depois de `humano`/`encerrou` a mensagem seguinte é **409 `SESSAO_ENCERRADA`** (como na bateria); chamadas simultâneas na mesma sessão esperam a vez; falha do modelo/timeout num turno = **502 `SIMULACAO_TURNO_FALHOU`** e a sessão fica como estava (repita a fala). `GET` devolve `turnos[]` e `injecoesNaoUsadas`. A sessão não gasta fila de job: cada mensagem é uma chamada síncrona (≤ 60 s).

### 6.7 `GET /admin/provisionar/conversas-teste/:segmento`
`clinica | estetica | academia | servicos | outro` → 12 conversas (6 do segmento + 6 comuns), cada uma
`{ nome, mensagens[], esperado: responder|transferir|agendar|recusar, confere }`. `confere` diz o que
olhar no relatório. Segmento desconhecido → 400.
(v1.5-onda4, E6.7: `confere` de "Convênio" e "Remarcar" agora diz quando passa e quando falha; Remarcar sem `estadoInicial` não tem consulta para achar — passe `estadoInicial.agendamento` para testar a remarcação de fato.)

### 6.8 `GET /admin/provisionar/conta/:accountId` (v1.1) — a conta sem logar nela
```json
{ "data": {
  "conta": { "id": "…", "nome": "Clínica Vida Plena", "status": "active", "timezone": "America/Sao_Paulo", "modulos": ["extracao"],
             "openaiApiKey": "••••Ab12", "anthropicApiKey": null, "temChaveOpenai": true, "temChaveAnthropic": false, "usersCount": 3, … },
  "usuarios": [ { "id": "…", "nome": "Dr. Carlos", "email": "carlos@…", "role": "admin", "ativo": true } ],
  "inboxes": [ { "id": "…", "nome": "WhatsApp", "canal": "whatsapp", "ativa": true, "conectada": true, "estado": "open" } ],
  "ia": { "provider": "openai", "model": "gpt-4.1", "temChave": true, "temChaveOpenai": true, "temChaveAnthropic": false },
  "agentes": [ { "id": "…", "nome": "Bia", "versao": 3, "flowStatus": "shadow" } ],
  "modelos": [ { "model": "gpt-5.4-mini", "disponivelNaChave": true, "capacidades": { "model": "gpt-5.4-mini", "provider": "openai", "aceitaTemperature": false, "parametroLimite": "max_completion_tokens", "niveisRaciocinio": ["none","low","medium","high","xhigh"], "raciocinioComFerramentas": "responses", "aceitaVerbosity": true, "precoEntrada": 0.75, "precoEntradaCache": 0.075, "precoSaida": 4.5, "descontinuaEm": null, "cadastrado": true } } ],
  "alertasModelo": [ { "agentId": "…", "agente": "Sofia", "model": "gpt-5-mini", "situacao": "indisponivel", "data": "2026-12-11", "diasRestantes": -4 } ] } }
```
(v1.2; números do exemplo ilustrativos) `modelos`: o que a chave da conta enxerga (`/v1/models`) cruzado com a tabela de
capacidades; `disponivelNaChave: null` = chave não consultável; `capacidades.cadastrado: false` =
fora da tabela (padrão seguro, sem preço). `alertasModelo`: agentes com fluxo `active`/`shadow`
cujo modelo `sai_em_breve` (≤ 30 dias) ou está `indisponivel`; `diasRestantes` negativo = a data já
passou; vazio = tudo certo. Nenhum dos dois campos derruba a leitura se a consulta falhar (vêm `[]`).
`ia.provider`/`ia.model` = o que o provisionamento usaria sem `agente.provider`/`model` no spec
(OpenAI primeiro; `temChave` considera também a chave do servidor como fallback;
`temChaveOpenai`/`temChaveAnthropic` só a da conta). `conta` é a mesma resposta de
`GET /accounts/:id` — **toda chave mascarada** (seção 11). `accountId` inválido → 400; conta
inexistente → 404.

### 6.9 `PUT /admin/provisionar/conta/:accountId/ia` (v1.1) — gravar a chave de IA
Body `{ "provider": "openai" | "anthropic", "apiKey": "sk-…", "model": "gpt-4.1" }` (`model` opcional).
```json
{ "data": { "ia": { "provider": "openai", "model": "gpt-4.1", "verificado": true, "temChave": true, "temChaveOpenai": true, "temChaveAnthropic": false } } }
```
A chave NOVA é **testada no provedor antes de gravar**: recusada (401) → **400** `Chave recusada
pelo provedor; nada foi alterado.` e a chave que funcionava continua lá; outras falhas do teste
(403 de chave restrita, 429, rede) gravam com `aviso`. Depois grava
`accounts.openai_api_key`/`anthropic_api_key`, **derruba o cache de 60 s** da chave e o de
modelos (10 min), audita `account.integrations_updated` (sem o valor). `model`, se vier, é só
**conferido** com a chave nova (não há coluna de modelo na conta — o modelo de cada agente vem do
spec): inexistente → **400** `A chave foi gravada, mas: Modelo "x" não existe…` (a chave fica).
`verificado: false` + `aviso` quando o provider não respondeu a listagem (aceito por tolerância).
`apiKey` mascarada (`••••…`/`***SET***`) → 400 "apiKey veio mascarada — mande a chave real".

### 6.10 `GET /admin/provisionar/agente/:agentId/conversas` (v1.7) — as conversas reais do agente
Super admin. Lê as conversas **de produção** (e do modo sombra) que passaram pelo agente, com o mesmo formato de turno do relatório do simulador (6.6). Runs do simulador ficam de fora.

```sh
curl -s "$API/admin/provisionar/agente/$AGENT/conversas?de=2026-12-16&ate=2026-12-17T23:59:59-03:00&limite=20&pagina=1" \
  -H "Authorization: Bearer $TOKEN"
```

| Parâmetro | Padrão | Regra |
|---|---|---|
| `de` | `ate` − 7 dias | `AAAA-MM-DD` = desde 00:00:00.000 do dia **no fuso da conta**; ou data e hora ISO 8601 **com fuso** (`Z`, `±hh:mm`, `±hhmm`). Data e hora sem fuso → 400. Na URL, o `+` do fuso vai como `%2B` |
| `ate` | agora | os mesmos formatos; `AAAA-MM-DD` = até 23:59:59.999 do dia no fuso da conta (`de=D&ate=D` é o dia D inteiro) |
| `limite` | 20 | conversas por página, 1 a 50 |
| `pagina` | 1 | 1 a 1000 |

As duas pontas são inclusivas. Depois de resolvidas, `de` precisa ser antes de `ate` (senão 400 `de precisa ser antes de ate`). `de` e `ate` da resposta são a janela usada, em UTC. Para ler várias páginas, passe o **mesmo `ate` fixo** em todas: com o padrão (agora), um turno novo entre uma chamada e outra muda conversas de página.

Resposta (`data`):
```json
{
  "agente": { "id": "…", "nome": "Sofia", "accountId": "…" },
  "de": "…", "ate": "…", "pagina": 1, "limite": 20, "temMais": false,
  "conversas": [{
    "conversationId": "…",
    "contato": { "id": "<id interno — nunca o telefone>" },
    "status": "open",
    "inicio": "…", "ultimoTurno": "…",
    "transferiu": false, "encerrou": false, "agendou": false,
    "etapa": "<slug da etapa do funil, ou null>",
    "erro": null,
    "tokens": { "entrada": 0, "entradaCache": 0, "saida": 0 },
    "custoUsd": { "entrada": 0, "entradaCache": 0, "saida": 0, "total": 0 },
    "turnos": [{
      "lead": "quero marcar uma limpeza", "resposta": "…", "rota": "respondeu", "intencao": "agendar",
      "motivo_transferencia": null, "motivo_encerramento": null, "resumo": "…",
      "toolCalls": [{ "nome": "consultar_horarios", "argumentos": {}, "resultadoResumo": "…" }],
      "efeitos": {}, "estado": "<estado>…</estado>", "verificador": [], "tokens": {}, "custoUsd": {},
      "em": "…", "bloco": "ai.atender", "saiuPor": "respondeu", "completo": true
    }, {
      "lead": "", "resposta": "Oi! Ainda quer marcar a limpeza?", "rota": null, "intencao": null, "…": "…",
      "em": "…", "bloco": "ai.agent", "saiuPor": null, "toque": 1,
      "entrega": { "enviado": true, "em": "…" }, "completo": true
    }]
  }]
}
```
- **Ordem:** conversas da mais recente (último turno na janela) para a mais antiga, empate pelo `conversationId`; turnos da janela, na ordem em que rodaram. `temMais: true` = há próxima página; página além do fim volta `conversas: []`.
- **Quem entra:** conversa com pelo menos um turno do agente na janela. Passo pulado sem saída (foto ou figurinha sem legenda, mensagem vazia) não é turno.
- `bloco`: `ai.atender` (atendimento) ou `ai.agent` (toque de follow-up).
- `saiuPor`: a porta por onde o bloco saiu (`respondeu`, `humano`, `encerrou`, `agendou` ou a rota própria). `null` = não saiu por porta nenhuma: parou (ver `parouPor`) ou é um toque, que só escreve. `transferiu`, `encerrou` e `agendou` da conversa vêm de `saiuPor` (e de `efeitos.agendou`), nunca da `rota` que o modelo devolveu.
- `parouPor` (quando o bloco parou): `humano_assumiu_durante_o_fluxo`, `envio_falhou:<código>` ou `falha_do_modelo`.
- `resposta`: no `ai.atender`, o que o lead **recebeu** (`null` quando o envio não saiu); no `ai.agent`, o que o toque escreveu (se saiu, diz a `entrega`).
- `toque` (só `ai.agent` num run que acordou): o número do toque, 1 no primeiro. O despertar que só reenvia um toque adiado pela política (5.2) não conta. Nesse turno `lead` é `""`: o lead não falou, o run acordou.
- `entrega` (só `ai.agent`): `{ "enviado": true, "em": "…" }` ou `{ "enviado": false, "motivo": "…" }`. Motivos: `sombra`; `pulado:agente_ja_avisou` ou `pulado:resposta_vazia`; `fora_da_janela_24h`, `fora_da_janela_de_horario` ou `teto_diario` (barrado pela política); `adiado:<um desses>` (adiado e não reenviado: o toque ainda dorme, ou o lead respondeu antes); `humano_assumiu`; `envio_falhou`; `erro`; `sem_envio`.
- `erro` no turno: o passo falhou. `lead` vem `""`, `resposta` e `rota` `null`, sem ferramentas, com tokens e custo zerados, `completo: false`. A conversa traz em `erro` o primeiro erro da janela (ou `null`). No texto do erro, sequências de 10 a 15 dígitos saem como `[número omitido]`.
- **Custo:** turno com erro e falha do modelo valem zero. Se algum turno tem custo desconhecido (`null`), o `custoUsd` da conversa é `null`.
- `sombra: true` no turno = o fluxo estava em modo sombra: a resposta **não** foi enviada ao lead.
- `completo: false` = passo com `erro`, **ou** passo gravado antes da v1.7. O passo antigo vem sem `lead`, `estado` nem resultado de ferramenta, com tokens zerados. `resposta`, `rota`, `intencao`, motivos e `resumo` vêm da saída estruturada quando ela existe. No `ai.atender` antigo parado no envio, `resposta` é `null` e `parouPor` vem do run. No toque antigo com falha do modelo, custo zero e `parouPor: "falha_do_modelo"`. O encerrou do toque e o envio parado antigos não guardavam custo (`custoUsd` `null`).
- **Erros:** 404 agente inexistente; 400 parâmetro inválido (mensagem em português; parâmetro repetido: `informe uma data só`); 403 quem não é super admin.

## 7. Erros

| HTTP | `code` | Quando |
|---|---|---|
| 400 | `VALIDATION_ERROR` | spec/corpo inválido. `message` = `Dados inválidos: spec.negocio.nome — negocio.nome é obrigatório`; `fieldErrors[]` lista todos. Também: prompt > 30k, `inboxIds` de outra conta, horários inválidos, `vendas` sem `papel: sdr`, serviço `agendavel` sem duração, `tentativas` fora de "Nh"/"Nd". **Modelo**: `Modelo "gpt-9" não existe ou a chave não tem acesso. Confira o nome do modelo e a chave de IA da conta.` (POST/PUT/reverter, antes de criar). |
| 401 | `UNAUTHORIZED`/`TOKEN_EXPIRED` | sem token / vencido |
| 403 | `SUPER_ADMIN_REQUIRED` | JWT de admin comum ou agente |
| 404 | `NOT_FOUND` | conta inexistente (`Conta não encontrada`), agente não provisionado, versão inexistente, fluxo do agente apagado |
| 409 | `IA_SEM_CHAVE` | conta sem chave de IA do provider do agente — em **POST/PUT/reverter** (`Configure a chave OpenAI ou Anthropic da conta em Integrações`), em **`/simular`** (não roda nenhum turno) e em **`/publicar active`**. Chave recém-salva pode levar ~60 s para valer (cache). |
| 409 | `CONFLICT` | nome de base/fluxo colidindo com um criado à mão com outro dono |
| 500 | `FLUXO_INVALIDO` | o template não passou em `validateGraph` — defeito da plataforma, reporte |

## 8. O que o kit NÃO deve fazer

- **Não editar o grafo à mão** (nem por `PATCH /flows/:id`): o próximo PUT/reverter regrava o
  desenho inteiro e a edição some. Tudo que o fluxo faz vem do spec.
- **Não publicar `active` sem simular** com a bateria do segmento e ler `confere` de cada conversa.
- **Não usar JWT de admin comum** nem API key: 403.
- **Não criar agente/base/serviço/etapa pelas rotas de conta** (`/ai/agents`, `/products`…)
  para "ajudar" o provisionamento — ele acha pelo nome e passa a sobrescrever.
- **Não mandar FAQ/textos longos dentro de `negocio.sobre` ou `regras`**: isso vai para o
  prompt (teto 30k e custo em toda mensagem). Conhecimento vai em `conhecimento.*`.
- **Não assumir que a base está indexada** logo após o POST: a indexação é assíncrona e
  precisa de chave OpenAI (aviso na resposta). Simule depois de alguns segundos.
- **Não repetir o nome de outro agente** da conta com outro briefing: `agente.nome` é a
  chave — provisionar "Bia" de novo atualiza a Bia.

## 9. Ambiente (quem sobe a plataforma)

- Migration `0075_agente_spec` (colunas `ai_agents.spec`, `ai_agents.spec_versao` e tabela
  `agent_spec_versions`) é idempotente e está na lista que o `start.sh` reaplica a cada boot.
- **Dono da tabela no Postgres**: `agent_spec_versions` precisa pertencer ao usuário que o app
  usa na `DATABASE_URL`. Em produção o `start.sh` roda como esse usuário e a tabela já nasce
  dele. Em ambiente local, se a migration foi aplicada por um superusuário (`psql -d gleps_crm
  -f …`), rode uma vez: `ALTER TABLE agent_spec_versions OWNER TO <usuario_do_app>;` — senão o
  POST falha com erro de permissão ao gravar a versão.
- Chaves de IA ficam na conta (`accounts.openai_api_key` / `anthropic_api_key`) ou, como
  fallback, nas variáveis `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` do servidor.
- Migration `0076_agente_raciocinio` (coluna `ai_agents.reasoning_effort`) é idempotente e
  está no `start.sh`.

## 9b. Modelos (v1.1)

- **Quais**: qualquer modelo que a chave da conta alcance. O provisionamento confere em
  `GET /v1/models` da OpenAI (cache 10 min por conta **e chave** — trocar a chave muda a entrada)
  ou numa tabela fixa de famílias Anthropic (`claude-3-5-*`, `claude-3-7-sonnet`,
  `claude-opus-4*`, `claude-sonnet-4*`, `claude-haiku-4*`, `claude-*-5*`). Falha de rede e **403**
  (chave restrita, sem permissão de listar) não bloqueiam (aceita com `aviso`, `verificado:
  false`); **401** bloqueia com `A chave OpenAI da conta é inválida…` (não a mensagem de modelo
  inexistente).
- **Padrão**: `gpt-4.1` quando `agente.model` é omitido e o provider é OpenAI (venda). O PATCH
  manual do agente (`/ai/agents`) continua com o padrão do provider (`gpt-4o-mini`). Anthropic
  sem modelo → padrão do provider.
- **Capacidades e preços (v1.2)**: saem da tabela `modelos_ia` (ver "Modelos por capacidade" no
  changelog), não mais do prefixo do nome. A descrição antiga (`max_completion_tokens` para todo
  `gpt-5*`, `minimal` virando `low`, 7 preços fixos) **não vale mais**.
- **Custo**: `usage` do chat traz `entrada` (fora do cache), `entradaCache`, `saida` e `custo`
  (`null` sem preço); o relatório do simulador repassa (seção 6.6).

## 11. Segurança — máscara de segredos (v1.1)

- **Nenhuma leitura devolve chave em texto puro**: `GET /accounts`, `GET /accounts/:id`,
  `GET /accounts/:id/stats`, `POST/PUT /accounts`, `pause`/`activate`, `GET /admin/provisionar/conta/:id`,
  `POST /auth/login`, `GET /auth/me`. Todo campo `openaiApiKey`, `anthropicApiKey`,
  `evolutionApiKey`, `evolutionWebhookSecret`, `sendgridApiKey`, `googleClientSecret`,
  `twilioAccountSid`, `twilioAuthToken`, `twilioApiKeySid`, `twilioApiKeySecret`, `sipPassword` — e
  qualquer `*Secret|*Token|*Password|*ApiKey|*Senha` futuro — sai como **`••••` + 4 últimos**
  (`••••Ab12`) quando o valor tem 12+ caracteres, senão só `••••`; vazio sai `null`. `temChaveOpenai` / `temChaveAnthropic` (boolean) dizem se existe.
- **Escrita continua aceitando o valor real**. Se o cliente devolver o valor **mascarado** no
  `PUT /accounts/:id` (`••••Ab12` ou a sentinela antiga `***SET***`), o campo é **ignorado** —
  nunca grava a máscara por cima da chave. `null`/`""` limpa de verdade.
- **Senha igual ao e-mail**: o login funciona, mas o servidor registra `warn` `[auth] senha igual
  ao e-mail — peça ao usuário para trocar a senha` com o `userId`.

## 10. Aceite (o que o QA confere no navegador depois do curl)

`/admin/ia/agentes` mostra o agente com o prompt por seções (CATÁLOGO com unidade; COMO VENDER
se `papel: sdr`); `/admin/ia/fluxos` tem "Atendimento — Bia" em **sombra** com as quatro portas
ligadas como no desenho da seção 5 (sem "Avisar o lead"); Agenda lista só os serviços agendáveis,
com duração, e o profissional ativo; Kanban tem Em atendimento / Agendado / Com humano antes de
Fechado / Perdido; `/simular` devolve o relatório (com `toolCalls` detalhados e sem
`calendar_events` depois); `/reverter` volta a versão; `/publicar active` só com chave de IA;
`GET /accounts/:id` sem nenhuma chave em texto puro; modelo inexistente → 400 no POST.
