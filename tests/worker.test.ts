import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  buildSignedWebhookFixture,
  generateD1MigrationSql,
  generateEd25519KeyPair,
  InMemoryLicenseStore,
  KeyDockLicenseEngine,
  parseAndAuditLemonSqueezyExport,
  verifyOfflineLicense,
} from '../src/core/index.ts';
import type { LicenseRecord, NormalizedWebhookEvent } from '../src/core/types.ts';
import {
  D1_IMPORT_BATCH_SIZE,
  D1LicenseStore,
  type D1DatabaseLike,
  type D1PreparedStatement,
  type D1Result,
} from '../worker/src/d1-store.ts';
import {
  handleKeyDockRequest,
  MAX_ADMIN_IMPORT_CHUNK_SIZE,
  type WorkerEnv,
} from '../worker/src/index.ts';

const SCHEMA_SQL = readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8');
const README_MD = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

/**
 * Real SQLite-backed Cloudflare D1 adapter using Node 22 built-in `node:sqlite`.
 * Executes `worker/schema.sql` verbatim with `PRAGMA foreign_keys = ON`, real
 * AUTOINCREMENT, real COLLATE NOCASE unique indexes, real SQLite triggers, and
 * real transactional `batch()` rollback semantics.
 */
function createRealSqliteD1(schema: string | null = SCHEMA_SQL, file = ':memory:'): {
  d1: D1DatabaseLike;
  rawDb: DatabaseSync;
  stats: { batchCalls: number; maxBatchStatements: number };
} {
  const rawDb = new DatabaseSync(file);
  rawDb.exec('PRAGMA foreign_keys = ON');
  if (schema !== null) rawDb.exec(schema);
  const stats = { batchCalls: 0, maxBatchStatements: 0 };

  interface InternalStatement extends D1PreparedStatement {
    _sql: string;
    _args: unknown[];
  }

  function bindValues(args: unknown[]): (string | number | null | Uint8Array)[] {
    return args.map((v) => {
      if (v === undefined || v === null) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (typeof v === 'number' || typeof v === 'string' || v instanceof Uint8Array) return v;
      return String(v);
    });
  }

  function runOne(sql: string, args: unknown[]): D1Result {
    const stmt = rawDb.prepare(sql);
    const info = stmt.run(...bindValues(args));
    return {
      success: true,
      meta: {
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
      },
    };
  }

  const d1: D1DatabaseLike = {
    prepare(query: string): D1PreparedStatement {
      const stmt: InternalStatement = {
        _sql: query,
        _args: [],
        bind(...values: unknown[]) {
          stmt._args = values;
          return stmt;
        },
        async first<T>() {
          const row = rawDb.prepare(stmt._sql).get(...bindValues(stmt._args));
          return (row as T | undefined) ?? null;
        },
        async all<T>() {
          const rows = rawDb.prepare(stmt._sql).all(...bindValues(stmt._args));
          return {
            results: rows as T[],
            success: true,
            meta: { changes: 0 },
          };
        },
        async run(): Promise<D1Result> {
          return runOne(stmt._sql, stmt._args);
        },
      };
      return stmt;
    },

    async batch<T = Record<string, unknown>>(
      statements: D1PreparedStatement[],
    ): Promise<D1Result<T>[]> {
      stats.batchCalls += 1;
      if (statements.length > stats.maxBatchStatements) {
        stats.maxBatchStatements = statements.length;
      }
      const results: D1Result<T>[] = [];
      rawDb.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) {
          const internal = s as InternalStatement;
          const res = runOne(internal._sql, internal._args);
          results.push(res as unknown as D1Result<T>);
        }
        rawDb.exec('COMMIT');
        return results;
      } catch (err) {
        rawDb.exec('ROLLBACK');
        throw err;
      }
    },
  };

  return { d1, rawDb, stats };
}

