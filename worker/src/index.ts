import { signOfflineLicense } from '../../src/core/ed25519.ts';
import { KeyDockLicenseEngine } from '../../src/core/license-engine.ts';
import {
  createAfdianQueryOrderVerifier,
  timingSafeEqual,
  verifyAndNormalizeWebhook,
} from '../../src/core/mor-webhooks.ts';
import type { KeyDockStore } from '../../src/core/store.ts';
import type {
  AfdianOrderVerifier,
  LicenseRecord,
  OfflineLicenseClaims,
  PlanCatalog,
  WebhookProvider,
} from '../../src/core/types.ts';
import {
  D1_IMPORT_BATCH_SIZE,
  D1LicenseStore,
  type D1DatabaseLike,
} from './d1-store.ts';

export const MAX_ADMIN_IMPORT_CHUNK_SIZE = 250;

export interface WorkerEnv {
  DB?: D1DatabaseLike;
  /** Optional custom store injection for unit testing */
  STORE?: KeyDockStore;
  KEYDOCK_ALLOWED_ORIGIN?: string;
  KEYDOCK_ADMIN_KEY?: string;
  KEYDOCK_KEY_ID?: string;
  CREEM_WEBHOOK_SECRET?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  PADDLE_WEBHOOK_SECRET?: string;
  AFDIAN_WEBHOOK_SECRET?: string;
  /** Official Afdian Open API credentials for native query-order verification */
  AFDIAN_USER_ID?: string;
  AFDIAN_API_TOKEN?: string;
  /** Optional injectable Afdian query-order verifier for tests or custom proxies */
  AFDIAN_ORDER_VERIFIER?: AfdianOrderVerifier;
  /** Server-side JSON plan catalog mapping price_id / product_id / plan_id -> seats & tier */
  KEYDOCK_PLAN_CATALOG_JSON?: string;
  /** Optional pre-parsed plan catalog injection for tests */
  PLAN_CATALOG?: PlanCatalog;
  ED25519_PRIVATE_KEY_HEX?: string;
}

function corsHeaders(env: WorkerEnv): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': env.KEYDOCK_ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Accept, Authorization, creem-signature, stripe-signature, paddle-signature, x-afdian-signature',
  };
}

function jsonResponse(body: unknown, status: number, env: WorkerEnv): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(env),
    },
  });
}

/**
 * Supports both official Lemon Squeezy `application/x-www-form-urlencoded`
 * and modern `application/json` payloads seamlessly.
 */
async function parseLicenseBody(request: Request): Promise<Record<string, string>> {
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  const raw = await request.text();
  if (!raw.trim()) return {};

  if (ct.includes('application/json') || raw.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== null && v !== undefined) out[k] = String(v);
      }
      return out;
    } catch {
      return {};
    }
  }

  const params = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  params.forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

