import { importConflictSql, normalizeImportLifecycle, noProtectedSnapshotSql } from './import-lifecycle.ts';
import { namespaceExternalRef } from './store.ts';
import type {
  AuditBucket,
  AuditedLicense,
  AuditRiskFlag,
  BillingType,
  KeyDockSeedDocument,
  LicenseInstanceRecord,
  LicenseRecord,
  LicenseStatus,
  MigrationAuditReport,
  MigrationAuditSummary,
  PaymentMethod,
} from './types.ts';

export const LEMON_SQUEEZY_SHUTDOWN_ISO = '2027-03-31T23:59:59Z';
export const KEYGEN_STARTER_ANNUAL_USD = 99 * 12; // $1,188/yr
export const KEYGEN_CUSTOM_DOMAIN_ANNUAL_USD = 995; // $995/yr

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidInstanceUuid(value: string | null | undefined): boolean {
  if (!value) return false;
  return UUID_REGEX.test(value.trim());
}

/**
 * RFC 4180 compliant CSV parser supporting quoted fields, escaped quotes (""),
 * embedded commas/newlines, UTF-8 BOM, and CRLF/LF endings.
 */
export function parseCsvRows(raw: string): string[][] {
  const input = raw.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

function parseBoolFlag(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw === 1;
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes';
  }
  return false;
}

function normalizeStatus(raw: string | undefined | null, disabledFlag = false): LicenseStatus {
  if (disabledFlag) return 'disabled';
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'active') return 'active';
  if (v === 'inactive') return 'inactive';
  if (v === 'expired') return 'expired';
  if (v === 'disabled' || v === 'revoked' || v === 'refunded' || v === 'cancelled' || v === 'canceled') {
    return 'disabled';
  }
  return 'inactive';
}

function normalizePaymentMethod(raw: string | undefined | null): PaymentMethod {
  const v = (raw ?? '').trim().toLowerCase().replace(/[ -]/g, '_');
  if (v === 'paypal') return 'paypal';
  if (v === 'apple_pay' || v === 'applepay') return 'apple_pay';
  if (v === 'alipay') return 'alipay';
  if (v === 'wechat_pay' || v === 'wechatpay') return 'wechat_pay';
  if (v === 'sepa' || v === 'sepa_debit') return 'sepa';
  if (['card', 'credit_card', 'debit_card', 'visa', 'mastercard', 'master_card'].includes(v)) return 'card';
  // A gateway name alone (e.g. Stripe) is not a payment method.
  return 'unknown';
}

function normalizeBillingType(raw: string | undefined | null): BillingType | 'unknown' {
  const v = (raw ?? '').trim().toLowerCase().replace(/[ -]/g, '_');
  if (['subscription', 'recurring', 'monthly', 'yearly', 'annual'].includes(v)) {
    return 'subscription';
  }
  if (['one_time', 'onetime', 'lifetime', 'buyout', 'perpetual'].includes(v)) {
    return 'one_time';
  }
  return 'unknown';
}

function parseIntSafe(raw: unknown, fallback = 0): number {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseNullableInt(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const s = String(raw).trim().toLowerCase();
  if (!s || s === 'null' || s === 'undefined') return null;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

function normalizeIsoOrNull(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s || s.toLowerCase() === 'null' || s.toLowerCase() === 'never' || s === '-') return null;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString();
}

function getField(row: Record<string, unknown>, ...aliases: string[]): unknown {
  for (const alias of aliases) {
    if (alias in row && row[alias] !== undefined && row[alias] !== '') {
      return row[alias];
    }
  }
  return undefined;
}

function extractRealInstancesFromArray(
  rawList: unknown[],
  licenseId: number,
  fallbackCreatedAt: string,
): LicenseInstanceRecord[] {
  const out: LicenseInstanceRecord[] = [];
  const seen = new Set<string>();

  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = rawList[idx];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const attrs =
      obj.attributes && typeof obj.attributes === 'object'
        ? (obj.attributes as Record<string, unknown>)
        : obj;

    // Prefer Lemon Squeezy's authentic `identifier` UUID over numeric row `id`.
    const candidateIdentifier = String(attrs.identifier ?? obj.identifier ?? '').trim();
    const candidateId = String(attrs.id ?? obj.id ?? '').trim();
    const realUuid = isValidInstanceUuid(candidateIdentifier)
      ? candidateIdentifier
      : isValidInstanceUuid(candidateId)
        ? candidateId
        : null;

    if (!realUuid || seen.has(realUuid.toLowerCase())) continue;
    seen.add(realUuid.toLowerCase());

    out.push({
      id: realUuid,
      license_key_id: licenseId,
      name: String(attrs.name ?? obj.name ?? `Device #${out.length + 1}`),
      created_at: normalizeIsoOrNull(attrs.created_at ?? obj.created_at) ?? fallbackCreatedAt,
    });
  }

  return out;
}

