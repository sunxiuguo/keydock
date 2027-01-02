import { namespaceExternalRef, type KeyDockStore } from './store.ts';
import type {
  ApiResult,
  BillingType,
  LicenseInstanceRecord,
  LicenseRecord,
  LsActivateResponse,
  LsDeactivateResponse,
  LsInstanceView,
  LsLicenseKeyView,
  LsValidateResponse,
  MorProvider,
  NormalizedWebhookEvent,
  PaymentMethod,
  WebhookEventLog,
} from './types.ts';

function toLsTimestamp(iso: string): string {
  // Lemon Squeezy uses RFC 3339 timestamps with microsecond suffix (e.g., .000000Z)
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace(/\.\d{3}Z$/, '.000000Z');
}

function toLicenseView(record: LicenseRecord): LsLicenseKeyView {
  return {
    id: record.id,
    status: record.status,
    key: record.key,
    activation_limit: record.activation_limit,
    activation_usage: record.activation_usage,
    created_at: toLsTimestamp(record.created_at),
    expires_at: record.expires_at ? toLsTimestamp(record.expires_at) : null,
  };
}

function toInstanceView(inst: LicenseInstanceRecord): LsInstanceView {
  return {
    id: inst.id,
    name: inst.name,
    created_at: toLsTimestamp(inst.created_at),
  };
}

export function generateUuidV4(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function generateFormattedLicenseKey(prefix = 'KD'): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const chars: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    chars.push(alphabet[bytes[i] % alphabet.length]);
  }
  const body = `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}`;
  return prefix ? `${prefix}-${body}` : body;
}

export interface IssueLicenseInput {
  key?: string;
  customerEmail: string;
  customerName: string;
  productName: string;
  variantName: string;
  activationLimit?: number;
  expiresAt?: string | null;
  provider?: MorProvider;
  externalOrderId?: string | null;
  externalSubscriptionId?: string | null;
  paymentMethod?: PaymentMethod;
  billingType?: BillingType;
  storeId?: number;
  productId?: number;
  variantId?: number | null;
}

export class KeyDockLicenseEngine {
  private readonly store: KeyDockStore;
  private readonly nowFn: () => Date;

  constructor(store: KeyDockStore, options?: { now?: () => Date }) {
    this.store = store;
    this.nowFn = options?.now ?? (() => new Date());
  }

  /**
   * Compatibility handler for POST https://api.lemonsqueezy.com/v1/licenses/activate
   * Contract status codes:
   * - 422: missing required field (license_key / instance_name)
   * - 404: license key not found
   * - 400: license disabled / expired / activation limit reached
   * - 200: activated
   */
  async activate(input: {
    license_key?: string;
    instance_name?: string;
  }): Promise<ApiResult<LsActivateResponse>> {
    const key = input.license_key?.trim() ?? '';
    const instanceName = input.instance_name?.trim() ?? '';

    if (!key) {
      return {
        status: 422,
        body: { activated: false, error: 'The license_key field is required.' },
      };
    }
    if (!instanceName) {
      return {
        status: 422,
        body: { activated: false, error: 'The instance_name field is required.' },
      };
    }

    const nowIso = this.nowFn().toISOString();
    const instanceId = generateUuidV4();
    const result = await this.store.tryActivateInstance({
      key,
      instanceName,
      instanceId,
      nowIso,
    });

    if (!result.ok) {
      if (result.code === 'not_found') {
        return {
          status: 404,
          body: {
            activated: false,
            error: 'License key not found.',
          },
        };
      }
      if (result.code === 'disabled') {
        return {
          status: 400,
          body: {
            activated: false,
            error: 'This license key is disabled.',
            license_key: result.license ? toLicenseView(result.license) : undefined,
            meta: result.license?.meta,
          },
        };
      }
      if (result.code === 'expired') {
        return {
          status: 400,
          body: {
            activated: false,
            error: 'This license key has expired.',
            license_key: result.license ? toLicenseView(result.license) : undefined,
            meta: result.license?.meta,
          },
        };
      }
      return {
        status: 400,
        body: {
          activated: false,
          error: 'This license key has reached the activation limit.',
          license_key: result.license ? toLicenseView(result.license) : undefined,
          meta: result.license?.meta,
        },
      };
    }

    return {
      status: 200,
      body: {
        activated: true,
        error: null,
        license_key: toLicenseView(result.license),
        instance: toInstanceView(result.instance),
        meta: result.license.meta,
      },
    };
  }

