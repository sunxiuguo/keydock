import type {
  AfdianOrderVerifier,
  AfdianVerifiedOrder,
  BillingType,
  NormalizedWebhookEvent,
  PaymentMethod,
  PlanCatalog,
  PlanCatalogEntry,
  WebhookProvider,
  WebhookVerificationResult,
} from './types.ts';

const encoder = new TextEncoder();

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const len = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Pure RFC 1321 MD5 implementation (UTF-8), used strictly for signing outbound
 * official Afdian Open API `query-order` requests (`POST https://afdian.com/api/open/query-order`).
 * Never used to trust inbound unauthenticated webhook bodies.
 */
export function md5Hex(input: string): string {
  const bytes = encoder.encode(input);
  const bitLen = bytes.length * 8;
  const padLen = ((56 - ((bytes.length + 1) % 64)) + 64) % 64;
  const totalLen = bytes.length + 1 + padLen + 8;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;

  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, bitLen >>> 0, true);
  view.setUint32(totalLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < totalLen; offset += 64) {
    const M = new Uint32Array(16);
    for (let j = 0; j < 16; j += 1) {
      M[j] = view.getUint32(offset + j * 4, true);
    }

    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;

    for (let i = 0; i < 64; i += 1) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      const rot = s[i];
      B = (B + (((F << rot) | (F >>> (32 - rot))) >>> 0)) >>> 0;
    }

    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('');
}

function getHeaderCI(headers: Record<string, string | undefined>, name: string): string | null {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim() !== '') {
      return v.trim();
    }
  }
  return null;
}

/* ===========================
 * Signing Helpers (tests & simulator)
 * =========================== */

export async function signCreemWebhook(rawBody: string, secret: string): Promise<string> {
  return hmacSha256Hex(secret, rawBody);
}

export async function signStripeWebhook(
  rawBody: string,
  secret: string,
  timestampSec: number,
): Promise<string> {
  const sig = await hmacSha256Hex(secret, `${timestampSec}.${rawBody}`);
  return `t=${timestampSec},v1=${sig}`;
}

export async function signPaddleWebhook(
  rawBody: string,
  secret: string,
  timestampSec: number,
): Promise<string> {
  const sig = await hmacSha256Hex(secret, `${timestampSec}:${rawBody}`);
  return `ts=${timestampSec};h1=${sig}`;
}

export async function signAfdianWebhook(
  rawBody: string,
  secret: string,
): Promise<{ hmacHeader: string }> {
  const hmacHeader = await hmacSha256Hex(secret, rawBody);
  return { hmacHeader };
}

/**
 * Builds an official Afdian `query-order` callback verifier for native (unsigned)
 * Afdian webhook deliveries. Calls `POST https://afdian.com/api/open/query-order`
 * and requires exact `out_trade_no` match and paid `status === 2`.
 */
export function createAfdianQueryOrderVerifier(config: {
  userId: string;
  token: string;
  endpoint?: string;
  fetchFn?: typeof fetch;
  nowSec?: () => number;
}): AfdianOrderVerifier {
  const endpoint = config.endpoint ?? 'https://afdian.com/api/open/query-order';
  const fetchImpl = config.fetchFn ?? globalThis.fetch;
  const nowSecFn = config.nowSec ?? (() => Math.floor(Date.now() / 1000));

  return async (outTradeNo: string) => {
    const cleanTradeNo = outTradeNo.trim();
    if (!cleanTradeNo) {
      return { ok: false, error: 'Missing out_trade_no for Afdian query-order verification.' };
    }
    const ts = nowSecFn();
    const paramsStr = JSON.stringify({ out_trade_no: cleanTradeNo });
    const sign = md5Hex(`${config.token}params${paramsStr}ts${ts}user_id${config.userId}`);

    let res: Response;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: config.userId,
          params: paramsStr,
          ts,
          sign,
        }),
      });
    } catch (err) {
      return { ok: false, error: `Afdian query-order network error: ${(err as Error).message}` };
    }

    if (!res.ok) {
      return { ok: false, error: `Afdian query-order HTTP ${res.status}` };
    }

    let body: Record<string, unknown>;
    try {
      body = asObj(await res.json());
    } catch {
      return { ok: false, error: 'Afdian query-order returned invalid JSON.' };
    }

    if (asNum(body.ec, -1) !== 200) {
      return { ok: false, error: `Afdian query-order failed: ${asStr(body.em, 'unknown error')}` };
    }

    const list = Array.isArray(asObj(body.data).list) ? (asObj(body.data).list as unknown[]) : [];
    const matchedRaw = list.find((item) => asStr(asObj(item).out_trade_no) === cleanTradeNo);
    if (!matchedRaw) {
      return { ok: false, error: `Afdian order ${cleanTradeNo} not found in query-order response.` };
    }

    const matched = asObj(matchedRaw);
    const verifiedOrder: AfdianVerifiedOrder = {
      out_trade_no: asStr(matched.out_trade_no),
      user_id: asStr(matched.user_id),
      plan_id: asStr(matched.plan_id) || undefined,
      plan_title: asStr(matched.plan_title) || undefined,
      month: asNum(matched.month, 0),
      total_amount: asStr(matched.total_amount),
      status: asNum(matched.status, -1),
      remark: asStr(matched.remark) || undefined,
      user_name: asStr(matched.user_name) || undefined,
      pay_type: asStr(matched.pay_type) || undefined,
      customer_email: asStr(matched.customer_email) || undefined,
    };

    if (verifiedOrder.status !== 2) {
      return {
        ok: false,
        order: verifiedOrder,
        error: `Afdian order ${cleanTradeNo} is not paid (status=${verifiedOrder.status}).`,
      };
    }

    return { ok: true, order: verifiedOrder };
  };
}

