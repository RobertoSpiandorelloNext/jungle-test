import { describe, expect, test } from 'bun:test';
import { createMetricsRegistry } from '../../../src/infrastructure/observability/metrics-registry';
import { NestPinoLogger } from '../../../src/infrastructure/observability/nest-pino-logger';
import { PinoAppLogger } from '../../../src/infrastructure/observability/pino-app-logger';
import { PrometheusWalletMetrics } from '../../../src/infrastructure/observability/prometheus-wallet-metrics';
import { REDACTION_CENSOR, createRootLogger } from '../../../src/infrastructure/observability/root-logger';
import { currentLogContext, enrichLogContext, runWithLogContext } from '../../../src/shared/log-context';
import { LogCapture } from './support/log-capture';
import { findSample, parseSamples } from './support/prometheus';
import { RecordingLogger } from './support/recording-logger';

function capture(level = 'trace'): { logs: LogCapture; app: PinoAppLogger; nest: NestPinoLogger } {
  const logs = new LogCapture();
  const root = createRootLogger({ level, instanceId: 'instance-7', destination: logs });
  return { logs, app: new PinoAppLogger(root), nest: new NestPinoLogger(root) };
}

describe('root logger', () => {
  test('writes JSON with level label, ISO time, service, instance id, fields and message', () => {
    const { logs, app } = capture();
    app.info({ kind: 'BET', status: 'PROCESSED' }, 'wager transaction handled');
    const [record] = logs.records;
    expect(record).toMatchObject({
      level: 'info',
      service: 'wagering-processor',
      instanceId: 'instance-7',
      kind: 'BET',
      status: 'PROCESSED',
      msg: 'wager transaction handled',
    });
    expect(new Date(String(record?.['time'])).toISOString()).toBe(String(record?.['time']));
  });

  test('adds the async context identifiers to every line without mutating the context', async () => {
    const { logs, app } = capture();
    await runWithLogContext({ correlationId: 'corr-1', messageId: 'msg-1' }, async () => {
      await Bun.sleep(1);
      enrichLogContext({ transactionId: 'tx-1', walletId: 'wallet-1', providerId: 'provider-a' });
      app.warn({ attempt: 2 }, 'retrying');
      expect(currentLogContext()).toEqual({
        correlationId: 'corr-1',
        messageId: 'msg-1',
        transactionId: 'tx-1',
        walletId: 'wallet-1',
        providerId: 'provider-a',
      });
    });
    app.info({}, 'outside any context');

    const [inside, outside] = logs.records;
    expect(inside).toMatchObject({
      correlationId: 'corr-1',
      messageId: 'msg-1',
      transactionId: 'tx-1',
      walletId: 'wallet-1',
      providerId: 'provider-a',
      attempt: 2,
    });
    expect(outside?.['correlationId']).toBeUndefined();
  });

  test('explicit fields win over context fields', () => {
    const { logs, app } = capture();
    runWithLogContext({ walletId: 'from-context' }, () => app.info({ walletId: 'explicit' }, 'override'));
    expect(logs.records[0]?.['walletId']).toBe('explicit');
  });

  test('a caller repeating service or instanceId does not produce duplicate JSON keys', () => {
    const { logs, app } = capture();
    const caller = { instanceId: 'instance-7', service: 'something-else', roles: ['api'] };
    app.info(caller, 'service started');
    const line = logs.text();
    expect(line.match(/"instanceId":/g)).toHaveLength(1);
    expect(line.match(/"service":/g)).toHaveLength(1);
    expect(logs.records[0]).toMatchObject({ service: 'wagering-processor', instanceId: 'instance-7', roles: ['api'] });
    expect(caller).toEqual({ instanceId: 'instance-7', service: 'something-else', roles: ['api'] });
  });

  test('redacts credentials and cookies wherever they appear', () => {
    const { logs, app } = capture();
    app.info(
      {
        authorization: 'Bearer secret-1',
        headers: { authorization: 'Bearer secret-2', cookie: 'session=secret-3', accept: 'application/json' },
        request: { headers: { authorization: 'Bearer secret-4' } },
      },
      'careless caller',
    );
    const text = logs.text();
    for (const secret of ['secret-1', 'secret-2', 'secret-3', 'secret-4']) expect(text).not.toContain(secret);
    expect(logs.records[0]).toMatchObject({
      authorization: REDACTION_CENSOR,
      headers: { authorization: REDACTION_CENSOR, cookie: REDACTION_CENSOR, accept: 'application/json' },
    });
  });

  test('honours the configured level', () => {
    const { logs, app } = capture('warn');
    app.debug({}, 'hidden');
    app.info({}, 'hidden too');
    app.error({}, 'shown');
    expect(logs.records.map((record) => record['msg'])).toEqual(['shown']);
  });
});

