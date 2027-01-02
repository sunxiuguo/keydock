import { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Cloud,
  Copy,
  CreditCard,
  Send,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type { PaymentRailOption } from '../core/lead-api.ts';
import { KEYDOCK_PLAN_OPTIONS } from './SprintBookingModal.tsx';
import type { KeyDockLicenseEngine } from '../core/license-engine.ts';
import {
  buildSignedWebhookFixture,
  verifyAndNormalizeWebhook,
  type WebhookFixture,
} from '../core/mor-webhooks.ts';
import type { InMemoryLicenseStore } from '../core/store.ts';
import type {
  WebhookEventLog,
  WebhookProvider,
  WebhookVerificationResult,
} from '../core/types.ts';

interface WebhooksDeployTabProps {
  engine: KeyDockLicenseEngine;
  store: InMemoryLicenseStore;
  onStoreMutated: () => void;
  onTestKeyInSandbox: (key: string) => void;
  onOpenBooking: (plan: string, paymentMethod?: PaymentRailOption) => void;
  onNotify: (msg: string) => void;
}

const PROVIDERS: { id: WebhookProvider; label: string; headerName: string }[] = [
  { id: 'creem', label: 'Creem.io', headerName: 'creem-signature' },
  { id: 'stripe', label: 'Stripe', headerName: 'stripe-signature' },
  { id: 'paddle', label: 'Paddle', headerName: 'paddle-signature' },
  { id: 'afdian', label: '爱发电 (Afdian)', headerName: 'x-afdian-signature' },
];

const DEPLOY_COMMANDS = `# 1. Provision Cloudflare D1 database (then paste database_id into worker/wrangler.toml)
npx wrangler d1 create keydock --config worker/wrangler.toml

# 2. Apply KeyDock SQL schema (AUTOINCREMENT, atomic triggers, idempotent webhooks)
npx wrangler d1 execute keydock --config worker/wrangler.toml --remote --file=worker/schema.sql

# 3. Import your audited Lemon Squeezy export (downloaded from Migration Audit)
npx wrangler d1 execute keydock --config worker/wrangler.toml --remote --file=keydock-d1-migration.sql

# 4. Set MoR webhook secrets & deploy globally (all commands target worker/wrangler.toml)
npx wrangler secret put KEYDOCK_ADMIN_KEY --config worker/wrangler.toml
npx wrangler secret put CREEM_WEBHOOK_SECRET --config worker/wrangler.toml
npx wrangler secret put STRIPE_WEBHOOK_SECRET --config worker/wrangler.toml
npx wrangler secret put PADDLE_WEBHOOK_SECRET --config worker/wrangler.toml
npx wrangler secret put AFDIAN_WEBHOOK_SECRET --config worker/wrangler.toml
npx wrangler deploy --config worker/wrangler.toml`;

export function WebhooksDeployTab({
  engine,
  store,
  onStoreMutated,
  onTestKeyInSandbox,
  onOpenBooking,
  onNotify,
}: WebhooksDeployTabProps) {
  const [provider, setProvider] = useState<WebhookProvider>('creem');
  const [scenario, setScenario] = useState<'order_paid' | 'refunded' | 'subscription_canceled'>('order_paid');
  const [corruptSig, setCorruptSig] = useState(false);
  const [fixture, setFixture] = useState<WebhookFixture | null>(null);
  const [lastOrderId, setLastOrderId] = useState('ord_creem_90421');
  const [lastResult, setLastResult] = useState<{
    verification: WebhookVerificationResult;
    log: WebhookEventLog | null;
  } | null>(null);
  const [logs, setLogs] = useState<WebhookEventLog[]>([]);
  const [copiedDeploy, setCopiedDeploy] = useState(false);

  useEffect(() => {
    let active = true;
    void (async () => {
      const orderId = scenario === 'order_paid' ? `ord_${provider}_${Math.floor(10000 + Math.random() * 89999)}` : lastOrderId;
      const fx = await buildSignedWebhookFixture(provider, scenario, {
        orderId,
        subscriptionId: `sub_${provider}_77310`,
      });
      if (active) {
        setFixture(fx);
        if (scenario === 'order_paid') {
          setLastOrderId(orderId);
        }
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, scenario]);

  useEffect(() => {
    let active = true;
    void (async () => {
      const existingLogs = await store.listWebhookEvents();
      if (active) setLogs(existingLogs);
    })();
    return () => {
      active = false;
    };
  }, [store]);

  const handleDispatch = async () => {
    if (!fixture) return;
    const headers = { ...fixture.headers };
    if (corruptSig) {
      const sigHeader = PROVIDERS.find((p) => p.id === provider)!.headerName;
      headers[sigHeader] = 'forged_invalid_signature_0000deadbeef';
    }

    const verification = await verifyAndNormalizeWebhook({
      provider,
      rawBody: fixture.rawBody,
      headers,
      secret: fixture.secret,
    });

    let log: WebhookEventLog | null = null;
    if (verification.verified && verification.event) {
      log = await engine.applyWebhookEvent(verification.event);
      onStoreMutated();
      const updatedLogs = await store.listWebhookEvents();
      setLogs(updatedLogs);
      onNotify(
        log.actionTaken === 'issued'
          ? `Verified ${provider} webhook → Issued ${log.licenseKey}`
          : log.actionTaken === 'revoked'
            ? `Verified ${provider} webhook → Revoked ${log.licenseKey}`
            : `Webhook processed (${log.actionTaken})`,
      );
    } else {
      onNotify(`401 Unauthorized: ${verification.error}`);
    }

    setLastResult({ verification, log });
  };

  const handleCopyDeploy = async () => {
    await navigator.clipboard.writeText(DEPLOY_COMMANDS);
    setCopiedDeploy(true);
    window.setTimeout(() => setCopiedDeploy(false), 1800);
  };

  const activeProviderMeta = PROVIDERS.find((p) => p.id === provider)!;

  return (
    <>
      <div className="kd-section-head">
        <div>
          <h1 className="kd-h1">Multi-MoR Webhooks & Cloudflare Edge Deployment</h1>
          <p className="kd-subtitle">
            Decouple licensing from any single Merchant of Record. Test real cryptographic signature verification for Creem.io, Stripe, Paddle, and Afdian.
          </p>
        </div>
      </div>

      {/* Part 1: Multi-MoR Webhook Simulator */}
      <div className="kd-split-2">
        <section className="kd-panel">
          <div className="kd-panel-head">
            <h2 className="kd-h2">Webhook Event Simulator</h2>
            <span className="kd-badge accent mono">/v1/webhooks/{provider}</span>
          </div>

          <div className="kd-panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="kd-segmented" role="tablist" aria-label="Select Merchant of Record">
              {PROVIDERS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`kd-seg-btn ${provider === p.id ? 'active' : ''}`}
                  onClick={() => {
                    setProvider(p.id);
                    setLastResult(null);
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <div className="kd-form-grid">
              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-wh-scenario">Event Scenario</label>
                <select
                  id="kd-wh-scenario"
                  className="kd-select"
                  style={{ minWidth: 0 }}
                  value={scenario}
                  onChange={(e) => setScenario(e.target.value as 'order_paid' | 'refunded' | 'subscription_canceled')}
                >
                  <option value="order_paid">Order Paid → Auto-Issue Key</option>
                  <option value="refunded">Refund Created → Auto-Revoke Key</option>
                  <option value="subscription_canceled">Subscription Canceled → Revoke</option>
                </select>
              </div>

              <div className="kd-field" style={{ justifyContent: 'flex-end' }}>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 8,
                    cursor: 'pointer',
                    fontSize: 13,
                    padding: '7px 0',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={corruptSig}
                    onChange={(e) => setCorruptSig(e.target.checked)}
                  />
                  <span>Corrupt signature header (verify 401 rejection)</span>
                </label>
              </div>
            </div>

            {fixture && (
              <div className="kd-code-box">
                <div className="kd-code-head">
                  <span className="mono">
                    {activeProviderMeta.headerName}:{' '}
                    {(corruptSig ? 'forged_invalid_signature_0000deadbeef' : fixture.headers[activeProviderMeta.headerName] || '').slice(0, 34)}…
                  </span>
                  <span>HMAC-SHA256</span>
                </div>
                <pre className="kd-code-pre" style={{ maxHeight: 230 }}>{fixture.rawBody}</pre>
              </div>
            )}

            <button type="button" className="kd-btn kd-btn-primary" onClick={() => void handleDispatch()}>
              <Send size={14} />
              <span>Dispatch & Verify {activeProviderMeta.label} Webhook</span>
            </button>
          </div>
        </section>

        {/* Right: Normalization Result & Audit Log */}
        <section className="kd-panel">
          <div className="kd-panel-head">
            <h2 className="kd-h2">Normalized Pipeline & Event Log</h2>
            <span className="kd-badge neutral tabular">{logs.length} recorded</span>
          </div>

          <div className="kd-panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {lastResult ? (
              <>
                <div className={`kd-verdict ${lastResult.verification.verified ? 'ok' : 'danger'}`}>
                  {lastResult.verification.verified ? (
                    <ShieldCheck size={19} style={{ flexShrink: 0, marginTop: 2 }} />
                  ) : (
                    <ShieldAlert size={19} style={{ flexShrink: 0, marginTop: 2 }} />
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="kd-verdict-title">
                      {lastResult.verification.verified
                        ? `HTTP 200 · Signature Verified (${lastResult.log?.actionTaken})`
                        : 'HTTP 401 · Signature Rejected'}
                    </div>
                    <div className="kd-verdict-desc">
                      {lastResult.verification.verified
                        ? lastResult.log?.licenseKey
                          ? `License ${lastResult.log.licenseKey} updated via ${lastResult.verification.event?.rawEventType}.`
                          : `Event ${lastResult.verification.event?.eventId} processed (${lastResult.log?.actionTaken}).`
                        : lastResult.verification.error}
                    </div>
                    {lastResult.log?.licenseKey && (
                      <div style={{ marginTop: 8 }}>
                        <button
                          type="button"
                          className="kd-btn kd-btn-sm"
                          onClick={() => onTestKeyInSandbox(lastResult.log!.licenseKey!)}
                        >
                          <span>Activate {lastResult.log.licenseKey} in Sandbox</span>
                          <ArrowUpRight size={13} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {lastResult.verification.event && (
                  <div className="kd-code-box">
                    <div className="kd-code-head">
                      <span className="mono">Normalized KeyDock Event</span>
                      <span>MoR-agnostic schema</span>
                    </div>
                    <pre className="kd-code-pre" style={{ maxHeight: 200 }}>
                      {JSON.stringify(lastResult.verification.event, null, 2)}
                    </pre>
                  </div>
                )}
              </>
            ) : (
              <div
                style={{
                  padding: '20px 14px',
                  borderRadius: 'var(--r-sm)',
                  border: '1px dashed var(--border-default)',
                  color: 'var(--ink-secondary)',
                  fontSize: 13,
                }}
              >
                Click <strong>Dispatch & Verify</strong> on the left to validate the cryptographic webhook signature, normalize the MoR payload, and issue or revoke a real license key in the sandbox store.
              </div>
            )}

            {logs.length > 0 && (
              <div className="kd-table-wrap" style={{ border: '1px solid var(--border-subtle)', borderRadius: 'var(--r-sm)' }}>
                <table className="kd-table">
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Event</th>
                      <th>Action</th>
                      <th>License Key</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.slice(0, 6).map((l) => (
                      <tr key={`${l.provider}-${l.eventId}`}>
                        <td style={{ textTransform: 'capitalize', fontWeight: 600 }}>{l.provider}</td>
                        <td className="mono" style={{ fontSize: 12 }}>{l.normalizedType}</td>
                        <td>
                          <span
                            className={`kd-badge ${
                              l.actionTaken === 'issued' ||
                              l.actionTaken === 'reactivated' ||
                              l.actionTaken === 'subscription_linked'
                                ? 'ok'
                                : l.actionTaken === 'revoked'
                                  ? 'danger'
                                  : l.actionTaken === 'pending_payment' ||
                                      l.actionTaken === 'partial_refund_ignored' ||
                                      l.actionTaken === 'refunded_terminal_ignored' ||
                                      l.actionTaken === 'canceled_order_ignored'
                                    ? 'warn'
                                    : 'neutral'
                            }`}
                          >
                            {l.actionTaken}
                          </span>
                        </td>
                        <td className="mono" style={{ fontSize: 12 }}>
                          {l.licenseKey ?? '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Part 2: Cloudflare Workers + D1 Self-Host Guide */}
      <section className="kd-panel">
        <div className="kd-panel-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Terminal size={16} />
            <h2 className="kd-h2">Deploy to Cloudflare Workers + D1 in 4 Commands</h2>
          </div>
          <div className="kd-actions-row">
            <span className="kd-badge ok">Workers Free: 100k req/day · D1 Free: 5M reads + 100k row writes/day</span>
            <button type="button" className="kd-btn kd-btn-sm" onClick={() => void handleCopyDeploy()}>
              {copiedDeploy ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedDeploy ? 'Copied' : 'Copy Commands'}</span>
            </button>
          </div>
        </div>
        <div className="kd-code-box" style={{ borderRadius: 0, border: 'none' }}>
          <pre className="kd-code-pre">{DEPLOY_COMMANDS}</pre>
        </div>
        <div
          style={{
            padding: '10px 16px',
            borderTop: '1px solid var(--border-subtle)',
            fontSize: 12.5,
            color: 'var(--ink-secondary)',
            background: 'var(--bg-subtle)',
          }}
        >
          <strong>Cloudflare Free Tier Capacity Note:</strong> Workers Free includes <strong>100,000 requests/day</strong> and D1 Free includes <strong>5M row reads/day + 100,000 row writes/day</strong>. Because a single <code>/activate</code> writes multiple table and index rows, the free tier comfortably serves indie and small-team apps running tens of thousands of daily read-only <code>/validate</code> checks plus thousands to tens of thousands of <code>/activate</code> calls.
        </div>
      </section>

      {/* Part 3: Self-host, planned hosting and staged migration scope */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="kd-section-head">
          <div>
            <h2 className="kd-h2" style={{ fontSize: 17 }}>
              Staged migration assessment and cutover support ($299–$450)
            </h2>
            <p className="kd-subtitle">
              KeyDock is MIT software and Keygen CE also offers free self-hosting. Compare actual hosting and maintenance costs. Request a staged migration assessment; 48h is an indicative assessment target, subject to scope, access and availability.
            </p>
          </div>
        </div>

        <div className="kd-pricing-grid">
          <div className="kd-plan">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontWeight: 700, fontSize: 15 }}>Self-Hosted Core</span>
              <span className="kd-badge neutral">MIT Open Source</span>
            </div>
            <div className="kd-plan-price tabular">
              $0 <span className="kd-plan-period">/ forever</span>
            </div>
            <ul className="kd-plan-list">
              <li><Check size={14} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 3 }} /> Lemon Squeezy License API compatibility on your Cloudflare Workers + D1</li>
              <li><Check size={14} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 3 }} /> Ed25519 offline token signing + Creem, Stripe, Paddle &amp; Afdian adapters</li>
              <li><Check size={14} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 3 }} /> Unlimited keys, custom domains, and full source control</li>
            </ul>
            <a
              href="https://github.com/sunxiuguo/keydock"
              target="_blank"
              rel="noreferrer"
              className="kd-btn"
              style={{ width: '100%' }}
            >
              <Cloud size={14} />
              <span>Clone &amp; Deploy Worker</span>
            </a>
          </div>

          <div className="kd-plan">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontWeight: 700, fontSize: 15 }}>Planned Indie Cloud / Studio</span>
              <span className="kd-badge accent">Availability unverified</span>
            </div>
            <div className="kd-plan-price tabular">
              $19 <span className="kd-plan-period">/ mo · Studio $49/mo</span>
            </div>
            <ul className="kd-plan-list">
              <li><Check size={14} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 3 }} /> Proposed custom domain SSL; availability not verified</li>
              <li><Check size={14} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 3 }} /> Target Indie: 10k active licenses · Studio: 100k licenses &amp; multi-product audit logs</li>
              <li><Check size={14} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 3 }} /> Planned daily D1 snapshots, webhook retries &amp; uptime alerts</li>
            </ul>
            <button
              type="button"
              className="kd-btn"
              style={{ width: '100%' }}
              onClick={() => onOpenBooking(KEYDOCK_PLAN_OPTIONS[2])}
            >
              <Send size={14} />
              <span>Check planned hosting availability</span>
            </button>
          </div>

          <div className="kd-plan featured">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontWeight: 700, fontSize: 15 }}>Staged Migration Support</span>
              <span className="kd-badge danger">48h assessment target</span>
            </div>
            <div className="kd-plan-price tabular">
              $299–$450 <span className="kd-plan-period">one-time</span>
            </div>
            <ul className="kd-plan-list">
              <li><Check size={14} style={{ color: 'var(--accent)', flexShrink: 0, marginTop: 3 }} /> <strong>$299 Single-App:</strong> Lemon Squeezy CSV/API + instance UUID audit, D1 import, proposed Worker + custom domain SSL setup &amp; staging contract verification</li>
              <li><Check size={14} style={{ color: 'var(--accent)', flexShrink: 0, marginTop: 3 }} /> <strong>$450 Multi-Product:</strong> Missing-UUID export or +1 grace-seat re-activation plan, PayPal subscriber rebind kit &amp; staged webhook verification for up to 2 MoRs (Creem, Stripe, Paddle, or Afdian)</li>
              <li><Check size={14} style={{ color: 'var(--accent)', flexShrink: 0, marginTop: 3 }} /> Indicative 48h assessment after scope, access and availability are confirmed; preserve instance UUIDs and verify clients, entitlements and rollback in staging. Agree production timing separately; uninterrupted operation is not guaranteed</li>
            </ul>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button
                type="button"
                className="kd-btn kd-btn-primary"
                style={{ width: '100%' }}
                onClick={() => onOpenBooking(KEYDOCK_PLAN_OPTIONS[0])}
              >
                <Send size={14} />
                <span>Request migration scope ($299–$450)</span>
              </button>
              <button
                type="button"
                className="kd-btn"
                style={{ width: '100%' }}
                onClick={() => onOpenBooking(KEYDOCK_PLAN_OPTIONS[0], 'afdian-cny')}
              >
                <CreditCard size={14} />
                <span>CNY 爱发电范围咨询 (¥1,999–¥2,999)</span>
              </button>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
