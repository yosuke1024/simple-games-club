/** Durable Object adapters for the shared managed service. No product decisions live here. */
import { DurableObject } from 'cloudflare:workers';
import { migrate } from '../db/driver.js';
import type { ApiRequest, ApiResponse } from '../http/api.js';
import { createManagedApi, managedConfigFrom, type ManagedApi } from '../managed/api.js';
import { passSettingsFrom } from '../managed/pass.js';
import { PassLedger } from '../managed/passLedger.js';
import type { PassFetch } from '../managed/passVerifier.js';
import { ManagedStore } from '../managed/store.js';
import {
  ManagedTenant,
  type ManagedProvision,
  type ManagedSession,
  type ManagedMetadata,
  type ManagedCredential,
} from '../managed/tenant.js';
import { sqlDriver } from './driver.js';
import { apiConfigFrom, settingsFrom, type Env } from './env.js';

const CLIENT_IP_HEADER = 'X-Club-Client-Ip';
const ORIGIN_HEADER = 'X-Club-Origin';
const TEST_NOW_HEADER = 'X-Club-Test-Now';
const CREDENTIAL_HEADER = 'X-Club-Managed-Owner-Key';
const CREDENTIAL_VERSION_HEADER = 'X-Club-Managed-Owner-Version';
const MAX_MEMBERS_HEADER = 'X-Club-Managed-Max-Members';

/** The registry's clock in test mode only; otherwise, or when unreadable, the object's own. */
function clock(env: Env, given: string | null): Date {
  const date = given === null || !settingsFrom(env).testMode ? new Date() : new Date(given);
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function apiRequest(request: Request, env: Env): ApiRequest {
  const url = new URL(request.url);
  return {
    method: request.method,
    url,
    header: (name) => request.headers.get(name) ?? undefined,
    clientIp: request.headers.get(CLIENT_IP_HEADER) ?? 'unknown',
    origin: request.headers.get(ORIGIN_HEADER) ?? url.origin,
    now: clock(env, request.headers.get(TEST_NOW_HEADER)),
    body: {
      contentLength: request.headers.get('content-length') ?? undefined,
      contentType: request.headers.get('content-type') ?? undefined,
      async *chunks() {
        if (request.body === null) return;
        const reader = request.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          yield value;
        }
      },
    },
  };
}

function fetchRequest(request: ApiRequest, credential: ManagedCredential): Request {
  const headers = new Headers();
  for (const name of ['authorization', 'origin', 'content-type', 'content-length']) {
    const value = request.header(name);
    if (value !== undefined) headers.set(name, value);
  }
  headers.set(CLIENT_IP_HEADER, request.clientIp);
  headers.set(ORIGIN_HEADER, request.origin);
  headers.set(TEST_NOW_HEADER, request.now.toISOString());
  headers.set(CREDENTIAL_HEADER, credential.memberToken);
  headers.set(CREDENTIAL_VERSION_HEADER, String(credential.version));
  headers.set(MAX_MEMBERS_HEADER, String(credential.maxMembers));
  const iterator = request.body.chunks()[Symbol.asyncIterator]();
  const body =
    request.method === 'GET' || request.method === 'HEAD'
      ? undefined
      : new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await iterator.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          async cancel() {
            await iterator.return?.();
          },
        });
  return new Request(request.url.toString(), { method: request.method, headers, body });
}

const responseOf = (reply: ApiResponse): Response =>
  new Response(reply.body, { status: reply.status, headers: reply.headers });