/* ===========================
 * Provider Verifiers & Normalizers
 * =========================== */

function asObj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value != null ? String(value) : fallback;
}

function asNum(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function extractRefId(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value !== null && typeof value === 'object') {
    return asStr((value as Record<string, unknown>).id).trim();
  }
  return '';
}

function resolveActivationLimit(
  catalogEntry: PlanCatalogEntry | null,
  rawMetaLimit?: unknown,
): number | undefined {
  if (catalogEntry && Number.isFinite(catalogEntry.activationLimit) && catalogEntry.activationLimit >= 0) {
    return catalogEntry.activationLimit;
  }
  if (rawMetaLimit !== undefined && rawMetaLimit !== null && String(rawMetaLimit).trim() !== '') {
    const parsed = Number(rawMetaLimit);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return undefined;
}

function normalizeWebhookTimestamp(raw: unknown, fallbackIso: string): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) {
        return new Date(n > 1e12 ? n : n * 1000).toISOString();
      }
    }
    const ms = Date.parse(trimmed);
    if (!Number.isNaN(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return fallbackIso;
}

function resolvePlanCatalog(
  planCatalog: PlanCatalog | undefined,
  provider: WebhookProvider,
  priceId: string | null,
  productId: string | null,
): PlanCatalogEntry | null {
  if (!planCatalog) return null;
  const candidates = [
    priceId ? `${provider}:${priceId}` : '',
    priceId ?? '',
    productId ? `${provider}:${productId}` : '',
    productId ?? '',
  ].filter(Boolean);

  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(planCatalog, key)) {
      return planCatalog[key];
    }
  }
  return null;
}

function addDaysIso(baseIso: string, days: number): string {
  const ms = Date.parse(baseIso);
  const start = Number.isNaN(ms) ? Date.now() : ms;
  return new Date(start + days * 86400 * 1000).toISOString();
}

