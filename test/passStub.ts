/**
 * A fake of the pass verification service (remote-signaling `PASS_API.md`): it checks what the
 * club sends — the method, the path, the bearer key, no origin and no query — records each call,
 * and answers whatever the test scripted. It verifies no signature and reaches no store: every
 * proof the tests send is fabricated (`fake-purchase-token-…`, `2000000000000001`) and visibly
 * fake. Node reaches it at `url`; Workers through a service binding that calls `handle`.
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
 * `body` is sent as JSON; a string is sent as it is (an HTML page, say). `drop` answers nothing:
 * the connection is cut, as a network failure would.
 */
export type StubAnswer = { status: number; body: unknown } | 'drop';

type Responder = (call: StubCall) => StubAnswer | Promise<StubAnswer>;

export interface PassStub {
  url: string;
  handle(request: Request): Promise<Response>;
  calls: StubCall[];
  /** Anything the club sent that the real service would refuse; a test expects none. */
  problems: string[];
  respond(fn: Responder): void;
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
    .update(
      `sg-purchase-v1|${platform}|${environment}|com.pixapps.simplegames|${productId}|${reference}`,
    )
    .digest('hex')
    .slice(0, 32);

const androidToken = (value: unknown): boolean =>
  typeof value === 'string' &&
  value.length >= 1 &&
  value.length <= 8192 &&
  !/\s/.test(value) &&
  value !== '.' &&
  value !== '..';

/** What the real service's request check (`passRequest`) would refuse, as readable problems. */
function refusals(body: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (body.v !== 1) problems.push(`v ${JSON.stringify(body.v)}`);
  if (!KINDS.includes(body.kind as string)) problems.push(`kind ${String(body.kind)}`);
  const keys = Object.keys(body).sort().join(',');
  if (keys !== 'kind,proof,v' && keys !== 'kind,lookup,v') problems.push(`body keys ${keys}`);
  if (body.kind === 'recheck' && keys !== 'kind,lookup,v')
    problems.push('a recheck without lookup');
  const proof = body.proof as Record<string, unknown> | undefined;
  if (proof === undefined) return problems;
  if (body.kind === 'recheck') problems.push('a recheck with a proof');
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

/** An unsigned `header.payload.signature` proof with a fabricated payload. */
export function appleProof(fields: {
  otid: string;
  tid: string;
  environment?: 'Production' | 'Sandbox';
  appAccountToken?: string;
}): string {
  const payload: Record<string, unknown> = {
    originalTransactionId: fields.otid,
    transactionId: fields.tid,
    environment: fields.environment ?? 'Production',
    productId: PASS_PRODUCT,
    signedDate: 1_780_000_000_000,
  };
  if (fields.appAccountToken !== undefined) payload.appAccountToken = fields.appAccountToken;
  return [
    toBase64url(JSON.stringify({ alg: 'ES256', x5c: ['fake'] })),
    toBase64url(JSON.stringify(payload)),
    'fake-signature',
  ].join('.');
}

export interface AnswerFields {
  environment?: PassEnvironment;
  state?: 'purchased' | 'refunded' | 'pending';
  binding?: string | null;
  orderId?: string | null;
  acknowledged?: boolean;
  purchasedAt?: string | null;
  productId?: string;
}

/**
 * The service's ten-key answer to a proof call, as it would compute it: the id from the platform,
 * environment, product and the Apple original transaction id or the Play token; the reference as
 * the Apple transaction id or the token.
 */
export function answerTo(call: StubCall, fields: AnswerFields = {}): Record<string, unknown> {
  const proof = call.proof;
  if (proof === undefined) throw new Error('not a proof call');
  const productId = fields.productId ?? PASS_PRODUCT;
  let environment: PassEnvironment = fields.environment ?? 'production';
  let idReference: string;
  let reference: string;
  if (proof.platform === 'ios') {
    const payload = JSON.parse(fromBase64url(proof.signedTransaction!.split('.')[1]!)) as {
      originalTransactionId: string;
      transactionId: string;
      environment: string;
    };
    if (fields.environment === undefined)
      environment = payload.environment === 'Sandbox' ? 'test' : 'production';
    idReference = payload.originalTransactionId;
    reference = payload.transactionId;
  } else {
    idReference = proof.purchaseToken!;
    reference = proof.purchaseToken!;
  }
  return {
    id: serviceId(proof.platform, environment, productId, idReference),
    platform: proof.platform,
    environment,
    productId,
    reference,
    orderId: fields.orderId ?? null,
    binding: fields.binding === undefined ? null : fields.binding,
    purchasedAt: fields.purchasedAt === undefined ? '2026-09-09T08:00:00.000Z' : fields.purchasedAt,
    acknowledged: fields.acknowledged ?? false,
    state: fields.state ?? 'purchased',
  };
}

export const ok = (
  call: StubCall,
  fields: AnswerFields = {},
): { status: number; body: unknown } => ({
  status: 200,
  body: answerTo(call, fields),
});

/** Thrown by `handle` for a `drop` answer; a service binding passes it on as a failed fetch. */
class Dropped extends Error {}

export async function startPassStub(): Promise<PassStub> {
  const calls: StubCall[] = [];
  const problems: string[] = [];
  let responder: Responder = () => ({ status: 503, body: { error: 'purchase-unavailable' } });
  let gate: Promise<void> | null = null;
  let open = (): void => {};

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (request.method !== 'POST') problems.push(`method ${request.method}`);
    if (url.pathname !== PATH) problems.push(`path ${url.pathname}`);
    if (url.search !== '') problems.push('a query');
    if (request.headers.get('origin') !== null) problems.push('an origin header');
    if (request.headers.get('authorization') !== `Bearer ${PASS_VERIFICATION_SECRET}`)
      problems.push('another bearer key');
    if (!(request.headers.get('content-type') ?? '').startsWith('application/json'))
      problems.push('another content type');
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    problems.push(...refusals(body));
    const proof = body.proof as Record<string, unknown> | undefined;
    const call: StubCall = {
      v: body.v,
      kind: String(body.kind),
      ...(proof === undefined ? {} : { proof: proof as unknown as StubProof }),
      ...(body.lookup === undefined ? {} : { lookup: body.lookup as StubCall['lookup'] }),
    };
    calls.push(call);
    if (gate !== null) await gate;
    const answer = await responder(call);
    if (answer === 'drop') throw new Dropped();
    const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
    return new Response(text, {
      status: answer.status,
      headers: {
        'content-type':
          typeof answer.body === 'string' ? 'text/html' : 'application/json; charset=utf-8',
      },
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
