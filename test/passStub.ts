/**
 * A fake of the pass verification service (remote-signaling `PASS_API.md`): it checks what the
 * club sends — the path, no origin, the method, no query, the bearer key, the content type, the
 * size and the shape of the body, in the service's order — records each call, and answers what
 * the test scripted. A request the service would refuse is answered with the service's refusal
 * instead, and recorded as a problem. It verifies no signature and reaches no store: every proof
 * the tests send is fabricated (`fake-purchase-token-…`, `2000000000000001`) and visibly fake.
 * What the service derives from an iOS proof — its environment, its binding — the fake derives
 * the same way, so a test cannot script an answer the service could never give without saying
 * so. Node reaches it at `url`; Workers through a service binding that calls `handle`.
 *
 * A re-check's lookup is answered, as the service answers it, from the store: here, the last
 * answer the fake gave about that purchase to a proof call. A test scripts lookups apart from
 * proofs (`respondLookup`), so a proof answer scripted for one purchase never reaches a re-check
 * of another that happens to run meanwhile.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { PassEnvironment } from '../src/managed/pass.js';
import { PASS_PRODUCT, PASS_VERIFICATION_SECRET } from './helpers.js';

export interface StubProof {
  platform: 'ios' | 'android';
  signedTransaction?: string;
  purchaseToken?: string;
}

export interface StubCall {
  v: unknown;
  kind: string;
  proof?: StubProof;
  lookup?: { platform: string; environment: string; reference: string };
}

/**
 * `body` is sent as JSON; a string is sent as it is (an HTML page, say). `json` is sent as it is,
 * as JSON. `drop` answers nothing: the connection is cut, as a network failure would.
 */
export type StubAnswer =
  | { status: number; body: unknown; json?: never }
  | { status: number; json: string; body?: never }
  | 'drop';

type Responder = (call: StubCall) => StubAnswer | Promise<StubAnswer>;

export interface PassStub {
  url: string;
  handle(request: Request): Promise<Response>;
  calls: StubCall[];
  /**
   * Anything the club sent that the real service would refuse, and any scripted answer it could
   * never give; a test expects none.
   */
  problems: string[];
  /** Scripts the answers to proof calls (`activate`, `preconsume`, `recover`). */
  respond(fn: Responder): void;
  /** Scripts the answers to re-check lookups; by default `fromStore`. */
  respondLookup(fn: Responder): void;
  /** The purchases the fake's store knows, as the service last answered about each. */
  store: Map<string, StoreRecord>;
  /** Answers wait until `release`; calls are still recorded as they arrive. */
  hold(): void;
  release(): void;
  /** Resolves once `count` calls have arrived (bounded, so a missing call fails the test). */
  waitForCalls(count: number): Promise<void>;
  close(): Promise<void>;
}

const PATH = '/v1/store/pass-verifications';
const KINDS = ['activate', 'recover', 'recheck', 'preconsume'];
const JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** The service's request limit (remote-signaling `passRoutes.ts`, `limitedBody`). */
const BODY_BYTES = 34_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSACTION = /^\d{1,32}$/;
const APP = 'com.pixapps.simplegames';
const APPLE_TYPE = 'Non-Renewing Subscription';
/** The service's headers on every JSON answer (remote-signaling `env.ts`, `json`). */
const JSON_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/** The order ids the service passes on (remote-signaling `plainOrderId`). */
const plainOrderId = (value: string): boolean =>
  /^[A-Za-z0-9._-]{1,256}$/.test(value) && value !== '.' && value !== '..';

/** A time as the service writes it: `toISOString` of the parsed instant. */
const canonicalTime = (value: string): boolean => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
};

/**
 * The service's id, written out from its own format (remote-signaling `purchaseVerification.ts`)
 * rather than taken from the club, so a wrong formula in the club cannot match itself here.
 */
const serviceId = (
  platform: string,
  environment: string,
  productId: string,
  reference: string,
): string =>
  createHash('sha256')
    .update(`sg-purchase-v1|${platform}|${environment}|${APP}|${productId}|${reference}`)
    .digest('hex')
    .slice(0, 32);

/** The service's binding: a UUID upper-cased, anything else null (remote-signaling `binding`). */
const serviceBinding = (value: unknown): string | null =>
  typeof value === 'string' && UUID.test(value) ? value.toUpperCase() : null;

const androidToken = (value: unknown): boolean =>
  typeof value === 'string' &&
  value.length >= 1 &&
  value.length <= 8192 &&
  !/\s/.test(value) &&
  value !== '.' &&
  value !== '..';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What the real service's request check (`passRequest`) would refuse, as readable problems. */