async function verifyCreem(
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  planCatalog?: PlanCatalog,
): Promise<WebhookVerificationResult> {
  const headerSig = getHeaderCI(headers, 'creem-signature');
  if (!headerSig) {
    return { verified: false, error: 'Missing creem-signature header.', event: null };
  }
  const expected = await hmacSha256Hex(secret, rawBody);
  if (!timingSafeEqual(headerSig.toLowerCase(), expected.toLowerCase())) {
    return { verified: false, error: 'Invalid Creem HMAC-SHA256 signature.', event: null };
  }

  let payload: Record<string, unknown>;
  try {
    payload = asObj(JSON.parse(rawBody));
  } catch {
    return { verified: false, error: 'Invalid JSON body.', event: null };
  }

  const rawEventType = asStr(payload.eventType || payload.type);
  const eventId = asStr(payload.id || `creem_${Date.now()}`);
  const obj = asObj(payload.object || payload.data);
  const customer = asObj(obj.customer);
  const product = asObj(obj.product);
  const order = asObj(obj.order);
  const subscription = asObj(obj.subscription);
  const transaction = asObj(obj.transaction);
  const metadata = asObj(obj.metadata);

  let normalizedType: NormalizedWebhookEvent['type'] = 'ignored';
  if (
    rawEventType === 'checkout.completed' ||
    rawEventType === 'subscription.paid' ||
    rawEventType === 'subscription.active'
  ) {
    normalizedType = 'order_paid';
  } else if (rawEventType === 'refund.created') {
    const hasRefundAmount =
      obj.refund_amount !== undefined &&
      obj.refund_amount !== null &&
      String(obj.refund_amount).trim() !== '';
    const refundAmount = hasRefundAmount ? asNum(obj.refund_amount, Number.NaN) : Number.NaN;
    const orderAmount = asNum(order.amount ?? transaction.amount ?? obj.amount, 0);
    if (Number.isFinite(refundAmount) && orderAmount > 0 && refundAmount < orderAmount) {
      normalizedType = 'partial_refund_ignored';
    } else {
      normalizedType = 'refunded';
    }
  } else if (rawEventType === 'dispute.created') {
    normalizedType = 'refunded';
  } else if (rawEventType === 'subscription.canceled' || rawEventType === 'subscription.expired') {
    normalizedType = 'subscription_canceled';
  }

  const isSubscriptionEvent = rawEventType.startsWith('subscription.');
  const isRefundEvent = rawEventType === 'refund.created' || rawEventType === 'dispute.created';

  // Creem official structure:
  // - subscription.*: `object` IS the subscription (top-level `id` and `current_period_end_date`)
  // - checkout.completed: `object` is checkout (`object.order.id` and `object.subscription.id`)
  // - refund.created: extract both associated order.id and subscription.id for terminal protection
  let externalOrderId: string | null;
  let externalSubscriptionId: string | null;
  let expiresAt: string | null;

  if (isSubscriptionEvent) {
    externalSubscriptionId =
      extractRefId(obj.id) || extractRefId(obj.subscription) || asStr(obj.subscription_id) || null;
    externalOrderId =
      extractRefId(obj.order) || asStr(obj.order_id || obj.last_transaction_id) || null;
    expiresAt =
      asStr(obj.current_period_end_date || subscription.current_period_end_date || obj.expires_at) ||
      null;
  } else if (isRefundEvent) {
    externalOrderId =
      extractRefId(obj.order) ||
      asStr(obj.order_id) ||
      extractRefId(transaction.order) ||
      extractRefId(obj.id) ||
      null;
    externalSubscriptionId =
      extractRefId(obj.subscription) ||
      asStr(obj.subscription_id) ||
      extractRefId(transaction.subscription) ||
      extractRefId(order.subscription) ||
      asStr(order.subscription_id) ||
      null;
    expiresAt = null;
  } else {
    externalOrderId = extractRefId(obj.order) || asStr(obj.order_id) || extractRefId(obj.id) || null;
    externalSubscriptionId =
      extractRefId(obj.subscription) || asStr(obj.subscription_id) || null;
    expiresAt = asStr(subscription.current_period_end_date || obj.expires_at) || null;
  }

  const productId = asStr(product.id || obj.product_id) || null;
  const catalogEntry = resolvePlanCatalog(planCatalog, 'creem', null, productId);
  const occurredAt = normalizeWebhookTimestamp(payload.created_at, new Date().toISOString());

  if (!expiresAt && catalogEntry?.durationDays) {
    expiresAt = addDaysIso(occurredAt, catalogEntry.durationDays);
  }

  const billingType: BillingType =
    catalogEntry?.billingType ??
    (isSubscriptionEvent || Boolean(externalSubscriptionId) ? 'subscription' : 'one_time');

  const paymentRaw = asStr(obj.payment_method || order.payment_method || 'card').toLowerCase();
  const paymentMethod: PaymentMethod =
    paymentRaw === 'paypal' ? 'paypal' : paymentRaw === 'apple_pay' ? 'apple_pay' : 'card';

  return {
    verified: true,
    error: null,
    event: {
      provider: 'creem',
      eventId,
      rawEventType,
      type: normalizedType,
      occurredAt,
      customerEmail: asStr(customer.email || obj.customer_email, 'unknown@creem.io'),
      customerName: asStr(customer.name || obj.customer_name, 'Creem Customer'),
      productName: catalogEntry?.productName || asStr(product.name || obj.product_name, 'KeyDock Product'),
      variantName: catalogEntry?.variantName || asStr(product.variant_name || metadata.tier || 'Pro License'),
      priceId: null,
      productId,
      externalOrderId,
      externalSubscriptionId,
      amountCents: asNum(order.amount ?? product.price ?? obj.amount, 0),
      currency: asStr(order.currency || product.currency || 'USD').toUpperCase(),
      activationLimit: resolveActivationLimit(catalogEntry, metadata.activation_limit),
      billingType,
      paymentMethod,
      expiresAt,
    },
  };
}

