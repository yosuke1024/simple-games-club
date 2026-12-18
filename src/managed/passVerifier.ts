/**
 * The call to the pass verification service (remote-signaling `PASS_API.md`) and the sealing of
 * the store reference the ledger keeps. Shared by Node and Workers: the transport is any
 * fetch-shaped function (a service binding's `fetch` or the global one), and the crypto is
 * WebCrypto, which both runtimes have.
 */
import {
  candidateId,
  isPurchaseToken,
  PASS_ANSWER_BYTES,
  PASS_TIMEOUT_MS,
  type PassEnvironment,
  type PassPlatform,
} from './pass.js';

/** Structural, so shared code needs no Workers `Fetcher` type; `globalThis.fetch` fits it. */
export type PassFetch = (
  url: string,
  init: {
    method: 'POST';
    redirect: 'manual';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; body: ReadableStream<Uint8Array> | null }>;

export const PASS_VERIFIER_PATH = '/v1/store/pass-verifications';

export type PassProofRequest =
  { platform: 'ios'; signedTransaction: string } | { platform: 'android'; purchaseToken: string };

export type PassVerifierRequest =
  | { v: 1; kind: 'activate' | 'preconsume' | 'recover'; proof: PassProofRequest }
  | {
      v: 1;
      kind: 'recheck';
      lookup: { platform: PassPlatform; environment: PassEnvironment; reference: string };
    };

/**
 * What the answer must agree with. `reference` is the value the service returns as `reference`:
 * the proof's `transactionId` (iOS), the token sent (Android), or a re-check lookup's reference.
 * A proof's id is recomputed from the answer's environment and `idReference` (the Apple
 * `originalTransactionId` or the token); a re-check's id and environment are the row's.
 */
import { passProducts } from './pass.js';
export type VerifierExpectation = {
  platform: PassPlatform;
  /** The configured product of `platform`. */
  productId: string;
  reference: string;
} & ({ idReference: string } | { id: string; environment: PassEnvironment });

/** The service's ten-key answer, every field checked. */
export interface PassAnswer {
  id: string;
  platform: PassPlatform;
  environment: PassEnvironment;
  productId: string;
  reference: string;
  orderId: string | null;
  binding: string | null;
  purchasedAt: string | null;
  acknowledged: boolean;
  state: 'purchased' | 'refunded' | 'pending';
}

export type VerifierErrorCode =
  | 'disabled'
  | 'origin'
  | 'method'
  | 'query'
  | 'credential'
  | 'body'
  | 'purchase-invalid'
  | 'purchase-not-found'
  | 'budget'
  | 'purchase-unavailable';

export type VerifierOutcome =
  | { kind: 'answer'; v: PassAnswer }
  | { kind: 'product' }
  | { kind: 'error'; code: VerifierErrorCode }
  | { kind: 'transport' };

/** Each code the service answers with, and the one status it pairs it with. */
const ERROR_STATUS: Readonly<Record<VerifierErrorCode, number>> = {
  disabled: 503,
  origin: 403,
  method: 405,
  query: 400,
  credential: 401,
  body: 400,
  'purchase-invalid': 400,
  'purchase-not-found': 404,
  budget: 429,
  'purchase-unavailable': 503,
};

const ANSWER_KEYS = [
  'id',
  'platform',
  'environment',
  'productId',
  'reference',
  'orderId',
  'binding',
  'purchasedAt',
  'acknowledged',
  'state',
] as const;

const UPPER_UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reads at most `limit` bytes; one more means the answer is not one the service sends. */
async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array | null> {
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** The strict parse of a 200 whose product already matched; null for anything else. */
function strictAnswer(
  value: Record<string, unknown>,
  expected: VerifierExpectation,
): PassAnswer | null {
  const keys = Object.keys(value);
  if (keys.length !== ANSWER_KEYS.length || !ANSWER_KEYS.every((key) => keys.includes(key))) {
    return null;
  }
  const { id, environment, productId, reference, orderId, binding, purchasedAt } = value;
  const { acknowledged, state } = value;
  const platform = expected.platform;
  if (value.platform !== platform) return null;
  if (environment !== 'production' && environment !== 'test') return null;
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return null;
  if ('idReference' in expected) {
    if (id !== candidateId(platform, environment, expected.productId, expected.idReference)) {
      return null;
    }
  } else if (id !== expected.id || environment !== expected.environment) {
    return null;
  }
  if (productId !== expected.productId) return null;
  if (typeof reference !== 'string' || reference !== expected.reference) return null;
  if (platform === 'ios' ? !/^\d{1,32}$/.test(reference) : !isPurchaseToken(reference)) return null;
  if (
    orderId !== null &&
    (platform === 'ios' ||
      typeof orderId !== 'string' ||
      !/^[A-Za-z0-9._-]{1,256}$/.test(orderId) ||
      orderId === '.' ||
      orderId === '..')
  ) {
    return null;
  }
  if (binding !== null && (typeof binding !== 'string' || !UPPER_UUID.test(binding))) return null;
  // toISOString throws a RangeError on an invalid date; the caller's try turns it into transport.
  if (
    purchasedAt !== null &&
    (typeof purchasedAt !== 'string' || new Date(purchasedAt).toISOString() !== purchasedAt)
  ) {
    return null;
  }
  if (typeof acknowledged !== 'boolean') return null;
  if (
    state !== 'purchased' &&
    state !== 'refunded' &&
    !(state === 'pending' && platform === 'android')
  ) {
    return null;
  }
  return {
    id,
    platform,
    environment,
    productId,
    reference,
    orderId,
    binding,
    purchasedAt,
    acknowledged,
    state,
  };
}

/**
 * One verification. Never throws: every failure — timeout, network, an oversized or malformed
 * answer, an id the club does not compute itself — is `transport`. The product is compared before
 * anything else, because the service's id hashes its own product and a configuration mismatch
 * would otherwise look like a malformed answer. Nothing of the answer is logged.
 */
export async function callVerifier(
  fetch: PassFetch,
  service: { target: string; secret: string },
  request: PassVerifierRequest,
  expected: VerifierExpectation,
): Promise<VerifierOutcome> {
  try {
    const response = await fetch(service.target + PASS_VERIFIER_PATH, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${service.secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(PASS_TIMEOUT_MS),
    });
    const bytes = await readLimited(response.body, PASS_ANSWER_BYTES);
    if (bytes === null) return { kind: 'transport' };
    const value: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes),
    );
    if (!isObject(value)) return { kind: 'transport' };
    if (response.status === 200) {
      // A proof is identified by the store. A recheck must still match the exact ledger SKU.
      const products =
        'idReference' in expected ? passProducts(expected.productId) : [expected.productId];
      if (typeof value.productId !== 'string') return { kind: 'transport' };
      if (!products.includes(value.productId)) return { kind: 'product' };
      const answer = strictAnswer(value, { ...expected, productId: value.productId });
      return answer === null ? { kind: 'transport' } : { kind: 'answer', v: answer };
    }
    const code = value.error;
    if (
      Object.keys(value).length === 1 &&
      typeof code === 'string' &&
      Object.hasOwn(ERROR_STATUS, code) &&
      ERROR_STATUS[code as VerifierErrorCode] === response.status
    ) {
      return { kind: 'error', code: code as VerifierErrorCode };
    }
    return { kind: 'transport' };
  } catch {
    return { kind: 'transport' };
  }
}