describe('Cloudflare Worker HTTP Router & Real SQLite D1 Adapter', () => {
  it('handles health, form-urlencoded LS API (200/400/404/422), webhooks, Afdian native response, and admin endpoints', async () => {
    const { d1 } = createRealSqliteD1();
    const kp = await generateEd25519KeyPair('kd_worker_2027');
    const env: WorkerEnv = {
      DB: d1,
      KEYDOCK_ADMIN_KEY: 'adm_super_secret_2027',
      CREEM_WEBHOOK_SECRET: 'whsec_creem_worker_test',
      AFDIAN_WEBHOOK_SECRET: 'whsec_afdian_gateway_test',
      ED25519_PRIVATE_KEY_HEX: kp.privateKeyHex,
      KEYDOCK_KEY_ID: kp.keyId,
    };

    // 1. Health check
    const healthRes = await handleKeyDockRequest(new Request('https://licenses.example.com/health'), env);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; ls_drop_in_api: boolean };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.ls_drop_in_api).toBe(true);

    // 2. Receive signed Creem order_paid webhook -> issues license key
    const fixture = await buildSignedWebhookFixture('creem', 'order_paid', {
      secret: env.CREEM_WEBHOOK_SECRET,
      orderId: 'ord_worker_881',
      customerEmail: 'buyer@worker.dev',
    });
    const whRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/webhooks/creem', {
        method: 'POST',
        headers: fixture.headers,
        body: fixture.rawBody,
      }),
      env,
    );
    expect(whRes.status).toBe(200);
    const whBody = (await whRes.json()) as { ok: boolean; log: { licenseKey: string; actionTaken: string } };
    expect(whBody.ok).toBe(true);
    expect(whBody.log.actionTaken).toBe('issued');
    const licenseKey = whBody.log.licenseKey;

    // 3. P1 #5: Missing required field returns 422
    const missingParamRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/licenses/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ license_key: licenseKey }),
      }),
      env,
    );
    expect(missingParamRes.status).toBe(422);

    // 4. Activate via Lemon Squeezy official form-urlencoded body (case-insensitive key)
    const actRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/licenses/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          license_key: licenseKey.toLowerCase(),
          instance_name: 'MacBook-Pro-WorkerTest',
        }),
      }),
      env,
    );
    expect(actRes.status).toBe(200);
    const actBody = (await actRes.json()) as {
      activated: boolean;
      instance: { id: string };
      license_key: { activation_usage: number };
    };
    expect(actBody.activated).toBe(true);
    expect(actBody.license_key.activation_usage).toBe(1);

    // 5. Validate via JSON body
    const valRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/licenses/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          license_key: licenseKey,
          instance_id: actBody.instance.id,
        }),
      }),
      env,
    );
    expect(valRes.status).toBe(200);
    const valBody = (await valRes.json()) as { valid: boolean };
    expect(valBody.valid).toBe(true);

    // Unknown and another license's real instance ID must not expose foreign
    // metadata or consume a seat, and must return the documented 404 error.
    const secondLicense = await new KeyDockLicenseEngine(new D1LicenseStore(d1)).issueLicense({
      key: 'FOREIGN-SYNTHETIC-KEY', customerEmail: 'foreign@example.invalid',
      productName: 'Synthetic second product', variantName: 'Synthetic variant',
      customerName: 'Synthetic second customer', activationLimit: 2,
    });
    const foreignKey = secondLicense.key;
    expect(foreignKey).not.toBe(licenseKey);
    const foreignActivation = await handleKeyDockRequest(new Request('https://licenses.example.com/v1/licenses/activate', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ license_key: foreignKey, instance_name: 'Foreign-device' }),
    }), env);
    expect(foreignActivation.status).toBe(200);
    const foreign = await foreignActivation.json() as { instance: { id: string } };
    for (const instanceId of ['unknown-instance-id', foreign.instance.id]) {
      for (const action of ['validate', 'deactivate'] as const) {
        const missingInstance = await handleKeyDockRequest(
          new Request(`https://licenses.example.com/v1/licenses/${action}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ license_key: licenseKey, instance_id: instanceId }),
          }),
          env,
        );
        expect(missingInstance.status).toBe(404);
        const missingBody = await missingInstance.json();
        expect(missingBody).toMatchObject({
          [action === 'validate' ? 'valid' : 'deactivated']: false,
          error: 'instance_id not found.',
        });
        expect(JSON.stringify(missingBody)).not.toContain('foreign@example.invalid');
        expect(JSON.stringify(missingBody)).not.toContain(foreignKey);
        expect(JSON.stringify(missingBody)).not.toContain(foreign.instance.id);
      }
    }
    for (const [key, instanceId] of [[licenseKey, actBody.instance.id], [foreignKey, foreign.instance.id]]) {
      const retained = await handleKeyDockRequest(new Request('https://licenses.example.com/v1/licenses/validate', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ license_key: key, instance_id: instanceId }),
      }), env);
      expect(retained.status).toBe(200);
      expect(await retained.json()).toMatchObject({ valid: true, license_key: { activation_usage: 1 }, instance: { id: instanceId } });
    }

    // 6. Deactivate via form-urlencoded
    const deactRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/licenses/deactivate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          license_key: licenseKey,
          instance_id: actBody.instance.id,
        }),
      }),
      env,
    );
    expect(deactRes.status).toBe(200);
    const deactBody = (await deactRes.json()) as { deactivated: boolean };
    expect(deactBody.deactivated).toBe(true);

    // 7. P1 #14: Afdian webhook route returns official `{ ec: 200, em: "" }` on success & 401 fail-closed when unsigned
    const afdFixture = await buildSignedWebhookFixture('afdian', 'order_paid', {
      secret: env.AFDIAN_WEBHOOK_SECRET,
      orderId: 'afd_http_001',
    });
    const afdUnsignedRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/webhooks/afdian', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: afdFixture.rawBody,
      }),
      env,
    );
    expect(afdUnsignedRes.status).toBe(401);

    const afdOkRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/webhooks/afdian', {
        method: 'POST',
        headers: afdFixture.headers,
        body: afdFixture.rawBody,
      }),
      env,
    );
    expect(afdOkRes.status).toBe(200);
    expect(await afdOkRes.json()).toEqual({ ec: 200, em: '' });

    // Native Afdian callback with injected AFDIAN_ORDER_VERIFIER -> also returns `{ ec: 200, em: "" }`
    const nativeAfdEnv: WorkerEnv = {
      ...env,
      AFDIAN_WEBHOOK_SECRET: undefined,
      AFDIAN_ORDER_VERIFIER: async (outTradeNo) => ({
        ok: true,
        order: {
          out_trade_no: outTradeNo,
          user_id: 'afd_native_u1',
          plan_id: 'plan_native_pro',
          plan_title: 'Native Pro',
          month: 1,
          total_amount: '99.00',
          status: 2,
          remark: 'native@afdian.cn',
        },
      }),
    };
    const nativeAfdRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/webhooks/afdian', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ec: 200,
          data: { type: 'order', order: { out_trade_no: 'afd_native_order_77', status: 2 } },
        }),
      }),
      nativeAfdEnv,
    );
    expect(nativeAfdRes.status).toBe(200);
    expect(await nativeAfdRes.json()).toEqual({ ec: 200, em: '' });

    // 8. Admin offline Ed25519 sign endpoint
    const unauthRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/admin/offline-sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lic: licenseKey, sub: 'buyer@worker.dev', prd: 'deskflow' }),
      }),
      env,
    );
    expect(unauthRes.status).toBe(401);

    const signRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/admin/offline-sign', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.KEYDOCK_ADMIN_KEY}`,
        },
        body: JSON.stringify({
          lic: licenseKey,
          sub: 'buyer@worker.dev',
          prd: 'deskflow',
          tier: 'pro',
          seats: 3,
        }),
      }),
      env,
    );
    expect(signRes.status).toBe(200);
    const signBody = (await signRes.json()) as { ok: boolean; token: string };
    expect(signBody.ok).toBe(true);

    const offlineVerify = await verifyOfflineLicense(signBody.token, kp.publicKeyHex);
    expect(offlineVerify.valid).toBe(true);
    expect(offlineVerify.payload?.lic).toBe(licenseKey);
  });

  it('P0 #1 & P1 #7: real SQLite AUTOINCREMENT concurrent issuance, case-insensitive uniqueness, non-cascading updates, and trigger-enforced atomic seat limits', async () => {
    const { d1, rawDb } = createRealSqliteD1();
    const d1Store = new D1LicenseStore(d1);
    const engine = new KeyDockLicenseEngine(d1Store);

    // 1. Concurrent issuance burst (10 licenses in parallel) -> 10 unique AUTOINCREMENT IDs, zero overwrites!
    const issuedList = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        engine.issueLicense({
          customerEmail: `user${idx}@concurrent.dev`,
          customerName: `User ${idx}`,
          productName: 'DeskFlow Pro',
          variantName: 'Pro',
          activationLimit: 2,
          provider: 'stripe',
          externalOrderId: `pi_conc_${idx}`,
        }),
      ),
    );
    const uniqueIds = new Set(issuedList.map((r) => r.id));
    const uniqueKeys = new Set(issuedList.map((r) => r.key.toUpperCase()));
    expect(uniqueIds.size).toBe(10);
    expect(uniqueKeys.size).toBe(10);
    expect(await d1Store.listLicenses()).toHaveLength(10);

    // 2. Case-insensitive unique key constraint blocks duplicate key regardless of casing
    const primary = issuedList[0];
    await expect(
      engine.issueLicense({
        key: primary.key.toLowerCase(),
        customerEmail: 'dup@evil.dev',
        customerName: 'Dup',
        productName: 'DeskFlow',
        variantName: 'Pro',
      }),
    ).rejects.toThrow(/UNIQUE/i);

    // 3. Atomic SQLite trigger-maintained seat count under concurrent activation burst
    const attempts = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        engine.activate({
          license_key: primary.key.toLowerCase(),
          instance_name: `mac-${idx}`,
        }),
      ),
    );
    const okActs = attempts.filter((r) => r.status === 200 && r.body.activated);
    const rejectedActs = attempts.filter((r) => r.status === 400 && !r.body.activated);
    expect(okActs).toHaveLength(2);
    expect(rejectedActs).toHaveLength(6);

    // Verify exact DB consistency: licenses.activation_usage === COUNT(license_instances) === 2
    const dbLicense = rawDb
      .prepare('SELECT id, activation_usage, status FROM licenses WHERE key = ? COLLATE NOCASE')
      .get(primary.key) as { id: number; activation_usage: number; status: string };
    const dbInstCount = rawDb
      .prepare('SELECT COUNT(*) AS cnt FROM license_instances WHERE license_key_id = ?')
      .get(dbLicense.id) as { cnt: number };
    expect(dbLicense.activation_usage).toBe(2);
    expect(dbInstCount.cnt).toBe(2);
    expect(dbLicense.status).toBe('active');

    // 4. Direct raw SQL insert past activation_limit MUST be aborted by trg_instances_before_insert
    expect(() =>
      rawDb
        .prepare(
          'INSERT INTO license_instances (id, license_key_id, license_key, name, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('direct-bypass-inst', primary.id, primary.key, 'Rogue Device', '2026-12-31T12:00:00Z'),
    ).toThrow(/activation_limit_reached/);

    // 5. Updating license metadata (e.g. renewal / subscription link) MUST NOT cascade-delete instances!
    const refreshedBeforeUpdate = (await d1Store.getLicenseByKey(primary.key))!;
    const afterUpdate = await d1Store.updateLicense({
      ...refreshedBeforeUpdate,
      expires_at: '2028-01-01T00:00:00.000Z',
      external_subscription_id: 'stripe:sub_linked_01',
    });
    expect(afterUpdate.instances).toHaveLength(2);
    expect(afterUpdate.activation_usage).toBe(2);

    // 6. Deactivate both seats -> trigger atomically drops activation_usage to 0 and status to inactive
    for (const act of okActs) {
      const dRes = await engine.deactivate({
        license_key: primary.key,
        instance_id: act.body.instance!.id,
      });
      expect(dRes.status).toBe(200);
    }
    const dbAfterDeact = rawDb
      .prepare('SELECT activation_usage, status FROM licenses WHERE id = ?')
      .get(primary.id) as { activation_usage: number; status: string };
    const dbCountAfterDeact = rawDb
      .prepare('SELECT COUNT(*) AS cnt FROM license_instances WHERE license_key_id = ?')
      .get(primary.id) as { cnt: number };
    expect(dbAfterDeact.activation_usage).toBe(0);
    expect(dbCountAfterDeact.cnt).toBe(0);
    expect(dbAfterDeact.status).toBe('inactive');

    // 7. Revoke -> validate returns HTTP 400
    await d1Store.revokeLicense(primary.key, 'Chargeback', {
      orderStatus: 'refunded',
      refundedAt: '2026-12-31T13:00:00Z',
    });
    const vRes = await engine.validate({ license_key: primary.key });
    expect(vRes.status).toBe(400);
    expect(vRes.body.valid).toBe(false);
    expect(vRes.body.license_key?.status).toBe('disabled');
  });

  it('P1 #16: packs D1 bulkImportLicenses into <=50-record DB.batch() chunks, stays idempotent on re-import, and enforces 250-record HTTP chunk limit', async () => {
    const { d1, rawDb, stats } = createRealSqliteD1();
    const env: WorkerEnv = {
      DB: d1,
      KEYDOCK_ADMIN_KEY: 'adm_batch_test',
    };

    const makeSeedRecord = (idx: number): LicenseRecord => ({
      id: 5000 + idx,
      key: `KD-BULK-${String(idx).padStart(4, '0')}-AAAA`,
      status: 'active',
      activation_limit: 2,
      activation_usage: 2,
      created_at: '2026-06-01T00:00:00.000Z',
      expires_at: null,
      meta: {
        store_id: 1001,
        order_id: 10000 + idx,
        order_item_id: 20000 + idx,
        product_id: 501,
        product_name: 'DeskFlow Pro',
        variant_id: null,
        variant_name: 'Pro',
        customer_id: 30000 + idx,
        customer_name: `Bulk User ${idx}`,
        customer_email: `bulk${idx}@example.com`,
      },
      instances: [
        {
          id: `00000000-0000-4000-8000-${String(idx * 2 + 1).padStart(12, '0')}`,
          license_key_id: 5000 + idx,
          name: 'Mac-1',
          created_at: '2026-06-02T00:00:00.000Z',
        },
        {
          id: `00000000-0000-4000-8000-${String(idx * 2 + 2).padStart(12, '0')}`,
          license_key_id: 5000 + idx,
          name: 'Mac-2',
          created_at: '2026-06-03T00:00:00.000Z',
        },
      ],
      provider: 'lemon_squeezy',
      external_order_id: `lemon_squeezy:ls_ord_${idx}`,
      external_subscription_id: null,
      payment_method: 'card',
      billing_type: 'one_time',
      disabled_reason: null,
    });

    // 1. Exceeding 250 licenses per HTTP request MUST be rejected with HTTP 413 + chunking guidance
    const oversized = Array.from({ length: MAX_ADMIN_IMPORT_CHUNK_SIZE + 1 }, (_, i) =>
      makeSeedRecord(i),
    );
    const overRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/admin/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.KEYDOCK_ADMIN_KEY}`,
        },
        body: JSON.stringify({ licenses: oversized }),
      }),
      env,
    );
    expect(overRes.status).toBe(413);
    const overBody = (await overRes.json()) as { max_chunk_size: number; received: number };
    expect(overBody.max_chunk_size).toBe(250);
    expect(overBody.received).toBe(251);

    // 2. Valid 120-record chunk executes in exactly ceil(120/50) = 3 DB.batch() calls
    const batch120 = Array.from({ length: 120 }, (_, i) => makeSeedRecord(i));
    const okRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/admin/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.KEYDOCK_ADMIN_KEY}`,
        },
        body: JSON.stringify({ licenses: batch120, offset: 0, total: 240 }),
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      imported: number;
      batches: number;
      batch_size: number;
      next_offset: number;
      has_more: boolean;
    };
    expect(okBody.ok).toBe(true);
    expect(okBody.imported).toBe(120);
    expect(okBody.batches).toBe(Math.ceil(120 / D1_IMPORT_BATCH_SIZE));
    expect(stats.batchCalls).toBe(3);
    expect(okBody.next_offset).toBe(120);
    expect(okBody.has_more).toBe(true);

    // Verify trigger accuracy across all 120 full (2/2) imported licenses
    const mismatchRow = rawDb
      .prepare(
        `SELECT COUNT(*) AS mismatches FROM licenses l
         WHERE l.activation_usage != (SELECT COUNT(*) FROM license_instances li WHERE li.license_key_id = l.id)`,
      )
      .get() as { mismatches: number };
    expect(mismatchRow.mismatches).toBe(0);

    // 3. Re-importing the exact same 120 full (2/2) licenses MUST succeed idempotently with zero double-counting!
    const reimportRes = await handleKeyDockRequest(
      new Request('https://licenses.example.com/v1/admin/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.KEYDOCK_ADMIN_KEY}`,
        },
        body: JSON.stringify({ licenses: batch120 }),
      }),
      env,
    );
    expect(reimportRes.status).toBe(200);
    const totalInstances = rawDb
      .prepare('SELECT COUNT(*) AS cnt FROM license_instances')
      .get() as { cnt: number };
    expect(totalInstances.cnt).toBe(240);
  });

  it('P1 #8 & P1 #9 on real SQLite D1: atomic webhook claim, terminal refund immunity, provider namespace isolation, and generated D1 migration SQL execution', async () => {
    const { d1, rawDb } = createRealSqliteD1();
    const d1Store = new D1LicenseStore(d1);
    const engine = new KeyDockLicenseEngine(d1Store);

    const baseEvt: NormalizedWebhookEvent = {
      provider: 'stripe',
      eventId: 'evt_d1_race_1',
      rawEventType: 'checkout.session.completed',
      type: 'order_paid',
      occurredAt: '2026-12-31T12:00:00Z',
      customerEmail: 'd1@test.dev',
      customerName: 'D1 User',
      productName: 'DeskFlow',
      variantName: 'Pro',
      externalOrderId: 'pi_d1_100',
      externalSubscriptionId: null,
      amountCents: 4900,
      currency: 'USD',
      activationLimit: 3,
      billingType: 'one_time',
      paymentMethod: 'card',
      expiresAt: null,
    };

    // Concurrent duplicate webhook deliveries on real SQLite -> exactly 1 issued, 5 duplicate_ignored
    const raceLogs = await Promise.all(Array.from({ length: 6 }, () => engine.applyWebhookEvent(baseEvt)));
    expect(raceLogs.filter((l) => l.actionTaken === 'issued')).toHaveLength(1);
    expect(raceLogs.filter((l) => l.actionTaken === 'duplicate_ignored')).toHaveLength(5);
    const d1Key = raceLogs.find((l) => l.actionTaken === 'issued')!.licenseKey!;

    // Refund -> terminal state persisted in SQLite; late order_paid cannot resurrect
    const refLog = await engine.applyWebhookEvent({
      ...baseEvt,
      eventId: 'evt_d1_refund_1',
      rawEventType: 'charge.refunded',
      type: 'refunded',
    });
    expect(refLog.actionTaken).toBe('revoked');

    const lateLog = await engine.applyWebhookEvent({
      ...baseEvt,
      eventId: 'evt_d1_late_paid_2',
      rawEventType: 'invoice.paid',
      type: 'order_paid',
    });
    expect(lateLog.actionTaken).toBe('refunded_terminal_ignored');
    expect((await d1Store.getLicenseByKey(d1Key))?.status).toBe('disabled');

    // Execute generated D1 migration SQL verbatim against real SQLite!
    const csv = `key,status,disabled,activation_limit,instances_count,customer_email,instance_ids,instance_names
"SQL-MIG-001",active,false,3,2,"mig@dev.io","f90ec370-fd83-46a5-8bbd-44a241e78665|a41bc821-77e1-4920-90a2-19c8e12f4412","Mac1|Mac2"`;
    const report = parseAndAuditLemonSqueezyExport(csv, '2026-12-31T12:00:00Z');
    const migrationSql = generateD1MigrationSql(report.items.map((i) => i.record));
    rawDb.exec(migrationSql);
    // Re-running generated SQL must also be idempotent!
    rawDb.exec(migrationSql);

    const migRec = await d1Store.getLicenseByKey('sql-mig-001');
    expect(migRec?.activation_usage).toBe(2);
    expect(migRec?.instances).toHaveLength(2);
  });

  it('P1 #17 & P1 #18: README Wrangler commands consistently pass --config worker/wrangler.toml and accurately distinguish Workers vs D1 free limits', () => {
    const wranglerLines = README_MD.split('\n').filter((line) =>
      /\bnpx\s+wrangler\s+(d1|secret|deploy)\b/.test(line),
    );
    expect(wranglerLines.length).toBeGreaterThanOrEqual(8);
    for (const line of wranglerLines) {
      expect(line).toContain('--config worker/wrangler.toml');
    }

    expect(README_MD).toContain('100,000 requests/day');
    expect(README_MD).toContain('5M row reads/day');
    expect(README_MD).toContain('100,000 row writes/day');
    expect(README_MD).not.toMatch(/100,000\s+(free\s+)?activations\/day/i);

    // Keep InMemoryLicenseStore smoke-tested with handleKeyDockRequest too
    const memStore = new InMemoryLicenseStore();
    expect(memStore).toBeDefined();
  });

  it('R2 P1-01, P1-02 & P1-03 on real SQLite D1: unique external_order_id concurrency, refund-safe updateLicense, and crash/60s stale webhook lock recovery', async () => {
    const { d1, rawDb } = createRealSqliteD1();
    const d1Store = new D1LicenseStore(d1);
    let nowIso = '2026-12-31T12:00:00.000Z';
    const engine = new KeyDockLicenseEngine(d1Store, { now: () => new Date(nowIso) });

    // P1-01: Two concurrent webhooks with DIFFERENT eventIds for the SAME external_order_id
    // MUST result in strictly 1 license key (no duplicate issuance), merging subscription enrichment.
    const orderEvt1: NormalizedWebhookEvent = {
      provider: 'paddle',
      eventId: 'evt_p1_01_a',
      rawEventType: 'transaction.paid',
      type: 'order_paid',
      occurredAt: '2026-12-31T12:00:00.000Z',
      customerEmail: 'race@order.dev',
      customerName: 'Race Buyer',
      productName: 'DeskFlow Pro',
      variantName: 'Pro',
      externalOrderId: 'txn_same_order_1',
      externalSubscriptionId: null,
      amountCents: 4900,
      currency: 'USD',
      activationLimit: 5,
      billingType: 'one_time',
      paymentMethod: 'card',
      expiresAt: null,
    };
    const orderEvt2: NormalizedWebhookEvent = {
      ...orderEvt1,
      eventId: 'evt_p1_01_b',
      rawEventType: 'transaction.completed',
      externalSubscriptionId: 'sub_same_order_1',
      expiresAt: '2027-01-31T12:00:00.000Z',
    };

    const [logA, logB] = await Promise.all([
      engine.applyWebhookEvent(orderEvt1),
      engine.applyWebhookEvent(orderEvt2),
    ]);
    expect(logA.licenseKey).toBeTruthy();
    expect(logB.licenseKey).toBe(logA.licenseKey);
    expect(await d1Store.listLicenses()).toHaveLength(1);
    const singleLicense = (await d1Store.getLicenseByKey(logA.licenseKey!))!;
    expect(singleLicense.external_subscription_id).toBe('paddle:sub_same_order_1');
    expect(singleLicense.activation_limit).toBe(5);

    // Direct createLicense collision on the same external_order_id also returns existing record idempotently
    const directDup = await d1Store.createLicense({
      key: 'KD-NEVER-ISSUED-SECOND',
      status: 'inactive',
      activation_limit: 3,
      activation_usage: 0,
      created_at: nowIso,
      expires_at: null,
      meta: singleLicense.meta,
      instances: [],
      provider: 'paddle',
      external_order_id: 'txn_same_order_1',
      external_subscription_id: null,
      payment_method: 'card',
      billing_type: 'one_time',
      disabled_reason: null,
      order_status: 'paid',
      revoked_by_refund_at: null,
    });
    expect(directDup.key).toBe(singleLicense.key);
    expect(await d1Store.listLicenses()).toHaveLength(1);

    // P1-02: Non-admin updateLicense MUST NEVER overwrite terminal 'refunded' state back to active
    const stalePaidSnapshot = (await d1Store.getLicenseByKey(singleLicense.key))!;
    await d1Store.revokeLicense(singleLicense.key, 'Full refund', {
      orderStatus: 'refunded',
      refundedAt: '2026-12-31T12:05:00.000Z',
    });

    const afterRaceUpdate = await d1Store.updateLicense({
      ...stalePaidSnapshot,
      status: 'active',
      order_status: 'paid',
      disabled_reason: null,
    });
    expect(afterRaceUpdate.status).toBe('disabled');
    expect(afterRaceUpdate.order_status).toBe('refunded');

    // P1-03a: Exception during webhook processing releases 'processing' lock immediately so retry succeeds
    const flakyStore = new D1LicenseStore(d1);
    let failOnce = true;
    const origCreate = flakyStore.createLicense.bind(flakyStore);
    flakyStore.createLicense = async (input) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('Transient D1 write failure');
      }
      return origCreate(input);
    };
    const flakyEngine = new KeyDockLicenseEngine(flakyStore, { now: () => new Date(nowIso) });
    const retryEvt: NormalizedWebhookEvent = {
      ...orderEvt1,
      eventId: 'evt_p1_03_crash',
      externalOrderId: 'txn_crash_retry_1',
    };
    await expect(flakyEngine.applyWebhookEvent(retryEvt)).rejects.toThrow('Transient D1 write failure');
    const recoveredLog = await flakyEngine.applyWebhookEvent(retryEvt);
    expect(recoveredLog.actionTaken).toBe('issued');
    expect(recoveredLog.licenseKey).toBeTruthy();

    // P1-03b: Worker isolate crash leaving a 'processing' row blocks retries within 60s,
    // then allows stale lock takeover after >60s (and never reprocesses once finalized)
    rawDb
      .prepare(
        `INSERT INTO webhook_events (provider, event_id, raw_event_type, normalized_type, action_taken, license_key, processed_at)
         VALUES ('stripe', 'evt_p1_03_stale', 'checkout.session.completed', 'order_paid', 'processing', NULL, '2026-12-31T12:00:00.000Z')`,
      )
      .run();

    const staleEvt: NormalizedWebhookEvent = {
      ...orderEvt1,
      provider: 'stripe',
      eventId: 'evt_p1_03_stale',
      rawEventType: 'checkout.session.completed',
      externalOrderId: 'pi_stale_lock_1',
      externalSubscriptionId: null,
    };

    // +30s: lock is still fresh -> duplicate_ignored
    nowIso = '2026-12-31T12:00:30.000Z';
    const freshLockLog = await engine.applyWebhookEvent(staleEvt);
    expect(freshLockLog.actionTaken).toBe('duplicate_ignored');

    // +61s: lock expired (>60s) -> taken over and processed cleanly!
    nowIso = '2026-12-31T12:01:01.000Z';
    const takeoverLog = await engine.applyWebhookEvent(staleEvt);
    expect(takeoverLog.actionTaken).toBe('issued');
    expect(takeoverLog.licenseKey).toBeTruthy();

    // +180s: finalized event is NEVER reprocessed
    nowIso = '2026-12-31T12:03:00.000Z';
    const afterFinalLog = await engine.applyWebhookEvent(staleEvt);
    expect(afterFinalLog.actionTaken).toBe('duplicate_ignored');
  });

  it('R2 P1-09 & P1-10 on real SQLite D1: partial-UUID backfill without limit error and refunded license immunity against old Seed re-import', async () => {
    const { d1, rawDb } = createRealSqliteD1();
    const d1Store = new D1LicenseStore(d1);
    const engine = new KeyDockLicenseEngine(d1Store);

    const uuid1 = '11111111-1111-4111-8111-111111111111';
    const uuid2 = '22222222-2222-4222-8222-222222222222';
    const baseRecord: LicenseRecord = {
      id: 9001,
      key: 'KD-PARTIAL-UUID-2027',
      status: 'active',
      activation_limit: 2,
      activation_usage: 2,
      created_at: '2026-06-01T00:00:00.000Z',
      expires_at: null,
      meta: {
        store_id: 1001,
        order_id: 9001,
        order_item_id: 19001,
        product_id: 501,
        product_name: 'DeskFlow Pro',
        variant_id: null,
        variant_name: 'Pro · 2 Macs',
        customer_id: 29001,
        customer_name: 'Partial User',
        customer_email: 'partial@dev.io',
      },
      instances: [
        { id: uuid1, license_key_id: 9001, name: 'Mac-1', created_at: '2026-06-02T00:00:00.000Z' },
      ],
      provider: 'lemon_squeezy',
      external_order_id: 'lemon_squeezy:ls_ord_9001',
      external_subscription_id: null,
      payment_method: 'card',
      billing_type: 'one_time',
      disabled_reason: null,
      order_status: 'paid',
      revoked_by_refund_at: null,
    };

    // P1-09a: First import with 2/2 seats and only 1 real UUID preserves exact usage = 2 (does NOT drop to 1 or inflate to 3)
    await d1Store.bulkImportLicenses([baseRecord]);
    let loaded = (await d1Store.getLicenseByKey(baseRecord.key))!;
    expect(loaded.activation_usage).toBe(2);
    expect(loaded.instances).toHaveLength(1);

    // Re-importing the exact same partial record stays usage = 2, instances = 1 without error
    await d1Store.bulkImportLicenses([baseRecord]);
    loaded = (await d1Store.getLicenseByKey(baseRecord.key))!;
    expect(loaded.activation_usage).toBe(2);
    expect(loaded.instances).toHaveLength(1);

    // P1-09b: Backfilling the 2nd real UUID onto the full (2/2) license MUST succeed without activation_limit_reached abort!
    await d1Store.bulkImportLicenses([
      {
        ...baseRecord,
        instances: [
          ...baseRecord.instances,
          { id: uuid2, license_key_id: 9001, name: 'Mac-2', created_at: '2026-06-03T00:00:00.000Z' },
        ],
      },
    ]);
    loaded = (await d1Store.getLicenseByKey(baseRecord.key))!;
    expect(loaded.activation_usage).toBe(2);
    expect(loaded.instances).toHaveLength(2);

    // P1-09c: Also verify 0-UUID (2/2) -> 2-UUID backfill via generated D1 SQL!
    const zeroUuidCsv = `key,status,disabled,activation_limit,instances_count,customer_email,instance_ids
"KD-SQL-BACKFILL",active,false,2,2,"bf@dev.io",""`;
    const fullUuidCsv = `key,status,disabled,activation_limit,instances_count,customer_email,instance_ids,instance_names
"KD-SQL-BACKFILL",active,false,2,2,"bf@dev.io","33333333-3333-4333-8333-333333333333|44444444-4444-4444-8444-444444444444","MacA|MacB"`;
    rawDb.exec(generateD1MigrationSql(parseAndAuditLemonSqueezyExport(zeroUuidCsv).items.map((i) => i.record)));
    expect((await d1Store.getLicenseByKey('KD-SQL-BACKFILL'))?.activation_usage).toBe(2);
    expect((await d1Store.getLicenseByKey('KD-SQL-BACKFILL'))?.instances).toHaveLength(0);
    rawDb.exec(generateD1MigrationSql(parseAndAuditLemonSqueezyExport(fullUuidCsv).items.map((i) => i.record)));
    const backfilled = (await d1Store.getLicenseByKey('KD-SQL-BACKFILL'))!;
    expect(backfilled.activation_usage).toBe(2);
    expect(backfilled.instances).toHaveLength(2);

    // P1-10: Refund the license, then re-import the old active Seed (both bulkImportLicenses & D1 SQL)
    // -> status MUST stay 'disabled' and order_status MUST stay 'refunded'!
    await d1Store.revokeLicense(baseRecord.key, 'Refunded after cutover', {
      orderStatus: 'refunded',
      refundedAt: '2026-12-31T13:00:00.000Z',
    });

    await d1Store.bulkImportLicenses([baseRecord]);
    let afterSeedReimport = (await d1Store.getLicenseByKey(baseRecord.key))!;
    expect(afterSeedReimport.status).toBe('disabled');
    expect(afterSeedReimport.order_status).toBe('refunded');

    rawDb.exec(generateD1MigrationSql([baseRecord]));
    afterSeedReimport = (await d1Store.getLicenseByKey(baseRecord.key))!;
    expect(afterSeedReimport.status).toBe('disabled');
    expect(afterSeedReimport.order_status).toBe('refunded');

    // Even if DB status is corrupted to 'active' while order_status = 'refunded',
    // validate and activate MUST both explicitly reject with HTTP 400!
    rawDb
      .prepare("UPDATE licenses SET status = 'active' WHERE key = ? COLLATE NOCASE")
      .run(baseRecord.key);
    const valRef = await engine.validate({ license_key: baseRecord.key });
    expect(valRef.status).toBe(400);
    expect(valRef.body.valid).toBe(false);

    const actRef = await engine.activate({
      license_key: baseRecord.key,
      instance_name: 'Blocked-Mac',
    });
    expect(actRef.status).toBe(400);
    expect(actRef.body.activated).toBe(false);
  });

  it('R2 P1-05, P1-06 & P1-08 on real SQLite D1: subscription_canceled tombstone SQL, plan seat sync, and Afdian repurchase SQL ordering', async () => {
    const { d1 } = createRealSqliteD1();
    const d1Store = new D1LicenseStore(d1);
    const engine = new KeyDockLicenseEngine(d1Store);

    // P1-05 + P1-06 on real SQLite: subscription upgrade updates activation_limit, then cancel blocks stale payment
    const subInit = await engine.applyWebhookEvent({
      provider: 'creem',
      eventId: 'evt_d1_sub_1',
      rawEventType: 'checkout.completed',
      type: 'order_paid',
      occurredAt: '2026-12-01T10:00:00.000Z',
      customerEmail: 'sub@d1.dev',
      customerName: 'Sub D1',
      productName: 'DeskFlow',
      variantName: 'Indie',
      externalOrderId: 'ord_d1_sub_1',
      externalSubscriptionId: 'sub_d1_1',
      amountCents: 1900,
      currency: 'USD',
      activationLimit: 2,
      billingType: 'subscription',
      paymentMethod: 'card',
      expiresAt: '2027-01-01T10:00:00.000Z',
    });
    await engine.applyWebhookEvent({
      provider: 'creem',
      eventId: 'evt_d1_sub_2_up',
      rawEventType: 'subscription.paid',
      type: 'order_paid',
      occurredAt: '2026-12-10T10:00:00.000Z',
      customerEmail: 'sub@d1.dev',
      customerName: 'Sub D1',
      productName: 'DeskFlow',
      variantName: 'Team',
      externalOrderId: 'ord_d1_sub_2',
      externalSubscriptionId: 'sub_d1_1',
      amountCents: 4900,
      currency: 'USD',
      activationLimit: 8,
      billingType: 'subscription',
      paymentMethod: 'card',
      expiresAt: '2027-02-01T10:00:00.000Z',
    });
    expect((await d1Store.getLicenseByKey(subInit.licenseKey!))?.activation_limit).toBe(8);

    await engine.applyWebhookEvent({
      provider: 'creem',
      eventId: 'evt_d1_sub_cancel',
      rawEventType: 'subscription.canceled',
      type: 'subscription_canceled',
      occurredAt: '2026-12-20T10:00:00.000Z',
      customerEmail: 'sub@d1.dev',
      customerName: 'Sub D1',
      productName: 'DeskFlow',
      variantName: 'Team',
      externalOrderId: null,
      externalSubscriptionId: 'sub_d1_1',
      amountCents: 0,
      currency: 'USD',
      billingType: 'subscription',
      paymentMethod: 'card',
      expiresAt: null,
    });

    const staleD1Paid = await engine.applyWebhookEvent({
      provider: 'creem',
      eventId: 'evt_d1_sub_stale',
      rawEventType: 'subscription.paid',
      type: 'order_paid',
      occurredAt: '2026-12-19T10:00:00.000Z',
      customerEmail: 'sub@d1.dev',
      customerName: 'Sub D1',
      productName: 'DeskFlow',
      variantName: 'Team',
      externalOrderId: 'ord_d1_sub_stale',
      externalSubscriptionId: 'sub_d1_1',
      amountCents: 4900,
      currency: 'USD',
      activationLimit: 8,
      billingType: 'subscription',
      paymentMethod: 'card',
      expiresAt: '2027-03-01T10:00:00.000Z',
    });
    expect(staleD1Paid.actionTaken).toBe('canceled_order_ignored');
    expect((await d1Store.getLicenseByKey(subInit.licenseKey!))?.status).toBe('disabled');

    // P1-08 on real SQLite: Afdian refund -> new order issues fresh key -> renewal hits new key
    const afdD1Base: NormalizedWebhookEvent = {
      provider: 'afdian',
      eventId: 'evt_d1_afd_1',
      rawEventType: 'afdian.order.paid',
      type: 'order_paid',
      occurredAt: '2026-12-20T10:00:00.000Z',
      customerEmail: 'd1@afd.cn',
      customerName: 'D1 Sponsor',
      productName: 'DeskFlow',
      variantName: '1-Month',
      externalOrderId: 'd1_afd_trade_1',
      externalSubscriptionId: 'u_d1:plan_1',
      amountCents: 2900,
      currency: 'CNY',
      activationLimit: 3,
      billingType: 'subscription',
      paymentMethod: 'alipay',
      expiresAt: '2027-01-20T10:00:00.000Z',
    };
    const k1 = (await engine.applyWebhookEvent(afdD1Base)).licenseKey!;
    await engine.applyWebhookEvent({
      ...afdD1Base,
      eventId: 'evt_d1_afd_ref_1',
      rawEventType: 'afdian.order.refunded',
      type: 'refunded',
    });
    const k2Log = await engine.applyWebhookEvent({
      ...afdD1Base,
      eventId: 'evt_d1_afd_2',
      externalOrderId: 'd1_afd_trade_2',
    });
    expect(k2Log.actionTaken).toBe('issued');
    expect(k2Log.licenseKey).not.toBe(k1);
    const k3Renew = await engine.applyWebhookEvent({
      ...afdD1Base,
      eventId: 'evt_d1_afd_3',
      externalOrderId: 'd1_afd_trade_3',
      expiresAt: '2027-02-20T10:00:00.000Z',
    });
    expect(k3Renew.actionTaken).toBe('reactivated');
    expect(k3Renew.licenseKey).toBe(k2Log.licenseKey);
  });
});