async function verifyStripe(
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  nowSec: number,
  toleranceSec: number,
  planCatalog?: PlanCatalog,
): Promise<WebhookVerificationResult> {
  const header = getHeaderCI(headers, 'stripe-signature');
  if (!header) {
    return { verified: false, error: 'Missing stripe-signature header.', event: null };
  }

  let tsStr: string | null = null;
  const v1List: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=');
    if (k === 't' && v) tsStr = v;
    if (k === 'v1' && v) v1List.push(v);
  }
  const ts = tsStr ? Number(tsStr) : Number.NaN;
  if (!Number.isFinite(ts) || v1List.length === 0) {
    return { verified: false, error: 'Malformed stripe-signature header.', event: null };
  }
  if (Math.abs(nowSec - ts) > toleranceSec) {
    return {
      verified: false,
      error: `Stripe webhook timestamp outside tolerance (${toleranceSec}s).`,
      event: null,
    };
  }

  const expected = await hmacSha256Hex(secret, `${ts}.${rawBody}`);
  const matched = v1List.some((cand) => timingSafeEqual(cand.toLowerCase(), expected.toLowerCase()));
  if (!matched) {
    return { verified: false, error: 'Invalid Stripe v1 HMAC-SHA256 signature.', event: null };
  }

  let payload: Record<string, unknown>;
  try {
    payload = asObj(JSON.parse(rawBody));
  } catch {
    return { verified: false, error: 'Invalid JSON body.', event: null };
  }

  const rawEventType = asStr(payload.type);
  const eventId = asStr(payload.id || `evt_${Date.now()}`);
  const obj = asObj(asObj(payload.data).object);
  const customerDetails = asObj(obj.customer_details);
  const billingDetails = asObj(obj.billing_details);
  const metadata = asObj(obj.metadata);

  // Support Stripe Basil+ Invoice parent.subscription_details.subscription alongside legacy obj.subscription
  const parentObj = asObj(obj.parent);
  const parentSubDetails = asObj(parentObj.subscription_details);
  const linesData = Array.isArray(asObj(obj.lines).data) ? (asObj(obj.lines).data as unknown[]) : [];
  const firstLine = asObj(linesData[0]);
  const firstLinePeriod = asObj(firstLine.period);
  const firstLinePrice = asObj(firstLine.price);
  const firstLinePricingDetails = asObj(asObj(firstLine.pricing).price_details);
  const firstLineSubItemDetails = asObj(asObj(firstLine.parent).subscription_item_details);

  let normalizedType: NormalizedWebhookEvent['type'] = 'ignored';
  if (rawEventType === 'checkout.session.completed') {
    const paymentStatus = asStr(obj.payment_status).toLowerCase();
    normalizedType = paymentStatus === 'paid' ? 'order_paid' : 'pending_payment';
  } else if (
    rawEventType === 'checkout.session.async_payment_succeeded' ||
    rawEventType === 'invoice.paid'
  ) {
    normalizedType = 'order_paid';
  } else if (rawEventType === 'checkout.session.async_payment_failed') {
    normalizedType = 'payment_failed';
  } else if (rawEventType === 'charge.refunded') {
    const amount = asNum(obj.amount, 0);
    const amountRefunded = asNum(obj.amount_refunded, 0);
    const isFullRefund = obj.refunded === true || (amount > 0 && amountRefunded >= amount);
    normalizedType = isFullRefund ? 'refunded' : 'partial_refund_ignored';
  } else if (rawEventType === 'customer.subscription.deleted') {
    normalizedType = 'subscription_canceled';
  }

  const subId = asStr(
    parentSubDetails.subscription ||
      obj.subscription ||
      firstLineSubItemDetails.subscription ||
      (rawEventType.startsWith('customer.subscription.') ? obj.id : ''),
  );

  const mode = asStr(obj.mode);
  const priceId =
    asStr(firstLinePricingDetails.price || firstLinePrice.id || metadata.price_id) || null;
  const productId =
    asStr(firstLinePricingDetails.product || firstLinePrice.product || metadata.product_id) || null;
  const catalogEntry = resolvePlanCatalog(planCatalog, 'stripe', priceId, productId);

  const billingType: BillingType =
    catalogEntry?.billingType ??
    (mode === 'subscription' ||
    Boolean(subId) ||
    rawEventType.includes('subscription') ||
    rawEventType === 'invoice.paid'
      ? 'subscription'
      : 'one_time');

  // Support Stripe Basil+ Invoice `payments.data[*].payment.payment_intent` so subsequent
  // `charge.refunded` (carrying `payment_intent`) matches and revokes subscription licenses accurately.
  const invoicePaymentsData = Array.isArray(asObj(obj.payments).data)
    ? (asObj(obj.payments).data as unknown[])
    : [];
  let basilPaymentIntent = '';
  for (const item of invoicePaymentsData) {
    const pi = extractRefId(asObj(asObj(item).payment).payment_intent);
    if (pi) {
      basilPaymentIntent = pi;
      break;
    }
  }

  let orderId: string | null;
  if (rawEventType.startsWith('customer.subscription.')) {
    orderId = null;
  } else if (rawEventType === 'charge.refunded') {
    orderId = extractRefId(obj.payment_intent) || extractRefId(obj.invoice) || extractRefId(obj.id) || null;
  } else if (rawEventType.startsWith('checkout.session.')) {
    orderId = extractRefId(obj.payment_intent) || extractRefId(obj.id) || null;
  } else {
    orderId =
      extractRefId(obj.payment_intent) ||
      basilPaymentIntent ||
      extractRefId(obj.charge) ||
      extractRefId(obj.id) ||
      null;
  }

  const occurredAt = new Date(asNum(payload.created, nowSec) * 1000).toISOString();
  const periodEnd = asNum(obj.current_period_end ?? firstLinePeriod.end ?? obj.period_end, 0);
  let expiresAt: string | null =
    periodEnd > 0 ? new Date(periodEnd * 1000).toISOString() : null;
  if (!expiresAt && catalogEntry?.durationDays) {
    expiresAt = addDaysIso(occurredAt, catalogEntry.durationDays);
  }

  const parentSubMeta = asObj(parentSubDetails.metadata);

  return {
    verified: true,
    error: null,
    event: {
      provider: 'stripe',
      eventId,
      rawEventType,
      type: normalizedType,
      occurredAt,
      customerEmail: asStr(
        customerDetails.email || obj.customer_email || billingDetails.email || metadata.customer_email,
        'unknown@stripe.com',
      ),
      customerName: asStr(
        customerDetails.name || billingDetails.name || metadata.customer_name,
        'Stripe Customer',
      ),
      productName: catalogEntry?.productName || asStr(metadata.product_name, 'KeyDock Product'),
      variantName: catalogEntry?.variantName || asStr(metadata.variant_name || metadata.tier, 'Pro License'),
      priceId,
      productId,
      externalOrderId: orderId,
      externalSubscriptionId: subId || null,
      amountCents: asNum(obj.amount_total ?? obj.amount_paid ?? obj.amount, 0),
      currency: asStr(obj.currency, 'USD').toUpperCase(),
      activationLimit: resolveActivationLimit(
        catalogEntry,
        metadata.activation_limit ?? parentSubMeta.activation_limit,
      ),
      billingType,
      paymentMethod: 'card',
      expiresAt,
    },
  };
}

