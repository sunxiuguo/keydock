import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Clock,
  Code2,
  Copy,
  CreditCard,
  Download,
  Search,
  Send,
  ShieldAlert,
} from 'lucide-react';
import type { PaymentRailOption } from '../core/lead-api.ts';
import { KEYDOCK_PLAN_OPTIONS } from './SprintBookingModal.tsx';
import {
  generateD1MigrationSql,
  generateJsonSeed,
} from '../core/ls-migration.ts';
import type {
  AuditedLicense,
  MigrationAuditReport,
} from '../core/types.ts';

interface AuditTabProps {
  datasetTitle: string;
  datasetSubtitle: string;
  report: MigrationAuditReport;
  onTestKeyInSandbox: (licenseKey: string) => void;
  onOpenBooking: (plan: string, paymentMethod?: PaymentRailOption) => void;
  onNotify: (msg: string) => void;
}

type FilterMode =
  | 'all'
  | 'active_seamless'
  | 'instances_missing_uuid'
  | 'activation_limit_reached'
  | 'paypal_rebind_risk'
  | 'billing_metadata_unknown'
  | 'expired_or_disabled';

const PAGE_SIZE = 25;

function downloadFile(content: string, filename: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function formatPaymentMethod(method: string): string {
  switch (method) {
    case 'paypal':
      return 'PayPal';
    case 'apple_pay':
      return 'Apple Pay';
    case 'alipay':
      return 'Alipay';
    case 'wechat_pay':
      return 'WeChat Pay';
    case 'sepa':
      return 'SEPA';
    case 'card':
      return 'Card';
    default:
      return 'Unknown';
  }
}

function renderBucketBadge(item: AuditedLicense) {
  if (item.bucket === 'active_seamless') {
    return <span className="kd-badge ok">No Listed Flags</span>;
  }
  if (item.bucket === 'instances_missing_uuid') {
    return (
      <span className="kd-badge warn">
        <AlertTriangle size={12} />
        Manual Review / Grace Seat
      </span>
    );
  }
  if (item.bucket === 'paypal_rebind_risk') {
    return (
      <span className="kd-badge danger">
        <ShieldAlert size={12} />
        PayPal Rebind Risk
      </span>
    );
  }
  if (item.bucket === 'billing_metadata_unknown') {
    return <span className="kd-badge warn"><AlertTriangle size={12} />Billing Review</span>;
  }
  if (item.bucket === 'activation_limit_reached') {
    return (
      <span className="kd-badge warn">
        <AlertTriangle size={12} />
        Limit Reached
      </span>
    );
  }
  return (
    <span className="kd-badge neutral">
      {item.record.status === 'disabled' ? 'Disabled' : 'Expired'}
    </span>
  );
}

export function AuditTab({
  datasetTitle,
  datasetSubtitle,
  report,
  onTestKeyInSandbox,
  onOpenBooking,
  onNotify,
}: AuditTabProps) {
  const [filter, setFilter] = useState<FilterMode>('all');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [previewMode, setPreviewMode] = useState<'none' | 'sql' | 'json'>('none');
  const [copiedPreview, setCopiedPreview] = useState(false);

  const { summary, items } = report;

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (filter === 'activation_limit_reached') {
        if (!item.risks.includes('activation_limit_reached')) return false;
      } else if (filter === 'instances_missing_uuid') {
        if (!item.risks.includes('instances_missing_uuid')) return false;
      } else if (filter === 'paypal_rebind_risk') {
        if (!item.risks.includes('paypal_rebind_risk')) return false;
      } else if (filter === 'billing_metadata_unknown') {
        if (!item.risks.includes('billing_metadata_unknown') || item.bucket === 'expired_or_disabled') return false;
      } else if (filter !== 'all' && item.bucket !== filter) {
        return false;
      }

      if (!q) return true;
      const r = item.record;
      return (
        r.key.toLowerCase().includes(q) ||
        r.meta.customer_email.toLowerCase().includes(q) ||
        r.meta.customer_name.toLowerCase().includes(q) ||
        r.meta.variant_name.toLowerCase().includes(q)
      );
    });
  }, [items, filter, query]);

  const totalPages = Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredItems.slice(start, start + PAGE_SIZE);
  }, [filteredItems, safePage]);

  const previewContent = useMemo(() => {
    if (previewMode === 'none') return '';
    if (previewMode === 'sql') {
      const sampleSlice = items.slice(0, 30).map((i) => i.record);
      return `${generateD1MigrationSql(sampleSlice)}\n-- Preview capped to first 30 rows; click Download D1 SQL for all ${items.length} licenses.`;
    }
    const seed = generateJsonSeed({
      ...report,
      items: items.slice(0, 15),
    });
    return JSON.stringify(
      {
        ...seed,
        _preview_note: `Showing 15 of ${items.length} licenses. Click Export JSON Seed for the full file.`,
      },
      null,
      2,
    );
  }, [previewMode, items, report]);

  const handleDownloadSql = () => {
    const sql = generateD1MigrationSql(items.map((i) => i.record));
    downloadFile(sql, 'keydock-d1-migration.sql', 'application/sql;charset=utf-8');
    onNotify(`Downloaded Cloudflare D1 SQL (${items.length} licenses)`);
  };

  const handleDownloadJson = () => {
    const seed = generateJsonSeed(report);
    downloadFile(JSON.stringify(seed, null, 2), 'keydock-seed.json', 'application/json;charset=utf-8');
    onNotify(`Exported KeyDock JSON Seed (${items.length} licenses)`);
  };

  const handleCopyPreview = async () => {
    if (!previewContent) return;
    await navigator.clipboard.writeText(previewContent);
    setCopiedPreview(true);
    window.setTimeout(() => setCopiedPreview(false), 1800);
  };

  const totalForBar = Math.max(1, summary.totalKeys);
  const missingUuidOnlyCount = items.filter((i) => i.bucket === 'instances_missing_uuid').length;
  const limitOnlyCount = items.filter((i) => i.bucket === 'activation_limit_reached').length;
  const paypalBucketCount = items.filter((i) => i.bucket === 'paypal_rebind_risk').length;
  const pctSeamless = (summary.seamlessCount / totalForBar) * 100;
  const pctMissingUuid = (missingUuidOnlyCount / totalForBar) * 100;
  const pctLimit = (limitOnlyCount / totalForBar) * 100;
  const pctPaypal = (paypalBucketCount / totalForBar) * 100;
  const unknownBillingOnlyCount = items.filter((i) => i.bucket === 'billing_metadata_unknown').length;
  const pctUnknownBilling = (unknownBillingOnlyCount / totalForBar) * 100;
  const pctArchived = (summary.expiredOrDisabledCount / totalForBar) * 100;

  const setBucketFilter = (next: FilterMode) => {
    setFilter(next);
    setPage(1);
  };

  return (
    <>
      <div className="kd-section-head">
        <div>
          <h1 className="kd-h1">{datasetTitle}</h1>
          <p className="kd-subtitle">
            {datasetSubtitle} · Parsed {summary.totalKeys.toLocaleString()} keys ({summary.sourceFormat.replace('_', ' ')})
          </p>
        </div>

        <div className="kd-actions-row">
          <button
            type="button"
            className="kd-btn"
            onClick={() => setPreviewMode((m) => (m === 'sql' ? 'none' : 'sql'))}
          >
            <Code2 size={14} />
            <span>{previewMode === 'sql' ? 'Hide SQL Preview' : 'Preview D1 SQL'}</span>
          </button>
          <button type="button" className="kd-btn" onClick={handleDownloadJson}>
            <Download size={14} />
            <span>Export JSON Seed</span>
          </button>
          <button type="button" className="kd-btn kd-btn-primary" onClick={handleDownloadSql}>
            <Download size={14} />
            <span>Download D1 SQL</span>
          </button>
        </div>
      </div>

      {/* 4-Column Architectural KPI Strip */}
      <section className="kd-kpi-grid" aria-label="Migration audit key metrics">
        <div className="kd-kpi-cell">
          <div className="kd-kpi-label">
            <span>No Listed Flags Rate</span>
            <span className="kd-badge ok tabular">{summary.activeMigratableCount} active</span>
          </div>
          <div className="kd-kpi-value ok tabular">{summary.seamlessRatePct.toFixed(1)}%</div>
          <div className="kd-kpi-meta tabular">
            {summary.seamlessCount.toLocaleString()} / {summary.activeMigratableCount.toLocaleString()} active keys have no listed seat/billing flags; verify cutover in staging
          </div>
        </div>

        <div className="kd-kpi-cell">
          <div className="kd-kpi-label">
            <span>Activation Limit Reached</span>
            <span className="kd-badge warn">Seats Full</span>
          </div>
          <div className="kd-kpi-value warn tabular">{summary.activationLimitReachedCount.toLocaleString()}</div>
          <div className="kd-kpi-meta tabular">
            {summary.totalActiveInstances.toLocaleString()} total active device seats to preserve
          </div>
        </div>

        <div className="kd-kpi-cell">
          <div className="kd-kpi-label">
            <span>PayPal Rebind Risk</span>
            <span className="kd-badge danger">Pre-3/31 Action</span>
          </div>
          <div className="kd-kpi-value danger tabular">{summary.paypalRebindRiskCount.toLocaleString()}</div>
          <div className="kd-kpi-meta">
            Recurring PayPal subs cannot auto-transfer out of Lemon Squeezy
          </div>
        </div>

        <div className="kd-kpi-cell">
          <div className="kd-kpi-label">
            <span>Hosting Cost Comparison</span>
            <span className="kd-badge accent">MIT Self-Host</span>
          </div>
          <div className="kd-kpi-value tabular">MIT</div>
          <div className="kd-kpi-meta tabular">
            KeyDock software is MIT; Keygen CE also offers free self-hosting. Compare actual operating costs.
          </div>
        </div>
      </section>

      {/* Stacked Health Composition Bar */}
      <section className="kd-health-strip" aria-label="License health breakdown">
        <div className="kd-health-track">
          {pctSeamless > 0 && (
            <button
              type="button"
              className="kd-health-seg seamless"
              style={{ width: `${pctSeamless}%` }}
              title={`No listed seat/billing flags: ${summary.seamlessCount}`}
              onClick={() => setBucketFilter('active_seamless')}
            />
          )}
          {pctMissingUuid > 0 && (
            <button
              type="button"
              className="kd-health-seg missing-uuid"
              style={{ width: `${pctMissingUuid}%` }}
              title={`Missing instance UUIDs (Manual Review / Grace Seat): ${summary.missingInstanceUuidCount}`}
              onClick={() => setBucketFilter('instances_missing_uuid')}
            />
          )}
          {pctLimit > 0 && (
            <button
              type="button"
              className="kd-health-seg limit"
              style={{ width: `${pctLimit}%` }}
              title={`Activation limit reached: ${summary.activationLimitReachedCount}`}
              onClick={() => setBucketFilter('activation_limit_reached')}
            />
          )}
          {pctPaypal > 0 && (
            <button
              type="button"
              className="kd-health-seg paypal"
              style={{ width: `${pctPaypal}%` }}
              title={`PayPal rebind risk: ${summary.paypalRebindRiskCount}`}
              onClick={() => setBucketFilter('paypal_rebind_risk')}
            />
          )}
          {pctUnknownBilling > 0 && (
            <button
              type="button"
              className="kd-health-seg"
              style={{ width: `${pctUnknownBilling}%`, background: 'var(--ink-muted)' }}
              title={`Billing evidence unknown: ${unknownBillingOnlyCount}`}
              onClick={() => setBucketFilter('billing_metadata_unknown')}
            />
          )}
          {pctArchived > 0 && (
            <button
              type="button"
              className="kd-health-seg archived"
              style={{ width: `${pctArchived}%` }}
              title={`Expired / Disabled: ${summary.expiredOrDisabledCount}`}
              onClick={() => setBucketFilter('expired_or_disabled')}
            />
          )}
        </div>
        <div className="kd-health-legend">
          <div className="kd-legend-items tabular">
            <button type="button" className="kd-legend-item" onClick={() => setBucketFilter('active_seamless')}>
              <span className="kd-swatch" style={{ background: 'var(--ok)' }} />
              No Listed Flags ({summary.seamlessCount})
            </button>
            {summary.missingInstanceUuidCount > 0 && (
              <button type="button" className="kd-legend-item" onClick={() => setBucketFilter('instances_missing_uuid')}>
                <span className="kd-swatch" style={{ background: 'var(--accent)' }} />
                Missing UUID ({summary.missingInstanceUuidCount})
              </button>
            )}
            <button type="button" className="kd-legend-item" onClick={() => setBucketFilter('activation_limit_reached')}>
              <span className="kd-swatch" style={{ background: 'var(--warn)' }} />
              Limit Reached ({summary.activationLimitReachedCount})
            </button>
            <button type="button" className="kd-legend-item" onClick={() => setBucketFilter('paypal_rebind_risk')}>
              <span className="kd-swatch" style={{ background: 'var(--danger)' }} />
              PayPal Rebind ({summary.paypalRebindRiskCount})
            </button>
            {summary.billingMetadataUnknownCount > 0 && (
              <button type="button" className="kd-legend-item" onClick={() => setBucketFilter('billing_metadata_unknown')}>
                <span className="kd-swatch" style={{ background: 'var(--ink-muted)' }} />
                Billing Review ({summary.billingMetadataUnknownCount})
              </button>
            )}
            <button type="button" className="kd-legend-item" onClick={() => setBucketFilter('expired_or_disabled')}>
              <span className="kd-swatch" style={{ background: 'var(--border-strong)' }} />
              Expired / Disabled ({summary.expiredOrDisabledCount})
            </button>
          </div>
          <span style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
            Click any segment to filter ledger
          </span>
        </div>
      </section>

      {/* Optional SQL / JSON Seed Preview */}
      {previewMode !== 'none' && (
        <section className="kd-panel">
          <div className="kd-panel-head">
            <div className="kd-segmented" role="tablist" aria-label="Export artifact preview">
              <button
                type="button"
                className={`kd-seg-btn ${previewMode === 'sql' ? 'active' : ''}`}
                onClick={() => setPreviewMode('sql')}
              >
                Cloudflare D1 SQL
              </button>
              <button
                type="button"
                className={`kd-seg-btn ${previewMode === 'json' ? 'active' : ''}`}
                onClick={() => setPreviewMode('json')}
              >
                KeyDock JSON Seed
              </button>
            </div>
            <div className="kd-actions-row">
              <button type="button" className="kd-btn kd-btn-sm" onClick={() => void handleCopyPreview()}>
                {copiedPreview ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedPreview ? 'Copied' : 'Copy Preview'}</span>
              </button>
              <button type="button" className="kd-btn kd-btn-sm" onClick={() => setPreviewMode('none')}>
                Close
              </button>
            </div>
          </div>
          <div className="kd-code-box" style={{ borderRadius: 0, border: 'none' }}>
            <pre className="kd-code-pre">{previewContent}</pre>
          </div>
        </section>
      )}

      {/* License Ledger Table */}
      <section className="kd-panel" aria-label="Audited license ledger">
        <div className="kd-toolbar">
          <div className="kd-segmented tabular" role="tablist" aria-label="Filter licenses by migration status">
            {(
              [
                ['all', `All (${summary.totalKeys})`],
                ['active_seamless', `No flags (${summary.seamlessCount})`],
                ...(summary.missingInstanceUuidCount > 0
                  ? ([['instances_missing_uuid', `Missing UUID (${summary.missingInstanceUuidCount})`]] as [FilterMode, string][])
                  : []),
                ['activation_limit_reached', `Limit Reached (${summary.activationLimitReachedCount})`],
                ['paypal_rebind_risk', `PayPal Risk (${summary.paypalRebindRiskCount})`],
                ...(summary.billingMetadataUnknownCount > 0
                  ? ([['billing_metadata_unknown', `Billing Review (${summary.billingMetadataUnknownCount})`]] as [FilterMode, string][])
                  : []),
                ['expired_or_disabled', `Archived (${summary.expiredOrDisabledCount})`],
              ] as [FilterMode, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`kd-seg-btn ${filter === key ? 'active' : ''}`}
                onClick={() => setBucketFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="kd-search-wrap">
            <Search size={14} className="kd-search-icon" />
            <input
              type="search"
              className="kd-input kd-search-input"
              placeholder="Search key, email, customer, or plan..."
              aria-label="Search license ledger"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
            />
          </div>
        </div>

        <div className="kd-table-wrap">
          <table className="kd-table">
            <thead>
              <tr>
                <th>License Key</th>
                <th>Customer & Plan</th>
                <th>Seat Usage</th>
                <th>Billing & Gateway</th>
                <th>Migration Audit</th>
                <th style={{ textAlign: 'right' }}>Sandbox</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: '28px 16px', color: 'var(--ink-muted)' }}>
                    No licenses match the current filter.{' '}
                    <button
                      type="button"
                      className="kd-btn kd-btn-sm"
                      style={{ marginLeft: 8 }}
                      onClick={() => {
                        setFilter('all');
                        setQuery('');
                        setPage(1);
                      }}
                    >
                      Reset filters
                    </button>
                  </td>
                </tr>
              ) : (
                pageItems.map((item) => {
                  const r = item.record;
                  const unlimited = !r.activation_limit || r.activation_limit <= 0;
                  const ratio = unlimited
                    ? 40
                    : Math.min(100, Math.round((r.activation_usage / r.activation_limit) * 100));
                  const isFull = !unlimited && r.activation_usage >= r.activation_limit;

                  return (
                    <tr key={`${r.id}-${r.key}`}>
                      <td className="kd-key-cell">{r.key}</td>
                      <td>
                        <div className="kd-customer-name">{r.meta.customer_name}</div>
                        <div className="kd-customer-sub">
                          {r.meta.customer_email} · {r.meta.variant_name}
                        </div>
                      </td>
                      <td>
                        <div className="kd-seat-bar-wrap tabular">
                          <div className="kd-seat-track" aria-hidden="true">
                            <div
                              className={`kd-seat-fill ${isFull ? 'full' : ''}`}
                              style={{ width: `${ratio}%` }}
                            />
                          </div>
                          <span>
                            {r.activation_usage} / {unlimited ? '∞' : r.activation_limit}
                          </span>
                        </div>
                      </td>
                      <td>
                        <div style={{ fontWeight: 500 }}>
                          {r.billing_type === 'subscription' ? 'Subscription' : r.billing_type === 'one_time' ? 'One-Time' : 'Billing Type Unknown'} ·{' '}
                          {formatPaymentMethod(r.payment_method)}
                        </div>
                        <div className="kd-customer-sub tabular">
                          {r.expires_at ? `Expires ${r.expires_at.slice(0, 10)}` : 'No expiration recorded'}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, alignItems: 'flex-start' }}>
                          {renderBucketBadge(item)}
                          <span className="kd-customer-sub">{item.recommendedAction}</span>
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <button
                          type="button"
                          className="kd-btn kd-btn-sm"
                          onClick={() => onTestKeyInSandbox(r.key)}
                        >
                          <span>Test API</span>
                          <ArrowUpRight size={13} />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="kd-table-footer tabular">
          <span>
            Showing {filteredItems.length === 0 ? 0 : (safePage - 1) * PAGE_SIZE + 1}–
            {Math.min(safePage * PAGE_SIZE, filteredItems.length)} of{' '}
            {filteredItems.length.toLocaleString()} matching licenses
          </span>
          <div className="kd-actions-row">
            <button
              type="button"
              className="kd-btn kd-btn-sm"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </button>
            <span>
              Page {safePage} / {totalPages}
            </span>
            <button
              type="button"
              className="kd-btn kd-btn-sm"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              Next
            </button>
          </div>
        </div>
      </section>

      {/* Staged migration assessment callout */}
      <section className="kd-sprint-banner" aria-label="Staged migration assessment and cutover support">
        <div className="kd-sprint-top">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 className="kd-h2">
                Staged migration assessment and cutover support ($299–$450)
              </h2>
              <span className="kd-badge accent">
                <Clock size={12} /> 48h assessment target · scope review
              </span>
            </div>
            <p className="kd-subtitle" style={{ marginTop: 4 }}>
              Self-host KeyDock (MIT), or request a staged assessment before the March 31, 2027 shutdown. Preserve authentic instance UUIDs, verify client and entitlement states in staging, ship the compatible endpoint change early, and prepare rollback before cutover. Missing UUIDs need a pre-cutover <code>/v1/license-key-instances</code> export or planned re-activation; uninterrupted production operation is not guaranteed.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', flexShrink: 0 }}>
            <button
              type="button"
              className="kd-btn kd-btn-primary"
              onClick={() => onOpenBooking(KEYDOCK_PLAN_OPTIONS[0])}
            >
              <Send size={14} />
              <span>Request migration scope ($299–$450)</span>
            </button>
            <button
              type="button"
              className="kd-btn"
              onClick={() => onOpenBooking(KEYDOCK_PLAN_OPTIONS[0], 'afdian-cny')}
            >
              <CreditCard size={14} />
              <span>CNY 爱发电范围咨询 (取单号)</span>
            </button>
          </div>
        </div>

        <div className="kd-sprint-grid">
          <div className="kd-sprint-item">
            <Check size={14} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 2 }} />
            <span>
              <strong>$299 Single-App Support:</strong> Full Lemon Squeezy CSV/API + instance UUID audit, D1 schema &amp; seed import, proposed Worker custom domain SSL setup and staging <code>/activate</code> + <code>/validate</code> checks
            </span>
          </div>
          <div className="kd-sprint-item">
            <Check size={14} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 2 }} />
            <span>
              <strong>$450 Multi-Product &amp; PayPal Support:</strong> Multi-product D1 migration, missing-UUID export/re-activation grace-seat policy, PayPal rebind email kit, and staged verification of webhook wiring for up to 2 MoRs (choose from Stripe, Creem, Paddle, or Afdian)
            </span>
          </div>
          <div className="kd-sprint-item">
            <Check size={14} style={{ color: 'var(--ok)', flexShrink: 0, marginTop: 2 }} />
            <span>
              <strong>Indicative 48h Initial Assessment:</strong> Subject to scope, required access and availability; agree staging, verification evidence, rollback and production-cutover timing separately. No guaranteed cutover or SLA.
            </span>
          </div>
        </div>
      </section>
    </>
  );
}