function refusals(body: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (body.v !== 1) problems.push(`v ${JSON.stringify(body.v)}`);
  if (!KINDS.includes(body.kind as string)) problems.push(`kind ${String(body.kind)}`);
  const keys = Object.keys(body).sort().join(',');
  // A lookup belongs to a recheck only, and a recheck carries nothing else.
  if (body.kind === 'recheck') {
    if (keys !== 'kind,lookup,v') return [...problems, `recheck keys ${keys}`];
    const lookup = body.lookup;
    if (!isObject(lookup)) return [...problems, 'a lookup of another type'];
    const lookupKeys = Object.keys(lookup).sort().join(',');
    if (lookupKeys !== 'environment,platform,reference') problems.push(`lookup keys ${lookupKeys}`);
    if (lookup.environment !== 'production' && lookup.environment !== 'test')
      problems.push(`lookup environment ${String(lookup.environment)}`);
    if (lookup.platform === 'ios') {
      if (typeof lookup.reference !== 'string' || !TRANSACTION.test(lookup.reference))
        problems.push('an iOS lookup reference of another shape');
    } else if (lookup.platform === 'android') {
      if (!androidToken(lookup.reference))
        problems.push('an Android lookup reference of another shape');
    } else {
      problems.push(`lookup platform ${String(lookup.platform)}`);
    }
    return problems;
  }
  if (keys !== 'kind,proof,v') return [...problems, `body keys ${keys}`];
  const proof = body.proof;
  if (!isObject(proof)) return [...problems, 'a proof of another type'];
  const proofKeys = Object.keys(proof).sort().join(',');
  if (proofKeys === 'platform,purchaseToken' && proof.platform === 'android') {
    if (!androidToken(proof.purchaseToken)) problems.push('a purchase token of another shape');
  } else if (proofKeys === 'platform,signedTransaction' && proof.platform === 'ios') {
    const signed = proof.signedTransaction;
    if (typeof signed !== 'string' || signed.length > 32768 || !JWS.test(signed))
      problems.push('a signed transaction of another shape');
    if (body.kind === 'preconsume') problems.push('a preconsume with an iOS proof');
  } else {
    problems.push(`proof keys ${proofKeys}`);
  }
  return problems;
}

const fromBase64url = (text: string): string =>
  Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const toBase64url = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

/**
 * An unsigned `header.payload.signature` proof with a fabricated payload. `appAccountToken` is
 * the binding the app handed the store; the service answers it as the purchase's binding.
 * `environment` takes any string so a test can send one the service refuses.
 */
export function appleProof(fields: {
  otid: string;
  tid: string;
  environment?: string;
  appAccountToken?: string;
  /**
   * The payload's `signedDate`: milliseconds, or anything else to send a value the club cannot
   * read; null leaves the key out. The service does not read it (the club's recovery does).
   */
  signedDate?: number | string | null;
}): string {
  const payload: Record<string, unknown> = {
    originalTransactionId: fields.otid,
    transactionId: fields.tid,
    environment: fields.environment ?? 'Production',
    bundleId: APP,
    productId: PASS_PRODUCT,
    type: APPLE_TYPE,
    inAppOwnershipType: 'PURCHASED',
    signedDate: 1_780_000_000_000,
  };
  if (fields.signedDate === null) delete payload.signedDate;
  else if (fields.signedDate !== undefined) payload.signedDate = fields.signedDate;
  if (fields.appAccountToken !== undefined) payload.appAccountToken = fields.appAccountToken;
  return [
    toBase64url(JSON.stringify({ alg: 'ES256', x5c: ['fake'] })),
    toBase64url(JSON.stringify(payload)),
    'fake-signature',
  ].join('.');
}

export interface AnswerFields {
  /**
   * Android: whether the store calls it a test purchase. iOS: the proof's own environment
   * decides; a value that contradicts it is an answer the service never gives.
   */
  environment?: PassEnvironment;
  state?: 'purchased' | 'refunded' | 'pending';
  /**
   * Android: the `obfuscatedExternalAccountId` the store holds, answered as the service derives
   * it (a UUID upper-cased, anything else null). iOS: the proof's `appAccountToken` decides; a
   * value that contradicts it is an answer the service never gives.
   */
  binding?: string | null;
  /**
   * The escape hatch: answered verbatim, whatever the proof carries — a binding the real service
   * could never send (lower-case, or another than the signed transaction's). Only for a test of
   * what the club does with an answer it must not trust.
   */
  impossibleBinding?: string | null;
  /** Android only, and only a plain id (the service answers anything else as null). */
  orderId?: string | null;
  /** Android only: the service always answers iOS with `true`. */
  acknowledged?: boolean;
  /**
   * Canonical ISO time with milliseconds, or null. Defaults to a fixed time, and to null for a
   * pending purchase (no completion time yet).
   */
  purchasedAt?: string | null;
  /**
   * The escape hatch for the product: the service always answers `club_pass_12m`. Answered
   * verbatim (and used in the id), only for a test of what the club does with another product.
   */
  impossibleProductId?: string;
}

