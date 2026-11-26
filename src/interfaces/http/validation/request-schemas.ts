import { z } from 'zod';
import { InvalidCursorError } from '../../../application/errors';
import { LEDGER_MAX_PAGE_SIZE } from '../../../application/wallets/wallet-queries';
import { externalIdSchema, providerIdSchema, uuidSchema } from '../../contracts/wager-transaction-request';
import { ZodValidationPipe } from './zod-validation.pipe';

/*
 * HTTP-only inputs (path and query parameters). Bodies use the contracts shared
 * with the SQS consumer (src/interfaces/contracts).
 */

/** Canonical positive integer, no sign, no leading zeros, no exponent. */
const PAGE_SIZE = /^[1-9][0-9]{0,2}$/;
/** Ledger cursors issued by the API are a few dozen characters long. */
const MAX_CURSOR_LENGTH = 512;

export const ledgerQuerySchema = z
  .object({
    /** Opaque; see ledgerCursor. A repeated parameter is a malformed query (VALIDATION_ERROR). */
    cursor: z.string().optional(),
    limit: z
      .string()
      .transform((value, ctx) => {
        if (!PAGE_SIZE.test(value) || Number(value) > LEDGER_MAX_PAGE_SIZE) {
          ctx.addIssue({ code: 'custom', message: `limit must be an integer between 1 and ${LEDGER_MAX_PAGE_SIZE}` });
          return z.NEVER;
        }
        return Number(value);
      })
      .optional(),
  })
  .strict();
export type LedgerQuery = z.output<typeof ledgerQuerySchema>;

/**
 * The cursor is opaque to clients, so an empty or oversized one is refused with
 * the same 400 INVALID_CURSOR the ledger query raises for any other cursor it
 * cannot decode (e.g. `cursor=` sent for a missing nextCursor).
 */
export function ledgerCursor(cursor: string | undefined): string | undefined {
  if (cursor !== undefined && (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH)) {
    throw new InvalidCursorError();
  }
  return cursor;
}

export const uuidParam = (): ZodValidationPipe<string> => new ZodValidationPipe(uuidSchema);
export const providerIdParam = (): ZodValidationPipe<string> => new ZodValidationPipe(providerIdSchema);
export const externalIdParam = (): ZodValidationPipe<string> => new ZodValidationPipe(externalIdSchema);