  /**
   * Compatibility handler for POST https://api.lemonsqueezy.com/v1/licenses/validate
   * Contract status codes:
   * - 422: missing license_key
   * - 404: license key or instance not found
   * - 400: license disabled / expired
   * - 200: valid
   */
  async validate(input: {
    license_key?: string;
    instance_id?: string;
  }): Promise<ApiResult<LsValidateResponse>> {
    const key = input.license_key?.trim() ?? '';
    const instanceId = input.instance_id?.trim() ?? '';

    if (!key) {
      return {
        status: 422,
        body: { valid: false, error: 'The license_key field is required.' },
      };
    }

    let record = await this.store.getLicenseByKey(key);
    if (!record) {
      return {
        status: 404,
        body: { valid: false, error: 'License key not found.' },
      };
    }

    const nowMs = this.nowFn().getTime();
    if (record.status === 'disabled' || record.order_status === 'refunded') {
      return {
        status: 400,
        body: {
          valid: false,
          error: 'This license key is disabled.',
          license_key: toLicenseView(record),
          instance: null,
          meta: record.meta,
        },
      };
    }

    if (
      record.status === 'expired' ||
      (record.expires_at !== null && Date.parse(record.expires_at) <= nowMs)
    ) {
      const updated = await this.store.markExpired(key);
      if (updated) record = updated;
      return {
        status: 400,
        body: {
          valid: false,
          error: 'This license key has expired.',
          license_key: toLicenseView(record),
          instance: null,
          meta: record.meta,
        },
      };
    }

    let matchedInstance: LsInstanceView | null = null;
    if (instanceId) {
      const found = record.instances.find((i) => i.id === instanceId);
      if (!found) {
        return {
          status: 404,
          body: {
            valid: false,
            error: 'instance_id not found.',
            license_key: toLicenseView(record),
            instance: null,
            meta: record.meta,
          },
        };
      }
      matchedInstance = toInstanceView(found);
    }

    return {
      status: 200,
      body: {
        valid: true,
        error: null,
        license_key: toLicenseView(record),
        instance: matchedInstance,
        meta: record.meta,
      },
    };
  }

  /**
   * Compatibility handler for POST https://api.lemonsqueezy.com/v1/licenses/deactivate
   * Contract status codes:
   * - 422: missing required field (license_key / instance_id)
   * - 404: license key or instance not found
   * - 200: deactivated
   */
  async deactivate(input: {
    license_key?: string;
    instance_id?: string;
  }): Promise<ApiResult<LsDeactivateResponse>> {
    const key = input.license_key?.trim() ?? '';
    const instanceId = input.instance_id?.trim() ?? '';

    if (!key) {
      return {
        status: 422,
        body: { deactivated: false, error: 'The license_key field is required.' },
      };
    }
    if (!instanceId) {
      return {
        status: 422,
        body: { deactivated: false, error: 'The instance_id field is required.' },
      };
    }

    const result = await this.store.deactivateInstance({ key, instanceId });
    if (!result.ok) {
      if (result.code === 'license_not_found') {
        return {
          status: 404,
          body: { deactivated: false, error: 'License key not found.' },
        };
      }
      return {
        status: 404,
        body: {
          deactivated: false,
          error: 'instance_id not found.',
          license_key: result.license ? toLicenseView(result.license) : undefined,
          meta: result.license?.meta,
        },
      };
    }

    return {
      status: 200,
      body: {
        deactivated: true,
        error: null,
        license_key: toLicenseView(result.license),
        meta: result.license.meta,
      },
    };
  }

  async issueLicense(input: IssueLicenseInput): Promise<LicenseRecord> {
    return this.issueLicenseWithProvenance(input, false);
  }

