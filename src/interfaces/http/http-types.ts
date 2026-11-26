import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * The parts of the Express request this layer relies on. Express types are not
 * a project dependency, and nothing here needs more than Node's own API plus
 * the few fields Express adds.
 */
export interface HttpRequest extends IncomingMessage {
  /** Path and query as received, before any router rewrote `url`. */
  readonly originalUrl?: string;
  readonly params?: Readonly<Record<string, string | undefined>>;
  /** The matched Express route; absent when no route matched. */
  readonly route?: { readonly path?: unknown };
}

export type HttpResponse = ServerResponse;

/** A request header as a single string (Node already joins most repeated headers with ", "). */
export function headerValue(value: string | readonly string[] | undefined): string | undefined {
  if (value === undefined || typeof value === 'string') return value;
  return value.join(', ');
}