describe('Stale migration imports preserve local licensing lifecycle', () => {
  it.each(['generated SQL', 'D1 bulk', 'memory bulk'] as const)('%s cannot undo subscription cancellation, but a newer payment can', async (route) => {
    const { d1, rawDb } = createRealSqliteD1();
    const store = route === 'memory bulk' ? new InMemoryLicenseStore([]) : new D1LicenseStore(d1);
    const engine = new KeyDockLicenseEngine(store, { now: () => new Date('2027-01-02T00:00:00Z') });
    const base: NormalizedWebhookEvent = {
      provider: 'creem', eventId: 'synthetic-import-purchase', rawEventType: 'checkout.completed',
      type: 'order_paid', occurredAt: '2026-12-01T10:00:00Z',
      customerEmail: 'synthetic@example.test', customerName: 'Synthetic', productName: 'Fixture', variantName: 'Trial',
      externalOrderId: 'synthetic-import-order', externalSubscriptionId: 'synthetic-import-sub',
      amountCents: 1900, currency: 'USD', activationLimit: 3, billingType: 'subscription', paymentMethod: 'card',
      expiresAt: '2027-02-01T00:00:00Z',
    };
    const first = await engine.applyWebhookEvent(base);
    expect(first.actionTaken).toBe('issued');
    const key = first.licenseKey!;
    expect((await engine.activate({ license_key: key, instance_name: 'Synthetic device' })).status).toBe(200);
    const before = (await store.getLicenseByKey(key))!;
    const cancel = await engine.applyWebhookEvent({
      ...base, eventId: 'synthetic-import-cancel', type: 'subscription_canceled',
      rawEventType: 'subscription.canceled', occurredAt: '2026-12-20T00:00:00Z',
      externalOrderId: null, expiresAt: null,
    });
    expect(cancel.actionTaken).toBe('revoked');
    const canceled = (await store.getLicenseByKey(key))!;
    expect(canceled.status).toBe('disabled');
    expect(canceled.order_status).toBe('canceled');
    expect((await engine.validate({ license_key: key })).status).toBe(400);
    const stalePayment = await engine.applyWebhookEvent({
      ...base, eventId: 'synthetic-import-stale-payment', rawEventType: 'subscription.paid',
      occurredAt: '2026-12-19T00:00:00Z',
    });
    expect(stalePayment.actionTaken).toBe('canceled_order_ignored');

    const importRecords = async (records: LicenseRecord[]) => {
      if (route === 'generated SQL') rawDb.exec(generateD1MigrationSql(records));
      else await store.bulkImportLicenses(records);
    };
    // A stale import does not carry trustworthy lifecycle chronology.
    const stale: LicenseRecord = { ...before, provider: 'lemon_squeezy', payment_method: 'paypal', billing_type: 'one_time', external_order_id: 'lemon_squeezy:stale-order-ref', external_subscription_id: 'lemon_squeezy:stale-sub-ref', meta: { ...before.meta, order_id: 9991, order_item_id: 9992 } };
    for (let i = 0; i < 2; i += 1) {
      await importRecords([stale]);
      const after = (await store.getLicenseByKey(key))!;
      expect(after.status).toBe('disabled');
      expect(after.order_status).toBe('canceled');
      expect(after.disabled_reason).toBe(canceled.disabled_reason);
      expect(after.external_order_id).toBe(canceled.external_order_id);
      expect(after.external_subscription_id).toBe(canceled.external_subscription_id);
      expect(after.provider).toBe(canceled.provider);
      expect(after.payment_method).toBe(canceled.payment_method);
      expect(after.billing_type).toBe(canceled.billing_type);
      expect(after.meta.order_id).toBe(canceled.meta.order_id);
      expect(after.meta.order_item_id).toBe(canceled.meta.order_item_id);
      expect(after.activation_usage).toBe(before.activation_usage);
      expect(after.instances.map((x) => x.id)).toEqual(before.instances.map((x) => x.id));
      expect(await store.getSubscriptionCanceledAt({ provider: 'creem', subscriptionId: 'synthetic-import-sub' })).toBe('2026-12-20T00:00:00.000Z');
      expect((await engine.validate({ license_key: key })).status).toBe(400);
      expect((await engine.activate({ license_key: key, instance_name: 'Blocked' })).status).toBe(400);
    }
    // Verified newer payment follows existing lifecycle rules, not the import guard.
    const renewed = await engine.applyWebhookEvent({
      ...base, eventId: 'synthetic-import-newer-payment', rawEventType: 'subscription.paid',
      occurredAt: '2026-12-21T00:00:00Z', externalOrderId: 'synthetic-import-new-order',
      expiresAt: '2027-03-01T00:00:00Z',
    });
    expect(renewed.actionTaken).toBe('reactivated');
    expect((await engine.validate({ license_key: key })).status).toBe(200);
    const active = (await store.getLicenseByKey(key))!;
    const oldSnapshot = { ...before, activation_limit: 1, activation_usage: 9,
      expires_at: '2027-01-01T00:00:00Z', instances: [
        ...before.instances, { id: '11111111-1111-4111-8111-111111111111', license_key_id: before.id,
          name: 'Old device', created_at: before.created_at }
      ] };
    // Both active and explicit refund snapshots lack authority to alter a key
    // managed by a successfully applied verified payment, including old refs.
    await importRecords([oldSnapshot]);
    await importRecords([{ ...oldSnapshot, status: 'disabled', order_status: 'refunded',
      revoked_by_refund_at: '2026-12-25T00:00:00Z' }]);
    expect(await store.getLicenseByKey(key)).toEqual(active);
    expect((await engine.validate({ license_key: key })).status).toBe(200);
    // A genuine later verified refund for the current order must still work.
    const verifiedRefund = await engine.applyWebhookEvent({ ...base,
      eventId: 'synthetic-current-refund', type: 'refunded', occurredAt: '2026-12-22T00:00:00Z',
      externalOrderId: 'synthetic-import-new-order', rawEventType: 'refund.created' });
    expect(verifiedRefund.actionTaken).toBe('revoked');
    expect((await store.getLicenseByKey(key))?.order_status).toBe('refunded');
    expect((await engine.validate({ license_key: key })).status).toBe(400);

  });

  it.each(['generated SQL', 'D1 bulk', 'memory bulk'] as const)('%s preserves a disabled paid record and allows explicit incoming refund', async (route) => {
    const { d1, rawDb } = createRealSqliteD1();
    const store = route === 'memory bulk' ? new InMemoryLicenseStore([]) : new D1LicenseStore(d1);
    const engine = new KeyDockLicenseEngine(store, { now: () => new Date('2027-01-02T00:00:00Z') });
    const [record] = parseAndAuditLemonSqueezyExport('key,status,activation_limit,instances_count,customer_email\nSYNTHETIC-DISABLED,active,3,0,synthetic@example.test').items.map((i) => i.record);
    const importRecords = async (records: LicenseRecord[]) => {
      if (route === 'generated SQL') rawDb.exec(generateD1MigrationSql(records));
      else await store.bulkImportLicenses(records);
    };
    await importRecords([record]);
    const activeOriginal = (await store.getLicenseByKey(record.key))!;
    await importRecords([{ ...activeOriginal, activation_limit: 5, expires_at: '2027-04-01T00:00:00Z' }]);
    const active = (await store.getLicenseByKey(record.key))!;
    expect(active.activation_limit).toBe(5);
    expect(active.expires_at).toBe('2027-04-01T00:00:00Z');
    // Existing disabled does not imply a refund. A typed stored state records the actual reason.
    await store.updateLicense({ ...active, status: 'disabled', order_status: 'paid', disabled_reason: 'Synthetic administrative hold' });
    await importRecords([{ ...active, disabled_reason: null }]);
    const held = (await store.getLicenseByKey(record.key))!;
    expect([held.status, held.order_status, held.disabled_reason]).toEqual(['disabled', 'paid', 'Synthetic administrative hold']);
    expect((await engine.validate({ license_key: record.key })).status).toBe(400);
    const refund = { ...held, status: 'disabled' as const, order_status: 'refunded' as const, disabled_reason: 'Synthetic verified refund', revoked_by_refund_at: '2027-01-02T00:00:00.000Z' };
    await importRecords([refund]);
    await importRecords([active]);
    const returned = (await store.getLicenseByKey(record.key))!;
    expect([returned.status, returned.order_status, returned.disabled_reason, returned.revoked_by_refund_at]).toEqual(['disabled', 'refunded', refund.disabled_reason, refund.revoked_by_refund_at]);
    // Legacy inconsistent row with a refund timestamp is still terminal on re-import.
    await store.updateLicense({ ...returned, status: 'active', order_status: 'paid' }, { allowOverwriteRefunded: true });
    await importRecords([active]);
    const repaired = (await store.getLicenseByKey(record.key))!;
    expect([repaired.status, repaired.order_status, repaired.revoked_by_refund_at]).toEqual(['disabled', 'refunded', refund.revoked_by_refund_at]);
    expect((await engine.validate({ license_key: record.key })).status).toBe(400);

  });
});