function checkAdminAuth(request: Request, env: WorkerEnv): boolean {
  const secret = env.KEYDOCK_ADMIN_KEY;
  if (!secret) return false;
  const auth = request.headers.get('authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  return timingSafeEqual(match[1].trim(), secret);
}

function getWebhookSecret(provider: WebhookProvider, env: WorkerEnv): string {
  switch (provider) {
    case 'creem':
      return env.CREEM_WEBHOOK_SECRET ?? '';
    case 'stripe':
      return env.STRIPE_WEBHOOK_SECRET ?? '';
    case 'paddle':
      return env.PADDLE_WEBHOOK_SECRET ?? '';
    case 'afdian':
      return env.AFDIAN_WEBHOOK_SECRET ?? '';
  }
}

function resolvePlanCatalogFromEnv(env: WorkerEnv): PlanCatalog | undefined {
  if (env.PLAN_CATALOG) return env.PLAN_CATALOG;
  if (!env.KEYDOCK_PLAN_CATALOG_JSON) return undefined;
  try {
    const parsed = JSON.parse(env.KEYDOCK_PLAN_CATALOG_JSON) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as PlanCatalog;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveAfdianVerifier(env: WorkerEnv): AfdianOrderVerifier | undefined {
  if (env.AFDIAN_ORDER_VERIFIER) return env.AFDIAN_ORDER_VERIFIER;
  if (env.AFDIAN_USER_ID && env.AFDIAN_API_TOKEN) {
    return createAfdianQueryOrderVerifier({
      userId: env.AFDIAN_USER_ID,
      token: env.AFDIAN_API_TOKEN,
    });
  }
  return undefined;
}

export async function handleKeyDockRequest(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(env) });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (request.method === 'GET' && path === '/health') {
    return jsonResponse(
      {
        ok: true,
        service: 'keydock',
        version: '1.0.0',
        ls_drop_in_api: true,
      },
      200,
      env,
    );
  }

  const store = env.STORE ?? (env.DB ? new D1LicenseStore(env.DB) : null);
  if (!store) {
    return jsonResponse({ error: 'D1 database binding (DB) is not configured.' }, 500, env);
  }
  const engine = new KeyDockLicenseEngine(store);

  // 1. Drop-in Lemon Squeezy License API endpoints
  if (request.method === 'POST' && path === '/v1/licenses/activate') {
    const body = await parseLicenseBody(request);
    const res = await engine.activate({
      license_key: body.license_key,
      instance_name: body.instance_name,
    });
    return jsonResponse(res.body, res.status, env);
  }

  if (request.method === 'POST' && path === '/v1/licenses/validate') {
    const body = await parseLicenseBody(request);
    const res = await engine.validate({
      license_key: body.license_key,
      instance_id: body.instance_id,
    });
    return jsonResponse(res.body, res.status, env);
  }

  if (request.method === 'POST' && path === '/v1/licenses/deactivate') {
    const body = await parseLicenseBody(request);
    const res = await engine.deactivate({
      license_key: body.license_key,
      instance_id: body.instance_id,
    });
    return jsonResponse(res.body, res.status, env);
  }

  // 2. Multi-MoR Webhook ingestion
  const webhookMatch = path.match(/^\/v1\/webhooks\/(creem|stripe|paddle|afdian)$/);
  if (request.method === 'POST' && webhookMatch) {
    const provider = webhookMatch[1] as WebhookProvider;
    const rawBody = await request.text();
    const headers: Record<string, string> = {};
    request.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });

    const result = await verifyAndNormalizeWebhook({
      provider,
      rawBody,
      headers,
      secret: getWebhookSecret(provider, env),
      planCatalog: resolvePlanCatalogFromEnv(env),
      afdianOrderVerifier: provider === 'afdian' ? resolveAfdianVerifier(env) : undefined,
    });

    if (!result.verified || !result.event) {
      const errorMsg = result.error || 'Signature verification failed.';
      if (provider === 'afdian') {
        return jsonResponse({ ok: false, ec: 401, em: errorMsg, error: errorMsg }, 401, env);
      }
      return jsonResponse({ ok: false, error: errorMsg }, 401, env);
    }

    const log = await engine.applyWebhookEvent(result.event);

    // Official Afdian webhook contract requires `{ "ec": 200, "em": "" }` on success.
    if (provider === 'afdian') {
      return jsonResponse({ ec: 200, em: '' }, 200, env);
    }

    return jsonResponse({ ok: true, event: result.event, log }, 200, env);
  }

  // 3. Admin bulk JSON Seed import (chunked <= 250/request, <= 50/D1 batch)
  if (request.method === 'POST' && path === '/v1/admin/import') {
    if (!checkAdminAuth(request, env)) {
      return jsonResponse({ error: 'Unauthorized' }, 401, env);
    }
    let payload: {
      licenses?: LicenseRecord[];
      offset?: number;
      total?: number;
    };
    try {
      payload = (await request.json()) as {
        licenses?: LicenseRecord[];
        offset?: number;
        total?: number;
      };
    } catch {
      return jsonResponse({ error: 'Invalid JSON payload' }, 400, env);
    }
    if (!Array.isArray(payload.licenses)) {
      return jsonResponse({ error: 'Expected `{ licenses: [...] }` array.' }, 400, env);
    }
    if (payload.licenses.length > MAX_ADMIN_IMPORT_CHUNK_SIZE) {
      return jsonResponse(
        {
          ok: false,
          error: `Batch exceeds maximum of ${MAX_ADMIN_IMPORT_CHUNK_SIZE} licenses per request (received ${payload.licenses.length}). Split your export into chunks of <= ${MAX_ADMIN_IMPORT_CHUNK_SIZE} licenses to stay within Cloudflare Workers/D1 subrequest limits.`,
          max_chunk_size: MAX_ADMIN_IMPORT_CHUNK_SIZE,
          d1_batch_size: D1_IMPORT_BATCH_SIZE,
          received: payload.licenses.length,
        },
        413,
        env,
      );
    }

    const { imported, batches, skippedProtected } = await store.bulkImportLicenses(payload.licenses);
    const offset = typeof payload.offset === 'number' && payload.offset >= 0 ? payload.offset : 0;
    const nextOffset = offset + payload.licenses.length;
    const total = typeof payload.total === 'number' && payload.total >= 0 ? payload.total : nextOffset;
    return jsonResponse(
      {
        ok: true,
        imported,
        skipped_protected: skippedProtected,
        ...(skippedProtected > 0 ? { protected_note: 'Verified-payment or legacy-unknown rows were not modified. Reconcile the source payment history and snapshot protection before any manual update.' } : {}),
        batches,
        batch_size: D1_IMPORT_BATCH_SIZE,
        max_chunk_size: MAX_ADMIN_IMPORT_CHUNK_SIZE,
        offset,
        next_offset: nextOffset,
        has_more: nextOffset < total,
      },
      200,
      env,
    );
  }

  // 4. Admin Ed25519 offline token signer
  if (request.method === 'POST' && path === '/v1/admin/offline-sign') {
    if (!checkAdminAuth(request, env)) {
      return jsonResponse({ error: 'Unauthorized' }, 401, env);
    }
    if (!env.ED25519_PRIVATE_KEY_HEX) {
      return jsonResponse({ error: 'ED25519_PRIVATE_KEY_HEX secret is not set.' }, 500, env);
    }
    let body: Partial<OfflineLicenseClaims>;
    try {
      body = (await request.json()) as Partial<OfflineLicenseClaims>;
    } catch {
      return jsonResponse({ error: 'Invalid JSON payload' }, 400, env);
    }
    if (!body.lic || !body.sub || !body.prd) {
      return jsonResponse({ error: 'Fields `lic`, `sub`, and `prd` are required.' }, 400, env);
    }
    const claims: OfflineLicenseClaims = {
      kid: body.kid || env.KEYDOCK_KEY_ID || 'kd_live_2027',
      lic: body.lic,
      sub: body.sub,
      prd: body.prd,
      tier: body.tier || 'pro',
      seats: typeof body.seats === 'number' ? body.seats : 3,
      feat: Array.isArray(body.feat) ? body.feat.map(String) : ['offline'],
      iat: typeof body.iat === 'number' ? body.iat : Math.floor(Date.now() / 1000),
      exp: typeof body.exp === 'number' ? body.exp : null,
      mid: typeof body.mid === 'string' && body.mid.trim() ? body.mid.trim() : null,
    };
    const signed = await signOfflineLicense(claims, env.ED25519_PRIVATE_KEY_HEX);
    return jsonResponse({ ok: true, ...signed }, 200, env);
  }

  return jsonResponse({ error: 'Not found' }, 404, env);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    return handleKeyDockRequest(request, env);
  },
};
