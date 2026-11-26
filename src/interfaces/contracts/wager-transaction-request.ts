import { z } from 'zod';
import { Money } from '../../domain/money/money';
import { SUBMITTABLE_KINDS } from '../../domain/wagering/wager-transaction';

/*
 * Wire contract shared by the HTTP API and the SQS consumer, so both channels
 * accept exactly the same payloads. Unknown fields are rejected.
 */

const IDENTIFIER = /^[A-Za-z0-9._:-]+$/;

export const providerIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'providerId must be 1-64 chars: lower-case letters, digits, ".", "_" or "-"');

export const externalIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(IDENTIFIER, 'must contain only letters, digits, ".", "_", ":" or "-"');

/**
 * UUIDs are accepted in any case (RFC 9562) and normalized to lower case, the form
 * PostgreSQL returns: identity checks compare strings, so "0192F2..." and
 * "0192f2..." must be the same player/wallet (and hash identically).
 */
export const uuidSchema = z.uuid().transform((value) => value.toLowerCase());

/** 1..255 visible ASCII characters (no spaces or control characters). */
export const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[\x21-\x7E]+$/, 'must be 1-255 visible ASCII characters');

/** `{ amount: "25.00", currency: "BRL" }` validated by Money.from (fixed scale, no negatives). */
export const moneySchema = z
  .object({ amount: z.string(), currency: z.string() })
  .strict()
  .transform((value, ctx) => {
    try {
      return Money.from(value);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : 'invalid money' });
      return z.NEVER;
    }
  });

export const wagerKindSchema = z.enum(SUBMITTABLE_KINDS);

export const wagerTransactionFieldsShape = {
  providerId: providerIdSchema,
  externalTransactionId: externalIdSchema,
  playerId: uuidSchema,
  walletId: uuidSchema,
  roundId: externalIdSchema,
  gameId: externalIdSchema,
  kind: wagerKindSchema,
  money: moneySchema,
  referenceExternalTransactionId: externalIdSchema.optional(),
} as const;

/** HTTP body of POST /wagering/transactions (the idempotency key travels in a header). */
export const wagerTransactionRequestSchema = z.object(wagerTransactionFieldsShape).strict();
export type WagerTransactionRequest = z.output<typeof wagerTransactionRequestSchema>;

/** `data` of a `WagerTransactionRequested` SQS message (carries its own idempotency key). */
export const wagerTransactionMessageDataSchema = z
  .object({ ...wagerTransactionFieldsShape, idempotencyKey: idempotencyKeySchema })
  .strict();
export type WagerTransactionMessageData = z.output<typeof wagerTransactionMessageDataSchema>;

export const WAGER_TRANSACTION_REQUESTED = 'WagerTransactionRequested';

/** Envelope of messages on the wager-transactions queue. */
export const wagerTransactionMessageSchema = z
  .object({
    messageId: z.string().min(1).max(128).regex(/^[\x21-\x7E]+$/, 'messageId must be visible ASCII'),
    type: z.literal(WAGER_TRANSACTION_REQUESTED),
    occurredAt: z.iso.datetime({ offset: true }),
    correlationId: z.string().min(1).max(128).optional(),
    data: wagerTransactionMessageDataSchema,
  })
  .strict();
export type WagerTransactionMessage = z.output<typeof wagerTransactionMessageSchema>;

export const createWalletRequestSchema = z
  .object({
    playerId: uuidSchema,
    initialBalance: moneySchema,
  })
  .strict();
export type CreateWalletRequest = z.output<typeof createWalletRequestSchema>;