  private async issueLicenseWithProvenance(input: IssueLicenseInput, verifiedPayment: boolean): Promise<LicenseRecord> {
    const nowIso = this.nowFn().toISOString();
    const provider = input.provider ?? 'manual';
    const explicitKey = input.key?.trim() || null;

    const maxAttempts = explicitKey ? 1 : 5;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const key = explicitKey ?? generateFormattedLicenseKey('KD');
      try {
        return await this.store.createLicense({
          key,
          status: 'inactive',
          activation_limit: input.activationLimit ?? 3,
          activation_usage: 0,
          created_at: nowIso,
          expires_at: input.expiresAt ?? null,
          meta: {
            store_id: input.storeId ?? 1001,
            order_id: 0,
            order_item_id: 0,
            product_id: input.productId ?? 501,
            product_name: input.productName,
            variant_id: input.variantId ?? null,
            variant_name: input.variantName,
            customer_id: 0,
            customer_name: input.customerName,
            customer_email: input.customerEmail,
          },
          instances: [],
          provider,
          external_order_id: namespaceExternalRef(provider, input.externalOrderId),
          external_subscription_id: namespaceExternalRef(provider, input.externalSubscriptionId),
          payment_method: input.paymentMethod ?? 'card',
          billing_type: input.billingType ?? 'one_time',
          disabled_reason: null,
          order_status: 'paid',
          revoked_by_refund_at: null,
        }, { verifiedPayment });
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!explicitKey && /UNIQUE/i.test(msg)) {
          continue;
        }
        throw err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error('Failed to issue unique license key.');
  }