function extractRealInstancesFromDelimited(
  licenseId: number,
  createdAt: string,
  instanceIdsRaw: unknown,
  instanceNamesRaw: unknown,
): LicenseInstanceRecord[] {
  const rawIds = String(instanceIdsRaw ?? '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawNames = String(instanceNamesRaw ?? '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);

  const out: LicenseInstanceRecord[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < rawIds.length; i += 1) {
    const token = rawIds[i];
    // Support either bare UUID or `uuid:DeviceName`
    const colonIdx = token.indexOf(':');
    const uuidPart = colonIdx > 0 ? token.slice(0, colonIdx).trim() : token;
    const inlineName = colonIdx > 0 ? token.slice(colonIdx + 1).trim() : '';
    if (!isValidInstanceUuid(uuidPart) || seen.has(uuidPart.toLowerCase())) continue;
    seen.add(uuidPart.toLowerCase());
    out.push({
      id: uuidPart,
      license_key_id: licenseId,
      name: inlineName || rawNames[i] || `Device #${out.length + 1}`,
      created_at: createdAt,
    });
  }

  return out;
}

function indexIncludedJsonApiInstances(
  included: unknown,
): Map<string, Record<string, unknown>[]> {
  const byLicenseId = new Map<string, Record<string, unknown>[]>();
  if (!Array.isArray(included)) return byLicenseId;

  for (const item of included) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type !== 'license-key-instances') continue;
    const attrs =
      obj.attributes && typeof obj.attributes === 'object'
        ? (obj.attributes as Record<string, unknown>)
        : {};
    const licenseKeyId = String(attrs.license_key_id ?? '').trim();
    if (!licenseKeyId) continue;
    const list = byLicenseId.get(licenseKeyId) ?? [];
    list.push(obj);
    byLicenseId.set(licenseKeyId, list);
  }
  return byLicenseId;
}

