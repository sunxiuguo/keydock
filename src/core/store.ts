import { importLifecycle, normalizeImportLifecycle, isManagedPaymentLog } from './import-lifecycle.ts';
import type {
  LicenseInstanceRecord,
  LicenseRecord,
  MorProvider,
  NormalizedEventType,
  OrderLifecycleStatus,
  WebhookEventLog,
  WebhookProvider,
} from './types.ts';

export const WEBHOOK_LOCK_TTL_MS = 60_000;

export function normalizeLicenseKey(key: string): string {
  return key.trim().toUpperCase();
}

export function namespaceExternalRef(
  provider: MorProvider,
  rawId: string | null | undefined,
): string | null {
  const trimmed = rawId?.trim();
  if (!trimmed) return null;
  const prefix = `${provider}:`;
  return trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
}

export type CreateLicenseInput = Omit<LicenseRecord, 'id'>;

export type ActivationAttemptResult =
  | { ok: true; license: LicenseRecord; instance: LicenseInstanceRecord }
  | {
      ok: false;
      code: 'not_found' | 'disabled' | 'expired' | 'limit_reached';
      license?: LicenseRecord;
    };

export type DeactivationAttemptResult =
  | { ok: true; license: LicenseRecord }
  | { ok: false; code: 'license_not_found' | 'instance_not_found'; license?: LicenseRecord };

export interface RevokeLicenseOptions {
  refundedAt?: string | null;
  orderStatus?: Exclude<OrderLifecycleStatus, 'paid'>;
}

export interface CreateLicenseOptions {
  /** Internal verified-payment path only; never sourced from an imported record. */
  verifiedPayment?: boolean;
}

export interface UpdateLicenseOptions extends CreateLicenseOptions {
  /** Only explicit admin override paths may modify a license already in terminal 'refunded' state. */
  allowOverwriteRefunded?: boolean;
  /** Internal createLicense collision enrichment: no ordinary/manual duplicate may alter a protected row. */
  onlyUnprotectedDuplicate?: boolean;
}

export interface KeyDockStore {
  getLicenseByKey(key: string): Promise<LicenseRecord | null>;
  findLicenseByExternalRef(ref: {
    provider: MorProvider;
    orderId?: string | null;
    subscriptionId?: string | null;
  }): Promise<LicenseRecord | null>;
  listLicenses(): Promise<LicenseRecord[]>;
  createLicense(record: CreateLicenseInput, options?: CreateLicenseOptions): Promise<LicenseRecord>;
  updateLicense(record: LicenseRecord, options?: UpdateLicenseOptions): Promise<LicenseRecord>;
  bulkImportLicenses(records: LicenseRecord[]): Promise<{ imported: number; batches: number; skippedProtected: number }>;
  tryActivateInstance(params: {
    key: string;
    instanceName: string;
    instanceId: string;
    nowIso: string;
  }): Promise<ActivationAttemptResult>;
  markExpired(key: string): Promise<LicenseRecord | null>;
  deactivateInstance(params: {
    key: string;
    instanceId: string;
  }): Promise<DeactivationAttemptResult>;
  revokeLicense(
    key: string,
    reason: string,
    options?: RevokeLicenseOptions,
  ): Promise<LicenseRecord | null>;
  markExternalRefRefunded(ref: {
    provider: MorProvider;
    orderId?: string | null;
    subscriptionId?: string | null;
    refundedAt: string;
  }): Promise<void>;
  isExternalRefRefunded(ref: {
    provider: MorProvider;
    orderId?: string | null;
    subscriptionId?: string | null;
  }): Promise<boolean>;
  markSubscriptionCanceled(ref: {
    provider: MorProvider;
    subscriptionId: string;
    canceledAt: string;
  }): Promise<void>;
  getSubscriptionCanceledAt(ref: {
    provider: MorProvider;
    subscriptionId: string;
  }): Promise<string | null>;
  claimWebhookEvent(entry: {
    provider: WebhookProvider;
    eventId: string;
    rawEventType: string;
    normalizedType: NormalizedEventType;
    processedAt: string;
  }): Promise<boolean>;
  finalizeWebhookEvent(entry: WebhookEventLog): Promise<void>;
  releaseWebhookEventClaim(provider: WebhookProvider, eventId: string): Promise<void>;
  listWebhookEvents(): Promise<WebhookEventLog[]>;
}