describe('Incoming terminal import normalization', () => {
  it.each(['generated SQL', 'D1 bulk', 'memory bulk'] as const)('%s blocks inconsistent refund timestamps immediately on insert and active conflict', async (route) => {
    const { d1, rawDb } = createRealSqliteD1();
    const store = route === 'memory bulk' ? new InMemoryLicenseStore([]) : new D1LicenseStore(d1);
    const engine = new KeyDockLicenseEngine(store, { now: () => new Date('2027-01-02T00:00:00Z') });
    const seed = parseAndAuditLemonSqueezyExport('key,status,activation_limit,payment_method,billing_type\nNEW-REFUND,active,3,card,one_time\nEXISTING-REFUND,active,3,card,one_time').items.map(x => x.record);
    const importRecords = async (records: LicenseRecord[]) => {
      if (route === 'generated SQL') rawDb.exec(generateD1MigrationSql(records));
      else await store.bulkImportLicenses(records);
    };
    await importRecords([seed[1]]);
    expect((await engine.validate({ license_key: seed[1].key })).status).toBe(200);
    await importRecords(seed.map(x => ({ ...x, status: 'active', order_status: 'paid', revoked_by_refund_at: '2026-12-31T00:00:00Z' })));
    for (const record of seed) {
      const actual = (await store.getLicenseByKey(record.key))!;
      expect([actual.status, actual.order_status, actual.revoked_by_refund_at]).toEqual(['disabled', 'refunded', '2026-12-31T00:00:00Z']);
      expect((await engine.validate({ license_key: record.key })).status).toBe(400);
      expect((await engine.activate({ license_key: record.key, instance_name: 'Synthetic blocked' })).status).toBe(400);
    }
  });
});

