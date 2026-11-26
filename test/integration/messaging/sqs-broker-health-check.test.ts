import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { DeleteQueueCommand } from '@aws-sdk/client-sqs';
import { QueueUrlResolver } from '../../../src/infrastructure/messaging/queue-url-resolver';
import { SqsBrokerHealthCheck } from '../../../src/infrastructure/messaging/sqs-broker-health-check';
import { SqsClients } from '../../../src/infrastructure/messaging/sqs-clients';
import { createTestQueues, deleteTestQueues, type TestQueues, testSqsClient } from '../../support/sqs';

/** A local port that nothing listens on (bound once, then released). */
function closedPort(): number {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('unused') });
  const { port } = server;
  server.stop(true);
  if (port === undefined) throw new Error('could not allocate a local port');
  return port;
}

function healthCheck(clients: SqsClients, queueName: string, timeoutMs?: number): SqsBrokerHealthCheck {
  return new SqsBrokerHealthCheck(clients.probe, new QueueUrlResolver(clients.probe), queueName, timeoutMs);
}

describe('SqsBrokerHealthCheck', () => {
  let queues: TestQueues;
  let disposableQueues: TestQueues;
  const clients: SqsClients[] = [];
  const servers: Array<{ stop(force?: boolean): void }> = [];

  function clientsFor(endpoint?: string): SqsClients {
    const created = SqsClients.create(endpoint === undefined ? queues.sqs : { ...queues.sqs, endpoint });
    clients.push(created);
    return created;
  }

  beforeAll(async () => {
    queues = await createTestQueues('health');
    disposableQueues = await createTestQueues('health-gone');
  }, 30_000);

  afterAll(async () => {
    for (const created of clients) created.destroy();
    for (const server of servers) server.stop(true);
    await deleteTestQueues(queues, disposableQueues);
  }, 30_000);

  test('is up when the wager queue answers', async () => {
    const check = healthCheck(clientsFor(), queues.wagerQueue.name);

    const first = await check.check();
    const second = await check.check();

    expect(check.name).toBe('sqs');
    expect(first).toMatchObject({ up: true });
    expect(first.error).toBeUndefined();
    expect(second.up).toBe(true);
    expect(second.latencyMs).toBeGreaterThanOrEqual(0);
  }, 30_000);

  test('is down, without throwing and within its deadline, when the endpoint port is wrong', async () => {
    const check = healthCheck(clientsFor(`http://127.0.0.1:${closedPort()}`), queues.wagerQueue.name);

    const startedAt = performance.now();
    const status = await check.check();

    expect(performance.now() - startedAt).toBeLessThan(2_500);
    expect(status.up).toBe(false);
    expect(status.error).toContain('ECONNREFUSED');
  }, 30_000);

  test('is down when the endpoint accepts connections but never answers', async () => {
    const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } });
    servers.push(silent);
    const check = healthCheck(clientsFor(`http://127.0.0.1:${silent.port}`), queues.wagerQueue.name, 300);

    const startedAt = performance.now();
    const status = await check.check();

    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(status).toMatchObject({ up: false, error: `queue ${queues.wagerQueue.name}: no answer within 300 ms` });
  }, 30_000);

  test('is down when the queue does not exist, also after its URL was cached', async () => {
    const missing = healthCheck(clientsFor(), `${queues.wagerQueue.name}-missing`);
    expect((await missing.check()).error).toContain('QueueDoesNotExist');

    const check = healthCheck(clientsFor(), disposableQueues.wagerQueue.name);
    expect((await check.check()).up).toBe(true);
    await testSqsClient().send(new DeleteQueueCommand({ QueueUrl: disposableQueues.wagerQueue.url }));
    const status = await check.check();
    expect(status.up).toBe(false);
    expect(status.error).toContain('QueueDoesNotExist');
  }, 30_000);
});
