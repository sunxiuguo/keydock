import { describe, expect, it } from 'vitest';
import { InMemoryLicenseStore, KeyDockLicenseEngine } from '../src/core/index.ts';
import type { NormalizedWebhookEvent } from '../src/core/types.ts';

describe('KeyDockLicenseEngine — Drop-in Lemon Squeezy License API', () => {
  it('activates, validates, and deactivates with exact Lemon Squeezy status codes (P1 #5 & P1 #6)', async () => {
    const store = new InMemoryLicenseStore();
    const fixedNow = new Date('2026-12-31T12:00:00.000Z');
    const engine = new KeyDockLicenseEngine(store, { now: () => fixedNow });

    // Missing required parameters MUST return HTTP 422
    const actNoKey = await engine.activate({ instance_name: 'Mac' });
    expect(actNoKey.status).toBe(422);
    expect(actNoKey.body.activated).toBe(false);

    const actNoName = await engine.activate({ license_key: 'ANY-KEY' });
    expect(actNoName.status).toBe(422);
    expect(actNoName.body.activated).toBe(false);

    const valNoKey = await engine.validate({});
    expect(valNoKey.status).toBe(422);
    expect(valNoKey.body.valid).toBe(false);

    const deactNoKey = await engine.deactivate({ instance_id: 'inst-1' });
    expect(deactNoKey.status).toBe(422);
    expect(deactNoKey.body.deactivated).toBe(false);

    const deactNoInst = await engine.deactivate({ license_key: 'ANY-KEY' });
    expect(deactNoInst.status).toBe(422);
    expect(deactNoInst.body.deactivated).toBe(false);

    // Non-existent key MUST return HTTP 404
    expect((await engine.activate({ license_key: 'DOES-NOT-EXIST', instance_name: 'Mac' })).status).toBe(404);
    expect((await engine.validate({ license_key: 'DOES-NOT-EXIST' })).status).toBe(404);
    expect((await engine.deactivate({ license_key: 'DOES-NOT-EXIST', instance_id: 'x' })).status).toBe(404);

    const issued = await engine.issueLicense({
      key: '38B1460A-5104-4067-A91D-77B872934D51',
      customerEmail: 'alex@studio.dev',
      customerName: 'Alex Rivera',
      productName: 'DeskFlow Pro',
      variantName: 'Pro · 2 Macs',
      activationLimit: 2,
    });

    expect(issued.status).toBe('inactive');
    expect(issued.activation_usage).toBe(0);
    // P1 #6: missing variantId stays null (no fabricated 801)
    expect(issued.meta.variant_id).toBeNull();

    // 1. Activate seat 1 using lowercase + surrounding whitespace (case-insensitive lookup P1 #6)
    const act1 = await engine.activate({
      license_key: `  ${issued.key.toLowerCase()}  `,
      instance_name: 'MacBook-Pro-M4.local',
    });
    expect(act1.status).toBe(200);
    expect(act1.body.activated).toBe(true);
    expect(act1.body.error).toBeNull();
    expect(act1.body.license_key?.status).toBe('active');
    expect(act1.body.license_key?.activation_usage).toBe(1);
    expect(act1.body.license_key?.activation_limit).toBe(2);
    expect(act1.body.instance?.name).toBe('MacBook-Pro-M4.local');
    expect(act1.body.meta?.customer_email).toBe('alex@studio.dev');

    const inst1Id = act1.body.instance!.id;

    // 2. Validate with instance_id (lowercase key lookup)
    const valOk = await engine.validate({
      license_key: issued.key.toLowerCase(),
      instance_id: inst1Id,
    });
    expect(valOk.status).toBe(200);
    expect(valOk.body.valid).toBe(true);
    expect(valOk.body.instance?.id).toBe(inst1Id);

    // P1 #5: Validate with bogus instance_id returns HTTP 404 + valid: false
    const valBadInst = await engine.validate({
      license_key: issued.key,
      instance_id: 'non-existent-inst',
    });
    expect(valBadInst.status).toBe(404);
    expect(valBadInst.body.valid).toBe(false);
    expect(valBadInst.body.error).toBe('instance_id not found.');

    // P1 #5: Deactivate non-existent instance returns HTTP 404
    const deactMissingInst = await engine.deactivate({
      license_key: issued.key,
      instance_id: 'non-existent-inst',
    });
    expect(deactMissingInst.status).toBe(404);
    expect(deactMissingInst.body.deactivated).toBe(false);
    expect(deactMissingInst.body.error).toBe('instance_id not found.');

    // 3. Activate seat 2 (hits limit)
    const act2 = await engine.activate({
      license_key: issued.key,
      instance_name: 'Mac-Studio-Office',
    });
    expect(act2.status).toBe(200);
    expect(act2.body.license_key?.activation_usage).toBe(2);

    // 4. Seat 3 rejected cleanly with HTTP 400
    const act3 = await engine.activate({
      license_key: issued.key,
      instance_name: 'MacBook-Air-Travel',
    });
    expect(act3.status).toBe(400);
    expect(act3.body.activated).toBe(false);
    expect(act3.body.error).toBe('This license key has reached the activation limit.');

    // 5. Deactivate both seats -> returns to inactive
    const deact1 = await engine.deactivate({
      license_key: issued.key.toLowerCase(),
      instance_id: inst1Id,
    });
    expect(deact1.status).toBe(200);
    expect(deact1.body.deactivated).toBe(true);
    expect(deact1.body.license_key?.activation_usage).toBe(1);
    expect(deact1.body.license_key?.status).toBe('active');

    const deact2 = await engine.deactivate({
      license_key: issued.key,
      instance_id: act2.body.instance!.id,
    });
    expect(deact2.status).toBe(200);
    expect(deact2.body.license_key?.activation_usage).toBe(0);
    expect(deact2.body.license_key?.status).toBe('inactive');
  });

  it('prevents oversubscription under concurrent activation bursts', async () => {
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);

    const issued = await engine.issueLicense({
      customerEmail: 'ci@acme.dev',
      customerName: 'CI Runner',
      productName: 'ShipKit CLI',
      variantName: '3 Seats',
      activationLimit: 3,
    });

    const attempts = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        engine.activate({
          license_key: issued.key,
          instance_name: `runner-${idx}`,
        }),
      ),
    );

    const succeeded = attempts.filter((r) => r.status === 200 && r.body.activated);
    const rejected = attempts.filter((r) => r.status === 400 && !r.body.activated);

    expect(succeeded).toHaveLength(3);
    expect(rejected).toHaveLength(9);

    const stored = await store.getLicenseByKey(issued.key);
    expect(stored?.activation_usage).toBe(3);
    expect(stored?.instances).toHaveLength(3);
  });

  it('supports unlimited activations when activation_limit is 0', async () => {
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);
    const issued = await engine.issueLicense({
      customerEmail: 'org@acme.dev',
      customerName: 'Org',
      productName: 'ShipKit CLI',
      variantName: 'Unlimited',
      activationLimit: 0,
    });

    for (let i = 0; i < 6; i += 1) {
      const res = await engine.activate({ license_key: issued.key, instance_name: `node-${i}` });
      expect(res.status).toBe(200);
      expect(res.body.activated).toBe(true);
    }
  });

  it('blocks expired and revoked licenses with HTTP 400 on both activate and validate (P1 #5)', async () => {
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store, {
      now: () => new Date('2026-12-31T12:00:00Z'),
    });

    const expiredKey = await engine.issueLicense({
      customerEmail: 'past@example.com',
      customerName: 'Past Sub',
      productName: 'SQLPulse',
      variantName: 'Monthly',
      expiresAt: '2026-11-01T00:00:00Z',
    });

    const actExp = await engine.activate({ license_key: expiredKey.key, instance_name: 'mac' });
    expect(actExp.status).toBe(400);
    expect(actExp.body.activated).toBe(false);
    expect(actExp.body.error).toContain('expired');

    const valExp = await engine.validate({ license_key: expiredKey.key });
    expect(valExp.status).toBe(400);
    expect(valExp.body.valid).toBe(false);
    expect(valExp.body.license_key?.status).toBe('expired');

    const activeKey = await engine.issueLicense({
      customerEmail: 'refund@example.com',
      customerName: 'Refunded User',
      productName: 'DeskFlow',
      variantName: 'Pro',
    });
    await store.revokeLicense(activeKey.key, 'Customer refunded');

    const valRevoked = await engine.validate({ license_key: activeKey.key });
    expect(valRevoked.status).toBe(400);
    expect(valRevoked.body.valid).toBe(false);
    expect(valRevoked.body.error).toContain('disabled');
  });

  it('enforces atomic webhook idempotency lock and out-of-order terminal refund immunity (P1 #8)', async () => {
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store, {
      now: () => new Date('2026-12-31T12:00:00Z'),
    });

    const paidEvent: NormalizedWebhookEvent = {
      provider: 'stripe',
      eventId: 'evt_concurrent_001',
      rawEventType: 'checkout.session.completed',
      type: 'order_paid',
      occurredAt: '2026-12-31T12:00:00Z',
      customerEmail: 'alice@indie.dev',
      customerName: 'Alice',
      productName: 'DeskFlow Pro',
      variantName: 'Pro',
      externalOrderId: 'pi_race_001',
      externalSubscriptionId: null,
      amountCents: 4900,
      currency: 'USD',
      activationLimit: 3,
      billingType: 'one_time',
      paymentMethod: 'card',
      expiresAt: null,
    };

    // 10 concurrent identical deliveries -> strictly 1 issued, 9 duplicate_ignored
    const logs = await Promise.all(Array.from({ length: 10 }, () => engine.applyWebhookEvent(paidEvent)));
    expect(logs.filter((l) => l.actionTaken === 'issued')).toHaveLength(1);
    expect(logs.filter((l) => l.actionTaken === 'duplicate_ignored')).toHaveLength(9);
    expect(await store.listLicenses()).toHaveLength(1);

    const issuedKey = logs.find((l) => l.actionTaken === 'issued')!.licenseKey!;

    // Full refund arrives -> revokes license & marks terminal refund
    const refundLog = await engine.applyWebhookEvent({
      ...paidEvent,
      eventId: 'evt_refund_001',
      rawEventType: 'charge.refunded',
      type: 'refunded',
    });
    expect(refundLog.actionTaken).toBe('revoked');

    const afterRefund = await store.getLicenseByKey(issuedKey);
    expect(afterRefund?.status).toBe('disabled');
    expect(afterRefund?.order_status).toBe('refunded');
    expect(afterRefund?.revoked_by_refund_at).toBeTruthy();

    // Delayed out-of-order order_paid with a NEW eventId MUST NOT resurrect refunded key!
    const latePaidLog = await engine.applyWebhookEvent({
      ...paidEvent,
      eventId: 'evt_late_paid_002',
      rawEventType: 'invoice.paid',
      type: 'order_paid',
    });
    expect(latePaidLog.actionTaken).toBe('refunded_terminal_ignored');

    const stillRevoked = await store.getLicenseByKey(issuedKey);
    expect(stillRevoked?.status).toBe('disabled');
    expect(stillRevoked?.order_status).toBe('refunded');

    // Out-of-order Scenario 2: Refund arrives BEFORE order_paid ever arrives
    const earlyRefund = await engine.applyWebhookEvent({
      ...paidEvent,
      eventId: 'evt_early_refund_999',
      rawEventType: 'charge.refunded',
      type: 'refunded',
      externalOrderId: 'pi_early_refund_999',
    });
    expect(earlyRefund.actionTaken).toBe('not_found_no_op');

    const belatedPaid = await engine.applyWebhookEvent({
      ...paidEvent,
      eventId: 'evt_belated_paid_999',
      rawEventType: 'checkout.session.completed',
      type: 'order_paid',
      externalOrderId: 'pi_early_refund_999',
    });
    expect(belatedPaid.actionTaken).toBe('refunded_terminal_ignored');
    expect(belatedPaid.licenseKey).toBeNull();
    expect(await store.listLicenses()).toHaveLength(1);
  });

  it('isolates external IDs by provider namespace and never revokes unrelated keys by customer_email (P1 #9)', async () => {
    const store = new InMemoryLicenseStore();
    const engine = new KeyDockLicenseEngine(store);

    const stripeOrder: NormalizedWebhookEvent = {
      provider: 'stripe',
      eventId: 'evt_s_1',
      rawEventType: 'checkout.session.completed',
      type: 'order_paid',
      occurredAt: '2026-12-31T12:00:00Z',
      customerEmail: 'shared@buyer.dev',
      customerName: 'Shared Buyer',
      productName: 'DeskFlow',
      variantName: 'Pro',
      externalOrderId: 'ord_colliding_777',
      externalSubscriptionId: null,
      amountCents: 4900,
      currency: 'USD',
      activationLimit: 3,
      billingType: 'one_time',
      paymentMethod: 'card',
      expiresAt: null,
    };

    const creemOrder: NormalizedWebhookEvent = {
      ...stripeOrder,
      provider: 'creem',
      eventId: 'evt_c_1',
      rawEventType: 'checkout.completed',
    };

    const sLog = await engine.applyWebhookEvent(stripeOrder);
    const cLog = await engine.applyWebhookEvent(creemOrder);
    expect(sLog.licenseKey).toBeTruthy();
    expect(cLog.licenseKey).toBeTruthy();
    expect(sLog.licenseKey).not.toBe(cLog.licenseKey);

    // Refunding creem's ord_colliding_777 MUST ONLY revoke creem's license, NOT stripe's!
    const creemRefund = await engine.applyWebhookEvent({
      ...creemOrder,
      eventId: 'evt_c_refund',
      rawEventType: 'refund.created',
      type: 'refunded',
    });
    expect(creemRefund.actionTaken).toBe('revoked');
    expect(creemRefund.licenseKey).toBe(cLog.licenseKey);

    expect((await store.getLicenseByKey(cLog.licenseKey!))?.status).toBe('disabled');
    expect((await store.getLicenseByKey(sLog.licenseKey!))?.status).toBe('inactive');

    // Refund for an UNKNOWN order ID that shares customerEmail MUST return not_found_no_op and NOT revoke stripe's key!
    const unknownOrderRefund = await engine.applyWebhookEvent({
      ...stripeOrder,
      eventId: 'evt_s_unknown_refund',
      rawEventType: 'charge.refunded',
      type: 'refunded',
      externalOrderId: 'ord_nonexistent_9999',
    });
    expect(unknownOrderRefund.actionTaken).toBe('not_found_no_op');
    expect(unknownOrderRefund.licenseKey).toBeNull();
    expect((await store.getLicenseByKey(sLog.licenseKey!))?.status).toBe('inactive');
  });

  it('R2 P1-05, P1-06 & P1-08: subscription_canceled tombstones, plan seat-limit sync, and Afdian post-refund repurchase', async () => {
    const store = new InMemoryLicenseStore();
    let nowIso = '2026-12-31T12:00:00.000Z';
    const engine = new KeyDockLicenseEngine(store, { now: () => new Date(nowIso) });

    // P1-06: Upgrade (2 -> 10), downgrade (10 -> 1), unlimited (1 -> 0), and bare renewal preserving limit
    const initialSub: NormalizedWebhookEvent = {
      provider: 'stripe',
      eventId: 'evt_plan_1',
      rawEventType: 'checkout.session.completed',
      type: 'order_paid',
      occurredAt: '2026-12-01T10:00:00.000Z',
      customerEmail: 'tier@dev.io',
      customerName: 'Tier User',
      productName: 'DeskFlow',
      variantName: 'Indie',
      externalOrderId: 'pi_tier_1',
      externalSubscriptionId: 'sub_tier_1',
      amountCents: 1900,
      currency: 'USD',
      activationLimit: 2,
      billingType: 'subscription',
      paymentMethod: 'card',
      expiresAt: '2027-01-01T10:00:00.000Z',
    };
    const subKey = (await engine.applyWebhookEvent(initialSub)).licenseKey!;
    expect((await store.getLicenseByKey(subKey))?.activation_limit).toBe(2);

    await engine.applyWebhookEvent({
      ...initialSub,
      eventId: 'evt_plan_2_up',
      rawEventType: 'invoice.paid',
      occurredAt: '2026-12-10T10:00:00.000Z',
      externalOrderId: 'pi_tier_2',
      activationLimit: 10,
    });
    expect((await store.getLicenseByKey(subKey))?.activation_limit).toBe(10);

    // Bare renewal with activationLimit undefined preserves existing 10 seats
    await engine.applyWebhookEvent({
      ...initialSub,
      eventId: 'evt_plan_3_bare',
      rawEventType: 'invoice.paid',
      occurredAt: '2026-12-15T10:00:00.000Z',
      externalOrderId: 'pi_tier_3',
      activationLimit: undefined,
    });
    expect((await store.getLicenseByKey(subKey))?.activation_limit).toBe(10);

    // Upgrade to unlimited (0)
    await engine.applyWebhookEvent({
      ...initialSub,
      eventId: 'evt_plan_4_unlim',
      rawEventType: 'invoice.paid',
      occurredAt: '2026-12-20T10:00:00.000Z',
      externalOrderId: 'pi_tier_4',
      activationLimit: 0,
    });
    expect((await store.getLicenseByKey(subKey))?.activation_limit).toBe(0);

    // P1-05a: Cancel subscription at T=12-25 -> stale delayed invoice.paid (<= T=12-25) returns canceled_order_ignored
    const cancelLog = await engine.applyWebhookEvent({
      ...initialSub,
      eventId: 'evt_cancel_1',
      rawEventType: 'customer.subscription.deleted',
      type: 'subscription_canceled',
      occurredAt: '2026-12-25T10:00:00.000Z',
      externalOrderId: null,
    });
    expect(cancelLog.actionTaken).toBe('revoked');

    const stalePaidAfterCancel = await engine.applyWebhookEvent({
      ...initialSub,
      eventId: 'evt_stale_paid_after_cancel',
      rawEventType: 'invoice.paid',
      type: 'order_paid',
      occurredAt: '2026-12-24T10:00:00.000Z',
      externalOrderId: 'pi_tier_stale',
    });
    expect(stalePaidAfterCancel.actionTaken).toBe('canceled_order_ignored');
    expect((await store.getLicenseByKey(subKey))?.status).toBe('disabled');

    // P1-05b: Cancel arrives BEFORE Paddle transaction.completed links subscription_id -> tombstones & revokes!
    const pdlPaidLog = await engine.applyWebhookEvent({
      provider: 'paddle',
      eventId: 'evt_pdl_prelink_1',
      rawEventType: 'transaction.paid',
      type: 'order_paid',
      occurredAt: '2026-12-20T10:00:00.000Z',
      customerEmail: 'pdl@dev.io',
      customerName: 'PDL',
      productName: 'DeskFlow',
      variantName: 'Pro',
      externalOrderId: 'txn_prelink_1',
      externalSubscriptionId: null,
      amountCents: 1900,
      currency: 'USD',
      activationLimit: 3,
      billingType: 'one_time',
      paymentMethod: 'card',
      expiresAt: null,
    });
    const pdlKey = pdlPaidLog.licenseKey!;

    const earlyCancel = await engine.applyWebhookEvent({
      provider: 'paddle',
      eventId: 'evt_pdl_early_cancel',
      rawEventType: 'subscription.canceled',
      type: 'subscription_canceled',
      occurredAt: '2026-12-20T10:05:00.000Z',
      customerEmail: 'pdl@dev.io',
      customerName: 'PDL',
      productName: 'DeskFlow',
      variantName: 'Pro',
      externalOrderId: null,
      externalSubscriptionId: 'sub_prelink_1',
      amountCents: 0,
      currency: 'USD',
      billingType: 'subscription',
      paymentMethod: 'card',
      expiresAt: null,
    });
    expect(earlyCancel.actionTaken).toBe('not_found_no_op');

    const lateLink = await engine.applyWebhookEvent({
      provider: 'paddle',
      eventId: 'evt_pdl_late_link',
      rawEventType: 'transaction.completed',
      type: 'order_paid',
      occurredAt: '2026-12-20T10:00:05.000Z',
      customerEmail: 'pdl@dev.io',
      customerName: 'PDL',
      productName: 'DeskFlow',
      variantName: 'Pro',
      externalOrderId: 'txn_prelink_1',
      externalSubscriptionId: 'sub_prelink_1',
      amountCents: 1900,
      currency: 'USD',
      billingType: 'subscription',
      paymentMethod: 'card',
      expiresAt: '2027-01-20T10:00:00.000Z',
    });
    expect(lateLink.actionTaken).toBe('canceled_order_ignored');
    expect((await store.getLicenseByKey(pdlKey))?.status).toBe('disabled');
    expect((await store.getLicenseByKey(pdlKey))?.order_status).toBe('canceled');

    // P1-08: Afdian refund locks ONLY the refunded out_trade_no, NOT afdian:user_id:plan_id!
    const afdBase: NormalizedWebhookEvent = {
      provider: 'afdian',
      eventId: 'evt_afd_o1',
      rawEventType: 'afdian.order.paid',
      type: 'order_paid',
      occurredAt: '2026-12-20T10:00:00.000Z',
      customerEmail: 'buyer@afd.cn',
      customerName: '林知夏',
      productName: 'DeskFlow Pro',
      variantName: '1-Month Sponsor',
      externalOrderId: 'afd_trade_001',
      externalSubscriptionId: 'u_lin:plan_pro',
      amountCents: 2900,
      currency: 'CNY',
      activationLimit: 3,
      billingType: 'subscription',
      paymentMethod: 'alipay',
      expiresAt: '2027-01-20T10:00:00.000Z',
    };
    const afd1 = await engine.applyWebhookEvent(afdBase);
    expect(afd1.actionTaken).toBe('issued');

    // Refund order 1
    const afdRef = await engine.applyWebhookEvent({
      ...afdBase,
      eventId: 'evt_afd_ref_o1',
      rawEventType: 'afdian.order.refunded',
      type: 'refunded',
      occurredAt: '2026-12-21T10:00:00.000Z',
    });
    expect(afdRef.actionTaken).toBe('revoked');

    // Late replay of refunded order 1 MUST still be ignored
    const afdReplay1 = await engine.applyWebhookEvent({
      ...afdBase,
      eventId: 'evt_afd_o1_late',
      occurredAt: '2026-12-22T10:00:00.000Z',
    });
    expect(afdReplay1.actionTaken).toBe('refunded_terminal_ignored');

    // Same user buys a BRAND-NEW order (afd_trade_002) for the SAME plan -> MUST succeed!
    const afd2 = await engine.applyWebhookEvent({
      ...afdBase,
      eventId: 'evt_afd_o2',
      externalOrderId: 'afd_trade_002',
      occurredAt: '2026-12-23T10:00:00.000Z',
      expiresAt: '2027-01-23T10:00:00.000Z',
    });
    expect(afd2.actionTaken).toBe('issued');
    expect(afd2.licenseKey).toBeTruthy();
    expect(afd2.licenseKey).not.toBe(afd1.licenseKey);

    // Old key remains disabled/refunded, new key validates & activates cleanly
    expect((await engine.validate({ license_key: afd1.licenseKey! })).status).toBe(400);
    expect((await engine.validate({ license_key: afd2.licenseKey! })).status).toBe(200);

    // Renewal (afd_trade_003) extends the NEW active key afd2 (not old refunded afd1)
    const afd3 = await engine.applyWebhookEvent({
      ...afdBase,
      eventId: 'evt_afd_o3_renew',
      externalOrderId: 'afd_trade_003',
      occurredAt: '2027-01-20T10:00:00.000Z',
      expiresAt: '2027-02-23T10:00:00.000Z',
    });
    expect(afd3.actionTaken).toBe('reactivated');
    expect(afd3.licenseKey).toBe(afd2.licenseKey);
    expect((await store.getLicenseByKey(afd2.licenseKey!))?.expires_at).toBe(
      '2027-02-23T10:00:00.000Z',
    );
  });
});