export class ManagedDirectoryObject extends DurableObject<Env> {
  private readonly api: ManagedApi;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = managedConfigFrom(env, apiConfigFrom(env, '').corsOrigins);
    if (config === null || env.MANAGED_CLUB === undefined)
      throw new Error('managed hosting is disabled');
    const db = sqlDriver(ctx.storage.sql, { read: 0, written: 0 });
    db.exec('PRAGMA foreign_keys = ON');
    const namespace = env.MANAGED_CLUB;
    const tenant = (id: string) => namespace.get(namespace.idFromName(id));
    // After the store: its legacy migration renames `managed_owners`, which the pass tables reference.
    const store = new ManagedStore(db);
    // `sql.exec` cannot run BEGIN or SAVEPOINT; the storage API's own synchronous transaction can.
    // It accepts an async closure and would commit only what ran before the first `await`, and it
    // nests as a savepoint where Node's BEGIN refuses; both are refused here, inside the closure so
    // the throw rolls the block back, to keep the two runtimes alike.
    let open = false;
    const ledger = new PassLedger(db, (fn) => {
      if (open) throw new Error('atomic blocks must not nest');
      open = true;
      try {
        return ctx.storage.transactionSync(() => {
          const result = fn();
          if (result instanceof Promise) throw new Error('atomic block must be synchronous');
          return result;
        });
      } finally {
        open = false;
      }
    });
    const binding = env.PASS_VERIFIER;
    const settings = passSettingsFrom(env, config, binding !== undefined);
    const verifier: PassFetch | null =
      binding !== undefined
        ? (url, init) => binding.fetch(url, init)
        : settings.url !== null
          ? (url, init) => globalThis.fetch(url, init)
          : null;
    this.api = createManagedApi({
      store,
      config,
      passes: { ledger, settings, verifier },
      // No alarm and no schedule: a re-check runs only after a request's answer. A task cut off
      // keeps its lease, and a later request picks the row again.
      defer: (task) => ctx.waitUntil(task()),
      transport: {
        initialize: async (input) => tenant(input.club.id).initialize(input),
        connect: async (id, credential) => tenant(id).connectOwner(credential),
        describe: async (id) => tenant(id).describe(),
        rekeyOwner: async (id, credential) => tenant(id).rekeyOwner(credential),
        authorizeOwner: async (id, token, credential) =>
          tenant(id).authorizeOwner(token, credential),
        admits: async (id, requestId, now) =>
          tenant(id).approvalAdmits(requestId, now.toISOString()),
        request: async (id, request, credential) => {
          const response = await tenant(id).fetch(fetchRequest(request, credential));
          return {
            status: response.status,
            headers: Object.fromEntries(response.headers.entries()),
            body: response.status === 204 ? null : await response.text(),
          };
        },
      },
    });
  }

  override async fetch(request: Request): Promise<Response> {
    return responseOf(await this.api.handle(apiRequest(request, this.env)));
  }
}

/** This class is only reached through the registry; it is never bound to a public route. */
export class ManagedClubObject extends DurableObject<Env> {
  private readonly tenant: ManagedTenant;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = managedConfigFrom(env, apiConfigFrom(env, '').corsOrigins);
    if (config === null) throw new Error('managed hosting is disabled');
    const db = sqlDriver(ctx.storage.sql, { read: 0, written: 0 });
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
    this.tenant = new ManagedTenant(db, apiConfigFrom(env, config.secret));
  }

  initialize(input: ManagedProvision): ManagedSession {
    return this.tenant.initialize(input);
  }
  connectOwner(credential: ManagedCredential): ManagedSession {
    return this.tenant.connect(credential);
  }
  describe(): ManagedMetadata {
    return this.tenant.describe();
  }
  rekeyOwner(credential: ManagedCredential): void {
    this.tenant.rekeyOwner(credential);
  }
  authorizeOwner(token: string, credential: ManagedCredential): boolean {
    return this.tenant.authorizeOwner(token, credential);
  }
  /** `now` is read as a forwarded request's clock is, so it is the one the approval would use. */
  approvalAdmits(requestId: string, now: string): boolean {
    return this.tenant.approvalAdmits(requestId, clock(this.env, now));
  }

  override async fetch(request: Request): Promise<Response> {
    return responseOf(
      await this.tenant.handle(apiRequest(request, this.env), {
        memberToken: request.headers.get(CREDENTIAL_HEADER) ?? '',
        version: Number(request.headers.get(CREDENTIAL_VERSION_HEADER) ?? 0),
        maxMembers: Number(request.headers.get(MAX_MEMBERS_HEADER) ?? 0),
      }),
    );
  }
}
