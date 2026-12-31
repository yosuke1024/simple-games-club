import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bearerToken, hashToken, randomToken, safeEqual } from '../src/auth/tokens.js';
import { loadConfig } from '../src/config.js';
import { contractOf, resultRank } from '../src/contracts/games.js';
import { RateLimiter } from '../src/http/rateLimit.js';
import { Router } from '../src/http/router.js';

describe('tokens (club.md §5-1)', () => {
  it('hashes with the secret as pepper', () => {
    expect(hashToken('s', 't')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken('s', 't')).toBe(hashToken('s', 't'));
    expect(hashToken('s', 't')).not.toBe(hashToken('other', 't'));
  });

  it('makes base64url tokens of the requested entropy', () => {
    expect(randomToken(16)).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(randomToken(32)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(16)).not.toBe(randomToken(16));
  });

  it('reads a bearer header and nothing else', () => {
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('bearer abc ')).toBe('abc');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
    expect(bearerToken('Bearer')).toBeNull();
  });

  it('compares in constant time without throwing on length', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'ab')).toBe(false);
  });
});

describe('resultRank (club.md §5-3)', () => {
  it('sorts lower-is-better by the axis, higher-is-better by its negation, and never gives -0', () => {
    expect(resultRank('sudoku', 'completed', { elapsedSeconds: 90 })).toEqual({
      rankClass: 0,
      rankKey: 90,
    });
    expect(resultRank('2048', 'completed', { score: 512 })).toEqual({
      rankClass: 0,
      rankKey: -512,
    });
    expect(Object.is(resultRank('2048', 'completed', { score: 0 }).rankKey, 0)).toBe(true);
    expect(resultRank('hearts', 'completed', { score: 7 }).rankKey).toBe(7);
  });

  it('puts completed results without an axis after the ones with, and played ones last', () => {
    for (const facts of [{}, { elapsedSeconds: '9' }, { elapsedSeconds: null }, null, 'x']) {
      expect(resultRank('sudoku', 'completed', facts)).toEqual({ rankClass: 1, rankKey: null });
    }
    expect(resultRank('checkers', 'completed', { turns: 9 })).toEqual({
      rankClass: 1,
      rankKey: null,
    });
    expect(resultRank('sudoku', 'played', { elapsedSeconds: 9 })).toEqual({
      rankClass: 2,
      rankKey: null,
    });
  });

  it('is not fooled by a number-like boolean, nor by an id that is an Object.prototype member', () => {
    expect(resultRank('sudoku', 'completed', { elapsedSeconds: true })).toEqual({
      rankClass: 1,
      rankKey: null,
    });
    for (const gameId of ['constructor', 'toString', '__proto__']) {
      expect(contractOf(gameId), gameId).toBeUndefined();
      expect(resultRank(gameId, 'completed', { undefined: 5 }), gameId).toEqual({
        rankClass: 1,
        rankKey: null,
      });
    }
    expect(contractOf('sudoku')).toEqual({ order: 'elapsedSeconds', direction: 'asc' });
  });

  it('ranks preview records by strokes, time and the human score only', () => {
    expect(resultRank('shisen-sho', 'completed', { elapsedSeconds: 84, hints: 2 })).toEqual({
      rankClass: 0,
      rankKey: 84,
    });
    expect(resultRank('mini-golf', 'completed', { score: 4 })).toEqual({
      rankClass: 0,
      rankKey: 4,
    });
    expect(resultRank('koi-koi', 'completed', { score: 3, cpuScore: 8 })).toEqual({
      rankClass: 0,
      rankKey: -3,
    });
    for (const id of ['go-9x9', 'shogi']) expect(contractOf(id)).toBeUndefined();
  });

  it('knows the fourteen games decision 57 added, and none of the 31 it keeps out', () => {
    const added: [string, string, 'asc' | 'desc'][] = [
      ['unblock-puzzle', 'elapsedSeconds', 'asc'],
      ['loop-puzzle', 'elapsedSeconds', 'asc'],
      ['bridges', 'elapsedSeconds', 'asc'],
      ['pipe-link', 'elapsedSeconds', 'asc'],
      ['make-the-target', 'elapsedSeconds', 'asc'],
      ['tangram', 'elapsedSeconds', 'asc'],
      ['light-grid', 'moves', 'asc'],
      ['color-flood', 'moves', 'asc'],
      ['chain-territory', 'moves', 'asc'],
      ['snake', 'score', 'desc'],
      ['gem-swap', 'score', 'desc'],
      ['bounce-up', 'score', 'desc'],
      ['invaders', 'score', 'desc'],
      ['scopa', 'score', 'desc'],
    ];
    for (const [gameId, order, direction] of added) {
      expect(contractOf(gameId), gameId).toEqual({ order, direction });
    }
    const keptOut = [
      // Win or lose only.
      'ludo',
      'checkers',
      'connect-four',
      'gomoku',
      'chess',
      'nested-tic-tac-toe',
      'nim',
      'backgammon',
      'daifugo',
      'sevens',
      'old-maid',
      'durak',
      'texas-holdem',
      // No number on the result screen that compares performance.
      'peg-solitaire',
      'knight-tour',
      'three-peaks',
      'hanoi-towers',
      'river-cargo',
      'overtake',
      'crazy-eights',
      'indian-rummy',
      // A number that saturates or has a loophole.
      'brick-breaker',
      'bubble-pop',
      'echo-pads',
      'maze-escape',
      'frost-route',
      'ridge-cannons',
      'paddle-rally',
      'fleet-search',
      'spades',
      'blackjack',
    ];
    expect(keptOut).toHaveLength(31);
    for (const gameId of keptOut) expect(contractOf(gameId), gameId).toBeUndefined();
  });
});