async function verifyPaddle(
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  nowSec: number,
  toleranceSec: number,
  planCatalog?: PlanCatalog,
): Promise<WebhookVerificationResult> {
  const header = getHeaderCI(headers, 'paddle-signature');
  if (!header) {
    return { verified: false, error: 'Missing paddle-signature header.', event: null };
  }

  let tsStr: string | null = null;
  const h1List: string[] = [];
  for (const part of header.split(';')) {
    const [k, v] = part.trim().split('=');
    if (k === 'ts' && v) tsStr = v;
    if (k === 'h1' && v) h1List.push(v);
  }
  const ts = tsStr ? Number(tsStr) : Number.NaN;
  if (!Number.isFinite(ts) || h1List.length === 0) {
    return { verified: false, error: 'Malformed paddle-signature header.', event: null };
  }
  if (Math.abs(nowSec - ts) > toleranceSec) {
    return {
      verified: false,
      error: `Paddle webhook timestamp outside tolerance (${toleranceSec}s).`,
      event: null,
    };
  }

  const expected = await hmacSha256Hex(secret, `${ts}:${rawBody}`);
  const matched = h1List.some((cand) => timingSafeEqual(cand.toLowerCase(), expected.toLowerCase()));
  if (!matched) {
    return { verified: false, error: 'Invalid Paddle h1 HMAC-SHA256 signature.', event: null };
  }

  let payload: Record<string, unknown>;
  try {
    payload = asObj(JSON.parse(rawBody));
  } catch {
    return { verified: false, error: 'Invalid JSON body.', event: null };
  }

  const rawEventType = asStr(payload.event_type);
  const eventId = asStr(payload.event_id || `pdl_${Date.now()}`);
  const data = asObj(payload.data);
  const customData = asObj(data.custom_data);
  const customerObj = asObj(data.customer);
  const details = asObj(data.details);
  const totals = asObj(details.totals);
  const items = Array.isArray(data.items) ? data.items : [];
  const firstItem = asObj(items[0]);
  const priceObj = asObj(firstItem.price);
  const productObj = asObj(firstItem.product);
  const billingPeriod = asObj(data.billing_period);
  const currentBillingPeriod = asObj(data.current_billing_period);
  const payments = Array.isArray(data.payments) ? data.payments : [];
  const firstPaymentMethod = asStr(asObj(asObj(payments[0]).method_details).type).toLowerCase();

  // SECURITY: Never trust client-mutable `data.custom_data` for license_key,
  // activation_limit, expires_at, or status. Resolve entitlements strictly via
  // Paddle server-side paid price_id / product_id against server `planCatalog`.
  let normalizedType: NormalizedWebhookEvent['type'] = 'ignored';
  if (rawEventType === 'transaction.completed' || rawEventType === 'transaction.paid') {
    normalizedType = 'order_paid';
  } else if (rawEventType === 'adjustment.created' || rawEventType === 'adjustment.updated') {
    const action = asStr(data.action).toLowerCase();
    const adjStatus = asStr(data.status).toLowerCase();
    const adjType = asStr(data.type).toLowerCase();
    if (action === 'refund' && adjStatus === 'approved') {
      normalizedType = adjType === 'partial' ? 'partial_refund_ignored' : 'refunded';
    } else if (action === 'chargeback' && adjStatus === 'approved') {
      normalizedType = 'refunded';
    } else {
      // Skip pending_approval, rejected, and non-refund adjustments
      normalizedType = 'ignored';
    }
  } else if (rawEventType === 'subscription.canceled') {
    normalizedType = 'subscription_canceled';
  }

  const priceId = asStr(priceObj.id || firstItem.price_id) || null;
  const productId = asStr(productObj.id || priceObj.product_id || firstItem.product_id) || null;
  const catalogEntry = resolvePlanCatalog(planCatalog, 'paddle', priceId, productId);

  const subId = asStr(
    data.subscription_id || (rawEventType.startsWith('subscription.') ? data.id : ''),
  );
  const txId = asStr(
    data.transaction_id || (rawEventType.startsWith('transaction.') ? data.id : ''),
  );

  const occurredAt = asStr(payload.occurred_at, new Date().toISOString());
  let expiresAt =
    asStr(currentBillingPeriod.ends_at || billingPeriod.ends_at) || null;
  if (!expiresAt && catalogEntry?.durationDays) {
    expiresAt = addDaysIso(occurredAt, catalogEntry.durationDays);
  }

  const billingType: BillingType =
    catalogEntry?.billingType ?? (subId ? 'subscription' : 'one_time');
  const paymentMethod: PaymentMethod =
    firstPaymentMethod === 'paypal'
      ? 'paypal'
      : firstPaymentMethod === 'apple_pay'
        ? 'apple_pay'
        : 'card';

  return {
    verified: true,
    error: null,
    event: {
      provider: 'paddle',
      eventId,
      rawEventType,
      type: normalizedType,
      occurredAt,
      customerEmail: asStr(
        customerObj.email || data.customer_email || customData.customer_email,
        'unknown@paddle.com',
      ),
      customerName: asStr(
        customerObj.name || data.customer_name || customData.customer_name,
        'Paddle Customer',
      ),
      productName:
        catalogEntry?.productName || asStr(productObj.name || priceObj.name, 'KeyDock Product'),
      variantName:
        catalogEntry?.variantName || asStr(priceObj.description || priceObj.name, 'Pro License'),
      priceId,
      productId,
      externalOrderId: txId || null,
      externalSubscriptionId: subId || null,
      amountCents: asNum(totals.total ?? data.amount, 0),
      currency: asStr(data.currency_code || totals.currency_code || 'USD').toUpperCase(),
      activationLimit: catalogEntry?.activationLimit,
      billingType,
      paymentMethod,
      expiresAt,
    },
  };
}

