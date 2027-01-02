export type LicenseStatus = 'inactive' | 'active' | 'expired' | 'disabled';

export type OrderLifecycleStatus = 'paid' | 'refunded' | 'canceled';

export type MorProvider =
  | 'lemon_squeezy'
  | 'creem'
  | 'stripe'
  | 'paddle'
  | 'afdian'
  | 'manual';

export type WebhookProvider = 'creem' | 'stripe' | 'paddle' | 'afdian';

export type PaymentMethod =
  | 'card'
  | 'paypal'
  | 'apple_pay'
  | 'alipay'
  | 'wechat_pay'
  | 'sepa'
  | 'unknown';

export type BillingType = 'one_time' | 'subscription';

export interface LicenseInstanceRecord {
  id: string;
  license_key_id: number;
  name: string;
  created_at: string;
}

export interface LicenseMeta {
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
}

export interface LicenseRecord {
  id: number;
  key: string;
  status: LicenseStatus;
  /** 0 or null means unlimited activations (matches Lemon Squeezy contract). */
  activation_limit: number;
  activation_usage: number;
  created_at: string;
  expires_at: string | null;
  meta: LicenseMeta;
  instances: LicenseInstanceRecord[];
  provider: MorProvider;
  external_order_id?: string | null;
  external_subscription_id?: string | null;
  payment_method: PaymentMethod;
  billing_type: BillingType | 'unknown';
  disabled_reason?: string | null;
  order_status?: OrderLifecycleStatus;
  revoked_by_refund_at?: string | null;
}

/** Lemon Squeezy License API exact wire shapes */
export interface LsLicenseKeyView {
  id: number;
  status: LicenseStatus;
  key: string;
  activation_limit: number;
  activation_usage: number;
  created_at: string;
  expires_at: string | null;
}

export interface LsInstanceView {
  id: string;
  name: string;
  created_at: string;
}

export interface LsActivateResponse {
  activated: boolean;
  error: string | null;
  license_key?: LsLicenseKeyView;
  instance?: LsInstanceView;
  meta?: LicenseMeta;
}

export interface LsValidateResponse {
  valid: boolean;
  error: string | null;
  license_key?: LsLicenseKeyView;
  instance?: LsInstanceView | null;
  meta?: LicenseMeta;
}

export interface LsDeactivateResponse {
  deactivated: boolean;
  error: string | null;
  license_key?: LsLicenseKeyView;
  meta?: LicenseMeta;
}

export interface ApiResult<T> {
  status: number;
  body: T;
}

/** Offline Ed25519 licensing types */
export interface Ed25519KeyPair {
  keyId: string;
  algorithm: 'Ed25519';
  privateKeyHex: string;
  publicKeyHex: string;
  createdAt: string;
}

export interface OfflineLicenseClaims {
  kid: string;
  lic: string;
  sub: string;
  prd: string;
  tier: string;
  seats: number;
  feat: string[];
  iat: number;
  exp: number | null;
  mid: string | null;
}

export interface SignedOfflineToken {
  token: string;
  payload: OfflineLicenseClaims;
  signatureBase64Url: string;
  bytesLength: number;
}

export interface OfflineVerificationResult {
  valid: boolean;
  reason:
    | 'ok'
    | 'malformed_token'
    | 'invalid_signature'
    | 'invalid_payload'
    | 'expired'
    | 'machine_mismatch';
  error: string | null;
  payload: OfflineLicenseClaims | null;
}

/** Server-side plan catalog entry so entitlements never trust client-mutable fields */
export interface PlanCatalogEntry {
  productName?: string;
  variantName?: string;
  activationLimit: number;
  durationDays?: number | null;
  billingType?: BillingType;
}

export type PlanCatalog = Record<string, PlanCatalogEntry>;

/** Authoritative Afdian order returned by official query-order verification */
export interface AfdianVerifiedOrder {
  out_trade_no: string;
  user_id: string;
  plan_id?: string;
  plan_title?: string;
  month?: number;
  total_amount?: string | number;
  status: number;
  remark?: string;
  user_name?: string;
  pay_type?: string;
  customer_email?: string;
}

export type AfdianOrderVerifier = (
  outTradeNo: string,
) => Promise<{ ok: boolean; order?: AfdianVerifiedOrder | null; error?: string }>;

/** Multi-MoR Webhook types */
export type NormalizedEventType =
  | 'order_paid'
  | 'refunded'
  | 'subscription_canceled'
  | 'payment_failed'
  | 'pending_payment'
  | 'partial_refund_ignored'
  | 'ignored';

export interface NormalizedWebhookEvent {
  provider: WebhookProvider;
  eventId: string;
  rawEventType: string;
  type: NormalizedEventType;
  occurredAt: string;
  customerEmail: string;
  customerName: string;
  productName: string;
  variantName: string;
  priceId?: string | null;
  productId?: string | null;
  externalOrderId: string | null;
  externalSubscriptionId: string | null;
  amountCents: number;
  currency: string;
  activationLimit?: number;
  billingType: BillingType;
  paymentMethod: PaymentMethod;
  expiresAt: string | null;
}

export interface WebhookVerificationResult {
  verified: boolean;
  error: string | null;
  event: NormalizedWebhookEvent | null;
}

export type WebhookActionTaken =
  | 'issued'
  | 'reactivated'
  | 'subscription_linked'
  | 'revoked'
  | 'duplicate_ignored'
  | 'ignored'
  | 'pending_payment'
  | 'partial_refund_ignored'
  | 'refunded_terminal_ignored'
  | 'canceled_order_ignored'
  | 'not_found_no_op';

export interface WebhookEventLog {
  provider: WebhookProvider;
  eventId: string;
  rawEventType: string;
  normalizedType: NormalizedEventType;
  actionTaken: WebhookActionTaken;
  licenseKey: string | null;
  processedAt: string;
}

/** Migration Audit types */
export type AuditBucket =
  | 'active_seamless'
  | 'instances_missing_uuid'
  | 'activation_limit_reached'
  | 'paypal_rebind_risk'
  | 'billing_metadata_unknown'
  | 'expired_or_disabled';

export type AuditRiskFlag =
  | 'instances_missing_uuid'
  | 'activation_limit_reached'
  | 'paypal_rebind_risk'
  | 'billing_metadata_unknown'
  | 'expired'
  | 'disabled';

export interface AuditedLicense {
  record: LicenseRecord;
  bucket: AuditBucket;
  risks: AuditRiskFlag[];
  recommendedAction: string;
}

export interface MigrationAuditSummary {
  totalKeys: number;
  activeMigratableCount: number;
  seamlessCount: number;
  seamlessRatePct: number;
  missingInstanceUuidCount: number;
  activationLimitReachedCount: number;
  paypalRebindRiskCount: number;
  billingMetadataUnknownCount: number;
  expiredOrDisabledCount: number;
  totalActiveInstances: number;
  keygenAnnualSavingsUsd: number;
  keygenWithCustomDomainSavingsUsd: number;
  referenceDate: string;
  sourceFormat: 'csv' | 'json_ls_api' | 'json_array' | 'json_seed';
}

export interface MigrationAuditReport {
  summary: MigrationAuditSummary;
  items: AuditedLicense[];
  warnings: string[];
}

export interface KeyDockSeedDocument {
  schema: 'keydock.seed.v1';
  generated_at: string;
  source: 'lemon_squeezy_migration';
  summary: {
    total_licenses: number;
    active_migratable: number;
    missing_instance_uuid: number;
    paypal_rebind_risk: number;
    billing_metadata_unknown: number;
    activation_limit_reached: number;
  };
  licenses: LicenseRecord[];
}