describe('Snapshot admin import receipts', () => {
  it('reports a skipped webhook-managed row without resetting pagination or blocking ordinary imports', async () => {
    const { d1, rawDb } = createRealSqliteD1();
    const store = new D1LicenseStore(d1);
    const engine = new KeyDockLicenseEngine(store, { now: () => new Date('2027-01-02T00:00:00Z') });
    const event: NormalizedWebhookEvent = {
      provider: 'creem', eventId: 'synthetic-skip-receipt', type: 'order_paid', rawEventType: 'checkout.completed',
      occurredAt: '2026-12-01T00:00:00Z', customerEmail: 'fixture@example.test', customerName: 'Synthetic',
      productName: 'Fixture', variantName: 'Test', externalOrderId: 'current-order', externalSubscriptionId: null,
      amountCents: 1000, currency: 'USD', activationLimit: 3, billingType: 'one_time', paymentMethod: 'card',
      expiresAt: '2027-03-01T00:00:00Z',
    };
    const key = (await engine.applyWebhookEvent(event)).licenseKey!;
    const original = (await store.getLicenseByKey(key))!;
    const ordinary = parseAndAuditLemonSqueezyExport('key,status,activation_limit,order_id,payment_method,billing_type\nORDINARY,active,3,1234,card,one_time').items[0].record;
    await store.bulkImportLicenses([ordinary]);
    // Colliding external order on incoming managed row must not abort ordinary row.
    const stale = { ...original, key: key.toLowerCase(), external_order_id: ordinary.external_order_id,
      provider: ordinary.provider, status: 'disabled', order_status: 'refunded', activation_limit: 9 };
    const response = await handleKeyDockRequest(new Request('https://licenses.example.test/v1/admin/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer synthetic-admin' },
      body: JSON.stringify({ licenses: [stale, { ...ordinary, activation_limit: 6 }], offset: 4, total: 6 }),
    }), { DB: d1, KEYDOCK_ADMIN_KEY: 'synthetic-admin' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ imported: 1, skipped_protected: 1, protected_note: expect.stringContaining('legacy-unknown'), next_offset: 6, has_more: false });
    expect(await store.getLicenseByKey(key)).toEqual(original);
    expect((await store.getLicenseByKey(ordinary.key))?.activation_limit).toBe(6);
    rawDb.exec(generateD1MigrationSql([stale as LicenseRecord]));
    expect(await store.getLicenseByKey(key)).toEqual(original);
  });
});

