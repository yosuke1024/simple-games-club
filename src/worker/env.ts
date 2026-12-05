/**
 * Everything the Worker reads from its bindings, in one place — the
 * counterpart of src/config.ts for the Cloudflare deployment. The names are
 * the Node server's (README「Environment」) so a host moving between the two
 * has nothing to relearn; what has no meaning here (ports, directories) is
 * simply absent.
 */
import type { ApiConfig, HostingConfig } from '../api/deps.js';
import { DEFAULT_LIMITS, type Limits } from '../limits.js';
import type { ManagedDirectoryObject, ManagedClubObject } from './managed.js';

export interface Env {
  /** The Durable Object namespace — one object per club (wrangler.toml). */
  CLUB: DurableObjectNamespace;
  MANAGED_DIRECTORY?: DurableObjectNamespace<ManagedDirectoryObject>;
  MANAGED_CLUB?: DurableObjectNamespace<ManagedClubObject>;
  CLUB_MANAGED_ENABLED?: string;
  CLUB_MANAGED_SECRET?: string;
  CLUB_MANAGED_ADMIN_KEY?: string;
  /** The app that may open this server's invite links (src/http/appLinks.ts). */
  CLUB_ANDROID_PACKAGE?: string;
  CLUB_ANDROID_CERT_SHA256?: string;
  CLUB_IOS_APP_IDS?: string;
  /** The Simple Games web build, when wrangler.toml's `[assets]` has one to serve. */
  ASSETS?: Fetcher;
  /**
   * The Durable Object's name (`idFromName`); absent or blank, `club`. A new name is a
   * fresh club — the previous object stays where it is, unreferenced (club.md §17-4).
   */
  CLUB_OBJECT_NAME?: string;
  CLUB_SETUP_KEY?: string;
  CLUB_SECRET?: string;
  CLUB_PUBLIC_ORIGIN?: string;
  CLUB_CORS_ORIGINS?: string;
  CLUB_HOSTING_PROVIDER?: string;
  CLUB_HOSTING_MANAGE_URL?: string;
  /** `1` to read `X-Forwarded-*` instead of what Cloudflare itself sets. Off by default. */
  CLUB_TRUST_PROXY?: string;
  /** `1` lets `POST /join` take a nickname alone (the Public deployment). */
  CLUB_OPEN_JOIN?: string;
  CLUB_ONLINE_VERIFICATION_SECRET?: string;
  /** A JSON object overriding entries of `DEFAULT_LIMITS` (tests; a deployment that needs other numbers). */
  CLUB_LIMITS?: string;
  /**
   * `1` makes the object honour `X-Club-Test-Now` as the request's clock and
   * report rows read/written on `X-Club-Rows`. For the contract tests and
   * the cost measurement only; wrangler.toml never sets it (test/units.test.ts).
   */
  CLUB_TEST_MODE?: string;
  /** The pass verification service, bound directly; without it `CLUB_PASS_VERIFICATION_URL` is used. */
  PASS_VERIFIER?: Fetcher;
  /** The 12-month owner pass (src/managed/pass.ts); any of them missing or malformed turns it off. */
  CLUB_PASS_VERIFICATION_URL?: string;
  CLUB_PASS_VERIFICATION_SECRET?: string;
  CLUB_PASS_SEALING_SECRET?: string;
  CLUB_PASS_PRODUCT_IOS?: string;
  CLUB_PASS_PRODUCT_ANDROID?: string;
  CLUB_PASS_SALES?: string;
  CLUB_PASS_TEST_PURCHASES?: string;
  CLUB_PASS_RECOVER_PROOF_HOURS?: string;
  CLUB_PASS_CAP_PERCENT?: string;
}

export interface WorkerSettings {
  publicOrigin: string | null;
  trustProxy: boolean;
  testMode: boolean;
  limits: Partial<Limits>;
}

const blankToNull = (value: string | undefined): string | null => {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
};

const stripSlash = (origin: string): string => origin.replace(/\/+$/, '');

/** Only known limit names, only positive integers; anything else is left at the default. */
function limitsFrom(raw: string | undefined): Partial<Limits> {
  const text = blankToNull(raw);
  if (text === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null) return {};
  const limits: Partial<Limits> = {};
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) limits[key] = value;
  }
  return limits;
}

export function settingsFrom(env: Env): WorkerSettings {
  const publicOrigin = blankToNull(env.CLUB_PUBLIC_ORIGIN);
  return {
    publicOrigin: publicOrigin === null ? null : stripSlash(publicOrigin),
    trustProxy: env.CLUB_TRUST_PROXY === '1',
    testMode: env.CLUB_TEST_MODE === '1',
    limits: limitsFrom(env.CLUB_LIMITS),
  };
}

export function apiConfigFrom(env: Env, secret: string): ApiConfig {
  const hosting: HostingConfig = {
    provider: blankToNull(env.CLUB_HOSTING_PROVIDER),
    manageUrl: blankToNull(env.CLUB_HOSTING_MANAGE_URL),
  };
  return {
    setupKey: blankToNull(env.CLUB_SETUP_KEY),
    secret,
    corsOrigins: (env.CLUB_CORS_ORIGINS ?? '')
      .split(',')
      .map((origin) => stripSlash(origin.trim()))
      .filter((origin) => origin !== ''),
    hosting,
    openJoin: env.CLUB_OPEN_JOIN === '1',
    onlineVerificationSecret: blankToNull(env.CLUB_ONLINE_VERIFICATION_SECRET),
  };
}
