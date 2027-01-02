import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  CreditCard,
  ExternalLink,
  Mail,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  AFDIAN_PAY_URL,
  DIRECT_CONTACT_EMAIL,
  formatKeyDockSummary,
  type KeyDockLeadPayload,
  type PaymentRailOption,
  submitKeyDockLead,
} from '../core/lead-api.ts';

export const KEYDOCK_PLAN_OPTIONS = [
  '48h Single-App Cutover Sprint ($299 / ¥1,999)',
  '48h Multi-Product & PayPal Sprint ($450 / ¥2,999)',
  'Indie Managed Cloud ($19/mo)',
  'Studio Managed Cloud ($49/mo)',
] as const;

// Preserve stable plan strings used by submission and payment selection, while
// presenting qualified labels to prospective users.
const PLAN_LABELS = [
  'Staged Single-App ($299 / ¥1,999)',
  'Staged Multi-Product ($450 / ¥2,999)',
  'Planned Indie Cloud ($19/mo)',
  'Planned Studio Cloud ($49/mo)',
] as const;
function planLabel(plan: string): string {
  const index = KEYDOCK_PLAN_OPTIONS.findIndex((option) => option === plan);
  return PLAN_LABELS[index] ?? plan;
}

interface SprintBookingModalProps {
  open: boolean;
  initialPlan: string;
  initialPaymentMethod?: PaymentRailOption;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

export function SprintBookingModal({
  open,
  initialPlan,
  initialPaymentMethod = 'usd-invoice',
  onClose,
  onNotify,
}: SprintBookingModalProps) {
  const [plan, setPlan] = useState(initialPlan || KEYDOCK_PLAN_OPTIONS[0]);
  const [email, setEmail] = useState('');
  const [projectUrl, setProjectUrl] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentRailOption>(initialPaymentMethod);
  const [notes, setNotes] = useState('');
  const [honeypot, setHoneypot] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{
    ref: string;
    message: string;
    submitted: KeyDockLeadPayload;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) {
      setPlan(initialPlan || KEYDOCK_PLAN_OPTIONS[0]);
      setPaymentMethod(initialPaymentMethod);
      setError(null);
      setReceipt(null);
    }
  }, [open, initialPlan, initialPaymentMethod]);

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      prevFocus?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;

  const isSprintPlan = (p: string) => p.startsWith('48h');
  const sprintCnyAmount = (p: string) => (p.includes('$450') ? '¥2,999' : '¥1,999');

  const currentPayload: KeyDockLeadPayload = {
    product: 'keydock',
    plan,
    email,
    projectUrl,
    paymentMethod,
    notes,
    website_hp: honeypot,
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const snapshot: KeyDockLeadPayload = { ...currentPayload };
    setSubmitting(true);
    setError(null);
    const res = await submitKeyDockLead(snapshot);
    setSubmitting(false);
    if (res.ok) {
      setReceipt({
        ref: res.ref,
        message:
          res.message ??
          'Scope inquiry recorded. Scope, availability, timing and payment terms are not yet confirmed.',
        submitted: snapshot,
      });
      onNotify?.(`Scope inquiry recorded (${res.ref})`);
    } else {
      setError(res.error);
    }
  };

  const activeSummaryPayload = receipt?.submitted ?? currentPayload;
  const activeIsSprint = isSprintPlan(activeSummaryPayload.plan);
  const displaySummaryPayload = { ...activeSummaryPayload, plan: planLabel(activeSummaryPayload.plan) };
  const displaySummary = `${formatKeyDockSummary(activeSummaryPayload, receipt?.ref)}\nRequested option: ${displaySummaryPayload.plan}\nThe Plan field is a legacy reference identifier, not a timing promise. This is a non-binding scope inquiry; availability, timing and payment are not confirmed.`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(displaySummary);
      setCopied(true);
      onNotify?.('Copied scope inquiry summary');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failures in restricted environments
    }
  };

  const backupMailHref = `mailto:${DIRECT_CONTACT_EMAIL}?subject=${encodeURIComponent(
    `KeyDock Scope Inquiry: ${displaySummaryPayload.plan}${receipt ? ` [${receipt.ref}]` : ''}`,
  )}&body=${encodeURIComponent(displaySummary)}`;

  return (
    <div
      className="kd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="kd-booking-title"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="kd-modal"
        style={{ outline: 'none' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="kd-panel-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Send size={15} />
            <h2 id="kd-booking-title" className="kd-h2">
              Migration scope or planned hosting availability inquiry
            </h2>
          </div>
          <button
            type="button"
            className="kd-btn kd-btn-icon"
            aria-label="Close booking modal"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div
          className="kd-panel-pad"
          style={{ display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}
        >
          <div className="kd-verdict ok">
            <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <div className="kd-verdict-title">
                {activeIsSprint
                  ? '48h initial assessment target · subject to scope, access and availability'
                  : 'Planned managed hosting · availability unverified'}
              </div>
              <div className="kd-verdict-desc">
                {activeIsSprint
                  ? 'Proposed 50% deposit or Upwork escrow before cutover, up to 2 revision rounds. Request scope and timing first; payment and production cutover are not confirmed.'
                  : 'These are planned options, not verified current services. Ask about capacity, custom domain DNS and availability before any billing or commitment.'}
              </div>
            </div>
          </div>

          {receipt ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="kd-verdict ok" role="status">
                <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <div className="kd-verdict-title">
                    Request Recorded · Ref <code className="mono">{receipt.ref}</code>
                  </div>
                  <div className="kd-verdict-desc">
                    {activeIsSprint && receipt.submitted.paymentMethod === 'afdian-cny'
                      ? `${receipt.message} Only after scope confirmation, if you choose to settle via Afdian, use the ${sprintCnyAmount(receipt.submitted.plan)} tier and include Ref ${receipt.ref} in the order note.`
                      : `${receipt.message} Use Ref ${receipt.ref} when discussing the requested ${planLabel(receipt.submitted.plan)} option.`}
                    {' '}Scope, availability, timing, booking and payment are not confirmed by this receipt.
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {activeIsSprint && receipt.submitted.paymentMethod === 'afdian-cny' && (
                  <a
                    href={AFDIAN_PAY_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="kd-btn kd-btn-primary"
                  >
                    <CreditCard size={14} />
                    <span>打开爱发电 ({sprintCnyAmount(receipt.submitted.plan)} · 备注 {receipt.ref})</span>
                    <ExternalLink size={12} />
                  </a>
                )}
                <button type="button" className="kd-btn" onClick={() => void handleCopy()}>
                  <Copy size={14} />
                  <span>{copied ? 'Copied Summary' : 'Copy Scope Summary'}</span>
                </button>
                <button type="button" className="kd-btn" onClick={onClose}>
                  Done
                </button>
              </div>
            </div>
          ) : (
            <form
              onSubmit={(e) => void handleSubmit(e)}
              style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              <input
                type="text"
                name="website_hp"
                tabIndex={-1}
                autoComplete="off"
                aria-hidden="true"
                value={honeypot}
                onChange={(e) => setHoneypot(e.target.value)}
                style={{ position: 'absolute', left: '-9999px', width: 1, height: 1, opacity: 0 }}
              />

              <div className="kd-form-grid">
                <div className="kd-field">
                  <label className="kd-label" htmlFor="kd-book-plan">
                    Proposed package
                  </label>
                  <select
                    id="kd-book-plan"
                    className="kd-select"
                    value={plan}
                    onChange={(e) => setPlan(e.target.value)}
                    disabled={submitting}
                    required
                  >
                    {KEYDOCK_PLAN_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {planLabel(opt)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="kd-field">
                  <label className="kd-label" htmlFor="kd-book-email">
                    Work Email *
                  </label>
                  <input
                    id="kd-book-email"
                    type="email"
                    className="kd-input"
                    placeholder="founder@yourapp.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="kd-form-grid">
                <div className="kd-field">
                  <label className="kd-label" htmlFor="kd-book-url">
                    Product URL &amp; Active LS License Count (Optional)
                  </label>
                  <input
                    id="kd-book-url"
                    type="text"
                    className="kd-input"
                    placeholder="e.g. https://myapp.dev · ~1,500 keys -> Creem"
                    value={projectUrl}
                    onChange={(e) => setProjectUrl(e.target.value)}
                  />
                </div>

                <div className="kd-field">
                  <label className="kd-label" htmlFor="kd-book-rail">
                    Preferred Payment Rail
                  </label>
                  <select
                    id="kd-book-rail"
                    className="kd-select"
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value as PaymentRailOption)}
                    disabled={submitting}
                  >
                    <option value="usd-invoice">USD Fixed Quote (Upwork / Wise / Invoice)</option>
                    <option value="afdian-cny">CNY 爱发电直付 (Alipay / WeChat)</option>
                    <option value="upwork">Upwork Escrow Contract</option>
                    <option value="wise">Wise Bank Transfer</option>
                  </select>
                </div>
              </div>

              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-book-notes">
                  Target MoR, PayPal Subscribers &amp; Cutover Date (Optional)
                </label>
                <textarea
                  id="kd-book-notes"
                  className="kd-textarea"
                  rows={3}
                  placeholder="Target MoR (Stripe / Creem / Paddle / Afdian), instance UUID status, desired cutover date..."
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </div>

              {error && (
                <div className="kd-verdict danger" role="alert">
                  <div>
                    <div className="kd-verdict-title">Submission Notice</div>
                    <div className="kd-verdict-desc">{error}</div>
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button type="submit" className="kd-btn kd-btn-primary" disabled={submitting}>
                  <Send size={14} />
                  <span>{submitting ? 'Submitting…' : 'Submit Scope Inquiry & Get Ref ID'}</span>
                </button>
                <button type="button" className="kd-btn" onClick={() => void handleCopy()}>
                  <Copy size={13} />
                  <span>{copied ? 'Copied' : 'Copy Summary'}</span>
                </button>
                <a href={backupMailHref} className="kd-btn">
                  <Mail size={13} />
                  <span>Backup Email</span>
                </a>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