describe('Persist snapshot protection before payment event finalization', () => {
  for (const route of ['generated SQL', 'D1 bulk', 'memory bulk'] as const) {
    for (const firstKind of ['new key', 'existing imported order', 'existing imported subscription'] as const) {
      it(`${route}: ${firstKind} cannot be overwritten before successful payment log persists`, async () => {
        const { d1, rawDb } = createRealSqliteD1();
        const store = route === 'memory bulk' ? new InMemoryLicenseStore([]) : new D1LicenseStore(d1);
        const engine = new KeyDockLicenseEngine(store, { now: () => new Date('2027-01-02T00:00:00Z') });
        const importRecords = async (records: LicenseRecord[]) => {
          if (route === 'generated SQL') rawDb.exec(generateD1MigrationSql(records));
          else await store.bulkImportLicenses(records);
        };
        const event: NormalizedWebhookEvent = {
          provider: 'creem', eventId: 'synthetic-first-payment', type: 'order_paid', rawEventType: 'checkout.completed',
          occurredAt: '2026-12-31T00:00:00Z', customerEmail: 'fixture@example.test', customerName: 'Synthetic',
          productName: 'Fixture', variantName: 'Test', externalOrderId: 'fresh-order', externalSubscriptionId: 'fresh-sub',
          amountCents: 1000, currency: 'USD', activationLimit: 3, billingType: 'subscription', paymentMethod: 'card',
          expiresAt: '2027-03-01T00:00:00Z',
        };
        if (firstKind !== 'new key') {
          const parsed = parseAndAuditLemonSqueezyExport('key,status,activation_limit,payment_method,billing_type\nPRE-EXISTING,active,8,card,subscription').items[0].record;
          await importRecords([{...parsed, provider: 'creem',
            external_order_id: firstKind === 'existing imported order' ? 'creem:fresh-order' : 'creem:old-order',
            external_subscription_id: firstKind === 'existing imported subscription' ? 'creem:fresh-sub' : null,
            expires_at: '2027-01-02T00:00:00Z' }]);
        }
        const originalFinalize = store.finalizeWebhookEvent.bind(store);
        let observedWindow = false;
        let checkedRecord: LicenseRecord | null = null;
        store.finalizeWebhookEvent = async log => {
          if (log.normalizedType === 'order_paid' && log.licenseKey) {
            const finalized = (await store.listWebhookEvents()).some(x => x.eventId === log.eventId && x.licenseKey === log.licenseKey);
            expect(finalized).toBe(false);
            const committed = (await store.getLicenseByKey(log.licenseKey))!;
            expect(committed.external_order_id).toBe('creem:fresh-order');
            expect(committed.activation_limit).toBe(3);
            expect(committed.expires_at).toBe('2027-03-01T00:00:00Z');
            if (route !== 'memory bulk') {
              expect(rawDb.prepare('SELECT snapshot_protection FROM licenses WHERE key = ?').get(committed.key)?.snapshot_protection).toBe(1);
            }
            const stale: LicenseRecord = { ...committed, key: committed.key.toLowerCase(),
              external_order_id: 'creem:stale-order', external_subscription_id: 'creem:stale-sub',
              activation_limit: 9, activation_usage: 1, expires_at: null, status: 'active',
              instances: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Stale device',
                license_key_id: committed.id, created_at: committed.created_at }] };
            await importRecords([stale]);
            expect(await store.getLicenseByKey(log.licenseKey)).toEqual(committed);
            // Also try a historical explicit refund that does not match current payment proof.
            await importRecords([{...stale, status:'disabled', order_status:'refunded',
              revoked_by_refund_at:'2026-12-01T00:00:00Z'}]);
            // Manual same-order duplicate issuance is not a verified payment and
            // cannot use the createLicense collision-enrichment path to replace
            // a newly protected entitlement.
            const manualDuplicate = await engine.issueLicense({
              customerEmail: 'fixture@example.test', customerName: 'Synthetic', productName:'Fixture',
              variantName:'Test', provider:'creem', externalOrderId:'fresh-order',
              externalSubscriptionId:'stale-manual-sub', expiresAt:'2026-01-01T00:00:00Z',
            });
            expect(manualDuplicate.key).toBe(committed.key);
            checkedRecord = await store.getLicenseByKey(log.licenseKey);
            expect(checkedRecord).toEqual(committed);
            observedWindow = true;
          }
          await originalFinalize(log);
        };
        const accepted = await engine.applyWebhookEvent(event);
        expect(['issued','reactivated','subscription_linked']).toContain(accepted.actionTaken);
        expect(observedWindow).toBe(true);
        expect(checkedRecord).not.toBeNull();
        const refunded = await engine.applyWebhookEvent({ ...event, eventId:'synthetic-current-refund',
          type:'refunded', rawEventType:'refund.created', occurredAt:'2027-01-01T00:00:00Z',
          externalSubscriptionId:null });
        expect(refunded.actionTaken).toBe('revoked');
        expect((await engine.validate({ license_key: accepted.licenseKey! })).status).toBe(400);
      });
    }
  }
});

