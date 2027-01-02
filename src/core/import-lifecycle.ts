import type { LicenseRecord, OrderLifecycleStatus, WebhookEventLog } from './types.ts';

function hasRefund(record: LicenseRecord): boolean {
  return record.order_status === 'refunded' || record.revoked_by_refund_at != null;
}

// Normalize explicit incoming terminal evidence before INSERT as well as UPDATE.
// A refund timestamp is not merely metadata; it must never coexist with active.
export function normalizeImportLifecycle(input: LicenseRecord): LicenseRecord {
  // Storage-only provenance is never accepted or echoed from a snapshot payload.
  const { snapshot_protection: _ignoredMarker, ...record } =
    input as LicenseRecord & { snapshot_protection?: unknown };
  if (!hasRefund(record) && record.order_status !== 'canceled') return record;
  return { ...record, status: 'disabled',
    order_status: hasRefund(record) ? 'refunded' : 'canceled' };
}

/**
 * Imports are snapshots, not authenticated payment events or an explicit
 * administrator reactivation. Protect local blocked state from stale imports.
 */
export function importLifecycle(existing: LicenseRecord | undefined, incoming: LicenseRecord) {
  const existingRefunded = Boolean(existing && hasRefund(existing));
  const incomingRefunded = hasRefund(incoming);
  const existingBlocked = Boolean(existing && (
    existing.status === 'disabled' || existing.order_status === 'canceled' || existingRefunded
  ));
  const orderStatus: OrderLifecycleStatus = existingRefunded || (existingBlocked && incomingRefunded)
    ? 'refunded'
    : existingBlocked
      ? existing?.order_status ?? 'paid'
      : incoming.order_status ?? (incoming.revoked_by_refund_at != null ? 'refunded' : 'paid');
  const disabledReason = existingBlocked
    ? !existingRefunded && incomingRefunded
      ? incoming.disabled_reason ?? existing?.disabled_reason ?? null
      : existing?.disabled_reason ?? incoming.disabled_reason ?? null
    : incoming.disabled_reason ?? null;
  return {
    preserveExistingOrder: existingBlocked,
    status: existingBlocked ? 'disabled' as const : incoming.status,
    order_status: orderStatus,
    disabled_reason: disabledReason,
    revoked_by_refund_at: existing?.revoked_by_refund_at ?? incoming.revoked_by_refund_at ?? null,
  };
}

// A recorded accepted payment is supplemental evidence of webhook-managed state, not a
// comparable snapshot timestamp. Import may not overwrite such a key.
export function isManagedPaymentLog(log: WebhookEventLog): boolean {
  return log.normalizedType === 'order_paid' && ['issued', 'reactivated', 'subscription_linked'].includes(log.actionTaken);
}

const ACCEPTED_PAYMENT_SQL = "normalized_type = 'order_paid' AND action_taken IN ('issued','reactivated','subscription_linked')";

// Call only with fixed SQL identifiers or bound/escaped key literals.
export function noProtectedSnapshotSql(keySql: string): string {
  return `NOT EXISTS (SELECT 1 FROM licenses AS protected_license WHERE protected_license.key = ${keySql} COLLATE NOCASE AND protected_license.snapshot_protection != 0)
    AND NOT EXISTS (SELECT 1 FROM webhook_events WHERE license_key = ${keySql} COLLATE NOCASE AND ${ACCEPTED_PAYMENT_SQL})`;
}

// Keep both native D1 imports and exported SQL on the same conflict-only
// policy as the in-memory store. All identifiers below are fixed by source.
const EXISTING_REFUND = "(licenses.order_status = 'refunded' OR licenses.revoked_by_refund_at IS NOT NULL)";
const INCOMING_REFUND = "(excluded.order_status = 'refunded' OR excluded.revoked_by_refund_at IS NOT NULL)";
const EXISTING_BLOCKED = `(licenses.status = 'disabled' OR licenses.order_status = 'canceled' OR ${EXISTING_REFUND})`;

export const importConflictSql = {
  status: `CASE WHEN ${EXISTING_BLOCKED} THEN 'disabled' ELSE excluded.status END`,
  orderStatus: `CASE WHEN ${EXISTING_REFUND} OR (${EXISTING_BLOCKED} AND ${INCOMING_REFUND}) THEN 'refunded' WHEN ${EXISTING_BLOCKED} THEN licenses.order_status ELSE excluded.order_status END`,
  disabledReason: `CASE WHEN ${EXISTING_BLOCKED} AND NOT ${EXISTING_REFUND} AND ${INCOMING_REFUND} THEN COALESCE(excluded.disabled_reason, licenses.disabled_reason) WHEN ${EXISTING_BLOCKED} THEN COALESCE(licenses.disabled_reason, excluded.disabled_reason) ELSE excluded.disabled_reason END`,
  externalOrder: `CASE WHEN ${EXISTING_BLOCKED} THEN licenses.external_order_id ELSE COALESCE(excluded.external_order_id, licenses.external_order_id) END`,
  externalSubscription: `CASE WHEN ${EXISTING_BLOCKED} THEN licenses.external_subscription_id ELSE COALESCE(excluded.external_subscription_id, licenses.external_subscription_id) END`,
};

type OrderColumn = 'order_id' | 'order_item_id' | 'payment_method' | 'billing_type';
export function preserveBlockedOrderColumn(column: OrderColumn): string {
  return `CASE WHEN ${EXISTING_BLOCKED} THEN licenses.${column} ELSE excluded.${column} END`;
}