// ---------------------------------------------------------------------------------------------
// Sealing: the verification service's construction, under the club's own label
// ---------------------------------------------------------------------------------------------

const encoder = new TextEncoder();

const toBase64url = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromBase64url = (text: string): Uint8Array<ArrayBuffer> => {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
  const padded =
    text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
};

async function sealingKey(secret: string) {
  const material = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`sg-club-pass-storage-v1|${secret}`),
  );
  return crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/**
 * The store reference (iOS `transactionId`, Android token) as `iv.ciphertext`, bound to the pass
 * id as additional data, so a sealed value copied onto another row does not open.
 */
export async function sealReference(
  reference: string,
  id: string,
  secret: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(id) },
    await sealingKey(secret),
    encoder.encode(reference),
  );
  return `${toBase64url(iv)}.${toBase64url(new Uint8Array(sealed))}`;
}

/** Throws when the value, the id or the secret does not match. */
export async function openReference(sealed: string, id: string, secret: string): Promise<string> {
  const parts = sealed.split('.');
  if (parts.length !== 2) throw new Error('not a sealed reference');
  const clear = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: fromBase64url(parts[0] ?? ''),
      additionalData: encoder.encode(id),
    },
    await sealingKey(secret),
    fromBase64url(parts[1] ?? ''),
  );
  return new TextDecoder().decode(clear);
}
