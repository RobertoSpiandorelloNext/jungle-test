import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HistogramEstimate } from './prometheus';
import type { LoadResult } from './result';
import type { LatencySummary } from './stats';

/*
 * Renders load/results/latest.md from the newest result of every profile found
 * in load/results/*.json. The report is written in Brazilian Portuguese, like the
 * project documentation that links to it; numbers use the pt-BR format.
 */

const DEFAULT_PROFILE = 'default';

export function writeLatestReport(resultsDir: string): string {
  const results = latestResults(resultsDir);
  const path = join(resultsDir, 'latest.md');
  writeFileSync(path, renderReport(results), 'utf8');
  return path;
}

/** Newest result of each profile, the default profile first. */
export function latestResults(resultsDir: string): LoadResult[] {
  if (!existsSync(resultsDir)) return [];
  const newest = new Map<string, LoadResult>();
  for (const file of readdirSync(resultsDir)) {
    if (!file.endsWith('.json')) continue;
    let result: LoadResult;
    try {
      result = JSON.parse(readFileSync(join(resultsDir, file), 'utf8')) as LoadResult;
    } catch {
      continue;
    }
    if (result.schemaVersion !== 1) continue;
    const current = newest.get(result.profile);
    if (current === undefined || current.startedAt < result.startedAt) newest.set(result.profile, result);
  }
  return [...newest.values()].sort((a, b) =>
    a.profile === DEFAULT_PROFILE ? -1 : b.profile === DEFAULT_PROFILE ? 1 : a.profile.localeCompare(b.profile),
  );
}

// ---- formatting -----------------------------------------------------------------------------

const decimal1 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const decimal2 = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 });
const integer = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });

const n = (value: number | undefined): string => (value === undefined ? '—' : integer.format(value));
const d1 = (value: number | undefined): string => (value === undefined ? '—' : decimal1.format(value));
const ms = (value: number | undefined): string => (value === undefined ? '—' : `${decimal1.format(value)} ms`);
const pct = (value: number | undefined): string => (value === undefined ? '—' : `${decimal2.format(value * 100)} %`);
const seconds = (value: number | undefined): string => (value === undefined ? '—' : `${decimal1.format(value)} s`);
const code = (value: string): string => `\`${value}\``;

function latencyTriple(summary: LatencySummary | undefined): string {
  if (summary === undefined || summary.count === 0) return '—';
  return `${d1(summary.p50)} / ${d1(summary.p95)} / ${d1(summary.p99)} ms`;
}

