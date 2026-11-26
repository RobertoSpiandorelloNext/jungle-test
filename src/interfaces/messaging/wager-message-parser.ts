import type { ZodError } from 'zod';
import { type SubmitWagerTransactionCommand } from '../../application/wagering/submit-wager-transaction';
import { canonicalHash } from '../../shared/canonical-json';
import {
  type WagerTransactionMessage,
  wagerTransactionMessageSchema,
} from '../contracts/wager-transaction-request';

/** Inbox consumer name: the de-duplication key is (consumerName, envelope messageId). */
export const WAGER_CONSUMER_NAME = 'wager-transactions-consumer';

const MAX_REPORTED_ISSUES = 5;
const MAX_DETAIL_LENGTH = 500;

export type InvalidWagerMessageReason = 'INVALID_JSON' | 'INVALID_MESSAGE';

export type ParsedWagerMessage =
  | {
      readonly valid: true;
      readonly envelope: WagerTransactionMessage;
      readonly command: SubmitWagerTransactionCommand;
    }
  | {
      readonly valid: false;
      readonly reason: InvalidWagerMessageReason;
      readonly code: 'INVALID_JSON' | 'VALIDATION_ERROR';
      /** Field paths and rule messages only; never the submitted values. */
      readonly detail: string;
    };

/**
 * Parses the body of a `WagerTransactionRequested` message and maps it to the
 * command shared with the HTTP API. The envelope goes through the same zod
 * contract as HTTP bodies (strict objects, Money.from for amounts).
 *
 * The inbox payload hash covers `type` and the raw `data` object (idempotency key
 * included) in canonical JSON, so a redelivery of the same message id with a
 * different body is detected as a conflict instead of being acknowledged.
 */
export function parseWagerMessage(body: string): ParsedWagerMessage {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return { valid: false, reason: 'INVALID_JSON', code: 'INVALID_JSON', detail: 'message body is not valid JSON' };
  }

  const parsed = wagerTransactionMessageSchema.safeParse(raw);
  if (!parsed.success) {
    return { valid: false, reason: 'INVALID_MESSAGE', code: 'VALIDATION_ERROR', detail: describeIssues(parsed.error) };
  }

  const envelope = parsed.data;
  const { data } = envelope;
  const rawEnvelope = raw as { readonly type: unknown; readonly data: unknown };
  return {
    valid: true,
    envelope,
    command: {
      providerId: data.providerId,
      externalTransactionId: data.externalTransactionId,
      idempotencyKey: data.idempotencyKey,
      playerId: data.playerId,
      walletId: data.walletId,
      roundId: data.roundId,
      gameId: data.gameId,
      kind: data.kind,
      money: data.money,
      referenceExternalTransactionId: data.referenceExternalTransactionId,
      channel: 'sqs',
      correlationId: envelope.correlationId ?? envelope.messageId,
      causationId: envelope.messageId,
      inbox: {
        consumerName: WAGER_CONSUMER_NAME,
        messageId: envelope.messageId,
        payloadHash: canonicalHash({ type: rawEnvelope.type, data: rawEnvelope.data }),
      },
    },
  };
}

function describeIssues(error: ZodError): string {
  const issues = error.issues.slice(0, MAX_REPORTED_ISSUES).map((issue) => {
    const path = issue.path.map((segment) => String(segment)).join('.');
    return `${path.length > 0 ? path : '(root)'}: ${issue.message}`;
  });
  const more = error.issues.length - MAX_REPORTED_ISSUES;
  const detail = more > 0 ? `${issues.join('; ')}; and ${more} more` : issues.join('; ');
  return detail.length > MAX_DETAIL_LENGTH ? `${detail.slice(0, MAX_DETAIL_LENGTH - 3)}...` : detail;
}