function cloneRecord(rec: LicenseRecord): LicenseRecord {
  return {
    ...rec,
    meta: { ...rec.meta },
    instances: rec.instances.map((i) => ({ ...i })),
  };
}

/**
 * Deterministic in-memory KeyDockStore used by the browser workbench,
 * Vitest suites, and local simulations. Enforces case-insensitive key uniqueness,
 * provider-scoped external references, atomic webhook claiming, and per-key
 * serialized updates so concurrent activations cannot exceed activation_limit.
 */
export class InMemoryLicenseStore implements KeyDockStore {
  private readonly licenses = new Map<string, LicenseRecord>();
  // This store is an in-memory sandbox. Keep provenance separate from untrusted record fields.
  private readonly paymentManagedKeys = new Set<string>();
  private readonly webhookLogs = new Map<string, WebhookEventLog>();
  private readonly activeClaims = new Map<string, string>();
  private readonly refundedRefs = new Map<string, string>();
  private readonly canceledSubscriptions = new Map<string, string>();
  private readonly keyLocks = new Map<string, Promise<void>>();
  private seqId = 1000;

  constructor(initial: LicenseRecord[] = []) {
    for (const rec of initial) {
      const normalizedKey = normalizeLicenseKey(rec.key);
      const copy = cloneRecord({
        ...rec,
        key: rec.key.trim(),
        external_order_id: namespaceExternalRef(rec.provider, rec.external_order_id),
        external_subscription_id: namespaceExternalRef(rec.provider, rec.external_subscription_id),
        order_status: rec.order_status ?? (rec.revoked_by_refund_at ? 'refunded' : 'paid'),
        revoked_by_refund_at: rec.revoked_by_refund_at ?? null,
      });
      this.licenses.set(normalizedKey, copy);
      if (copy.id >= this.seqId) {
        this.seqId = copy.id + 1;
      }
    }
  }