describe('Legacy native SQLite upgrade for snapshot provenance', () => {
  const oldSchema = readFileSync(new URL('./fixtures/schema-before-snapshot-protection.sql', import.meta.url), 'utf8');
  const upgrade = readFileSync(new URL('../worker/legacy-upgrades/0001_snapshot_protection.sql', import.meta.url), 'utf8');
  it('upgrades the exact old schema without changing records, accepts ordinary LS snapshots, and protects unknown history', async () => {
    expect(createHash('sha256').update(oldSchema).digest('hex')).toBe('dec933aab9be0f82374d637a5d5ebd3bc6065893f4449c58ad0c2b2a86789bd5');
    const { d1, rawDb } = createRealSqliteD1(oldSchema);
    const seed = [
      ['LS-ORDINARY', 'lemon_squeezy', 'lemon_squeezy:10', null],
      ['LS-FOREIGN-REF', 'lemon_squeezy', 'stripe:pi_legacy', null],
      ['MANUAL-UNKNOWN','manual',null,null],
      ['CREEM-UNKNOWN','creem','creem:missing-log','creem:missing-sub'],
      ['CREEM-ACCEPTED','creem','creem:accepted','creem:accepted-sub'],
      ['CREEM-IGNORED','creem','creem:ignored',null],
      ['LS-ACCEPTED','lemon_squeezy','lemon_squeezy:11',null],
    ] as const;
    for (const [key, provider, order, sub] of seed) {
      rawDb.prepare("INSERT INTO licenses(key,status,activation_limit,created_at,provider,external_order_id,external_subscription_id) VALUES(?,'active',3,'2026-01-01T00:00:00Z',?,?,?)").run(key,provider,order,sub);
    }
    rawDb.prepare("INSERT INTO license_instances(id,license_key_id,license_key,name,created_at) SELECT ?,id,key,'Synthetic','2026-01-01T00:00:00Z' FROM licenses WHERE key='CREEM-ACCEPTED'")
      .run('22222222-2222-4222-8222-222222222222');
    for (const [eventId, action, key] of [['accepted','issued','creem-accepted'],['ignored','duplicate_ignored','CREEM-IGNORED'],['legacy-link','subscription_linked','LS-ACCEPTED']]) {
      rawDb.prepare("INSERT INTO webhook_events(provider,event_id,raw_event_type,normalized_type,action_taken,license_key,processed_at) VALUES('creem',?,'checkout.completed','order_paid',?,?,'2026-01-03T00:00:00Z')").run(eventId,action,key);
    }
    rawDb.prepare("INSERT INTO revoked_external_refs(provider,ref_kind,external_id,revoked_at) VALUES('creem','order','creem:historical','2026-01-04T00:00:00Z')").run();
    const oldRows = rawDb.prepare('SELECT * FROM licenses ORDER BY id').all();
    const oldInstances = rawDb.prepare('SELECT * FROM license_instances').all();
    const oldLogs = rawDb.prepare('SELECT * FROM webhook_events ORDER BY event_id').all();
    const oldTombstones = rawDb.prepare('SELECT * FROM revoked_external_refs').all();
    const store = new D1LicenseStore(d1);
    const before = (await store.getLicenseByKey('LS-ORDINARY'))!;
    // New import SQL is intentionally incompatible before the explicit upgrade.
    await expect(store.bulkImportLicenses([{...before, activation_limit:9}])).rejects.toThrow(/snapshot_protection/);
    expect(() => rawDb.exec(generateD1MigrationSql([{...before, activation_limit:9}]))).toThrow(/snapshot_protection/);
    expect(rawDb.prepare('SELECT * FROM licenses ORDER BY id').all()).toEqual(oldRows);
    // A failed native migration transaction leaves the legacy schema and data intact.
    rawDb.exec('BEGIN IMMEDIATE');
    try {
      rawDb.exec(upgrade);
      expect(() => rawDb.exec('SELECT intentionally_missing_column FROM licenses')).toThrow();
    } finally { rawDb.exec('ROLLBACK'); }
    expect(rawDb.prepare('PRAGMA table_info(licenses)').all().map(x => x.name)).not.toContain('snapshot_protection');
    expect(rawDb.prepare('SELECT * FROM licenses ORDER BY id').all()).toEqual(oldRows);
    // Exact upgrade statements in a real SQLite transaction; no remote D1.
    rawDb.exec('BEGIN IMMEDIATE');
    try { rawDb.exec(upgrade); rawDb.exec('COMMIT'); } catch(e) { rawDb.exec('ROLLBACK'); throw e; }
    const upgraded = rawDb.prepare('SELECT * FROM licenses ORDER BY id').all();
    expect(upgraded.map(({snapshot_protection,...row}) => row)).toEqual(oldRows);
    expect(upgraded.map(x => [x.key,x.snapshot_protection])).toEqual([
      ['LS-ORDINARY',0], ['LS-FOREIGN-REF',2], ['MANUAL-UNKNOWN',2],
      ['CREEM-UNKNOWN',2], ['CREEM-ACCEPTED',1], ['CREEM-IGNORED',2], ['LS-ACCEPTED',1]
    ]);
    expect(rawDb.prepare('SELECT * FROM license_instances').all()).toEqual(oldInstances);
    expect(rawDb.prepare('SELECT * FROM webhook_events ORDER BY event_id').all()).toEqual(oldLogs);
    expect(rawDb.prepare('SELECT * FROM revoked_external_refs').all()).toEqual(oldTombstones);
    expect(rawDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(rawDb.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    const fromStore = await store.listLicenses();
    const attempted = fromStore.map(x => ({...x, activation_limit:7, expires_at:'2027-04-01T00:00:00Z'}));
    const receipt = await store.bulkImportLicenses(attempted);
    expect(receipt).toMatchObject({imported:1, skippedProtected:6});
    const ambiguous = attempted.find(x=>x.key==='CREEM-UNKNOWN')!;
    const mixed = await handleKeyDockRequest(new Request('https://licenses.example.test/v1/admin/import',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer synthetic-admin'},
      body:JSON.stringify({licenses:[ambiguous,{...attempted.find(x=>x.key==='LS-ORDINARY')!,activation_limit:7}],offset:0,total:2})
    }),{DB:d1,KEYDOCK_ADMIN_KEY:'synthetic-admin'});
    expect(mixed.status).toBe(200);
    expect(await mixed.json()).toMatchObject({imported:1,skipped_protected:1,protected_note:expect.stringContaining('legacy-unknown'),next_offset:2});
    // SQL generated independently also protects all 6 rows.
    rawDb.exec(generateD1MigrationSql(attempted.map(x=>({...x,activation_limit:8}))));
    for (const old of fromStore) {
      const current = (await store.getLicenseByKey(old.key))!;
      if (old.key==='LS-ORDINARY') {
        expect(current.activation_limit).toBe(8);
        expect(current.expires_at).toBe('2027-04-01T00:00:00Z');
      } else expect(current).toEqual(old);
    }
    // Incoming untrusted marker cannot lock a newly imported ordinary row or
    // erase provenance of a previously protected key.
    const forged = {...before,key:'ROW-WITH-FORGED-FIELD',external_order_id:'lemon_squeezy:new',snapshot_protection:1};
    await store.bulkImportLicenses([forged]);
    expect(rawDb.prepare("SELECT snapshot_protection FROM licenses WHERE key='ROW-WITH-FORGED-FIELD'").get()?.snapshot_protection).toBe(0);
    expect(() => rawDb.exec(upgrade)).toThrow(/duplicate column name/i);
    const afterUpgrade = rawDb.prepare('PRAGMA foreign_key_check').all();
    expect(afterUpgrade).toEqual([]);
  });

  it('persists the marker after simulated finalization failure and actual file DB close/reopen', async () => {
    const folder = mkdtempSync(join(tmpdir(),'keydock-snapshot-reopen-'));
    const file = join(folder,'synthetic.sqlite');
    let rawDb: DatabaseSync | undefined;
    try {
      const initial = createRealSqliteD1(SCHEMA_SQL,file);
      rawDb = initial.rawDb;
      const store = new D1LicenseStore(initial.d1);
      const engine = new KeyDockLicenseEngine(store,{now:()=>new Date('2027-01-02T00:00:00Z')});
      const event: NormalizedWebhookEvent = {
        provider:'creem',eventId:'synthetic-finalization-failure',type:'order_paid',rawEventType:'checkout.completed',
        occurredAt:'2026-12-31T00:00:00Z',customerEmail:'fixture@example.test',customerName:'Synthetic',
        productName:'Fixture',variantName:'Test',externalOrderId:'persistent-order',externalSubscriptionId:null,
        amountCents:1000,currency:'USD',activationLimit:3,billingType:'one_time',paymentMethod:'card',
        expiresAt:'2027-04-01T00:00:00Z',
      };
      let key = '';
      store.finalizeWebhookEvent = async log => {
        key = log.licenseKey!;
        expect(rawDb!.prepare('SELECT snapshot_protection FROM licenses WHERE key=?').get(key)?.snapshot_protection).toBe(1);
        throw new Error('synthetic finalization failure');
      };
      await expect(engine.applyWebhookEvent(event)).rejects.toThrow('synthetic finalization failure');
      expect(key).not.toBe('');
      expect((await store.listWebhookEvents()).some(x=>x.eventId===event.eventId && x.licenseKey===key)).toBe(false);
      const original=(await store.getLicenseByKey(key))!;
      rawDb.close(); rawDb=undefined;
      const reopened=createRealSqliteD1(null,file); rawDb=reopened.rawDb;
      const persisted=new D1LicenseStore(reopened.d1);
      expect(rawDb.prepare('SELECT snapshot_protection FROM licenses WHERE key=?').get(key)?.snapshot_protection).toBe(1);
      const stale={...original,external_order_id:'creem:wrong-order',activation_limit:12,expires_at:null,snapshot_protection:0};
      expect(await persisted.bulkImportLicenses([stale])).toMatchObject({imported:0,skippedProtected:1});
      rawDb.exec(generateD1MigrationSql([stale]));
      expect(await persisted.getLicenseByKey(key)).toEqual(original);
      // Valid current-order refund still finds the correct record without the
      // historical successful-payment log.
      const after=new KeyDockLicenseEngine(persisted,{now:()=>new Date('2027-01-02T00:00:00Z')});
      const refund=await after.applyWebhookEvent({...event,eventId:'verified-after-reopen',type:'refunded',rawEventType:'refund.created'});
      expect(refund.actionTaken).toBe('revoked');
      expect((await after.validate({license_key:key})).status).toBe(400);
    } finally { if(rawDb) rawDb.close(); rmSync(folder,{recursive:true,force:true}); }
  });
});

describe('Verified order-collision enrichment persists snapshot protection', () => {
  it.each(['D1 bulk','memory bulk'] as const)('%s protects an ordinary existing order when the first lookup misses and INSERT detects duplicate', async route => {
    const {d1,rawDb}=createRealSqliteD1();
    const store=route==='memory bulk'?new InMemoryLicenseStore([]):new D1LicenseStore(d1);
    const engine=new KeyDockLicenseEngine(store,{now:()=>new Date('2027-01-02T00:00:00Z')});
    const ordinary= parseAndAuditLemonSqueezyExport('key,status,activation_limit,payment_method,billing_type\nRACE-ORDER,active,3,card,one_time').items[0].record;
    await store.bulkImportLicenses([{...ordinary,provider:'creem',external_order_id:'creem:collision-order'}]);
    const originalFind=store.findLicenseByExternalRef.bind(store);
    let first=true;
    store.findLicenseByExternalRef= async ref=>{
      if (first) {first=false;return null;}
      return originalFind(ref);
    };
    const event:NormalizedWebhookEvent={
      provider:'creem',eventId:'verified-collision',type:'order_paid',rawEventType:'checkout.completed',
      occurredAt:'2026-12-31T00:00:00Z',customerEmail:'fixture@example.test',customerName:'Synthetic',
      productName:'Fixture',variantName:'Test',externalOrderId:'collision-order',externalSubscriptionId:'linked-sub',
      amountCents:1000,currency:'USD',activationLimit:3,billingType:'subscription',paymentMethod:'card',
      expiresAt:'2027-03-01T00:00:00Z',
    };
    const finalize=store.finalizeWebhookEvent.bind(store);
    let observed=false;
    store.finalizeWebhookEvent=async log=>{
      if (log.normalizedType==='order_paid' && log.licenseKey){
        expect(log.licenseKey).toBe(ordinary.key);
        const current=(await store.getLicenseByKey(log.licenseKey))!;
        expect(current.external_subscription_id).toBe('creem:linked-sub');
        if(route==='D1 bulk') expect(rawDb.prepare("SELECT snapshot_protection FROM licenses WHERE key='RACE-ORDER'").get()?.snapshot_protection).toBe(1);
        const result=await store.bulkImportLicenses([{...current,external_subscription_id:'creem:old-sub',snapshot_protection:0} as LicenseRecord]);
        expect(result).toMatchObject({imported:0,skippedProtected:1});
        expect(await store.getLicenseByKey(log.licenseKey)).toEqual(current);
        observed=true;
      }
      await finalize(log);
    };
    const payment=await engine.applyWebhookEvent(event);
    expect(payment.licenseKey).toBe(ordinary.key);
    expect(observed).toBe(true);
    expect((await store.listLicenses()).length).toBe(1);
    const refund=await engine.applyWebhookEvent({...event,eventId:'verified-collision-refund',type:'refunded',rawEventType:'refund.created'});
    expect(refund.actionTaken).toBe('revoked');
    expect((await engine.validate({license_key:ordinary.key})).status).toBe(400);
  });
});
