/**
 * A real server on a random port, per test, for whichever deployment
 * `CLUB_IMPL` names (vitest.config.ts): the Node process (test/impl/node.ts)
 * or the Worker and its Durable Object in workerd (test/impl/workers.ts).
 * Nothing is mocked: requests go over HTTP and rows go into SQLite. The
 * clock is the one injectable, so a test can walk past an owner link's expiry.
 */
import type { HostingConfig } from '../src/api/deps.js';
import type { Limits } from '../src/limits.js';
import type { PassStub } from './passStub.js';

export const SETUP_KEY = 'test-setup-key-0123456789abcdef';
export const START = new Date('2026-09-09T09:00:00.000Z');
export const MANAGED_ADMIN_KEY = 'test-managed-operator-key-0123456789abcdef';
export const MANAGED_SECRET = 'test-managed-directory-secret-0123456789abcdef';
// The pass settings' fixed fake values (src/managed/pass.ts); no deployment uses them.
export const PASS_VERIFICATION_SECRET = 'test-pass-verification-secret-0123456789';
export const PASS_SEALING_SECRET = 'test-pass-sealing-secret-0123456789abcdef';
export const PASS_PRODUCT = 'club_pass_12m';

export interface RequestInit_ {
  method?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Raw body: skips JSON encoding (for the size and content-type tests). */
  raw?: string;
}

export interface Reply {
  status: number;
  headers: Headers;
  // Contract tests read arbitrary JSON; the shape is what each test asserts.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
  text: string;
}

export interface Clock {
  now: Date;
  advance(ms: number): void;
}

export interface TestServer {
  url: string;
  clock: Clock;
  api(path: string, init?: RequestInit_): Promise<Reply>;
  /**
   * Node: resolves once the work earlier answers did not wait for (pass re-checks) has finished.
   * Workers: that work runs under the Durable Object's `waitUntil`, which nothing outside workerd
   * can await, so this resolves at once and a test polls for the result instead.
   */
  settle(): Promise<void>;
  /** Restarts the server on the same database, optionally with new env-like settings. */
  reopen(overrides?: Partial<ServerOptions>): Promise<void>;
  close(): Promise<void>;
}

export interface ServerOptions {
  setupKey: string | null;
  limits: Partial<Limits>;
  webDir: string | null;
  publicOrigin: string | null;
  corsOrigins: string[];
  hosting: HostingConfig;
  openJoin: boolean;
  onlineVerificationSecret: string | null;
  /** Workers only: the Durable Object's name (`CLUB_OBJECT_NAME`); Node ignores it. */
  objectName: string | null;
  managed: boolean;
  /** The app-link variables (src/http/appLinks.ts), as a deployment would set them. */
  appLinks: Record<string, string>;
  /**
   * Managed only: the pass settings, with the fake verification service each runtime reaches
   * (a URL on Node, a service binding on Workers). Null leaves passes unconfigured.
   */
  passes: PassOptions | null;
}

export interface PassOptions {
  stub: PassStub;
  /** `CLUB_PASS_SALES`, as written; absent means open. */
  sales?: string;
  /** `CLUB_PASS_TEST_PURCHASES`, as written; absent refuses test purchases. */
  testPurchases?: string;
  proofHours?: number;
  capPercent?: number;
  /** `CLUB_PASS_PRODUCT_IOS` / `_ANDROID`; both `PASS_PRODUCT` when absent. */
  products?: { ios: string; android: string };
  /**
   * Names left unset, as on a deployment whose secrets are not put yet: the service is reachable
   * (the URL, or the binding) while the settings are not complete.
   */
  omit?: readonly string[];
}

