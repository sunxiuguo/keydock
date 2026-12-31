export const LEADS_API_ENDPOINT = 'https://growth-leads-api.sunxiuguo.workers.dev/api/lead';
export const AFDIAN_PAY_URL = 'https://afdian.com/a/neatjar';
export const DIRECT_CONTACT_EMAIL = 'sunxg5512@gmail.com';

export type PaymentRailOption = 'usd-invoice' | 'afdian-cny' | 'upwork' | 'wise' | 'undecided';

export interface KeyDockLeadPayload {
  product: 'keydock';
  plan: string;
  email: string;
  name?: string;
  company?: string;
  projectUrl?: string;
  paymentMethod: PaymentRailOption;
  notes?: string;
  pageUrl?: string;
  website_hp?: string;
}

export type KeyDockLeadResult =
  | {
      ok: true;
      ref: string;
      receivedAt: string;
      message?: string;
    }
  | {
      ok: false;
      error: string;
    };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const VALID_REF_RE = /^LD-\d{8}-[A-F0-9]{6}$/;
const MAX_EMAIL_LEN = 180;

export function sanitizePageUrl(raw?: string): string {
  const input =
    raw ?? ((globalThis as { location?: { href?: string } }).location?.href ?? '');
  if (!input.trim()) return '';
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return `${parsed.origin}${parsed.pathname}`.slice(0, 300);
  } catch {
    return '';
  }
}

export function validateKeyDockLead(payload: Pick<KeyDockLeadPayload, 'plan' | 'email'>): string | null {
  const email = payload.email.trim();
  if (!payload.plan.trim()) return 'Please select a migration sprint or hosting plan.';
  if (email.length > MAX_EMAIL_LEN) return 'Email address is too long (max 180 characters).';
  if (!EMAIL_RE.test(email)) return 'Please enter a valid work email address.';
  return null;
}

export async function submitKeyDockLead(
  payload: KeyDockLeadPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<KeyDockLeadResult> {
  const err = validateKeyDockLead(payload);
  if (err) return { ok: false, error: err };

  try {
    const response = await fetchImpl(LEADS_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        product: 'keydock',
        plan: payload.plan.trim(),
        email: payload.email.trim().toLowerCase(),
        name: (payload.name ?? '').trim(),
        company: (payload.company ?? '').trim(),
        projectUrl: (payload.projectUrl ?? '').trim(),
        paymentMethod: payload.paymentMethod,
        notes: (payload.notes ?? '').trim(),
        pageUrl: sanitizePageUrl(payload.pageUrl),
        website_hp: payload.website_hp ?? '',
      }),
    });
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (
      response.status !== 201 ||
      !data ||
      data.ok !== true ||
      typeof data.ref !== 'string' ||
      !VALID_REF_RE.test(data.ref)
    ) {
      const code = typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`;
      return { ok: false, error: `Could not record request (${code}). Copy summary or email below.` };
    }
    return {
      ok: true,
      ref: data.ref,
      receivedAt: typeof data.receivedAt === 'string' ? data.receivedAt : new Date().toISOString(),
      message: typeof data.message === 'string' ? data.message : undefined,
    };
  } catch {
    return {
      ok: false,
      error: 'Network blocked or offline. Copy the booking summary or use direct email below.',
    };
  }
}

export function formatKeyDockSummary(payload: KeyDockLeadPayload, ref?: string): string {
  return [
    `KeyDock Commercial Request${ref ? ` (${ref})` : ''}`,
    `Plan: ${payload.plan}`,
    `Email: ${payload.email}`,
    payload.projectUrl ? `Store / App / Licenses: ${payload.projectUrl}` : '',
    `Preferred Settlement: ${payload.paymentMethod}`,
    payload.notes ? `Notes: ${payload.notes}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