async function verifyAfdian(
  rawBody: string,
  headers: Record<string, string | undefined>,
  secret: string,
  afdianOrderVerifier?: AfdianOrderVerifier,
  planCatalog?: PlanCatalog,
): Promise<WebhookVerificationResult> {
  let payload: Record<string, unknown>;
  try {
    payload = asObj(JSON.parse(rawBody));
  } catch {
    return { verified: false, error: 'Invalid JSON body.', event: null };
  }

  const data = asObj(payload.data);
  let order = asObj(data.order);
  const dataType = asStr(data.type || 'order');

  // Supports strictly 2 secure verification modes (fail-closed otherwise):
  // 1) Signed Gateway mode: `x-afdian-signature` HMAC-SHA256 covering the entire rawBody
  // 2) Native Afdian callback mode: verify `out_trade_no` + `status === 2` via official `query-order` API
  // Inbound MD5 `payload.sign` (which does not cover `data.order`) is explicitly forbidden.
  const hmacSig = getHeaderCI(headers, 'x-afdian-signature');
  let verifiedViaNativeQueryOrder = false;

  if (hmacSig) {
    if (!secret) {
      return {
        verified: false,
        error: 'Webhook secret for afdian signed gateway mode is not configured.',
        event: null,
      };
    }
    const expected = await hmacSha256Hex(secret, rawBody);
    if (!timingSafeEqual(hmacSig.toLowerCase(), expected.toLowerCase())) {
      return { verified: false, error: 'Invalid Afdian HMAC-SHA256 signature.', event: null };
    }
  } else {
    if (!afdianOrderVerifier) {
      return {
        verified: false,
        error:
          'Missing x-afdian-signature header and no Afdian query-order verifier is configured (fail-closed).',
        event: null,
      };
    }
    if (dataType !== 'order') {
      return {
        verified: false,
        error: `Unsigned native Afdian callbacks only permit data.type="order" verified via query-order (received "${dataType}").`,
        event: null,
      };
    }
    const outTradeNo = asStr(order.out_trade_no).trim();
    if (!outTradeNo) {
      return {
        verified: false,
        error: 'Missing data.order.out_trade_no for Afdian query-order verification.',
        event: null,
      };
    }
    const check = await afdianOrderVerifier(outTradeNo);
    if (!check.ok || !check.order || check.order.out_trade_no !== outTradeNo || Number(check.order.status) !== 2) {
      return {
        verified: false,
        error: check.error || `Afdian query-order verification failed for ${outTradeNo}.`,
        event: null,
      };
    }
    // Use the authoritative server-fetched order from Afdian query-order
    order = check.order as unknown as Record<string, unknown>;
    verifiedViaNativeQueryOrder = true;
  }

  const status = asNum(order.status, -1);
  const outTradeNo = asStr(order.out_trade_no).trim();
  if (!outTradeNo) {
    return { verified: false, error: 'Missing order out_trade_no in Afdian payload.', event: null };
  }
  const effectiveDataType = verifiedViaNativeQueryOrder ? 'order' : dataType;
  // Never trust an unsigned payload.event_id in native query-order mode
  const eventId = verifiedViaNativeQueryOrder
    ? `${outTradeNo}_order_${status}`
    : asStr(payload.event_id || `${outTradeNo}_${effectiveDataType}_${status}`);

  let normalizedType: NormalizedWebhookEvent['type'] = 'ignored';
  let rawEventType = `afdian.${effectiveDataType}`;
  if (effectiveDataType === 'order' && status === 2) {
    normalizedType = 'order_paid';
    rawEventType = 'afdian.order.paid';
  } else if (effectiveDataType === 'refund' || status === -1 || order.refund_status === 1) {
    normalizedType = 'refunded';
    rawEventType = 'afdian.order.refunded';
  } else if (effectiveDataType === 'subscription_canceled' || effectiveDataType === 'plan_expired') {
    normalizedType = 'subscription_canceled';
    rawEventType = `afdian.${effectiveDataType}`;
  }

  const userId = asStr(order.user_id).trim();
  const planId = asStr(order.plan_id).trim();
  const months = asNum(order.month, 0);
  const totalYuan = asNum(order.total_amount, 0);
  const remark = asStr(order.remark);
  const emailMatch = remark.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  const customerEmail =
    asStr(order.customer_email) ||
    (emailMatch ? emailMatch[0] : `afdian_${userId || 'sponsor'}@afdian.net`);

  const catalogEntry = resolvePlanCatalog(planCatalog, 'afdian', planId || null, null);
  const occurredAt = normalizeWebhookTimestamp(payload.occurred_at, new Date().toISOString());

  let expiresAt: string | null = null;
  if (months > 0) {
    const exp = new Date(occurredAt);
    exp.setUTCMonth(exp.getUTCMonth() + months);
    expiresAt = exp.toISOString();
  } else if (catalogEntry?.durationDays) {
    expiresAt = addDaysIso(occurredAt, catalogEntry.durationDays);
  }

  // Isolate per-user subscriptions with `${userId}:${planId}` so two sponsors
  // buying the same plan_id never collide on or share the same license key!
  let externalSubscriptionId: string | null = null;
  if (months > 0 || dataType === 'subscription_canceled' || dataType === 'plan_expired') {
    if (userId && planId) {
      externalSubscriptionId = `${userId}:${planId}`;
    } else if (userId) {
      externalSubscriptionId = `${userId}:${outTradeNo}`;
    } else {
      externalSubscriptionId = outTradeNo;
    }
  }

  const payTypeRaw = asStr(order.pay_type || 'alipay').toLowerCase();
  const paymentMethod: PaymentMethod = payTypeRaw.includes('wechat') ? 'wechat_pay' : 'alipay';

  return {
    verified: true,
    error: null,
    event: {
      provider: 'afdian',
      eventId,
      rawEventType,
      type: normalizedType,
      occurredAt,
      customerEmail,
      customerName: asStr(order.user_name || userId, 'Afdian Sponsor'),
      productName: catalogEntry?.productName || asStr(order.plan_title, 'Afdian Sponsor Plan'),
      variantName:
        catalogEntry?.variantName ||
        (months > 0 ? `${months}-Month Sponsor` : 'One-Time Sponsor'),
      priceId: planId || null,
      productId: planId || null,
      externalOrderId: outTradeNo,
      externalSubscriptionId,
      amountCents: Math.round(totalYuan * 100),
      currency: 'CNY',
      activationLimit: catalogEntry?.activationLimit,
      billingType: catalogEntry?.billingType ?? (months > 0 ? 'subscription' : 'one_time'),
      paymentMethod,
      expiresAt,
    },
  };
}

