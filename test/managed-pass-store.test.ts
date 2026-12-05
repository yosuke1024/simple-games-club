/**
 * The pass ledger and its synchronous blocks on a real registry file: the tables, the
 * transaction helper, the refund rule replayed against stored rows, the counters' order and the
 * deletion runbook. Node only (it opens node:sqlite by hand).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type NodeDatabase } from '../src/db/database.js';
import type { SqlDriver } from '../src/db/driver.js';
import { nodeAtomic } from '../src/managed/node.js';
import {
  candidateId,
  capsFor,
  passBinding,
  type PassEnvironment,
  type PassPlatform,
} from '../src/managed/pass.js';
import { PassLedger, type CounterKey } from '../src/managed/passLedger.js';
import {
  applyBody,
  lightPathBody,
  revokeBody,
  takeActivateCounters,
  type PassBlockDeps,
} from '../src/managed/passRoutes.js';
import type { PassAnswer } from '../src/managed/passVerifier.js';
import { ManagedStore, type ManagedOwner } from '../src/managed/store.js';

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
  'managed_passes_order',
  'managed_passes_owner',
];

const counters = (driver: SqlDriver) =>
  driver.all('SELECT bucket, subject, period, count FROM managed_pass_counters ORDER BY 1, 2, 3');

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
    db.driver.exec(`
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
    `);
    db.driver.run(
      `INSERT INTO managed_owners VALUES ('o_legacy000001', 'legacy-reference', 'basic',
        '2026-11-23T12:00:00.000Z', 'legacy-hash', '2026-10-23T12:00:00.000Z', 7)`,
    );
    const store = new ManagedStore(db.driver);
    const ledger = new PassLedger(db.driver, nodeAtomic(db.driver));
    expect(tables(db.driver)).toEqual(expect.arrayContaining(PASS_OBJECTS));
    expect(tables(db.driver)).not.toContain('managed_owners_v1');
    for (const table of ['managed_passes', 'managed_pass_bindings', 'managed_pass_marks']) {
      expect(db.driver.all(`PRAGMA foreign_key_list(${table})`).map((row) => row.table)).toEqual(
        ['managed_owners'].concat(table === 'managed_pass_marks' ? ['managed_passes'] : []).sort(),
      );
    }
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

  it('takes every counter once for an unpaid contract, and drops older periods', () => {
    const reg = registry();
    const owner = addOwner(reg);
    fill(reg, { ...hour(owner.id), period: '2026-03-01T09' }, 3);
    fill(reg, { ...unpaid('preconsume'), period: '2026-02-28' }, 9);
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