describe('RateLimiter', () => {
  it('is a sliding window per key', () => {
    const limiter = new RateLimiter(2, 1000);
    expect(limiter.allow('a', 0)).toBe(true);
    expect(limiter.allow('a', 100)).toBe(true);
    expect(limiter.allow('a', 200)).toBe(false);
    expect(limiter.allow('b', 200)).toBe(true);
    expect(limiter.allow('a', 1001)).toBe(true);
    expect(limiter.allow('a', 1050)).toBe(false);
  });
});

describe('Router', () => {
  it('matches by method and segments, capturing :params', () => {
    const router = new Router();
    const handler = () => ({ status: 200 });
    router.add(
      'GET',
      '/api/v1/challenges/:id/results',
      { auth: 'member', limit: 'member' },
      handler,
    );
    expect(router.match('GET', '/api/v1/challenges/ch_1/results')?.params).toEqual({ id: 'ch_1' });
    expect(router.match('POST', '/api/v1/challenges/ch_1/results')).toBeNull();
    expect(router.match('GET', '/api/v1/challenges/ch_1')).toBeNull();
    expect(router.match('GET', '/api/v1/challenges/ch_1/results/')?.params).toEqual({ id: 'ch_1' });
  });
});

describe('loadConfig', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sg-cfg-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('generates a secret into the data directory once and reuses it', () => {
    const first = loadConfig({ CLUB_DATA_DIR: dir });
    expect(first.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(dir, 'secret'), 'utf8').trim()).toBe(first.secret);
    expect(loadConfig({ CLUB_DATA_DIR: dir }).secret).toBe(first.secret);
    expect(loadConfig({ CLUB_DATA_DIR: dir, CLUB_SECRET: 'given' }).secret).toBe('given');
  });

  it("derives the public origin and dashboard link from Railway's variables", () => {
    const config = loadConfig({
      CLUB_DATA_DIR: dir,
      RAILWAY_PUBLIC_DOMAIN: 'suzuki.up.railway.app',
      RAILWAY_PROJECT_ID: 'p1',
      RAILWAY_SERVICE_ID: 's1',
      RAILWAY_ENVIRONMENT_ID: 'e1',
    });
    expect(config.publicOrigin).toBe('https://suzuki.up.railway.app');
    expect(config.hosting).toEqual({
      provider: 'railway',
      manageUrl: 'https://railway.com/project/p1/service/s1?environmentId=e1',
    });
    const explicit = loadConfig({
      CLUB_DATA_DIR: dir,
      CLUB_PUBLIC_ORIGIN: 'https://club.example.com/',
      CLUB_HOSTING_PROVIDER: 'fly',
      CLUB_HOSTING_MANAGE_URL: 'https://fly.io/apps/x',
      CLUB_CORS_ORIGINS: 'http://localhost:5173, http://127.0.0.1:5173/',
      CLUB_SETUP_KEY: '  key  ',
    });
    expect(explicit.publicOrigin).toBe('https://club.example.com');
    expect(explicit.hosting).toEqual({ provider: 'fly', manageUrl: 'https://fly.io/apps/x' });
    expect(explicit.corsOrigins).toEqual(['http://localhost:5173', 'http://127.0.0.1:5173']);
    expect(explicit.setupKey).toBe('key');
    expect(loadConfig({ CLUB_DATA_DIR: dir }).setupKey).toBeNull();
  });
});

