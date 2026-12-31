import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import {
  generateEd25519KeyPair,
  signOfflineLicense,
  tamperOfflineTokenPayload,
  verifyOfflineLicense,
} from '../core/ed25519.ts';
import type {
  Ed25519KeyPair,
  OfflineVerificationResult,
} from '../core/types.ts';

interface SignerTabProps {
  initialLicenseKey: string;
  onNotify: (msg: string) => void;
}

export function SignerTab({ initialLicenseKey, onNotify }: SignerTabProps) {
  const [keyPair, setKeyPair] = useState<Ed25519KeyPair | null>(null);
  const [showPrivKey, setShowPrivKey] = useState(false);

  const [lic, setLic] = useState(initialLicenseKey || 'KD-PRO-8F4A-91C2-4D10');
  const [sub, setSub] = useState('founder@flowstage.dev');
  const [prd, setPrd] = useState('flowstage-pro');
  const [tier, setTier] = useState('studio');
  const [seats, setSeats] = useState(3);
  const [featInput, setFeatInput] = useState('offline, cli, ci-gate');
  const [expiryMode, setExpiryMode] = useState<'perpetual' | '1year' | 'expired'>('1year');
  const [machineId, setMachineId] = useState('mac-m4-fp-992a');

  const [signedToken, setSignedToken] = useState('');
  const [verifyInput, setVerifyInput] = useState('');
  const [verifyPubKey, setVerifyPubKey] = useState('');
  const [expectedMachineId, setExpectedMachineId] = useState('mac-m4-fp-992a');
  const [verdict, setVerdict] = useState<OfflineVerificationResult | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  const signCurrentClaims = async (kp: Ed25519KeyPair, overrides?: { expiry?: 'perpetual' | '1year' | 'expired' }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const mode = overrides?.expiry ?? expiryMode;
    const exp =
      mode === 'perpetual'
        ? null
        : mode === '1year'
          ? nowSec + 86400 * 365
          : nowSec - 3600;

    const features = featInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const signed = await signOfflineLicense(
      {
        kid: kp.keyId,
        lic: lic.trim() || 'KD-OFFLINE-0001',
        sub: sub.trim() || 'user@example.com',
        prd: prd.trim() || 'app-pro',
        tier: tier.trim() || 'pro',
        seats: Math.max(1, Number(seats) || 1),
        feat: features.length > 0 ? features : ['offline'],
        iat: nowSec,
        exp,
        mid: machineId.trim() || null,
      },
      kp.privateKeyHex,
    );

    setSignedToken(signed.token);
    setVerifyInput(signed.token);
    setVerifyPubKey(kp.publicKeyHex);
    const check = await verifyOfflineLicense(signed.token, kp.publicKeyHex, {
      expectedMachineId: expectedMachineId.trim() || null,
    });
    setVerdict(check);
  };

  useEffect(() => {
    let mounted = true;
    void (async () => {
      const kp = await generateEd25519KeyPair('kd_live_2027');
      if (!mounted) return;
      setKeyPair(kp);
      await signCurrentClaims(kp);
    })();
    return () => {
      mounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!verifyInput.trim() || !verifyPubKey.trim()) return;
    let mounted = true;
    void (async () => {
      const res = await verifyOfflineLicense(verifyInput, verifyPubKey, {
        expectedMachineId: expectedMachineId.trim() || null,
      });
      if (mounted) setVerdict(res);
    })();
    return () => {
      mounted = false;
    };
  }, [verifyInput, verifyPubKey, expectedMachineId]);

  const handleRotateKeyPair = async () => {
    const nextId = `kd_live_${Math.floor(1000 + Math.random() * 9000)}`;
    const kp = await generateEd25519KeyPair(nextId);
    setKeyPair(kp);
    await signCurrentClaims(kp);
    onNotify(`Generated fresh Ed25519 keypair (${nextId})`);
  };

  const handleSimulateTamper = () => {
    if (!signedToken) return;
    const tampered = tamperOfflineTokenPayload(signedToken, {
      seats: 9999,
      tier: 'enterprise-unlocked',
      exp: null,
    });
    setVerifyInput(tampered);
    onNotify('Mutated token payload (seats → 9999) without re-signing');
  };

  const handleWrongPublicKey = async () => {
    const rogue = await generateEd25519KeyPair('kd_rogue');
    setVerifyPubKey(rogue.publicKeyHex);
    onNotify('Swapped verifier to an untrusted public key');
  };

  const handleRestoreValid = () => {
    if (!keyPair) return;
    setVerifyInput(signedToken);
    setVerifyPubKey(keyPair.publicKeyHex);
    setExpectedMachineId(machineId);
  };

  const handleCopyToken = async () => {
    if (!signedToken) return;
    await navigator.clipboard.writeText(signedToken);
    setCopiedToken(true);
    window.setTimeout(() => setCopiedToken(false), 1800);
  };

  return (
    <>
      <div className="kd-section-head">
        <div>
          <h1 className="kd-h1">Offline Ed25519 License Signer & Verifier</h1>
          <p className="kd-subtitle">
            Issue compact, air-gapped <code>KD1.&lt;payload&gt;.&lt;sig&gt;</code> tokens verified offline inside macOS, Electron, or CLI apps with zero network dependency.
          </p>
        </div>
        <button type="button" className="kd-btn" onClick={() => void handleRotateKeyPair()}>
          <RefreshCw size={14} />
          <span>Rotate Ed25519 Keypair</span>
        </button>
      </div>

      <div className="kd-split-2">
        {/* Left: Keypair + Claims Issuer */}
        <section className="kd-panel">
          <div className="kd-panel-head">
            <h2 className="kd-h2">Signing Authority & Claims</h2>
            <span className="kd-badge accent mono">{keyPair?.keyId ?? 'loading...'}</span>
          </div>

          <div className="kd-panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {keyPair && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--r-sm)',
                  background: 'var(--bg-subtle)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span className="kd-label">Ed25519 Public Key (embed in client binary)</span>
                  <button
                    type="button"
                    className="kd-btn kd-btn-sm"
                    onClick={() => {
                      void navigator.clipboard.writeText(keyPair.publicKeyHex);
                      onNotify('Copied Ed25519 public key');
                    }}
                  >
                    <Copy size={12} />
                    <span>Copy</span>
                  </button>
                </div>
                <div className="mono" style={{ fontSize: 12, wordBreak: 'break-all', color: 'var(--ink-primary)' }}>
                  {keyPair.publicKeyHex}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span className="kd-label">Ed25519 Private Key (Cloudflare Worker secret)</span>
                  <button
                    type="button"
                    className="kd-btn kd-btn-sm"
                    onClick={() => setShowPrivKey((v) => !v)}
                  >
                    {showPrivKey ? <EyeOff size={12} /> : <Eye size={12} />}
                    <span>{showPrivKey ? 'Hide' : 'Reveal'}</span>
                  </button>
                </div>
                <div className="mono" style={{ fontSize: 12, wordBreak: 'break-all', color: 'var(--ink-muted)' }}>
                  {showPrivKey ? keyPair.privateKeyHex : '••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••'}
                </div>
              </div>
            )}

            <div className="kd-form-grid">
              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-off-lic">License Key</label>
                <input id="kd-off-lic" className="kd-input mono" value={lic} onChange={(e) => setLic(e.target.value)} />
              </div>
              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-off-sub">Customer Email</label>
                <input id="kd-off-sub" className="kd-input" value={sub} onChange={(e) => setSub(e.target.value)} />
              </div>
              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-off-prd">Product Slug</label>
                <input id="kd-off-prd" className="kd-input mono" value={prd} onChange={(e) => setPrd(e.target.value)} />
              </div>
              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-off-tier">Tier</label>
                <input id="kd-off-tier" className="kd-input" value={tier} onChange={(e) => setTier(e.target.value)} />
              </div>
              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-off-seats">Max Seats</label>
                <input
                  id="kd-off-seats"
                  type="number"
                  min={1}
                  max={999}
                  className="kd-input tabular"
                  value={seats}
                  onChange={(e) => setSeats(Number(e.target.value))}
                />
              </div>
              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-off-exp">Expiration</label>
                <select
                  id="kd-off-exp"
                  className="kd-select"
                  style={{ minWidth: 0 }}
                  value={expiryMode}
                  onChange={(e) => setExpiryMode(e.target.value as 'perpetual' | '1year' | 'expired')}
                >
                  <option value="1year">+1 Year Subscription</option>
                  <option value="perpetual">Perpetual / Lifetime</option>
                  <option value="expired">Expired (1h ago — test)</option>
                </select>
              </div>
              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-off-feat">Feature Flags (comma-separated)</label>
                <input id="kd-off-feat" className="kd-input mono" value={featInput} onChange={(e) => setFeatInput(e.target.value)} />
              </div>
              <div className="kd-field">
                <label className="kd-label" htmlFor="kd-off-mid">Bound Machine Fingerprint (optional)</label>
                <input
                  id="kd-off-mid"
                  className="kd-input mono"
                  placeholder="Leave blank for floating"
                  value={machineId}
                  onChange={(e) => {
                    setMachineId(e.target.value);
                    setExpectedMachineId(e.target.value);
                  }}
                />
              </div>
            </div>

            <button
              type="button"
              className="kd-btn kd-btn-primary"
              onClick={() => {
                if (keyPair) {
                  void signCurrentClaims(keyPair);
                  onNotify('Signed fresh Ed25519 offline token');
                }
              }}
            >
              <KeyRound size={14} />
              <span>Sign Offline License Token</span>
            </button>
          </div>
        </section>

        {/* Right: Signed Token + Offline Tamper Defense Verifier */}
        <section className="kd-panel">
          <div className="kd-panel-head">
            <h2 className="kd-h2">Offline Verification & Tamper Defense</h2>
            <button type="button" className="kd-btn kd-btn-sm" onClick={() => void handleCopyToken()}>
              {copiedToken ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedToken ? 'Copied' : `Copy Token (${signedToken.length} B)`}</span>
            </button>
          </div>

          <div className="kd-panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="kd-field">
              <label className="kd-label" htmlFor="kd-verify-token">
                Token Under Verification (edit any byte to test tamper detection)
              </label>
              <textarea
                id="kd-verify-token"
                className="kd-textarea mono"
                rows={4}
                style={{ fontSize: 12.5, wordBreak: 'break-all' }}
                value={verifyInput}
                onChange={(e) => setVerifyInput(e.target.value)}
              />
            </div>

            <div className="kd-actions-row">
              <button type="button" className="kd-btn kd-btn-danger kd-btn-sm" onClick={handleSimulateTamper}>
                <ShieldAlert size={13} />
                <span>Simulate Tamper (seats → 9999)</span>
              </button>
              <button type="button" className="kd-btn kd-btn-sm" onClick={() => void handleWrongPublicKey()}>
                <span>Test Wrong Public Key</span>
              </button>
              <button type="button" className="kd-btn kd-btn-sm" onClick={handleRestoreValid}>
                <span>Restore Valid Token</span>
              </button>
            </div>

            <div className="kd-field">
              <label className="kd-label" htmlFor="kd-verify-mid">
                Client Machine Fingerprint Check
              </label>
              <input
                id="kd-verify-mid"
                className="kd-input mono"
                value={expectedMachineId}
                onChange={(e) => setExpectedMachineId(e.target.value)}
              />
            </div>

            {verdict && (
              <div className={`kd-verdict ${verdict.valid ? 'ok' : 'danger'}`} role="status">
                {verdict.valid ? <ShieldCheck size={20} style={{ flexShrink: 0, marginTop: 2 }} /> : <ShieldAlert size={20} style={{ flexShrink: 0, marginTop: 2 }} />}
                <div style={{ minWidth: 0 }}>
                  <div className="kd-verdict-title">
                    {verdict.valid
                      ? 'Ed25519 Signature Valid — License Authorized Offline'
                      : `Verification Rejected (${verdict.reason})`}
                  </div>
                  <div className="kd-verdict-desc">
                    {verdict.valid
                      ? `Verified cryptographically against ${verifyPubKey.slice(0, 12)}… with zero network requests.`
                      : verdict.error}
                  </div>
                </div>
              </div>
            )}

            {verdict?.payload && (
              <div className="kd-code-box">
                <div className="kd-code-head">
                  <span className="mono">Decoded Payload Claims</span>
                  <span>{verdict.valid ? 'Trusted' : 'Untrusted / Tampered'}</span>
                </div>
                <pre className="kd-code-pre">{JSON.stringify(verdict.payload, null, 2)}</pre>
              </div>
            )}
          </div>
        </section>
      </div>
    </>
  );
}