/** The parts of an iOS proof's payload the service reads, or null where it would refuse it. */
function applePayload(
  signed: string,
): { otid: string; tid: string; environment: PassEnvironment; appAccountToken: unknown } | null {
  let payload: unknown;
  try {
    payload = JSON.parse(fromBase64url(signed.split('.')[1] ?? ''));
  } catch {
    return null;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const fields = payload as Record<string, unknown>;
  // Production and Sandbox only: Xcode and local StoreKit testing are refused (`appleIdentity`).
  const environment =
    fields.environment === 'Production'
      ? 'production'
      : fields.environment === 'Sandbox'
        ? 'test'
        : null;
  if (
    environment === null ||
    fields.bundleId !== APP ||
    fields.productId !== PASS_PRODUCT ||
    fields.type !== APPLE_TYPE ||
    // A Family Sharing purchase is refused.
    fields.inAppOwnershipType !== 'PURCHASED' ||
    typeof fields.originalTransactionId !== 'string' ||
    !TRANSACTION.test(fields.originalTransactionId) ||
    typeof fields.transactionId !== 'string' ||
    !TRANSACTION.test(fields.transactionId)
  ) {
    return null;
  }
  return {
    otid: fields.originalTransactionId,
    tid: fields.transactionId,
    environment,
    appAccountToken: fields.appAccountToken,
  };
}

const purchaseInvalid = { status: 400, body: { error: 'purchase-invalid' } } as const;
const purchaseNotFound = { status: 404, body: { error: 'purchase-not-found' } } as const;

/**
 * The calls that carried a store proof (activate, preconsume, recover), without the re-check
 * lookups: a re-check started by a request lands when it lands, so a count of proof calls stays
 * exact whether or not one has.
 */
export const proofCalls = (stub: Pick<PassStub, 'calls'>): StubCall[] =>
  stub.calls.filter((call) => call.lookup === undefined);

/** Thrown for a scripted answer the service could never give; `handle` records it. */
class Impossible extends Error {}

/** A purchase as the fake's store holds it: the service's ten-key answer about it. */
export type StoreRecord = Record<string, unknown> & {
  id: string;
  platform: string;
  environment: string;
  reference: string;
};

/**
 * The purchase a lookup names, as the service finds it: by the Apple transaction id or the Play
 * token. An Android lookup whose environment is not the store's is `purchase-invalid`; an iOS
 * one is read in the environment it names and is not found there.
 */
function lookedUp(
  call: StubCall,
  store: ReadonlyMap<string, StoreRecord>,
): StoreRecord | { status: number; body: unknown } {
  const lookup = call.lookup;
  if (lookup === undefined) throw new Impossible('not a lookup');
  const record = [...store.values()].find(
    (r) => r.platform === lookup.platform && r.reference === lookup.reference,
  );
  if (record === undefined) return purchaseNotFound;
  if (record.environment !== lookup.environment) {
    return lookup.platform === 'android' ? purchaseInvalid : purchaseNotFound;
  }
  return record;
}

/** What the store says now, changed from what it said before. */
export interface LookupFields {
  state?: 'purchased' | 'refunded' | 'pending';
  /** Android only: the service always answers iOS with `true`. */
  acknowledged?: boolean;
  /** Android only, and only a plain id. */
  orderId?: string | null;
  /** The escape hatch for the product, as in `ok`. */
  impossibleProductId?: string;
}

/**
 * The service's answer to a lookup of a purchase its store knows, with what changed since; the
 * id, platform, environment, reference and binding stay the store's. A purchase the store does
 * not know is answered as the service would, with its refusal.
 */
export function lookupOk(
  call: StubCall,
  store: ReadonlyMap<string, StoreRecord>,
  fields: LookupFields = {},
): { status: number; body: unknown } {
  const found = lookedUp(call, store);
  if (!('id' in found)) return found;
  const ios = found.platform === 'ios';
  if (ios && fields.state === 'pending') throw new Impossible('a pending iOS purchase');
  if (ios && fields.acknowledged === false) throw new Impossible('an unacknowledged iOS purchase');
  if (ios && fields.orderId != null) throw new Impossible('an iOS order id');
  if (fields.orderId != null && !plainOrderId(fields.orderId))
    throw new Impossible('an order id the service would answer as null');
  const body: Record<string, unknown> = { ...found };
  if (fields.state !== undefined) body.state = fields.state;
  // As `ok`: a payment not complete has no completion time yet.
  if (fields.state === 'pending') body.purchasedAt = null;
  if (fields.acknowledged !== undefined) body.acknowledged = fields.acknowledged;
  if (fields.orderId !== undefined) body.orderId = fields.orderId;
  if (fields.impossibleProductId !== undefined) body.productId = fields.impossibleProductId;
  return { status: 200, body };
}

/**
 * The service's ten-key answer to a proof call, as it would compute it: the id from the platform,
 * environment, product and the Apple original transaction id or the Play token; the reference as
 * the Apple transaction id or the token. An iOS proof the service would refuse is answered with
 * its refusal, `purchase-invalid`.
 */
export function ok(call: StubCall, fields: AnswerFields = {}): { status: number; body: unknown } {
  const proof = call.proof;
  if (proof === undefined) throw new Impossible('not a proof call');
  const productId = fields.impossibleProductId ?? PASS_PRODUCT;
  const state = fields.state ?? 'purchased';
  let environment: PassEnvironment;
  let idReference: string;
  let reference: string;
  let binding: string | null;
  let acknowledged: boolean;
  if (proof.platform === 'ios') {
    const payload = applePayload(proof.signedTransaction ?? '');
    if (payload === null) return purchaseInvalid;
    environment = payload.environment;
    if (fields.environment !== undefined && fields.environment !== environment) {
      throw new Impossible(`an iOS ${environment} proof answered as ${fields.environment}`);
    }
    binding = serviceBinding(payload.appAccountToken);
    if (fields.binding !== undefined && serviceBinding(fields.binding) !== binding) {
      throw new Impossible('an iOS binding other than the proof’s; use impossibleBinding');
    }
    if (fields.acknowledged === false) throw new Impossible('an unacknowledged iOS purchase');
    if (state === 'pending') throw new Impossible('a pending iOS purchase');
    if (fields.orderId != null) throw new Impossible('an iOS order id');
    acknowledged = true;
    idReference = payload.otid;
    reference = payload.tid;
  } else {
    environment = fields.environment ?? 'production';
    binding = serviceBinding(fields.binding ?? null);
    acknowledged = fields.acknowledged ?? false;
    if (fields.orderId != null && !plainOrderId(fields.orderId))
      throw new Impossible('an order id the service would answer as null');
    idReference = proof.purchaseToken!;
    reference = proof.purchaseToken!;
  }
  if (fields.impossibleBinding !== undefined) binding = fields.impossibleBinding;
  const purchasedAt =
    fields.purchasedAt !== undefined
      ? fields.purchasedAt
      : state === 'pending'
        ? null
        : '2026-09-09T08:00:00.000Z';
  if (purchasedAt !== null && !canonicalTime(purchasedAt))
    throw new Impossible('a purchase time the service would not write');
  return {
    status: 200,
    body: {
      id: serviceId(proof.platform, environment, productId, idReference),
      platform: proof.platform,
      environment,
      productId,
      reference,
      orderId: fields.orderId ?? null,
      binding,
      purchasedAt,
      acknowledged,
      state,
    },
  };
}

/**
 * What the service answers, with nothing scripted, for a purchase no store knows: a refusal of an
 * iOS proof it cannot read, and otherwise `purchase-not-found` (Google 404/410, Apple 4040010).
 */
export function unknownPurchase(call: StubCall): StubAnswer {
  const signed = call.proof?.platform === 'ios' ? call.proof.signedTransaction : undefined;
  if (signed !== undefined && applePayload(signed) === null) return purchaseInvalid;
  return purchaseNotFound;
}

/** Thrown by `handle` for a `drop` answer; a service binding passes it on as a failed fetch. */
class Dropped extends Error {}

const errorResponse = (status: number, code: string): Response =>
  new Response(JSON.stringify({ error: code }), { status, headers: JSON_HEADERS });

export async function startPassStub(): Promise<PassStub> {
  const calls: StubCall[] = [];
  const problems: string[] = [];
  let responder: Responder = unknownPurchase;
  const store = new Map<string, StoreRecord>();
  /** The default for lookups: whatever the store holds, unchanged. */
  const fromStore: Responder = (call) => lookupOk(call, store);
  let lookupResponder: Responder = fromStore;
  let gate: Promise<void> | null = null;
  let open = (): void => {};

  /** The service's checks in its own order; the first refusal is its answer, every one a problem. */
  const check = async (
    request: Request,
  ): Promise<{ refusal: [number, string] | null; body: Record<string, unknown> | null }> => {
    const found: Array<[number, string, string]> = [];
    const url = new URL(request.url);
    if (url.pathname !== PATH) found.push([404, 'route', `path ${url.pathname}`]);
    if (request.headers.get('origin') !== null) found.push([403, 'origin', 'an origin header']);
    if (request.method !== 'POST') found.push([405, 'method', `method ${request.method}`]);
    if (url.search !== '') found.push([400, 'query', 'a query']);
    if (request.headers.get('authorization') !== `Bearer ${PASS_VERIFICATION_SECRET}`)
      found.push([401, 'credential', 'another bearer key']);
    // The media type exactly, as the service compares it: no prefix, no other case.
    if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
      found.push([400, 'body', 'another content type']);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > BODY_BYTES)
      found.push([400, 'body', `body over ${BODY_BYTES} bytes (${bytes.byteLength})`]);
    let body: Record<string, unknown> | null = null;
    try {
      const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (typeof value === 'object' && value !== null && !Array.isArray(value))
        body = value as Record<string, unknown>;
    } catch {
      // Recorded below.
    }
    if (body === null) found.push([400, 'body', 'a body that is not a JSON object']);
    else for (const problem of refusals(body)) found.push([400, 'body', problem]);
    problems.push(...found.map(([, , problem]) => problem));
    const first = found[0];
    return { refusal: first === undefined ? null : [first[0], first[1]], body };
  };

  const handle = async (request: Request): Promise<Response> => {
    const { refusal, body } = await check(request);
    if (body !== null) {
      const proof = body.proof as Record<string, unknown> | undefined;
      calls.push({
        v: body.v,
        kind: String(body.kind),
        ...(proof === undefined ? {} : { proof: proof as unknown as StubProof }),
        ...(body.lookup === undefined ? {} : { lookup: body.lookup as StubCall['lookup'] }),
      });
    }
    if (refusal !== null) return errorResponse(refusal[0], refusal[1]);
    const call = calls.at(-1)!;
    if (gate !== null) await gate;
    let answer: StubAnswer;
    try {
      answer = await (call.lookup === undefined ? responder : lookupResponder)(call);
    } catch (error) {
      if (!(error instanceof Impossible)) throw error;
      problems.push(`a scripted answer the service never gives: ${error.message}`);
      return errorResponse(500, 'stub');
    }
    if (answer === 'drop') throw new Dropped();
    // A proof answer is what the store now says about the purchase; a lookup reads it later.
    const said = answer.body as Partial<StoreRecord> | undefined;
    if (
      call.proof !== undefined &&
      answer.status === 200 &&
      typeof said === 'object' &&
      said !== null &&
      typeof said.id === 'string' &&
      typeof said.platform === 'string' &&
      typeof said.environment === 'string' &&
      typeof said.reference === 'string'
    ) {
      store.set(said.id, { ...(said as StoreRecord) });
    }
    const html = answer.json === undefined && typeof answer.body === 'string';
    const text =
      answer.json ?? (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
    return new Response(text, {
      status: answer.status,
      headers: html ? { 'content-type': 'text/html' } : JSON_HEADERS,
    });
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const request = new Request(`http://127.0.0.1${req.url ?? '/'}`, {
        method: req.method ?? 'GET',
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
      });
      handle(request)
        .then(async (response) => {
          res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
          res.end(Buffer.from(await response.arrayBuffer()));
        })
        .catch((error: unknown) => {
          if (error instanceof Dropped) {
            res.destroy();
            return;
          }
          res.writeHead(500);
          res.end('stub failed');
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');

  return {
    url: `http://127.0.0.1:${address.port}`,
    handle,
    calls,
    problems,
    respond(fn) {
      responder = fn;
    },
    respondLookup(fn) {
      lookupResponder = fn;
    },
    store,
    hold() {
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
    },
    release() {
      gate = null;
      open();
    },
    async waitForCalls(count) {
      const until = Date.now() + 5_000;
      while (calls.length < count) {
        if (Date.now() > until)
          throw new Error(`expected ${count} stub calls, saw ${calls.length}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