describe('wrangler.toml (the Cloudflare deployment)', () => {
  // Comments stripped: the file is allowed to *mention* a name it must not set.
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.replace(/#.*$/, ''))
    .join('\n');

  it('never ships the test-only bindings the Workers harness sets', () => {
    // CLUB_TEST_MODE lets a request choose the clock; CLUB_TRUST_PROXY makes
    // the object believe X-Forwarded-For. Both exist for test/impl/workers.ts.
    expect(toml).not.toMatch(/CLUB_TEST_MODE/);
    expect(toml).not.toMatch(/CLUB_TRUST_PROXY/);
    // Secrets are set on the deployment, never written here.
    expect(toml).not.toMatch(/^\s*CLUB_SETUP_KEY\s*=/m);
    expect(toml).not.toMatch(/^\s*CLUB_SECRET\s*=/m);
  });

  it('keeps the object on SQLite storage — the only backend the Free plan has', () => {
    expect(toml).toMatch(/new_sqlite_classes\s*=\s*\[\s*"ClubObject"\s*\]/);
    expect(toml).not.toMatch(/new_classes\s*=/);
  });

  it('adds managed hosting as migration v2, leaving the applied v1 as it was', () => {
    // v1 is live on club.pixapps.ai; editing it instead of adding a tag would not migrate.
    expect(toml).toMatch(/tag\s*=\s*"v1"\s*\nnew_sqlite_classes\s*=\s*\[\s*"ClubObject"\s*\]/);
    expect(toml).toMatch(
      /tag\s*=\s*"v2"\s*\nnew_sqlite_classes\s*=\s*\[\s*"ManagedDirectoryObject",\s*"ManagedClubObject"\s*\]/,
    );
  });

  it('serves managed Club Houses on the Public origin', () => {
    expect(toml).toMatch(/^\s*CLUB_MANAGED_ENABLED\s*=\s*"1"/m);
    expect(toml).toMatch(/^\s*CLUB_PUBLIC_ORIGIN\s*=\s*"https:\/\/club\.pixapps\.ai"/m);
    expect(toml).toMatch(/run_worker_first\s*=\s*\[[^\]]*"\/clubs\/\*"/);
    // The managed secrets are set on the deployment, never written here.
    expect(toml).not.toMatch(/^\s*CLUB_MANAGED_SECRET\s*=/m);
    expect(toml).not.toMatch(/^\s*CLUB_MANAGED_ADMIN_KEY\s*=/m);
  });
});

/** A toml file with its comments stripped: a file may *mention* a name it must not set. */
const tomlOf = (name: string): string =>
  readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.replace(/#.*$/, ''))
    .join('\n');

describe('the pass settings of both Cloudflare deployments', () => {
  const files = ['wrangler.toml', 'wrangler.staging.toml'];

  it('bind remote-signaling as PASS_VERIFIER in both', () => {
    for (const file of files) {
      expect(tomlOf(file)).toMatch(
        /\[\[services\]\]\s*\nbinding\s*=\s*"PASS_VERIFIER"\s*\nservice\s*=\s*"simple-games-remote-beta"/,
      );
    }
  });

  it('never write a pass secret, in either', () => {
    for (const file of files) {
      // Anywhere outside a comment: a quoted key or an inline table sets a variable too.
      expect(tomlOf(file)).not.toMatch(/CLUB_PASS_VERIFICATION_SECRET/);
      expect(tomlOf(file)).not.toMatch(/CLUB_PASS_SEALING_SECRET/);
    }
  });

  it('name both store products and accept test purchases in both', () => {
    for (const file of files) {
      const toml = tomlOf(file);
      expect(toml).toMatch(/^\s*CLUB_PASS_PRODUCT_IOS\s*=\s*"club_pass_12m"\s*$/m);
      expect(toml).toMatch(/^\s*CLUB_PASS_PRODUCT_ANDROID\s*=\s*"club_pass_12m"\s*$/m);
      expect(toml).toMatch(/^\s*CLUB_PASS_TEST_PURCHASES\s*=\s*"accept"\s*$/m);
    }
  });

  it('scale the day caps to 10 % on staging only, which shares remote-signaling', () => {
    expect(tomlOf('wrangler.staging.toml')).toMatch(/^\s*CLUB_PASS_CAP_PERCENT\s*=\s*"10"\s*$/m);
    expect(tomlOf('wrangler.toml')).not.toMatch(/CLUB_PASS_CAP_PERCENT/);
  });

  it('schedule nothing in either: a re-check starts only with a request', () => {
    for (const file of files) {
      // Neither the table nor the same key written inline or quoted: the words do not appear.
      expect(tomlOf(file)).not.toMatch(/triggers/);
      expect(tomlOf(file)).not.toMatch(/crons/);
    }
  });

  it('set exactly the pass names they mean to, and no account id', () => {
    const expected: Record<string, string[]> = {
      'wrangler.toml': [
        'CLUB_PASS_PRODUCT_ANDROID',
        'CLUB_PASS_PRODUCT_IOS',
        'CLUB_PASS_TEST_PURCHASES',
      ],
      'wrangler.staging.toml': [
        'CLUB_PASS_CAP_PERCENT',
        'CLUB_PASS_PRODUCT_ANDROID',
        'CLUB_PASS_PRODUCT_IOS',
        'CLUB_PASS_TEST_PURCHASES',
      ],
    };
    for (const file of files) {
      // Every pass name outside a comment, however the key is written (bare, quoted, inline).
      const named = new Set(tomlOf(file).match(/CLUB_PASS_[A-Z0-9_]*/g) ?? []);
      // A sales end, a verification URL or a proof window set here would change every deploy.
      expect({ file, names: [...named].sort() }).toEqual({ file, names: expected[file] });
      expect(tomlOf(file)).not.toMatch(/account_id/);
    }
  });
});

describe('wrangler.staging.toml (the staging deployment)', () => {
  const toml = tomlOf('wrangler.staging.toml');

  it('never ships the test-only bindings the Workers harness sets', () => {
    // With the pass on, a deployment that lets a request choose the clock lets one request
    // count a re-check day far ahead and so stop every contract's activations.
    expect(toml).not.toMatch(/CLUB_TEST_MODE/);
    expect(toml).not.toMatch(/CLUB_TRUST_PROXY/);
  });

  it('writes no secret', () => {
    for (const name of [
      'CLUB_SETUP_KEY',
      'CLUB_SECRET',
      'CLUB_MANAGED_SECRET',
      'CLUB_MANAGED_ADMIN_KEY',
      'CLUB_PASS_VERIFICATION_SECRET',
      'CLUB_PASS_SEALING_SECRET',
    ]) {
      // Anywhere outside a comment, so a quoted key or an inline table is seen too.
      expect({ name, named: toml.includes(name) }).toEqual({ name, named: false });
    }
  });
});
