/**
 * The pass ledger and its synchronous blocks on a real registry file: the tables, the
 * transaction helper, the refund rule replayed against stored rows, the counters' order and the
 * deletion runbook. Node only (it opens node:sqlite by hand).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { openDatabase, type NodeDatabase } from '../src/db/database.js';
import type { SqlDriver } from '../src/db/driver.js';
import { unauthorized } from '../src/http/errors.js';
import type { ApiRequest } from '../src/http/api.js';
import { createManagedApi } from '../src/managed/api.js';
import { createNodeManaged, nodeAtomic } from '../src/managed/node.js';
import {
  candidateId,
  capsFor,
  orderKey,
  passBinding,
  passSettingsFrom,
  type PassEnvironment,
  type PassPlatform,
  type PassSettings,
} from '../src/managed/pass.js';
import {
  PassLedger,
  type Atomic,
  type CounterKey,
  type CounterTake,
} from '../src/managed/passLedger.js';
import {
  applyBody,
  leaseRechecks,
  lightPathBody,
  onRecheckError,
  recoverBody,
  revokeBody,
  takeActivateCounters,
  takeRecoverCounters,
  type Defer,
  type PassBlockDeps,
} from '../src/managed/passRoutes.js';
import type { PassAnswer, PassFetch } from '../src/managed/passVerifier.js';
import { ManagedStore, type ManagedOwner } from '../src/managed/store.js';
import { ManagedTenant, type ManagedTransport } from '../src/managed/tenant.js';
import {
  MANAGED_ADMIN_KEY,
  MANAGED_SECRET,
  PASS_SEALING_SECRET,
  passVars,
  startServer,
  type Reply,
} from './helpers.js';
import {
  appleProof,
  lookupOk,
  ok,
  startPassStub,
  type AnswerFields,
  type PassStub,
  type StubAnswer,
  type StubCall,
} from './passStub.js';

// Every proof, token and id below is fabricated; none was ever a real purchase.
const SECRET = 'managed-pass-store-test-secret-0123456789';
const PRODUCT = 'club_pass_12m';
const TOKEN = 'fake-purchase-token-0001';
const TOKEN_2 = 'fake-purchase-token-0002';
const TOKEN_3 = 'fake-purchase-token-0003';
const OTID = '2000000000000001';
const TID = '2000000000000002';
const SEALED = 'fake-sealed-reference';
const ORDER_KEY = 'fake-order-key';

const iso = (text: string) => new Date(text).toISOString();
const at = (text: string) => new Date(text);

let dir = '';
const databases: NodeDatabase[] = [];
let consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sg-club-pass-store-'));
  consoleSpies = [
    vi.spyOn(console, 'error').mockImplementation(() => undefined),
    vi.spyOn(console, 'log').mockImplementation(() => undefined),
    vi.spyOn(console, 'warn').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  // Nothing in the ledger or its blocks writes a log line, least of all a store reference.
  for (const spy of consoleSpies) {
    const printed = JSON.stringify(spy.mock.calls);
    for (const secret of [TOKEN, TOKEN_2, TOKEN_3, OTID, TID, SEALED]) {
      expect(printed).not.toContain(secret);
    }
  }
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

let registries = 0;
function registryPath(): string {
  registries += 1;
  return join(dir, `directory-${registries}.sqlite`);
}

function open(path = registryPath()): { db: NodeDatabase; path: string } {
  const db = openDatabase(path);
  databases.push(db);
  return { db, path };
}

interface Registry extends PassBlockDeps {
  driver: SqlDriver;
  path: string;
  atomic: PassLedger['atomic'];
}

function registry(driver?: SqlDriver): Registry {
  const { db, path } = open();
  const sql = driver ?? db.driver;
  const store = new ManagedStore(sql);
  const ledger = new PassLedger(sql, nodeAtomic(sql));
  return { driver: sql, path, store, ledger, atomic: ledger.atomic };
}

/** A driver that forwards to a real one, so a test can fail one chosen statement. */
function forwarding(base: SqlDriver): SqlDriver {
  return {
    exec: (script) => base.exec(script),
    run: (sql, ...params) => base.run(sql, ...params),
    get: (sql, ...params) => base.get(sql, ...params),
    all: (sql, ...params) => base.all(sql, ...params),
  };
}

