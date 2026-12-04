import type { Row, SqlDriver } from '../db/driver.js';
import type { ClubSettings } from '../db/policy.js';
import { FLOOR_MEMBERS } from './floor.js';
import type { ManagedPlanId } from './plans.js';

export interface ManagedOwner {
  id: string;
  reference: string;
  plan: ManagedPlanId;
  validUntil: string | null;
  tokenHash: string;
  createdAt: string;
  credentialVersion: number;
}

export interface ManagedClub extends ClubSettings {
  id: string;
  ownerId: string;
  clientId: string;
  name: string;
  nickname: string;
  createdAt: string;
  memberCount: number;
  status: 'provisioning' | 'ready';
}

/** The directory is metadata only; scores and member credentials stay in each club. */
export const MANAGED_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS managed_owners (
  id TEXT PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL CHECK (plan IN ('trial', 'basic')),
  valid_until TEXT CHECK (plan = 'trial' OR valid_until IS NOT NULL),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  credential_version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS managed_clubs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL REFERENCES managed_owners(id),
  client_id TEXT NOT NULL,
  name TEXT NOT NULL,
  nickname TEXT NOT NULL,
  created_at TEXT NOT NULL,
  member_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'provisioning',
  visibility TEXT NOT NULL DEFAULT 'private',
  approval_required INTEGER NOT NULL DEFAULT 0,
  allowed_game_ids TEXT,
  listed INTEGER NOT NULL DEFAULT 0,
  UNIQUE (owner_id, client_id)
);
CREATE INDEX IF NOT EXISTS managed_clubs_owner ON managed_clubs(owner_id, seq);
CREATE INDEX IF NOT EXISTS managed_clubs_directory ON managed_clubs(listed, seq);
`;

const ownerOf = (row: Row): ManagedOwner => ({
  id: String(row.id),
  reference: String(row.reference),
  plan: row.plan === 'trial' ? 'trial' : 'basic',
  validUntil: row.valid_until === null ? null : String(row.valid_until),
  tokenHash: String(row.token_hash),
  createdAt: String(row.created_at),
  credentialVersion: Number(row.credential_version),
});

const clubOf = (row: Row): ManagedClub => ({
  id: String(row.id),
  ownerId: String(row.owner_id),
  clientId: String(row.client_id),
  name: String(row.name),
  nickname: String(row.nickname),
  createdAt: String(row.created_at),
  memberCount: Number(row.member_count),
  status: row.status === 'ready' ? 'ready' : 'provisioning',
  visibility: row.visibility === 'public' ? 'public' : 'private',
  approvalRequired: row.approval_required === 1,
  allowedGameIds:
    row.allowed_game_ids === null ? null : (JSON.parse(String(row.allowed_game_ids)) as string[]),
});

export class ManagedStore {
  constructor(private readonly db: SqlDriver) {
    // Also safe for a development database made before credential rotation was added.
    const oldColumns = db.all('PRAGMA table_info(managed_owners)');
    if (
      oldColumns.length > 0 &&
      !oldColumns.some((column) => column.name === 'credential_version')
    ) {
      db.exec(
        'ALTER TABLE managed_owners ADD COLUMN credential_version INTEGER NOT NULL DEFAULT 1',
      );
    }
    // The initial preview constrained every owner to Basic with a non-null expiry.
    // Rename the child first so SQLite keeps its old foreign key pointing at the
    // old parent. Copy both tables before dropping either; each step can resume
    // after interruption without changing IDs, credentials, records or sequences.
    if (oldColumns.some((column) => column.name === 'valid_until' && column.notnull === 1)) {
      if (
        db.all('PRAGMA table_info(managed_clubs_v1)').length === 0 &&
        db.all('PRAGMA table_info(managed_clubs)').length > 0
      ) {
        db.exec('ALTER TABLE managed_clubs RENAME TO managed_clubs_v1');
      }
      db.exec('ALTER TABLE managed_owners RENAME TO managed_owners_v1');
    }
    db.exec(MANAGED_SCHEMA_SQL);
    if (db.all('PRAGMA table_info(managed_owners_v1)').length > 0) {
      db.exec(`INSERT OR IGNORE INTO managed_owners
        (id, reference, plan, valid_until, token_hash, created_at, credential_version)
        SELECT id, reference, plan, valid_until, token_hash, created_at, credential_version
        FROM managed_owners_v1`);
      if (db.all('PRAGMA table_info(managed_clubs_v1)').length > 0) {
        db.exec(`INSERT OR IGNORE INTO managed_clubs
          (seq, id, owner_id, client_id, name, nickname, created_at, member_count, status,
            visibility, approval_required, allowed_game_ids, listed)
          SELECT seq, id, owner_id, client_id, name, nickname, created_at, member_count, status,
            visibility, approval_required, allowed_game_ids, listed FROM managed_clubs_v1`);
        db.exec('DROP TABLE managed_clubs_v1');
      }
      db.exec('DROP TABLE managed_owners_v1');
      // Renamed tables retained the old index names until the drops above.
      db.exec(MANAGED_SCHEMA_SQL);
    }
  }

  owner(id: string): ManagedOwner | null {
    const row = this.db.get('SELECT * FROM managed_owners WHERE id = ?', id);
    return row === undefined ? null : ownerOf(row);
  }

  ownerByToken(hash: string): ManagedOwner | null {
    const row = this.db.get('SELECT * FROM managed_owners WHERE token_hash = ?', hash);
    return row === undefined ? null : ownerOf(row);
  }

  ownerByReference(reference: string): ManagedOwner | null {
    const row = this.db.get('SELECT * FROM managed_owners WHERE reference = ?', reference);
    return row === undefined ? null : ownerOf(row);
  }

  addOwner(owner: ManagedOwner): void {
    this.db.run(
      `INSERT INTO managed_owners (id, reference, plan, valid_until, token_hash, created_at, credential_version)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
      owner.id,
      owner.reference,
      owner.plan,
      owner.validUntil,
      owner.tokenHash,
      owner.createdAt,
      owner.credentialVersion,
    );
  }

  renewOwner(id: string, validUntil: string | null, plan?: ManagedPlanId): void {
    if (plan === undefined) {
      this.db.run('UPDATE managed_owners SET valid_until = ? WHERE id = ?', validUntil, id);
    } else {
      this.db.run(
        'UPDATE managed_owners SET plan = ?, valid_until = ? WHERE id = ?',
        plan,
        validUntil,
        id,
      );
    }
  }

  rotateOwnerToken(id: string, hash: string): ManagedOwner {
    this.db.run(
      'UPDATE managed_owners SET token_hash = ?, credential_version = credential_version + 1 WHERE id = ?',
      hash,
      id,
    );
    return this.owner(id)!;
  }

  club(id: string): ManagedClub | null {
    const row = this.db.get('SELECT * FROM managed_clubs WHERE id = ?', id);
    return row === undefined ? null : clubOf(row);
  }

  clubs(ownerId: string): ManagedClub[] {
    return this.db
      .all('SELECT * FROM managed_clubs WHERE owner_id = ? ORDER BY seq', ownerId)
      .map(clubOf);
  }

  clubByClientId(ownerId: string, clientId: string): ManagedClub | null {
    const row = this.db.get(
      'SELECT * FROM managed_clubs WHERE owner_id = ? AND client_id = ?',
      ownerId,
      clientId,
    );
    return row === undefined ? null : clubOf(row);
  }

  /** Called synchronously with the capacity check, before any remote provisioning awaits. */
  reserveClub(club: ManagedClub): void {
    this.db.run(
      `INSERT INTO managed_clubs (id, owner_id, client_id, name, nickname, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`,
      club.id,
      club.ownerId,
      club.clientId,
      club.name,
      club.nickname,
      club.createdAt,
    );
  }

  /** Hide first when changing settings: a failed sync must never keep a private club listed. */
  hideClub(id: string): void {
    this.db.run('UPDATE managed_clubs SET listed = 0 WHERE id = ?', id);
  }

  syncClub(
    id: string,
    metadata: { name: string; memberCount: number; settings: ClubSettings },
  ): void {
    const { settings } = metadata;
    this.db.run(
      `UPDATE managed_clubs SET name = ?, member_count = ?, status = 'ready',
      visibility = ?, approval_required = ?, allowed_game_ids = ?, listed = ? WHERE id = ?`,
      metadata.name,
      metadata.memberCount,
      settings.visibility,
      settings.approvalRequired ? 1 : 0,
      settings.allowedGameIds === null ? null : JSON.stringify(settings.allowedGameIds),
      settings.visibility === 'public' ? 1 : 0,
      id,
    );
  }

  /** Operator statistics: entitlement fields only, never references or token hashes. */
  ownerEntitlements(): Array<{ plan: ManagedPlanId; validUntil: string | null }> {
    return this.db
      .all('SELECT plan, valid_until FROM managed_owners ORDER BY created_at')
      .map((row) => ({
        plan: row.plan === 'trial' ? 'trial' : 'basic',
        validUntil: row.valid_until === null ? null : String(row.valid_until),
      }));
  }

  /** Every club with its holder's entitlement, oldest first. `memberCount` is the cached value. */
  clubsWithOwners(): Array<
    ManagedClub & { ownerPlan: ManagedPlanId; ownerValidUntil: string | null }
  > {
    return this.db
      .all(
        `SELECT c.*, o.plan AS owner_plan, o.valid_until AS owner_valid_until
        FROM managed_clubs c JOIN managed_owners o ON o.id = c.owner_id
        ORDER BY c.created_at, c.seq`,
      )
      .map((row) => ({
        ...clubOf(row),
        ownerPlan: row.owner_plan === 'trial' ? 'trial' : 'basic',
        ownerValidUntil: row.owner_valid_until === null ? null : String(row.owner_valid_until),
      }));
  }

  /** An expired Basic holder stays listed only with its floor club (`floor.ts`) within the floor. */
  directory(
    after: string | null,
    now: string,
  ): { clubs: ManagedClub[]; nextCursor: string | null } {
    const cursor =
      after === null
        ? 0
        : Number(this.db.get('SELECT seq FROM managed_clubs WHERE id = ?', after)?.seq ?? 0);
    const rows = this.db.all(
      `SELECT c.* FROM managed_clubs c
      JOIN managed_owners o ON o.id = c.owner_id
      WHERE c.listed = 1 AND c.status = 'ready' AND c.seq > ?
        AND (o.valid_until IS NULL OR o.valid_until > ?
          OR (o.plan = 'basic' AND c.member_count <= ?
            AND c.seq = (SELECT MIN(seq) FROM managed_clubs
              WHERE owner_id = c.owner_id AND status = 'ready')))
      ORDER BY c.seq LIMIT 51`,
      cursor,
      now,
      FLOOR_MEMBERS,
    );
    const clubs = rows.slice(0, 50).map(clubOf);
    return { clubs, nextCursor: rows.length > 50 ? clubs.at(-1)!.id : null };
  }
}