  private async withKeyLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const lockKey = normalizeLicenseKey(key);
    const prev = this.keyLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.keyLocks.set(lockKey, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.keyLocks.get(lockKey) === chained) {
        this.keyLocks.delete(lockKey);
      }
    }
  }

  async getLicenseByKey(key: string): Promise<LicenseRecord | null> {
    const found = this.licenses.get(normalizeLicenseKey(key));
    return found ? cloneRecord(found) : null;
  }

  async findLicenseByExternalRef(ref: {
    provider: MorProvider;
    orderId?: string | null;
    subscriptionId?: string | null;
  }): Promise<LicenseRecord | null> {
    const nsOrder = namespaceExternalRef(ref.provider, ref.orderId);
    const nsSub = namespaceExternalRef(ref.provider, ref.subscriptionId);
    if (!nsOrder && !nsSub) return null;

    if (nsOrder) {
      for (const rec of this.licenses.values()) {
        if (rec.provider === ref.provider && rec.external_order_id === nsOrder) {
          return cloneRecord(rec);
        }
      }
    }
    if (nsSub) {
      let best: LicenseRecord | null = null;
      for (const rec of this.licenses.values()) {
        if (rec.provider === ref.provider && rec.external_subscription_id === nsSub) {
          if (!best) {
            best = rec;
          } else {
            const bestRefunded = best.order_status === 'refunded' ? 1 : 0;
            const recRefunded = rec.order_status === 'refunded' ? 1 : 0;
            if (recRefunded < bestRefunded || (recRefunded === bestRefunded && rec.id > best.id)) {
              best = rec;
            }
          }
        }
      }
      if (best) return cloneRecord(best);
    }
    return null;
  }

  private isSnapshotProtected(mapKey: string): boolean {
    return this.paymentManagedKeys.has(mapKey) || [...this.webhookLogs.values()].some(log =>
      log.licenseKey !== null && normalizeLicenseKey(log.licenseKey) === mapKey && isManagedPaymentLog(log));
  }

  async listLicenses(): Promise<LicenseRecord[]> {
    return Array.from(this.licenses.values()).map(cloneRecord);
  }

  async createLicense(record: CreateLicenseInput, options?: CreateLicenseOptions): Promise<LicenseRecord> {
    const trimmedKey = record.key.trim();
    const mapKey = normalizeLicenseKey(trimmedKey);
    const nsOrder = namespaceExternalRef(record.provider, record.external_order_id);
    const nsSub = namespaceExternalRef(record.provider, record.external_subscription_id);

    return this.withKeyLock(mapKey, () => {
      if (this.licenses.has(mapKey)) {
        throw new Error(`UNIQUE constraint failed: licenses.key (${trimmedKey})`);
      }

      // Enforce external_order_id uniqueness: concurrent issuance for the same order
      // idempotently merges/returns the existing license instead of issuing a second key.
      if (nsOrder) {
        for (const existing of this.licenses.values()) {
          if (existing.external_order_id === nsOrder) {
            if (existing.order_status === 'refunded' || existing.revoked_by_refund_at ||
                (!options?.verifiedPayment && this.isSnapshotProtected(normalizeLicenseKey(existing.key)))) {
              return cloneRecord(existing);
            }
            const merged: LicenseRecord = cloneRecord({
              ...existing,
              expires_at: record.expires_at ?? existing.expires_at,
              external_subscription_id: nsSub ?? existing.external_subscription_id ?? null,
              billing_type: nsSub ? 'subscription' : existing.billing_type,
            });
            const existingKey = normalizeLicenseKey(existing.key);
            this.licenses.set(existingKey, merged);
            if (options?.verifiedPayment) this.paymentManagedKeys.add(existingKey);
            return cloneRecord(merged);
          }
        }
      }

      this.seqId += 1;
      const id = this.seqId;
      const created: LicenseRecord = cloneRecord({
        ...record,
        id,
        key: trimmedKey,
        meta: {
          ...record.meta,
          order_id: record.meta.order_id || 100000 + id,
          order_item_id: record.meta.order_item_id || 200000 + id,
          customer_id: record.meta.customer_id || 300000 + id,
        },
        instances: record.instances.map((i) => ({ ...i, license_key_id: id })),
        external_order_id: nsOrder,
        external_subscription_id: nsSub,
        order_status: record.order_status ?? 'paid',
        revoked_by_refund_at: record.revoked_by_refund_at ?? null,
      });
      this.licenses.set(mapKey, created);
      if (options?.verifiedPayment) this.paymentManagedKeys.add(mapKey);
      return cloneRecord(created);
    });
  }

  async updateLicense(
    record: LicenseRecord,
    options?: UpdateLicenseOptions,
  ): Promise<LicenseRecord> {
    const trimmedKey = record.key.trim();
    const mapKey = normalizeLicenseKey(trimmedKey);
    return this.withKeyLock(mapKey, () => {
      const existing = this.licenses.get(mapKey);
      if (!existing) {
        throw new Error(`License not found for update: ${trimmedKey}`);
      }
      // Non-admin payment updates MUST NEVER overwrite terminal 'refunded' state
      if ((!options?.allowOverwriteRefunded && existing.order_status === 'refunded') ||
          (options?.onlyUnprotectedDuplicate && this.isSnapshotProtected(mapKey))) {
        return cloneRecord(existing);
      }
      const updated: LicenseRecord = cloneRecord({
        ...record,
        id: existing.id,
        key: existing.key,
        instances: existing.instances,
        activation_usage: existing.activation_usage,
        external_order_id: namespaceExternalRef(record.provider, record.external_order_id),
        external_subscription_id: namespaceExternalRef(
          record.provider,
          record.external_subscription_id,
        ),
      });
      this.licenses.set(mapKey, updated);
      if (options?.verifiedPayment) this.paymentManagedKeys.add(mapKey);
      return cloneRecord(updated);
    });
  }

  async bulkImportLicenses(records: LicenseRecord[]): Promise<{ imported: number; batches: number; skippedProtected: number }> {
    let imported = 0;
    let skippedProtected = 0;
    for (const input of records) {
      const rec = normalizeImportLifecycle(input);
      const trimmedKey = rec.key.trim();
      const mapKey = normalizeLicenseKey(trimmedKey);
      await this.withKeyLock(mapKey, () => {
        if (this.isSnapshotProtected(mapKey)) {
          skippedProtected += 1;
          return;
        }
        const existing = this.licenses.get(mapKey);
        const id = existing ? existing.id : ++this.seqId;
        if (!existing && rec.id > this.seqId) {
          this.seqId = rec.id;
        }
        const mergedInstances = existing ? [...existing.instances] : [];
        const existingIds = new Set(mergedInstances.map((i) => i.id));
        const limit = rec.activation_limit;
        const unlimited = !limit || limit <= 0;
        for (const inst of rec.instances) {
          if (!existingIds.has(inst.id) && (unlimited || mergedInstances.length < limit)) {
            mergedInstances.push({ ...inst, license_key_id: id });
            existingIds.add(inst.id);
          }
        }
        const usage = Math.max(
          existing ? existing.activation_usage : 0,
          rec.activation_usage,
          mergedInstances.length,
        );
        const { preserveExistingOrder, ...lifecycle } = importLifecycle(existing, rec);
        const stored: LicenseRecord = cloneRecord({
          ...rec,
          id,
          key: existing ? existing.key : trimmedKey,
          ...lifecycle,
          ...(preserveExistingOrder && existing ? {
            provider: existing.provider,
            payment_method: existing.payment_method,
            billing_type: existing.billing_type,
            meta: { ...rec.meta, order_id: existing.meta.order_id, order_item_id: existing.meta.order_item_id },
          } : {}),
          activation_usage: usage,
          instances: mergedInstances,
          external_order_id: preserveExistingOrder && existing ? existing.external_order_id :
            namespaceExternalRef(rec.provider, rec.external_order_id) ??
            existing?.external_order_id ??
            null,
          external_subscription_id: preserveExistingOrder && existing ? existing.external_subscription_id :
            namespaceExternalRef(rec.provider, rec.external_subscription_id) ??
            existing?.external_subscription_id ??
            null,
        });
        this.licenses.set(mapKey, stored);
        imported += 1;
      });
    }
    return { imported, batches: Math.ceil(records.length / 50), skippedProtected };
  }

  async tryActivateInstance(params: {
    key: string;
    instanceName: string;
    instanceId: string;
    nowIso: string;
  }): Promise<ActivationAttemptResult> {
    const mapKey = normalizeLicenseKey(params.key);
    return this.withKeyLock(mapKey, () => {
      const rec = this.licenses.get(mapKey);
      if (!rec) {
        return { ok: false, code: 'not_found' };
      }

      if (rec.status === 'disabled' || rec.order_status === 'refunded') {
        return { ok: false, code: 'disabled', license: cloneRecord(rec) };
      }

      const isExpired =
        rec.status === 'expired' ||
        (rec.expires_at !== null && Date.parse(rec.expires_at) <= Date.parse(params.nowIso));

      if (isExpired) {
        rec.status = 'expired';
        return { ok: false, code: 'expired', license: cloneRecord(rec) };
      }

      const unlimited = !rec.activation_limit || rec.activation_limit <= 0;
      if (!unlimited && rec.activation_usage >= rec.activation_limit) {
        return { ok: false, code: 'limit_reached', license: cloneRecord(rec) };
      }

      const instance: LicenseInstanceRecord = {
        id: params.instanceId,
        license_key_id: rec.id,
        name: params.instanceName,
        created_at: params.nowIso,
      };

      rec.instances.push(instance);
      rec.activation_usage += 1;
      rec.status = 'active';

      return {
        ok: true,
        license: cloneRecord(rec),
        instance: { ...instance },
      };
    });
  }

  async markExpired(key: string): Promise<LicenseRecord | null> {
    const mapKey = normalizeLicenseKey(key);
    return this.withKeyLock(mapKey, () => {
      const rec = this.licenses.get(mapKey);
      if (!rec) return null;
      rec.status = 'expired';
      return cloneRecord(rec);
    });
  }

  async deactivateInstance(params: {
    key: string;
    instanceId: string;
  }): Promise<DeactivationAttemptResult> {
    const mapKey = normalizeLicenseKey(params.key);
    return this.withKeyLock(mapKey, () => {
      const rec = this.licenses.get(mapKey);
      if (!rec) {
        return { ok: false, code: 'license_not_found' };
      }
      const idx = rec.instances.findIndex((inst) => inst.id === params.instanceId);
      if (idx === -1) {
        return { ok: false, code: 'instance_not_found', license: cloneRecord(rec) };
      }
      rec.instances.splice(idx, 1);
      rec.activation_usage = Math.max(0, rec.activation_usage - 1);
      if (rec.activation_usage === 0 && rec.status === 'active') {
        rec.status = 'inactive';
      }
      return { ok: true, license: cloneRecord(rec) };
    });
  }

  async revokeLicense(
    key: string,
    reason: string,
    options?: RevokeLicenseOptions,
  ): Promise<LicenseRecord | null> {
    const mapKey = normalizeLicenseKey(key);
    return this.withKeyLock(mapKey, () => {
      const rec = this.licenses.get(mapKey);
      if (!rec) return null;
      rec.status = 'disabled';
      rec.disabled_reason = reason;
      if (rec.order_status !== 'refunded') {
        if (options?.orderStatus) {
          rec.order_status = options.orderStatus;
        } else if (!rec.order_status || rec.order_status === 'paid') {
          rec.order_status = 'refunded';
        }
      }
      if (options?.refundedAt && !rec.revoked_by_refund_at) {
        rec.revoked_by_refund_at = options.refundedAt;
      }
      return cloneRecord(rec);
    });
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
      this.refundedRefs.set(`order:${nsOrder}`, ref.refundedAt);
    }
    if (nsSub) {
      this.refundedRefs.set(`subscription:${nsSub}`, ref.refundedAt);
    }
  }

  async isExternalRefRefunded(ref: {
    provider: MorProvider;
    orderId?: string | null;
    subscriptionId?: string | null;
  }): Promise<boolean> {
    const nsOrder = namespaceExternalRef(ref.provider, ref.orderId);
    const nsSub = namespaceExternalRef(ref.provider, ref.subscriptionId);
    if (nsOrder && this.refundedRefs.has(`order:${nsOrder}`)) return true;
    if (nsSub && this.refundedRefs.has(`subscription:${nsSub}`)) return true;
    return false;
  }

  async markSubscriptionCanceled(ref: {
    provider: MorProvider;
    subscriptionId: string;
    canceledAt: string;
  }): Promise<void> {
    const nsSub = namespaceExternalRef(ref.provider, ref.subscriptionId);
    if (!nsSub) return;
    const prev = this.canceledSubscriptions.get(nsSub);
    if (!prev || Date.parse(ref.canceledAt) > Date.parse(prev)) {
      this.canceledSubscriptions.set(nsSub, ref.canceledAt);
    }
  }

  async getSubscriptionCanceledAt(ref: {
    provider: MorProvider;
    subscriptionId: string;
  }): Promise<string | null> {
    const nsSub = namespaceExternalRef(ref.provider, ref.subscriptionId);
    if (!nsSub) return null;
    return this.canceledSubscriptions.get(nsSub) ?? null;
  }

  async claimWebhookEvent(entry: {
    provider: WebhookProvider;
    eventId: string;
    rawEventType: string;
    normalizedType: NormalizedEventType;
    processedAt: string;
  }): Promise<boolean> {
    const key = `${entry.provider}:${entry.eventId}`;
    if (this.webhookLogs.has(key)) {
      return false;
    }
    const existingClaimAt = this.activeClaims.get(key);
    if (existingClaimAt !== undefined) {
      const existingMs = Date.parse(existingClaimAt);
      const currentMs = Date.parse(entry.processedAt);
      const cutoffMs = (Number.isFinite(currentMs) ? currentMs : Date.now()) - WEBHOOK_LOCK_TTL_MS;
      if (Number.isFinite(existingMs) && existingMs < cutoffMs) {
        this.activeClaims.set(key, entry.processedAt);
        return true;
      }
      return false;
    }
    this.activeClaims.set(key, entry.processedAt);
    return true;
  }

  async finalizeWebhookEvent(entry: WebhookEventLog): Promise<void> {
    const key = `${entry.provider}:${entry.eventId}`;
    this.activeClaims.delete(key);
    this.webhookLogs.set(key, { ...entry });
  }

  async releaseWebhookEventClaim(provider: WebhookProvider, eventId: string): Promise<void> {
    const key = `${provider}:${eventId}`;
    if (!this.webhookLogs.has(key)) {
      this.activeClaims.delete(key);
    }
  }

  async listWebhookEvents(): Promise<WebhookEventLog[]> {
    return Array.from(this.webhookLogs.values()).sort((a, b) =>
      b.processedAt.localeCompare(a.processedAt),
    );
  }
}