let owners = 0;
function addOwner(
  reg: Registry,
  entitlement: { plan: 'trial' | 'basic'; validUntil: string | null } = {
    plan: 'trial',
    validUntil: null,
  },
): ManagedOwner {
  owners += 1;
  const serial = String(owners).padStart(12, '0');
  const owner: ManagedOwner = {
    id: `o_${serial}`,
    reference: `reference-${serial}`,
    plan: entitlement.plan,
    validUntil: entitlement.validUntil,
    tokenHash: `token-hash-${serial}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    credentialVersion: 1,
  };
  reg.store.addOwner(owner);
  reg.ledger.saveBinding(passBinding(SECRET, owner.id), owner.id);
  return owner;
}

function android(
  token: string,
  binding: string | null,
  options: { environment?: PassEnvironment; state?: PassAnswer['state'] } = {},
): PassAnswer {
  const environment = options.environment ?? 'production';
  return {
    id: candidateId('android', environment, PRODUCT, token),
    platform: 'android',
    environment,
    productId: PRODUCT,
    reference: token,
    orderId: null,
    binding,
    purchasedAt: '2026-01-01T00:00:00.000Z',
    acknowledged: false,
    state: options.state ?? 'purchased',
  };
}

function ios(otid: string, tid: string, binding: string | null): PassAnswer {
  return {
    id: candidateId('ios', 'production', PRODUCT, otid),
    platform: 'ios' as PassPlatform,
    environment: 'production',
    productId: PRODUCT,
    reference: tid,
    orderId: null,
    binding,
    purchasedAt: '2026-01-01T00:00:00.000Z',
    acknowledged: true,
    state: 'purchased',
  };
}

const bindingOf = (owner: ManagedOwner) => passBinding(SECRET, owner.id);

function apply(reg: Registry, owner: ManagedOwner, v: PassAnswer, now: string) {
  return reg.atomic(() => applyBody(reg, owner.id, v, SEALED, null, at(now)));
}

const tables = (driver: SqlDriver) =>
  driver
    .all(`SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name`)
    .map((row) => String(row.name));

const PASS_OBJECTS = [
  'managed_pass_bindings',
  'managed_pass_counters',
  'managed_pass_marks',
  'managed_pass_marks_owner',
  'managed_pass_marks_pass',
  'managed_passes',
  'managed_passes_due',
  'managed_passes_expiry',
  'managed_passes_order',
  'managed_passes_owner',
];

const counters = (driver: SqlDriver) =>
  driver.all('SELECT bucket, subject, period, count FROM managed_pass_counters ORDER BY 1, 2, 3');

/** A registry from before the self-service plans, with one Basic contract. */
const LEGACY_REGISTRY = `
  CREATE TABLE managed_owners (
    id TEXT PRIMARY KEY, reference TEXT NOT NULL UNIQUE,
    plan TEXT NOT NULL CHECK (plan = 'basic'), valid_until TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
    credential_version INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE managed_clubs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL REFERENCES managed_owners(id), client_id TEXT NOT NULL,
    name TEXT NOT NULL, nickname TEXT NOT NULL, created_at TEXT NOT NULL,
    member_count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'provisioning',
    visibility TEXT NOT NULL DEFAULT 'private', approval_required INTEGER NOT NULL DEFAULT 0,
    allowed_game_ids TEXT, listed INTEGER NOT NULL DEFAULT 0, UNIQUE(owner_id, client_id)
  );
  CREATE INDEX managed_clubs_owner ON managed_clubs(owner_id, seq);
  CREATE INDEX managed_clubs_directory ON managed_clubs(listed, seq);
  INSERT INTO managed_owners VALUES ('o_legacy000001', 'legacy-reference', 'basic',
    '2026-11-23T12:00:00.000Z', 'legacy-hash', '2026-10-23T12:00:00.000Z', 7);
`;

/** The pass tables exist and point at the current owners table, not the renamed legacy one. */
function expectPassTablesOnOwners(driver: SqlDriver): void {
  expect(tables(driver)).toEqual(expect.arrayContaining(PASS_OBJECTS));
  expect(tables(driver)).not.toContain('managed_owners_v1');
  for (const table of ['managed_passes', 'managed_pass_bindings', 'managed_pass_marks']) {
    expect(driver.all(`PRAGMA foreign_key_list(${table})`).map((row) => row.table)).toEqual(
      ['managed_owners'].concat(table === 'managed_pass_marks' ? ['managed_passes'] : []).sort(),
    );
  }
  expect(driver.all('PRAGMA foreign_key_check')).toEqual([]);
}

describe('pass ledger tables', () => {
  it('creates the four tables and their indexes on a fresh registry, and again harmlessly', () => {
    const reg = registry();
    expect(tables(reg.driver)).toEqual(expect.arrayContaining(PASS_OBJECTS));
    const owner = addOwner(reg);
    expect(apply(reg, owner, android(TOKEN, bindingOf(owner)), '2026-03-01T00:00:00Z')).toEqual({
      kind: 'applied',
    });
    const again = new PassLedger(reg.driver, nodeAtomic(reg.driver));
    expect(again.passesOf(owner.id)).toHaveLength(1);
    expect(again.bindingOf(owner.id)).toBe(bindingOf(owner));
    expect(
      tables(reg.driver).filter((name) => name.includes('pass') && !name.startsWith('sqlite_')),
    ).toEqual(PASS_OBJECTS);
  });

  it('is created after the legacy registry migration, referencing the renamed owners table', () => {
    const { db } = open();
    db.driver.exec(LEGACY_REGISTRY);
    const store = new ManagedStore(db.driver);
    const ledger = new PassLedger(db.driver, nodeAtomic(db.driver));
    expectPassTablesOnOwners(db.driver);
    const reg: Registry = { driver: db.driver, path: '', store, ledger, atomic: ledger.atomic };
    const owner = store.owner('o_legacy000001')!;
    ledger.saveBinding(bindingOf(owner), owner.id);
    expect(apply(reg, owner, android(TOKEN, bindingOf(owner)), '2026-03-01T00:00:00Z')).toEqual({
      kind: 'applied',
    });
    // A Basic contract's new pass starts at its current expiry.
    expect(ledger.passesOf(owner.id)[0]).toMatchObject({
      startsAt: '2026-11-23T12:00:00.000Z',
      endsAt: '2027-11-23T12:00:00.000Z',
    });
    expect(store.owner(owner.id)?.validUntil).toBe('2027-11-23T12:00:00.000Z');
    expect(db.driver.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('is created after the legacy migration by the Node service itself', () => {
    const dataDir = mkdtempSync(join(dir, 'node-'));
    mkdirSync(join(dataDir, 'managed'));
    const file = join(dataDir, 'managed', 'directory.sqlite');
    const legacy = new DatabaseSync(file);
    legacy.exec(LEGACY_REGISTRY);
    legacy.close();
    const service = createNodeManaged({
      ...loadConfig({ CLUB_DATA_DIR: dataDir, CLUB_SECRET: 'node-service-test-secret' }),
      managedHosting: { secret: MANAGED_SECRET, adminKey: MANAGED_ADMIN_KEY, corsOrigins: [] },
      passEnv: {},
    });
    expect(service).not.toBeNull();
    service!.close();
    const { db } = open(file);
    expectPassTablesOnOwners(db.driver);
    expect(db.driver.get('SELECT id FROM managed_owners')).toEqual({ id: 'o_legacy000001' });
  });

  it('refuses an applied row without its interval and allows a detached one', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const insert = (values: string) =>
      reg.driver.run(
        `INSERT INTO managed_passes (id, owner_id, platform, environment, product_id,
          reference_sealed, applied_at, starts_at, ends_at, state, verified_at) VALUES ${values}`,
      );
    const id = (n: number) => String(n).padStart(32, '0');
    const now = `'2026-03-01T00:00:00.000Z'`;
    expect(() =>
      insert(
        `('${id(1)}', '${owner.id}', 'ios', 'production', 'p', 'sealed', ${now}, NULL, ${now}, 'applied', ${now})`,
      ),
    ).toThrow(/CHECK/);
    // Applied on a live contract without its sealed reference: nothing could ask the store again.
    expect(() =>
      insert(
        `('${id(2)}', '${owner.id}', 'ios', 'production', 'p', NULL, ${now}, ${now}, ${now}, 'applied', ${now})`,
      ),
    ).toThrow(/CHECK/);
    insert(
      `('${id(3)}', NULL, 'ios', 'production', 'p', NULL, ${now}, ${now}, ${now}, 'applied', ${now})`,
    );
    insert(`('${id(4)}', NULL, 'android', 'test', 'p', NULL, NULL, NULL, NULL, 'revoked', ${now})`);
    expect(reg.ledger.pass(id(3))).toMatchObject({ ownerId: null, state: 'applied' });
    // The id is a lower-case hex hash; a binding is an upper-case UUID; a mark names one thing.
    expect(() =>
      insert(
        `('${id(5).toUpperCase().replace(/0/g, 'A')}', NULL, 'ios', 'test', 'p', NULL, NULL, NULL, NULL, 'revoked', ${now})`,
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      reg.driver.run(
        'INSERT INTO managed_pass_bindings (binding, owner_id) VALUES (?, ?)',
        bindingOf(owner).toLowerCase(),
        owner.id,
      ),
    ).toThrow(/CHECK/);
    // saveBinding ignores only a second copy, never a malformed value.
    expect(() => reg.ledger.saveBinding(bindingOf(owner).toLowerCase(), owner.id)).toThrow(/CHECK/);
    reg.ledger.saveBinding(bindingOf(owner), owner.id);
    const other = addOwner(reg);
    reg.ledger.saveBinding(bindingOf(other), owner.id);
    expect(reg.ledger.bindingOf(owner.id)).toBe(bindingOf(owner));
    expect(() =>
      reg.driver.run(
        `INSERT INTO managed_pass_marks (kind, pass_id, owner_id, created_at)
        VALUES ('refund_review', ?, ?, ${now})`,
        id(3),
        owner.id,
      ),
    ).toThrow(/CHECK/);
  });
});

describe('the atomic helper', () => {
  it('rolls the whole apply back when its contract update fails, and closes the transaction', () => {
    const { db } = open();
    let fail = true;
    const driver = forwarding(db.driver);
    driver.run = (sql, ...params) => {
      if (fail && sql.startsWith('UPDATE managed_owners')) throw new Error('simulated failure');
      db.driver.run(sql, ...params);
    };
    const store = new ManagedStore(driver);
    const ledger = new PassLedger(driver, nodeAtomic(driver));
    const reg: Registry = { driver, path: '', store, ledger, atomic: ledger.atomic };
    const owner = addOwner(reg);
    const v = android(TOKEN, bindingOf(owner));
    expect(() => apply(reg, owner, v, '2026-03-01T00:00:00Z')).toThrow('simulated failure');
    expect(ledger.pass(v.id)).toBeNull();
    expect(store.owner(owner.id)).toMatchObject({ plan: 'trial', validUntil: null });
    fail = false;
    expect(apply(reg, owner, v, '2026-03-01T00:00:00Z')).toEqual({ kind: 'applied' });
    expect(store.owner(owner.id)).toMatchObject({
      plan: 'basic',
      validUntil: '2027-03-01T00:00:00.000Z',
    });
  });

  it('rolls back a failed commit, rethrows its error, and leaves the connection usable', () => {
    const { db } = open();
    let failCommit = true;
    const driver = forwarding(db.driver);
    driver.exec = (script) => {
      if (failCommit && script === 'COMMIT') {
        failCommit = false;
        throw new Error('simulated commit failure');
      }
      db.driver.exec(script);
    };
    const store = new ManagedStore(driver);
    const ledger = new PassLedger(driver, nodeAtomic(driver));
    const reg: Registry = { driver, path: '', store, ledger, atomic: ledger.atomic };
    const owner = addOwner(reg);
    const v = android(TOKEN, bindingOf(owner));
    expect(() => apply(reg, owner, v, '2026-03-01T00:00:00Z')).toThrow('simulated commit failure');
    expect(ledger.pass(v.id)).toBeNull();
    expect(store.owner(owner.id)?.validUntil).toBeNull();
    // No "cannot start a transaction within a transaction".
    expect(apply(reg, owner, v, '2026-03-01T00:00:00Z')).toEqual({ kind: 'applied' });
    expect(ledger.pass(v.id)?.state).toBe('applied');
  });

  it('refuses an asynchronous block and writes nothing of it', () => {
    const reg = registry();
    const owner = addOwner(reg);
    expect(() =>
      reg.atomic(() => {
        reg.store.renewOwner(owner.id, '2030-01-01T00:00:00.000Z', 'basic');
        return Promise.resolve();
      }),
    ).toThrow('atomic block must be synchronous');
    expect(reg.store.owner(owner.id)?.validUntil).toBeNull();
  });
});

describe('the apply block', () => {
  it('applies once, answers a resend from the ledger, and stacks a second purchase', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const first = android(TOKEN, bindingOf(owner));
    expect(apply(reg, owner, first, '2026-01-10T00:00:00Z')).toEqual({ kind: 'applied' });
    expect(reg.ledger.pass(first.id)).toMatchObject({
      ownerId: owner.id,
      state: 'applied',
      appliedAt: iso('2026-01-10'),
      startsAt: iso('2026-01-10'),
      endsAt: iso('2027-01-10'),
      acknowledged: false,
      referenceSealed: SEALED,
      // Unacknowledged Android: the first look is three days and six hours later.
      nextCheck: iso('2026-01-13T06:00:00Z'),
    });
    expect(apply(reg, owner, { ...first, acknowledged: true }, '2026-01-11T00:00:00Z')).toEqual({
      kind: 'already-applied',
    });
    expect(reg.ledger.pass(first.id)).toMatchObject({
      acknowledged: true,
      verifiedAt: iso('2026-01-11'),
      endsAt: iso('2027-01-10'),
    });
    expect(reg.store.owner(owner.id)?.validUntil).toBe(iso('2027-01-10'));
    expect(apply(reg, owner, android(TOKEN_2, bindingOf(owner)), '2026-03-01T00:00:00Z')).toEqual({
      kind: 'applied',
    });
    expect(reg.ledger.passesOf(owner.id).map((row) => [row.startsAt, row.endsAt])).toEqual([
      [iso('2026-01-10'), iso('2027-01-10')],
      [iso('2027-01-10'), iso('2028-01-10')],
    ]);
    expect(reg.store.owner(owner.id)).toMatchObject({
      plan: 'basic',
      validUntil: iso('2028-01-10'),
    });
  });

  it('refuses before writing: revoked, unbound, bound elsewhere, applied elsewhere', () => {
    const reg = registry();
    const x = addOwner(reg);
    const y = addOwner(reg);
    const onX = android(TOKEN, bindingOf(x));
    expect(apply(reg, x, onX, '2026-01-10T00:00:00Z')).toEqual({ kind: 'applied' });
    const run = vi.spyOn(reg.driver, 'run');
    // Each refusal on its own: not one statement written, on any table.
    const refused = (owner: ManagedOwner, v: PassAnswer, now: string) => {
      run.mockClear();
      const result = apply(reg, owner, v, now);
      expect(run).not.toHaveBeenCalled();
      return result;
    };
    expect(refused(y, onX, '2026-01-11T00:00:00Z')).toEqual({
      kind: 'bound-elsewhere',
      appliedElsewhere: true,
    });
    // Bound to Y but already applied to X: still never a second extension.
    expect(refused(y, { ...onX, binding: bindingOf(y) }, '2026-01-11T00:00:00Z')).toEqual({
      kind: 'bound-elsewhere',
      appliedElsewhere: true,
    });
    // Applied to this contract, but the proof names another: not "elsewhere".
    expect(refused(x, { ...onX, binding: bindingOf(y) }, '2026-01-11T00:00:00Z')).toEqual({
      kind: 'bound-elsewhere',
      appliedElsewhere: false,
    });
    expect(refused(y, android(TOKEN_2, bindingOf(x)), '2026-01-11T00:00:00Z')).toEqual({
      kind: 'bound-elsewhere',
      appliedElsewhere: false,
    });
    expect(refused(y, android(TOKEN_2, null), '2026-01-11T00:00:00Z')).toEqual({
      kind: 'unbound',
    });
    reg.atomic(() => revokeBody(reg, onX.id, null, at('2026-01-12T00:00:00Z')));
    expect(refused(x, onX, '2026-01-13T00:00:00Z')).toEqual({ kind: 'revoked' });
    expect(reg.ledger.passesOf(y.id)).toEqual([]);
    expect(reg.store.owner(y.id)?.validUntil).toBeNull();
  });

  it('answers gone for a contract deleted while the request waited, and writes nothing', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const v = android(TOKEN, bindingOf(owner));
    reg.driver.run('DELETE FROM managed_pass_bindings WHERE owner_id = ?', owner.id);
    reg.driver.run('DELETE FROM managed_owners WHERE id = ?', owner.id);
    const run = vi.spyOn(reg.driver, 'run');
    expect(apply(reg, owner, v, '2026-03-01T00:00:00Z')).toEqual({ kind: 'gone' });
    expect(run).not.toHaveBeenCalled();
    expect(reg.ledger.pass(v.id)).toBeNull();
  });
  it('starts a pass now for a Trial, and for a Basic contract only once it has expired', () => {
    const reg = registry();
    // A Trial's expiry is not paid time, even when it lies ahead.
    const trial = addOwner(reg, { plan: 'trial', validUntil: iso('2026-09-01') });
    expect(apply(reg, trial, android(TOKEN, bindingOf(trial)), '2026-03-01T00:00:00Z')).toEqual({
      kind: 'applied',
    });
    expect(reg.ledger.passesOf(trial.id)[0]).toMatchObject({
      startsAt: iso('2026-03-01'),
      endsAt: iso('2027-03-01'),
    });
    expect(reg.store.owner(trial.id)).toMatchObject({
      plan: 'basic',
      validUntil: iso('2027-03-01'),
    });
    // A repurchase after expiry starts now, not at the past expiry.
    const expired = addOwner(reg, { plan: 'basic', validUntil: iso('2026-02-01') });
    expect(
      apply(reg, expired, android(TOKEN_2, bindingOf(expired)), '2026-03-01T00:00:00Z'),
    ).toEqual({ kind: 'applied' });
    expect(reg.ledger.passesOf(expired.id)[0]).toMatchObject({
      startsAt: iso('2026-03-01'),
      endsAt: iso('2027-03-01'),
    });
    expect(reg.store.owner(expired.id)?.validUntil).toBe(iso('2027-03-01'));
  });
});

describe('the revoke block', () => {
  it('keeps a refund found before the purchase was applied, with its order key', () => {
    const reg = registry();
    const v = android(TOKEN, null, { state: 'refunded' });
    expect(reg.atomic(() => revokeBody(reg, v, ORDER_KEY, at('2026-03-01T00:00:00Z')))).toEqual({
      kind: 'revoked',
    });
    expect(reg.ledger.pass(v.id)).toMatchObject({
      ownerId: null,
      state: 'revoked',
      appliedAt: null,
      startsAt: null,
      referenceSealed: null,
      orderKey: ORDER_KEY,
    });
    expect(reg.ledger.byOrderKey(ORDER_KEY).map((row) => row.id)).toEqual([v.id]);
    expect(reg.ledger.stats()).toEqual({
      applied: 0,
      revoked: 0,
      refundedBeforeApplied: 1,
      test: 0,
    });
    // Revoked stays revoked; a second refund changes nothing.
    reg.atomic(() => revokeBody(reg, v, null, at('2026-03-02T00:00:00Z')));
    expect(reg.ledger.pass(v.id)?.verifiedAt).toBe(iso('2026-03-01'));
  });

  it('subtracts the unexpired part on a consistent contract and moves the later pass (E1)', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const p1 = android(TOKEN, bindingOf(owner));
    const p2 = android(TOKEN_2, bindingOf(owner));
    apply(reg, owner, p1, '2026-01-10T00:00:00Z');
    apply(reg, owner, p2, '2026-03-01T00:00:00Z');
    reg.atomic(() => revokeBody(reg, p1.id, null, at('2026-03-10T00:00:00Z')));
    // An automatic refund shortens the contract and leaves its plan as it was.
    expect(reg.store.owner(owner.id)).toMatchObject({
      plan: 'basic',
      validUntil: iso('2027-03-10'),
    });
    expect(reg.ledger.pass(p2.id)).toMatchObject({
      startsAt: iso('2026-03-10'),
      endsAt: iso('2027-03-10'),
      // Re-checks key on when the pass was applied, not on its interval.
      nextCheck: iso('2026-03-04T06:00:00Z'),
    });
    expect(reg.ledger.pass(p1.id)).toMatchObject({
      state: 'revoked',
      referenceSealed: null,
      nextCheck: null,
      verifiedAt: iso('2026-03-10'),
      startsAt: iso('2026-01-10'),
    });
    expect(reg.ledger.marksOfPass(p1.id)).toEqual([]);
  });

  /** E5: a forced lowering that committed after an apply whose request started later. */
  function e5(reg: Registry) {
    const owner = addOwner(reg);
    const p1 = android(TOKEN, bindingOf(owner));
    const p2 = android(TOKEN_2, bindingOf(owner));
    expect(apply(reg, owner, p1, '2026-03-01T12:00:10Z')).toEqual({ kind: 'applied' });
    reg.atomic(() => {
      reg.store.renewOwner(owner.id, iso('2026-06-01'), 'basic');
      reg.ledger.upsertContractMark('force_lowered', owner.id, iso('2026-03-01T12:00:05Z'));
    });
    expect(apply(reg, owner, p2, '2026-03-15T00:00:00Z')).toEqual({ kind: 'applied' });
    expect(reg.ledger.pass(p1.id)).toMatchObject({
      startsAt: iso('2026-03-01T12:00:10Z'),
      endsAt: iso('2027-03-01T12:00:10Z'),
    });
    expect(reg.ledger.pass(p2.id)).toMatchObject({
      startsAt: iso('2026-06-01'),
      endsAt: iso('2027-06-01'),
    });
    expect(reg.store.owner(owner.id)?.validUntil).toBe(iso('2027-06-01'));
    expect(reg.ledger.contractMark('force_lowered', owner.id)?.createdAt).toBe(
      iso('2026-03-01T12:00:05Z'),
    );
    return { owner, p1, p2 };
  }

  it('E5: sends both refunds of overlapping passes to review, then subtracts once consistent', () => {
    const reg = registry();
    const { owner, p1, p2 } = e5(reg);
    reg.atomic(() => revokeBody(reg, p1.id, null, at('2026-04-01T00:00:00Z')));
    expect(reg.ledger.pass(p1.id)?.state).toBe('revoked');
    expect(reg.ledger.marksOfPass(p1.id)).toEqual([
      { kind: 'refund_review', createdAt: iso('2026-04-01') },
    ]);
    expect(reg.store.owner(owner.id)?.validUntil).toBe(iso('2027-06-01'));
    expect(reg.ledger.pass(p2.id)).toMatchObject({
      state: 'applied',
      startsAt: iso('2026-06-01'),
      endsAt: iso('2027-06-01'),
    });
    // The sequel: [P2] alone agrees with the expiry again, so P2's own share is taken.
    reg.atomic(() => revokeBody(reg, p2.id, null, at('2026-04-15T00:00:00Z')));
    expect(reg.store.owner(owner.id)).toMatchObject({
      plan: 'basic',
      validUntil: iso('2026-06-01'),
    });
    expect(reg.ledger.marksOfPass(p2.id)).toEqual([]);

    // The alternative, from the state before any refund: P2 refunded first.
    const other = registry();
    const second = e5(other);
    other.atomic(() => revokeBody(other, second.p2.id, null, at('2026-04-01T00:00:00Z')));
    expect(other.ledger.pass(second.p2.id)?.state).toBe('revoked');
    expect(other.ledger.marksOfPass(second.p2.id).map((mark) => mark.kind)).toEqual([
      'refund_review',
    ]);
    expect(other.store.owner(second.owner.id)?.validUntil).toBe(iso('2027-06-01'));
    expect(other.ledger.pass(second.p1.id)).toMatchObject({
      state: 'applied',
      startsAt: iso('2026-03-01T12:00:10Z'),
      endsAt: iso('2027-03-01T12:00:10Z'),
    });
  });

  /** E5b: a lowering written by older code, which knows nothing of passes and leaves no mark. */
  function e5b(reg: Registry, withP2: boolean) {
    const owner = addOwner(reg);
    const p1 = android(TOKEN, bindingOf(owner));
    apply(reg, owner, p1, '2026-01-10T00:00:00Z');
    reg.store.renewOwner(owner.id, iso('2026-06-01'));
    const p2 = android(TOKEN_2, bindingOf(owner));
    if (withP2) {
      apply(reg, owner, p2, '2026-03-01T00:00:00Z');
      expect(reg.ledger.pass(p2.id)).toMatchObject({
        startsAt: iso('2026-06-01'),
        endsAt: iso('2027-06-01'),
      });
    }
    expect(reg.ledger.contractMark('force_lowered', owner.id)).toBeNull();
    return { owner, p1, p2 };
  }

  it('E5b: a refund after an unmarked lowering goes to review, with or without the later pass', () => {
    const reg = registry();
    const { owner, p1, p2 } = e5b(reg, true);
    reg.atomic(() => revokeBody(reg, p1.id, null, at('2026-04-01T00:00:00Z')));
    expect(reg.ledger.pass(p1.id)?.state).toBe('revoked');
    expect(reg.ledger.marksOfPass(p1.id).map((mark) => mark.kind)).toEqual(['refund_review']);
    expect(reg.store.owner(owner.id)?.validUntil).toBe(iso('2027-06-01'));
    expect(reg.ledger.pass(p2.id)).toMatchObject({
      state: 'applied',
      startsAt: iso('2026-06-01'),
      endsAt: iso('2027-06-01'),
    });

    const alone = registry();
    const single = e5b(alone, false);
    alone.atomic(() => revokeBody(alone, single.p1.id, null, at('2026-04-01T00:00:00Z')));
    expect(alone.ledger.marksOfPass(single.p1.id).map((mark) => mark.kind)).toEqual([
      'refund_review',
    ]);
    expect(alone.store.owner(single.owner.id)?.validUntil).toBe(iso('2026-06-01'));
  });

  it('writes no new expiry and moves no pass when the ledger is not consistent', () => {
    const reg = registry();
    const { owner, p1, p2 } = e5b(reg, true);
    const run = vi.spyOn(reg.driver, 'run');
    reg.atomic(() => revokeBody(reg, p1.id, null, at('2026-04-01T00:00:00Z')));
    const statements = run.mock.calls.map(([sql]) => sql);
    expect(statements.some((sql) => sql.startsWith('UPDATE managed_owners'))).toBe(false);
    expect(statements.some((sql) => sql.includes('SET starts_at'))).toBe(false);
    expect(statements.some((sql) => sql.includes(`SET state = 'revoked'`))).toBe(true);
    // Twice: the review mark is written once.
    reg.atomic(() => revokeBody(reg, p1.id, null, at('2026-04-02T00:00:00Z')));
    expect(reg.ledger.marksOfPass(p1.id)).toHaveLength(1);
    expect(reg.store.owner(owner.id)?.validUntil).toBe(iso('2027-06-01'));
    expect(reg.ledger.pass(p2.id)?.startsAt).toBe(iso('2026-06-01'));
  });
  it('E4: moves no later pass that starts at the refunded pass end when the ledger is not consistent', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const p1 = android(TOKEN, bindingOf(owner));
    const p2 = android(TOKEN_2, bindingOf(owner));
    apply(reg, owner, p1, '2026-01-10T00:00:05Z');
    apply(reg, owner, p2, '2026-02-01T00:00:00Z');
    expect(reg.ledger.pass(p2.id)).toMatchObject({
      startsAt: iso('2027-01-10T00:00:05Z'),
      endsAt: iso('2028-01-10T00:00:05Z'),
    });
    reg.atomic(() => {
      reg.store.renewOwner(owner.id, iso('2026-07-01'));
      reg.ledger.upsertContractMark('force_lowered', owner.id, iso('2026-04-01'));
    });
    const run = vi.spyOn(reg.driver, 'run');
    reg.atomic(() => revokeBody(reg, p1.id, null, at('2026-05-01T00:00:00Z')));
    const statements = run.mock.calls.map(([sql]) => sql);
    expect(statements.some((sql) => sql.startsWith('UPDATE managed_owners'))).toBe(false);
    expect(statements.some((sql) => sql.includes('SET starts_at'))).toBe(false);
    expect(reg.ledger.marksOfPass(p1.id).map((mark) => mark.kind)).toEqual(['refund_review']);
    expect(reg.store.owner(owner.id)?.validUntil).toBe(iso('2026-07-01'));
    expect(reg.ledger.pass(p2.id)).toMatchObject({
      state: 'applied',
      startsAt: iso('2027-01-10T00:00:05Z'),
      endsAt: iso('2028-01-10T00:00:05Z'),
    });
  });
});

describe('the iOS light path block', () => {
  it('answers already-applied for its own row and marks another transaction once', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const v = ios(OTID, TID, bindingOf(owner));
    apply(reg, owner, v, '2026-03-01T00:00:00Z');
    const replay = (reference: string | null, transactionId: string, ownerId = owner.id) =>
      reg.atomic(() =>
        lightPathBody(reg, ownerId, v.id, reference, transactionId, at('2026-03-02T00:00:00Z')),
      );
    expect(replay(TID, TID)).toEqual({ kind: 'already-applied' });
    expect(reg.ledger.marksOfPass(v.id)).toEqual([]);
    // The stored reference could not be opened: no mark, still answered from the row.
    expect(replay(null, '2000000000000099')).toEqual({ kind: 'already-applied' });
    expect(reg.ledger.marksOfPass(v.id)).toEqual([]);
    expect(replay(TID, '2000000000000099')).toEqual({ kind: 'already-applied' });
    expect(replay(TID, '2000000000000098')).toEqual({ kind: 'already-applied' });
    expect(reg.ledger.marksOfPass(v.id)).toEqual([
      { kind: 'transaction_differs', createdAt: iso('2026-03-02') },
    ]);
    expect(replay(TID, TID, 'o_000000000999')).toEqual({ kind: 'changed' });
    expect(reg.store.owner(owner.id)?.validUntil).toBe(iso('2027-03-01'));
  });

  it('answers changed, writing nothing, when the row was revoked while its reference was opened', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const v = ios(OTID, TID, bindingOf(owner));
    apply(reg, owner, v, '2026-03-01T00:00:00Z');
    // The route read the row as applied, then awaited the unseal; a refund landed meanwhile.
    expect(reg.ledger.pass(v.id)?.state).toBe('applied');
    reg.atomic(() => revokeBody(reg, v.id, null, at('2026-03-02T00:00:00Z')));
    const run = vi.spyOn(reg.driver, 'run');
    expect(
      reg.atomic(() =>
        lightPathBody(reg, owner.id, v.id, TID, '2000000000000099', at('2026-03-02T00:00:01Z')),
      ),
    ).toEqual({ kind: 'changed' });
    expect(run).not.toHaveBeenCalled();
    expect(reg.ledger.marksOfPass(v.id)).toEqual([]);
  });
});

describe('the activate counters block', () => {
  const NOW = at('2026-03-01T10:20:00Z');
  const limits = capsFor(100);

  function counting(allow = true) {
    const limiter = { allow: vi.fn((_key: string, _now: number) => allow) };
    return limiter;
  }

  const take = (
    reg: Registry,
    ownerId: string,
    limiter: ReturnType<typeof counting>,
    kind: 'activate' | 'preconsume' = 'activate',
    ip = '::ffff:203.0.113.7',
  ) =>
    reg.atomic(() =>
      takeActivateCounters(
        { ledger: reg.ledger, limits, unpaidAddressLimiter: limiter },
        ownerId,
        kind,
        ip,
        NOW,
      ),
    );

  const fill = (reg: Registry, key: CounterKey, count: number) =>
    reg.driver.run(
      'INSERT INTO managed_pass_counters (bucket, subject, period, count) VALUES (?, ?, ?, ?)',
      key.bucket,
      key.subject,
      key.period,
      count,
    );

  const hour = (ownerId: string): CounterKey => ({
    bucket: 'activate-owner',
    subject: ownerId,
    period: '2026-03-01T10',
  });
  const day = (ownerId: string): CounterKey => ({
    bucket: 'activate-owner-day',
    subject: ownerId,
    period: '2026-03-01',
  });
  const club = (kind = 'activate'): CounterKey => ({
    bucket: 'day',
    subject: kind,
    period: '2026-03-01',
  });
  const unpaid = (kind = 'activate'): CounterKey => ({
    bucket: 'day-unpaid',
    subject: kind,
    period: '2026-03-01',
  });

  it.each([
    ['the contract hour', 'rate_limited', (reg: Registry, id: string) => fill(reg, hour(id), 6)],
    ['the contract day', 'rate_limited', (reg: Registry, id: string) => fill(reg, day(id), 24)],
    [
      'the club day cap',
      'pass_verification_unavailable',
      (reg: Registry) => fill(reg, club(), 450),
    ],
    [
      'the unpaid sub-cap',
      'pass_verification_unavailable',
      (reg: Registry) => fill(reg, unpaid(), 300),
    ],
  ] as const)(
    'refuses at %s without consulting the address limiter or writing',
    (_name, code, setup) => {
      const reg = registry();
      const owner = addOwner(reg);
      setup(reg, owner.id);
      const before = counters(reg.driver);
      const limiter = counting();
      expect(take(reg, owner.id, limiter)).toEqual({ kind: 'limited', code });
      expect(limiter.allow).not.toHaveBeenCalled();
      expect(counters(reg.driver)).toEqual(before);
    },
  );

  it('answers in the fixed order when several limits are reached together', () => {
    const reg = registry();
    const owner = addOwner(reg);
    fill(reg, club(), 450);
    fill(reg, unpaid(), 300);
    const limiter = counting(false);
    // The tables answer before the address limiter is asked.
    expect(take(reg, owner.id, limiter)).toEqual({
      kind: 'limited',
      code: 'pass_verification_unavailable',
    });
    fill(reg, day(owner.id), 24);
    expect(take(reg, owner.id, limiter)).toEqual({ kind: 'limited', code: 'rate_limited' });
    expect(limiter.allow).not.toHaveBeenCalled();
  });

  it('writes nothing when the tables allow and the address limiter refuses', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const limiter = counting(false);
    expect(take(reg, owner.id, limiter)).toEqual({ kind: 'limited', code: 'rate_limited' });
    expect(limiter.allow).toHaveBeenCalledTimes(1);
    expect(limiter.allow).toHaveBeenCalledWith('203.0.113.7', NOW.getTime());
    expect(counters(reg.driver)).toEqual([]);
  });

  it('takes every counter once for an unpaid contract, and drops periods before the previous one', () => {
    const reg = registry();
    const owner = addOwner(reg);
    fill(reg, { ...hour(owner.id), period: '2026-03-01T08' }, 3);
    fill(reg, { ...unpaid('preconsume'), period: '2026-02-27' }, 9);
    const limiter = counting();
    expect(take(reg, owner.id, limiter, 'preconsume')).toEqual({ kind: 'taken' });
    expect(limiter.allow).toHaveBeenCalledTimes(1);
    expect(counters(reg.driver)).toEqual([
      { bucket: 'activate-owner', subject: owner.id, period: '2026-03-01T10', count: 1 },
      { bucket: 'activate-owner-day', subject: owner.id, period: '2026-03-01', count: 1 },
      { bucket: 'day', subject: 'preconsume', period: '2026-03-01', count: 1 },
      { bucket: 'day-unpaid', subject: 'preconsume', period: '2026-03-01', count: 1 },
    ]);
    expect(take(reg, owner.id, limiter, 'preconsume')).toEqual({ kind: 'taken' });
    expect(counters(reg.driver).map((row) => row.count)).toEqual([2, 2, 2, 2]);
  });

  it('never asks the address limiter for a paid contract and leaves the unpaid share alone', () => {
    const reg = registry();
    const owner = addOwner(reg);
    apply(reg, owner, android(TOKEN, bindingOf(owner)), '2026-02-01T00:00:00Z');
    // Its share is used up, but the contract pays.
    fill(reg, unpaid(), 300);
    const limiter = counting(false);
    expect(take(reg, owner.id, limiter)).toEqual({ kind: 'taken' });
    expect(limiter.allow).not.toHaveBeenCalled();
    expect(reg.ledger.count(unpaid())).toBe(300);
    expect(reg.ledger.count(club())).toBe(1);
    expect(reg.ledger.count(hour(owner.id))).toBe(1);
  });

  it('counts a contract whose only applied pass is a test purchase as unpaid', () => {
    const reg = registry();
    const owner = addOwner(reg);
    apply(
      reg,
      owner,
      android(TOKEN, bindingOf(owner), { environment: 'test' }),
      '2026-02-01T00:00:00Z',
    );
    expect(reg.ledger.hasAppliedPass(owner.id)).toBe(true);
    expect(reg.ledger.hasPaidPass(owner.id)).toBe(false);
    const limiter = counting();
    expect(take(reg, owner.id, limiter)).toEqual({ kind: 'taken' });
    expect(limiter.allow).toHaveBeenCalledTimes(1);
    expect(reg.ledger.count(unpaid())).toBe(1);
  });

  it('refuses at the club day cap of the check before a consume, which activate does not share', () => {
    const reg = registry();
    const owner = addOwner(reg);
    fill(reg, club('preconsume'), 225);
    const before = counters(reg.driver);
    const limiter = counting();
    expect(take(reg, owner.id, limiter, 'preconsume')).toEqual({
      kind: 'limited',
      code: 'pass_verification_unavailable',
    });
    expect(limiter.allow).not.toHaveBeenCalled();
    expect(counters(reg.driver)).toEqual(before);
    expect(take(reg, owner.id, limiter, 'activate')).toEqual({ kind: 'taken' });
    expect(reg.ledger.count(club())).toBe(1);
  });

  it('counts a contract whose only production pass was refunded as unpaid', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const v = android(TOKEN, bindingOf(owner));
    apply(reg, owner, v, '2026-02-01T00:00:00Z');
    expect(reg.ledger.hasPaidPass(owner.id)).toBe(true);
    reg.atomic(() => revokeBody(reg, v.id, null, at('2026-02-02T00:00:00Z')));
    expect(reg.ledger.pass(v.id)).toMatchObject({ ownerId: owner.id, state: 'revoked' });
    expect(reg.ledger.hasPaidPass(owner.id)).toBe(false);
    const limiter = counting();
    expect(take(reg, owner.id, limiter)).toEqual({ kind: 'taken' });
    expect(limiter.allow).toHaveBeenCalledTimes(1);
    expect(reg.ledger.count(unpaid())).toBe(1);
  });

  it('counts by the UTC day whatever the host’s time zone', () => {
    // Set here, not trusted from the host: in UTC the local and the UTC day are one, and a day
    // computed in local time would pass unseen.
    const zone = process.env.TZ;
    process.env.TZ = 'Asia/Tokyo';
    try {
      // The zone took effect: 15:30 UTC is already the next day in Tokyo.
      const late = at('2026-03-01T15:30:00Z');
      expect(late.getDate()).toBe(2);
      const reg = registry();
      const owner = addOwner(reg);
      expect(
        reg.atomic(() =>
          takeActivateCounters(
            { ledger: reg.ledger, limits, unpaidAddressLimiter: counting() },
            owner.id,
            'activate',
            '203.0.113.7',
            late,
          ),
        ),
      ).toEqual({ kind: 'taken' });
      expect(counters(reg.driver)).toEqual([
        { bucket: 'activate-owner', subject: owner.id, period: '2026-03-01T15', count: 1 },
        { bucket: 'activate-owner-day', subject: owner.id, period: '2026-03-01', count: 1 },
        { bucket: 'day', subject: 'activate', period: '2026-03-01', count: 1 },
        { bucket: 'day-unpaid', subject: 'activate', period: '2026-03-01', count: 1 },
      ]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('takes the same contract units for activate and preconsume', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const limiter = counting();
    for (let i = 0; i < 3; i += 1) take(reg, owner.id, limiter, 'activate');
    for (let i = 0; i < 3; i += 1) take(reg, owner.id, limiter, 'preconsume');
    expect(reg.ledger.count(hour(owner.id))).toBe(6);
    expect(reg.ledger.count(day(owner.id))).toBe(6);
    expect(take(reg, owner.id, limiter, 'preconsume')).toEqual({
      kind: 'limited',
      code: 'rate_limited',
    });
  });
  // A request is charged to the period it arrived in, and may reach the counters only after a
  // newer request has counted in the next period: the period it names must still be there.
  const takeAt = (reg: Registry, ownerId: string, kind: 'activate' | 'preconsume', now: string) =>
    reg.atomic(() =>
      takeActivateCounters(
        { ledger: reg.ledger, limits, unpaidAddressLimiter: counting() },
        ownerId,
        kind,
        '203.0.113.7',
        at(now),
      ),
    );
  const periodsOf = (reg: Registry, bucket: string) =>
    counters(reg.driver)
      .filter((row) => row.bucket === bucket)
      .map((row) => String(row.period));

  it.each([
    {
      name: 'the contract hour',
      bucket: 'activate-owner',
      kind: 'activate',
      code: 'rate_limited',
      limit: (id: string): [CounterKey, number] => [hour(id), 6],
      times: ['2026-03-01T10:59:59Z', '2026-03-01T11:00:01Z', '2026-03-01T12:00:01Z'],
      kept: ['2026-03-01T11', '2026-03-01T12'],
    },
    {
      name: 'the contract hour across a year end',
      bucket: 'activate-owner',
      kind: 'activate',
      code: 'rate_limited',
      limit: (id: string): [CounterKey, number] => [{ ...hour(id), period: '2026-12-31T23' }, 6],
      times: ['2026-12-31T23:59:59Z', '2027-01-01T00:00:01Z', '2027-01-01T01:00:01Z'],
      kept: ['2027-01-01T00', '2027-01-01T01'],
    },
    {
      name: 'the contract day',
      bucket: 'activate-owner-day',
      kind: 'preconsume',
      code: 'rate_limited',
      limit: (id: string): [CounterKey, number] => [day(id), 24],
      times: ['2026-03-01T23:59:59Z', '2026-03-02T00:00:01Z', '2026-03-03T00:00:01Z'],
      kept: ['2026-03-02', '2026-03-03'],
    },
    {
      name: 'the contract day across a month end',
      bucket: 'activate-owner-day',
      kind: 'activate',
      code: 'rate_limited',
      limit: (id: string): [CounterKey, number] => [{ ...day(id), period: '2026-02-28' }, 24],
      times: ['2026-02-28T23:59:59Z', '2026-03-01T00:00:01Z', '2026-03-02T00:00:01Z'],
      kept: ['2026-03-01', '2026-03-02'],
    },
    {
      name: 'the club day cap of activate',
      bucket: 'day',
      kind: 'activate',
      code: 'pass_verification_unavailable',
      limit: (): [CounterKey, number] => [club('activate'), 450],
      times: ['2026-03-01T23:59:59Z', '2026-03-02T00:00:01Z', '2026-03-03T00:00:01Z'],
      kept: ['2026-03-02', '2026-03-03'],
    },
    {
      name: 'the club day cap of the check before a consume, across a year end',
      bucket: 'day',
      kind: 'preconsume',
      code: 'pass_verification_unavailable',
      limit: (): [CounterKey, number] => [{ ...club('preconsume'), period: '2026-12-31' }, 225],
      times: ['2026-12-31T23:59:59Z', '2027-01-01T00:00:01Z', '2027-01-02T00:00:01Z'],
      kept: ['2027-01-01', '2027-01-02'],
    },
    {
      name: 'the unpaid share of activate',
      bucket: 'day-unpaid',
      kind: 'activate',
      code: 'pass_verification_unavailable',
      limit: (): [CounterKey, number] => [unpaid('activate'), 300],
      times: ['2026-03-01T23:59:59Z', '2026-03-02T00:00:01Z', '2026-03-03T00:00:01Z'],
      kept: ['2026-03-02', '2026-03-03'],
    },
    {
      name: 'the unpaid share of the check before a consume, across a month end',
      bucket: 'day-unpaid',
      kind: 'preconsume',
      code: 'pass_verification_unavailable',
      limit: (): [CounterKey, number] => [{ ...unpaid('preconsume'), period: '2026-02-28' }, 75],
      times: ['2026-02-28T23:59:59Z', '2026-03-01T00:00:01Z', '2026-03-02T00:00:01Z'],
      kept: ['2026-03-01', '2026-03-02'],
    },
  ] as const)(
    'still refuses at $name a request from the period before, after the next period counted',
    ({ bucket, kind, code, limit, times, kept }) => {
      const [late, next, after] = times;
      const reg = registry();
      const x = addOwner(reg);
      const y = addOwner(reg);
      const [key, count] = limit(x.id);
      fill(reg, key, count);
      // Another contract counts in the next period: the cleanup runs.
      expect(takeAt(reg, y.id, kind, next)).toEqual({ kind: 'taken' });
      const before = counters(reg.driver);
      expect(takeAt(reg, x.id, kind, late)).toEqual({ kind: 'limited', code });
      expect(counters(reg.driver)).toEqual(before);
      // Two periods on, the full one goes: the table stays bounded.
      expect(takeAt(reg, y.id, kind, after)).toEqual({ kind: 'taken' });
      expect(periodsOf(reg, bucket)).toEqual(kept);
    },
  );

  // A bucket that already holds a period two or more after a request's own may have deleted the
  // rows of that request's period; the request is refused rather than counted in a fresh row.
  // Each case moves one bucket on and leaves the others where they were.
  it.each([
    {
      name: 'the contract hour',
      code: 'rate_limited',
      ahead: (id: string): CounterKey => ({ ...hour(id), period: '2026-03-01T12' }),
    },
    {
      name: 'the contract day',
      code: 'rate_limited',
      ahead: (id: string): CounterKey => ({ ...day(id), period: '2026-03-03' }),
    },
    {
      // Counted by another kind of call: the bucket is shared, and so is its cleanup.
      name: 'the club day cap',
      code: 'pass_verification_unavailable',
      ahead: (): CounterKey => ({ ...club('preconsume'), period: '2026-03-03' }),
    },
    {
      name: 'the unpaid share',
      code: 'pass_verification_unavailable',
      ahead: (): CounterKey => ({ ...unpaid('preconsume'), period: '2026-03-03' }),
    },
  ] as const)(
    'refuses at $name a count from two periods before its bucket’s newest, writing nothing',
    ({ code, ahead }) => {
      const reg = registry();
      const owner = addOwner(reg);
      const other = addOwner(reg);
      fill(reg, ahead(other.id), 1);
      const before = counters(reg.driver);
      const limiter = counting();
      expect(take(reg, owner.id, limiter)).toEqual({ kind: 'limited', code });
      expect(limiter.allow).not.toHaveBeenCalled();
      expect(counters(reg.driver)).toEqual(before);
    },
  );

  it('does not refuse a paid contract because the unpaid share has moved on', () => {
    const reg = registry();
    const owner = addOwner(reg);
    apply(reg, owner, android(TOKEN, bindingOf(owner)), '2026-02-01T00:00:00Z');
    fill(reg, { ...unpaid('activate'), period: '2026-03-03' }, 1);
    const limiter = counting();
    expect(take(reg, owner.id, limiter)).toEqual({ kind: 'taken' });
    expect(limiter.allow).not.toHaveBeenCalled();
    expect(reg.ledger.count(hour(owner.id))).toBe(1);
  });

  it.each([
    ['the contract hour', (id: string): CounterKey => hour(id), '2026-03-01T11'],
    ['the contract day', (id: string): CounterKey => day(id), '2026-03-02'],
    ['the club day cap', (): CounterKey => club(), '2026-03-02'],
    ['the unpaid share', (): CounterKey => unpaid(), '2026-03-02'],
  ] as const)('counts at %s when its bucket holds only the next period', (_name, own, next) => {
    const reg = registry();
    const owner = addOwner(reg);
    fill(reg, own(owner.id), 2);
    fill(reg, { ...own(owner.id), period: next }, 1);
    expect(take(reg, owner.id, counting())).toEqual({ kind: 'taken' });
    expect(reg.ledger.count(own(owner.id))).toBe(3);
    expect(reg.ledger.count({ ...own(owner.id), period: next })).toBe(1);
  });

  it('refuses the rest of a used-up hour once another contract has counted two hours on', () => {
    const reg = registry();
    const x = addOwner(reg);
    const y = addOwner(reg);
    for (let minute = 50; minute < 56; minute += 1) {
      expect(takeAt(reg, x.id, 'activate', `2026-03-01T10:${minute}:00Z`)).toEqual({
        kind: 'taken',
      });
    }
    expect(takeAt(reg, y.id, 'activate', '2026-03-01T12:00:01Z')).toEqual({ kind: 'taken' });
    // The 10 o'clock row is gone; without the check, the seventh attempt would start it again.
    expect(periodsOf(reg, 'activate-owner')).toEqual(['2026-03-01T12']);
    const before = counters(reg.driver);
    expect(takeAt(reg, x.id, 'activate', '2026-03-01T10:59:59Z')).toEqual({
      kind: 'limited',
      code: 'rate_limited',
    });
    expect(counters(reg.driver)).toEqual(before);
  });

  // The ledger's own guard for a caller that forgets to ask `overtaken`: later call kinds count
  // in these buckets too, and a silent take would rebuild an exhausted counter.
  it('throws, writing nothing, when a caller takes a key its bucket has overtaken', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const fresh: CounterTake = {
      ...day(owner.id),
      previous: '2026-02-28',
      next: '2026-03-02',
    };
    const stale: CounterTake = { ...club(), previous: '2026-02-28', next: '2026-03-02' };
    fill(reg, { ...club('preconsume'), period: '2026-03-03' }, 1);
    const before = counters(reg.driver);
    expect(() => reg.ledger.takeCounters([fresh, stale])).toThrow(/overtaken/);
    expect(counters(reg.driver)).toEqual(before);
    reg.ledger.takeCounters([fresh]);
    expect(reg.ledger.count(fresh)).toBe(1);
  });

  // docs/managed.md states this for a host clock set back: the comparison is of clock hours, not
  // of elapsed time, and it holds for every contract, not only the one that counted ahead.
  it('compares clock hours: a contract 61 minutes behind another is refused, one hour behind is not', () => {
    const reg = registry();
    const [x, y, z] = [addOwner(reg), addOwner(reg), addOwner(reg)];
    expect(takeAt(reg, x.id, 'activate', '2026-03-01T12:00:00Z')).toEqual({ kind: 'taken' });
    expect(takeAt(reg, y.id, 'activate', '2026-03-01T10:59:00Z')).toEqual({
      kind: 'limited',
      code: 'rate_limited',
    });
    expect(takeAt(reg, x.id, 'activate', '2026-03-01T12:59:00Z')).toEqual({ kind: 'taken' });
    expect(takeAt(reg, z.id, 'activate', '2026-03-01T11:00:00Z')).toEqual({ kind: 'taken' });
  });

  it.each([
    {
      name: 'an hour across a year end',
      key: (id: string): CounterKey => hour(id),
      now: '2026-12-31T23:59:59Z',
      next: '2027-01-01T00',
      later: '2027-01-01T01',
    },
    {
      name: 'an hour across a month end',
      key: (id: string): CounterKey => hour(id),
      now: '2026-02-28T23:30:00Z',
      next: '2026-03-01T00',
      later: '2026-03-01T01',
    },
    {
      name: 'a day across a month end',
      key: (id: string): CounterKey => day(id),
      now: '2026-04-30T23:59:59Z',
      next: '2026-05-01',
      later: '2026-05-02',
    },
    {
      name: 'a day across a leap day',
      key: (id: string): CounterKey => day(id),
      now: '2028-02-28T12:00:00Z',
      next: '2028-02-29',
      later: '2028-03-01',
    },
    {
      name: 'a day across a year end',
      key: (): CounterKey => club(),
      now: '2026-12-31T23:59:59Z',
      next: '2027-01-01',
      later: '2027-01-02',
    },
  ] as const)('names the next period of $name', ({ key, now, next, later }) => {
    const counted = registry();
    const owner = addOwner(counted);
    fill(counted, { ...key(owner.id), period: next }, 1);
    expect(takeAt(counted, owner.id, 'activate', now)).toEqual({ kind: 'taken' });
    const refused = registry();
    const other = addOwner(refused);
    fill(refused, { ...key(other.id), period: later }, 1);
    expect(takeAt(refused, other.id, 'activate', now)).toMatchObject({ kind: 'limited' });
  });
});

describe('whole-contract deletion (detached rows)', () => {
  it('keeps the rows without their contract, counts them by applied_at, and refuses a resend', () => {
    const reg = registry();
    const x = addOwner(reg);
    const y = addOwner(reg, { plan: 'basic', validUntil: iso('2026-12-01') });
    reg.store.reserveClub({
      id: 'c_000000000001',
      ownerId: x.id,
      clientId: 'request-one',
      name: 'Family',
      nickname: 'Host',
      createdAt: iso('2026-01-01'),
      memberCount: 1,
      status: 'provisioning',
      visibility: 'private',
      approvalRequired: false,
      allowedGameIds: null,
    });
    const onIos = ios(OTID, TID, bindingOf(x));
    const onAndroid = android(TOKEN, bindingOf(x));
    const refunded = android(TOKEN_2, bindingOf(x));
    const testPass = android(TOKEN_3, bindingOf(x), { environment: 'test' });
    reg.atomic(() => applyBody(reg, x.id, onIos, SEALED, null, at('2026-01-10T00:00:00Z')));
    reg.atomic(() =>
      applyBody(reg, x.id, onAndroid, SEALED, ORDER_KEY, at('2026-01-11T00:00:00Z')),
    );
    apply(reg, x, refunded, '2026-01-12T00:00:00Z');
    apply(reg, x, testPass, '2026-01-13T00:00:00Z');
    reg.atomic(() => revokeBody(reg, refunded.id, null, at('2026-01-20T00:00:00Z')));
    // Refunded before it was applied: an orphan, which the deletion never touches.
    const orphan = android('fake-purchase-token-0004', null, { state: 'refunded' });
    reg.atomic(() => revokeBody(reg, orphan, null, at('2026-01-20T00:00:00Z')));
    reg.atomic(() => {
      reg.ledger.upsertContractMark('force_lowered', x.id, iso('2026-01-21'));
      reg.ledger.markPass('transaction_differs', onIos.id, iso('2026-01-21'));
    });
    const stats = { applied: 2, revoked: 1, refundedBeforeApplied: 1, test: 1 };
    expect(reg.ledger.stats()).toEqual(stats);

    // The runbook's option-A statements, run as the operator would on the stopped server's file.
    const sqlite = new DatabaseSync(reg.path);
    sqlite.exec('PRAGMA foreign_keys = ON');
    sqlite.exec('BEGIN IMMEDIATE');
    const owner = x.id;
    sqlite
      .prepare(
        `UPDATE managed_passes
           SET owner_id = NULL, reference_sealed = NULL, order_key = NULL, next_check = NULL
         WHERE owner_id = :owner`,
      )
      .run({ owner });
    sqlite.prepare('DELETE FROM managed_pass_marks WHERE owner_id = :owner').run({ owner });
    sqlite.prepare('DELETE FROM managed_pass_bindings WHERE owner_id = :owner').run({ owner });
    sqlite.prepare('DELETE FROM managed_clubs WHERE owner_id = :owner').run({ owner });
    sqlite.prepare('DELETE FROM managed_owners WHERE id = :owner').run({ owner });
    sqlite.exec('COMMIT');
    sqlite.close();

    expect(reg.store.owner(x.id)).toBeNull();
    expect(reg.ledger.bindingOf(x.id)).toBeNull();
    expect(reg.ledger.contractMark('force_lowered', x.id)).toBeNull();
    expect(reg.ledger.passesOf(x.id)).toEqual([]);
    expect(reg.ledger.byOrderKey(ORDER_KEY)).toEqual([]);
    for (const v of [onIos, onAndroid, refunded, testPass]) {
      expect(reg.ledger.pass(v.id)).toMatchObject({
        ownerId: null,
        referenceSealed: null,
        orderKey: null,
        nextCheck: null,
      });
    }
    expect(reg.ledger.pass(onIos.id)).toMatchObject({
      state: 'applied',
      appliedAt: iso('2026-01-10'),
      startsAt: iso('2026-01-10'),
    });
    expect(reg.ledger.marksOfPass(onIos.id).map((mark) => mark.kind)).toEqual([
      'transaction_differs',
    ]);
    expect(reg.ledger.stats()).toEqual(stats);
    expect(reg.driver.all('PRAGMA foreign_key_check')).toEqual([]);

    // The purchases sent again by another contract, with the binding they were bought under.
    for (const v of [onIos, onAndroid]) {
      expect(reg.atomic(() => applyBody(reg, y.id, v, SEALED, null, at('2026-02-01')))).toEqual({
        kind: 'bound-elsewhere',
        appliedElsewhere: true,
      });
    }
    expect(
      reg.atomic(() => applyBody(reg, y.id, refunded, SEALED, null, at('2026-02-01'))),
    ).toEqual({ kind: 'revoked' });
    expect(reg.ledger.passesOf(y.id)).toEqual([]);
    expect(reg.store.owner(y.id)?.validUntil).toBe(iso('2026-12-01'));

    // A refund found later on a detached row only changes its state.
    reg.atomic(() => revokeBody(reg, onAndroid.id, null, at('2026-02-02T00:00:00Z')));
    expect(reg.ledger.pass(onAndroid.id)).toMatchObject({ ownerId: null, state: 'revoked' });
    expect(reg.ledger.marksOfPass(onAndroid.id)).toEqual([]);
    expect(reg.ledger.stats()).toEqual({
      applied: 1,
      revoked: 2,
      refundedBeforeApplied: 1,
      test: 1,
    });
    expect(reg.store.owner(y.id)?.validUntil).toBe(iso('2026-12-01'));
  });
});

describe('operator reads', () => {
  it('lists test and marked passes by id, fifty to a page', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const ids: string[] = [];
    for (let i = 0; i < 51; i += 1) {
      const v = android(`fake-purchase-token-1${String(i).padStart(3, '0')}`, bindingOf(owner), {
        environment: 'test',
      });
      apply(reg, owner, v, '2026-03-01T00:00:00Z');
      ids.push(v.id);
    }
    ids.sort();
    const first = reg.ledger.list('test', null);
    expect(first.passes.map((row) => row.id)).toEqual(ids.slice(0, 50));
    expect(first.nextCursor).toBe(ids[49]);
    const second = reg.ledger.list('test', first.nextCursor);
    expect(second.passes.map((row) => row.id)).toEqual(ids.slice(50));
    expect(second.nextCursor).toBeNull();
    expect(reg.ledger.list('marked', null)).toEqual({ passes: [], nextCursor: null });
    reg.atomic(() => reg.ledger.markPass('transaction_differs', ids[7]!, iso('2026-03-02')));
    expect(reg.ledger.list('marked', null).passes.map((row) => row.id)).toEqual([ids[7]]);
    // A second mark lists the pass once, and pushes no other pass off a page.
    reg.atomic(() => reg.ledger.markPass('refund_review', ids[7]!, iso('2026-03-03')));
    expect(reg.ledger.list('marked', null).passes.map((row) => row.id)).toEqual([ids[7]]);
    expect(reg.ledger.list('test', null).passes.map((row) => row.id)).toEqual(ids.slice(0, 50));
    expect(reg.ledger.stats()).toEqual({
      applied: 0,
      revoked: 0,
      refundedBeforeApplied: 0,
      test: 51,
    });
  });

  it('moves a contract mark to the latest time instead of adding another', () => {
    const reg = registry();
    const owner = addOwner(reg);
    reg.atomic(() => reg.ledger.upsertContractMark('force_lowered', owner.id, iso('2026-03-01')));
    reg.atomic(() => reg.ledger.upsertContractMark('force_lowered', owner.id, iso('2026-04-01')));
    expect(reg.ledger.contractMark('force_lowered', owner.id)).toEqual({
      kind: 'force_lowered',
      createdAt: iso('2026-04-01'),
    });
    expect(
      reg.driver.get('SELECT COUNT(*) AS n FROM managed_pass_marks WHERE owner_id = ?', owner.id)
        ?.n,
    ).toBe(1);
    expect(reg.ledger.ownerByBinding(bindingOf(owner))).toBe(owner.id);
    expect(reg.ledger.ownerByBinding(bindingOf(owner).replace(/[0-9A-F]/, 'X'))).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// The same blocks behind the route: the managed service on a registry file, called in process so
// a test can hold the verification service, interleave requests, and open the file itself.
// ---------------------------------------------------------------------------------------------

const ORDER = 'GPA.0000-0000-0000-00001';

interface RouteApp {
  stub: PassStub;
  registryPath: string;
  /** The registry connection the routes use, through a driver a test can make fail. */
  driver: SqlDriver;
  deps: PassBlockDeps;
  /** A block opened by the test itself, which `beforeBlocks` does not see. */
  block: Atomic;
  now: Date;
  /** While set, a `run` statement it matches throws, as a failed write would. */
  failRuns: RegExp | null;
  /** The settings the API reads on each request; a test may replace them, as a redeploy would. */
  passes: { settings: PassSettings; verifier: PassFetch | null };
  /**
   * One entry per block the routes open from now on, in order: a function runs just before that
   * block, outside any transaction — the moment between a route's last await and its block.
   */
  beforeBlocks: Array<(() => void) | null>;
  call(
    method: string,
    path: string,
    init?: { token?: string; body?: unknown; ip?: string; upload?: Upload },
  ): Promise<{ status: number; json: Reply['json'] }>;
  close(): Promise<void>;
}

/** A body whose bytes arrive only after `release`; `started` resolves once it is being read. */
interface Upload {
  started: Promise<void>;
  release(): void;
  read(): Promise<void>;
}

function heldUpload(): Upload {
  let started = (): void => {};
  let release = (): void => {};
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    started: startedPromise,
    release,
    async read() {
      started();
      await released;
    },
  };
}

/**
 * The managed API with the same parts `createNodeManaged` gives it, built here so a test can
 * reach the registry driver and the moment before each block. Tenants are never reached unless a
 * test hands in its own transport: these contracts open no club.
 */
async function routeApp(options: { transport?: ManagedTransport } = {}): Promise<RouteApp> {
  const stub = await startPassStub();
  const dataDir = mkdtempSync(join(dir, 'app-'));
  const managed = { secret: MANAGED_SECRET, adminKey: MANAGED_ADMIN_KEY, corsOrigins: [] };
  const registryFile = join(dataDir, 'directory.sqlite');
  const { db } = open(registryFile);
  const driver: SqlDriver = {
    exec: (script) => db.driver.exec(script),
    run: (sql, ...params) => {
      if (app.failRuns?.test(sql)) throw new Error('write failed');
      return db.driver.run(sql, ...params);
    },
    get: (sql, ...params) => db.driver.get(sql, ...params),
    all: (sql, ...params) => db.driver.all(sql, ...params),
  };
  const base = nodeAtomic(driver);
  const atomic: Atomic = (fn) => {
    const before = app.beforeBlocks.shift();
    if (before) before();
    return base(fn);
  };
  const store = new ManagedStore(driver);
  const ledger = new PassLedger(driver, atomic);
  const settings = passSettingsFrom(
    { ...passVars({ stub }), CLUB_PASS_VERIFICATION_URL: stub.url },
    managed,
    false,
  );
  const unreachable = (): never => {
    throw new Error('no tenant in these tests');
  };
  const verifier: PassFetch = (url, init) => globalThis.fetch(url, init);
  const passes = { ledger, settings, verifier };
  const api = createManagedApi({
    store,
    config: managed,
    passes,
    transport: options.transport ?? {
      initialize: async () => unreachable(),
      connect: async () => unreachable(),
      describe: async () => unreachable(),
      rekeyOwner: async () => unreachable(),
      authorizeOwner: async () => unreachable(),
      admits: async () => unreachable(),
      request: async () => unreachable(),
    },
  });
  const app: RouteApp = {
    stub,
    registryPath: registryFile,
    driver,
    deps: { store, ledger },
    block: base,
    now: new Date('2026-09-09T09:00:00.000Z'),
    failRuns: null,
    passes,
    beforeBlocks: [],
    async call(method, path, init = {}) {
      const bytes =
        init.body === undefined
          ? new Uint8Array(0)
          : new TextEncoder().encode(JSON.stringify(init.body));
      const headers: Record<string, string> = {};
      if (init.token !== undefined) headers.authorization = `Bearer ${init.token}`;
      const upload = init.upload;
      const request: ApiRequest = {
        method,
        // A club's own routes are reached through the registry, as an app reaches them.
        url: new URL(
          /^\/clubs\/[^/]+\/api\//.test(path)
            ? `http://club.test${path}`
            : `http://club.test/api/v1/managed${path}`,
        ),
        header: (name) => headers[name],
        body: {
          contentLength: String(bytes.byteLength),
          contentType: init.body === undefined ? undefined : 'application/json',
          async *chunks() {
            if (upload !== undefined) await upload.read();
            if (bytes.byteLength > 0) yield bytes;
          },
        },
        clientIp: init.ip ?? '192.0.2.1',
        origin: 'http://club.test',
        now: new Date(app.now),
      };
      const response = await api.handle(request);
      return {
        status: response.status,
        json: response.body === null ? {} : (JSON.parse(response.body) as Reply['json']),
      };
    },
    async close() {
      await stub.close();
    },
  };
  return app;
}

