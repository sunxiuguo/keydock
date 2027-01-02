import { importConflictSql, preserveBlockedOrderColumn, normalizeImportLifecycle, noProtectedSnapshotSql } from '../../src/core/import-lifecycle.ts';
import {
  namespaceExternalRef,
  WEBHOOK_LOCK_TTL_MS,
  type ActivationAttemptResult,
  type CreateLicenseInput,
  type CreateLicenseOptions,
  type DeactivationAttemptResult,
  type KeyDockStore,
  type RevokeLicenseOptions,
  type UpdateLicenseOptions,
} from '../../src/core/store.ts';
import type {
  LicenseInstanceRecord,
  LicenseRecord,
  LicenseStatus,
  MorProvider,
  NormalizedEventType,
  OrderLifecycleStatus,
  PaymentMethod,
  WebhookActionTaken,
  WebhookEventLog,
  WebhookProvider,
} from '../../src/core/types.ts';

export const D1_IMPORT_BATCH_SIZE = 50;

/** Minimal Cloudflare D1 subset interfaces so worker compiles cleanly without heavy ambient deps */
export interface D1Meta {
  changes?: number;
  last_row_id?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results?: T[];
  success: boolean;
  meta: D1Meta;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

interface LicenseRow {
  id: number;
  key: string;
  status: string;
  activation_limit: number;
  activation_usage: number;
  created_at: string;
  expires_at: string | null;
  store_id: number;
  order_id: number;
  order_item_id: number;
  product_id: number;
  product_name: string;
  variant_id: number | null;
  variant_name: string;
  customer_id: number;
  customer_name: string;
  customer_email: string;
  provider: string;
  external_order_id: string | null;
  external_subscription_id: string | null;
  payment_method: string;
  billing_type: string;
  disabled_reason: string | null;
  order_status: string | null;
  revoked_by_refund_at: string | null;
}

interface InstanceRow {
  id: string;
  license_key_id: number;
  license_key: string;
  name: string;
  created_at: string;
}

function hydrateLicense(row: LicenseRow, instances: InstanceRow[]): LicenseRecord {
  const id = Number(row.id);
  return {
    id,
    key: row.key,
    status: row.status as LicenseStatus,
    activation_limit: Number(row.activation_limit),
    activation_usage: Number(row.activation_usage),
    created_at: row.created_at,
    expires_at: row.expires_at ?? null,
    meta: {
      store_id: Number(row.store_id),
      order_id: Number(row.order_id) || 100000 + id,
      order_item_id: Number(row.order_item_id) || 200000 + id,
      product_id: Number(row.product_id),
      product_name: row.product_name,
      variant_id:
        row.variant_id === null || row.variant_id === undefined ? null : Number(row.variant_id),
      variant_name: row.variant_name,
      customer_id: Number(row.customer_id) || 300000 + id,
      customer_name: row.customer_name,
      customer_email: row.customer_email,
    },
    instances: instances.map((i) => ({
      id: i.id,
      license_key_id: Number(i.license_key_id),
      name: i.name,
      created_at: i.created_at,
    })),
    provider: row.provider as MorProvider,
    external_order_id: row.external_order_id,
    external_subscription_id: row.external_subscription_id,
    payment_method: row.payment_method as PaymentMethod,
    billing_type: row.billing_type as LicenseRecord['billing_type'],
    disabled_reason: row.disabled_reason,
    order_status: (row.order_status as OrderLifecycleStatus) ?? 'paid',
    revoked_by_refund_at: row.revoked_by_refund_at ?? null,
  };
}

export class D1LicenseStore implements KeyDockStore {
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  private async loadInstancesByLicenseId(licenseId: number): Promise<InstanceRow[]> {
    const res = await this.db
      .prepare(
        'SELECT id, license_key_id, license_key, name, created_at FROM license_instances WHERE license_key_id = ? ORDER BY created_at ASC',
      )
      .bind(licenseId)
      .all<InstanceRow>();
    return res.results ?? [];
  }

  private async hydrateRow(row: LicenseRow | null): Promise<LicenseRecord | null> {
    if (!row) return null;
    const instances = await this.loadInstancesByLicenseId(Number(row.id));
    return hydrateLicense(row, instances);
  }

