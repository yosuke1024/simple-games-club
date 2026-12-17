/** The Node server for the contract tests: `createApp` on a SQLite file in a temp directory. */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../src/app.js';
import { appLinksFrom } from '../../src/http/appLinks.js';
import type { Config } from '../../src/config.js';
import { openDatabase, type NodeDatabase } from '../../src/db/database.js';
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

export async function startNodeServer(overrides: Partial<ServerOptions>): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'sg-club-'));
  const clock = newClock();
  let options: ServerOptions = { ...DEFAULTS, ...overrides };
  let db: NodeDatabase | null = null;
  let server: Server | null = null;
  let url = '';
  let closeApp = (): void => {};
  let settleApp = (): Promise<void> => Promise.resolve();

  const listen = async (): Promise<void> => {
    const config: Config = {
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      webDir: options.webDir ?? join(dir, 'web-missing'),
      setupKey: options.setupKey,
      secret: 'test-secret',
      publicOrigin: options.publicOrigin,
      corsOrigins: options.corsOrigins,
      hosting: options.hosting,
      openJoin: options.openJoin,
      onlineVerificationSecret: options.onlineVerificationSecret,
      trustProxy: true,
      log: false,
      appLinks: appLinksFrom(options.appLinks),
      managedHosting: options.managed
        ? {
            secret: MANAGED_SECRET,
            adminKey: MANAGED_ADMIN_KEY,
            corsOrigins: options.corsOrigins,
          }
        : null,
      passEnv:
        options.passes === null
          ? {}
          : {
              ...passVars(options.passes),
              CLUB_PASS_VERIFICATION_URL: options.passes.stub.url,
            },
    };
    db = openDatabase(join(dir, 'club.sqlite'));
    const app = createApp({
      config,
      db: db.driver,
      now: () => new Date(clock.now),
      limits: options.limits,
    });
    closeApp = app.close;
    settleApp = app.settle;
    server = createServer(app.handle);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    url = `http://127.0.0.1:${address.port}`;
  };

  const stop = async (): Promise<void> => {
    if (server !== null) {
      const closing = server;
      server = null;
      await new Promise<void>((resolve, reject) =>
        closing.close((error) => (error ? reject(error) : resolve())),
      );
    }
    // As the server's shutdown does: no re-check writes to a registry that is already closed.
    await settleApp();
    closeApp();
    db?.close();
    db = null;
  };

  await listen();

  return {
    get url() {
      return url;
    },
    clock,
    api: apiCaller(() => url),
    settle: () => settleApp(),
    async reopen(next = {}) {
      await stop();
      options = { ...options, ...next };
      await listen();
    },
    async close() {
      await stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