describe('the activate route on a registry file', () => {
  let app: RouteApp;
  let serial = 0;
  let address = 0;

  beforeEach(async () => {
    app = await routeApp();
  });
  afterEach(async () => {
    await app.close();
    expect(app.stub.problems).toEqual([]);
  });

  async function routeOwner(): Promise<{ id: string; token: string; binding: string }> {
    serial += 1;
    const created = await app.call('POST', '/admin/owners', {
      token: MANAGED_ADMIN_KEY,
      body: { reference: `route_owner_${serial}`, plan: 'trial', validUntil: null },
    });
    expect(created.status).toBe(201);
    const token = String(created.json.ownerToken);
    const passes = await app.call('GET', '/passes', { token });
    expect(passes.status).toBe(200);
    return { id: String(created.json.owner.id), token, binding: String(passes.json.binding) };
  }

  const send = (who: { token: string }, body: unknown, ip?: string) => {
    address += 1;
    return app.call('POST', '/passes/activate', {
      token: who.token,
      body,
      ip: ip ?? `198.51.100.${address % 250}`,
    });
  };
  const androidProof = (token: string, preconsume = false) =>
    preconsume
      ? { platform: 'android', purchaseToken: token, preconsume: true }
      : { platform: 'android', purchaseToken: token };
  const answer = (fields: AnswerFields) => app.stub.respond((call) => ok(call, fields));
  const ownerOf = async (who: { token: string }) =>
    (await app.call('GET', '/owner', { token: who.token })).json.owner as {
      plan: string;
      validUntil: string | null;
    };
  const passRows = async (who: { token: string }) =>
    (await app.call('GET', '/passes', { token: who.token })).json.passes as Array<
      Record<string, string>
    >;

  it('applies one purchase sent twice at once exactly once', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    app.stub.hold();
    const both = [send(who, androidProof(TOKEN)), send(who, androidProof(TOKEN))];
    await app.stub.waitForCalls(2);
    app.stub.release();
    const replies = await Promise.all(both);
    expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
    expect(replies.map((reply) => reply.json.result).sort()).toEqual([
      'already-applied',
      'applied',
    ]);
    expect(await passRows(who)).toHaveLength(1);
    expect((await ownerOf(who)).validUntil).toBe('2027-09-09T09:00:00.000Z');
  });

  it('turns both routes off alike when settings are valid but no verifier was built', async () => {
    const created = await app.call('POST', '/admin/owners', {
      token: MANAGED_ADMIN_KEY,
      body: { reference: 'route_owner_no_verifier', plan: 'trial', validUntil: null },
    });
    expect(created.status).toBe(201);
    const token = String(created.json.ownerToken);
    const id = String(created.json.owner.id);
    expect(app.passes.settings.enabled).toBe(true);
    app.passes.verifier = null;
    const listed = await app.call('GET', '/passes', { token });
    expect(listed.status).toBe(200);
    expect(listed.json).toMatchObject({
      enabled: false,
      sales: null,
      purchasable: false,
      products: null,
      binding: null,
      passes: [],
    });
    expect(app.deps.ledger.bindingOf(id)).toBeNull();
    const refused = await send({ token }, androidProof(TOKEN));
    expect(refused.status).toBe(404);
    expect(refused.json.error.code).toBe('passes_disabled');
    expect(app.deps.ledger.bindingOf(id)).toBeNull();
    expect(await passRows({ token })).toEqual([]);
  });

  it('stacks two purchases sent at once on one contract', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    app.stub.hold();
    const both = [send(who, androidProof(TOKEN)), send(who, androidProof(TOKEN_2))];
    await app.stub.waitForCalls(2);
    app.stub.release();
    expect((await Promise.all(both)).map((reply) => reply.json.result)).toEqual([
      'applied',
      'applied',
    ]);
    expect((await passRows(who)).map((row) => [row.startsAt, row.endsAt])).toEqual([
      ['2026-09-09T09:00:00.000Z', '2027-09-09T09:00:00.000Z'],
      ['2027-09-09T09:00:00.000Z', '2028-09-09T09:00:00.000Z'],
    ]);
    expect((await ownerOf(who)).validUntil).toBe('2028-09-09T09:00:00.000Z');
  });

  it('takes the counters before the call: seven at once, six reach the service', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    app.now = new Date('2026-09-09T08:00:00.000Z');
    expect((await send(who, androidProof(TOKEN))).json.result).toBe('applied');
    app.now = new Date('2026-09-09T09:00:00.000Z');
    answer({ state: 'pending' });
    app.stub.hold();
    const before = app.stub.calls.length;
    const seven = Array.from({ length: 7 }, () => send(who, androidProof(TOKEN_2)));
    await app.stub.waitForCalls(before + 6);
    // Give the seventh every chance to reach the service too, if it could.
    await new Promise((resolve) => setTimeout(resolve, 50));
    app.stub.release();
    const statuses = (await Promise.all(seven)).map((reply) => reply.status).sort();
    expect(statuses).toEqual([202, 202, 202, 202, 202, 202, 429]);
    expect(app.stub.calls.length - before).toBe(6);
  });

  it('keeps the revoke of a refund found by the check before a consume (result values)', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    expect((await send(who, androidProof(TOKEN))).json.result).toBe('applied');
    app.now = new Date('2026-10-09T09:00:00.000Z');
    answer({ binding: who.binding, state: 'refunded', orderId: ORDER });
    const reply = await send(who, androidProof(TOKEN, true));
    expect(reply.status).toBe(409);
    expect(reply.json.error.code).toBe('pass_revoked');
    expect((await passRows(who))[0]).toMatchObject({ state: 'revoked' });
    // The unexpired part was subtracted: the contract now ends when the refund was found.
    expect(await ownerOf(who)).toMatchObject({
      plan: 'basic',
      validUntil: '2026-10-09T09:00:00.000Z',
    });
  });

  it('refuses a deleted contract’s purchases sent again by another contract (option A)', async () => {
    const x = await routeOwner();
    const y = await routeOwner();
    const signed = appleProof({ otid: OTID, tid: TID, appAccountToken: x.binding });
    const iosProof = { platform: 'ios', signedTransaction: signed };
    answer({ binding: x.binding, orderId: null });
    expect((await send(x, iosProof)).json.result).toBe('applied');
    answer({ binding: x.binding, orderId: ORDER });
    expect((await send(x, androidProof(TOKEN))).json.result).toBe('applied');
    expect((await send(x, androidProof(TOKEN_3))).json.result).toBe('applied');
    answer({ binding: x.binding, orderId: ORDER, state: 'refunded' });
    expect((await send(x, androidProof(TOKEN_3, true))).status).toBe(409);

    // The runbook's option-A statements, then the removal of the contract.
    const sqlite = new DatabaseSync(app.registryPath);
    sqlite.exec('PRAGMA foreign_keys = ON');
    sqlite.exec('BEGIN IMMEDIATE');
    const owner = x.id;
    sqlite
      .prepare(
        `UPDATE managed_passes
           SET owner_id = NULL, reference_sealed = NULL, order_key = NULL, next_check = NULL
         WHERE owner_id = :owner`,
      )
      .run({ owner });
    sqlite.prepare('DELETE FROM managed_pass_marks WHERE owner_id = :owner').run({ owner });
    sqlite.prepare('DELETE FROM managed_pass_bindings WHERE owner_id = :owner').run({ owner });
    sqlite.prepare('DELETE FROM managed_clubs WHERE owner_id = :owner').run({ owner });
    sqlite.prepare('DELETE FROM managed_owners WHERE id = :owner').run({ owner });
    sqlite.exec('COMMIT');
    sqlite.close();

    // The store answers as it would: purchased, under x's old binding.
    answer({ binding: x.binding, orderId: ORDER });
    const before = app.stub.calls.length;
    const onAndroid = await send(y, androidProof(TOKEN));
    expect(onAndroid.status).toBe(409);
    expect(onAndroid.json.error).toMatchObject({
      code: 'pass_bound_elsewhere',
      appliedElsewhere: true,
    });
    expect(app.stub.calls.length).toBe(before);
    answer({ binding: x.binding, orderId: null });
    const onIos = await send(y, iosProof);
    expect(onIos.status).toBe(409);
    expect(onIos.json.error).toMatchObject({
      code: 'pass_bound_elsewhere',
      appliedElsewhere: true,
    });
    expect(app.stub.calls.length).toBe(before + 1);
    const revoked = await send(y, androidProof(TOKEN_3));
    expect(revoked.status).toBe(409);
    expect(revoked.json.error.code).toBe('pass_revoked');
    expect(app.stub.calls.length).toBe(before + 1);
    expect(await passRows(y)).toEqual([]);
    expect(await ownerOf(y)).toMatchObject({ plan: 'trial', validUntil: null });
  });

  const iosProof = (binding: string, tid = TID) => ({
    platform: 'ios',
    signedTransaction: appleProof({ otid: OTID, tid, appAccountToken: binding }),
  });
  const iosId = candidateId('ios', 'production', PRODUCT, OTID);
  const passCount = () =>
    Number(app.driver.get('SELECT COUNT(*) AS n FROM managed_passes')?.n ?? -1);

  it('marks one other transaction once over two sends of an applied iOS purchase', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    expect((await send(who, iosProof(who.binding))).json.result).toBe('applied');
    for (let i = 0; i < 2; i += 1) {
      expect((await send(who, iosProof(who.binding, '2000000000000003'))).json.result).toBe(
        'already-applied',
      );
    }
    expect(app.stub.calls).toHaveLength(1);
    expect(
      app.driver.all('SELECT kind, pass_id, owner_id FROM managed_pass_marks ORDER BY seq'),
    ).toEqual([{ kind: 'transaction_differs', pass_id: iosId, owner_id: null }]);
  });

  it('goes on to the service when a refund revokes the iOS row while its reference is opened', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    expect((await send(who, iosProof(who.binding))).json.result).toBe('applied');
    // The refund lands after the route read the row and opened its reference, before its block.
    app.beforeBlocks = [
      () => app.block(() => revokeBody(app.deps, iosId, null, new Date(app.now))),
    ];
    const reply = await send(who, iosProof(who.binding));
    expect(app.beforeBlocks).toEqual([]);
    // Not answered from a ledger that changed: the service is asked, and the revoke stands.
    expect(app.stub.calls).toHaveLength(2);
    expect(reply.status).toBe(409);
    expect(reply.json.error.code).toBe('pass_revoked');
  });

  /**
   * Two sends of one iOS purchase that overlap: `late` arrives first and is held at the service,
   * so it passes the light path while no row exists; `early` is then sent and applied whole.
   * `late` goes on once `resume` is called.
   */
  async function iosRace(who: { token: string; binding: string }, early: string, late: string) {
    let resume = (): void => {};
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let seen = 0;
    app.stub.respond(async (call) => {
      seen += 1;
      if (seen === 1) await held;
      return ok(call, { binding: who.binding });
    });
    const before = app.stub.calls.length;
    const lateReply = send(who, iosProof(who.binding, late));
    await app.stub.waitForCalls(before + 1);
    const earlyReply = await send(who, iosProof(who.binding, early));
    expect(earlyReply.status).toBe(200);
    expect(earlyReply.json.result).toBe('applied');
    expect(app.stub.calls).toHaveLength(before + 2);
    return {
      finish: async () => {
        resume();
        return lateReply;
      },
    };
  }
  const marks = () =>
    app.driver.all('SELECT kind, pass_id, owner_id FROM managed_pass_marks ORDER BY seq');

  it('marks another transaction of an iOS purchase applied while the send was being verified', async () => {
    const who = await routeOwner();
    const race = await iosRace(who, TID, '2000000000000003');
    const late = await race.finish();
    expect(late.status).toBe(200);
    expect(late.json.result).toBe('already-applied');
    expect(marks()).toEqual([{ kind: 'transaction_differs', pass_id: iosId, owner_id: null }]);
    expect(passCount()).toBe(1);
    // The time is what the first send set: the second added none.
    expect((await ownerOf(who)).validUntil).toBe('2027-09-09T09:00:00.000Z');
    // The same transaction sent once more, after the row exists: still one mark.
    expect((await send(who, iosProof(who.binding, '2000000000000003'))).json.result).toBe(
      'already-applied',
    );
    expect(marks()).toHaveLength(1);
    expect(app.stub.calls).toHaveLength(2);
  });

  it('marks nothing when both overlapping sends carry the same transaction', async () => {
    const who = await routeOwner();
    const race = await iosRace(who, TID, TID);
    const late = await race.finish();
    expect(late.status).toBe(200);
    expect(late.json.result).toBe('already-applied');
    expect(marks()).toEqual([]);
    expect((await ownerOf(who)).validUntil).toBe('2027-09-09T09:00:00.000Z');
  });

  it('marks nothing and logs the fixed line when the stored reference of the race does not open', async () => {
    const printed = vi.mocked(console.error);
    const who = await routeOwner();
    const race = await iosRace(who, TID, '2000000000000003');
    app.driver.run(
      'UPDATE managed_passes SET reference_sealed = ? WHERE id = ?',
      'AAAA.BBBB',
      iosId,
    );
    const late = await race.finish();
    expect(late.status).toBe(200);
    expect(late.json.result).toBe('already-applied');
    expect(marks()).toEqual([]);
    expect(printed.mock.calls.map((args) => args.map(String).join(' '))).toEqual([
      'pass reference could not be opened',
    ]);
  });

  it('answers a key replaced while the race’s stored reference is opened as the light path does', async () => {
    const who = await routeOwner();
    const race = await iosRace(who, TID, '2000000000000003');
    // The apply block, then — after the reference was opened — the comparison's block.
    app.beforeBlocks = [null, () => app.deps.store.rotateOwnerToken(who.id, 'f'.repeat(64))];
    const late = await race.finish();
    expect(app.beforeBlocks).toEqual([]);
    expect(late.status).toBe(401);
    expect(late.json).toEqual({
      error: { code: 'unauthorized', message: 'the owner access key has been replaced' },
    });
    // As on the light path, the comparison's block ran before the key was read again.
    expect(marks()).toEqual([{ kind: 'transaction_differs', pass_id: iosId, owner_id: null }]);
  });

  it('opens no block after applying a new iOS purchase, so a key replaced then is not consulted', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    // The counters, the apply; a third block would be a comparison nothing asked for.
    const rotate = () => app.deps.store.rotateOwnerToken(who.id, 'f'.repeat(64));
    app.beforeBlocks = [null, null, rotate];
    const reply = await send(who, iosProof(who.binding));
    expect(reply.status).toBe(200);
    expect(reply.json.result).toBe('applied');
    expect(app.beforeBlocks).toEqual([rotate]);
    app.beforeBlocks = [];
  });

  it.each([
    ['marks only the racing pass', '2000000000000003'],
    ['marks nothing', TID],
  ])('%s when the contract holds another iOS pass and the race carries %s', async (_, late) => {
    const otherOtid = '2000000000000011';
    const who = await routeOwner();
    answer({ binding: who.binding });
    const earlier = await send(who, {
      platform: 'ios',
      signedTransaction: appleProof({
        otid: otherOtid,
        tid: '2000000000000012',
        appAccountToken: who.binding,
      }),
    });
    expect(earlier.json.result).toBe('applied');
    const race = await iosRace(who, TID, late);
    const reply = await race.finish();
    expect(reply.status).toBe(200);
    expect(reply.json.result).toBe('already-applied');
    expect(passCount()).toBe(2);
    // The mark, if any, is on the pass whose proof differs; the earlier pass has none.
    expect(app.driver.all('SELECT kind, pass_id FROM managed_pass_marks ORDER BY seq')).toEqual(
      late === TID ? [] : [{ kind: 'transaction_differs', pass_id: iosId }],
    );
  });

  it('still answers already-applied when a refund revokes the pass while the race compares', async () => {
    const who = await routeOwner();
    const race = await iosRace(who, TID, '2000000000000003');
    // The apply block, then the refund just before the comparison's block.
    app.beforeBlocks = [
      null,
      () => app.block(() => revokeBody(app.deps, iosId, null, new Date(app.now))),
    ];
    const late = await race.finish();
    expect(app.beforeBlocks).toEqual([]);
    // The store said purchased and the apply block said already applied; the refund came after.
    expect(late.status).toBe(200);
    expect(late.json.result).toBe('already-applied');
    expect(marks()).toEqual([]);
    expect(await passRows(who)).toEqual([expect.objectContaining({ state: 'revoked' })]);
  });

  it('answers 401 for a contract deleted just before the apply block, and applies nothing', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    const deleteContract = () => {
      for (const sql of [
        'DELETE FROM managed_pass_marks WHERE owner_id = ?',
        'DELETE FROM managed_pass_bindings WHERE owner_id = ?',
        'DELETE FROM managed_clubs WHERE owner_id = ?',
        'DELETE FROM managed_owners WHERE id = ?',
      ])
        app.driver.run(sql, who.id);
    };
    // The first block takes the counters; the contract goes before the second, the apply.
    app.beforeBlocks = [null, deleteContract];
    const reply = await send(who, androidProof(TOKEN));
    expect(app.beforeBlocks).toEqual([]);
    expect(app.stub.calls).toHaveLength(1);
    expect(reply.status).toBe(401);
    expect(reply.json.error.code).toBe('unauthorized');
    expect(passCount()).toBe(0);
  });

  it('rolls the pass row back with the contract update that failed (one block)', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    app.failRuns = /^UPDATE managed_owners/;
    const reply = await send(who, androidProof(TOKEN));
    app.failRuns = null;
    expect(reply.status).toBe(500);
    expect(reply.json.error.code).toBe('internal_error');
    expect(passCount()).toBe(0);
    expect(await ownerOf(who)).toMatchObject({ plan: 'trial', validUntil: null });
    // Nothing half-written stands in the way: the next send applies it.
    expect((await send(who, androidProof(TOKEN))).json.result).toBe('applied');
  });

  it('keeps the order key of a refund found before the purchase was applied', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding, state: 'refunded', orderId: ORDER });
    const reply = await send(who, androidProof(TOKEN_2));
    expect(reply.status).toBe(409);
    expect(reply.json.error.code).toBe('pass_revoked');
    expect(
      app.driver.get(
        'SELECT state, owner_id, order_key FROM managed_passes WHERE id = ?',
        candidateId('android', 'production', PRODUCT, TOKEN_2),
      ),
    ).toEqual({
      state: 'revoked',
      owner_id: null,
      order_key: orderKey(PASS_SEALING_SECRET, ORDER),
    });
  });

  it('reads the key again once the body has arrived, before counting or asking', async () => {
    const who = await routeOwner();
    answer({ binding: who.binding });
    const upload = heldUpload();
    const sending = app.call('POST', '/passes/activate', {
      token: who.token,
      body: androidProof(TOKEN),
      upload,
    });
    await upload.started;
    const rotated = await app.call('POST', `/admin/owners/${who.id}/rotate-token`, {
      token: MANAGED_ADMIN_KEY,
    });
    expect(rotated.status).toBe(200);
    upload.release();
    const reply = await sending;
    expect(reply.status).toBe(401);
    expect(reply.json.error.code).toBe('unauthorized');
    expect(app.stub.calls).toHaveLength(0);
    expect(counters(app.driver)).toEqual([]);
    expect(passCount()).toBe(0);
  });

  /** Sends `who`'s purchase at `now` and holds it while its body uploads. */
  async function heldSend(who: { token: string }, now: string) {
    app.now = new Date(now);
    const upload = heldUpload();
    const reply = app.call('POST', '/passes/activate', {
      token: who.token,
      body: androidProof(TOKEN),
      upload,
    });
    await upload.started;
    return { upload, reply };
  }

  it('refuses a request from the hour its contract used up, after the next hour has counted', async () => {
    const x = await routeOwner();
    const y = await routeOwner();
    answer({ state: 'pending' });
    for (let minute = 50; minute < 56; minute += 1) {
      app.now = new Date(`2026-09-09T10:${minute}:00.000Z`);
      expect((await send(x, androidProof(TOKEN))).status).toBe(202);
    }
    const late = await heldSend(x, '2026-09-09T10:59:59.000Z');
    app.now = new Date('2026-09-09T11:00:01.000Z');
    expect((await send(y, androidProof(TOKEN_2))).status).toBe(202);
    const calls = app.stub.calls.length;
    const before = counters(app.driver);
    late.upload.release();
    const reply = await late.reply;
    expect(reply.status).toBe(429);
    expect(reply.json.error.code).toBe('rate_limited');
    expect(app.stub.calls).toHaveLength(calls);
    expect(counters(app.driver)).toEqual(before);
  });

  it('refuses a request from the day the unpaid share ran out, after the next day has counted', async () => {
    const x = await routeOwner();
    const y = await routeOwner();
    answer({ state: 'pending' });
    app.driver.run(
      'INSERT INTO managed_pass_counters (bucket, subject, period, count) VALUES (?, ?, ?, ?)',
      'day-unpaid',
      'activate',
      '2026-09-09',
      300,
    );
    const late = await heldSend(x, '2026-09-09T23:59:59.000Z');
    app.now = new Date('2026-09-10T00:00:01.000Z');
    expect((await send(y, androidProof(TOKEN_2))).status).toBe(202);
    const calls = app.stub.calls.length;
    const before = counters(app.driver);
    late.upload.release();
    const reply = await late.reply;
    expect(reply.status).toBe(503);
    expect(reply.json.error.code).toBe('pass_verification_unavailable');
    expect(app.stub.calls).toHaveLength(calls);
    expect(counters(app.driver)).toEqual(before);
  });

  it('refuses a request held from an hour two hours behind the newest count, with attempts left', async () => {
    const x = await routeOwner();
    const y = await routeOwner();
    answer({ state: 'pending' });
    app.now = new Date('2026-09-09T10:50:00.000Z');
    expect((await send(x, androidProof(TOKEN))).status).toBe(202);
    const late = await heldSend(x, '2026-09-09T10:59:59.000Z');
    app.now = new Date('2026-09-09T12:00:01.000Z');
    expect((await send(y, androidProof(TOKEN_2))).status).toBe(202);
    const calls = app.stub.calls.length;
    const before = counters(app.driver);
    late.upload.release();
    const reply = await late.reply;
    expect(reply.status).toBe(429);
    expect(reply.json.error.code).toBe('rate_limited');
    expect(app.stub.calls).toHaveLength(calls);
    expect(counters(app.driver)).toEqual(before);
  });

  it('counts a request held across one hour in the hour it arrived', async () => {
    const x = await routeOwner();
    const y = await routeOwner();
    answer({ state: 'pending' });
    app.now = new Date('2026-09-09T10:50:00.000Z');
    expect((await send(x, androidProof(TOKEN))).status).toBe(202);
    const late = await heldSend(x, '2026-09-09T10:59:59.000Z');
    app.now = new Date('2026-09-09T11:00:01.000Z');
    expect((await send(y, androidProof(TOKEN_2))).status).toBe(202);
    const calls = app.stub.calls.length;
    late.upload.release();
    expect((await late.reply).status).toBe(202);
    expect(app.stub.calls).toHaveLength(calls + 1);
    const hourOfX = counters(app.driver).filter(
      (row) => row.bucket === 'activate-owner' && row.subject === x.id,
    );
    expect(hourOfX).toEqual([
      { bucket: 'activate-owner', subject: x.id, period: '2026-09-09T10', count: 2 },
    ]);
  });

  it('never prints a proof, token, transaction id or order id', async () => {
    const printed = vi.mocked(console.error);
    const who = await routeOwner();
    const signed = appleProof({ otid: OTID, tid: TID, appAccountToken: who.binding });
    answer({ binding: who.binding });
    expect((await send(who, { platform: 'ios', signedTransaction: signed })).status).toBe(200);
    answer({ binding: who.binding, orderId: ORDER });
    expect((await send(who, androidProof(TOKEN))).status).toBe(200);
    // The answers that write a log line: another product, and a refusal by the service.
    answer({ binding: who.binding, impossibleProductId: 'other_product', orderId: ORDER });
    expect((await send(who, androidProof(TOKEN_2))).status).toBe(503);
    app.stub.respond(() => ({ status: 401, body: { error: 'credential' } }));
    expect((await send(who, androidProof(TOKEN_2))).status).toBe(503);
    // An iOS replay whose stored reference does not open: the ledger row is tampered with.
    const sqlite = new DatabaseSync(app.registryPath);
    sqlite
      .prepare('UPDATE managed_passes SET reference_sealed = ? WHERE id = ?')
      .run('AAAA.BBBB', candidateId('ios', 'production', PRODUCT, OTID));
    sqlite.close();
    expect((await send(who, { platform: 'ios', signedTransaction: signed })).status).toBe(200);
    const lines = printed.mock.calls.map((args) => args.map(String).join(' '));
    expect(lines).toEqual([
      'pass verifier answered another product',
      'pass verification refused: credential',
      'pass reference could not be opened',
    ]);
    const everything = JSON.stringify([
      printed.mock.calls,
      vi.mocked(console.log).mock.calls,
      vi.mocked(console.warn).mock.calls,
    ]);
    for (const secret of [signed, TOKEN, TOKEN_2, OTID, TID, ORDER]) {
      expect(everything).not.toContain(secret);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The operator's side on a registry file: the contract mark `force_lowered`, which no route
// shows, the forced write as one block, and the statistics with and without a ledger.
// ---------------------------------------------------------------------------------------------

describe('the operator routes on a registry file', () => {
  let app: RouteApp;
  let serial = 0;

  beforeEach(async () => {
    app = await routeApp();
  });
  afterEach(async () => {
    await app.close();
    expect(app.stub.problems).toEqual([]);
  });

  async function paidOwner(token = TOKEN): Promise<{ id: string; token: string }> {
    serial += 1;
    const created = await app.call('POST', '/admin/owners', {
      token: MANAGED_ADMIN_KEY,
      body: { reference: `operator_owner_${serial}`, plan: 'trial', validUntil: null },
    });
    expect(created.status).toBe(201);
    const who = { id: String(created.json.owner.id), token: String(created.json.ownerToken) };
    const binding = String((await app.call('GET', '/passes', { token: who.token })).json.binding);
    app.stub.respond((call) => ok(call, { binding }));
    const applied = await app.call('POST', '/passes/activate', {
      token: who.token,
      body: { platform: 'android', purchaseToken: token },
      ip: `198.51.100.${serial}`,
    });
    expect(applied.json.result).toBe('applied');
    return who;
  }

  const patch = (who: { id: string }, body: Record<string, unknown>) =>
    app.call('PATCH', `/admin/owners/${who.id}`, { token: MANAGED_ADMIN_KEY, body });
  const expiry = (who: { id: string }) =>
    app.driver.get('SELECT valid_until FROM managed_owners WHERE id = ?', who.id)?.valid_until;
  const contractMarks = () =>
    app.driver.all(
      'SELECT kind, pass_id, owner_id, created_at FROM managed_pass_marks WHERE owner_id IS NOT NULL',
    );

  it('writes the forced expiry and the force_lowered mark together, and moves the mark', async () => {
    const who = await paidOwner();
    // 2026-09-09T09:00 → 2027-09-09T09:00. Raising, keeping, and force on either: no mark.
    for (const body of [
      { validUntil: '2027-10-01T00:00:00.000Z' },
      { validUntil: '2027-10-01T00:00:00.000Z', force: true },
      { validUntil: '2027-11-01T00:00:00.000Z', force: true },
    ]) {
      expect((await patch(who, body)).status).toBe(200);
    }
    expect(contractMarks()).toEqual([]);
    // Refused without force: neither the expiry nor a mark.
    app.now = new Date('2026-10-01T00:00:00.000Z');
    expect((await patch(who, { validUntil: '2027-01-01T00:00:00.000Z' })).status).toBe(409);
    expect(expiry(who)).toBe('2027-11-01T00:00:00.000Z');
    expect(contractMarks()).toEqual([]);
    expect((await patch(who, { validUntil: '2027-01-01T00:00:00.000Z', force: true })).status).toBe(
      200,
    );
    expect(expiry(who)).toBe('2027-01-01T00:00:00.000Z');
    expect(contractMarks()).toEqual([
      {
        kind: 'force_lowered',
        pass_id: null,
        owner_id: who.id,
        created_at: '2026-10-01T00:00:00.000Z',
      },
    ]);
    // A second forced lowering moves the one mark to its own request's time.
    app.now = new Date('2026-11-15T12:00:00.000Z');
    expect((await patch(who, { validUntil: '2026-12-01T00:00:00.000Z', force: true })).status).toBe(
      200,
    );
    expect(expiry(who)).toBe('2026-12-01T00:00:00.000Z');
    expect(contractMarks()).toEqual([
      {
        kind: 'force_lowered',
        pass_id: null,
        owner_id: who.id,
        created_at: '2026-11-15T12:00:00.000Z',
      },
    ]);
  });

  it('guards a lowering, and marks the forced one, once the pass settings are gone', async () => {
    const who = await paidOwner();
    // The verification target removed, as a deployment that stopped selling passes would be.
    app.passes.settings = passSettingsFrom(
      passVars({ stub: app.stub }),
      { secret: MANAGED_SECRET, adminKey: MANAGED_ADMIN_KEY },
      false,
    );
    expect(app.passes.settings.enabled).toBe(false);
    app.now = new Date('2026-10-01T00:00:00.000Z');
    const refused = await patch(who, { validUntil: '2027-01-01T00:00:00.000Z' });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe('force_required');
    expect(expiry(who)).toBe('2027-09-09T09:00:00.000Z');
    expect(contractMarks()).toEqual([]);
    expect((await patch(who, { validUntil: '2027-01-01T00:00:00.000Z', force: true })).status).toBe(
      200,
    );
    expect(expiry(who)).toBe('2027-01-01T00:00:00.000Z');
    expect(contractMarks()).toEqual([
      {
        kind: 'force_lowered',
        pass_id: null,
        owner_id: who.id,
        created_at: '2026-10-01T00:00:00.000Z',
      },
    ]);
  });

  it('rolls the forced expiry back with the mark that failed (one block)', async () => {
    const who = await paidOwner();
    app.failRuns = /^INSERT INTO managed_pass_marks/;
    const reply = await patch(who, { validUntil: '2026-12-01T00:00:00.000Z', force: true });
    app.failRuns = null;
    expect(reply.status).toBe(500);
    expect(reply.json.error.code).toBe('internal_error');
    expect(expiry(who)).toBe('2027-09-09T09:00:00.000Z');
    expect(contractMarks()).toEqual([]);
    // Nothing is left open on the connection: the same request now succeeds.
    expect((await patch(who, { validUntil: '2026-12-01T00:00:00.000Z', force: true })).status).toBe(
      200,
    );
    expect(expiry(who)).toBe('2026-12-01T00:00:00.000Z');
    expect(contractMarks()).toHaveLength(1);
  });

  it('E4b with the force_lowered mark deleted gives the same numbers', async () => {
    app.now = new Date('2026-01-10T00:00:00.000Z');
    const who = await paidOwner();
    expect(expiry(who)).toBe('2027-01-10T00:00:00.000Z');
    expect((await patch(who, { validUntil: '2027-07-10T00:00:00.000Z' })).status).toBe(200);
    app.now = new Date('2026-03-01T00:00:00.000Z');
    expect((await patch(who, { validUntil: '2027-04-10T00:00:00.000Z', force: true })).status).toBe(
      200,
    );
    expect(contractMarks()).toHaveLength(1);
    app.driver.run('DELETE FROM managed_pass_marks WHERE owner_id = ?', who.id);
    expect(contractMarks()).toEqual([]);
    app.now = new Date('2026-04-01T00:00:00.000Z');
    const binding = String((await app.call('GET', '/passes', { token: who.token })).json.binding);
    app.stub.respond((call) => ok(call, { binding, state: 'refunded' }));
    const refunded = await app.call('POST', '/passes/activate', {
      token: who.token,
      body: { platform: 'android', purchaseToken: TOKEN, preconsume: true },
    });
    expect(refunded.status).toBe(409);
    expect(refunded.json.error.code).toBe('pass_revoked');
    expect(expiry(who)).toBe('2026-06-30T00:00:00.000Z');
    expect(app.driver.all('SELECT kind FROM managed_pass_marks WHERE pass_id IS NOT NULL')).toEqual(
      [],
    );
  });

  it('counts a detached applied row as applied in GET /admin/stats', async () => {
    const who = await paidOwner();
    await paidOwner(TOKEN_2);
    const stats = async () =>
      (await app.call('GET', '/admin/stats', { token: MANAGED_ADMIN_KEY })).json.passes;
    expect(await stats()).toEqual({ applied: 2, revoked: 0, refundedBeforeApplied: 0, test: 0 });
    // The option-A runbook's statements for one contract.
    const sqlite = new DatabaseSync(app.registryPath);
    sqlite.exec('PRAGMA foreign_keys = ON');
    sqlite.exec('BEGIN IMMEDIATE');
    sqlite
      .prepare(
        `UPDATE managed_passes
           SET owner_id = NULL, reference_sealed = NULL, order_key = NULL, next_check = NULL
         WHERE owner_id = :owner`,
      )
      .run({ owner: who.id });
    sqlite.prepare('DELETE FROM managed_pass_bindings WHERE owner_id = :owner').run({
      owner: who.id,
    });
    sqlite.prepare('DELETE FROM managed_owners WHERE id = :owner').run({ owner: who.id });
    sqlite.exec('COMMIT');
    sqlite.close();
    expect(await stats()).toEqual({ applied: 2, revoked: 0, refundedBeforeApplied: 0, test: 0 });
    const detached = candidateId('android', 'production', PRODUCT, TOKEN);
    const reply = await app.call('GET', `/admin/passes/${detached}`, { token: MANAGED_ADMIN_KEY });
    expect(reply.json.pass).toMatchObject({ ownerId: null, state: 'applied' });
  });
});

describe('the managed API built without a ledger', () => {
  function bareApi() {
    const { db } = open();
    const store = new ManagedStore(db.driver);
    const managed = { secret: MANAGED_SECRET, adminKey: MANAGED_ADMIN_KEY, corsOrigins: [] };
    const unreachable = (): never => {
      throw new Error('no tenant in these tests');
    };
    const api = createManagedApi({
      store,
      config: managed,
      transport: {
        initialize: async () => unreachable(),
        connect: async () => unreachable(),
        describe: async () => unreachable(),
        rekeyOwner: async () => unreachable(),
        authorizeOwner: async () => unreachable(),
        admits: async () => unreachable(),
        request: async () => unreachable(),
      },
    });
    return async (method: string, path: string, body?: unknown) => {
      const bytes =
        body === undefined ? new Uint8Array(0) : new TextEncoder().encode(JSON.stringify(body));
      const response = await api.handle({
        method,
        url: new URL(`http://club.test/api/v1/managed${path}`),
        header: (name) => (name === 'authorization' ? `Bearer ${MANAGED_ADMIN_KEY}` : undefined),
        body: {
          contentLength: String(bytes.byteLength),
          contentType: body === undefined ? undefined : 'application/json',
          async *chunks() {
            if (bytes.byteLength > 0) yield bytes;
          },
        },
        clientIp: '192.0.2.1',
        origin: 'http://club.test',
        now: new Date('2026-09-09T09:00:00.000Z'),
      });
      return {
        status: response.status,
        json: response.body === null ? {} : (JSON.parse(response.body) as Reply['json']),
      };
    };
  }

  it('reports zero passes, has no pass routes, and checks force like everywhere else', async () => {
    const call = bareApi();
    const stats = await call('GET', '/admin/stats');
    expect(stats.status).toBe(200);
    expect(Object.keys(stats.json)).toEqual([
      'generatedAt',
      'owners',
      'clubs',
      'passes',
      'perClub',
    ]);
    expect(stats.json.passes).toEqual({
      applied: 0,
      revoked: 0,
      refundedBeforeApplied: 0,
      test: 0,
    });
    for (const [method, path, body] of [
      ['GET', '/admin/passes?filter=test', undefined],
      ['GET', '/admin/passes/0123456789abcdef0123456789abcdef', undefined],
      [
        'POST',
        '/admin/passes/lookup',
        { platform: 'android', orderId: 'GPA.0000-0000-0000-00001' },
      ],
    ] as const) {
      const reply = await call(method, path, body);
      expect({ path, status: reply.status, code: reply.json.error.code }).toEqual({
        path,
        status: 404,
        code: 'not_found',
      });
    }
    const created = await call('POST', '/admin/owners', {
      reference: 'bare_owner',
      plan: 'basic',
      validUntil: '2027-01-01T00:00:00.000Z',
    });
    expect(created.status).toBe(201);
    const id = String(created.json.owner.id);
    const refused = await call('PATCH', `/admin/owners/${id}`, {
      validUntil: '2026-12-01T00:00:00.000Z',
      force: 'yes',
    });
    expect(refused.status).toBe(400);
    expect(refused.json.error.code).toBe('invalid_request');
    const lowered = await call('PATCH', `/admin/owners/${id}`, {
      validUntil: '2026-12-01T00:00:00.000Z',
    });
    expect(lowered.status).toBe(200);
    expect(lowered.json.owner.validUntil).toBe('2026-12-01T00:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------------------------
// Owner key recovery: its counters, its block, and the route on a registry file with clubs.
// ---------------------------------------------------------------------------------------------

describe('the recover counters block', () => {
  const NOW = at('2026-03-01T10:20:00Z');
  const DAY = '2026-03-01';
  const limits = capsFor(100);

  const take = (reg: Registry, ownerId: string, now = NOW) =>
    reg.atomic(() => takeRecoverCounters({ ledger: reg.ledger, limits }, ownerId, now));
  const fill = (reg: Registry, key: CounterKey, count: number) =>
    reg.driver.run(
      'INSERT INTO managed_pass_counters (bucket, subject, period, count) VALUES (?, ?, ?, ?)',
      key.bucket,
      key.subject,
      key.period,
      count,
    );
  const reissues = (id: string, period = DAY): CounterKey => ({
    bucket: 'recover-reissues',
    subject: id,
    period,
  });
  const calls = (id: string, period = DAY): CounterKey => ({
    bucket: 'recover-calls',
    subject: id,
    period,
  });
  const club = (period = DAY): CounterKey => ({ bucket: 'day', subject: 'recover', period });
  const unpaid = (period = DAY): CounterKey => ({
    bucket: 'day-unpaid',
    subject: 'recover',
    period,
  });

  const LIMITS = [
    ['the reissues of the day', 'recover_limited', (id: string) => reissues(id), 3],
    ['the verification calls of the day', 'rate_limited', (id: string) => calls(id), 10],
    ['the club day cap', 'pass_verification_unavailable', () => club(), 90],
    ['the unpaid share', 'pass_verification_unavailable', () => unpaid(), 30],
  ] as const;

  it.each(LIMITS)('refuses at %s, writing nothing', (_name, code, key, limit) => {
    const below = registry();
    const counted = addOwner(below);
    fill(below, key(counted.id), limit - 1);
    expect(take(below, counted.id)).toEqual({ kind: 'taken' });
    const reg = registry();
    const owner = addOwner(reg);
    fill(reg, key(owner.id), limit);
    const before = counters(reg.driver);
    expect(take(reg, owner.id)).toEqual({ kind: 'limited', code });
    expect(counters(reg.driver)).toEqual(before);
  });

  // A request that arrived before a boundary and is counted after its bucket moved two days on
  // may find its own day's rows gone; each key is refused with its own answer.
  it.each(LIMITS)(
    'refuses at %s when its bucket already counts two days on, writing nothing',
    (_name, code, key) => {
      const reg = registry();
      const owner = addOwner(reg);
      const other = addOwner(reg);
      fill(reg, { ...key(other.id), period: '2026-03-03' }, 1);
      const before = counters(reg.driver);
      expect(take(reg, owner.id)).toEqual({ kind: 'limited', code });
      expect(counters(reg.driver)).toEqual(before);
    },
  );

  it('answers in the fixed order when several limits are reached together', () => {
    const reg = registry();
    const owner = addOwner(reg);
    fill(reg, unpaid(), 30);
    expect(take(reg, owner.id)).toMatchObject({ code: 'pass_verification_unavailable' });
    fill(reg, club(), 90);
    expect(take(reg, owner.id)).toMatchObject({ code: 'pass_verification_unavailable' });
    fill(reg, calls(owner.id), 10);
    expect(take(reg, owner.id)).toMatchObject({ code: 'rate_limited' });
    fill(reg, reissues(owner.id), 3);
    expect(take(reg, owner.id)).toMatchObject({ code: 'recover_limited' });
  });

  it('takes the calls, the day and the unpaid share of an unpaid contract, never a reissue', () => {
    const reg = registry();
    const owner = addOwner(reg);
    expect(take(reg, owner.id)).toEqual({ kind: 'taken' });
    expect(counters(reg.driver)).toEqual([
      { bucket: 'day', subject: 'recover', period: DAY, count: 1 },
      { bucket: 'day-unpaid', subject: 'recover', period: DAY, count: 1 },
      { bucket: 'recover-calls', subject: owner.id, period: DAY, count: 1 },
    ]);
  });

  it('counts a contract whose only applied pass is a test purchase as unpaid', () => {
    const reg = registry();
    const owner = addOwner(reg);
    apply(
      reg,
      owner,
      android(TOKEN, bindingOf(owner), { environment: 'test' }),
      '2026-02-01T00:00:00Z',
    );
    fill(reg, unpaid(), 30);
    const before = counters(reg.driver);
    expect(take(reg, owner.id)).toEqual({ kind: 'limited', code: 'pass_verification_unavailable' });
    expect(counters(reg.driver)).toEqual(before);
  });

  it('leaves the unpaid share to contracts without an applied production pass', () => {
    const reg = registry();
    const owner = addOwner(reg);
    apply(reg, owner, android(TOKEN, bindingOf(owner)), '2026-02-01T00:00:00Z');
    fill(reg, unpaid(), 30);
    expect(take(reg, owner.id)).toEqual({ kind: 'taken' });
    expect(reg.ledger.count(unpaid())).toBe(30);
    expect(reg.ledger.count(club())).toBe(1);
  });
});

describe('the recover block', () => {
  const NOW = '2026-03-01T10:20:00Z';
  const HASH = 'recovered-token-hash';
  const reissued = (reg: Registry, id: string) =>
    reg.ledger.count({ bucket: 'recover-reissues', subject: id, period: '2026-03-01' });
  const run = (reg: Registry, ownerId: string, v: PassAnswer, now = NOW) =>
    reg.atomic(() => recoverBody(reg, ownerId, v, SEALED, null, HASH, at(now)));

  it('applies an iOS purchase not yet on the ledger, rotates the key and counts the reissue', () => {
    const reg = registry();
    const owner = addOwner(reg);
    const v = ios(OTID, TID, bindingOf(owner));
    const result = run(reg, owner.id, v);
    expect(result).toMatchObject({ kind: 'rotated', applied: true });
    expect(reg.store.owner(owner.id)).toMatchObject({
      tokenHash: HASH,
      credentialVersion: 2,
      plan: 'basic',
    });
    expect(reg.ledger.pass(v.id)?.state).toBe('applied');
    expect(reissued(reg, owner.id)).toBe(1);
    // The pass already there: nothing applied again, another reissue.
    expect(run(reg, owner.id, v)).toMatchObject({ kind: 'rotated', applied: false });
    expect(reg.ledger.passesOf(owner.id)).toHaveLength(1);
    expect(reissued(reg, owner.id)).toBe(2);
  });

  it.each([
    [
      // Its reissues used up too, so only the re-read of the contract can answer not-found.
      'a contract deleted meanwhile',
      (reg: Registry) => {
        reg.driver.run(
          `INSERT INTO managed_pass_counters VALUES ('recover-reissues', 'o_missing000001', '2026-03-01', 3)`,
        );
        return { id: 'o_missing000001', v: ios(OTID, TID, null) };
      },
      'not-found',
    ],
    [
      'the three reissues used',
      (reg: Registry) => {
        const owner = addOwner(reg);
        reg.driver.run(
          `INSERT INTO managed_pass_counters VALUES ('recover-reissues', ?, '2026-03-01', 3)`,
          owner.id,
        );
        return { id: owner.id, v: ios(OTID, TID, bindingOf(owner)) };
      },
      'limited',
    ],
    [
      'a reissue bucket two days on',
      (reg: Registry) => {
        const owner = addOwner(reg);
        reg.driver.run(
          `INSERT INTO managed_pass_counters VALUES ('recover-reissues', 'o_other0000001', '2026-03-03', 1)`,
        );
        return { id: owner.id, v: ios(OTID, TID, bindingOf(owner)) };
      },
      'limited',
    ],
    [
      'a revoked row',
      (reg: Registry) => {
        const owner = addOwner(reg);
        const v = android(TOKEN, bindingOf(owner));
        apply(reg, owner, v, '2026-02-01T00:00:00Z');
        reg.atomic(() => revokeBody(reg, v.id, null, at('2026-02-02T00:00:00Z')));
        return { id: owner.id, v };
      },
      'revoked',
    ],
    [
      'a row on another contract',
      (reg: Registry) => {
        const holder = addOwner(reg);
        const v = android(TOKEN, bindingOf(holder));
        apply(reg, holder, v, '2026-02-01T00:00:00Z');
        return { id: addOwner(reg).id, v };
      },
      'not-found',
    ],
    [
      'an Android purchase with no row',
      (reg: Registry) => {
        const owner = addOwner(reg);
        return { id: owner.id, v: android(TOKEN, bindingOf(owner)) };
      },
      'not-found',
    ],
    [
      'an iOS purchase bound to another contract',
      (reg: Registry) => {
        const other = addOwner(reg);
        return { id: addOwner(reg).id, v: ios(OTID, TID, bindingOf(other)) };
      },
      'not-found',
    ],
  ] as const)('writes nothing for %s', (_name, setup, kind) => {
    const reg = registry();
    const { id, v } = setup(reg);
    const owners = reg.driver.all('SELECT * FROM managed_owners ORDER BY id');
    const passes = reg.driver.all('SELECT * FROM managed_passes ORDER BY id');
    const before = counters(reg.driver);
    expect(run(reg, id, v)).toEqual({ kind });
    expect(reg.driver.all('SELECT * FROM managed_owners ORDER BY id')).toEqual(owners);
    expect(reg.driver.all('SELECT * FROM managed_passes ORDER BY id')).toEqual(passes);
    expect(counters(reg.driver)).toEqual(before);
  });

  it('rolls the rotation, the applied pass and the contract back with the reissue count that failed', () => {
    const { db } = open();
    let fail = true;
    const driver = forwarding(db.driver);
    driver.run = (sql, ...params) => {
      if (fail && sql.startsWith('INSERT INTO managed_pass_counters'))
        throw new Error('simulated failure');
      db.driver.run(sql, ...params);
    };
    const store = new ManagedStore(driver);
    const ledger = new PassLedger(driver, nodeAtomic(driver));
    const reg: Registry = { driver, path: '', store, ledger, atomic: ledger.atomic };
    const owner = addOwner(reg);
    const v = ios(OTID, TID, bindingOf(owner));
    expect(() => run(reg, owner.id, v)).toThrow('simulated failure');
    expect(store.owner(owner.id)).toMatchObject({
      tokenHash: owner.tokenHash,
      credentialVersion: 1,
      plan: 'trial',
      validUntil: null,
    });
    expect(ledger.pass(v.id)).toBeNull();
    expect(counters(driver)).toEqual([]);
    fail = false;
    expect(run(reg, owner.id, v)).toMatchObject({ kind: 'rotated', applied: true });
  });
});

/** One tenant per club on its own in-memory database, behind a transport a test can steer. */
function tenantTransport() {
  const tenants = new Map<string, ManagedTenant>();
  const config = {
    setupKey: null,
    secret: MANAGED_SECRET,
    corsOrigins: [],
    openJoin: false,
    hosting: { provider: 'managed', manageUrl: null },
  };
  const tenant = (id: string): ManagedTenant => {
    let value = tenants.get(id);
    if (value === undefined) {
      const { db } = open(':memory:');
      value = new ManagedTenant(db.driver, config);
      tenants.set(id, value);
    }
    return value;
  };
  const state = {
    rekeys: 0,
    /** Runs before each re-key with its number from 1; it may wait or throw. */
    onRekey: null as ((n: number) => Promise<void>) | null,
    transport: {
      initialize: async (input) => tenant(input.club.id).initialize(input),
      connect: async (id, credential) => tenant(id).connect(credential),
      describe: async (id) => tenant(id).describe(),
      rekeyOwner: async (id, credential) => {
        state.rekeys += 1;
        if (state.onRekey !== null) await state.onRekey(state.rekeys);
        tenant(id).rekeyOwner(credential);
      },
      authorizeOwner: async (id, token, credential) => tenant(id).authorizeOwner(token, credential),
      admits: async (id, requestId, now) => tenant(id).approvalAdmits(requestId, now),
      request: async (id, request, credential) => tenant(id).handle(request, credential),
    } satisfies ManagedTransport,
  };
  return state;
}

describe('the recover route on a registry file', () => {
  let app: RouteApp;
  let tenants: ReturnType<typeof tenantTransport>;
  let serial = 0;
  let address = 0;

  beforeEach(async () => {
    tenants = tenantTransport();
    app = await routeApp({ transport: tenants.transport });
  });
  afterEach(async () => {
    await app.close();
    expect(app.stub.problems).toEqual([]);
  });

  const ip = () => {
    address += 1;
    return `198.51.100.${address % 250}`;
  };

  /** A contract holding an applied Android purchase of `token`. */
  async function paidOwner(token = TOKEN): Promise<{ id: string; token: string }> {
    serial += 1;
    const created = await app.call('POST', '/admin/owners', {
      token: MANAGED_ADMIN_KEY,
      body: { reference: `recover_owner_${serial}`, plan: 'trial', validUntil: null },
    });
    expect(created.status).toBe(201);
    const who = { id: String(created.json.owner.id), token: String(created.json.ownerToken) };
    const binding = String((await app.call('GET', '/passes', { token: who.token })).json.binding);
    app.stub.respond((call) => ok(call, { binding }));
    const applied = await app.call('POST', '/passes/activate', {
      token: who.token,
      body: { platform: 'android', purchaseToken: token },
      ip: ip(),
    });
    expect(applied.json.result).toBe('applied');
    return who;
  }

  async function newClub(who: { token: string }, clientId: string) {
    const reply = await app.call('POST', '/clubs', {
      token: who.token,
      body: { name: 'Family', nickname: 'Host', clientId },
    });
    expect(reply.status).toBe(201);
    return { id: String(reply.json.club.id), memberToken: String(reply.json.memberToken) };
  }

  const recover = (token = TOKEN) =>
    app.call('POST', '/passes/recover', {
      body: { platform: 'android', purchaseToken: token },
      ip: ip(),
    });
  const reissues = (id: string, period = '2026-09-09') =>
    app.deps.ledger.count({ bucket: 'recover-reissues', subject: id, period });

  it('answers 500 for a re-key that fails midway, has used one reissue, and a resend finishes it', async () => {
    const who = await paidOwner();
    const first = await newClub(who, 'recover-club-1');
    const second = await newClub(who, 'recover-club-2');
    tenants.rekeys = 0;
    tenants.onRekey = async (n) => {
      if (n === 2) throw new Error('unavailable');
    };
    const failed = await recover();
    expect(failed.status).toBe(500);
    expect(failed.json).toEqual({ error: { code: 'internal_error', message: 'internal error' } });
    expect(reissues(who.id)).toBe(1);
    // The old owner key died with the registry hash; the club the loop did not reach refuses
    // the holder's old member key at its next forwarded request, as the first one does.
    expect((await app.call('GET', '/owner', { token: who.token })).status).toBe(401);
    for (const club of [second, first]) {
      expect(
        (await app.call('GET', `/clubs/${club.id}/api/v1/club`, { token: club.memberToken }))
          .status,
      ).toBe(401);
    }
    tenants.onRekey = null;
    const again = await recover();
    expect(again.status).toBe(200);
    expect(reissues(who.id)).toBe(2);
    const fresh = String(again.json.ownerToken);
    for (const club of [first, second]) {
      const connected = await app.call('POST', `/clubs/${club.id}/connect`, {
        token: fresh,
        body: {},
      });
      expect(connected.status).toBe(200);
    }
  });

  it('answers 503, never 401, when the operator rotates the key while the clubs are re-keyed', async () => {
    const who = await paidOwner();
    await newClub(who, 'recover-club-1');
    let reached = (): void => {};
    const reachedRekey = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let resume = (): void => {};
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    tenants.rekeys = 0;
    tenants.onRekey = async (n) => {
      if (n !== 1) return;
      reached();
      await resumed;
    };
    const recovering = recover();
    await reachedRekey;
    // The rotation replaces the hash at once and then waits behind the held club.
    const rotating = app.call('POST', `/admin/owners/${who.id}/rotate-token`, {
      token: MANAGED_ADMIN_KEY,
    });
    resume();
    const reply = await recovering;
    expect(reply.status).toBe(503);
    expect(reply.json.error.code).toBe('pass_verification_unavailable');
    expect(reply.json.ownerToken).toBeUndefined();
    const rotated = await rotating;
    expect(rotated.status).toBe(200);
    expect(
      (await app.call('GET', '/owner', { token: String(rotated.json.ownerToken) })).status,
    ).toBe(200);
    expect(reissues(who.id)).toBe(1);
  });

  it('counts the reissue of a recovery held across 00:00 UTC in the day it arrived in', async () => {
    const x = await paidOwner(TOKEN);
    const y = await paidOwner(TOKEN_2);
    const bindings = new Map<string, string>();
    for (const who of [x, y]) {
      bindings.set(
        who.id,
        String((await app.call('GET', '/passes', { token: who.token })).json.binding),
      );
    }
    const byToken: Record<string, string> = {
      [TOKEN]: bindings.get(x.id)!,
      [TOKEN_2]: bindings.get(y.id)!,
    };
    // Only the first recovery's answer waits, so the second one's reissue is counted in the new
    // day before the first one's block runs.
    let open = (): void => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    app.stub.respond(async (call) => {
      const token = call.proof?.purchaseToken ?? '';
      if (token === TOKEN) await gate;
      return ok(call, { binding: byToken[token] });
    });
    app.now = new Date('2026-09-09T23:59:59.000Z');
    const before = app.stub.calls.length;
    const late = recover(TOKEN);
    await app.stub.waitForCalls(before + 1);
    app.now = new Date('2026-09-10T00:00:01.000Z');
    expect((await recover(TOKEN_2)).status).toBe(200);
    expect(reissues(y.id, '2026-09-10')).toBe(1);
    open();
    expect((await late).status).toBe(200);
    expect(reissues(x.id, '2026-09-09')).toBe(1);
    expect(reissues(x.id, '2026-09-10')).toBe(0);
    expect(reissues(y.id, '2026-09-10')).toBe(1);
  });

  it('answers a contract deleted before the reissue block 404, writing nothing', async () => {
    serial += 1;
    const created = await app.call('POST', '/admin/owners', {
      token: MANAGED_ADMIN_KEY,
      body: { reference: `recover_owner_${serial}`, plan: 'trial', validUntil: null },
    });
    const id = String(created.json.owner.id);
    const token = String(created.json.ownerToken);
    const binding = String((await app.call('GET', '/passes', { token })).json.binding);
    app.stub.respond((call) => ok(call, {}));
    // The counters' block, then the reissue block: the runbook's statements just before it.
    app.beforeBlocks = [
      null,
      () => {
        app.driver.run('DELETE FROM managed_pass_bindings WHERE owner_id = ?', id);
        app.driver.run('DELETE FROM managed_owners WHERE id = ?', id);
      },
    ];
    const reply = await app.call('POST', '/passes/recover', {
      body: {
        platform: 'ios',
        signedTransaction: appleProof({
          otid: OTID,
          tid: TID,
          appAccountToken: binding,
          signedDate: app.now.getTime(),
        }),
      },
      ip: ip(),
    });
    expect(reply.status).toBe(404);
    expect(reply.json.error.code).toBe('pass_not_found');
    expect(app.stub.calls).toHaveLength(1);
    expect(app.driver.all('SELECT id FROM managed_passes')).toEqual([]);
    expect(reissues(id)).toBe(0);
  });

  it('answers 404 without asking the service for an Android purchase of a deleted contract', async () => {
    const who = await paidOwner();
    // The runbook's option A, with no request in flight.
    app.driver.run(
      `UPDATE managed_passes SET owner_id = NULL, reference_sealed = NULL, order_key = NULL,
        next_check = NULL WHERE owner_id = ?`,
      who.id,
    );
    app.driver.run('DELETE FROM managed_pass_marks WHERE owner_id = ?', who.id);
    app.driver.run('DELETE FROM managed_pass_bindings WHERE owner_id = ?', who.id);
    app.driver.run('DELETE FROM managed_clubs WHERE owner_id = ?', who.id);
    app.driver.run('DELETE FROM managed_owners WHERE id = ?', who.id);
    const calls = app.stub.calls.length;
    const reply = await recover();
    expect(reply.status).toBe(404);
    expect(reply.json.error.code).toBe('pass_not_found');
    expect(app.stub.calls).toHaveLength(calls);
  });

  it('never prints the new key, the proof or the purchase', async () => {
    const who = await paidOwner();
    await newClub(who, 'recover-club-1');
    tenants.rekeys = 0;
    tenants.onRekey = async () => {
      throw new Error('unavailable');
    };
    expect((await recover()).status).toBe(500);
    tenants.onRekey = null;
    const reply = await recover();
    expect(reply.status).toBe(200);
    const printed = JSON.stringify(consoleSpies.map((spy) => spy.mock.calls));
    for (const secret of [String(reply.json.ownerToken), TOKEN]) {
      expect(printed).not.toContain(secret);
    }
  });
  /** A contract holding an applied iOS purchase of `OTID`, with transaction `TID`. */
  async function iosOwner(): Promise<{ id: string; token: string; binding: string }> {
    serial += 1;
    const created = await app.call('POST', '/admin/owners', {
      token: MANAGED_ADMIN_KEY,
      body: { reference: `recover_owner_${serial}`, plan: 'trial', validUntil: null },
    });
    expect(created.status).toBe(201);
    const who = { id: String(created.json.owner.id), token: String(created.json.ownerToken) };
    const binding = String((await app.call('GET', '/passes', { token: who.token })).json.binding);
    app.stub.respond((call) => ok(call, {}));
    const applied = await app.call('POST', '/passes/activate', {
      token: who.token,
      body: {
        platform: 'ios',
        signedTransaction: appleProof({ otid: OTID, tid: TID, appAccountToken: binding }),
      },
      ip: ip(),
    });
    expect(applied.json.result).toBe('applied');
    return { ...who, binding };
  }

  const iosRecover = (binding: string, tid: string) =>
    app.call('POST', '/passes/recover', {
      body: {
        platform: 'ios',
        signedTransaction: appleProof({
          otid: OTID,
          tid,
          appAccountToken: binding,
          signedDate: app.now.getTime(),
        }),
      },
      ip: ip(),
    });
  const marks = () => app.driver.all('SELECT kind FROM managed_pass_marks');
  const OTHER_TID = '2000000000000009';

  it('answers 503 when another rotation reached a club before the re-key of it', async () => {
    const who = await paidOwner();
    await newClub(who, 'recover-club-1');
    const second = await newClub(who, 'recover-club-2');
    let reached = (): void => {};
    const reachedRekey = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let resume = (): void => {};
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    tenants.rekeys = 0;
    tenants.onRekey = async (n) => {
      if (n !== 1) return;
      reached();
      await resumed;
    };
    const recovering = recover();
    await reachedRekey;
    const rotating = app.call('POST', `/admin/owners/${who.id}/rotate-token`, {
      token: MANAGED_ADMIN_KEY,
    });
    // Any forwarded request brings the second club to the operator's newer version, so it
    // refuses the version this recovery issued.
    expect(
      (await app.call('GET', `/clubs/${second.id}/api/v1/club`, { token: second.memberToken }))
        .status,
    ).toBe(401);
    resume();
    const reply = await recovering;
    expect(reply.status).toBe(503);
    expect(reply.json.error.code).toBe('pass_verification_unavailable');
    expect(reply.json.ownerToken).toBeUndefined();
    const rotated = await rotating;
    expect(rotated.status).toBe(200);
    expect(
      (await app.call('GET', '/owner', { token: String(rotated.json.ownerToken) })).status,
    ).toBe(200);
    expect(reissues(who.id)).toBe(1);
  });

  it('answers 503 when the operator rotates the key while the transaction is compared', async () => {
    const who = await iosOwner();
    const club = await newClub(who, 'recover-club-1');
    let rotating: Promise<{ status: number; json: Reply['json'] }> | null = null;
    // The counters' block, the reissue block, then the comparison's block.
    app.beforeBlocks = [
      null,
      null,
      () => {
        rotating = app.call('POST', `/admin/owners/${who.id}/rotate-token`, {
          token: MANAGED_ADMIN_KEY,
        });
      },
    ];
    const reply = await iosRecover(who.binding, OTHER_TID);
    expect(app.beforeBlocks).toEqual([]);
    expect(reply.status).toBe(503);
    expect(reply.json.error.code).toBe('pass_verification_unavailable');
    expect(reply.json.ownerToken).toBeUndefined();
    const rotated = await rotating!;
    expect(rotated.status).toBe(200);
    const connected = await app.call('POST', `/clubs/${club.id}/connect`, {
      token: String(rotated.json.ownerToken),
      body: {},
    });
    expect(connected.status).toBe(200);
    expect(reissues(who.id)).toBe(1);
  });

  it('answers 200 without a mark when a refund lands while the transaction is compared', async () => {
    const who = await iosOwner();
    const id = candidateId('ios', 'production', PRODUCT, OTID);
    app.beforeBlocks = [
      null,
      null,
      () => app.block(() => revokeBody(app.deps, id, null, new Date(app.now))),
    ];
    const reply = await iosRecover(who.binding, OTHER_TID);
    expect(app.beforeBlocks).toEqual([]);
    expect(reply.status).toBe(200);
    expect(reply.json.applied).toBe(false);
    expect(marks()).toEqual([]);
    expect((await app.call('GET', '/owner', { token: String(reply.json.ownerToken) })).status).toBe(
      200,
    );
  });

  it('marks nothing when the reissues run out before the block, for another transaction', async () => {
    const who = await iosOwner();
    app.beforeBlocks = [
      null,
      () =>
        app.driver.run(
          `INSERT OR REPLACE INTO managed_pass_counters VALUES ('recover-reissues', ?, '2026-09-09', 3)`,
          who.id,
        ),
    ];
    const reply = await iosRecover(who.binding, OTHER_TID);
    expect(app.beforeBlocks).toEqual([]);
    expect(reply.status).toBe(429);
    expect(reply.json.error.code).toBe('recover_limited');
    expect(marks()).toEqual([]);
    expect((await app.call('GET', '/owner', { token: who.token })).status).toBe(200);
  });

  it('answers 500, never 401, when a club refuses the re-key while the key is still the contract’s', async () => {
    const who = await paidOwner();
    await newClub(who, 'recover-club-1');
    tenants.onRekey = async () => {
      throw unauthorized('the owner credential has been replaced');
    };
    const reply = await recover();
    expect(reply.status).toBe(500);
    expect(reply.json).toEqual({ error: { code: 'internal_error', message: 'internal error' } });
    expect(reissues(who.id)).toBe(1);
  });

  it('leaves the store’s last answer on the pass when the block refuses the recovery', async () => {
    const who = await paidOwner();
    const id = candidateId('android', 'production', PRODUCT, TOKEN);
    const stored = app.deps.ledger.pass(id);
    expect(stored).toMatchObject({ acknowledged: false });
    const binding = String((await app.call('GET', '/passes', { token: who.token })).json.binding);
    app.stub.respond((call) => ok(call, { binding, acknowledged: true }));
    app.now = new Date(app.now.getTime() + 3_600_000);
    app.beforeBlocks = [
      null,
      () =>
        app.driver.run(
          `INSERT OR REPLACE INTO managed_pass_counters VALUES ('recover-reissues', ?, '2026-09-09', 3)`,
          who.id,
        ),
    ];
    const reply = await recover();
    expect(reply.status).toBe(429);
    expect(reply.json.error.code).toBe('recover_limited');
    expect(app.deps.ledger.pass(id)).toEqual(stored);
  });

  it('never prints an iOS proof, its binding, its transactions or the new key', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const who = await iosOwner();
    const signed = (tid: string) =>
      appleProof({ otid: OTID, tid, appAccountToken: who.binding, signedDate: app.now.getTime() });
    const send = (tid: string) =>
      app.call('POST', '/passes/recover', {
        body: { platform: 'ios', signedTransaction: signed(tid) },
        ip: ip(),
      });
    app.stub.respond((call) => ok(call, {}));
    const reply = await send(OTHER_TID);
    expect(reply.status).toBe(200);
    app.stub.respond((call) => ok(call, { impossibleProductId: 'other_product' }));
    expect((await send(OTHER_TID)).status).toBe(503);
    app.stub.respond(() => ({ status: 401, body: { error: 'credential' } }));
    expect((await send(OTHER_TID)).status).toBe(503);
    const printed = JSON.stringify([...consoleSpies, info].map((spy) => spy.mock.calls));
    expect(printed).toContain('pass verification refused: credential');
    for (const secret of [
      signed(TID),
      signed(OTHER_TID),
      who.binding,
      who.binding.toLowerCase(),
      OTID,
      TID,
      OTHER_TID,
      String(reply.json.ownerToken),
    ]) {
      expect(printed).not.toContain(secret);
    }
  });
});

describe('the managed API built without a ledger, recovery', () => {
  it('has no recover route', async () => {
    const { db } = open();
    const api = createManagedApi({
      store: new ManagedStore(db.driver),
      config: { secret: MANAGED_SECRET, adminKey: MANAGED_ADMIN_KEY, corsOrigins: [] },
      transport: tenantTransport().transport,
    });
    const bytes = new TextEncoder().encode(
      JSON.stringify({ platform: 'android', purchaseToken: TOKEN }),
    );
    const response = await api.handle({
      method: 'POST',
      url: new URL('http://club.test/api/v1/managed/passes/recover'),
      header: () => undefined,
      body: {
        contentLength: String(bytes.byteLength),
        contentType: 'application/json',
        async *chunks() {
          yield bytes;
        },
      },
      clientIp: '192.0.2.1',
      origin: 'http://club.test',
      now: new Date('2026-09-09T09:00:00.000Z'),
    });
    expect(response.status).toBe(404);
    expect(JSON.parse(response.body ?? '{}').error.code).toBe('not_found');
  });
});

// ---------------------------------------------------------------------------------------------
// Refund re-checks on a registry file
// ---------------------------------------------------------------------------------------------

/**
 * The managed API with a registry driver a test can watch and break, and a `defer` that keeps
 * every started task, so a test can wait for it and see whether its promise ever rejected.
 */
interface RecheckRig {
  stub: PassStub;
  driver: SqlDriver;
  deps: PassBlockDeps;
  now: Date;
  /** Every statement the routes and tasks sent, in order. */
  statements: string[];
  /** While set, a `run` / a `get` or `all` it matches throws. */
  failRuns: RegExp | null;
  failReads: RegExp | null;
  deferThrows: boolean;
  /** The verifier transport the API uses; a test may replace it. */
  verifier: PassFetch;
  tasks: Promise<void>[];
  rejected: number;
  /** The same registry under settings with `omit` left unset (a deployment before its secrets). */
  configure(omit: readonly string[]): void;
  call(
    method: string,
    path: string,
    init?: { token?: string; body?: unknown },
  ): Promise<{ status: number; json: Reply['json'] }>;
  settle(): Promise<void>;
}

async function recheckRig(options: { defer: boolean } = { defer: true }): Promise<RecheckRig> {
  const stub = await startPassStub();
  const { db } = open();
  const managed = { secret: MANAGED_SECRET, adminKey: MANAGED_ADMIN_KEY, corsOrigins: [] };
  // What the driver and `defer` consult, there before the store and ledger first use the driver.
  const self: Pick<
    RecheckRig,
    'statements' | 'failRuns' | 'failReads' | 'deferThrows' | 'verifier' | 'tasks' | 'rejected'
  > = {
    statements: [],
    failRuns: null,
    failReads: null,
    deferThrows: false,
    verifier: (url, init) => globalThis.fetch(url, init),
    tasks: [],
    rejected: 0,
  };
  const driver: SqlDriver = {
    exec: (script) => {
      self.statements.push(script);
      db.driver.exec(script);
    },
    run: (sql, ...params) => {
      self.statements.push(sql);
      if (self.failRuns?.test(sql)) throw new Error('write failed');
      db.driver.run(sql, ...params);
    },
    get: (sql, ...params) => {
      self.statements.push(sql);
      if (self.failReads?.test(sql)) throw new Error('read failed');
      return db.driver.get(sql, ...params);
    },
    all: (sql, ...params) => {
      self.statements.push(sql);
      if (self.failReads?.test(sql)) throw new Error('read failed');
      return db.driver.all(sql, ...params);
    },
  };
  const store = new ManagedStore(driver);
  const ledger = new PassLedger(driver, nodeAtomic(driver));
  const settingsWithout = (omit: readonly string[]) =>
    passSettingsFrom(
      { ...passVars({ stub, omit }), CLUB_PASS_VERIFICATION_URL: stub.url },
      managed,
      false,
    );
  const defer: Defer = (task) => {
    if (self.deferThrows) throw new Error('defer failed');
    const promise = task();
    self.tasks.push(promise);
    promise.then(
      () => undefined,
      () => {
        self.rejected += 1;
      },
    );
  };
  const unreachable = (): never => {
    throw new Error('no tenant in these tests');
  };
  const apiWith = (settings: PassSettings) =>
    createManagedApi({
      store,
      config: managed,
      passes: { ledger, settings, verifier: (url, init) => self.verifier(url, init) },
      transport: {
        initialize: async () => unreachable(),
        connect: async () => unreachable(),
        describe: async () => unreachable(),
        rekeyOwner: async () => unreachable(),
        authorizeOwner: async () => unreachable(),
        admits: async () => unreachable(),
        request: async () => unreachable(),
      },
      ...(options.defer ? { defer } : {}),
    });
  let api = apiWith(settingsWithout([]));
  const rig: RecheckRig = Object.assign(self, {
    stub,
    driver,
    deps: { store, ledger },
    now: new Date('2026-09-09T09:00:00.000Z'),
    configure(omit: readonly string[]) {
      api = apiWith(settingsWithout(omit));
    },
    async call(
      method: string,
      path: string,
      init: { token?: string; body?: unknown } = {},
    ): Promise<{ status: number; json: Reply['json'] }> {
      const bytes =
        init.body === undefined
          ? new Uint8Array(0)
          : new TextEncoder().encode(JSON.stringify(init.body));
      const headers: Record<string, string> = {};
      if (init.token !== undefined) headers.authorization = `Bearer ${init.token}`;
      const response = await api.handle({
        method,
        url: new URL(`http://club.test/api/v1/managed${path}`),
        header: (name) => headers[name],
        body: {
          contentLength: String(bytes.byteLength),
          contentType: init.body === undefined ? undefined : 'application/json',
          async *chunks() {
            if (bytes.byteLength > 0) yield bytes;
          },
        },
        clientIp: '192.0.2.1',
        origin: 'http://club.test',
        now: new Date(rig.now),
      });
      return {
        status: response.status,
        json: response.body === null ? {} : (JSON.parse(response.body) as Reply['json']),
      };
    },
    async settle() {
      while (rig.tasks.length > 0) await Promise.allSettled(rig.tasks.splice(0));
    },
  });
  return rig;
}

describe('refund re-checks on a registry file', () => {
  const APPLIED = '2026-09-09T09:00:00.000Z';
  const day = (n: number, extraMs = 0): Date =>
    new Date(Date.parse(APPLIED) + n * 86_400_000 + extraMs);
  let rig: RecheckRig;
  let serial = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(async () => {
    process.off('unhandledRejection', onUnhandled);
    if (rig !== undefined) {
      rig.stub.release();
      await rig.settle();
      await rig.stub.close();
      expect(rig.stub.problems).toEqual([]);
      expect(rig.rejected).toBe(0);
    }
    expect(unhandled).toEqual([]);
  });

  /** A contract holding one applied Android pass, bought at `APPLIED`. */
  async function contractWithPass(
    token = TOKEN,
  ): Promise<{ owner: { id: string; token: string }; id: string }> {
    serial += 1;
    rig.now = new Date(APPLIED);
    const created = await rig.call('POST', '/admin/owners', {
      token: MANAGED_ADMIN_KEY,
      body: { reference: `recheck_store_${serial}`, plan: 'trial', validUntil: null },
    });
    expect(created.status).toBe(201);
    const owner = { id: String(created.json.owner.id), token: String(created.json.ownerToken) };
    const binding = String((await rig.call('GET', '/passes', { token: owner.token })).json.binding);
    rig.stub.respond((call) => ok(call, { binding, acknowledged: true }));
    const applied = await rig.call('POST', '/passes/activate', {
      token: owner.token,
      body: { platform: 'android', purchaseToken: token },
    });
    expect(applied.json.result).toBe('applied');
    const id = candidateId('android', 'production', PRODUCT, token);
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3).toISOString());
    return { owner, id };
  }

  const recheckUnits = () =>
    counters(rig.driver).filter((row) => row.bucket === 'day' && row.subject === 'recheck');
  const lookupCalls = () => rig.stub.calls.filter((call) => call.kind === 'recheck');
  const lines = () => (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls;

  it('opens no transaction for a request with nothing due', async () => {
    rig = await recheckRig();
    const { owner } = await contractWithPass();
    rig.statements.length = 0;
    rig.now = day(3, -1);
    expect((await rig.call('GET', '/owner', { token: owner.token })).status).toBe(200);
    expect(rig.statements.some((sql) => /BEGIN/.test(sql))).toBe(false);
    // The same request once a pass is due opens the lease block.
    rig.now = day(3);
    expect((await rig.call('GET', '/owner', { token: owner.token })).status).toBe(200);
    expect(rig.statements.filter((sql) => /BEGIN IMMEDIATE/.test(sql))).toHaveLength(1);
    await rig.settle();
    expect(lookupCalls()).toHaveLength(1);
  });

  it('reads and writes nothing for re-checks where the API was given no defer', async () => {
    rig = await recheckRig({ defer: false });
    const { owner, id } = await contractWithPass();
    rig.statements.length = 0;
    rig.now = day(3);
    expect((await rig.call('GET', '/owner', { token: owner.token })).status).toBe(200);
    expect(rig.statements.some((sql) => /next_check <=|BEGIN/.test(sql))).toBe(false);
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3).toISOString());
    expect(recheckUnits()).toEqual([]);
    expect(rig.stub.calls).toHaveLength(1);
  });

  it('answers the triggering request as if nothing were due when the due read throws', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.now = day(3);
    rig.failReads = /next_check <=/;
    const failed = await rig.call('GET', '/owner', { token: owner.token });
    rig.failReads = null;
    expect(failed.status).toBe(200);
    expect(lines()).toEqual([['pass recheck scheduling failed']]);
    expect(rig.tasks).toHaveLength(0);
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3).toISOString());
    expect(recheckUnits()).toEqual([]);
    // The same answer the request gets once the read works (the re-check then starts).
    expect(await rig.call('GET', '/owner', { token: owner.token })).toEqual(failed);
  });

  it('rolls the lease and its unit back when the lease block throws, and answers as usual', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.now = day(3);
    rig.failRuns = /SET next_check = \? WHERE id/;
    const reply = await rig.call('GET', '/passes', { token: owner.token });
    rig.failRuns = null;
    expect(reply.status).toBe(200);
    expect(reply.json.passes).toHaveLength(1);
    expect(lines()).toEqual([['pass recheck scheduling failed']]);
    expect(rig.tasks).toHaveLength(0);
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3).toISOString());
    expect(recheckUnits()).toEqual([]);
    expect(lookupCalls()).toEqual([]);
  });

  it('logs once and answers as usual when defer itself throws; the lease then stands', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.now = day(3);
    rig.deferThrows = true;
    expect((await rig.call('GET', '/owner', { token: owner.token })).status).toBe(200);
    expect(lines()).toEqual([['pass recheck scheduling failed']]);
    expect(rig.tasks).toHaveLength(0);
    // Committed before defer was asked: picked again by a request after its hour.
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3, 3_600_000).toISOString());
    expect(lookupCalls()).toEqual([]);
  });

  it('leases nothing, counts nothing and asks nothing when the recheck count is overtaken', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.now = day(3);
    // Another kind's count in the shared day bucket, two UTC days after the request's own.
    rig.driver.run(
      `INSERT INTO managed_pass_counters (bucket, subject, period, count) VALUES ('day', 'activate', '2026-09-14', 1)`,
    );
    expect((await rig.call('GET', '/owner', { token: owner.token })).status).toBe(200);
    expect(rig.tasks).toHaveLength(0);
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3).toISOString());
    expect(recheckUnits()).toEqual([]);
    expect(lookupCalls()).toEqual([]);
    expect(lines()).toEqual([]);
  });

  it('writes nothing when the row was revoked while the task waited on the service', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.stub.hold();
    rig.now = day(3);
    await rig.call('GET', '/owner', { token: owner.token });
    await rig.stub.waitForCalls(2);
    const revokedAt = day(3, 1000);
    rig.deps.ledger.atomic(() => revokeBody(rig.deps, id, null, revokedAt));
    const before = rig.deps.ledger.pass(id);
    rig.stub.release();
    await rig.settle();
    expect(rig.deps.ledger.pass(id)).toEqual(before);
    expect(before).toMatchObject({
      state: 'revoked',
      verifiedAt: revokedAt.toISOString(),
      nextCheck: null,
      checkFailures: 0,
    });
  });

  it('counts a result block that throws every time through the failure block, up to the mark', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    // The success write fails; the failure block's own update does not.
    rig.failRuns = /check_failures = 0/;
    for (let n = 1; n <= 7; n += 1) {
      rig.now = day(2 + n);
      expect((await rig.call('GET', '/owner', { token: owner.token })).status).toBe(200);
      await rig.settle();
      expect(lines()).toHaveLength(n);
      const row = rig.deps.ledger.pass(id);
      expect([n, row?.checkFailures, row?.nextCheck, row?.verifiedAt]).toEqual([
        n,
        n,
        n < 7 ? day(3 + n).toISOString() : null,
        APPLIED,
      ]);
    }
    expect(lines().every((line) => line.length === 1 && line[0] === 'pass recheck failed')).toBe(
      true,
    );
    expect(rig.deps.ledger.marksOfPass(id).map((mark) => mark.kind)).toEqual(['recheck_gave_up']);
    expect(lookupCalls()).toHaveLength(7);
  });

  it('writes nothing for a task whose lease another request has taken over', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    // The success write fails: the task still holding the lease ends in its failure block.
    rig.failRuns = /check_failures = 0/;
    rig.stub.hold();
    rig.now = day(3);
    await rig.call('GET', '/owner', { token: owner.token });
    await rig.stub.waitForCalls(2);
    const stale = rig.deps.ledger.pass(id)!;
    // The first lease runs out while its task still waits; a later request leases the row again.
    rig.now = day(3, 3_600_000);
    await rig.call('GET', '/owner', { token: owner.token });
    await rig.stub.waitForCalls(3);
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3, 7_200_000).toISOString());
    rig.stub.release();
    await rig.settle();
    // Only the task holding the current lease wrote, and so only it reached its failure block.
    expect(lines()).toEqual([['pass recheck failed']]);
    const counted = { checkFailures: 1, nextCheck: day(4, 3_600_000).toISOString() };
    expect(rig.deps.ledger.pass(id)).toMatchObject(counted);
    // A failure of the superseded task counts nothing either.
    onRecheckError(rig.deps, stale, day(3))();
    expect(lines()).toHaveLength(2);
    expect(rig.deps.ledger.pass(id)).toMatchObject(counted);
  });

  describe('a superseded task’s answer', () => {
    /**
     * Two tasks for one row: the first request's lease runs out while its lookup waits, a later
     * request leases the row again. Each lookup waits for its own gate, so the test chooses the
     * order: `answers[0]` is the older task's, `answers[1]` the newer's.
     */
    async function twoTasks(
      answers: [(call: StubCall) => StubAnswer, (call: StubCall) => StubAnswer],
    ) {
      const { owner, id } = await contractWithPass();
      const gates = [0, 1].map(() => {
        let open = (): void => {};
        const opened = new Promise<void>((resolve) => (open = resolve));
        return { open, opened };
      });
      let lookups = 0;
      rig.stub.respondLookup(async (call): Promise<StubAnswer> => {
        const n = lookups;
        lookups += 1;
        await gates[n]!.opened;
        return answers[n]!(call);
      });
      rig.now = day(3);
      await rig.call('GET', '/owner', { token: owner.token });
      await rig.stub.waitForCalls(2);
      rig.now = day(3, 3_600_000);
      await rig.call('GET', '/owner', { token: owner.token });
      await rig.stub.waitForCalls(3);
      const [older, newer] = rig.tasks.splice(0);
      gates[1]!.open();
      await newer;
      const afterNewer = rig.deps.ledger.pass(id);
      gates[0]!.open();
      await older;
      return { owner, id, afterNewer };
    }
    const purchased = (call: StubCall): StubAnswer => lookupOk(call, rig.stub.store);

    it('purchased, after the newer found it not found: the newer’s mark and end stand', async () => {
      rig = await recheckRig();
      const { id, afterNewer } = await twoTasks([
        purchased,
        () => ({ status: 404, body: { error: 'purchase-not-found' } }),
      ]);
      expect(afterNewer).toMatchObject({ nextCheck: null, verifiedAt: APPLIED, checkFailures: 0 });
      expect(rig.deps.ledger.pass(id)).toEqual(afterNewer);
      expect(rig.deps.ledger.marksOfPass(id).map((mark) => mark.kind)).toEqual(['store_not_found']);
    });

    it('refunded, after the newer verified it: revoked once, the expiry taken once', async () => {
      rig = await recheckRig();
      const { owner, id, afterNewer } = await twoTasks([
        (call) => lookupOk(call, rig.stub.store, { state: 'refunded' }),
        purchased,
      ]);
      expect(afterNewer).toMatchObject({
        state: 'applied',
        verifiedAt: day(3, 3_600_000).toISOString(),
        nextCheck: day(17).toISOString(),
      });
      // A refund does not un-happen: it applies whoever holds the lease, at its request's time.
      expect(rig.deps.ledger.pass(id)).toMatchObject({
        state: 'revoked',
        verifiedAt: day(3).toISOString(),
        nextCheck: null,
      });
      expect(rig.deps.store.owner(owner.id)?.validUntil).toBe(day(3).toISOString());
      expect(rig.deps.ledger.marksOfPass(id)).toEqual([]);
    });

    const stale: Array<[string, (call: StubCall) => StubAnswer]> = [
      ['unavailable (a failure)', () => ({ status: 503, body: { error: 'purchase-unavailable' } })],
      ['a dropped connection (a failure)', () => 'drop'],
      [
        'a configuration refusal (a day later)',
        () => ({ status: 401, body: { error: 'credential' } }),
      ],
      ['invalid (a mark)', () => ({ status: 400, body: { error: 'purchase-invalid' } })],
    ];
    for (const [name, answer] of stale) {
      it(`${name}, after the newer verified it: nothing written`, async () => {
        rig = await recheckRig();
        const { id, afterNewer } = await twoTasks([answer, purchased]);
        expect(afterNewer).toMatchObject({
          verifiedAt: day(3, 3_600_000).toISOString(),
          nextCheck: day(17).toISOString(),
          checkFailures: 0,
        });
        expect(rig.deps.ledger.pass(id)).toEqual(afterNewer);
        expect(rig.deps.ledger.marksOfPass(id)).toEqual([]);
      });
    }
  });

  it('keeps the lease when the failure block throws too, and the task still resolves', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.failRuns = /check_failures/;
    rig.now = day(3);
    await rig.call('GET', '/owner', { token: owner.token });
    const tasks = [...rig.tasks];
    await rig.settle();
    for (const task of tasks) await expect(task).resolves.toBeUndefined();
    expect(lines()).toEqual([['pass recheck failed']]);
    expect(rig.deps.ledger.pass(id)).toMatchObject({
      nextCheck: day(3, 3_600_000).toISOString(),
      checkFailures: 0,
    });
    // After the lease the row is picked again.
    rig.failRuns = null;
    rig.now = day(3, 3_600_000);
    await rig.call('GET', '/owner', { token: owner.token });
    await rig.settle();
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(17).toISOString());
  });

  it('counts a verifier transport that throws as one failure, printing nothing', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.verifier = () => {
      throw new Error(`transport failed for ${TOKEN}`);
    };
    rig.now = day(3);
    await rig.call('GET', '/owner', { token: owner.token });
    const tasks = [...rig.tasks];
    await rig.settle();
    for (const task of tasks) await expect(task).resolves.toBeUndefined();
    expect(rig.deps.ledger.pass(id)).toMatchObject({
      checkFailures: 1,
      nextCheck: day(4).toISOString(),
    });
    expect(lines()).toEqual([]);
  });

  it('counts a stored reference that does not open as a failure, without asking', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.driver.run(
      `UPDATE managed_passes SET reference_sealed = 'not-a.sealed-value' WHERE id = ?`,
      id,
    );
    rig.now = day(3);
    await rig.call('GET', '/owner', { token: owner.token });
    await rig.settle();
    expect(lookupCalls()).toEqual([]);
    expect(rig.deps.ledger.pass(id)).toMatchObject({
      checkFailures: 1,
      nextCheck: day(4).toISOString(),
    });
    expect(lines()).toEqual([['pass reference could not be opened']]);
  });

  it('answers as usual when the due read and then the log line both throw', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.now = day(3);
    rig.failReads = /next_check <=/;
    vi.mocked(console.error).mockImplementationOnce(() => {
      throw new Error('console failed');
    });
    const reply = await rig.call('GET', '/owner', { token: owner.token });
    rig.failReads = null;
    expect(reply.status).toBe(200);
    expect(rig.tasks).toHaveLength(0);
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3).toISOString());
  });

  it('waits a day, counting nothing, for a configuration answer whose log line throws', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.stub.respondLookup(() => ({ status: 401, body: { error: 'credential' } }));
    vi.mocked(console.error).mockImplementation(() => {
      throw new Error('console failed');
    });
    rig.now = day(3);
    await rig.call('GET', '/owner', { token: owner.token });
    await rig.settle();
    expect(rig.deps.ledger.pass(id)).toMatchObject({
      checkFailures: 0,
      nextCheck: day(4).toISOString(),
    });
    expect(lookupCalls()).toHaveLength(1);
  });

  it('reads nothing for re-checks while a secret is missing, though the service is reachable', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    rig.configure(['CLUB_PASS_SEALING_SECRET']);
    rig.statements.length = 0;
    rig.now = day(3);
    expect((await rig.call('GET', '/owner', { token: owner.token })).status).toBe(200);
    expect(rig.statements.some((sql) => /next_check <=|BEGIN/.test(sql))).toBe(false);
    expect(rig.tasks).toHaveLength(0);
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3).toISOString());
    expect(recheckUnits()).toEqual([]);
    expect(lookupCalls()).toEqual([]);
    expect(lines()).toEqual([]);
    // With the secret back, the same request starts it.
    rig.configure([]);
    expect((await rig.call('GET', '/owner', { token: owner.token })).status).toBe(200);
    expect(rig.tasks).toHaveLength(1);
  });

  it('takes each unit with its lease: one short of the cap, one of two due rows is leased', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    const binding = String((await rig.call('GET', '/passes', { token: owner.token })).json.binding);
    rig.stub.respond((call) => ok(call, { binding, acknowledged: true }));
    const second = await rig.call('POST', '/passes/activate', {
      token: owner.token,
      body: { platform: 'android', purchaseToken: TOKEN_2 },
    });
    expect(second.json.result).toBe('applied');
    const ids = [id, candidateId('android', 'production', PRODUCT, TOKEN_2)];
    const cap = capsFor(100).caps.recheck;
    rig.driver.run(
      `INSERT INTO managed_pass_counters (bucket, subject, period, count) VALUES ('day', 'recheck', '2026-09-12', ?)`,
      cap - 1,
    );
    rig.now = day(3);
    expect((await rig.call('GET', '/owner', { token: owner.token })).status).toBe(200);
    expect(rig.tasks).toHaveLength(1);
    expect(recheckUnits()).toEqual([
      { bucket: 'day', subject: 'recheck', period: '2026-09-12', count: cap },
    ]);
    expect(ids.map((one) => rig.deps.ledger.pass(one)?.nextCheck).sort()).toEqual([
      day(3).toISOString(),
      day(3, 3_600_000).toISOString(),
    ]);
    await rig.settle();
    expect(lookupCalls()).toHaveLength(1);
  });

  it('leases only rows still due and still the contract’s when the block reads them again', async () => {
    rig = await recheckRig();
    const { owner, id } = await contractWithPass();
    const revokedOne = await contractWithPass(TOKEN_2);
    rig.deps.ledger.atomic(() => revokeBody(rig.deps, revokedOne.id, null, day(1)));
    const leased = rig.deps.ledger.atomic(() =>
      leaseRechecks(rig.deps, owner.id, [id, revokedOne.id], 450, day(3, -1)),
    );
    // Not yet due, revoked, or another contract's: nothing leased, nothing counted.
    const leasedLater = rig.deps.ledger.atomic(() =>
      leaseRechecks(rig.deps, revokedOne.owner.id, [revokedOne.id, id], 450, day(3)),
    );
    expect([leased, leasedLater]).toEqual([[], []]);
    expect(recheckUnits()).toEqual([]);
    expect(rig.deps.ledger.pass(id)?.nextCheck).toBe(day(3).toISOString());
    expect(rig.deps.ledger.pass(revokedOne.id)?.nextCheck).toBeNull();
  });

  for (const first of ['re-check', 'activate'] as const) {
    it(`ends consistent when a re-check and activate find one refund, the ${first} first`, async () => {
      rig = await recheckRig();
      const { owner, id } = await contractWithPass(TOKEN);
      const binding = String(
        (await rig.call('GET', '/passes', { token: owner.token })).json.binding,
      );
      rig.stub.respond((call) => ok(call, { binding, acknowledged: true }));
      const later = await rig.call('POST', '/passes/activate', {
        token: owner.token,
        body: { platform: 'android', purchaseToken: TOKEN_2 },
      });
      expect(later.json.result).toBe('applied');
      const laterId = candidateId('android', 'production', PRODUCT, TOKEN_2);
      // Answers wait for their own gate, so the test chooses which block runs first.
      let openLookups = (): void => {};
      let openProofs = (): void => {};
      const lookupsOpen = new Promise<void>((resolve) => (openLookups = resolve));
      const proofsOpen = new Promise<void>((resolve) => (openProofs = resolve));
      rig.stub.respondLookup(async (call): Promise<StubAnswer> => {
        await lookupsOpen;
        return lookupOk(
          call,
          rig.stub.store,
          call.lookup!.reference === TOKEN ? { state: 'refunded' } : {},
        );
      });
      rig.stub.respond(async (call): Promise<StubAnswer> => {
        await proofsOpen;
        return ok(call, { binding, state: 'refunded' });
      });
      rig.now = day(3);
      await rig.call('GET', '/owner', { token: owner.token });
      const refund = rig.call('POST', '/passes/activate', {
        token: owner.token,
        body: { platform: 'android', purchaseToken: TOKEN, preconsume: true },
      });
      // Two activations so far, then the two lookups and the refund's proof call.
      await rig.stub.waitForCalls(5);
      if (first === 're-check') {
        openLookups();
        await rig.settle();
        expect(rig.deps.ledger.pass(id)?.state).toBe('revoked');
        openProofs();
      } else {
        openProofs();
        expect((await refund).status).toBe(409);
        expect(rig.deps.ledger.pass(id)?.state).toBe('revoked');
        openLookups();
      }
      const answered = await refund;
      await rig.settle();
      expect(answered.status).toBe(409);
      expect(answered.json.error.code).toBe('pass_revoked');
      // 362 days were left of the first pass: taken once, the later pass moved once.
      expect(rig.deps.store.owner(owner.id)?.validUntil).toBe('2027-09-13T09:00:00.000Z');
      expect(rig.deps.ledger.pass(laterId)).toMatchObject({
        state: 'applied',
        startsAt: day(3).toISOString(),
        endsAt: '2027-09-13T09:00:00.000Z',
      });
      expect(rig.deps.ledger.pass(id)).toMatchObject({
        state: 'revoked',
        verifiedAt: day(3).toISOString(),
      });
      expect(rig.deps.ledger.marksOfPass(id)).toEqual([]);
    });
  }

  const recoverRaces: Array<['re-check' | 'recover', 'refunded' | 'purchased', number]> = [
    ['re-check', 'refunded', 409],
    ['recover', 'refunded', 409],
    ['re-check', 'purchased', 409],
    ['recover', 'purchased', 200],
  ];
  for (const [first, recovered, status] of recoverRaces) {
    it(`ends consistent when a re-check finds a refund while recover answers ${recovered}, the ${first} first`, async () => {
      rig = await recheckRig();
      const { owner, id } = await contractWithPass(TOKEN);
      const binding = String(
        (await rig.call('GET', '/passes', { token: owner.token })).json.binding,
      );
      rig.stub.respond((call) => ok(call, { binding, acknowledged: true }));
      const later = await rig.call('POST', '/passes/activate', {
        token: owner.token,
        body: { platform: 'android', purchaseToken: TOKEN_2 },
      });
      expect(later.json.result).toBe('applied');
      const laterId = candidateId('android', 'production', PRODUCT, TOKEN_2);
      let openLookups = (): void => {};
      let openProofs = (): void => {};
      const lookupsOpen = new Promise<void>((resolve) => (openLookups = resolve));
      const proofsOpen = new Promise<void>((resolve) => (openProofs = resolve));
      rig.stub.respondLookup(async (call): Promise<StubAnswer> => {
        await lookupsOpen;
        return lookupOk(
          call,
          rig.stub.store,
          call.lookup!.reference === TOKEN ? { state: 'refunded' } : {},
        );
      });
      rig.stub.respond(async (call): Promise<StubAnswer> => {
        await proofsOpen;
        return ok(call, { binding, acknowledged: true, state: recovered });
      });
      rig.now = day(3);
      await rig.call('GET', '/owner', { token: owner.token });
      const recovering = rig.call('POST', '/passes/recover', {
        body: { platform: 'android', purchaseToken: TOKEN },
      });
      // Two activations so far, then the two lookups and the recovery's proof call.
      await rig.stub.waitForCalls(5);
      if (first === 're-check') {
        openLookups();
        await rig.settle();
        expect(rig.deps.ledger.pass(id)?.state).toBe('revoked');
        openProofs();
      } else {
        openProofs();
        expect((await recovering).status).toBe(status);
        openLookups();
      }
      const answered = await recovering;
      await rig.settle();
      expect(answered.status).toBe(status);
      if (status === 409) expect(answered.json.error.code).toBe('pass_revoked');
      else expect(typeof answered.json.ownerToken).toBe('string');
      // 362 days were left of the first pass: taken once, the later pass moved once.
      expect(rig.deps.store.owner(owner.id)?.validUntil).toBe('2027-09-13T09:00:00.000Z');
      expect(rig.deps.ledger.pass(laterId)).toMatchObject({
        state: 'applied',
        startsAt: day(3).toISOString(),
        endsAt: '2027-09-13T09:00:00.000Z',
      });
      expect(rig.deps.ledger.pass(id)).toMatchObject({
        state: 'revoked',
        verifiedAt: day(3).toISOString(),
      });
      expect(rig.deps.ledger.marksOfPass(id)).toEqual([]);
      expect(rig.deps.ledger.marksOfPass(laterId)).toEqual([]);
    });
  }
});