export async function verifyAndNormalizeWebhook(params: {
  provider: WebhookProvider;
  rawBody: string;
  headers: Record<string, string | undefined>;
  secret: string;
  nowSec?: number;
  toleranceSec?: number;
  planCatalog?: PlanCatalog;
  afdianOrderVerifier?: AfdianOrderVerifier;
}): Promise<WebhookVerificationResult> {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = params.toleranceSec ?? 300;

  if (params.provider !== 'afdian' && !params.secret) {
    return {
      verified: false,
      error: `Webhook secret for ${params.provider} is not configured.`,
      event: null,
    };
  }

  switch (params.provider) {
    case 'creem':
      return verifyCreem(params.rawBody, params.headers, params.secret, params.planCatalog);
    case 'stripe':
      return verifyStripe(
        params.rawBody,
        params.headers,
        params.secret,
        nowSec,
        toleranceSec,
        params.planCatalog,
      );
    case 'paddle':
      return verifyPaddle(
        params.rawBody,
        params.headers,
        params.secret,
        nowSec,
        toleranceSec,
        params.planCatalog,
      );
    case 'afdian':
      return verifyAfdian(
        params.rawBody,
        params.headers,
        params.secret,
        params.afdianOrderVerifier,
        params.planCatalog,
      );
  }
}

export interface WebhookFixture {
  provider: WebhookProvider;
  scenario: 'order_paid' | 'refunded' | 'subscription_canceled';
  secret: string;
  headers: Record<string, string>;
  rawBody: string;
}