  /**
   * Atomically claims and idempotently applies a verified, normalized MoR webhook event.
   * - Concurrent identical (provider, eventId) deliveries: exactly one wins; others get `duplicate_ignored`.
   * - Terminal refund protection: late out-of-order `order_paid` never resurrects a refunded license.
   * - Strict provider-namespaced matching: never falls back to revoking by customer_email.
   */
  async applyWebhookEvent(event: NormalizedWebhookEvent): Promise<WebhookEventLog> {
    const nowIso = this.nowFn().toISOString();
    const claimed = await this.store.claimWebhookEvent({
      provider: event.provider,
      eventId: event.eventId,
      rawEventType: event.rawEventType,
      normalizedType: event.type,
      processedAt: nowIso,
    });

    if (!claimed) {
      return {
        provider: event.provider,
        eventId: event.eventId,
        rawEventType: event.rawEventType,
        normalizedType: event.type,
        actionTaken: 'duplicate_ignored',
        licenseKey: null,
        processedAt: nowIso,
      };
    }

    try {
      if (event.type === 'pending_payment') {
        const log: WebhookEventLog = {
          provider: event.provider,
          eventId: event.eventId,
          rawEventType: event.rawEventType,
          normalizedType: event.type,
          actionTaken: 'pending_payment',
          licenseKey: null,
          processedAt: nowIso,
        };
        await this.store.finalizeWebhookEvent(log);
        return log;
      }

      if (event.type === 'partial_refund_ignored') {
        const log: WebhookEventLog = {
          provider: event.provider,
          eventId: event.eventId,
          rawEventType: event.rawEventType,
          normalizedType: event.type,
          actionTaken: 'partial_refund_ignored',
          licenseKey: null,
          processedAt: nowIso,
        };
        await this.store.finalizeWebhookEvent(log);
        return log;
      }

      if (event.type === 'ignored') {
        const log: WebhookEventLog = {
          provider: event.provider,
          eventId: event.eventId,
          rawEventType: event.rawEventType,
          normalizedType: event.type,
          actionTaken: 'ignored',
          licenseKey: null,
          processedAt: nowIso,
        };
        await this.store.finalizeWebhookEvent(log);
        return log;
      }

      if (event.type === 'order_paid') {
        const nsOrder = namespaceExternalRef(event.provider, event.externalOrderId);
        const nsSub = namespaceExternalRef(event.provider, event.externalSubscriptionId);

        // 1. Check refund tombstones first.
        // For Afdian, tombstones lock ONLY the refunded external_order_id (out_trade_no),
        // never permanently blacklisting afdian:${user_id}:${plan_id} so users can repurchase.
        const alreadyRefunded = await this.store.isExternalRefRefunded({
          provider: event.provider,
          orderId: event.externalOrderId,
          subscriptionId: event.provider === 'afdian' ? null : event.externalSubscriptionId,
        });

        if (alreadyRefunded) {
          const matched = await this.store.findLicenseByExternalRef({
            provider: event.provider,
            orderId: event.externalOrderId,
            subscriptionId: event.provider === 'afdian' ? null : event.externalSubscriptionId,
          });
          const log: WebhookEventLog = {
            provider: event.provider,
            eventId: event.eventId,
            rawEventType: event.rawEventType,
            normalizedType: event.type,
            actionTaken: 'refunded_terminal_ignored',
            licenseKey: matched?.key ?? null,
            processedAt: nowIso,
          };
          await this.store.finalizeWebhookEvent(log);
          return log;
        }

        const existing = await this.store.findLicenseByExternalRef({
          provider: event.provider,
          orderId: event.externalOrderId,
          subscriptionId: event.externalSubscriptionId,
        });

        let targetExisting = existing;
        if (
          targetExisting &&
          (targetExisting.order_status === 'refunded' || targetExisting.revoked_by_refund_at)
        ) {
          // Afdian repurchase with a brand-new out_trade_no issues a fresh license for the new order.
          const isAfdianNewOrderRepurchase =
            event.provider === 'afdian' &&
            Boolean(nsOrder) &&
            targetExisting.external_order_id !== nsOrder;
          if (isAfdianNewOrderRepurchase) {
            targetExisting = null;
          } else {
            const log: WebhookEventLog = {
              provider: event.provider,
              eventId: event.eventId,
              rawEventType: event.rawEventType,
              normalizedType: event.type,
              actionTaken: 'refunded_terminal_ignored',
              licenseKey: targetExisting.key,
              processedAt: nowIso,
            };
            await this.store.finalizeWebhookEvent(log);
            return log;
          }
        }

        // 2. Check subscription_canceled tombstone so stale out-of-order payments (<= canceledAt)
        // cannot resurrect a canceled subscription, even if cancel arrived before subscription link.
        const subToCheck =
          event.externalSubscriptionId ?? targetExisting?.external_subscription_id ?? null;
        if (subToCheck) {
          const canceledAt = await this.store.getSubscriptionCanceledAt({
            provider: event.provider,
            subscriptionId: subToCheck,
          });
          if (canceledAt) {
            const eventMs = Date.parse(event.occurredAt);
            const canceledMs = Date.parse(canceledAt);
            if (!Number.isFinite(eventMs) || eventMs <= canceledMs) {
              if (
                targetExisting &&
                targetExisting.order_status !== 'refunded' &&
                targetExisting.status !== 'disabled'
              ) {
                const canceledNsSub = namespaceExternalRef(event.provider, subToCheck);
                if (canceledNsSub && !targetExisting.external_subscription_id) {
                  await this.store.updateLicense({
                    ...targetExisting,
                    external_subscription_id: canceledNsSub,
                    billing_type: 'subscription',
                  });
                }
                await this.store.revokeLicense(
                  targetExisting.key,
                  `Revoked via prior ${event.provider} subscription cancellation (${canceledAt})`,
                  { orderStatus: 'canceled', refundedAt: null },
                );
              }
              const log: WebhookEventLog = {
                provider: event.provider,
                eventId: event.eventId,
                rawEventType: event.rawEventType,
                normalizedType: event.type,
                actionTaken: 'canceled_order_ignored',
                licenseKey: targetExisting?.key ?? null,
                processedAt: nowIso,
              };
              await this.store.finalizeWebhookEvent(log);
              return log;
            }
          }
        }

        if (targetExisting) {
          const linkedNewSubscription = Boolean(nsSub && !targetExisting.external_subscription_id);
          const nextActivationLimit =
            typeof event.activationLimit === 'number' &&
            Number.isFinite(event.activationLimit) &&
            event.activationLimit >= 0
              ? event.activationLimit
              : targetExisting.activation_limit;

          // Keep external_order_id synced with the latest payment_intent/order so subsequent
          // refunds match accurately, without downgrading a Stripe pi_ back to a cs_ session ID.
          const nextOrderId =
            nsOrder &&
            !(
              event.provider === 'stripe' &&
              targetExisting.external_order_id?.startsWith('stripe:pi_') &&
              nsOrder.startsWith('stripe:cs_')
            )
              ? nsOrder
              : (targetExisting.external_order_id ?? nsOrder);

          const updatedRecord: LicenseRecord = {
            ...targetExisting,
            status: targetExisting.activation_usage > 0 ? 'active' : 'inactive',
            activation_limit: nextActivationLimit,
            expires_at: event.expiresAt ?? targetExisting.expires_at,
            external_order_id: nextOrderId,
            external_subscription_id: nsSub ?? targetExisting.external_subscription_id ?? null,
            billing_type: nsSub ? 'subscription' : targetExisting.billing_type,
            disabled_reason: null,
            order_status: 'paid',
          };

          const saved = await this.store.updateLicense(updatedRecord, { verifiedPayment: true });
          if (saved.order_status === 'refunded' || saved.revoked_by_refund_at) {
            const log: WebhookEventLog = {
              provider: event.provider,
              eventId: event.eventId,
              rawEventType: event.rawEventType,
              normalizedType: event.type,
              actionTaken: 'refunded_terminal_ignored',
              licenseKey: saved.key,
              processedAt: nowIso,
            };
            await this.store.finalizeWebhookEvent(log);
            return log;
          }

          const log: WebhookEventLog = {
            provider: event.provider,
            eventId: event.eventId,
            rawEventType: event.rawEventType,
            normalizedType: event.type,
            actionTaken: linkedNewSubscription ? 'subscription_linked' : 'reactivated',
            licenseKey: saved.key,
            processedAt: nowIso,
          };
          await this.store.finalizeWebhookEvent(log);
          return log;
        }

        // Keys for webhook purchases are ALWAYS server-generated (never client-supplied)
        const created = await this.issueLicenseWithProvenance({
          customerEmail: event.customerEmail,
          customerName: event.customerName,
          productName: event.productName,
          variantName: event.variantName,
          activationLimit: event.activationLimit,
          expiresAt: event.expiresAt,
          provider: event.provider,
          externalOrderId: event.externalOrderId,
          externalSubscriptionId: event.externalSubscriptionId,
          paymentMethod: event.paymentMethod,
          billingType: event.billingType,
        }, true);

        const log: WebhookEventLog = {
          provider: event.provider,
          eventId: event.eventId,
          rawEventType: event.rawEventType,
          normalizedType: event.type,
          actionTaken:
            created.order_status === 'refunded' || created.revoked_by_refund_at
              ? 'refunded_terminal_ignored'
              : 'issued',
          licenseKey: created.key,
          processedAt: nowIso,
        };
        await this.store.finalizeWebhookEvent(log);
        return log;
      }

      // refunded, payment_failed, or subscription_canceled -> strict (provider, external_id) match ONLY
      if (event.type === 'refunded' || event.type === 'payment_failed') {
        await this.store.markExternalRefRefunded({
          provider: event.provider,
          orderId: event.externalOrderId,
          subscriptionId: event.provider === 'afdian' ? null : event.externalSubscriptionId,
          refundedAt: nowIso,
        });
      } else if (event.type === 'subscription_canceled' && event.externalSubscriptionId) {
        const canceledMs = Date.parse(event.occurredAt);
        const canceledAt = Number.isFinite(canceledMs)
          ? new Date(canceledMs).toISOString()
          : nowIso;
        await this.store.markSubscriptionCanceled({
          provider: event.provider,
          subscriptionId: event.externalSubscriptionId,
          canceledAt,
        });
      }

      const target = await this.store.findLicenseByExternalRef({
        provider: event.provider,
        orderId: event.externalOrderId,
        subscriptionId: event.externalSubscriptionId,
      });

      if (!target) {
        const log: WebhookEventLog = {
          provider: event.provider,
          eventId: event.eventId,
          rawEventType: event.rawEventType,
          normalizedType: event.type,
          actionTaken: 'not_found_no_op',
          licenseKey: null,
          processedAt: nowIso,
        };
        await this.store.finalizeWebhookEvent(log);
        return log;
      }

      const reason =
        event.type === 'refunded'
          ? `Revoked via ${event.provider} full refund (${event.eventId})`
          : event.type === 'payment_failed'
            ? `Revoked via ${event.provider} async payment failure (${event.eventId})`
            : `Revoked via ${event.provider} subscription cancellation (${event.eventId})`;

      const isTerminalRefund = event.type === 'refunded' || event.type === 'payment_failed';
      await this.store.revokeLicense(target.key, reason, {
        orderStatus: isTerminalRefund ? 'refunded' : 'canceled',
        refundedAt: isTerminalRefund ? nowIso : null,
      });

      const log: WebhookEventLog = {
        provider: event.provider,
        eventId: event.eventId,
        rawEventType: event.rawEventType,
        normalizedType: event.type,
        actionTaken: 'revoked',
        licenseKey: target.key,
        processedAt: nowIso,
      };
      await this.store.finalizeWebhookEvent(log);
      return log;
    } catch (err) {
      try {
        await this.store.releaseWebhookEventClaim(event.provider, event.eventId);
      } catch {
        // Best-effort lock release; rethrow original processing error.
      }
      throw err;
    }
  }
}
