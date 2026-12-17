/** Node carries the same managed controller and tenant service as the Worker. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.js';
import { openDatabase, type NodeDatabase } from '../db/database.js';
import type { SqlDriver } from '../db/driver.js';
import { createManagedApi, type ManagedApi } from './api.js';
import { passSettingsFrom } from './pass.js';
import { PassLedger, type Atomic } from './passLedger.js';
import type { PassFetch } from './passVerifier.js';
import { ManagedStore } from './store.js';
import { ManagedTenant } from './tenant.js';

/**
 * One registry connection and one JavaScript thread: with no `await` inside the block, nothing
 * else can run on the connection between `BEGIN` and `COMMIT`. `COMMIT` sits inside the `try`,
 * so a failed commit is rolled back too and the connection never stays inside a transaction.
 */
export const nodeAtomic =
  (driver: SqlDriver): Atomic =>
  (fn) => {
    driver.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      if (result instanceof Promise) throw new Error('atomic block must be synchronous');
      driver.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        driver.exec('ROLLBACK');
      } catch {
        // SQLite may already have rolled back; the original error is the one that matters.
      }
      throw error;
    }
  };

export function createNodeManaged(
  config: Config,
): { api: ManagedApi; close(): void; settle(): Promise<void> } | null {
  const managed = config.managedHosting;
  if (managed === undefined || managed === null) return null;
  const dir = join(config.dataDir, 'managed');
  mkdirSync(dir, { recursive: true });
  const registry = openDatabase(join(dir, 'directory.sqlite'));
  const tenants = new Map<string, { db: NodeDatabase; tenant: ManagedTenant }>();
  const tenant = (id: string): ManagedTenant => {
    // Only registry-issued ids reach the transport. Keep the filesystem boundary explicit.
    if (!/^c_[A-Za-z0-9_-]{12}$/.test(id)) throw new Error('invalid tenant id');
    let value = tenants.get(id);
    if (value === undefined) {
      const db = openDatabase(join(dir, `${id}.sqlite`));
      value = { db, tenant: new ManagedTenant(db.driver, { ...config, secret: managed.secret }) };
      tenants.set(id, value);
    }
    return value.tenant;
  };
  // After the store: its legacy migration renames `managed_owners`, which the pass tables reference.
  const store = new ManagedStore(registry.driver);
  const ledger = new PassLedger(registry.driver, nodeAtomic(registry.driver));
  const settings = passSettingsFrom(config.passEnv ?? {}, managed, false);
  const verifier: PassFetch | null =
    settings.url === null ? null : (url, init) => globalThis.fetch(url, init);
  // Work an answer did not wait for (the pass re-checks), kept so shutdown can wait for it before
  // the registry closes. A task never rejects; the handlers below only keep the set tidy.
  const running = new Set<Promise<void>>();
  const api = createManagedApi({
    store,
    config: managed,
    passes: { ledger, settings, verifier },
    defer: (task) => {
      const promise = task();
      running.add(promise);
      const done = (): void => {
        running.delete(promise);
      };
      promise.then(done, done);
    },
    transport: {
      initialize: async (input) => tenant(input.club.id).initialize(input),
      connect: async (id, credential) => tenant(id).connect(credential),
      describe: async (id) => tenant(id).describe(),
      rekeyOwner: async (id, credential) => tenant(id).rekeyOwner(credential),
      authorizeOwner: async (id, token, credential) => tenant(id).authorizeOwner(token, credential),
      admits: async (id, requestId, now) => tenant(id).approvalAdmits(requestId, now),
      request: (id, request, credential) => tenant(id).handle(request, credential),
    },
  });
  return {
    api,
    async settle() {
      // A task may start another only through a request, but loop anyway until none is left.
      while (running.size > 0) await Promise.allSettled([...running]);
    },
    close() {
      for (const entry of tenants.values()) entry.db.close();
      tenants.clear();
      registry.close();
    },
  };
}