function objectToLicenseRecord(
  raw: Record<string, unknown>,
  index: number,
  includedByLicenseId?: Map<string, Record<string, unknown>[]>,
): LicenseRecord | null {
  // Support Lemon Squeezy JSON:API item shape { id, type, attributes: {...} }
  const isJsonApi =
    raw.attributes !== null && typeof raw.attributes === 'object' && !Array.isArray(raw.attributes);
  const attrs = isJsonApi ? (raw.attributes as Record<string, unknown>) : raw;
  const metaObj =
    raw.meta !== null && typeof raw.meta === 'object' ? (raw.meta as Record<string, unknown>) : {};

  const key = String(getField(attrs, 'key', 'license_key', 'code') ?? '').trim();
  if (!key) return null;

  const id = parseIntSafe(getField(raw, 'id', 'license_id') ?? getField(attrs, 'id'), 1000 + index);
  const disabledFlag = parseBoolFlag(getField(attrs, 'disabled', 'is_disabled'));
  const rawStatus = String(getField(attrs, 'status', 'state') ?? 'inactive').trim().toLowerCase();
  const orderState = String(getField(attrs, 'order_status') ?? '').trim().toLowerCase();
  const refundedAt = normalizeIsoOrNull(getField(attrs, 'revoked_by_refund_at', 'refunded_at'));
  // Official License Key status=disabled indicates access state, not a refund.
  // updated_at is the license's last update; never treat it as refund evidence.
  const refunded = rawStatus === 'refunded' || orderState === 'refunded' || refundedAt !== null;
  const canceled = ['canceled', 'cancelled'].includes(rawStatus) || ['canceled', 'cancelled'].includes(orderState);
  const status = refunded || canceled ? 'disabled' : normalizeStatus(rawStatus, disabledFlag);
  const activationLimit = parseIntSafe(
    getField(attrs, 'activation_limit', 'max_activations', 'seat_limit'),
    0,
  );
  const reportedUsage = parseIntSafe(
    getField(attrs, 'instances_count', 'activation_usage', 'activations', 'used_seats'),
    0,
  );
  const createdAt =
    normalizeIsoOrNull(getField(attrs, 'created_at', 'created')) ?? '2026-01-15T00:00:00.000Z';
  const expiresAt = normalizeIsoOrNull(getField(attrs, 'expires_at', 'expiry', 'renews_at'));

  const paymentMethod = normalizePaymentMethod(
    String(
      getField(attrs, 'payment_method', 'payment_gateway', 'gateway', 'billing_method') ?? '',
    ),
  );
  const explicitBilling = normalizeBillingType(String(getField(attrs, 'billing_type', 'order_type') ?? ''));
  const providedSub = getField(attrs, 'external_subscription_id', 'subscription_id');
  const rawSub = typeof providedSub === 'string' || typeof providedSub === 'number' ? String(providedSub).trim() : '';
  const subRef = rawSub && !/^(?:null|undefined|none|0|-)$/i.test(rawSub) &&
    !/^(?:lemon_squeezy:)?ls_sub_\d+$/i.test(rawSub) ? rawSub : null;
  // A subscription identifier can evidence recurring billing, but a contradictory
  // explicit one-time type requires review, not an accidental recurring linkage.
  const billingType = subRef
    ? explicitBilling === 'one_time' ? 'unknown' : 'subscription'
    : explicitBilling;

  // Import ONLY real Lemon Squeezy instance UUIDs (`identifier`).
  // Never fabricate fake `ls-inst-*` IDs when exports omit real UUIDs.
  let instances: LicenseInstanceRecord[] = [];
  let rawInstanceCount = 0;
  const includedMatches = includedByLicenseId?.get(String(id)) ?? [];
  if (includedMatches.length > 0) {
    rawInstanceCount = includedMatches.length;
    instances = extractRealInstancesFromArray(includedMatches, id, createdAt);
  } else if (Array.isArray(raw.instances)) {
    rawInstanceCount = raw.instances.length;
    instances = extractRealInstancesFromArray(raw.instances, id, createdAt);
  } else if (Array.isArray(attrs.instances)) {
    rawInstanceCount = attrs.instances.length;
    instances = extractRealInstancesFromArray(attrs.instances, id, createdAt);
  } else {
    const rawIds = getField(attrs, 'instance_ids', 'instance_identifiers', 'instance_uuids');
    if (rawIds !== undefined) {
      rawInstanceCount = String(rawIds)
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean).length;
      instances = extractRealInstancesFromDelimited(
        id,
        createdAt,
        rawIds,
        getField(attrs, 'instance_names', 'devices'),
      );
    }
  }

  const effectiveUsage = Math.max(reportedUsage, instances.length, rawInstanceCount);
  const orderIdNum = parseIntSafe(
    getField(attrs, 'order_id') ?? getField(metaObj, 'order_id'),
    20000 + id,
  );
  const variantId = parseNullableInt(
    getField(attrs, 'variant_id') ?? getField(metaObj, 'variant_id'),
  );

  const providedOrder = Object.prototype.hasOwnProperty.call(attrs, 'external_order_id')
    ? attrs.external_order_id
    : getField(attrs, 'order_id') ?? getField(metaObj, 'order_id');
  const orderRef = typeof providedOrder === 'string' || typeof providedOrder === 'number' ? String(providedOrder).trim() : '';
  const rawExtOrder = orderRef && !/^(?:null|undefined|none|0|-)$/i.test(orderRef) &&
    !/^(?:lemon_squeezy:)?ls_ord_\d+$/i.test(orderRef) ? orderRef : null;
  const rawExtSub = billingType === 'subscription' ? subRef : null;

  return {
    id,
    key,
    status,
    activation_limit: activationLimit,
    activation_usage: effectiveUsage,
    created_at: createdAt,
    expires_at: expiresAt,
    meta: {
      store_id: parseIntSafe(getField(attrs, 'store_id') ?? getField(metaObj, 'store_id'), 1001),
      order_id: orderIdNum,
      order_item_id: parseIntSafe(
        getField(attrs, 'order_item_id') ?? getField(metaObj, 'order_item_id'),
        30000 + id,
      ),
      product_id: parseIntSafe(
        getField(attrs, 'product_id') ?? getField(metaObj, 'product_id'),
        501,
      ),
      product_name: String(
        getField(attrs, 'product_name', 'product') ??
          getField(metaObj, 'product_name') ??
          'Imported Product',
      ),
      variant_id: variantId,
      variant_name: String(
        getField(attrs, 'variant_name', 'variant', 'tier') ??
          getField(metaObj, 'variant_name') ??
          'Standard',
      ),
      customer_id: parseIntSafe(
        getField(attrs, 'customer_id') ?? getField(metaObj, 'customer_id'),
        40000 + id,
      ),
      customer_name: String(
        getField(attrs, 'customer_name', 'user_name', 'customer') ??
          getField(metaObj, 'customer_name') ??
          'Customer',
      ),
      customer_email: String(
        getField(attrs, 'customer_email', 'user_email', 'email') ??
          getField(metaObj, 'customer_email') ??
          `customer-${id}@example.com`,
      ),
    },
    instances,
    provider: 'lemon_squeezy',
    external_order_id: namespaceExternalRef('lemon_squeezy', rawExtOrder),
    external_subscription_id: namespaceExternalRef('lemon_squeezy', rawExtSub),
    payment_method: paymentMethod,
    billing_type: billingType,
    disabled_reason:
      status === 'disabled'
        ? String(getField(attrs, 'disabled_reason') ?? (refunded ? 'Refund recorded in export' : canceled ? 'Cancellation recorded in export' : 'Disabled in Lemon Squeezy export (refund not established)'))
        : null,
    // 'paid' is the current schema's non-terminal lifecycle sentinel. A key
    // object alone does not establish that a customer's payment was settled.
    order_status: refunded ? 'refunded' : canceled ? 'canceled' : 'paid',
    revoked_by_refund_at: refundedAt,
  };
}