  async getLicenseByKey(key: string): Promise<LicenseRecord | null> {
    const trimmed = key.trim();
    if (!trimmed) return null;
    const row = await this.db
      .prepare('SELECT * FROM licenses WHERE key = ? COLLATE NOCASE')
      .bind(trimmed)
      .first<LicenseRow>();
    return this.hydrateRow(row);
  }

  async findLicenseByExternalRef(ref: {
    provider: MorProvider;
    orderId?: string | null;
    subscriptionId?: string | null;
  }): Promise<LicenseRecord | null> {
    const rawOrder = ref.orderId?.trim() || null;
    const rawSub = ref.subscriptionId?.trim() || null;
    const nsOrder = namespaceExternalRef(ref.provider, rawOrder);
    const nsSub = namespaceExternalRef(ref.provider, rawSub);
    let row: LicenseRow | null = null;

    if (nsOrder && rawOrder) {
      row = await this.db
        .prepare(
          'SELECT * FROM licenses WHERE provider = ? AND (external_order_id = ? OR external_order_id = ?) LIMIT 1',
        )
        .bind(ref.provider, nsOrder, rawOrder)
        .first<LicenseRow>();
    }
    if (!row && nsSub && rawSub) {
      row = await this.db
        .prepare(
          `SELECT * FROM licenses
           WHERE provider = ? AND (external_subscription_id = ? OR external_subscription_id = ?)
           ORDER BY CASE WHEN COALESCE(order_status, 'paid') = 'refunded' THEN 1 ELSE 0 END ASC, id DESC
           LIMIT 1`,
        )
        .bind(ref.provider, nsSub, rawSub)
        .first<LicenseRow>();
    }

    // Strictly provider-namespaced match ONLY — never falls back to customer_email
    return this.hydrateRow(row);
  }

  async listLicenses(): Promise<LicenseRecord[]> {
    const res = await this.db.prepare('SELECT * FROM licenses ORDER BY id DESC').all<LicenseRow>();
    const rows = res.results ?? [];
    const out: LicenseRecord[] = [];
    for (const row of rows) {
      const instances = await this.loadInstancesByLicenseId(Number(row.id));
      out.push(hydrateLicense(row, instances));
    }
    return out;
  }