function table(headers: readonly string[], rows: ReadonlyArray<readonly string[]>, align?: readonly ('l' | 'r')[]): string {
  const separator = headers.map((_, index) => ((align?.[index] ?? (index === 0 ? 'l' : 'r')) === 'r' ? '---:' : '---'));
  return [
    `| ${headers.join(' | ')} |`,
    `| ${separator.join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
  ].join('\n');
}

function latencyRow(label: string, summary: LatencySummary | undefined): string[] {
  if (summary === undefined || summary.count === 0) return [label, '0', '—', '—', '—', '—', '—'];
  return [label, n(summary.count), d1(summary.p50), d1(summary.p90), d1(summary.p95), d1(summary.p99), d1(summary.max)];
}

const LATENCY_HEADERS = ['', 'n', 'p50', 'p90', 'p95', 'p99', 'máx'] as const;

function histogramRow(label: string, estimate: HistogramEstimate): string[] {
  return [label, n(estimate.count), d1(estimate.meanMs), d1(estimate.p50Ms), d1(estimate.p95Ms), d1(estimate.p99Ms)];
}

function total(values: Readonly<Record<string, number>>): number {
  return Object.values(values).reduce((sum, value) => sum + value, 0);
}

function listOrNone(values: Readonly<Record<string, number>>): string {
  const entries = Object.entries(values).filter(([, value]) => value !== 0);
  if (entries.length === 0) return 'nenhum';
  return entries.map(([key, value]) => `${code(key.replace(/[a-z]+=/g, ''))}: ${n(value)}`).join(', ');
}

function when(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}

// ---- report ---------------------------------------------------------------------------------

export function renderReport(results: readonly LoadResult[]): string {
  const parts: string[] = [
    '# Teste de carga — resultados',
    '',
    'Relatório gerado por `bun run test:load` ([load/load-test.ts](../load-test.ts)). Cada execução grava um JSON ' +
      'completo em `load/results/` (fora do git) e reescreve este arquivo com a execução mais recente de cada perfil.',
    '',
  ];
  if (results.length === 0) {
    parts.push('Nenhum resultado encontrado.');
    return `${parts.join('\n')}\n`;
  }
  parts.push('## Resumo', '', summaryTable(results), '');
  parts.push(
    '"Veredito" é só correção: reconciliação de todas as carteiras, ledger consistente, nenhuma operação duplicada, ' +
      'perdida ou pendente, DLQ vazia e replays idênticos ao resultado original. Ele não depende dos números de desempenho.',
    '',
  );
  const comparison = contentionComparison(results);
  if (comparison !== undefined) parts.push(comparison, '');
  for (const result of results) parts.push(profileSection(result), '');
  parts.push(limitations(results[0]), '', reproduction());
  return `${parts.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}

function summaryTable(results: readonly LoadResult[]): string {
  const rows: Array<[string, (result: LoadResult) => string]> = [
    ['Veredito (correção)', (r) => (r.verdict === 'PASS' ? '**PASS**' : `**FAIL** (${r.problems.join('; ')})`)],
    ['Execução', (r) => when(r.startedAt)],
    [
      'Carga',
      (r) =>
        `${r.config.concurrency} workers, ${r.config.targetRps === undefined ? 'malha fechada' : `${n(r.config.targetRps)} req/s`}, ` +
        `${d1(r.phases.steadyS)} s`,
    ],
    [
      'Carteiras quentes',
      (r) => `${r.config.hotWallets} de ${r.config.wallets}, com ${n(r.config.hotShare * 100)} % das operações`,
    ],
    ['Throughput HTTP', (r) => `${d1(r.client.httpRps)} req/s`],
    ['Operações de negócio (HTTP + SQS)', (r) => `${d1(r.client.operationsPerS)} op/s`],
    ['Novas transações gravadas (servidor)', (r) => `${d1(r.server.newTransactionsPerS)} /s`],
    ['Latência HTTP p50 / p95 / p99', (r) => latencyTriple(r.client.latency.http)],
    ['Latência HTTP máxima', (r) => ms(r.client.latency.http.max)],
    ['Latência HTTP p95 carteiras quentes / frias', (r) => `${ms(r.client.latency.hot.p95)} / ${ms(r.client.latency.cold.p95)}`],
    ['Taxa de erro (5xx, timeouts, falhas de envio)', (r) => pct(r.client.errorRate)],
    ['Rejeições de negócio (422, esperadas)', (r) => pct(r.client.businessRejectionRate)],
    ['Aceites pendentes (202, referência ainda ausente)', (r) => pct(r.client.pendingRate)],
    ['Conflitos de concorrência (lock timeout, deadlock, versão)', (r) => n(total(r.server.lockConflicts))],
    ['Sessões esperando lock de linha (média / máx)', (r) => `${d1(r.database?.lockWaiters.mean)} / ${n(r.database?.lockWaiters.max)}`],
    ['Violações de idempotência', (r) => n(r.client.idempotencyViolations)],
    ['SQS fim a fim p50 / p95 / p99', (r) => (r.sqs.enabled ? latencyTriple(r.sqs.endToEnd) : '—')],
    [
      'Eventos de integração criados',
      (r) => (r.outbox.events === undefined ? '—' : `${d1(r.outbox.events / Math.max(r.phases.steadyS, 0.001))} /s`),
    ],
    ['Outbox: atraso de publicação p50 / p95 / p99', (r) => latencyTriple(r.outbox.publishDelay)],
    ['Outbox: backlog máximo / lag máximo', (r) => `${n(r.outbox.maxBacklog)} eventos / ${ms(r.outbox.maxLagMs)}`],
    [
      'Emulador SQS sozinho (calibração): fila vazia / fila cheia',
      (r) =>
        r.emulator === undefined || r.emulator.rounds.length === 0
          ? '—'
          : r.emulator.rounds.map((round) => `${n(round.messagesPerS)} msg/s (${n(round.depthBefore)} na fila)`).join(' / '),
    ],
    [
      'Drenagem após a carga: fila de apostas / outbox / total',
      (r) => `${seconds(r.drain.wagerQueueEmptyS)} / ${seconds(r.drain.outboxEmptyS)} / ${seconds(r.drain.totalS)}`,
    ],
    [
      'Reconciliação',
      (r) => `${n(r.consistency.reconciliations.consistent)}/${n(r.consistency.reconciliations.total)} consistentes`,
    ],
  ];
  return table(
    ['Métrica', ...results.map((result) => code(result.profile))],
    rows.map(([label, value]) => [label, ...results.map(value)]),
  );
}

function contentionComparison(results: readonly LoadResult[]): string | undefined {
  const sections = [hotWalletComparison(results), pacedComparison(results)].filter(
    (section): section is string => section !== undefined,
  );
  return sections.length === 0 ? undefined : sections.join('\n\n');
}

function pacedComparison(results: readonly LoadResult[]): string | undefined {
  const base = results.find((result) => result.profile === DEFAULT_PROFILE);
  const paced = results.filter((result) => result.config.targetRps !== undefined);
  if (base === undefined || paced.length === 0) return undefined;
  const lines = ['### Carga moderada (ritmo fixo) contra saturação', ''];
  for (const run of paced) {
    const share = (run.client.operationsPerS / Math.max(base.client.operationsPerS, 0.001)) * 100;
    lines.push(
      `- ${code(run.profile)}: ${n(run.config.targetRps)} req/s agendadas (${d1(run.client.operationsPerS)} op/s, ~${n(share)} % ` +
        `do throughput de ${code(base.profile)}). Latência HTTP p50 / p95 / p99: ${latencyTriple(run.client.latency.http)}, ` +
        `contra ${latencyTriple(base.client.latency.http)} saturado; atraso de publicação da outbox p50 / p99: ` +
        `${ms(run.outbox.publishDelay?.p50)} / ${ms(run.outbox.publishDelay?.p99)}; SQS fim a fim p50 / p99: ` +
        `${ms(run.sqs.endToEnd.p50)} / ${ms(run.sqs.endToEnd.p99)}; drenagem ${seconds(run.drain.totalS)}.`,
    );
  }
  lines.push(
    '- Abaixo da saturação a latência é o custo real de uma operação (as idas e voltas ao banco dentro da transação), sem a ' +
      'fila dos workers; o mesmo vale para a outbox, que volta a ser dominada pelo intervalo de polling quando o emulador acompanha.',
  );
  return lines.join('\n');
}

function hotWalletComparison(results: readonly LoadResult[]): string | undefined {
  const base = results.find((result) => result.profile === DEFAULT_PROFILE);
  const others = results.filter((result) => result !== base && result.config.hotShare > (base?.config.hotShare ?? 1));
  if (base === undefined || others.length === 0) return undefined;
  const lines = ['### Efeito da contenção em carteiras quentes', ''];
  for (const other of others) {
    const perWalletBase = base.config.hotShare / Math.max(base.config.hotWallets, 1);
    const perWalletOther = other.config.hotShare / Math.max(other.config.hotWallets, 1);
    lines.push(
      `- ${code(other.profile)} concentra ${n(perWalletOther * 100)} % das operações em cada carteira quente ` +
        `(contra ${d1(perWalletBase * 100)} % em ${code(base.profile)}). Throughput HTTP: ${d1(other.client.httpRps)} req/s ` +
        `contra ${d1(base.client.httpRps)} req/s; p95 HTTP: ${ms(other.client.latency.http.p95)} contra ` +
        `${ms(base.client.latency.http.p95)}; p95 das carteiras quentes: ${ms(other.client.latency.hot.p95)} contra ` +
        `${ms(base.client.latency.hot.p95)}; sessões esperando lock (média): ${d1(other.database?.lockWaiters.mean)} contra ` +
        `${d1(base.database?.lockWaiters.mean)}; conflitos de concorrência: ${n(total(other.server.lockConflicts))} contra ` +
        `${n(total(base.server.lockConflicts))}; erros: ${pct(other.client.errorRate)} contra ${pct(base.client.errorRate)}.`,
    );
  }
  lines.push(
    '- A serialização por carteira é o comportamento esperado do desenho (lock da linha da wallet): a correção não muda ' +
      'com a contenção, só a latência das operações da carteira disputada e o que elas ocupam de pool e de event loop.',
  );
  return lines.join('\n');
}

function profileSection(result: LoadResult): string {
  const parts = [
    `## Perfil ${code(result.profile)}`,
    '',
    `Comando: ${code(result.command)} · início ${when(result.startedAt)} · veredito **${result.verdict}**` +
      (result.problems.length > 0 ? ` — ${result.problems.join('; ')}` : ''),
    '',
    '### Ambiente',
    '',
    environmentTable(result),
    '',
    '### Metodologia',
    '',
    methodology(result),
    '',
    '### Resultados',
    '',
    throughputSection(result),
    '',
    latencySection(result),
    '',
    statusSection(result),
    '',
    sqsSection(result),
    '',
    outboxSection(result),
    '',
    concurrencySection(result),
    '',
    serverSection(result),
    '',
    resourcesSection(result),
    '',
    consistencySection(result),
    '',
    timelineSection(result),
    '',
    '### Observações desta execução',
    '',
    observations(result),
  ];
  return parts.join('\n');
}

function environmentTable(result: LoadResult): string {
  const { environment: env, config } = result;
  const pg = env.postgres;
  const settings =
    pg === undefined ? '' : ` (${Object.entries(pg.settings).map(([key, value]) => `${key}=${value}`).join(', ')})`;
  const sqsContainer = env.containers.find((container) => container.role === 'sqs');
  const pgContainer = env.containers.find((container) => container.role === 'postgres');
  const docker = env.docker;
  const instanceEnv = config.instanceEnv;
  const rows: string[][] = [
    ['Sistema operacional', env.os],
    ['CPU', `${env.cpuModel} — ${env.logicalCpus} CPUs lógicas`],
    ['Memória', `${d1(env.memoryGiB)} GiB`],
    ['Bun', env.bun],
    ['PostgreSQL', pg === undefined ? 'não medido (sem acesso ao banco)' : `${pg.version}${settings}`],
    [
      'SQS',
      env.ministack === undefined
        ? 'endpoint sem `/_ministack/health`'
        : `MiniStack ${env.ministack.version ?? '?'} (edição ${env.ministack.edition ?? '?'})` +
          (sqsContainer === undefined ? '' : `, imagem ${code(sqsContainer.image)}`),
    ],
    [
      'Docker',
      docker === undefined
        ? 'não disponível'
        : `${docker.operatingSystem ?? '?'}, ${docker.cpus ?? '?'} vCPUs, ${d1(docker.memoryGiB)} GiB, kernel ${docker.kernel ?? '?'}, engine ${docker.engine ?? '?'}` +
          (pgContainer === undefined ? '' : `; PostgreSQL em ${code(pgContainer.image)}`),
    ],
  ];
  if (result.mode === 'spawned') {
    rows.push(
      [
        'Instâncias',
        `${config.instances} processos ${code('bun run src/main.ts')} com todos os papéis (API, consumidor SQS, relé da outbox, ` +
          `worker de referências pendentes), NODE_ENV=${instanceEnv['NODE_ENV'] ?? '?'}, LOG_LEVEL=${instanceEnv['LOG_LEVEL'] ?? '?'} (logs em arquivo)`,
      ],
      [
        'Pool de conexões',
        `DB_POOL_MAX=${instanceEnv['DB_POOL_MAX'] ?? '?'} por instância; lock_timeout ${instanceEnv['DB_LOCK_TIMEOUT_MS'] ?? '?'} ms`,
      ],
      [
        'Consumidor SQS',
        `${instanceEnv['SQS_CONSUMER_CONCURRENCY'] ?? '8'} grupos em paralelo por instância, lotes de 10, long poll 1 s, visibilidade 30 s`,
      ],
      [
        'Outbox',
        `lote ${instanceEnv['OUTBOX_BATCH_SIZE'] ?? '?'}, intervalo ${instanceEnv['OUTBOX_POLL_INTERVAL_MS'] ?? '?'} ms (novo lote imediato quando o anterior veio cheio), relé em todas as instâncias`,
      ],
    );
  } else {
    rows.push(['Alvo', `stack já em execução: ${config.targetUrls?.join(', ') ?? '?'}`]);
  }
  rows.push([
    'Gerador de carga',
    `1 processo Bun na mesma máquina; ${result.phases.instancesStartS === undefined ? '' : `instâncias prontas em ${seconds(result.phases.instancesStartS)}; `}` +
      `${n(result.setup.wallets)} carteiras abertas em ${seconds(result.phases.walletSetupS)}`,
  ]);
  return table(['Item', 'Valor'], rows, ['l', 'l']);
}

function methodology(result: LoadResult): string {
  const { config, client } = result;
  const weights = Object.entries(config.mix);
  const weightTotal = weights.reduce((sum, [, weight]) => sum + weight, 0);
  const requested = client.requestedActions;
  const requestedTotal = total(requested);
  const sent = client.sentByLabel;
  const mixRows = weights.map(([action, weight]) => {
    const sentCount =
      action === 'DUPLICATE'
        ? Object.entries(sent)
            .filter(([key]) => key.startsWith('REPLAY/') || key.startsWith('CONCURRENT_DUPLICATE/'))
            .reduce((sum, [, value]) => sum + value, 0)
        : Object.entries(sent)
            .filter(([key]) => key.startsWith(`${action}/`))
            .reduce((sum, [, value]) => sum + value, 0);
    return [
      action,
      pct(weight / weightTotal),
      pct((requested[action] ?? 0) / Math.max(requestedTotal, 1)),
      n(sentCount),
    ];
  });
  const lowBalance = result.setup.lowBalanceWallets;
  return [
    `- **Fases**: setup (abertura de ${n(result.setup.wallets)} carteiras pela API: ${n(result.setup.hotWallets)} quentes, ` +
      `${n(lowBalance)} com saldo baixo de ${config.lowInitialBalance} BRL e as demais com ${config.initialBalance} BRL), ` +
      `aquecimento de ${d1(config.warmupS)} s (descartado), carga estável de ${d1(result.phases.steadyS)} s (medida), ` +
      'drenagem (até a fila de apostas esvaziar, nada ficar pendente e todo evento da outbox ser publicado e entregue) e verificações.',
    `- **Modelo de carga**: ${config.concurrency} workers em ` +
      (config.targetRps === undefined
        ? 'malha fechada: cada worker envia a próxima operação assim que recebe a resposta, sem pausa. Mede o throughput ' +
          'sustentado nessa concorrência; as latências incluem a fila que se forma com o sistema saturado e não têm correção ' +
          'de *coordinated omission* (`TARGET_RPS` ativa ritmo fixo, com latência contada a partir do horário agendado).'
        : `ritmo fixo de ${n(config.targetRps)} req/s no total; a latência é contada a partir do horário agendado de cada envio ` +
          '(atrasos do próprio sistema entram na medida).'),
    `- **Carteiras quentes**: ${n(config.hotShare * 100)} % das operações vão para ${n(config.hotWallets)} carteira(s), ` +
      'disputando o lock da linha da wallet entre as instâncias; o resto se espalha uniformemente pelas demais.',
    `- **Canais**: ${n(config.sqsShare * 100)} % das operações novas vão pela fila SQS FIFO (MessageGroupId = walletId); ` +
      'as demais por HTTP, em round-robin entre as instâncias (como um balanceador). O worker espera a resposta HTTP, mas ' +
      `publica no SQS sem bloquear (no máximo ${n(config.concurrency)} envios em voo), como um produtor assíncrono: assim a ` +
      'lentidão do broker não reduz a concorrência HTTP.',
    '- **Rodadas realistas**: um BET abre a rodada; WIN (0,5x a 4x a aposta), LOSS (0,00), REFUND e ROLLBACK (mesmo valor) ' +
      'liquidam uma rodada aberta da mesma carteira, com a referência e o roundId corretos; 30 % dos ROLLBACKs revertem um WIN. ' +
      'Uma liquidação pode chegar antes do BET que ela referencia (BET ainda na fila SQS): ela é aceita como ' +
      '`PENDING_REFERENCE` (202) e resolvida pelo worker — o caso de entrega fora de ordem do desafio. ' +
      `Quando não há rodada aberta, a liquidação vira um BET (${n(client.fallbacks)} vezes nesta execução).`,
    '- **Duplicatas**: replays tardios de operações concluídas (mesma chave e payload) por HTTP, por SQS com o mesmo ' +
      '`messageId` (deduplicado pela inbox) e por SQS com `messageId` novo (deduplicado pela chave de idempotência), e pares ' +
      'simultâneos (o mesmo BET enviado ao mesmo tempo para duas instâncias). Replays HTTP de respostas conhecidas são ' +
      'conferidos na hora: mesma transação, `idempotentReplay: true` e, para resultados terminais, mesmo status, ' +
      '`failureCode` e saldo observado.',
    '',
    table(['Ação', 'Peso configurado', 'Sorteado', 'Requisições na janela'], mixRows),
    '',
    '- **Como cada número é medido**:',
    '  - latência HTTP: no gerador, do envio até a leitura completa do corpo da resposta;',
    '  - SQS fim a fim: do `SendMessage` até o `created_at` da transação, gravado quando o processamento obtém o lock da ' +
      'carteira (o commit vem alguns milissegundos depois); os dois relógios são o do host, porque as instâncias rodam nele;',
    '  - outbox: `published_at − occurred_at` de cada evento criado na janela (direto no PostgreSQL); backlog e idade do ' +
      'evento mais antigo não publicado amostrados a cada 1 s; gauge `wallet_outbox_lag_seconds` raspado das instâncias;',
    '  - entrega de eventos: um consumidor downstream no gerador drena a fila de eventos e mede recebimento − `occurredAt`;',
    '  - servidor: `/metrics` de cada instância no início e no fim da janela (deltas dos contadores e histogramas);',
    '  - PostgreSQL: `pg_stat_database` (commits, deadlocks) e `pg_stat_activity` a cada 250 ms (estado e espera das sessões das instâncias);',
    '  - recursos: `docker stats` dos contêineres, CPU do host (`os.cpus()`) e CPU do processo gerador.',
    '- **Verificações de correção ao final**: `POST /wallets/:id/reconciliation` de todas as carteiras, ' +
      '`assertLedgerConsistency` (SQL direto: saldo = créditos − débitos = último `balance_after`, cadeia contínua), toda ' +
      'transação `PROCESSED` que move saldo tem exatamente um lançamento e nenhuma outra tem, nenhuma `FAILED` ou pendente, ' +
      'toda operação entregue foi gravada uma única vez e com o mesmo `transactionId` respondido, DLQ vazia.',
  ].join('\n');
}

function throughputSection(result: LoadResult): string {
  const { client, server, database } = result;
  return [
    '#### Throughput',
    '',
    table(
      ['', 'Valor'],
      [
        ['Requisições HTTP na janela', `${n(client.httpRequests)} (${d1(client.httpRps)} req/s)`],
        ['Respostas HTTP por segundo (mín / média / máx)', `${n(client.perSecond.min)} / ${d1(client.perSecond.mean)} / ${n(client.perSecond.max)}`],
        ['Mensagens SQS enviadas', `${n(client.sqsSends)} (${d1(client.sqsSendsPerS)} msg/s)`],
        ['Operações originais (sem replays)', `${n(client.operations)} (${d1(client.operationsPerS)} op/s)`],
        ['Novas transações gravadas (contador do servidor)', `${d1(server.newTransactionsPerS)} /s`],
        ['Commits no PostgreSQL', database === undefined ? '—' : `${d1(database.commitsPerS)} /s`],
      ],
    ),
  ].join('\n');
}

function latencySection(result: LoadResult): string {
  const { latency } = result.client;
  const labelRows = Object.entries(latency.byLabel).map(([label, summary]) => latencyRow(label, summary));
  const targetRows = Object.entries(latency.byTarget).map(([target, summary]) => latencyRow(target, summary));
  return [
    '#### Latência HTTP (ms, medida no gerador)',
    '',
    table(
      [...LATENCY_HEADERS],
      [
        latencyRow('**todas**', latency.http),
        latencyRow('respostas 200/202/422', latency.definitive),
        latencyRow('carteiras quentes', latency.hot),
        latencyRow('carteiras frias', latency.cold),
        ...labelRows,
        ...targetRows,
      ],
    ),
    '',
    '`REPLAY` = reenvio de operação já respondida; `CONCURRENT_DUPLICATE` = a cópia simultânea de um BET (a outra cópia conta como BET).',
  ].join('\n');
}

const STATUS_MEANING: Readonly<Record<string, string>> = {
  '200': 'PROCESSED (aplicada, ou replay)',
  '202': 'PENDING_REFERENCE (aceita; referência ainda ausente)',
  '400': 'payload inválido',
  '404': 'carteira inexistente',
  '409': 'conflito de idempotência',
  '422': 'REJECTED (regra de negócio)',
  '500': 'erro interno',
  '503': 'falha transitória (lock timeout, banco indisponível)',
  '-1': 'sem resposta (timeout ou conexão)',
};

function statusSection(result: LoadResult): string {
  const { client } = result;
  const totalHttp = Math.max(client.httpRequests, 1);
  const statusRows = Object.entries(client.statuses)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([status, count]) => [status, STATUS_MEANING[status] ?? '', n(count), pct(count / totalHttp)]);
  const rejectionRows = Object.entries(client.rejections)
    .sort(([, a], [, b]) => b - a)
    .map(([failureCode, count]) => [code(failureCode), n(count), pct(count / totalHttp)]);
  const errorRows = Object.entries(client.errors)
    .sort(([, a], [, b]) => b - a)
    .map(([errorCode, count]) => [code(errorCode), n(count)]);
  return [
    '#### Status HTTP',
    '',
    table(['Status', 'Significado', 'n', '%'], statusRows, ['l', 'l', 'r', 'r']),
    '',
    rejectionRows.length === 0
      ? 'Nenhuma rejeição de negócio.'
      : `Rejeições de negócio (422) por \`failureCode\` — esperadas: carteiras de saldo baixo ficam sem saldo e ` +
        `liquidações de apostas rejeitadas não têm o que liquidar:\n\n${table(['failureCode', 'n', '% do HTTP'], rejectionRows)}`,
    '',
    errorRows.length === 0
      ? `**Erros: nenhum** (taxa de erro ${pct(client.errorRate)}).`
      : `**Erros** (taxa ${pct(client.errorRate)} das requisições e envios):\n\n${table(['Canal:código', 'n'], errorRows)}`,
  ].join('\n');
}

function sqsSection(result: LoadResult): string {
  const { sqs, client, server, emulator } = result;
  const parts: string[] = [];
  if (emulator !== undefined && emulator.rounds.length > 0) {
    parts.push(
      '#### Capacidade do emulador SQS, medida sozinha antes da execução',
      '',
      `${emulator.senders} remetentes no formato do relé da outbox (\`SendMessageBatch\` de 10 mensagens de ~1 kB, uma chamada ` +
        `após a outra, 200 grupos), numa fila FIFO nova, ${emulator.roundS} s por rodada; a segunda rodada parte da profundidade ` +
        'deixada pela primeira:',
      '',
      table(
        ['Rodada', 'Profundidade inicial', 'Mensagens/s', 'Lote p50', 'Lote p95'],
        emulator.rounds.map((round, index) => [
          String(index + 1),
          n(round.depthBefore),
          n(round.messagesPerS),
          ms(round.batchLatency.p50),
          ms(round.batchLatency.p95),
        ]),
      ),
      '',
    );
  }
  if (!sqs.enabled) {
    parts.push('#### SQS (fila de apostas)', '', 'Canal SQS desativado nesta execução.');
    return parts.join('\n');
  }
  parts.push(
    '#### SQS (fila de apostas)',
    '',
    table(
      ['', 'Valor'],
      [
        ['SendMessage no gerador p50 / p95 / p99', latencyTriple(client.latency.sqsSend)],
        ['Fim a fim (envio → processamento) p50 / p95 / p99', latencyTriple(sqs.endToEnd)],
        ['Fim a fim máximo', ms(sqs.endToEnd.max)],
        ['Fim a fim p95 carteiras quentes / frias', `${ms(sqs.endToEndHot.p95)} / ${ms(sqs.endToEndCold.p95)}`],
        ['Mensagens liquidadas pelos consumidores (na janela)', `${d1(sqs.consumedPerS)} /s`],
        ['Resultado das mensagens (janela + drenagem)', listOrNone(server.sqsMessages)],
        ['Profundidade máxima da fila (visíveis + em voo)', n(sqs.maxQueueDepth)],
        ['Mensagens na DLQ ao final', n(sqs.deadLetterMessages)],
      ],
    ),
  );
  return parts.join('\n');
}

function outboxSection(result: LoadResult): string {
  const { outbox, drain, server } = result;
  const delivery = outbox.delivery;
  const rows: string[][] = [
    [
      'Eventos criados na janela (ainda não publicados ao final)',
      `${n(outbox.events)} (${n(outbox.unpublished)})`,
    ],
    ['Atraso de publicação (commit → SQS) p50 / p95 / p99', latencyTriple(outbox.publishDelay)],
    ['Atraso de publicação máximo', ms(outbox.publishDelay?.max)],
    ['Backlog máximo (não publicados, amostra de 1 s)', n(outbox.maxBacklog)],
    ['Lag máximo (idade do mais antigo não publicado)', ms(outbox.maxLagMs)],
    ['Gauge `wallet_outbox_lag_seconds` máximo', outbox.gaugeMaxLagS === undefined ? '—' : `${d2(outbox.gaugeMaxLagS)} s`],
    ['Publicados / falhas de publicação (servidor, janela + drenagem)', `${n(server.outboxPublished)} / ${n(server.outboxPublishFailures)}`],
    ['Eventos com tentativa anterior falha', n(outbox.republished)],
  ];
  if (delivery !== undefined) {
    rows.push(
      ['Consumidor downstream: recebidos / únicos / duplicados', `${n(delivery.received)} / ${n(delivery.unique)} / ${n(delivery.duplicates)}`],
      ['Entrega downstream (evento → recebido) p50 / p95 / p99', latencyTriple(delivery.latency)],
    );
  }
  rows.push(
    ['Drenagem: fila de apostas vazia após', seconds(drain.wagerQueueEmptyS)],
    ['Drenagem: referências pendentes resolvidas após', seconds(drain.pendingResolvedS)],
    ['Drenagem: outbox vazia após', seconds(drain.outboxEmptyS)],
    ['Drenagem: eventos entregues após', seconds(drain.eventsDeliveredS)],
    ['Drenagem total', `${seconds(drain.totalS)}${drain.completed ? '' : ' (incompleta)'}`],
  );
  return ['#### Outbox, eventos e drenagem', '', table(['', 'Valor'], rows)].join('\n');
}

function d2(value: number): string {
  return decimal2.format(value);
}

function concurrencySection(result: LoadResult): string {
  const { client, server, database } = result;
  const duplicates = client.duplicates;
  const rows: string[][] = [
    ['Conflitos de concorrência por motivo', listOrNone(server.lockConflicts)],
    ['Retries por componente/motivo', listOrNone(server.retries)],
    ['Conflitos de idempotência (409)', listOrNone(server.conflicts)],
    ['Deadlocks (`pg_stat_database`)', n(database?.deadlocks)],
    ['Sessões esperando lock de linha (média / máx)', `${d1(database?.lockWaiters.mean)} / ${n(database?.lockWaiters.max)}`],
    ['Sessões ativas no banco (média / máx)', `${d1(database?.activeSessions.mean)} / ${n(database?.activeSessions.max)}`],
    [
      'Duplicatas enviadas',
      `replays HTTP ${n(duplicates.httpReplays)} (${n(duplicates.httpReplaysChecked)} conferidos), SQS com o mesmo messageId ` +
        `${n(duplicates.sqsSameMessageId)}, SQS com messageId novo ${n(duplicates.sqsNewMessageId)}, pares simultâneos ` +
        `${n(duplicates.concurrentPairs)} (${n(duplicates.concurrentPairsChecked)} conferidos)`,
    ],
    ['Duplicatas detectadas pelo servidor (camada/canal)', listOrNone(server.duplicates)],
    ['Violações de idempotência encontradas', n(client.idempotencyViolations)],
  ];
  const parts = ['#### Concorrência e idempotência', '', table(['', 'Valor'], rows)];
  if (client.violationExamples.length > 0) {
    parts.push('', 'Exemplos de violação:', '', ...client.violationExamples.map((example) => `- ${example}`));
  }
  if (database !== undefined && database.waitEvents.length > 0) {
    parts.push(
      '',
      'Onde as sessões ocupadas das instâncias estavam (`pg_stat_activity` a cada 250 ms durante a janela). `CPU` = executando; ' +
        '`Lock:*` = esperando lock de linha/transação; `Client:ClientRead` = transação aberta esperando o próximo comando da aplicação; ' +
        '`IO:WALSync`/`IPC:SyncRep`/`LWLock:WALWrite` = commit gravando o WAL:',
      '',
      table(
        ['Estado', 'Espera', '% das sessões ocupadas', 'Sessões por amostra'],
        database.waitEvents.slice(0, 12).map((event) => [event.state, code(event.wait), pct(event.share), d2(event.perSample)]),
        ['l', 'l', 'r', 'r'],
      ),
    );
  }
  return parts.join('\n');
}

function serverSection(result: LoadResult): string {
  const { server } = result;
  const rows = Object.entries(server.processing)
    .sort(([, a], [, b]) => b.count - a.count)
    .map(([key, estimate]) => histogramRow(code(key.replace(/[a-z]+=/g, '')), estimate));
  return [
    '#### Tempo de processamento no servidor (estimado pelos buckets do histograma, ms)',
    '',
    table(
      ['Canal / resultado', 'n', 'média', 'p50', 'p95', 'p99'],
      [histogramRow('`POST /wagering/transactions` (HTTP)', server.httpSubmit), ...rows],
    ),
    '',
    'Buckets de 5, 10, 25, 50, 100, 250, 500 ms...: os percentis são interpolados dentro do bucket, a média é exata.',
  ].join('\n');
}

function resourcesSection(result: LoadResult): string {
  const { server, resources, client } = result;
  const instanceRows = server.instances.map((instance) => [
    instance.name,
    d2(instance.cpuCores ?? Number.NaN),
    instance.rssMiB === undefined ? '—' : `${n(instance.rssMiB)} MiB`,
    ms(instance.eventLoopLagP99Ms),
  ]);
  const containerRows = [
    ...resources.containers.map((container) => ({ container, phase: 'carga' })),
    ...(resources.containersDrain ?? []).map((container) => ({ container, phase: 'drenagem' })),
  ].map(({ container, phase }) => [
    `${container.name} (${container.role})`,
    phase,
    `${d1(container.cpuMeanPercent)} %`,
    `${d1(container.cpuMaxPercent)} %`,
    `${n(container.memoryMaxMiB)} MiB`,
    n(container.samples),
  ]);
  const parts = ['#### Recursos durante a janela', ''];
  if (instanceRows.length > 0) {
    parts.push(
      table(['Instância', 'CPU (núcleos)', 'RSS ao final', 'Event loop p99'], instanceRows.map((row) => row.map((cell) => (cell === 'NaN' ? '—' : cell)))),
      '',
    );
  }
  if (containerRows.length > 0) {
    parts.push(
      table(['Contêiner', 'Fase', 'CPU média', 'CPU máx', 'Memória máx', 'Amostras'], containerRows, [
        'l',
        'l',
        'r',
        'r',
        'r',
        'r',
      ]),
      '',
      '`docker stats` expressa CPU em % de um núcleo (100 % = 1 núcleo).',
      '',
    );
  }
  const hostCpu = resources.hostCpu;
  parts.push(
    `CPU do host (visão do Windows, todas as CPUs lógicas): média ${hostCpu === undefined ? '—' : `${d1(hostCpu.meanPercent)} %`}` +
      ` (${d1(resources.hostBusyCores)} CPUs lógicas ocupadas), máxima ${hostCpu === undefined ? '—' : `${d1(hostCpu.maxPercent)} %`}. ` +
      `Processo gerador: ${d2(client.cpu.cores)} núcleo(s) em média.`,
  );
  if (resources.hostProcesses.length > 0) {
    parts.push(
      '',
      'CPU dos processos do host na janela, por grupo (os demais programas da máquina aparecem somados):',
      '',
      table(
        ['Grupo', 'Núcleos (média)', 'Processos'],
        resources.hostProcesses.map((group) => [group.group, d2(group.cores), n(group.processes)]),
      ),
    );
  }
  return parts.join('\n');
}

function consistencySection(result: LoadResult): string {
  const { consistency, database } = result;
  const reconciliation = consistency.reconciliations;
  const rows: string[][] = [
    [
      'Reconciliação pela API',
      `${n(reconciliation.consistent)}/${n(reconciliation.total)} consistentes, ${n(reconciliation.inconsistent.length)} divergentes, ` +
        `${n(reconciliation.errors)} erros (latência p50/p95 ${d1(reconciliation.latency.p50)}/${d1(reconciliation.latency.p95)} ms)`,
    ],
    ['`assertLedgerConsistency` (SQL)', consistency.ledger === 'ok' ? 'ok' : code(consistency.ledger.slice(0, 300))],
    ['Transações `FAILED`', n(consistency.failedTransactions)],
    ['Transações ainda pendentes', n(consistency.unsettledTransactions)],
    ['Transações sem o lançamento esperado (ou com lançamento indevido)', n(consistency.ledgerMismatches)],
    ['Operações entregues e não gravadas', n(consistency.missingOperations)],
    ['Respostas com `transactionId` diferente do gravado', n(consistency.transactionIdMismatches)],
  ];
  const parts = ['#### Consistência ao final', '', table(['Verificação', 'Resultado'], rows, ['l', 'l'])];
  if (database !== undefined && database.transactions.length > 0) {
    parts.push(
      '',
      `Transações gravadas pelo provedor do teste (todas as fases; ${n(database.pendingReferenceEvents)} passaram por ` +
        '`PENDING_REFERENCE`, contadas pelos eventos `WagerTransactionPendingReference`):',
      '',
      table(
        ['Tipo', 'Status', 'failureCode', 'n'],
        database.transactions.map((row) => [row.kind, row.status, row.failureCode === '' ? '—' : code(row.failureCode), n(row.count)]),
        ['l', 'l', 'l', 'r'],
      ),
    );
  }
  return parts.join('\n');
}

function timelineSection(result: LoadResult): string {
  const points = result.timeline.filter((point) => point.phase !== 'setup');
  if (points.length === 0) return '';
  const step = Math.max(5, Math.ceil(points.length / 40 / 5) * 5);
  const rows: string[][] = [];
  for (let index = 0; index < points.length; index += step) {
    const slice = points.slice(index, index + step);
    const first = slice[0];
    if (first === undefined) continue;
    const sumOf = (key: 'httpCompleted' | 'httpErrors' | 'sqsSent'): number =>
      slice.reduce((sum, point) => sum + (point[key] ?? 0), 0);
    const maxOf = (key: 'outboxPending' | 'outboxLagMs' | 'wagerQueueVisible' | 'lockWaiters' | 'hostCpuPercent'): number | undefined => {
      const values = slice.map((point) => point[key]).filter((value): value is number => value !== undefined);
      return values.length === 0 ? undefined : Math.max(...values);
    };
    rows.push([
      d1(first.t),
      first.phase,
      d1(sumOf('httpCompleted') / slice.length),
      n(sumOf('httpErrors')),
      d1(sumOf('sqsSent') / slice.length),
      n(maxOf('outboxPending')),
      d1(maxOf('outboxLagMs')),
      n(maxOf('wagerQueueVisible')),
      n(maxOf('lockWaiters')),
      maxOf('hostCpuPercent') === undefined ? '—' : `${d1(maxOf('hostCpuPercent'))} %`,
    ]);
  }
  return [
    `#### Linha do tempo (blocos de ${step} s; médias por segundo e máximos do bloco)`,
    '',
    table(
      ['t (s)', 'Fase', 'HTTP/s', 'Erros', 'SQS/s', 'Backlog outbox', 'Lag outbox (ms)', 'Fila SQS', 'Locks esperando', 'CPU host'],
      rows,
      ['r', 'l', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
    ),
  ].join('\n');
}

/** Short, number-driven reading of the run; every sentence is conditioned on the measured values. */
function observations(result: LoadResult): string {
  const notes = [
    instancesNote(result),
    hostNote(result),
    latencyNote(result),
    databaseNote(result),
    contentionNote(result),
    eventPipelineNote(result),
    wagerQueueNote(result),
    errorsNote(result),
  ].filter((note): note is string => note !== undefined);
  return notes.map((note) => `- ${note}`).join('\n');
}

function instancesNote(result: LoadResult): string | undefined {
  const instances = result.server.instances.filter((instance) => instance.cpuCores !== undefined);
  if (instances.length === 0) return undefined;
  const cores = instances.map((instance) => instance.cpuCores ?? 0);
  const mean = cores.reduce((a, b) => a + b, 0) / cores.length;
  const postgres = result.resources.containers.find((container) => container.role === 'postgres');
  const perInstance = result.server.newTransactionsPerS / instances.length;
  const text =
    `**Instâncias**: ${d2(mean)} núcleo em média por instância (inclui as threads de JIT e GC do runtime), ` +
    `com ~${d1(perInstance)} transações novas/s cada (~${d1((mean / Math.max(perInstance, 0.001)) * 1_000)} ms de CPU por ` +
    'transação, somando HTTP, consumidor SQS, relé da outbox e workers). ';
  if (mean < 0.8) {
    return result.config.targetRps === undefined
      ? `${text}Elas não estão saturadas; o limite está em outro ponto (veja abaixo).`
      : `${text}Elas não estão saturadas: a carga é cadenciada abaixo da capacidade.`;
  }
  return (
    `${text}O JavaScript de cada instância roda num único event loop: perto de 1 núcleo ela está saturada, o throughput ` +
    'para de crescer com mais workers e o excesso vira fila. Escalar é adicionar instâncias — todas são equivalentes e a ' +
    'serialização por carteira fica no banco' +
    (postgres === undefined || postgres.cpuMeanPercent < 300 ? ', que ainda tem folga.' : '.')
  );
}

function hostNote(result: LoadResult): string | undefined {
  const { resources, environment } = result;
  if (resources.hostBusyCores === undefined || resources.hostProcesses.length === 0) return undefined;
  const group = (prefix: string): number =>
    resources.hostProcesses.filter((entry) => entry.group.startsWith(prefix)).reduce((sum, entry) => sum + entry.cores, 0);
  const bun = group('bun');
  const docker = group('Docker');
  const others = group('outros');
  const containers = resources.containers.reduce((sum, container) => sum + container.cpuMeanPercent / 100, 0);
  const unattributed = resources.hostBusyCores - bun - docker - others - containers;
  return (
    `**Host**: ${d1(resources.hostBusyCores)} de ${environment.logicalCpus} CPUs lógicas ocupadas em média. Processos Bun ` +
    `(instâncias + gerador): ${d2(bun)} núcleos; PostgreSQL e MiniStack dentro da VM (docker stats): ${d2(containers)}; ` +
    `processos do Docker Desktop/WSL visíveis ao Windows: ${d2(docker)}; demais programas: ${d2(others)}.` +
    (unattributed > 0.5
      ? ` Os ~${d1(unattributed)} núcleos restantes não aparecem em nenhum processo legível sem privilégio de administrador: ` +
        'provavelmente a VM do Docker Desktop (vmmem) e o kernel do Windows encaminhando o tráfego localhost → VM de cada ' +
        'comando SQL e de cada chamada SQS. '
      : ' ') +
    (resources.hostBusyCores / Math.max(environment.logicalCpus, 1) > 0.75
      ? 'A máquina inteira está perto do limite, o que também pesa nas latências.'
      : '')
  );
}

function instancesSaturated(result: LoadResult): boolean {
  const cores = result.server.instances.map((instance) => instance.cpuCores ?? 0);
  return cores.length > 0 && cores.reduce((a, b) => a + b, 0) / cores.length >= 0.8;
}

function waitShare(result: LoadResult, matches: (event: { state: string; wait: string }) => boolean): number {
  return (result.database?.waitEvents ?? []).filter(matches).reduce((sum, event) => sum + event.share, 0);
}

function latencyNote(result: LoadResult): string | undefined {
  const { client, server } = result;
  const serverP50 = server.httpSubmit.p50Ms;
  if (serverP50 === undefined || client.latency.http.count === 0) return undefined;
  const outside = client.latency.http.p50 - serverP50;
  const text =
    `**Latência**: p50 de ${ms(client.latency.http.p50)} no gerador contra ${ms(serverP50)} medidos pelo servidor ` +
    '(histograma de `POST /wagering/transactions`). ';
  if (outside > client.latency.http.p50 * 0.2 && outside > 20) {
    return `${text}A diferença é fila antes de o servidor começar a tratar a requisição (aceitação de conexões e event loop ocupado).`;
  }
  if (serverP50 < 50) {
    return (
      `${text}Sem saturação, a requisição gasta quase todo o tempo nas ~15 idas e voltas ao PostgreSQL da transação; os ` +
      `~${d1(Math.max(outside, 0))} ms restantes são transporte local, parsing e o próprio gerador.`
    );
  }
  const causes: string[] = [`esperando conexão do pool (DB_POOL_MAX=${result.config.instanceEnv['DB_POOL_MAX'] ?? '?'} por instância)`];
  if (waitShare(result, (event) => event.wait.startsWith('Lock:')) > 0.3) causes.push('esperando o lock da carteira quente');
  if (instancesSaturated(result)) causes.push('no event loop saturado, que intercala as outras requisições entre cada comando SQL');
  const listed = causes.length > 1 ? `${causes.slice(0, -1).join(', ')} e ${causes.at(-1) ?? ''}` : (causes[0] ?? '');
  return `${text}Quase todo o tempo é gasto dentro do tratamento: ${listed}. O processamento em si é uma fração disso.`;
}

function databaseNote(result: LoadResult): string | undefined {
  const { database, resources, environment } = result;
  const postgres = resources.containers.find((container) => container.role === 'postgres');
  if (postgres === undefined && database === undefined) return undefined;
  const idleInTransaction = waitShare(result, (event) => event.state.startsWith('idle in transaction'));
  const locks = waitShare(result, (event) => event.wait.startsWith('Lock:'));
  let sessions = '';
  if (database !== undefined && idleInTransaction >= 0.5) {
    sessions =
      `${pct(idleInTransaction)} das sessões ocupadas estavam "idle in transaction", ou seja, com a transação aberta ` +
      'esperando o próximo comando da aplicação: o banco espera as instâncias, não o contrário. ';
  } else if (database !== undefined && locks >= 0.5) {
    sessions =
      `${pct(locks)} das sessões ocupadas estavam bloqueadas num lock de linha: as transações esperam umas pelas outras ` +
      '(serialização da carteira quente), não por CPU ou disco. ';
  }
  return (
    '**PostgreSQL**: ' +
    (postgres === undefined
      ? ''
      : `${d1(postgres.cpuMeanPercent / 100)} núcleo em média (máx. ${d1(postgres.cpuMaxPercent / 100)}) dos ` +
        `${environment.docker?.cpus ?? '?'} da VM`) +
    (database === undefined ? '.' : `, ${d1(database.commitsPerS)} commits/s. `) +
    sessions +
    (postgres !== undefined && postgres.cpuMeanPercent < 300 ? 'Não é o gargalo de recursos nesta configuração.' : '')
  );
}

function contentionNote(result: LoadResult): string | undefined {
  const { database, client, server, config } = result;
  if (database === undefined) return undefined;
  const lockShare = database.waitEvents.filter((event) => event.wait.startsWith('Lock:')).reduce((sum, event) => sum + event.share, 0);
  const conflicts = total(server.lockConflicts);
  return (
    `**Contenção**: ${pct(lockShare)} das sessões ocupadas esperavam um lock de linha (em média ${d1(database.lockWaiters.mean)} ` +
    `sessões por amostra, máx. ${n(database.lockWaiters.max)}) — o \`SELECT ... FOR UPDATE\` da carteira, que serializa as ` +
    `operações de cada carteira entre todas as instâncias. Carteiras quentes (${n(config.hotShare * 100)} % do tráfego em ` +
    `${n(config.hotWallets)}): p95 de ${ms(client.latency.hot.p95)} contra ${ms(client.latency.cold.p95)} das frias. ` +
    (lockShare >= 0.5
      ? 'As frias também ficam lentas: as sessões presas no lock da carteira quente seguram conexões do pool ' +
        `(DB_POOL_MAX=${config.instanceEnv['DB_POOL_MAX'] ?? '?'} por instância), e as demais requisições esperam por uma. `
      : '') +
    (conflicts === 0
      ? 'Nenhum lock timeout, deadlock ou conflito de versão: a espera é ordenada e não há retrabalho.'
      : `${n(conflicts)} conflitos de concorrência (${listOrNone(server.lockConflicts)}), devolvidos como 503 retentável ` +
        'ou repetidos pelo próprio caso de uso, sem efeito parcial.')
  );
}

function eventPipelineNote(result: LoadResult): string | undefined {
  const { outbox, emulator, drain, resources, phases } = result;
  if (outbox.publishDelay === undefined || outbox.events === undefined || outbox.events === 0) return undefined;
  const steadyPoints = result.timeline.filter((point) => point.phase === 'steady' && point.outboxPending !== undefined);
  const first = steadyPoints[0];
  const last = steadyPoints.at(-1);
  const createdPerS = outbox.events / Math.max(phases.steadyS, 0.001);
  const growthPerS =
    first === undefined || last === undefined || last.t <= first.t
      ? 0
      : ((last.outboxPending ?? 0) - (first.outboxPending ?? 0)) / (last.t - first.t);
  const ministack = resources.containers.find((container) => container.role === 'sqs');
  const capacity =
    emulator === undefined || emulator.rounds.length === 0
      ? ''
      : ` Medido sozinho antes da execução, o emulador faz ${emulator.rounds
          .map((round) => `${n(round.messagesPerS)} msg/s a partir de ${n(round.depthBefore)} mensagens na fila`)
          .join(' e ')}: a vazão cai conforme a fila FIFO cresce.`;
  const undelivered = drain.remaining['undeliveredEvents'] ?? 0;
  const delivery =
    outbox.delivery === undefined
      ? ''
      : ` O consumidor downstream recebeu ${n(outbox.delivery.unique)} eventos distintos e ${n(outbox.delivery.duplicates)} repetidos` +
        (drain.completed && undelivered === 0 ? ': todo evento gravado chegou à fila.' : '.');
  const guarantee =
    drain.completed && undelivered === 0
      ? 'Nenhum evento foi perdido, só atrasado — exatamente a garantia da outbox (o commit nunca depende do broker).'
      : `A drenagem não terminou no prazo: ${n(drain.remaining['unpublishedEvents'] ?? 0)} eventos continuavam gravados e ` +
        'pendentes na outbox (atrasados, não perdidos).';
  if (growthPerS <= createdPerS * 0.1) {
    return (
      `**Outbox**: ${d1(createdPerS)} eventos criados/s; metade publicada em até ${ms(outbox.publishDelay.p50)} e 99 % em até ` +
      `${ms(outbox.publishDelay.p99)} após o commit — o intervalo de polling ` +
      `(${result.config.instanceEnv['OUTBOX_POLL_INTERVAL_MS'] ?? '?'} ms) domina, e lotes cheios disparam um novo ciclo na hora. ` +
      `Backlog máximo de ${n(outbox.maxBacklog)} eventos.${capacity}${delivery}`
    );
  }
  return (
    `**Pipeline de eventos (outbox → SQS)**: a carga criou ${d1(createdPerS)} eventos/s (~${d1(createdPerS / Math.max(result.client.operationsPerS, 0.001))} ` +
    `por operação), mas os relés publicaram só ~${d1(createdPerS - growthPerS)}/s: o backlog cresceu ~${d1(growthPerS)}/s até ` +
    `${n(outbox.maxBacklog)} eventos e ${drain.completed ? `zerou ${seconds(drain.outboxEmptyS)} depois do fim da carga` : 'não zerou dentro do prazo de drenagem'}. ` +
    'O limite é o emulador SQS' +
    (ministack === undefined ? '' : `, que passou a janela a ${d1(ministack.cpuMeanPercent)} % de um núcleo (Python, uma thread)`) +
    `.${capacity} Os atrasos de publicação medidos (p50 ${ms(outbox.publishDelay.p50)}, p99 ${ms(outbox.publishDelay.p99)}) ` +
    `são essa fila, não o relé. ${guarantee}${delivery} Com SQS real (milhares de mensagens/s por fila FIFO com lotes), ` +
    'o limite voltaria a ser o ciclo do relé e o event loop das instâncias.'
  );
}

function wagerQueueNote(result: LoadResult): string | undefined {
  const { sqs, drain } = result;
  if (!sqs.enabled || sqs.endToEnd.count === 0) return undefined;
  const text =
    `**Fila de apostas (SQS)**: fim a fim p50 ${ms(sqs.endToEnd.p50)} / p99 ${ms(sqs.endToEnd.p99)}; cada carteira é um ` +
    'MessageGroupId, então as mensagens de uma carteira são processadas uma de cada vez, em ordem ' +
    `(carteiras quentes p95 ${ms(sqs.endToEndHot.p95)} contra ${ms(sqs.endToEndCold.p95)} das frias).`;
  if (sqs.endToEnd.p50 < 1_000) return text;
  const causes: string[] = [];
  if (result.config.hotShare / Math.max(result.config.hotWallets, 1) >= 0.25) {
    causes.push(
      `a carteira quente concentra ${n((result.config.hotShare / Math.max(result.config.hotWallets, 1)) * 100)} % das ` +
        'mensagens num único grupo, processado uma mensagem por vez e disputando o lock da carteira com o HTTP',
    );
  } else {
    causes.push('os grupos das carteiras quentes são sequenciais por definição');
  }
  if (instancesSaturated(result)) causes.push('os consumidores (8 grupos por instância) dividem o event loop saturado com o HTTP');
  const ministack = result.resources.containers.find((container) => container.role === 'sqs');
  if (ministack !== undefined && ministack.cpuMeanPercent >= 90) causes.push('cada Receive/Delete fica mais lento com o emulador saturado');
  return (
    `${text} A fila acumulou até ${n(sqs.maxQueueDepth)} mensagens: ${causes.join('; ')}. Ela esvaziou ` +
    `${seconds(drain.wagerQueueEmptyS)} após o fim da carga, sem nenhuma mensagem na DLQ.`
  );
}

function errorsNote(result: LoadResult): string {
  const { client } = result;
  return client.errorRate === 0
    ? '**Erros**: nenhum (5xx, timeout ou falha de envio) na janela; as respostas 422 são rejeições de negócio esperadas pelo mix.'
    : `**Erros**: ${pct(client.errorRate)} (${listOrNone(client.errors)}). Todos são retentáveis pelo provedor com a mesma ` +
        'chave; as verificações de consistência mostram que nenhum deixou efeito parcial.';
}

function limitations(result: LoadResult | undefined): string {
  const cpus = result?.environment.logicalCpus ?? 0;
  return [
    '## Limitações e leitura honesta',
    '',
    `- **Uma única máquina**: o gerador, as instâncias, o PostgreSQL e o MiniStack disputam as mesmas ${cpus} CPUs lógicas ` +
      '(núcleos físicos com hyper-threading). Os números medem este notebook, não um ambiente de produção, e o gerador ' +
      'consome CPU que, em produção, seria dos clientes.',
    '- **Docker Desktop (VM WSL2)**: PostgreSQL e MiniStack rodam numa VM; cada comando SQL e cada chamada SQS cruzam a ' +
      'rede virtual host↔VM, e o `fsync` de cada commit vai para um disco virtual. Uma transação de aposta faz ~15 idas e ' +
      'voltas ao banco (leitura de idempotência, lock da carteira, insert da transação, update do saldo, ledger, outbox, commit).',
    '- **SQS emulado**: o MiniStack (Python, em memória, uma thread) não reproduz latência, limites nem escalabilidade do ' +
      'SQS real (rede de ~10–30 ms por chamada, cotas de throughput FIFO por fila/grupo). A calibração mostra que ele mesmo ' +
      'limita a vazão de mensagens, e que a vazão cai conforme a fila FIFO cresce: as latências e o backlog de eventos daqui ' +
      'medem principalmente o emulador. Em SQS real, o pipeline de eventos seria limitado pelo relé e pelas instâncias.',
    '- **Malha fechada**: com concorrência fixa e sem pausa, o sistema opera saturado; as latências descrevem esse ponto ' +
      '(incluem fila) e não a experiência sob carga moderada. Para isso, use `TARGET_RPS`.',
    '- **Escopo**: sem TLS, sem autenticação (`AUTH_MODE=none`), sem balanceador (round-robin feito pelo gerador), uma só ' +
      'moeda, janela curta (efeitos de longo prazo como autovacuum, inchaço de índices e crescimento do ledger não aparecem). ' +
      'Os logs em nível `info` (duas linhas por requisição, gravação síncrona em arquivo) fazem parte do custo medido.',
    '- **Percentis do servidor** vêm de histogramas com buckets fixos (estimativas); os do gerador são exatos sobre todas as amostras.',
  ].join('\n');
}

function reproduction(): string {
  return [
    '## Como reproduzir',
    '',
    '```bash',
    'docker compose up -d --wait postgres sqs   # infraestrutura (o teste cria banco e filas próprios)',
    'bun run test:load                          # perfil default: 3 instâncias, 64 workers, 60 s',
    'LOAD_PROFILE=hot-wallet HOT_WALLETS=1 HOT_SHARE=0.8 DURATION_S=20 bun run test:load',
    'TARGET_URLS=http://localhost:3001,http://localhost:3002,http://localhost:3003 bun run test:load   # stack já em execução',
    '```',
    '',
    'Neste ambiente a execução padrão leva alguns minutos além dos 70 s de carga: quase todo o resto é a drenagem dos ' +
      'eventos pelo emulador SQS. O processo termina com código 0 quando o veredito é PASS e 1 quando alguma verificação ' +
      'de correção falha (os logs das instâncias ficam em `test/.logs/` nesse caso).',
    '',
    table(
      ['Variável', 'Padrão', 'Efeito'],
      [
        ['`DURATION_S` / `WARMUP_S`', '60 / 10', 'duração da janela medida e do aquecimento'],
        ['`CONCURRENCY`', '64', 'workers em malha fechada'],
        ['`TARGET_RPS`', '—', 'ritmo fixo total (latência a partir do horário agendado)'],
        ['`WALLETS` / `HOT_WALLETS` / `HOT_SHARE`', '200 / 4 / 0.2', 'carteiras, carteiras quentes e fração das operações nelas'],
        ['`LOW_BALANCE_SHARE`', '0.05', 'fração das carteiras frias abertas com saldo baixo (geram `INSUFFICIENT_FUNDS`)'],
        ['`SQS_SHARE`', '0.2', 'fração das operações enviadas pela fila'],
        ['`MIX`', '`BET=55,WIN=20,LOSS=5,REFUND=5,ROLLBACK=5,DUPLICATE=10`', 'pesos das ações'],
        ['`INSTANCES`', '3', 'instâncias iniciadas (ignorado com `TARGET_URLS`)'],
        ['`TARGET_URLS`', '—', 'URLs de instâncias já em execução (use as URLs diretas para que `/metrics` seja por instância)'],
        ['`LOAD_DATABASE_URL`', '—', 'banco da stack externa, só leitura (outbox, pendências, ledger)'],
        ['`EVENTS_CONSUMERS`', '4 (0 com `TARGET_URLS`)', 'consumidores downstream da fila de eventos'],
        ['`CALIBRATE_SQS`', '1', 'mede o emulador SQS sozinho antes da execução (`0` desliga)'],
        ['`DRAIN_TIMEOUT_S`', '600', 'prazo para a drenagem (fila vazia, nada pendente, outbox publicada e entregue)'],
        ['`INSTANCE_ENV_<VAR>`', '—', 'repassa `<VAR>` às instâncias, ex.: `INSTANCE_ENV_DB_POOL_MAX=20`'],
        ['`SEED`', '20261126', 'semente das decisões do gerador'],
        ['`LOAD_PROFILE`', 'default', 'nome do cenário no relatório'],
        ['`LOAD_KEEP_LOGS` / `LOAD_REUSE_DATABASE`', '—', 'manter logs das instâncias / reaproveitar `wagering_load`'],
      ],
      ['l', 'l', 'l'],
    ),
  ].join('\n');
}
