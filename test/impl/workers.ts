/**
 * The Cloudflare deployment for the contract tests: the bundle wrangler
 * built (test/workers/globalSetup.ts) in Miniflare's workerd, with the
 * Durable Object persisted to a temp directory so `reopen()` — a restart
 * with new bindings — keeps the club like a redeploy would.
 *
 * Two things the Node harness injects directly travel as bindings here:
 * `CLUB_TRUST_PROXY=1`, because workerd (unlike Cloudflare) cannot vary the
 * client address, so the tests name it with `X-Forwarded-For` as they do on
 * Node; and `CLUB_TEST_MODE=1`, which makes the object take its clock from
 * `X-Club-Test-Now` (src/worker/env.ts). Neither is set in wrangler.toml.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions, type V4WorkerOptions } from 'miniflare';
import {
  DEFAULTS,
  MANAGED_ADMIN_KEY,
  MANAGED_SECRET,
  apiCaller,
  newClock,
  passVars,
  type ServerOptions,
  type TestServer,
} from '../helpers.js';
import { OPTIONS_FILE, OUT_DIR, ROOT } from '../workers/globalSetup.js';

type Bindings = Record<string, string>;

/** The stub of the options in force when the request arrives, so `reopen` may replace it. */
const stub = (options: ServerOptions) => {
  if (options.passes === null) throw new Error('passes are not configured');
  return options.passes.stub;
};

function bindingsFor(options: ServerOptions): Bindings {
  const bindings: Bindings = {
    CLUB_SECRET: 'test-secret',
    CLUB_TRUST_PROXY: '1',
    CLUB_TEST_MODE: '1',
    CLUB_LIMITS: JSON.stringify(options.limits),
    CLUB_CORS_ORIGINS: options.corsOrigins.join(','),
    CLUB_HOSTING_PROVIDER: options.hosting.provider ?? '',
    CLUB_HOSTING_MANAGE_URL: options.hosting.manageUrl ?? '',
  };
  if (options.objectName !== null) bindings.CLUB_OBJECT_NAME = options.objectName;
  if (options.openJoin) bindings.CLUB_OPEN_JOIN = '1';
  if (options.onlineVerificationSecret)
    bindings.CLUB_ONLINE_VERIFICATION_SECRET = options.onlineVerificationSecret;
  if (options.setupKey !== null) bindings.CLUB_SETUP_KEY = options.setupKey;
  if (options.publicOrigin !== null) bindings.CLUB_PUBLIC_ORIGIN = options.publicOrigin;
  Object.assign(bindings, options.appLinks);
  if (options.managed) {
    bindings.CLUB_MANAGED_ENABLED = '1';
    bindings.CLUB_MANAGED_SECRET = MANAGED_SECRET;
    bindings.CLUB_MANAGED_ADMIN_KEY = MANAGED_ADMIN_KEY;
  }
  if (options.passes !== null) Object.assign(bindings, passVars(options.passes));
  return bindings;
}

export async function startWorkersServer(overrides: Partial<ServerOptions>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'sg-club-do-'));
  const clock = newClock();
  let options: ServerOptions = { ...DEFAULTS, ...overrides };
  const fromWrangler = JSON.parse(readFileSync(OPTIONS_FILE, 'utf8')) as V4WorkerOptions;

  const miniflareOptions = () =>
    convertV4MiniflareOptions({
      workers: [
        {
          ...fromWrangler,
          rootPath: ROOT,
          modulesRoot: ROOT,
          modules: true,
          scriptPath: join(OUT_DIR, 'index.js'),
          // wrangler.toml's [vars] are replaced, not merged: the tests choose every value.
          bindings: bindingsFor(options),
          // The verification service as a service binding, the way a deployment reaches it;
          // only the path and query of the request reach the stub.
          ...(options.passes === null
            ? {}
            : {
                serviceBindings: {
                  PASS_VERIFIER: (request: Request) => stub(options).handle(request),
                },
              }),
        } as V4WorkerOptions,
      ],
      durableObjectsPersist: dir,
    });

  const mf = new Miniflare(miniflareOptions());
  let url = (await mf.ready).origin;

  return {
    get url() {
      return url;
    },
    clock,
    api: apiCaller(
      () => url,
      () => ({ 'X-Club-Test-Now': clock.now.toISOString() }),
    ),
    settle: () => Promise.resolve(),
    async reopen(next = {}) {
      options = { ...options, ...next };
      await mf.setOptions(miniflareOptions());
      url = (await mf.ready).origin;
    },
    async close() {
      await mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
