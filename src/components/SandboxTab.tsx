import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Play, PowerOff, ShieldCheck } from 'lucide-react';
import type { KeyDockLicenseEngine } from '../core/license-engine.ts';
import { generateDropInSnippets, type DropInSnippets } from '../core/ls-migration.ts';
import type { InMemoryLicenseStore } from '../core/store.ts';
import type { LicenseRecord } from '../core/types.ts';

interface SandboxTabProps {
  engine: KeyDockLicenseEngine;
  store: InMemoryLicenseStore;
  storeVersion: number;
  selectedKey: string;
  onSelectKey: (key: string) => void;
  onStoreMutated: () => void;
  onNotify: (msg: string) => void;
}

interface LastExchange {
  endpoint: '/v1/licenses/activate' | '/v1/licenses/validate' | '/v1/licenses/deactivate';
  status: number;
  latencyMs: number;
  requestBody: Record<string, string>;
  responseBody: unknown;
}

export function SandboxTab({
  engine,
  store,
  storeVersion,
  selectedKey,
  onSelectKey,
  onStoreMutated,
  onNotify,
}: SandboxTabProps) {
  const [baseUrl, setBaseUrl] = useState('https://licenses.yourdomain.com');
  const [instanceName, setInstanceName] = useState('MacBook-Pro-M4.local');
  // null is the one-time default pending for this store/key selection. An
  // explicit empty string is a valid user choice (validate without instance).
  const [instanceField, setInstanceField] = useState<{
    store: InMemoryLicenseStore; key: string; value: string | null; edits: number;
  }>({ store, key: selectedKey, value: null, edits: 0 });
  const fieldMatches = instanceField.store === store && instanceField.key === selectedKey;
  if (!fieldMatches) {
    setInstanceField({ store, key: selectedKey, value: null, edits: instanceField.edits + 1 });
  }
  const instanceIdInput = fieldMatches ? instanceField.value ?? '' : '';
  const setInstanceIdInput = (value: string) => {
    setInstanceField((previous) => ({
      store, key: selectedKey, value,
      edits: previous.edits + 1,
    }));
  };
  const [snippetLang, setSnippetLang] = useState<keyof DropInSnippets>('curl');
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [recordSnapshot, setRecordSnapshot] = useState<{
    store: InMemoryLicenseStore; key: string; record: LicenseRecord | null;
  } | null>(null);
  const currentRecord = recordSnapshot?.store === store && recordSnapshot.key === selectedKey
    ? recordSnapshot.record : null;
  const [presets, setPresets] = useState<{ label: string; key: string }[]>([]);
  const [exchange, setExchange] = useState<LastExchange | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      const all = await store.listLicenses();
      const headroom = all.find(
        (r) => (r.status === 'active' || r.status === 'inactive') && r.activation_limit > 0 && r.activation_usage < r.activation_limit,
      );
      const atLimit = all.find(
        (r) => r.status === 'active' && r.activation_limit > 0 && r.activation_usage >= r.activation_limit,
      );
      const expired = all.find((r) => r.status === 'expired');
      const disabled = all.find((r) => r.status === 'disabled');

      const nextPresets: { label: string; key: string }[] = [];
      if (headroom) nextPresets.push({ label: 'Active w/ Headroom', key: headroom.key });
      if (atLimit) nextPresets.push({ label: 'At Seat Limit', key: atLimit.key });
      if (expired) nextPresets.push({ label: 'Expired Key', key: expired.key });
      if (disabled) nextPresets.push({ label: 'Disabled Key', key: disabled.key });

      if (active) setPresets(nextPresets);

      const targetKey = selectedKey || headroom?.key || all[0]?.key || '';
      if (active && !selectedKey && targetKey) {
        onSelectKey(targetKey);
      }

      const rec = targetKey ? await store.getLicenseByKey(targetKey) : null;
      if (active && targetKey === selectedKey) {
        setRecordSnapshot({ store, key: targetKey, record: rec });
        setInstanceField((previous) => {
          if (previous.store !== store || previous.key !== targetKey || previous.value !== null) {
            return previous;
          }
          return { ...previous, value: rec?.instances[0]?.id ?? '' };
        });
      }
    })();

    return () => {
      active = false;
    };
  }, [store, storeVersion, selectedKey, onSelectKey]);

  // Auto-run an initial validate on first entry so the JSON inspector is never blank
  useEffect(() => {
    if (!selectedKey || exchange) return;
    let active = true;
    void (async () => {
      const t0 = performance.now();
      const res = await engine.validate({ license_key: selectedKey });
      const dt = Number((performance.now() - t0).toFixed(2));
      if (active) {
        setExchange({
          endpoint: '/v1/licenses/validate',
          status: res.status,
          latencyMs: dt,
          requestBody: { license_key: selectedKey },
          responseBody: res.body,
        });
      }
    })();
    return () => {
      active = false;
    };
  }, [selectedKey, engine, exchange]);

  const runActivate = async () => {
    const t0 = performance.now();
    const res = await engine.activate({
      license_key: selectedKey,
      instance_name: instanceName,
    });
    const dt = Number((performance.now() - t0).toFixed(2));
    setExchange({
      endpoint: '/v1/licenses/activate',
      status: res.status,
      latencyMs: dt,
      requestBody: { license_key: selectedKey, instance_name: instanceName },
      responseBody: res.body,
    });
    const activatedId = res.body.instance?.id;
    if (activatedId) {
      setInstanceField((previous) => {
        if (previous.store !== store || previous.key !== selectedKey || previous.edits !== instanceField.edits) {
          return previous;
        }
        return { ...previous, value: activatedId, edits: previous.edits + 1 };
      });
    }
    onStoreMutated();
    onNotify(res.body.activated ? `Seat activated (${res.body.instance?.name})` : `Blocked: ${res.body.error}`);
  };

  const runValidate = async (overrideInstanceId?: string) => {
    const instId = overrideInstanceId !== undefined ? overrideInstanceId : instanceIdInput;
    const t0 = performance.now();
    const res = await engine.validate({
      license_key: selectedKey,
      instance_id: instId || undefined,
    });
    const dt = Number((performance.now() - t0).toFixed(2));
    const reqBody: Record<string, string> = { license_key: selectedKey };
    if (instId) reqBody.instance_id = instId;
    setExchange({
      endpoint: '/v1/licenses/validate',
      status: res.status,
      latencyMs: dt,
      requestBody: reqBody,
      responseBody: res.body,
    });
    onStoreMutated();
  };

  const runDeactivate = async (overrideInstanceId?: string) => {
    const instId = overrideInstanceId ?? instanceIdInput;
    const t0 = performance.now();
    const res = await engine.deactivate({
      license_key: selectedKey,
      instance_id: instId,
    });
    const dt = Number((performance.now() - t0).toFixed(2));
    setExchange({
      endpoint: '/v1/licenses/deactivate',
      status: res.status,
      latencyMs: dt,
      requestBody: { license_key: selectedKey, instance_id: instId },
      responseBody: res.body,
    });
    if (res.body.deactivated) {
      setInstanceField((previous) => {
        if (previous.store !== store || previous.key !== selectedKey || previous.edits !== instanceField.edits || previous.value !== instId) {
          return previous;
        }
        return { ...previous, value: '', edits: previous.edits + 1 };
      });
    }
    onStoreMutated();
    onNotify(res.body.deactivated ? 'Seat deactivated and freed' : `Failed: ${res.body.error}`);
  };

  const snippets = useMemo(
    () =>
      generateDropInSnippets({
        baseUrl: baseUrl.trim() || 'https://licenses.yourdomain.com',
        licenseKey: selectedKey || '38B1460A-5104-4067-A91D-77B872934D51',
        instanceName: instanceName.trim() || 'MacBook-Pro-M4.local',
        instanceId: instanceIdInput.trim() || undefined,
      }),
    [baseUrl, selectedKey, instanceName, instanceIdInput],
  );

  const handleCopySnippet = async () => {
    await navigator.clipboard.writeText(snippets[snippetLang]);
    setCopiedSnippet(true);
    window.setTimeout(() => setCopiedSnippet(false), 1800);
  };

  const unlimited = currentRecord ? !currentRecord.activation_limit || currentRecord.activation_limit <= 0 : false;
  const seatPct =
    currentRecord && !unlimited
      ? Math.min(100, Math.round((currentRecord.activation_usage / currentRecord.activation_limit) * 100))
      : 0;

  return (
    <>
      <div className="kd-section-head">
        <div>
          <h1 className="kd-h1">Drop-in Lemon Squeezy API Sandbox</h1>
          <p className="kd-subtitle">
            Exercise local API-style <code>/v1/licenses/activate</code>, <code>/validate</code>, and <code>/deactivate</code> responses against the imported sample store. Verify real client response handling before switching its base URL.
          </p>
        </div>

        <div className="kd-segmented" role="group" aria-label="Load preset license key">
          {presets.map((p) => (
            <button
              key={p.label}
              type="button"
              className={`kd-seg-btn ${selectedKey === p.key ? 'active' : ''}`}
              onClick={() => {
                onSelectKey(p.key);
                setExchange(null);
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      <div className="kd-split-2">
        {/* Left: Local API Runner + Seat State */}
        <section className="kd-panel">
          <div className="kd-panel-head">
            <h2 className="kd-h2">Local API Runner</h2>
            {currentRecord ? (
              <span
                className={`kd-badge ${
                  currentRecord.status === 'active' || currentRecord.status === 'inactive'
                    ? 'ok'
                    : currentRecord.status === 'expired'
                      ? 'warn'
                      : 'danger'
                }`}
              >
                Status: {currentRecord.status}
              </span>
            ) : (
              <span className="kd-badge neutral">Unknown Key (404 test)</span>
            )}
          </div>

          <div className="kd-panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="kd-form-grid">
              <div className="kd-field full">
                <label className="kd-label" htmlFor="kd-sandbox-key">
                  license_key
                </label>
                <input
                  id="kd-sandbox-key"
                  className="kd-input mono"
                  value={selectedKey}
                  onChange={(e) => onSelectKey(e.target.value)}
                />
              </div>

              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-sandbox-inst-name">
                  instance_name (for activate)
                </label>
                <input
                  id="kd-sandbox-inst-name"
                  className="kd-input"
                  value={instanceName}
                  onChange={(e) => setInstanceName(e.target.value)}
                />
              </div>

              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-sandbox-inst-id">
                  instance_id (for validate / deactivate)
                </label>
                <input
                  id="kd-sandbox-inst-id"
                  className="kd-input mono"
                  placeholder="Optional for validate"
                  value={instanceIdInput}
                  onChange={(e) => setInstanceIdInput(e.target.value)}
                />
              </div>
            </div>

            <div className="kd-actions-row">
              <button type="button" className="kd-btn kd-btn-primary" onClick={() => void runActivate()}>
                <Play size={13} />
                <span>POST /activate</span>
              </button>
              <button type="button" className="kd-btn" onClick={() => void runValidate()}>
                <ShieldCheck size={14} />
                <span>POST /validate</span>
              </button>
              <button
                type="button"
                className="kd-btn kd-btn-danger"
                onClick={() => void runDeactivate()}
              >
                <PowerOff size={13} />
                <span>POST /deactivate</span>
              </button>
            </div>

            {/* Live Seat Occupancy & Bound Instances */}
            {currentRecord && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    fontSize: 13,
                  }}
                >
                  <span style={{ fontWeight: 600 }}>
                    Seat Occupancy · {currentRecord.meta.customer_name} ({currentRecord.meta.variant_name})
                  </span>
                  <span className="tabular mono" style={{ fontWeight: 600 }}>
                    {currentRecord.activation_usage} / {unlimited ? '∞' : currentRecord.activation_limit}
                  </span>
                </div>
                <div className="kd-seat-track" style={{ width: '100%', height: 8 }}>
                  <div
                    className={`kd-seat-fill ${
                      !unlimited && currentRecord.activation_usage >= currentRecord.activation_limit
                        ? 'full'
                        : ''
                    }`}
                    style={{ width: `${unlimited ? 30 : seatPct}%` }}
                  />
                </div>

                {currentRecord.instances.length > 0 ? (
                  <div className="kd-instance-list">
                    {currentRecord.instances.map((inst) => (
                      <div key={inst.id} className="kd-instance-row">
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: 13 }}>{inst.name}</div>
                          <div className="mono" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                            {inst.id}
                          </div>
                        </div>
                        <div className="kd-actions-row">
                          <button
                            type="button"
                            className="kd-btn kd-btn-sm"
                            onClick={() => {
                              setInstanceIdInput(inst.id);
                              void runValidate(inst.id);
                            }}
                          >
                            Validate
                          </button>
                          <button
                            type="button"
                            className="kd-btn kd-btn-sm kd-btn-danger"
                            onClick={() => void runDeactivate(inst.id)}
                          >
                            Deactivate
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>
                    No active machine instances bound yet. Click <strong>POST /activate</strong> to claim seat #1.
                  </div>
                )}
              </div>
            )}

            {/* Lemon Squeezy-style Response Well */}
            {exchange && (
              <div className="kd-code-box">
                <div className="kd-code-head tabular" style={{ flexWrap: 'wrap' }}>
                  <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    POST {exchange.endpoint}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
                    <span>{exchange.latencyMs}ms</span>
                    <span
                      className={`kd-badge ${exchange.status === 200 ? 'ok' : 'danger'}`}
                      style={{ padding: '1px 7px' }}
                    >
                      HTTP {exchange.status}{' '}
                      {exchange.status === 200
                        ? 'OK'
                        : exchange.status === 400
                          ? 'Bad Request'
                          : exchange.status === 404
                            ? 'Not Found'
                            : exchange.status === 422
                              ? 'Unprocessable'
                              : ''}
                    </span>
                  </div>
                </div>
                <pre className="kd-code-pre">{JSON.stringify(exchange.responseBody, null, 2)}</pre>
              </div>
            )}
          </div>
        </section>

        {/* Right: 1-Line Base URL Drop-in Snippets */}
        <section className="kd-panel">
          <div className="kd-panel-head">
            <h2 className="kd-h2">Base-URL Cutover Example</h2>
            <span className="kd-badge ok">LS-style JSON response</span>
          </div>

          <div className="kd-panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="kd-field">
              <label className="kd-label" htmlFor="kd-base-url">
                Your KeyDock Worker Base URL
              </label>
              <input
                id="kd-base-url"
                className="kd-input mono"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </div>

            <div className="kd-url-diff" aria-label="Base URL replacement diff">
              <div className="kd-diff-del">- https://api.lemonsqueezy.com/v1/licenses/activate</div>
              <div className="kd-diff-add">
                + {(baseUrl.trim() || 'https://licenses.yourdomain.com').replace(/\/+$/, '')}/v1/licenses/activate
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div className="kd-segmented" role="tablist" aria-label="Client snippet language">
                {(
                  [
                    ['curl', 'curl'],
                    ['typescript', 'TypeScript'],
                    ['swift', 'Swift'],
                    ['python', 'Python'],
                  ] as [keyof DropInSnippets, string][]
                ).map(([lang, label]) => (
                  <button
                    key={lang}
                    type="button"
                    className={`kd-seg-btn ${snippetLang === lang ? 'active' : ''}`}
                    onClick={() => setSnippetLang(lang)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <button type="button" className="kd-btn kd-btn-sm" onClick={() => void handleCopySnippet()}>
                {copiedSnippet ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedSnippet ? 'Copied' : 'Copy Snippet'}</span>
              </button>
            </div>

            <div className="kd-code-box">
              <div className="kd-code-head">
                <span className="mono">{snippetLang} · drop-in client</span>
                <span>Form-encoded & JSON supported</span>
              </div>
              <pre className="kd-code-pre">{snippets[snippetLang]}</pre>
            </div>
          </div>
        </section>
      </div>
    </>
  );
}
