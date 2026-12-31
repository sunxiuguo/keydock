import { describe, expect, it } from 'vitest';
import {
  buildSignedWebhookFixture,
  createAfdianQueryOrderVerifier,
  InMemoryLicenseStore,
  KeyDockLicenseEngine,
  md5Hex,
  signAfdianWebhook,
  signCreemWebhook,
  signPaddleWebhook,
  signStripeWebhook,
  verifyAndNormalizeWebhook,
} from '../src/core/index.ts';
import type { PlanCatalog, WebhookProvider } from '../src/core/types.ts';

describe('Multi-MoR Unified Webhook Adapters (Creem, Stripe, Paddle, Afdian)', () => {
  const providers: WebhookProvider[] = ['creem', 'stripe', 'paddle', 'afdian'];
  const fixedNowSec = Math.floor(Date.parse('2026-12-31T12:00:00Z') / 1000);

  for (const provider of providers) {
    it(`verifies signature, issues on order_paid, and revokes on refunded for ${provider}`, async () => {
      const store = new InMemoryLicenseStore();
      const engine = new KeyDockLicenseEngine(store);
      const orderId = `ord_test_${provider}_101`;
      const subId = `sub_test_${provider}_202`;

      const paidFixture = await buildSignedWebhookFixture(provider, 'order_paid', {
        orderId,
        subscriptionId: subId,
        nowSec: fixedNowSec,
      });

      const paidVerified = await verifyAndNormalizeWebhook({
        provider,
        rawBody: paidFixture.rawBody,
        headers: paidFixture.headers,
        secret: paidFixture.secret,
        nowSec: fixedNowSec,
      });
      expect(paidVerified.verified).toBe(true);
      expect(paidVerified.event?.type).toBe('order_paid');

      const issueLog = await engine.applyWebhookEvent(paidVerified.event!);
      expect(issueLog.actionTaken).toBe('issued');
      expect(issueLog.licenseKey).toBeTruthy();

      // Idempotency: replaying exact eventId returns duplicate_ignored
      const dupLog = await engine.applyWebhookEvent(paidVerified.event!);
      expect(dupLog.actionTaken).toBe('duplicate_ignored');

      // Full refund -> revokes
      const refundFixture = await buildSignedWebhookFixture(provider, 'refunded', {
        orderId,
        subscriptionId: subId,
        nowSec: fixedNowSec + 10,
      });
      const refundVerified = await verifyAndNormalizeWebhook({
        provider,
        rawBody: refundFixture.rawBody,
        headers: refundFixture.headers,
        secret: refundFixture.secret,
        nowSec: fixedNowSec + 10,
      });
      expect(refundVerified.verified).toBe(true);
      expect(refundVerified.event?.type).toBe('refunded');

      const revokeLog = await engine.applyWebhookEvent(refundVerified.event!);
      expect(revokeLog.actionTaken).toBe('revoked');
      expect(revokeLog.licenseKey).toBe(issueLog.licenseKey);

      const stored = await store.getLicenseByKey(issueLog.licenseKey!);
      expect(stored?.status).toBe('disabled');
    });

    it(`rejects forged signature for ${provider}`, async () => {
      const fixture = await buildSignedWebhookFixture(provider, 'order_paid', {
        nowSec: fixedNowSec,
      });
      const res = await verifyAndNormalizeWebhook({
        provider,
        rawBody: fixture.rawBody,
        headers: fixture.headers,
        secret: 'wrong_secret_xyz',
        nowSec: fixedNowSec,
      });
      expect(res.verified).toBe(false);
      expect(res.event).toBeNull();
    });
  }

  it('rejects replayed Stripe webhooks outside timestamp tolerance', async () => {
    const body = JSON.stringify({ id: 'evt_old', type: 'checkout.session.completed', data: { object: {} } });
    const oldTs = fixedNowSec - 900;
    const header = await signStripeWebhook(body, 'whsec_test', oldTs);

    const res = await verifyAndNormalizeWebhook({
      provider: 'stripe',
      rawBody: body,
      headers: { 'stripe-signature': header },
      secret: 'whsec_test',
      nowSec: fixedNowSec,
      toleranceSec: 300,
    });
    expect(res.verified).toBe(false);
    expect(res.error).toContain('tolerance');
  });

  it('P0 #2: rejects inbound Afdian MD5 sign & unsigned callbacks fail-closed; verifies via official query-order or HMAC gateway', async () => {
    expect(md5Hex('hello')).toBe('5d41402abc4b2a76b9719d911017c592');
    const secret = 'afdian_token_secret';
    const userId = 'u_12345';
    const ts = fixedNowSec;
    const params = JSON.stringify({ page: 1 });
    // Old broken MD5 sign did NOT cover data.order!
    const forgedSign = md5Hex(`${secret}params${params}ts${ts}user_id${userId}`);

    const forgedBody = JSON.stringify({
      ec: 200,
      user_id: userId,
      ts,
      params,
      sign: forgedSign,
      data: {
        type: 'order',
        order: {
          out_trade_no: '202612319999',
          user_id: userId,
          plan_id: 'plan_pro',
          plan_title: 'Forged Order',
          total_amount: '0.01',
          status: 2,
          remark: 'attacker@evil.dev',
        },
      },
    });

    // 1. Without x-afdian-signature AND without query-order verifier -> MUST fail-closed!
    const rejectedNoVerifier = await verifyAndNormalizeWebhook({
      provider: 'afdian',
      rawBody: forgedBody,
      headers: {},
      secret,
      nowSec: fixedNowSec,
    });
    expect(rejectedNoVerifier.verified).toBe(false);
    expect(rejectedNoVerifier.event).toBeNull();

    // 2. Native callback WITH query-order verifier returning unpaid status -> REJECTED!
    const rejectedUnpaid = await verifyAndNormalizeWebhook({
      provider: 'afdian',
      rawBody: forgedBody,
      headers: {},
      secret: '',
      afdianOrderVerifier: async (tradeNo) => ({
        ok: false,
        order: { out_trade_no: tradeNo, user_id: userId, status: 0 },
        error: 'Order not paid',
      }),
    });
    expect(rejectedUnpaid.verified).toBe(false);

    // 3. Native callback WITH official createAfdianQueryOrderVerifier hitting mock Afdian API -> VERIFIED with server-authoritative order!
    const mockFetch: typeof fetch = async (_url, init) => {
      const reqBody = JSON.parse(String(init?.body)) as { user_id: string; params: string; ts: number; sign: string };
      expect(reqBody.user_id).toBe('creator_01');
      expect(reqBody.sign).toBe(
        md5Hex(`afd_api_tokparams${reqBody.params}ts${reqBody.ts}user_idcreator_01`),
      );
      return new Response(
        JSON.stringify({
          ec: 200,
          em: '',
          data: {
            list: [
              {
                out_trade_no: '202612319999',
                user_id: 'real_buyer_88',
                plan_id: 'plan_studio',
                plan_title: 'DeskFlow Studio',
                month: 1,
                total_amount: '129.00',
                status: 2,
                remark: 'real@china.dev',
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const verifier = createAfdianQueryOrderVerifier({
      userId: 'creator_01',
      token: 'afd_api_tok',
      fetchFn: mockFetch,
      nowSec: () => fixedNowSec,
    });

    const verifiedNative = await verifyAndNormalizeWebhook({
      provider: 'afdian',
      rawBody: forgedBody,
      headers: {},
      secret: '',
      afdianOrderVerifier: verifier,
    });
    expect(verifiedNative.verified).toBe(true);
    // Authoritative server order fields replace tampered webhook body fields!
    expect(verifiedNative.event?.customerEmail).toBe('real@china.dev');
    expect(verifiedNative.event?.amountCents).toBe(12900);
    expect(verifiedNative.event?.externalSubscriptionId).toBe('real_buyer_88:plan_studio');
    expect(verifiedNative.event?.eventId).toBe('202612319999_order_2');

    // Unsigned native callback spoofing data.type="refund" MUST be rejected even if query-order succeeds!
    const spoofedNativeRefund = await verifyAndNormalizeWebhook({
      provider: 'afdian',
      rawBody: JSON.stringify({
        ec: 200,
        data: { type: 'refund', order: { out_trade_no: '202612319999', status: -1 } },
      }),
      headers: {},
      secret: '',
      afdianOrderVerifier: verifier,
    });
    expect(spoofedNativeRefund.verified).toBe(false);

    // 4. Signed gateway mode (HMAC-SHA256 covering full rawBody)
    const { hmacHeader } = await signAfdianWebhook(forgedBody, secret);
    const verifiedGateway = await verifyAndNormalizeWebhook({
      provider: 'afdian',
      rawBody: forgedBody,
      headers: { 'x-afdian-signature': hmacHeader },
      secret,
    });
    expect(verifiedGateway.verified).toBe(true);
  });

  it('P0 #3: ignores attacker-controlled Paddle custom_data and resolves entitlements strictly from server planCatalog', async () => {
    const secret = 'pdl_secret_catalog';
    const planCatalog: PlanCatalog = {
      pri_indie_2seats: {
        productName: 'DeskFlow Indie',
        variantName: 'Indie · 2 Macs',
        activationLimit: 2,
        durationDays: 365,
      },
    };

    const rawBody = JSON.stringify({
      event_id: 'evt_pdl_tamper_01',
      event_type: 'transaction.completed',
      occurred_at: '2026-12-31T12:00:00Z',
      data: {
        id: 'txn_pdl_001',
        currency_code: 'USD',
        details: { totals: { total: '2900', currency_code: 'USD' } },
        items: [
          {
            price: {
              id: 'pri_indie_2seats',
              product_id: 'pro_deskflow',
              name: 'DeskFlow Indie',
              description: '2 Macs',
            },
          },
        ],
        customer: { email: 'buyer@paddle.dev', name: 'Buyer' },
        custom_data: {
          license_key: 'HACKED-LIFETIME-KEY',
          activation_limit: 9999,
          expires_at: '2099-12-31T00:00:00Z',
          status: 'active',
        },
      },
    });

    const sig = await signPaddleWebhook(rawBody, secret, fixedNowSec);
    const verified = await verifyAndNormalizeWebhook({
      provider: 'paddle',
      rawBody,
      headers: { 'paddle-signature': sig },
      secret,
      nowSec: fixedNowSec,
      planCatalog,
    });

    expect(verified.verified).toBe(true);
    expect(verified.event?.activationLimit).toBe(2);
    expect(verified.event?.expiresAt).toBe('2027-12-31T12:00:00.000Z');
    expect(verified.event?.productName).toBe('DeskFlow Indie');

    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);
    const log = await engine.applyWebhookEvent(verified.event!);
    expect(log.actionTaken).toBe('issued');
    expect(log.licenseKey).not.toBe('HACKED-LIFETIME-KEY');
    expect(log.licenseKey?.startsWith('KD-')).toBe(true);

    const issued = await store.getLicenseByKey(log.licenseKey!);
    expect(issued?.activation_limit).toBe(2);
  });

  it('P1 #10 & P1 #11: enforces Stripe payment_status, async payments, Basil+ invoice parent.subscription_details, and full-refund-only revocation', async () => {
    const secret = 'whsec_stripe_advanced';
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);

    // 1. Unpaid checkout.session.completed -> pending_payment, NO key issued
    const unpaidBody = JSON.stringify({
      id: 'evt_unpaid_1',
      type: 'checkout.session.completed',
      created: fixedNowSec,
      data: {
        object: {
          id: 'cs_async_1',
          payment_intent: 'pi_async_1',
          payment_status: 'unpaid',
          mode: 'payment',
          amount_total: 4900,
          currency: 'eur',
          customer_details: { email: 'sepa@eu.dev', name: 'SEPA User' },
        },
      },
    });
    const unpaidRes = await verifyAndNormalizeWebhook({
      provider: 'stripe',
      rawBody: unpaidBody,
      headers: { 'stripe-signature': await signStripeWebhook(unpaidBody, secret, fixedNowSec) },
      secret,
      nowSec: fixedNowSec,
    });
    expect(unpaidRes.event?.type).toBe('pending_payment');
    const unpaidLog = await engine.applyWebhookEvent(unpaidRes.event!);
    expect(unpaidLog.actionTaken).toBe('pending_payment');
    expect(await store.listLicenses()).toHaveLength(0);

    // 2. checkout.session.async_payment_succeeded -> issues key
    const asyncOkBody = JSON.stringify({
      id: 'evt_async_ok_1',
      type: 'checkout.session.async_payment_succeeded',
      created: fixedNowSec + 5,
      data: {
        object: {
          id: 'cs_async_1',
          payment_intent: 'pi_async_1',
          payment_status: 'paid',
          mode: 'payment',
          amount_total: 4900,
          currency: 'eur',
          customer_details: { email: 'sepa@eu.dev', name: 'SEPA User' },
        },
      },
    });
    const asyncOkRes = await verifyAndNormalizeWebhook({
      provider: 'stripe',
      rawBody: asyncOkBody,
      headers: { 'stripe-signature': await signStripeWebhook(asyncOkBody, secret, fixedNowSec + 5) },
      secret,
      nowSec: fixedNowSec + 5,
    });
    const asyncOkLog = await engine.applyWebhookEvent(asyncOkRes.event!);
    expect(asyncOkLog.actionTaken).toBe('issued');
    const sepaKey = asyncOkLog.licenseKey!;

    // 3. Partial charge.refunded MUST be ignored (license stays active/inactive)
    const partialRefundBody = JSON.stringify({
      id: 'evt_partial_refund',
      type: 'charge.refunded',
      created: fixedNowSec + 10,
      data: {
        object: {
          id: 'ch_async_1',
          payment_intent: 'pi_async_1',
          amount: 4900,
          amount_refunded: 1500,
          refunded: false,
          currency: 'eur',
        },
      },
    });
    const partialRes = await verifyAndNormalizeWebhook({
      provider: 'stripe',
      rawBody: partialRefundBody,
      headers: { 'stripe-signature': await signStripeWebhook(partialRefundBody, secret, fixedNowSec + 10) },
      secret,
      nowSec: fixedNowSec + 10,
    });
    expect(partialRes.event?.type).toBe('partial_refund_ignored');
    const partialLog = await engine.applyWebhookEvent(partialRes.event!);
    expect(partialLog.actionTaken).toBe('partial_refund_ignored');
    expect((await store.getLicenseByKey(sepaKey))?.status).toBe('inactive');

    // 4. Async payment failed -> revokes / refuses
    const asyncFailBody = JSON.stringify({
      id: 'evt_async_fail',
      type: 'checkout.session.async_payment_failed',
      created: fixedNowSec + 15,
      data: {
        object: {
          id: 'cs_async_2',
          payment_intent: 'pi_async_2',
          customer_details: { email: 'fail@eu.dev' },
        },
      },
    });
    const asyncFailRes = await verifyAndNormalizeWebhook({
      provider: 'stripe',
      rawBody: asyncFailBody,
      headers: { 'stripe-signature': await signStripeWebhook(asyncFailBody, secret, fixedNowSec + 15) },
      secret,
      nowSec: fixedNowSec + 15,
    });
    expect(asyncFailRes.event?.type).toBe('payment_failed');
    expect((await engine.applyWebhookEvent(asyncFailRes.event!)).actionTaken).toBe('not_found_no_op');

    // 5. Stripe Basil+ Invoice `parent.subscription_details.subscription` renews SAME license without duplicate issuance
    const initialSubBody = JSON.stringify({
      id: 'evt_sub_init',
      type: 'checkout.session.completed',
      created: fixedNowSec,
      data: {
        object: {
          id: 'cs_sub_1',
          payment_intent: 'pi_sub_1',
          subscription: 'sub_basil_888',
          payment_status: 'paid',
          mode: 'subscription',
          amount_total: 1900,
          currency: 'usd',
          customer_details: { email: 'sub@stripe.dev', name: 'Sub User' },
        },
      },
    });
    const initLog = await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'stripe',
          rawBody: initialSubBody,
          headers: { 'stripe-signature': await signStripeWebhook(initialSubBody, secret, fixedNowSec) },
          secret,
          nowSec: fixedNowSec,
        })
      ).event!,
    );
    expect(initLog.actionTaken).toBe('issued');

    const renewalPeriodEnd = Math.floor(Date.parse('2027-02-28T00:00:00Z') / 1000);
    const basilInvoiceBody = JSON.stringify({
      id: 'evt_inv_basil_2',
      type: 'invoice.paid',
      created: fixedNowSec + 20,
      data: {
        object: {
          id: 'in_basil_renewal_2',
          // Note: NO top-level `subscription` field (Stripe 2025+ Basil schema)
          parent: {
            type: 'subscription_details',
            subscription_details: {
              subscription: 'sub_basil_888',
            },
          },
          lines: {
            data: [{ period: { end: renewalPeriodEnd } }],
          },
          amount_paid: 1900,
          currency: 'usd',
          customer_email: 'sub@stripe.dev',
        },
      },
    });
    const basilVerified = await verifyAndNormalizeWebhook({
      provider: 'stripe',
      rawBody: basilInvoiceBody,
      headers: { 'stripe-signature': await signStripeWebhook(basilInvoiceBody, secret, fixedNowSec + 20) },
      secret,
      nowSec: fixedNowSec + 20,
    });
    expect(basilVerified.event?.externalSubscriptionId).toBe('sub_basil_888');
    const renewLog = await engine.applyWebhookEvent(basilVerified.event!);
    expect(renewLog.actionTaken).toBe('reactivated');
    expect(renewLog.licenseKey).toBe(initLog.licenseKey);
    expect((await store.getLicenseByKey(initLog.licenseKey!))?.expires_at).toBe(
      '2027-02-28T00:00:00.000Z',
    );
  });

  it('P1 #12: parses Creem checkout.completed and top-level subscription.paid / subscription.canceled onto the same key', async () => {
    const secret = 'creem_sub_secret';
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);

    // 1. Initial checkout.completed with nested order.id + subscription.id
    const checkoutBody = JSON.stringify({
      id: 'evt_creem_init',
      eventType: 'checkout.completed',
      created_at: '2026-12-31T12:00:00Z',
      object: {
        id: 'ch_001',
        order: { id: 'ord_creem_sub_1', amount: 1900, currency: 'USD' },
        subscription: {
          id: 'sub_creem_999',
          current_period_end_date: '2027-01-31T12:00:00Z',
        },
        product: { id: 'prod_1', name: 'DeskFlow', variant_name: 'Pro Monthly' },
        customer: { email: 'creem@sub.dev', name: 'Creem Sub' },
      },
    });
    const initLog = await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'creem',
          rawBody: checkoutBody,
          headers: { 'creem-signature': await signCreemWebhook(checkoutBody, secret) },
          secret,
        })
      ).event!,
    );
    expect(initLog.actionTaken).toBe('issued');

    // 2. Renewal subscription.paid with TOP-LEVEL object.id and object.current_period_end_date
    const renewBody = JSON.stringify({
      id: 'evt_creem_renew',
      eventType: 'subscription.paid',
      created_at: '2027-01-31T12:00:00Z',
      object: {
        id: 'sub_creem_999',
        object: 'subscription',
        current_period_end_date: '2027-02-28T12:00:00Z',
        product: { id: 'prod_1', name: 'DeskFlow' },
        customer: { email: 'creem@sub.dev', name: 'Creem Sub' },
      },
    });
    const renewVerified = await verifyAndNormalizeWebhook({
      provider: 'creem',
      rawBody: renewBody,
      headers: { 'creem-signature': await signCreemWebhook(renewBody, secret) },
      secret,
    });
    expect(renewVerified.event?.externalSubscriptionId).toBe('sub_creem_999');
    expect(renewVerified.event?.expiresAt).toBe('2027-02-28T12:00:00Z');

    const renewLog = await engine.applyWebhookEvent(renewVerified.event!);
    expect(renewLog.actionTaken).toBe('reactivated');
    expect(renewLog.licenseKey).toBe(initLog.licenseKey);
    expect(await store.listLicenses()).toHaveLength(1);
    expect((await store.getLicenseByKey(initLog.licenseKey!))?.expires_at).toBe(
      '2027-02-28T12:00:00Z',
    );

    // 3. Cancellation subscription.canceled with TOP-LEVEL object.id -> revokes exact same key
    const cancelBody = JSON.stringify({
      id: 'evt_creem_cancel',
      eventType: 'subscription.canceled',
      created_at: '2027-02-15T12:00:00Z',
      object: { id: 'sub_creem_999', status: 'canceled' },
    });
    const cancelLog = await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'creem',
          rawBody: cancelBody,
          headers: { 'creem-signature': await signCreemWebhook(cancelBody, secret) },
          secret,
        })
      ).event!,
    );
    expect(cancelLog.actionTaken).toBe('revoked');
    expect(cancelLog.licenseKey).toBe(initLog.licenseKey);
  });

  it('P1 #13: backfills Paddle subscription_id on transaction.completed and only revokes approved refunds', async () => {
    const secret = 'paddle_sub_secret';
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);

    // 1. transaction.paid arrives without subscription_id yet
    const paidBody = JSON.stringify({
      event_id: 'evt_pdl_paid_1',
      event_type: 'transaction.paid',
      occurred_at: '2026-12-31T12:00:00Z',
      data: {
        id: 'txn_sub_700',
        subscription_id: null,
        currency_code: 'USD',
        items: [{ price: { id: 'pri_pro', name: 'DeskFlow Pro' } }],
        customer: { email: 'sub@paddle.dev', name: 'Paddle Sub' },
      },
    });
    const paidLog = await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'paddle',
          rawBody: paidBody,
          headers: { 'paddle-signature': await signPaddleWebhook(paidBody, secret, fixedNowSec) },
          secret,
          nowSec: fixedNowSec,
        })
      ).event!,
    );
    expect(paidLog.actionTaken).toBe('issued');
    const key = paidLog.licenseKey!;
    expect((await store.getLicenseByKey(key))?.external_subscription_id).toBeNull();

    // 2. transaction.completed arrives with same transaction id + newly provisioned subscription_id -> backfills!
    const completedBody = JSON.stringify({
      event_id: 'evt_pdl_completed_1',
      event_type: 'transaction.completed',
      occurred_at: '2026-12-31T12:00:05Z',
      data: {
        id: 'txn_sub_700',
        subscription_id: 'sub_pdl_700',
        billing_period: { ends_at: '2027-01-31T12:00:00Z' },
        currency_code: 'USD',
        items: [{ price: { id: 'pri_pro', name: 'DeskFlow Pro' } }],
      },
    });
    const compLog = await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'paddle',
          rawBody: completedBody,
          headers: {
            'paddle-signature': await signPaddleWebhook(completedBody, secret, fixedNowSec + 5),
          },
          secret,
          nowSec: fixedNowSec + 5,
        })
      ).event!,
    );
    expect(compLog.actionTaken).toBe('subscription_linked');
    expect(compLog.licenseKey).toBe(key);
    expect(await store.listLicenses()).toHaveLength(1);
    expect((await store.getLicenseByKey(key))?.external_subscription_id).toBe('paddle:sub_pdl_700');

    // 3. adjustment.created with status: pending_approval MUST be skipped (not revoked!)
    const pendingAdjBody = JSON.stringify({
      event_id: 'evt_pdl_adj_pending',
      event_type: 'adjustment.created',
      occurred_at: '2026-12-31T12:01:00Z',
      data: {
        id: 'adj_1',
        transaction_id: 'txn_sub_700',
        action: 'refund',
        type: 'full',
        status: 'pending_approval',
      },
    });
    const pendingAdjLog = await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'paddle',
          rawBody: pendingAdjBody,
          headers: {
            'paddle-signature': await signPaddleWebhook(pendingAdjBody, secret, fixedNowSec + 60),
          },
          secret,
          nowSec: fixedNowSec + 60,
        })
      ).event!,
    );
    expect(pendingAdjLog.actionTaken).toBe('ignored');
    expect((await store.getLicenseByKey(key))?.status).toBe('inactive');

    // 4. adjustment.updated with status: approved -> revokes!
    const approvedAdjBody = JSON.stringify({
      event_id: 'evt_pdl_adj_approved',
      event_type: 'adjustment.updated',
      occurred_at: '2026-12-31T12:02:00Z',
      data: {
        id: 'adj_1',
        transaction_id: 'txn_sub_700',
        action: 'refund',
        type: 'full',
        status: 'approved',
      },
    });
    const approvedAdjLog = await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'paddle',
          rawBody: approvedAdjBody,
          headers: {
            'paddle-signature': await signPaddleWebhook(approvedAdjBody, secret, fixedNowSec + 120),
          },
          secret,
          nowSec: fixedNowSec + 120,
        })
      ).event!,
    );
    expect(approvedAdjLog.actionTaken).toBe('revoked');
    expect(approvedAdjLog.licenseKey).toBe(key);
    expect((await store.getLicenseByKey(key))?.status).toBe('disabled');
  });

  it('P1 #14: isolates Afdian subscriptions by user_id:plan_id so distinct sponsors never share a key', async () => {
    const secret = 'afdian_multi_user_secret';
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);

    const makeOrder = async (userId: string, tradeNo: string, email: string) => {
      const rawBody = JSON.stringify({
        ec: 200,
        event_id: `evt_${tradeNo}`,
        data: {
          type: 'order',
          order: {
            out_trade_no: tradeNo,
            user_id: userId,
            plan_id: 'shared_plan_pro',
            plan_title: 'Pro 月付',
            month: 1,
            total_amount: '29.00',
            status: 2,
            remark: email,
          },
        },
      });
      const { hmacHeader } = await signAfdianWebhook(rawBody, secret);
      const res = await verifyAndNormalizeWebhook({
        provider: 'afdian',
        rawBody,
        headers: { 'x-afdian-signature': hmacHeader },
        secret,
      });
      expect(res.verified).toBe(true);
      return engine.applyWebhookEvent(res.event!);
    };

    const alice1 = await makeOrder('afd_alice', 'trade_a1', 'alice@afd.cn');
    const bob1 = await makeOrder('afd_bob', 'trade_b1', 'bob@afd.cn');
    expect(alice1.actionTaken).toBe('issued');
    expect(bob1.actionTaken).toBe('issued');
    expect(alice1.licenseKey).not.toBe(bob1.licenseKey);
    expect(await store.listLicenses()).toHaveLength(2);

    // Alice renews the same plan -> hits Alice's existing key, does NOT touch Bob or issue a 3rd key
    const alice2 = await makeOrder('afd_alice', 'trade_a2', 'alice@afd.cn');
    expect(alice2.actionTaken).toBe('reactivated');
    expect(alice2.licenseKey).toBe(alice1.licenseKey);
    expect(await store.listLicenses()).toHaveLength(2);
  });

  it('R2 P1-04: Stripe Basil invoice.paid extracts payments.data[0].payment.payment_intent so charge.refunded revokes subscription license', async () => {
    const secret = 'whsec_stripe_basil_refund';
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);

    // 1. Basil invoice.paid with NO top-level payment_intent and NO top-level subscription
    const basilInvoiceBody = JSON.stringify({
      id: 'evt_basil_inv_1',
      type: 'invoice.paid',
      created: fixedNowSec,
      data: {
        object: {
          id: 'in_basil_001',
          parent: {
            type: 'subscription_details',
            subscription_details: { subscription: 'sub_basil_ref_1' },
          },
          payments: {
            data: [
              {
                payment: {
                  type: 'payment_intent',
                  payment_intent: 'pi_basil_ref_001',
                },
              },
            ],
          },
          lines: {
            data: [{ period: { end: fixedNowSec + 86400 * 30 } }],
          },
          amount_paid: 2900,
          currency: 'usd',
          customer_email: 'basil@stripe.dev',
        },
      },
    });
    const invVerified = await verifyAndNormalizeWebhook({
      provider: 'stripe',
      rawBody: basilInvoiceBody,
      headers: { 'stripe-signature': await signStripeWebhook(basilInvoiceBody, secret, fixedNowSec) },
      secret,
      nowSec: fixedNowSec,
    });
    expect(invVerified.verified).toBe(true);
    expect(invVerified.event?.externalOrderId).toBe('pi_basil_ref_001');
    expect(invVerified.event?.externalSubscriptionId).toBe('sub_basil_ref_1');

    const invLog = await engine.applyWebhookEvent(invVerified.event!);
    expect(invLog.actionTaken).toBe('issued');
    const key = invLog.licenseKey!;

    // 2. Subsequent charge.refunded carries payment_intent (no subscription field) -> exact match & revoke!
    const refundBody = JSON.stringify({
      id: 'evt_basil_ch_ref_1',
      type: 'charge.refunded',
      created: fixedNowSec + 30,
      data: {
        object: {
          id: 'ch_basil_001',
          payment_intent: 'pi_basil_ref_001',
          amount: 2900,
          amount_refunded: 2900,
          refunded: true,
          currency: 'usd',
        },
      },
    });
    const refVerified = await verifyAndNormalizeWebhook({
      provider: 'stripe',
      rawBody: refundBody,
      headers: { 'stripe-signature': await signStripeWebhook(refundBody, secret, fixedNowSec + 30) },
      secret,
      nowSec: fixedNowSec + 30,
    });
    const refLog = await engine.applyWebhookEvent(refVerified.event!);
    expect(refLog.actionTaken).toBe('revoked');
    expect(refLog.licenseKey).toBe(key);
    expect((await store.getLicenseByKey(key))?.status).toBe('disabled');
  });

  it('R2 P1-07: Creem ignores partial refund.created and tombstones both order & subscription on full refund', async () => {
    const secret = 'creem_refund_secret';
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);

    // 1. Issue subscription license via checkout.completed
    const checkoutBody = JSON.stringify({
      id: 'evt_cr_init_1',
      eventType: 'checkout.completed',
      created_at: '2026-12-31T12:00:00Z',
      object: {
        id: 'chk_1',
        order: { id: 'ord_cr_1', amount: 4900, currency: 'USD' },
        subscription: { id: 'sub_cr_1', current_period_end_date: '2027-01-31T12:00:00Z' },
        product: { id: 'prod_cr', name: 'DeskFlow' },
        customer: { email: 'cr@dev.io', name: 'Creem Buyer' },
      },
    });
    const initLog = await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'creem',
          rawBody: checkoutBody,
          headers: { 'creem-signature': await signCreemWebhook(checkoutBody, secret) },
          secret,
        })
      ).event!,
    );
    const key = initLog.licenseKey!;

    // 2. Partial refund.created (refund_amount 1500 < order.amount 4900) -> partial_refund_ignored, license untouched!
    const partialBody = JSON.stringify({
      id: 'evt_cr_partial_ref',
      eventType: 'refund.created',
      created_at: '2026-12-31T12:10:00Z',
      object: {
        id: 'ref_partial_1',
        refund_amount: 1500,
        order: { id: 'ord_cr_1', amount: 4900, currency: 'USD' },
        subscription: { id: 'sub_cr_1' },
      },
    });
    const partialVerified = await verifyAndNormalizeWebhook({
      provider: 'creem',
      rawBody: partialBody,
      headers: { 'creem-signature': await signCreemWebhook(partialBody, secret) },
      secret,
    });
    expect(partialVerified.event?.type).toBe('partial_refund_ignored');
    expect((await engine.applyWebhookEvent(partialVerified.event!)).actionTaken).toBe(
      'partial_refund_ignored',
    );
    expect((await store.getLicenseByKey(key))?.status).toBe('inactive');

    // 3. Full refund.created (refund_amount === order.amount) extracts BOTH order & subscription and revokes + tombstones
    const fullBody = JSON.stringify({
      id: 'evt_cr_full_ref',
      eventType: 'refund.created',
      created_at: '2026-12-31T12:20:00Z',
      object: {
        id: 'ref_full_1',
        refund_amount: 4900,
        order: { id: 'ord_cr_1', amount: 4900, currency: 'USD' },
        subscription: { id: 'sub_cr_1' },
      },
    });
    const fullVerified = await verifyAndNormalizeWebhook({
      provider: 'creem',
      rawBody: fullBody,
      headers: { 'creem-signature': await signCreemWebhook(fullBody, secret) },
      secret,
    });
    expect(fullVerified.event?.type).toBe('refunded');
    expect(fullVerified.event?.externalOrderId).toBe('ord_cr_1');
    expect(fullVerified.event?.externalSubscriptionId).toBe('sub_cr_1');

    const fullLog = await engine.applyWebhookEvent(fullVerified.event!);
    expect(fullLog.actionTaken).toBe('revoked');
    expect((await store.getLicenseByKey(key))?.status).toBe('disabled');

    // 4. Out-of-order delayed subscription.paid carrying ONLY subscription.id (no order.id) MUST hit subscription tombstone!
    const earlyRefundSubBody = JSON.stringify({
      id: 'evt_cr_early_full_ref',
      eventType: 'refund.created',
      created_at: '2026-12-31T12:25:00Z',
      object: {
        id: 'ref_full_2',
        refund_amount: 2900,
        order: { id: 'ord_cr_early_2', amount: 2900, currency: 'USD' },
        subscription: { id: 'sub_cr_early_2' },
      },
    });
    await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'creem',
          rawBody: earlyRefundSubBody,
          headers: { 'creem-signature': await signCreemWebhook(earlyRefundSubBody, secret) },
          secret,
        })
      ).event!,
    );

    const lateSubPaidBody = JSON.stringify({
      id: 'evt_cr_late_sub_paid_2',
      eventType: 'subscription.paid',
      created_at: '2026-12-31T12:26:00Z',
      object: {
        id: 'sub_cr_early_2',
        object: 'subscription',
        current_period_end_date: '2027-01-31T12:00:00Z',
        customer: { email: 'early@creem.io' },
      },
    });
    const lateSubLog = await engine.applyWebhookEvent(
      (
        await verifyAndNormalizeWebhook({
          provider: 'creem',
          rawBody: lateSubPaidBody,
          headers: { 'creem-signature': await signCreemWebhook(lateSubPaidBody, secret) },
          secret,
        })
      ).event!,
    );
    expect(lateSubLog.actionTaken).toBe('refunded_terminal_ignored');
  });
});
