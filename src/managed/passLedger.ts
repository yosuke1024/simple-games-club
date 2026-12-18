/**
 * The registry's ledger of owner passes (managed-clubs.md「パスの API」, §9). Four tables beside
 * `managed_owners`, created after the registry's own migration has run. Every method is
 * synchronous and none opens a transaction: the routes run them inside one `atomic` block, so a
 * check and the write it guards can never be separated by another request.
 */
import type { Row, SqlDriver } from '../db/driver.js';
import type { AppliedPassRow, PassEnvironment, PassPlatform } from './pass.js';

/**
 * One SQLite transaction around a synchronous block: Node's `BEGIN IMMEDIATE`/`COMMIT`, a Durable
 * Object's `transactionSync`. A throw rolls the whole block back.
 */
export type Atomic = <T>(fn: () => T) => T;

export const PASS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS managed_passes (
  id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  owner_id TEXT REFERENCES managed_owners(id),
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  environment TEXT NOT NULL CHECK (environment IN ('production', 'test')),
  product_id TEXT NOT NULL,
  reference_sealed TEXT,
  order_key TEXT,
  purchased_at TEXT,
  applied_at TEXT,
  starts_at TEXT,
  ends_at TEXT,
  acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('applied', 'revoked')),
  verified_at TEXT NOT NULL,
  next_check TEXT,
  check_failures INTEGER NOT NULL DEFAULT 0 CHECK (check_failures >= 0),
  CHECK (state = 'revoked' OR (applied_at IS NOT NULL AND starts_at IS NOT NULL AND ends_at IS NOT NULL
         AND (owner_id IS NULL OR reference_sealed IS NOT NULL)))
);
CREATE INDEX IF NOT EXISTS managed_passes_owner ON managed_passes(owner_id, starts_at);
CREATE INDEX IF NOT EXISTS managed_passes_expiry ON managed_passes(owner_id, ends_at) WHERE state='applied';
CREATE INDEX IF NOT EXISTS managed_passes_due ON managed_passes(owner_id, next_check) WHERE next_check IS NOT NULL;
CREATE INDEX IF NOT EXISTS managed_passes_order ON managed_passes(order_key) WHERE order_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS managed_pass_bindings (
  binding TEXT PRIMARY KEY CHECK (length(binding) = 36 AND binding = upper(binding)),
  owner_id TEXT NOT NULL UNIQUE REFERENCES managed_owners(id)
);

CREATE TABLE IF NOT EXISTS managed_pass_counters (
  bucket TEXT NOT NULL CHECK (bucket IN ('activate-owner', 'activate-owner-day', 'day', 'day-unpaid', 'recover-calls',
                                         'recover-reissues')),
  subject TEXT NOT NULL,
  period TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 0),
  PRIMARY KEY (bucket, subject, period)
);