describe('NestPinoLogger (app.useLogger adapter)', () => {
  test('maps Nest levels to pino and keeps the context as a field', () => {
    const { logs, nest } = capture();
    nest.log('Mapped {/wallets, POST} route', 'RouterExplorer');
    nest.warn('deprecated option', 'NestApplication');
    nest.debug('resolved', 'InstanceLoader');
    nest.verbose('very detailed', 'InstanceLoader');
    nest.fatal('cannot continue', 'Bootstrap');
    expect(logs.records.map((record) => [record['level'], record['context'], record['msg']])).toEqual([
      ['info', 'RouterExplorer', 'Mapped {/wallets, POST} route'],
      ['warn', 'NestApplication', 'deprecated option'],
      ['debug', 'InstanceLoader', 'resolved'],
      ['trace', 'InstanceLoader', 'very detailed'],
      ['fatal', 'Bootstrap', 'cannot continue'],
    ]);
  });

  test('error(message, stack, context) keeps the stack trace', () => {
    const { logs, nest } = capture();
    const stack = new Error('boom').stack ?? '';
    nest.error('Unhandled exception', stack, 'ExceptionsHandler');
    nest.error('without stack', undefined, 'ExceptionsHandler');
    const [withStack, withoutStack] = logs.records;
    expect(withStack).toMatchObject({ level: 'error', context: 'ExceptionsHandler', msg: 'Unhandled exception', stack });
    expect(withoutStack).toMatchObject({ level: 'error', context: 'ExceptionsHandler', msg: 'without stack' });
    expect(withoutStack?.['params']).toBeUndefined();
  });

  test('error(message, stack) from a logger without context keeps the stack out of `context`', () => {
    const { logs, nest } = capture();
    const stack = new Error('boom').stack ?? '';
    nest.error('Unhandled exception', stack);
    const [record] = logs.records;
    expect(record).toMatchObject({ level: 'error', msg: 'Unhandled exception', stack });
    expect(record?.['context']).toBeUndefined();
  });

  test('Error and object messages become structured fields', () => {
    const { logs, nest } = capture();
    nest.error(new Error('connection lost'), 'Persistence');
    nest.log({ msg: 'object message', port: 3000 }, 'Bootstrap');
    const [error, object] = logs.records;
    expect(error).toMatchObject({ level: 'error', context: 'Persistence', msg: 'connection lost' });
    expect(JSON.stringify(error?.['err'])).toContain('connection lost');
    expect(object).toMatchObject({ level: 'info', context: 'Bootstrap', msg: 'object message', port: 3000 });
  });

  test('skips work for disabled levels', () => {
    const { logs, nest } = capture('info');
    nest.debug('hidden', 'Ctx');
    nest.verbose('hidden', 'Ctx');
    expect(logs.records).toHaveLength(0);
  });
});