export async function buildSignedWebhookFixture(
  provider: WebhookProvider,
  scenario: 'order_paid' | 'refunded' | 'subscription_canceled',
  options?: {
    orderId?: string;
    subscriptionId?: string;
    customerEmail?: string;
    secret?: string;
    nowSec?: number;
    afdianUserId?: string;
    afdianPlanId?: string;
  },
): Promise<WebhookFixture> {
  const secret = options?.secret ?? `whsec_keydock_demo_${provider}_2027`;
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const orderId = options?.orderId ?? `ord_${provider}_90421`;
  const subId = options?.subscriptionId ?? `sub_${provider}_77310`;
  const email = options?.customerEmail ?? 'maya.chen@indiecraft.dev';

  let payloadObj: Record<string, unknown>;
  if (provider === 'creem') {
    if (scenario === 'subscription_canceled') {
      payloadObj = {
        id: `evt_creem_${scenario}_${nowSec}`,
        eventType: 'subscription.canceled',
        created_at: new Date(nowSec * 1000).toISOString(),
        object: {
          id: subId,
          object: 'subscription',
          status: 'canceled',
          current_period_end_date: new Date((nowSec + 86400 * 30) * 1000).toISOString(),
          product: { id: 'prod_deskflow_pro', name: 'DeskFlow Pro', variant_name: 'Pro · 3 Macs', price: 4900, currency: 'USD' },
          customer: { email, name: 'Maya Chen' },
        },
      };
    } else {
      const eventType = scenario === 'order_paid' ? 'checkout.completed' : 'refund.created';
      payloadObj = {
        id: `evt_creem_${scenario}_${nowSec}`,
        eventType,
        created_at: new Date(nowSec * 1000).toISOString(),
        object: {
          id: orderId,
          order: { id: orderId, amount: 4900, currency: 'USD', payment_method: 'card' },
          product: { id: 'prod_deskflow_pro', name: 'DeskFlow Pro', variant_name: 'Pro · 3 Macs', price: 4900, currency: 'USD' },
          customer: { email, name: 'Maya Chen' },
          metadata: { activation_limit: 3, tier: 'Pro · 3 Macs' },
        },
      };
    }
    const rawBody = JSON.stringify(payloadObj, null, 2);
    const sig = await signCreemWebhook(rawBody, secret);
    return {
      provider,
      scenario,
      secret,
      headers: { 'content-type': 'application/json', 'creem-signature': sig },
      rawBody,
    };
  }

  if (provider === 'stripe') {
    if (scenario === 'order_paid') {
      payloadObj = {
        id: `evt_stripe_${scenario}_${nowSec}`,
        type: 'checkout.session.completed',
        created: nowSec,
        data: {
          object: {
            id: `cs_${orderId}`,
            payment_intent: orderId,
            payment_status: 'paid',
            mode: 'payment',
            amount_total: 4900,
            currency: 'usd',
            customer_details: { email, name: 'Maya Chen' },
            metadata: {
              product_name: 'DeskFlow Pro',
              variant_name: 'Pro · 3 Macs',
              activation_limit: '3',
              customer_email: email,
            },
          },
        },
      };
    } else if (scenario === 'refunded') {
      payloadObj = {
        id: `evt_stripe_${scenario}_${nowSec}`,
        type: 'charge.refunded',
        created: nowSec,
        data: {
          object: {
            id: `ch_${orderId}`,
            payment_intent: orderId,
            amount: 4900,
            amount_refunded: 4900,
            refunded: true,
            currency: 'usd',
            billing_details: { email, name: 'Maya Chen' },
          },
        },
      };
    } else {
      payloadObj = {
        id: `evt_stripe_${scenario}_${nowSec}`,
        type: 'customer.subscription.deleted',
        created: nowSec,
        data: {
          object: {
            id: subId,
            status: 'canceled',
            currency: 'usd',
            metadata: { customer_email: email },
          },
        },
      };
    }
    const rawBody = JSON.stringify(payloadObj, null, 2);
    const sig = await signStripeWebhook(rawBody, secret, nowSec);
    return {
      provider,
      scenario,
      secret,
      headers: { 'content-type': 'application/json', 'stripe-signature': sig },
      rawBody,
    };
  }

  if (provider === 'paddle') {
    if (scenario === 'order_paid') {
      payloadObj = {
        event_id: `evt_paddle_${scenario}_${nowSec}`,
        event_type: 'transaction.completed',
        occurred_at: new Date(nowSec * 1000).toISOString(),
        data: {
          id: orderId,
          transaction_id: orderId,
          subscription_id: null,
          currency_code: 'USD',
          details: { totals: { total: '4900', currency_code: 'USD' } },
          items: [
            {
              price: {
                id: 'pri_deskflow_pro_3',
                product_id: 'pro_deskflow',
                name: 'DeskFlow Pro',
                description: 'Pro · 3 Macs',
              },
            },
          ],
          customer: { email, name: 'Maya Chen' },
        },
      };
    } else if (scenario === 'refunded') {
      payloadObj = {
        event_id: `evt_paddle_${scenario}_${nowSec}`,
        event_type: 'adjustment.created',
        occurred_at: new Date(nowSec * 1000).toISOString(),
        data: {
          id: `adj_${nowSec}`,
          transaction_id: orderId,
          subscription_id: null,
          action: 'refund',
          type: 'full',
          status: 'approved',
          currency_code: 'USD',
          totals: { total: '4900', currency_code: 'USD' },
        },
      };
    } else {
      payloadObj = {
        event_id: `evt_paddle_${scenario}_${nowSec}`,
        event_type: 'subscription.canceled',
        occurred_at: new Date(nowSec * 1000).toISOString(),
        data: {
          id: subId,
          subscription_id: subId,
          currency_code: 'USD',
        },
      };
    }
    const rawBody = JSON.stringify(payloadObj, null, 2);
    const sig = await signPaddleWebhook(rawBody, secret, nowSec);
    return {
      provider,
      scenario,
      secret,
      headers: { 'content-type': 'application/json', 'paddle-signature': sig },
      rawBody,
    };
  }

  // Afdian (signed gateway HMAC-SHA256 fixture)
  const afdianUserId = options?.afdianUserId ?? 'afd_user_88412';
  const afdianPlanId = options?.afdianPlanId ?? subId;
  const dataType =
    scenario === 'order_paid'
      ? 'order'
      : scenario === 'refunded'
        ? 'refund'
        : 'subscription_canceled';
  payloadObj = {
    ec: 200,
    em: 'ok',
    event_id: `evt_afdian_${scenario}_${nowSec}`,
    data: {
      type: dataType,
      order: {
        out_trade_no: orderId,
        user_id: afdianUserId,
        user_name: '林知夏',
        plan_id: afdianPlanId,
        plan_title: 'DeskFlow Pro 个人买断版',
        month: scenario === 'subscription_canceled' ? 12 : 0,
        total_amount: '129.00',
        status: scenario === 'refunded' ? -1 : 2,
        pay_type: 'alipay',
        remark: `License email: ${email}`,
      },
    },
  };
  const rawBody = JSON.stringify(payloadObj, null, 2);
  const { hmacHeader } = await signAfdianWebhook(rawBody, secret);
  return {
    provider: 'afdian',
    scenario,
    secret,
    headers: { 'content-type': 'application/json', 'x-afdian-signature': hmacHeader },
    rawBody,
  };
}