export function parseAndAuditLemonSqueezyExport(
  rawInput: string,
  referenceDateIso = '2026-12-31T12:00:00.000Z',
): MigrationAuditReport {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Export payload is empty. Paste or drop a Lemon Squeezy CSV or JSON export.');
  }

  const warnings: string[] = [];
  let records: LicenseRecord[] = [];
  let sourceFormat: MigrationAuditSummary['sourceFormat'] = 'csv';

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid JSON export: ${(err as Error).message}`);
    }

    if (Array.isArray(parsed)) {
      sourceFormat = 'json_array';
      records = parsed
        .map((item, idx) =>
          item && typeof item === 'object'
            ? objectToLicenseRecord(item as Record<string, unknown>, idx)
            : null,
        )
        .filter((x): x is LicenseRecord => x !== null);
    } else if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.data)) {
        sourceFormat = 'json_ls_api';
        const includedMap = indexIncludedJsonApiInstances(obj.included);
        records = obj.data
          .map((item, idx) =>
            item && typeof item === 'object'
              ? objectToLicenseRecord(item as Record<string, unknown>, idx, includedMap)
              : null,
          )
          .filter((x): x is LicenseRecord => x !== null);
      } else if (Array.isArray(obj.licenses)) {
        sourceFormat = 'json_seed';
        records = obj.licenses
          .map((item, idx) =>
            item && typeof item === 'object'
              ? objectToLicenseRecord(item as Record<string, unknown>, idx)
              : null,
          )
          .filter((x): x is LicenseRecord => x !== null);
      } else {
        throw new Error(
          'Unrecognized JSON structure. Expected a JSON array, Lemon Squeezy API `{ data: [...] }`, or KeyDock Seed `{ licenses: [...] }`.',
        );
      }
    }
  } else {
    sourceFormat = 'csv';
    const rows = parseCsvRows(trimmed);
    if (rows.length < 2) {
      throw new Error('CSV must include a header row and at least one license row.');
    }
    const headers = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
    const hasKeyCol = headers.some((h) => ['key', 'license_key', 'code'].includes(h));
    if (!hasKeyCol) {
      throw new Error('CSV header is missing a `key` or `license_key` column.');
    }

    let skipped = 0;
    for (let i = 1; i < rows.length; i += 1) {
      const rowObj: Record<string, unknown> = {};
      for (let c = 0; c < headers.length; c += 1) {
        rowObj[headers[c]] = rows[i][c] ?? '';
      }
      const rec = objectToLicenseRecord(rowObj, i - 1);
      if (rec) {
        records.push(rec);
      } else {
        skipped += 1;
      }
    }
    if (skipped > 0) {
      warnings.push(`Skipped ${skipped} row(s) missing a valid license key.`);
    }
  }

  if (records.length === 0) {
    throw new Error('No valid license key records found in the provided export.');
  }

  return auditLicenses(records, referenceDateIso, sourceFormat, warnings);
}

export function auditLicenses(
  records: LicenseRecord[],
  referenceDateIso = '2026-12-31T12:00:00.000Z',
  sourceFormat: MigrationAuditSummary['sourceFormat'] = 'csv',
  warnings: string[] = [],
): MigrationAuditReport {
  const refMs = Date.parse(referenceDateIso);
  const items: AuditedLicense[] = [];

  let activeMigratableCount = 0;
  let seamlessCount = 0;
  let missingInstanceUuidCount = 0;
  let activationLimitReachedCount = 0;
  let paypalRebindRiskCount = 0;
  let billingMetadataUnknownCount = 0;
  let expiredOrDisabledCount = 0;
  let totalActiveInstances = 0;

  for (const record of records) {
    const risks: AuditRiskFlag[] = [];
    const isDisabled = record.status === 'disabled';
    const isExpired =
      record.status === 'expired' ||
      (record.expires_at !== null && Date.parse(record.expires_at) <= refMs);

    if (isDisabled) risks.push('disabled');
    if (isExpired) risks.push('expired');

    const isLive = !isDisabled && !isExpired;
    const validInstanceCount = record.instances.filter((inst) => isValidInstanceUuid(inst.id)).length;
    const isMissingInstanceUuids =
      isLive && record.activation_usage > 0 && validInstanceCount < record.activation_usage;
    const isLimitReached =
      isLive && record.activation_limit > 0 && record.activation_usage >= record.activation_limit;
    const isPaypalRebindRisk =
      isLive && record.billing_type === 'subscription' && record.payment_method === 'paypal';

    if (isMissingInstanceUuids) risks.push('instances_missing_uuid');
    if (isLimitReached) risks.push('activation_limit_reached');
    if (isPaypalRebindRisk) risks.push('paypal_rebind_risk');
    const hasUnknownBilling = record.payment_method === 'unknown' || record.billing_type === 'unknown' ||
      (record.billing_type === 'subscription' && !record.external_subscription_id);
    if (hasUnknownBilling) risks.push('billing_metadata_unknown');

    let bucket: AuditBucket;
    let recommendedAction: string;

    if (!isLive) {
      bucket = 'expired_or_disabled';
      expiredOrDisabledCount += 1;
      recommendedAction = isDisabled
        ? 'Import as disabled so revoked clients stay blocked.'
        : 'Import as expired to preserve historical renewal prompts.';
    } else {
      activeMigratableCount += 1;
      totalActiveInstances += record.activation_usage;

      if (isMissingInstanceUuids) missingInstanceUuidCount += 1;
      if (isLimitReached) activationLimitReachedCount += 1;
      if (isPaypalRebindRisk) paypalRebindRiskCount += 1;
      if (hasUnknownBilling) billingMetadataUnknownCount += 1;

      if (isMissingInstanceUuids) {
        bucket = 'instances_missing_uuid';
        recommendedAction = isPaypalRebindRisk
          ? 'Manual Review / Grace Seat: export missing LS instance UUIDs + email PayPal rebind link.'
          : 'Manual Review / Grace Seat: export real LS License Key Instance UUIDs or grant +1 cutover seat.';
      } else if (isPaypalRebindRisk) {
        bucket = 'paypal_rebind_risk';
        recommendedAction = isLimitReached
          ? 'Email PayPal renewal rebind link before 2027-03-31 & grant +1 cutover seat.'
          : 'Send PayPal billing rebind link (cannot auto-transfer from Lemon Squeezy).';
      } else if (isLimitReached) {
        bucket = 'activation_limit_reached';
        recommendedAction = 'Preserve all active instance UUIDs or grant +1 grace seat during cutover.';
      } else if (hasUnknownBilling) {
        bucket = 'billing_metadata_unknown';
        recommendedAction = 'Manual Review: verify original billing method, billing type and subscription linkage before cutover.';
      } else {
        bucket = 'active_seamless';
        seamlessCount += 1;
        recommendedAction = 'No listed seat/billing flags in the export. Verify client behavior, imported entitlements, billing, and rollback in staging before switching Base URL.';
      }
    }

    if (hasUnknownBilling && bucket !== 'billing_metadata_unknown') {
      recommendedAction += ' Verify missing billing evidence separately.';
    }
    items.push({ record, bucket, risks, recommendedAction });
  }

  const seamlessRatePct =
    activeMigratableCount > 0
      ? Number(((seamlessCount / activeMigratableCount) * 100).toFixed(1))
      : 0;

  return {
    summary: {
      totalKeys: records.length,
      activeMigratableCount,
      seamlessCount,
      seamlessRatePct,
      missingInstanceUuidCount,
      activationLimitReachedCount,
      paypalRebindRiskCount,
      billingMetadataUnknownCount,
      expiredOrDisabledCount,
      totalActiveInstances,
      keygenAnnualSavingsUsd: KEYGEN_STARTER_ANNUAL_USD,
      keygenWithCustomDomainSavingsUsd:
        KEYGEN_STARTER_ANNUAL_USD + KEYGEN_CUSTOM_DOMAIN_ANNUAL_USD,
      referenceDate: referenceDateIso,
      sourceFormat,
    },
    items,
    warnings,
  };
}

function sqlLiteral(val: string | number | null | undefined): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : '0';
  const cleaned = val.replace(/\0/g, '').replace(/'/g, "''");
  return `'${cleaned}'`;
}

/**
 * Generates ready-to-run Cloudflare D1 SQL migration script for `wrangler d1 execute`.
 * Uses `ON CONFLICT(key) DO UPDATE` (never `INSERT OR REPLACE`) and omits `id` so
 * SQLite AUTOINCREMENT assigns monotonic IDs without cascading instance deletes.
 * A stale snapshot must not unlock a locally disabled/canceled/refunded license.
 */
export function generateD1MigrationSql(records: LicenseRecord[]): string {
  const lines: string[] = [
    '-- Requires snapshot_protection schema (fresh schema or reviewed legacy upgrade).',
    '-- KeyDock Cloudflare D1 Migration Seed (Lemon Squeezy Drop-In Export)',
    `-- Generated: ${new Date().toISOString()}`,
    `-- Total licenses: ${records.length}`,
    '-- Webhook-managed and legacy-unknown keys are skipped; reconcile source evidence separately.',
    '-- Run: npx wrangler d1 execute keydock --config worker/wrangler.toml --remote --file=keydock-d1-migration.sql',
    '',
  ];

  for (const input of records) {
    const r = normalizeImportLifecycle(input);
    const validInstances = r.instances.filter((inst) => isValidInstanceUuid(inst.id));
    // Preserve exact reported legacy seat usage (never inflate or drop seats for 0-UUID or partial-UUID keys).
    // Before inserting each real instance UUID, reclaim 1 unbacked legacy seat so the AFTER INSERT trigger
    // keeps activation_usage exact and re-imports backfilling UUIDs never abort on activation_limit.
    const effectiveUsage = Math.max(r.activation_usage, validInstances.length);

    lines.push(
      `INSERT INTO licenses (key, status, activation_limit, activation_usage, created_at, expires_at, store_id, order_id, order_item_id, product_id, product_name, variant_id, variant_name, customer_id, customer_name, customer_email, provider, external_order_id, external_subscription_id, payment_method, billing_type, disabled_reason, order_status, revoked_by_refund_at, snapshot_protection) SELECT ${sqlLiteral(r.key)}, ${sqlLiteral(r.status)}, ${sqlLiteral(r.activation_limit)}, ${sqlLiteral(effectiveUsage)}, ${sqlLiteral(r.created_at)}, ${sqlLiteral(r.expires_at)}, ${sqlLiteral(r.meta.store_id)}, ${sqlLiteral(r.meta.order_id)}, ${sqlLiteral(r.meta.order_item_id)}, ${sqlLiteral(r.meta.product_id)}, ${sqlLiteral(r.meta.product_name)}, ${sqlLiteral(r.meta.variant_id)}, ${sqlLiteral(r.meta.variant_name)}, ${sqlLiteral(r.meta.customer_id)}, ${sqlLiteral(r.meta.customer_name)}, ${sqlLiteral(r.meta.customer_email)}, ${sqlLiteral(r.provider)}, ${sqlLiteral(r.external_order_id)}, ${sqlLiteral(r.external_subscription_id)}, ${sqlLiteral(r.payment_method)}, ${sqlLiteral(r.billing_type)}, ${sqlLiteral(r.disabled_reason)}, ${sqlLiteral(r.order_status ?? 'paid')}, ${sqlLiteral(r.revoked_by_refund_at ?? null)}, 0 WHERE ${noProtectedSnapshotSql(sqlLiteral(r.key))} ON CONFLICT(key) DO UPDATE SET status=${importConflictSql.status}, activation_limit=excluded.activation_limit, activation_usage=MAX(licenses.activation_usage, excluded.activation_usage), expires_at=excluded.expires_at, product_name=excluded.product_name, variant_id=excluded.variant_id, variant_name=excluded.variant_name, customer_name=excluded.customer_name, customer_email=excluded.customer_email, external_order_id=${importConflictSql.externalOrder}, external_subscription_id=${importConflictSql.externalSubscription}, disabled_reason=${importConflictSql.disabledReason}, order_status=${importConflictSql.orderStatus}, revoked_by_refund_at=COALESCE(licenses.revoked_by_refund_at, excluded.revoked_by_refund_at);`,
    );

    for (const inst of validInstances) {
      lines.push(
        `UPDATE licenses SET activation_usage = activation_usage - 1 WHERE key = ${sqlLiteral(r.key)} COLLATE NOCASE AND ${noProtectedSnapshotSql('licenses.key')} AND activation_usage > (SELECT COUNT(*) FROM license_instances WHERE license_key_id = licenses.id) AND (activation_limit IS NULL OR activation_limit <= 0 OR activation_usage - 1 < activation_limit) AND NOT EXISTS (SELECT 1 FROM license_instances WHERE id = ${sqlLiteral(inst.id)});`,
      );
      lines.push(
        `INSERT OR IGNORE INTO license_instances (id, license_key_id, license_key, name, created_at) SELECT ${sqlLiteral(inst.id)}, id, key, ${sqlLiteral(inst.name)}, ${sqlLiteral(inst.created_at)} FROM licenses WHERE key = ${sqlLiteral(r.key)} COLLATE NOCASE AND ${noProtectedSnapshotSql('licenses.key')} AND NOT EXISTS (SELECT 1 FROM license_instances WHERE id = ${sqlLiteral(inst.id)}) AND (activation_limit IS NULL OR activation_limit <= 0 OR activation_usage < activation_limit);`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export function generateJsonSeed(report: MigrationAuditReport): KeyDockSeedDocument {
  return {
    schema: 'keydock.seed.v1',
    generated_at: new Date().toISOString(),
    source: 'lemon_squeezy_migration',
    summary: {
      total_licenses: report.summary.totalKeys,
      active_migratable: report.summary.activeMigratableCount,
      missing_instance_uuid: report.summary.missingInstanceUuidCount,
      paypal_rebind_risk: report.summary.paypalRebindRiskCount,
      billing_metadata_unknown: report.summary.billingMetadataUnknownCount,
      activation_limit_reached: report.summary.activationLimitReachedCount,
    },
    licenses: report.items.map((item) => item.record),
  };
}

export interface DropInSnippets {
  curl: string;
  typescript: string;
  swift: string;
  python: string;
}

/** POSIX single-quote shell escaping to prevent command injection in generated curl snippets. */
export function shellSingleQuote(value: string): string {
  const cleaned = value.replace(/\0/g, '').replace(/[\r\n]+/g, ' ');
  return `'${cleaned.replace(/'/g, `'\\''`)}'`;
}