describe('PrometheusWalletMetrics', () => {
  test('every port method feeds its wallet_* series, labelled with the instance', async () => {
    const registry = createMetricsRegistry({ instanceId: 'instance-7', collectRuntimeMetrics: false }, new RecordingLogger());
    const metrics = new PrometheusWalletMetrics(registry);

    metrics.transactionCompleted({ kind: 'WIN', status: 'PROCESSED', channel: 'sqs', replay: true });
    metrics.processingDuration({ channel: 'sqs', outcome: 'replay' }, 0.004);
    metrics.processingDuration({ channel: 'sqs', outcome: 'replay' }, Number.NaN);
    metrics.duplicateDetected({ layer: 'inbox', channel: 'sqs' });
    metrics.idempotencyConflict({ type: 'external_id', channel: 'http' });
    metrics.lockConflict({ reason: 'lock_timeout' });
    metrics.retry({ component: 'consumer', reason: 'DATABASE_UNAVAILABLE' });
    metrics.sqsMessage({ result: 'dlq' });
    metrics.outboxPublished(3);
    metrics.outboxPublished(0);
    metrics.outboxPublishFailed(2);
    metrics.outboxBacklog(5, 1.5);
    metrics.pendingReferenceResolution({ outcome: 'processed' });
    metrics.pendingReferenceBacklog(4);
    metrics.reconciliation({ consistent: true });
    metrics.reconciliation({ consistent: false });
    metrics.dlqDepth('wager-transactions-dlq.fifo', 7);

    const samples = parseSamples(await registry.metrics());
    const value = (name: string, labels: Record<string, string> = {}) =>
      findSample(samples, name, { instance: 'instance-7', ...labels })?.value;

    expect(value('wallet_wager_transactions_total', { kind: 'WIN', status: 'PROCESSED', channel: 'sqs', replay: 'true' })).toBe(1);
    expect(value('wallet_processing_duration_seconds_count', { channel: 'sqs', outcome: 'replay' })).toBe(1);
    expect(value('wallet_processing_duration_seconds_bucket', { channel: 'sqs', outcome: 'replay', le: '0.005' })).toBe(1);
    expect(value('wallet_duplicates_detected_total', { layer: 'inbox', channel: 'sqs' })).toBe(1);
    expect(value('wallet_idempotency_conflicts_total', { type: 'external_id', channel: 'http' })).toBe(1);
    expect(value('wallet_lock_conflicts_total', { reason: 'lock_timeout' })).toBe(1);
    expect(value('wallet_retries_total', { component: 'consumer', reason: 'DATABASE_UNAVAILABLE' })).toBe(1);
    expect(value('wallet_sqs_messages_total', { result: 'dlq' })).toBe(1);
    expect(value('wallet_outbox_published_total')).toBe(3);
    expect(value('wallet_outbox_publish_failures_total')).toBe(2);
    expect(value('wallet_outbox_pending_messages')).toBe(5);
    expect(value('wallet_outbox_lag_seconds')).toBe(1.5);
    expect(value('wallet_pending_reference_resolutions_total', { outcome: 'processed' })).toBe(1);
    expect(value('wallet_pending_reference_transactions')).toBe(4);
    expect(value('wallet_reconciliations_total', { result: 'consistent' })).toBe(1);
    expect(value('wallet_reconciliations_total', { result: 'inconsistent' })).toBe(1);
    expect(value('wallet_reconciliation_mismatches_total')).toBe(1);
    expect(value('wallet_sqs_dlq_messages', { queue: 'wager-transactions-dlq.fifo' })).toBe(7);
  });

  test('registries are independent, so several instances can live in one process', async () => {
    const first = createMetricsRegistry({ instanceId: 'a', collectRuntimeMetrics: false }, new RecordingLogger());
    const second = createMetricsRegistry({ instanceId: 'b', collectRuntimeMetrics: false }, new RecordingLogger());
    new PrometheusWalletMetrics(first).sqsMessage({ result: 'ack' });
    new PrometheusWalletMetrics(second);
    expect(findSample(parseSamples(await first.metrics()), 'wallet_sqs_messages_total', { result: 'ack' })?.value).toBe(1);
    expect(findSample(parseSamples(await second.metrics()), 'wallet_sqs_messages_total', { result: 'ack' })).toBeUndefined();
  });

  test('runtime metrics are collected on this runtime', async () => {
    const logger = new RecordingLogger();
    const registry = createMetricsRegistry({ instanceId: 'instance-7' }, logger);
    const samples = parseSamples(await registry.metrics());
    expect(findSample(samples, 'process_cpu_user_seconds_total', { instance: 'instance-7' })).toBeDefined();
    expect(logger.entries.filter((entry) => entry.level === 'warn')).toHaveLength(0);
  });
});