describe('waiting for re-checks on the Node server', () => {
  const ROOT = '/api/v1/managed';

  async function dueServer(stub: PassStub) {
    const server = await startServer({ managed: true, passes: { stub } });
    const created = await server.api(`${ROOT}/admin/owners`, {
      token: MANAGED_ADMIN_KEY,
      body: { reference: 'settle_owner', plan: 'trial', validUntil: null },
    });
    const owner = { token: String(created.json.ownerToken) };
    const binding = (await server.api(`${ROOT}/passes`, { token: owner.token })).json.binding;
    stub.respond((call) => ok(call, { binding, acknowledged: true }));
    const applied = await server.api(`${ROOT}/passes/activate`, {
      token: owner.token,
      body: { platform: 'android', purchaseToken: TOKEN },
    });
    expect(applied.json.result).toBe('applied');
    const id = candidateId('android', 'production', PRODUCT, TOKEN);
    server.clock.now = new Date('2026-09-12T09:00:00.000Z');
    const pass = async () =>
      (await server.api(`${ROOT}/admin/passes/${id}`, { token: MANAGED_ADMIN_KEY })).json.pass;
    return { server, owner, pass };
  }

  it('settle() resolves only once the started re-checks have written their rows', async () => {
    const stub = await startPassStub();
    const { server, owner, pass } = await dueServer(stub);
    try {
      stub.hold();
      expect((await server.api(`${ROOT}/owner`, { token: owner.token })).status).toBe(200);
      await stub.waitForCalls(2);
      let settled = false;
      const settling = server.settle().then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      stub.release();
      await settling;
      expect(await pass()).toMatchObject({
        verifiedAt: '2026-09-12T09:00:00.000Z',
        nextCheck: '2026-09-26T09:00:00.000Z',
      });
    } finally {
      stub.release();
      await server.close();
      await stub.close();
    }
    expect(stub.problems).toEqual([]);
  });

  it('stops the server only after a held re-check has written its row', async () => {
    const stub = await startPassStub();
    const { server, owner, pass } = await dueServer(stub);
    try {
      stub.hold();
      expect((await server.api(`${ROOT}/owner`, { token: owner.token })).status).toBe(200);
      await stub.waitForCalls(2);
      // A restart closes the registry; the task is released only once that has begun.
      const restarting = server.reopen();
      await new Promise((resolve) => setTimeout(resolve, 100));
      stub.release();
      await restarting;
      expect(await pass()).toMatchObject({
        verifiedAt: '2026-09-12T09:00:00.000Z',
        nextCheck: '2026-09-26T09:00:00.000Z',
        checkFailures: 0,
      });
      expect(console.error).not.toHaveBeenCalled();
    } finally {
      stub.release();
      await server.close();
      await stub.close();
    }
    expect(stub.problems).toEqual([]);
  });
});