/** The `CLUB_PASS_*` strings a deployment would set for `passes`, the target left out. */
export function passVars(passes: PassOptions): Record<string, string> {
  const vars: Record<string, string> = {
    CLUB_PASS_VERIFICATION_SECRET: PASS_VERIFICATION_SECRET,
    CLUB_PASS_SEALING_SECRET: PASS_SEALING_SECRET,
    CLUB_PASS_PRODUCT_IOS: passes.products?.ios ?? PASS_PRODUCT,
    CLUB_PASS_PRODUCT_ANDROID: passes.products?.android ?? PASS_PRODUCT,
  };
  if (passes.sales !== undefined) vars.CLUB_PASS_SALES = passes.sales;
  if (passes.testPurchases !== undefined) vars.CLUB_PASS_TEST_PURCHASES = passes.testPurchases;
  if (passes.proofHours !== undefined)
    vars.CLUB_PASS_RECOVER_PROOF_HOURS = String(passes.proofHours);
  if (passes.capPercent !== undefined) vars.CLUB_PASS_CAP_PERCENT = String(passes.capPercent);
  for (const name of passes.omit ?? []) delete vars[name];
  return vars;
}

export const DEFAULTS: ServerOptions = {
  setupKey: SETUP_KEY,
  limits: {},
  webDir: null,
  publicOrigin: null,
  corsOrigins: [],
  hosting: { provider: null, manageUrl: null },
  openJoin: false,
  onlineVerificationSecret: null,
  objectName: null,
  managed: false,
  appLinks: {},
  passes: null,
};

export const newClock = (): Clock => ({
  now: new Date(START),
  advance(ms: number) {
    this.now = new Date(this.now.getTime() + ms);
  },
});

/** The `api()` of a TestServer: JSON in, status + headers + parsed JSON out. */
export const apiCaller =
  (url: () => string, extraHeaders: () => Record<string, string> = () => ({})) =>
  async (path: string, init: RequestInit_ = {}): Promise<Reply> => {
    const headers: Record<string, string> = { ...extraHeaders(), ...init.headers };
    if (init.token !== undefined) headers.Authorization = `Bearer ${init.token}`;
    let body: string | undefined;
    if (init.raw !== undefined) {
      body = init.raw;
    } else if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.body);
    }
    const response = await fetch(`${url()}${path}`, {
      method: init.method ?? (body === undefined ? 'GET' : 'POST'),
      headers,
      body,
    });
    const text = await response.text();
    const isJson = (response.headers.get('content-type') ?? '').startsWith('application/json');
    return {
      status: response.status,
      headers: response.headers,
      json: isJson && text !== '' ? JSON.parse(text) : null,
      text,
    };
  };

export async function startServer(overrides: Partial<ServerOptions> = {}): Promise<TestServer> {
  if (process.env.CLUB_IMPL === 'workers') {
    const { startWorkersServer } = await import('./impl/workers.js');
    return startWorkersServer(overrides);
  }
  const { startNodeServer } = await import('./impl/node.js');
  return startNodeServer(overrides);
}

export interface Session {
  token: string;
  memberId: string;
  clubId: string;
}

/** `POST /claim` with the test setup key — the first owner. */
export async function claimOwner(server: TestServer, nickname = 'Yoh'): Promise<Session> {
  const reply = await server.api('/api/v1/claim', { body: { setupKey: SETUP_KEY, nickname } });
  if (reply.status !== 201) throw new Error(`claim failed: ${reply.status} ${reply.text}`);
  return {
    token: reply.json.memberToken,
    memberId: reply.json.member.id,
    clubId: reply.json.club.id,
  };
}

/** Joins through the current member invite. */
export async function joinMember(
  server: TestServer,
  owner: Session,
  nickname = 'Ken',
  ip = '203.0.113.10',
): Promise<Session> {
  const invite = await server.api('/api/v1/invite', { token: owner.token });
  if (invite.status !== 200) throw new Error(`invite failed: ${invite.status} ${invite.text}`);
  const reply = await server.api('/api/v1/join', {
    body: { inviteToken: invite.json.token, nickname },
    headers: { 'X-Forwarded-For': ip },
  });
  if (reply.status !== 201) throw new Error(`join failed: ${reply.status} ${reply.text}`);
  return {
    token: reply.json.memberToken,
    memberId: reply.json.member.id,
    clubId: reply.json.club.id,
  };
}