/** Escapes a string safely for Swift double-quoted string literals (including interpolation). */
function swiftStringLiteral(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

export function generateDropInSnippets(params: {
  baseUrl: string;
  licenseKey: string;
  instanceName: string;
  instanceId?: string;
}): DropInSnippets {
  const base = params.baseUrl.replace(/\/+$/, '');
  const key = params.licenseKey;
  const instName = params.instanceName;
  const instId = params.instanceId ?? '<INSTANCE_ID_FROM_ACTIVATE>';

  const shActivateUrl = shellSingleQuote(`${base}/v1/licenses/activate`);
  const shValidateUrl = shellSingleQuote(`${base}/v1/licenses/validate`);
  const shDeactivateUrl = shellSingleQuote(`${base}/v1/licenses/deactivate`);
  const shKeyParam = shellSingleQuote(`license_key=${key}`);
  const shNameParam = shellSingleQuote(`instance_name=${instName}`);
  const shInstParam = shellSingleQuote(`instance_id=${instId}`);

  const jsBase = JSON.stringify(base);
  const jsKey = JSON.stringify(key);
  const jsName = JSON.stringify(instName);

  const swBase = swiftStringLiteral(base);
  const swKey = swiftStringLiteral(key);
  const swName = swiftStringLiteral(instName);

  return {
    curl: `# Swap base URL: api.lemonsqueezy.com -> ${base.replace(/[\r\n]+/g, ' ')}
# 1. Activate seat
curl -X POST ${shActivateUrl} \\
  -H 'Accept: application/json' \\
  --data-urlencode ${shKeyParam} \\
  --data-urlencode ${shNameParam}

# 2. Validate license + instance
curl -X POST ${shValidateUrl} \\
  -H 'Accept: application/json' \\
  --data-urlencode ${shKeyParam} \\
  --data-urlencode ${shInstParam}

# 3. Deactivate seat
curl -X POST ${shDeactivateUrl} \\
  -H 'Accept: application/json' \\
  --data-urlencode ${shKeyParam} \\
  --data-urlencode ${shInstParam}`,

    typescript: `// Example base-URL change; verify your existing client before cutover
const LICENSE_API_BASE = ${jsBase}; // was: "https://api.lemonsqueezy.com"

export async function activateLicense(licenseKey: string, instanceName: string) {
  const res = await fetch(\`\${LICENSE_API_BASE}/v1/licenses/activate\`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      license_key: licenseKey,
      instance_name: instanceName,
    }),
  });
  const data = await res.json();
  if (!data.activated) throw new Error(data.error ?? "Activation failed");
  return data; // LS-style { activated, license_key, instance, meta } response
}

// Example:
await activateLicense(${jsKey}, ${jsName});`,

    swift: `// macOS / iOS Swift drop-in — replace only baseURL
import Foundation

let baseURL = URL(string: ${swBase})! // was: https://api.lemonsqueezy.com

func activateLicense(key: String, instanceName: String) async throws -> Data {
    var req = URLRequest(url: baseURL.appendingPathComponent("/v1/licenses/activate"))
    req.httpMethod = "POST"
    req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    var comps = URLComponents()
    comps.queryItems = [
        URLQueryItem(name: "license_key", value: key),
        URLQueryItem(name: "instance_name", value: instanceName),
    ]
    req.httpBody = comps.percentEncodedQuery?.data(using: .utf8)
    let (data, _) = try await URLSession.shared.data(for: req)
    return data
}

// Example:
// let response = try await activateLicense(key: ${swKey}, instanceName: ${swName})`,

    python: `# Python CLI / SaaS worker — replace only LICENSE_API_BASE
import urllib.parse, urllib.request, json

LICENSE_API_BASE = ${jsBase}  # was: "https://api.lemonsqueezy.com"

def activate_license(license_key: str, instance_name: str) -> dict:
    payload = urllib.parse.urlencode({
        "license_key": license_key,
        "instance_name": instance_name,
    }).encode("utf-8")
    req = urllib.request.Request(
        f"{LICENSE_API_BASE}/v1/licenses/activate",
        data=payload,
        headers={"Accept": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))

result = activate_license(${jsKey}, ${jsName})
print(result["activated"], result["instance"]["id"])`,
  };
}