  /**
   * Pure INSERT relying on SQLite `INTEGER PRIMARY KEY AUTOINCREMENT`, `UNIQUE(key COLLATE NOCASE)`,
   * and partial `UNIQUE(external_order_id)` index. On concurrent `external_order_id` collision,
   * reloads the winning record and merges enrichment idempotently without ever issuing a second key.
   */
  async createLicense(r: CreateLicenseInput, options?: CreateLicenseOptions): Promise<LicenseRecord> {
    const trimmedKey = r.key.trim();
    const nsOrder = namespaceExternalRef(r.provider, r.external_order_id);
    const nsSub = namespaceExternalRef(r.provider, r.external_subscription_id);
    const initialUsage = Math.max(0, r.activation_usage - r.instances.length);

    let insertRes: D1Result;
    try {
      insertRes = await this.db
        .prepare(
          `INSERT INTO licenses (
            key, status, activation_limit, activation_usage, created_at, expires_at,
            store_id, order_id, order_item_id, product_id, product_name,
            variant_id, variant_name, customer_id, customer_name, customer_email,
            provider, external_order_id, external_subscription_id,
            payment_method, billing_type, disabled_reason, order_status, revoked_by_refund_at, snapshot_protection
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          trimmedKey,
          r.status,
          r.activation_limit,
          initialUsage,
          r.created_at,
          r.expires_at,
          r.meta.store_id,
          r.meta.order_id,
          r.meta.order_item_id,
          r.meta.product_id,
          r.meta.product_name,
          r.meta.variant_id,
          r.meta.variant_name,
          r.meta.customer_id,
          r.meta.customer_name,
          r.meta.customer_email,
          r.provider,
          nsOrder,
          nsSub,
          r.payment_method,
          r.billing_type,
          r.disabled_reason ?? null,
          r.order_status ?? 'paid',
          r.revoked_by_refund_at ?? null,
          options?.verifiedPayment ? 1 : 0,
        )
        .run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE/i.test(msg) && !msg.includes('licenses.key') && nsOrder) {
        const existingByOrder = await this.findLicenseByExternalRef({
          provider: r.provider,
          orderId: nsOrder,
        });
        if (existingByOrder) {
          if (existingByOrder.order_status === 'refunded' || existingByOrder.revoked_by_refund_at) {
            return existingByOrder;
          }
          return this.updateLicense({
            ...existingByOrder,
            expires_at: r.expires_at ?? existingByOrder.expires_at,
            external_subscription_id: nsSub ?? existingByOrder.external_subscription_id ?? null,
            billing_type: nsSub ? 'subscription' : existingByOrder.billing_type,
          }, { ...options, onlyUnprotectedDuplicate: !options?.verifiedPayment });
        }
      }
      throw err;
    }

    const assignedId = Number(insertRes.meta?.last_row_id ?? 0);

    if (r.instances.length > 0) {
      const instStmts = r.instances.map((inst) =>
        this.db
          .prepare(
            `INSERT OR IGNORE INTO license_instances (id, license_key_id, license_key, name, created_at)
             SELECT ?, id, key, ?, ? FROM licenses WHERE key = ? COLLATE NOCASE
               AND NOT EXISTS (SELECT 1 FROM license_instances WHERE id = ?)`,
          )
          .bind(inst.id, inst.name, inst.created_at, trimmedKey, inst.id),
      );
      await this.db.batch(instStmts);
    }

    if (assignedId > 0) {
      const row = await this.db
        .prepare('SELECT * FROM licenses WHERE id = ?')
        .bind(assignedId)
        .first<LicenseRow>();
      const hydrated = await this.hydrateRow(row);
      if (hydrated) return hydrated;
    }

    const fetched = await this.getLicenseByKey(trimmedKey);
    if (!fetched) {
      throw new Error(`Inserted license could not be reloaded: ${trimmedKey}`);
    }
    return fetched;
  }

  /**
   * In-place UPDATE by primary key so existing `license_instances` are never cascade-deleted.
   * Non-admin paths enforce `AND COALESCE(order_status, '') != 'refunded'` atomically so a
   * concurrent payment event can never overwrite a terminal refunded license back to active.
   */
  async updateLicense(r: LicenseRecord, options?: UpdateLicenseOptions): Promise<LicenseRecord> {
    const nsOrder = namespaceExternalRef(r.provider, r.external_order_id);
    const nsSub = namespaceExternalRef(r.provider, r.external_subscription_id);
    const refundGuard = options?.allowOverwriteRefunded
      ? ''
      : " AND COALESCE(order_status, '') != 'refunded'";
    const duplicateGuard = options?.onlyUnprotectedDuplicate
      ? ` AND ${noProtectedSnapshotSql('licenses.key')}`
      : '';

    await this.db
      .prepare(
        `UPDATE licenses
         SET status = ?,
             activation_limit = ?,
             expires_at = ?,
             product_name = ?,
             variant_id = ?,
             variant_name = ?,
             customer_name = ?,
             customer_email = ?,
             external_order_id = ?,
             external_subscription_id = ?,
             payment_method = ?,
             billing_type = ?,
             disabled_reason = ?,
             order_status = ?,
             revoked_by_refund_at = ?,
             snapshot_protection = CASE WHEN ? = 1 THEN 1 ELSE snapshot_protection END
         WHERE id = ?${refundGuard}${duplicateGuard}`,
      )
      .bind(
        r.status,
        r.activation_limit,
        r.expires_at,
        r.meta.product_name,
        r.meta.variant_id,
        r.meta.variant_name,
        r.meta.customer_name,
        r.meta.customer_email,
        nsOrder,
        nsSub,
        r.payment_method,
        r.billing_type,
        r.disabled_reason ?? null,
        r.order_status ?? 'paid',
        r.revoked_by_refund_at ?? null,
        options?.verifiedPayment ? 1 : 0,
        r.id,
      )
      .run();

    const reloaded = await this.getLicenseByKey(r.key);
    if (!reloaded) {
      throw new Error(`Updated license could not be reloaded: ${r.key}`);
    }
    return reloaded;
  }

  /**
   * Batches bulk imports in chunks of <= 50 licenses via `DB.batch()` using
   * `ON CONFLICT(key) DO UPDATE` (never `INSERT OR REPLACE`) to stay safely under
   * Cloudflare Workers subrequest limits, preserve locally blocked lifecycle states, and
   * backfill partial/missing instance UUIDs without inflating usage or hitting limit aborts.
   */
  async bulkImportLicenses(
    records: LicenseRecord[],
  ): Promise<{ imported: number; batches: number; skippedProtected: number }> {
    if (records.length === 0) {
      return { imported: 0, batches: 0, skippedProtected: 0 };
    }

    let imported = 0;
    let batches = 0;
    let skippedProtected = 0;

    for (let offset = 0; offset < records.length; offset += D1_IMPORT_BATCH_SIZE) {
      const chunk = records.slice(offset, offset + D1_IMPORT_BATCH_SIZE);
      const statements: D1PreparedStatement[] = [];
      const recordStatementOffsets: number[] = [];

      for (const input of chunk) {
        const r = normalizeImportLifecycle(input);
        const trimmedKey = r.key.trim();
        const nsOrder = namespaceExternalRef(r.provider, r.external_order_id);
        const nsSub = namespaceExternalRef(r.provider, r.external_subscription_id);
        const effectiveUsage = Math.max(r.activation_usage, r.instances.length);

        recordStatementOffsets.push(statements.length);
        statements.push(
          this.db
            .prepare(
              `INSERT INTO licenses (
                key, status, activation_limit, activation_usage, created_at, expires_at,
                store_id, order_id, order_item_id, product_id, product_name,
                variant_id, variant_name, customer_id, customer_name, customer_email,
                provider, external_order_id, external_subscription_id,
                payment_method, billing_type, disabled_reason, order_status, revoked_by_refund_at, snapshot_protection
              ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0
              WHERE ${noProtectedSnapshotSql('?')}
              ON CONFLICT(key) DO UPDATE SET
                status = ${importConflictSql.status},
                activation_limit = excluded.activation_limit,
                activation_usage = MAX(licenses.activation_usage, excluded.activation_usage),
                expires_at = excluded.expires_at,
                store_id = excluded.store_id,
                order_id = ${preserveBlockedOrderColumn('order_id')},
                order_item_id = ${preserveBlockedOrderColumn('order_item_id')},
                product_id = excluded.product_id,
                product_name = excluded.product_name,
                variant_id = excluded.variant_id,
                variant_name = excluded.variant_name,
                customer_id = excluded.customer_id,
                customer_name = excluded.customer_name,
                customer_email = excluded.customer_email,
                external_order_id = ${importConflictSql.externalOrder},
                external_subscription_id = ${importConflictSql.externalSubscription},
                payment_method = ${preserveBlockedOrderColumn('payment_method')},
                billing_type = ${preserveBlockedOrderColumn('billing_type')},
                disabled_reason = ${importConflictSql.disabledReason},
                order_status = ${importConflictSql.orderStatus},
                revoked_by_refund_at = COALESCE(licenses.revoked_by_refund_at, excluded.revoked_by_refund_at)`,
            )
            .bind(
              trimmedKey,
              r.status,
              r.activation_limit,
              effectiveUsage,
              r.created_at,
              r.expires_at,
              r.meta.store_id,
              r.meta.order_id,
              r.meta.order_item_id,
              r.meta.product_id,
              r.meta.product_name,
              r.meta.variant_id,
              r.meta.variant_name,
              r.meta.customer_id,
              r.meta.customer_name,
              r.meta.customer_email,
              r.provider,
              nsOrder,
              nsSub,
              r.payment_method,
              r.billing_type,
              r.disabled_reason ?? null,
              r.order_status ?? 'paid',
              r.revoked_by_refund_at ?? null,
              trimmedKey,
              trimmedKey,
            ),
        );

        for (const inst of r.instances) {
          // Reclaim 1 unbacked legacy seat before inserting a real instance UUID so backfilling
          // missing UUIDs onto a full (e.g. 2/2) license never inflates usage or aborts on limit.
          statements.push(
            this.db
              .prepare(
                `UPDATE licenses
                 SET activation_usage = activation_usage - 1
                 WHERE key = ? COLLATE NOCASE
                   AND ${noProtectedSnapshotSql('licenses.key')}
                   AND activation_usage > (SELECT COUNT(*) FROM license_instances WHERE license_key_id = licenses.id)
                   AND (activation_limit IS NULL OR activation_limit <= 0 OR activation_usage - 1 < activation_limit)
                   AND NOT EXISTS (SELECT 1 FROM license_instances WHERE id = ?)`,
              )
              .bind(trimmedKey, inst.id),
          );
          statements.push(
            this.db
              .prepare(
                `INSERT OR IGNORE INTO license_instances (id, license_key_id, license_key, name, created_at)
                 SELECT ?, id, key, ?, ?
                 FROM licenses
                 WHERE key = ? COLLATE NOCASE
                   AND ${noProtectedSnapshotSql('licenses.key')}
                   AND NOT EXISTS (SELECT 1 FROM license_instances WHERE id = ?)
                   AND (activation_limit IS NULL OR activation_limit <= 0 OR activation_usage < activation_limit)`,
              )
              .bind(inst.id, inst.name, inst.created_at, trimmedKey, inst.id),
          );
        }
      }

      const result = await this.db.batch(statements);
      for (const index of recordStatementOffsets) {
        const changes = result[index]?.meta?.changes;
        if (changes === 0) skippedProtected += 1;
        else if (typeof changes === 'number' && Number.isInteger(changes) && changes > 0) imported += 1;
        else throw new Error('Import receipt unavailable; verify database state before re-running the batch.');

      }
      batches += 1;
    }

    return { imported, batches, skippedProtected };
  }

  /**
   * Single atomic conditional INSERT into `license_instances`.
   * SQLite triggers (`trg_instances_before_insert` + `trg_instances_after_insert`) execute
   * within the same transaction to guarantee activation_usage === instance count and zero oversubscription.
   */
  async tryActivateInstance(params: {
    key: string;
    instanceName: string;
    instanceId: string;
    nowIso: string;
  }): Promise<ActivationAttemptResult> {
    const trimmedKey = params.key.trim();
    const existing = await this.getLicenseByKey(trimmedKey);
    if (!existing) {
      return { ok: false, code: 'not_found' };
    }
    if (existing.status === 'disabled' || existing.order_status === 'refunded') {
      return { ok: false, code: 'disabled', license: existing };
    }
    if (
      existing.status === 'expired' ||
      (existing.expires_at !== null && Date.parse(existing.expires_at) <= Date.parse(params.nowIso))
    ) {
      const expiredRec = (await this.markExpired(trimmedKey)) ?? existing;
      return { ok: false, code: 'expired', license: expiredRec };
    }

    let insertRes: D1Result;
    try {
      insertRes = await this.db
        .prepare(
          `INSERT INTO license_instances (id, license_key_id, license_key, name, created_at)
           SELECT ?, id, key, ?, ?
           FROM licenses
           WHERE key = ? COLLATE NOCASE
             AND status IN ('inactive', 'active')
             AND COALESCE(order_status, 'paid') != 'refunded'
             AND (expires_at IS NULL OR expires_at > ?)
             AND (activation_limit IS NULL OR activation_limit <= 0 OR activation_usage < activation_limit)`,
        )
        .bind(params.instanceId, params.instanceName, params.nowIso, trimmedKey, params.nowIso)
        .run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('activation_limit_reached')) {
        const refreshed = (await this.getLicenseByKey(trimmedKey)) ?? existing;
        return { ok: false, code: 'limit_reached', license: refreshed };
      }
      throw err;
    }

    if (!insertRes.meta?.changes || insertRes.meta.changes === 0) {
      const refreshed = (await this.getLicenseByKey(trimmedKey)) ?? existing;
      if (refreshed.status === 'disabled' || refreshed.order_status === 'refunded') {
        return { ok: false, code: 'disabled', license: refreshed };
      }
      if (
        refreshed.status === 'expired' ||
        (refreshed.expires_at !== null &&
          Date.parse(refreshed.expires_at) <= Date.parse(params.nowIso))
      ) {
        const expiredRec = (await this.markExpired(trimmedKey)) ?? refreshed;
        return { ok: false, code: 'expired', license: expiredRec };
      }
      return { ok: false, code: 'limit_reached', license: refreshed };
    }

    const updated = (await this.getLicenseByKey(trimmedKey))!;
    const instance: LicenseInstanceRecord = {
      id: params.instanceId,
      license_key_id: updated.id,
      name: params.instanceName,
      created_at: params.nowIso,
    };
    return { ok: true, license: updated, instance };
  }

  async markExpired(key: string): Promise<LicenseRecord | null> {
    const trimmed = key.trim();
    await this.db
      .prepare("UPDATE licenses SET status = 'expired' WHERE key = ? COLLATE NOCASE")
      .bind(trimmed)
      .run();
    return this.getLicenseByKey(trimmed);
  }

  /**
   * Single atomic DELETE from `license_instances`.
   * SQLite trigger `trg_instances_after_delete` atomically decrements `activation_usage`
   * and reverts `status` to `'inactive'` when usage hits 0.
   */
  async deactivateInstance(params: {
    key: string;
    instanceId: string;
  }): Promise<DeactivationAttemptResult> {
    const trimmedKey = params.key.trim();
    const existing = await this.getLicenseByKey(trimmedKey);
    if (!existing) {
      return { ok: false, code: 'license_not_found' };
    }

    const delRes = await this.db
      .prepare('DELETE FROM license_instances WHERE id = ? AND license_key_id = ?')
      .bind(params.instanceId, existing.id)
      .run();

    if (!delRes.meta?.changes || delRes.meta.changes === 0) {
      return { ok: false, code: 'instance_not_found', license: existing };
    }

    const updated = (await this.getLicenseByKey(trimmedKey))!;
    return { ok: true, license: updated };
  }

  async revokeLicense(
    key: string,
    reason: string,
    options?: RevokeLicenseOptions,
  ): Promise<LicenseRecord | null> {
    const trimmed = key.trim();
    const orderStatus = options?.orderStatus ?? 'refunded';
    const refundedAt = options?.refundedAt ?? null;
    await this.db
      .prepare(
        `UPDATE licenses
         SET status = 'disabled',
             disabled_reason = ?,
             order_status = CASE WHEN order_status = 'refunded' THEN 'refunded' ELSE ? END,
             revoked_by_refund_at = COALESCE(revoked_by_refund_at, ?)
         WHERE key = ? COLLATE NOCASE`,
      )
      .bind(reason, orderStatus, refundedAt, trimmed)
      .run();
    return this.getLicenseByKey(trimmed);
  }

  async markExternalRefRefunded(ref: {
    provider: MorProvider;
    orderId?: string | null;
    subscriptionId?: string | null;
    refundedAt: string;
  }): Promise<void> {
    const nsOrder = namespaceExternalRef(ref.provider, ref.orderId);
    const nsSub = namespaceExternalRef(ref.provider, ref.subscriptionId);
    if (nsOrder) {
      await this.db
        .prepare(
          "INSERT OR IGNORE INTO revoked_external_refs (provider, ref_kind, external_id, revoked_at) VALUES (?, 'order', ?, ?)",
        )
        .bind(ref.provider, nsOrder, ref.refundedAt)
        .run();
    }
    if (nsSub) {
      await this.db
        .prepare(
          "INSERT OR IGNORE INTO revoked_external_refs (provider, ref_kind, external_id, revoked_at) VALUES (?, 'subscription', ?, ?)",
        )
        .bind(ref.provider, nsSub, ref.refundedAt)
        .run();
    }
  }

  async isExternalRefRefunded(ref: {
    provider: MorProvider;
    orderId?: string | null;
    subscriptionId?: string | null;
  }): Promise<boolean> {
    const nsOrder = namespaceExternalRef(ref.provider, ref.orderId);
    const nsSub = namespaceExternalRef(ref.provider, ref.subscriptionId);
    if (nsOrder) {
      const row = await this.db
        .prepare(
          "SELECT external_id FROM revoked_external_refs WHERE provider = ? AND ref_kind = 'order' AND external_id = ? LIMIT 1",
        )
        .bind(ref.provider, nsOrder)
        .first();
      if (row) return true;
    }
    if (nsSub) {
      const row = await this.db
        .prepare(
          "SELECT external_id FROM revoked_external_refs WHERE provider = ? AND ref_kind = 'subscription' AND external_id = ? LIMIT 1",
        )
        .bind(ref.provider, nsSub)
        .first();
      if (row) return true;
    }
    return false;
  }

  async markSubscriptionCanceled(ref: {
    provider: MorProvider;
    subscriptionId: string;
    canceledAt: string;
  }): Promise<void> {
    const nsSub = namespaceExternalRef(ref.provider, ref.subscriptionId);
    if (!nsSub) return;
    await this.db
      .prepare(
        `INSERT INTO revoked_external_refs (provider, ref_kind, external_id, revoked_at)
         VALUES (?, 'subscription_canceled', ?, ?)
         ON CONFLICT(provider, ref_kind, external_id) DO UPDATE SET
           revoked_at = CASE
             WHEN julianday(excluded.revoked_at) > julianday(revoked_external_refs.revoked_at)
             THEN excluded.revoked_at
             ELSE revoked_external_refs.revoked_at
           END`,
      )
      .bind(ref.provider, nsSub, ref.canceledAt)
      .run();
  }

  async getSubscriptionCanceledAt(ref: {
    provider: MorProvider;
    subscriptionId: string;
  }): Promise<string | null> {
    const nsSub = namespaceExternalRef(ref.provider, ref.subscriptionId);
    if (!nsSub) return null;
    const row = await this.db
      .prepare(
        "SELECT revoked_at FROM revoked_external_refs WHERE provider = ? AND ref_kind = 'subscription_canceled' AND external_id = ? LIMIT 1",
      )
      .bind(ref.provider, nsSub)
      .first<{ revoked_at: string }>();
    return row?.revoked_at ?? null;
  }

  async claimWebhookEvent(entry: {
    provider: WebhookProvider;
    eventId: string;
    rawEventType: string;
    normalizedType: NormalizedEventType;
    processedAt: string;
  }): Promise<boolean> {
    const processedMs = Date.parse(entry.processedAt);
    const nowMs = Number.isFinite(processedMs) ? processedMs : Date.now();
    const processedIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - WEBHOOK_LOCK_TTL_MS).toISOString();

    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_events (
          provider, event_id, raw_event_type, normalized_type, action_taken, license_key, processed_at
        ) VALUES (?, ?, ?, ?, 'processing', NULL, ?)`,
      )
      .bind(
        entry.provider,
        entry.eventId,
        entry.rawEventType,
        entry.normalizedType,
        processedIso,
      )
      .run();

    if (res.meta?.changes && res.meta.changes > 0) {
      return true;
    }

    // Allow reclaiming a stale 'processing' lock older than 60s left behind by a crashed Worker
    const takeover = await this.db
      .prepare(
        `UPDATE webhook_events
         SET raw_event_type = ?,
             normalized_type = ?,
             processed_at = ?
         WHERE provider = ?
           AND event_id = ?
           AND action_taken = 'processing'
           AND julianday(processed_at) < julianday(?)`,
      )
      .bind(
        entry.rawEventType,
        entry.normalizedType,
        processedIso,
        entry.provider,
        entry.eventId,
        cutoffIso,
      )
      .run();

    return Boolean(takeover.meta?.changes && takeover.meta.changes > 0);
  }

  async finalizeWebhookEvent(entry: WebhookEventLog): Promise<void> {
    await this.db
      .prepare(
        `UPDATE webhook_events
         SET action_taken = ?, license_key = ?, processed_at = ?
         WHERE provider = ? AND event_id = ?`,
      )
      .bind(entry.actionTaken, entry.licenseKey, entry.processedAt, entry.provider, entry.eventId)
      .run();
  }

  async releaseWebhookEventClaim(provider: WebhookProvider, eventId: string): Promise<void> {
    await this.db
      .prepare(
        "DELETE FROM webhook_events WHERE provider = ? AND event_id = ? AND action_taken = 'processing'",
      )
      .bind(provider, eventId)
      .run();
  }

  async listWebhookEvents(): Promise<WebhookEventLog[]> {
    const res = await this.db
      .prepare(
        "SELECT provider, event_id, raw_event_type, normalized_type, action_taken, license_key, processed_at FROM webhook_events WHERE action_taken != 'processing' ORDER BY processed_at DESC LIMIT 100",
      )
      .all<{
        provider: WebhookProvider;
        event_id: string;
        raw_event_type: string;
        normalized_type: NormalizedEventType;
        action_taken: WebhookActionTaken;
        license_key: string | null;
        processed_at: string;
      }>();

    return (res.results ?? []).map((r) => ({
      provider: r.provider,
      eventId: r.event_id,
      rawEventType: r.raw_event_type,
      normalizedType: r.normalized_type,
      actionTaken: r.action_taken,
      licenseKey: r.license_key,
      processedAt: r.processed_at,
    }));
  }
}