CREATE TABLE IF NOT EXISTS managed_pass_marks (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('transaction_differs', 'recheck_gave_up', 'store_not_found',
                                     'store_invalid', 'refund_review', 'force_lowered')),
  pass_id TEXT REFERENCES managed_passes(id),
  owner_id TEXT REFERENCES managed_owners(id),
  created_at TEXT NOT NULL,
  CHECK ((pass_id IS NULL) <> (owner_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS managed_pass_marks_pass ON managed_pass_marks(kind, pass_id) WHERE pass_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS managed_pass_marks_owner ON managed_pass_marks(kind, owner_id) WHERE owner_id IS NOT NULL;
`;

export type PassState = 'applied' | 'revoked';

/** The operator's view of a pass: never the sealed reference or the order key. */
export interface PassRecord {
  id: string;
  /** Null for a purchase refunded before it was applied, and for a deleted contract's rows. */
  ownerId: string | null;
  platform: PassPlatform;
  environment: PassEnvironment;
  productId: string;
  state: PassState;
  purchasedAt: string | null;
  appliedAt: string | null;
  startsAt: string | null;
  endsAt: string | null;
  acknowledged: boolean;
  verifiedAt: string;
  nextCheck: string | null;
  checkFailures: number;
}

/** A whole row, for the code that has to open the reference again. */
export interface PassRow extends PassRecord {
  referenceSealed: string | null;
  orderKey: string | null;
}

export type PassMarkKind =
  'transaction_differs' | 'recheck_gave_up' | 'store_not_found' | 'store_invalid' | 'refund_review';
export type ContractMarkKind = 'force_lowered';

export type CounterBucket =
  | 'activate-owner'
  | 'activate-owner-day'
  | 'day'
  | 'day-unpaid'
  | 'recover-calls'
  | 'recover-reissues';

/** One counter cell: an owner id or a call kind, in a sortable hour or day. */
export interface CounterKey {
  bucket: CounterBucket;
  subject: string;
  period: string;
}

/**
 * A cell to count in, with the period just before its own (the oldest one a count keeps) and
 * the one just after it (the newest its bucket may hold while its own rows are still there).
 */
export interface CounterTake extends CounterKey {
  previous: string;
  next: string;
}

export interface PassStats {
  applied: number;
  revoked: number;
  refundedBeforeApplied: number;
  test: number;
}

export interface NewAppliedPass {
  id: string;
  ownerId: string;
  platform: PassPlatform;
  environment: PassEnvironment;
  productId: string;
  referenceSealed: string;
  orderKey: string | null;
  purchasedAt: string | null;
  appliedAt: string;
  startsAt: string;
  endsAt: string;
  acknowledged: boolean;
  verifiedAt: string;
  nextCheck: string | null;
}

export interface NewOrphanPass {
  id: string;
  platform: PassPlatform;
  environment: PassEnvironment;
  productId: string;
  orderKey: string | null;
  purchasedAt: string | null;
  verifiedAt: string;
}

export const PASS_LIST_PAGE = 50;

const text = (value: unknown): string | null => (value === null ? null : String(value));

const rowOf = (row: Row): PassRow => ({
  id: String(row.id),
  ownerId: text(row.owner_id),
  platform: row.platform === 'ios' ? 'ios' : 'android',
  environment: row.environment === 'production' ? 'production' : 'test',
  productId: String(row.product_id),
  state: row.state === 'applied' ? 'applied' : 'revoked',
  purchasedAt: text(row.purchased_at),
  appliedAt: text(row.applied_at),
  startsAt: text(row.starts_at),
  endsAt: text(row.ends_at),
  acknowledged: Number(row.acknowledged) === 1,
  verifiedAt: String(row.verified_at),
  nextCheck: text(row.next_check),
  checkFailures: Number(row.check_failures),
  referenceSealed: text(row.reference_sealed),
  orderKey: text(row.order_key),
});

/** Spelled out field by field, so nothing added to `PassRow` later can leak into an answer. */
export const passRecord = (row: PassRecord): PassRecord => ({
  id: row.id,
  ownerId: row.ownerId,
  platform: row.platform,
  environment: row.environment,
  productId: row.productId,
  state: row.state,
  purchasedAt: row.purchasedAt,
  appliedAt: row.appliedAt,
  startsAt: row.startsAt,
  endsAt: row.endsAt,
  acknowledged: row.acknowledged,
  verifiedAt: row.verifiedAt,
  nextCheck: row.nextCheck,
  checkFailures: row.checkFailures,
});

export class PassLedger {
  constructor(
    private readonly db: SqlDriver,
    /** Called by the routes only; no method of the ledger or the store opens a block itself. */
    readonly atomic: Atomic,
  ) {
    db.exec(PASS_SCHEMA_SQL);
  }

  pass(id: string): PassRow | null {
    const row = this.db.get('SELECT * FROM managed_passes WHERE id = ?', id);
    return row === undefined ? null : rowOf(row);
  }

  /** The contract's rows, applied and revoked; orphans and detached rows have no owner. */
  passesOf(ownerId: string): PassRow[] {
    return this.db
      .all(
        'SELECT * FROM managed_passes WHERE owner_id = ? ORDER BY starts_at, ends_at, id',
        ownerId,
      )
      .map(rowOf);
  }

  /** Any pass not revoked, in either environment: the operator's lowering needs `force`. */
  hasAppliedPass(ownerId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM managed_passes WHERE owner_id = ? AND state = 'applied' LIMIT 1`,
        ownerId,
      ) !== undefined
    );
  }

  /** A real purchase: a test pass does not lift a contract out of the unpaid share. */
  hasPaidPass(ownerId: string): boolean {
    return (
      this.db.get(
        `SELECT 1 FROM managed_passes
        WHERE owner_id = ? AND state = 'applied' AND environment = 'production' LIMIT 1`,
        ownerId,
      ) !== undefined
    );
  }

  /**
   * Follow the unbroken chain back from the current paid end. A top-up was
   * verified before its period started. A first purchase or a renewal verified
   * at/after expiry starts a new chain, even when backdated during grace.
   * Only unrevoked, contiguous periods count. Operator cutoffs never create time.
   */
  graceProducts(ownerId: string, until: string): string[] {
    return this.db
      .all(
        `WITH RECURSIVE chain(product_id, starts_at, applied_at) AS (
         SELECT product_id, starts_at, applied_at FROM managed_passes
          WHERE owner_id=? AND state='applied' AND ends_at=?
         UNION
         SELECT p.product_id, p.starts_at, p.applied_at
           FROM chain AS c JOIN managed_passes AS p ON p.ends_at=c.starts_at
          WHERE p.owner_id=? AND p.state='applied' AND p.starts_at<p.ends_at
            AND c.applied_at<c.starts_at
       ) SELECT DISTINCT product_id FROM chain`,
        ownerId,
        until,
        ownerId,
      )
      .map((row) => String(row.product_id));
  }

  /** The input of the refund arithmetic, in its order. */
  appliedPassesOf(ownerId: string): AppliedPassRow[] {
    return this.db
      .all(
        `SELECT id, starts_at, ends_at FROM managed_passes
        WHERE owner_id = ? AND state = 'applied' ORDER BY starts_at, ends_at, id`,
        ownerId,
      )
      .map((row) => ({
        id: String(row.id),
        starts_at: String(row.starts_at),
        ends_at: String(row.ends_at),
      }));
  }

  bindingOf(ownerId: string): string | null {
    const row = this.db.get(
      'SELECT binding FROM managed_pass_bindings WHERE owner_id = ?',
      ownerId,
    );
    return row === undefined ? null : String(row.binding);
  }

  /**
   * Stored once; a second request that derived the same value changes nothing. Only the
   * uniqueness conflict is ignored: a malformed value still fails its CHECK.
   */
  saveBinding(binding: string, ownerId: string): void {
    this.db.run(
      'INSERT INTO managed_pass_bindings (binding, owner_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
      binding,
      ownerId,
    );
  }

  ownerByBinding(binding: string): string | null {
    const row = this.db.get(
      'SELECT owner_id FROM managed_pass_bindings WHERE binding = ?',
      binding,
    );
    return row === undefined ? null : String(row.owner_id);
  }

  /** The only writer of `applied`; the caller has just seen that no row exists. */
  insertApplied(pass: NewAppliedPass): void {
    this.db.run(
      `INSERT INTO managed_passes (id, owner_id, platform, environment, product_id,
        reference_sealed, order_key, purchased_at, applied_at, starts_at, ends_at, acknowledged,
        state, verified_at, next_check, check_failures)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?, 0)`,
      pass.id,
      pass.ownerId,
      pass.platform,
      pass.environment,
      pass.productId,
      pass.referenceSealed,
      pass.orderKey,
      pass.purchasedAt,
      pass.appliedAt,
      pass.startsAt,
      pass.endsAt,
      pass.acknowledged ? 1 : 0,
      pass.verifiedAt,
      pass.nextCheck,
    );
  }

  /** A purchase refunded before it was applied: kept so a later send is refused and counted. */
  insertOrphan(pass: NewOrphanPass): void {
    this.db.run(
      `INSERT INTO managed_passes (id, owner_id, platform, environment, product_id, order_key,
        purchased_at, state, verified_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?, 'revoked', ?)`,
      pass.id,
      pass.platform,
      pass.environment,
      pass.productId,
      pass.orderKey,
      pass.purchasedAt,
      pass.verifiedAt,
    );
  }

  /** The interval stays as history; the reference is dropped because nothing asks the store again. */
  markRevoked(id: string, now: string): void {
    this.db.run(
      `UPDATE managed_passes SET state = 'revoked', reference_sealed = NULL, next_check = NULL,
        verified_at = ? WHERE id = ?`,
      now,
      id,
    );
  }

  /** Re-checks key on `applied_at`, so moving the interval leaves `next_check` alone. */
  shift(id: string, startsAt: string, endsAt: string): void {
    this.db.run(
      'UPDATE managed_passes SET starts_at = ?, ends_at = ? WHERE id = ?',
      startsAt,
      endsAt,
      id,
    );
  }

  /** An already applied purchase sent again: what the store said this time. */
  touchApplied(id: string, acknowledged: boolean, now: string): void {
    this.db.run(
      'UPDATE managed_passes SET acknowledged = ?, verified_at = ? WHERE id = ?',
      acknowledged ? 1 : 0,
      now,
      id,
    );
  }

  /**
   * The contract's applied passes whose re-check is due at `now`, earliest first. A plain read
   * outside any block: a request with nothing due must not take the registry's write lock.
   */
  duePasses(ownerId: string, now: string, limit: number): PassRow[] {
    return this.db
      .all(
        `SELECT * FROM managed_passes
        WHERE owner_id = ? AND state = 'applied' AND next_check IS NOT NULL AND next_check <= ?
        ORDER BY next_check LIMIT ?`,
        ownerId,
        now,
        limit,
      )
      .map(rowOf);
  }

  /** A re-check's lease, a retry, or the end of re-checks (null). */
  setNextCheck(id: string, nextCheck: string | null): void {
    this.db.run('UPDATE managed_passes SET next_check = ? WHERE id = ?', nextCheck, id);
  }

  /** A re-check the store answered `purchased`: the failures start again from none. */
  recordRecheck(id: string, acknowledged: boolean, now: string, nextCheck: string | null): void {
    this.db.run(
      `UPDATE managed_passes SET verified_at = ?, acknowledged = ?, check_failures = 0,
        next_check = ? WHERE id = ?`,
      now,
      acknowledged ? 1 : 0,
      nextCheck,
      id,
    );
  }

  /** A re-check that failed: its count, and when (if ever) to try again. */
  recordRecheckFailures(id: string, failures: number, nextCheck: string | null): void {
    this.db.run(
      'UPDATE managed_passes SET check_failures = ?, next_check = ? WHERE id = ?',
      failures,
      nextCheck,
      id,
    );
  }

  count(key: CounterKey): number {
    const row = this.db.get(
      'SELECT count FROM managed_pass_counters WHERE bucket = ? AND subject = ? AND period = ?',
      key.bucket,
      key.subject,
      key.period,
    );
    return row === undefined ? 0 : Number(row.count);
  }

  /**
   * True when the bucket already holds a period after `next`. A period's rows are deleted only
   * by a count two or more periods later, and that count leaves its own row, so this holds
   * whenever the rows of `period` may be gone: a count there would rebuild an exhausted counter.
   */
  overtaken(key: CounterTake): boolean {
    return (
      this.db.get(
        'SELECT 1 FROM managed_pass_counters WHERE bucket = ? AND period > ? LIMIT 1',
        key.bucket,
        key.next,
      ) !== undefined
    );
  }

  /**
   * One unit in each cell. Counters only go up — nothing hands a unit back — and every period
   * is a sortable window, so periods before `previous` can go. Together with `overtaken` this is
   * one invariant: a count keeps its current and its previous period, and a count from before
   * the previous period of its bucket's newest row is refused, so a period's count is never
   * rebuilt after its rows were deleted. A request that arrived just before a boundary and is
   * still reading its body is charged to the period of its arrival and finds it intact.
   *
   * The caller asks `overtaken` for each key first and answers its own limit. Taking an
   * overtaken key is a bug in the caller: this throws before it writes anything.
   */
  takeCounters(list: readonly CounterTake[]): void {
    for (const key of list) {
      if (this.overtaken(key)) throw new Error(`pass counter ${key.bucket} taken while overtaken`);
    }
    for (const key of list) {
      this.db.run(
        `INSERT INTO managed_pass_counters (bucket, subject, period, count) VALUES (?, ?, ?, 1)
        ON CONFLICT (bucket, subject, period) DO UPDATE SET count = count + 1`,
        key.bucket,
        key.subject,
        key.period,
      );
      this.db.run(
        'DELETE FROM managed_pass_counters WHERE bucket = ? AND period < ?',
        key.bucket,
        key.previous,
      );
    }
  }

  /** Once per pass and kind; the first time is the one kept. */
  markPass(kind: PassMarkKind, passId: string, now: string): void {
    this.db.run(
      'INSERT OR IGNORE INTO managed_pass_marks (kind, pass_id, created_at) VALUES (?, ?, ?)',
      kind,
      passId,
      now,
    );
  }

  /** Once per contract and kind, carrying the latest time. */
  upsertContractMark(kind: ContractMarkKind, ownerId: string, now: string): void {
    const row = this.db.get(
      'SELECT seq FROM managed_pass_marks WHERE kind = ? AND owner_id = ?',
      kind,
      ownerId,
    );
    if (row === undefined) {
      this.db.run(
        'INSERT INTO managed_pass_marks (kind, owner_id, created_at) VALUES (?, ?, ?)',
        kind,
        ownerId,
        now,
      );
    } else {
      this.db.run(
        'UPDATE managed_pass_marks SET created_at = ? WHERE seq = ?',
        now,
        Number(row.seq),
      );
    }
  }

  marksOfPass(passId: string): Array<{ kind: PassMarkKind; createdAt: string }> {
    return this.db
      .all('SELECT kind, created_at FROM managed_pass_marks WHERE pass_id = ? ORDER BY seq', passId)
      .map((row) => ({
        kind: String(row.kind) as PassMarkKind,
        createdAt: String(row.created_at),
      }));
  }

  contractMark(
    kind: ContractMarkKind,
    ownerId: string,
  ): { kind: ContractMarkKind; createdAt: string } | null {
    const row = this.db.get(
      'SELECT created_at FROM managed_pass_marks WHERE kind = ? AND owner_id = ?',
      kind,
      ownerId,
    );
    return row === undefined ? null : { kind, createdAt: String(row.created_at) };
  }

  byOrderKey(orderKey: string): PassRow[] {
    return this.db
      .all('SELECT * FROM managed_passes WHERE order_key = ? ORDER BY id', orderKey)
      .map(rowOf);
  }

  /** The operator's pages, by id: test purchases, or passes with at least one mark. */
  list(
    filter: 'test' | 'marked',
    after: string | null,
  ): {
    passes: PassRow[];
    nextCursor: string | null;
  } {
    const where =
      filter === 'test'
        ? `p.environment = 'test'`
        : 'EXISTS (SELECT 1 FROM managed_pass_marks m WHERE m.pass_id = p.id)';
    const rows = this.db
      .all(
        `SELECT p.* FROM managed_passes p WHERE ${where} AND p.id > ? ORDER BY p.id LIMIT ?`,
        after ?? '',
        PASS_LIST_PAGE + 1,
      )
      .map(rowOf);
    const passes = rows.slice(0, PASS_LIST_PAGE);
    return {
      passes,
      nextCursor: rows.length > PASS_LIST_PAGE ? (passes.at(-1)?.id ?? null) : null,
    };
  }

  /**
   * Classified by `applied_at`, never by `owner_id`: a deleted contract's rows keep counting as
   * the sales and refunds they were.
   */
  stats(): PassStats {
    const row = this.db.get(
      `SELECT
        COALESCE(SUM(state = 'applied' AND environment = 'production'), 0) AS applied,
        COALESCE(SUM(state = 'revoked' AND applied_at IS NOT NULL AND environment = 'production'), 0)
          AS revoked,
        COALESCE(SUM(state = 'revoked' AND applied_at IS NULL AND environment = 'production'), 0)
          AS refunded_before_applied,
        COALESCE(SUM(environment = 'test'), 0) AS test
      FROM managed_passes`,
    );
    return {
      applied: Number(row?.applied ?? 0),
      revoked: Number(row?.revoked ?? 0),
      refundedBeforeApplied: Number(row?.refunded_before_applied ?? 0),
      test: Number(row?.test ?? 0),
    };
  }
}
