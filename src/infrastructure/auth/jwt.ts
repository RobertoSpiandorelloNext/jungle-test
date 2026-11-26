/**
 * Minimal JWS compact-serialization support for verifying provider access
 * tokens with WebCrypto. Only asymmetric algorithms are accepted: `none` and
 * HMAC (which would let anyone holding a public key forge tokens) are refused.
 */
export type JwtAlgorithm = 'RS256' | 'ES256';

const SUPPORTED_ALGORITHMS: ReadonlySet<string> = new Set<JwtAlgorithm>(['RS256', 'ES256']);

export function isSupportedJwtAlgorithm(algorithm: string): algorithm is JwtAlgorithm {
  return SUPPORTED_ALGORITHMS.has(algorithm);
}

export interface JwtHeader {
  readonly alg: string;
  readonly kid?: string | undefined;
}

export type JwtClaims = Readonly<Record<string, unknown>>;

export interface DecodedJwt {
  readonly header: JwtHeader;
  readonly claims: JwtClaims;
  /** ASCII bytes of `<header>.<payload>`, the data covered by the signature. */
  readonly signingInput: Uint8Array<ArrayBuffer>;
  readonly signature: Uint8Array<ArrayBuffer>;
}

export class MalformedJwtError extends Error {
  constructor(reason: string) {
    super(`Malformed token: ${reason}`);
    this.name = 'MalformedJwtError';
  }
}

/** Larger tokens are refused before any parsing work. */
const MAX_TOKEN_LENGTH = 16 * 1024;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;
/** ES256 signatures are the raw 32-byte r and s values (RFC 7518, section 3.4). */
const ES256_SIGNATURE_BYTES = 64;

/** Splits and decodes a compact JWS without verifying it. Throws MalformedJwtError. */
export function decodeJwt(token: string): DecodedJwt {
  if (token.length > MAX_TOKEN_LENGTH) throw new MalformedJwtError('token is too long');
  const [headerSegment, payloadSegment, signatureSegment, ...rest] = token.split('.');
  if (headerSegment === undefined || payloadSegment === undefined || signatureSegment === undefined || rest.length > 0) {
    throw new MalformedJwtError('expected three dot-separated segments');
  }
  for (const segment of [headerSegment, payloadSegment, signatureSegment]) {
    if (!BASE64URL_SEGMENT.test(segment)) throw new MalformedJwtError('segments must be non-empty base64url');
  }

  const header = parseJsonObject(headerSegment, 'header');
  const { alg, kid } = header;
  if (typeof alg !== 'string') throw new MalformedJwtError('header.alg must be a string');
  if (kid !== undefined && typeof kid !== 'string') throw new MalformedJwtError('header.kid must be a string');

  return {
    header: { alg, kid },
    claims: parseJsonObject(payloadSegment, 'payload'),
    signingInput: new TextEncoder().encode(`${headerSegment}.${payloadSegment}`),
    signature: decodeBase64Url(signatureSegment),
  };
}

export async function verifyJwtSignature(jwt: DecodedJwt, key: CryptoKey, algorithm: JwtAlgorithm): Promise<boolean> {
  switch (algorithm) {
    case 'RS256':
      return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, jwt.signature, jwt.signingInput);
    case 'ES256':
      if (jwt.signature.byteLength !== ES256_SIGNATURE_BYTES) return false;
      return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, jwt.signature, jwt.signingInput);
  }
}

export function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(segment, 'base64url'));
}

function parseJsonObject(segment: string, part: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw new MalformedJwtError(`${part} is not valid JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MalformedJwtError(`${part} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}
