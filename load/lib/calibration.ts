import { randomUUID } from 'node:crypto';
import { SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { createTestQueues, deleteTestQueues, queueDepth, testSqsClient } from '../../test/support/sqs';
import { type LatencySummary, round, summarize } from './stats';

/*
 * Capacity of the SQS emulator on its own, measured before the instances start:
 * three senders shaped like the outbox relays (10-entry SendMessageBatch calls,
 * one after another, ~1 kB bodies, many message groups) on a fresh FIFO queue,
 * for two rounds — the second one starting from the depth left by the first.
 * The numbers bound what the event pipeline can do in this environment, so the
 * report can tell the emulator's limits apart from the system's.
 */

export interface EmulatorRound {
  readonly depthBefore: number;
  readonly messagesPerS: number;
  readonly batchLatency: LatencySummary;
}

export interface EmulatorCalibration {
  readonly senders: number;
  readonly roundS: number;
  readonly rounds: readonly EmulatorRound[];
}

const SENDERS = 3;
const GROUPS = 200;

export async function calibrateEmulator(roundS: number, rounds = 2): Promise<EmulatorCalibration> {
  const queues = await createTestQueues('load-calibration', {});
  const url = queues.eventsQueue.url;
  const body = JSON.stringify({ eventId: randomUUID(), eventType: 'WalletBalanceChanged', data: { pad: 'x'.repeat(700) } });
  const results: EmulatorRound[] = [];
  try {
    for (let index = 0; index < rounds; index += 1) {
      const depth = await queueDepth(url);
      const latencies: number[] = [];
      let sent = 0;
      const startedAt = performance.now();
      const end = startedAt + roundS * 1_000;
      await Promise.all(
        Array.from({ length: SENDERS }, async () => {
          while (performance.now() < end) {
            const callStartedAt = performance.now();
            await testSqsClient().send(
              new SendMessageBatchCommand({
                QueueUrl: url,
                Entries: Array.from({ length: 10 }, (_, entry) => ({
                  Id: `e${entry}`,
                  MessageBody: body,
                  MessageGroupId: `g-${Math.floor(Math.random() * GROUPS)}`,
                  MessageDeduplicationId: randomUUID(),
                })),
              }),
            );
            latencies.push(performance.now() - callStartedAt);
            sent += 10;
          }
        }),
      );
      const elapsedS = (performance.now() - startedAt) / 1_000;
      results.push({
        depthBefore: depth.visible + depth.inFlight + depth.delayed,
        messagesPerS: round(sent / elapsedS, 0),
        batchLatency: summarize(latencies),
      });
    }
  } finally {
    await deleteTestQueues(queues);
  }
  return { senders: SENDERS, roundS, rounds: results };
}
