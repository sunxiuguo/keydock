import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  FileCheck2,
  KeyRound,
  TerminalSquare,
  Webhook,
} from 'lucide-react';
import { AuditTab } from './components/AuditTab.tsx';
import { HeaderBar } from './components/HeaderBar.tsx';
import { ImportModal } from './components/ImportModal.tsx';
import { SandboxTab } from './components/SandboxTab.tsx';
import { SignerTab } from './components/SignerTab.tsx';
import {
  KEYDOCK_PLAN_OPTIONS,
  SprintBookingModal,
} from './components/SprintBookingModal.tsx';
import { WebhooksDeployTab } from './components/WebhooksDeployTab.tsx';
import type { PaymentRailOption } from './core/lead-api.ts';
import { KeyDockLicenseEngine } from './core/license-engine.ts';
import { parseAndAuditLemonSqueezyExport } from './core/ls-migration.ts';
import { InMemoryLicenseStore } from './core/store.ts';
import type { MigrationAuditReport } from './core/types.ts';
import { SAMPLE_DATASETS } from './samples/datasets.ts';

type TabId = 'audit' | 'sandbox' | 'signer' | 'webhooks';

interface LoadedState {
  datasetId: string;
  title: string;
  subtitle: string;
  customFileName: string | null;
  report: MigrationAuditReport;
  store: InMemoryLicenseStore;
  engine: KeyDockLicenseEngine;
}

function buildStateFromRaw(
  datasetId: string,
  title: string,
  subtitle: string,
  rawExport: string,
  customFileName: string | null,
): LoadedState {
  const report = parseAndAuditLemonSqueezyExport(rawExport, '2026-12-31T12:00:00.000Z');
  const store = new InMemoryLicenseStore(report.items.map((i) => i.record));
  const engine = new KeyDockLicenseEngine(store);
  return {
    datasetId,
    title,
    subtitle,
    customFileName,
    report,
    store,
    engine,
  };
}

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [activeTab, setActiveTab] = useState<TabId>('audit');
  const [importOpen, setImportOpen] = useState(false);
  const [bookingState, setBookingState] = useState<{
    plan: string;
    paymentMethod: PaymentRailOption;
  } | null>(null);
  const [storeVersion, setStoreVersion] = useState(0);
  const [toast, setToast] = useState<string | null>(null);

  const [loaded, setLoaded] = useState<LoadedState>(() => {
    const first = SAMPLE_DATASETS[0];
    return buildStateFromRaw(first.id, first.title, first.subtitle, first.buildRawExport(), null);
  });

  const [selectedSandboxKey, setSelectedSandboxKey] = useState<string>(() => {
    const firstHeadroom = loaded.report.items.find((i) => i.bucket === 'active_seamless');
    return firstHeadroom?.record.key ?? loaded.report.items[0]?.record.key ?? '';
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const notify = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(id);
  }, [toast]);

  const handleSelectDataset = useCallback(
    (id: string) => {
      if (id === 'custom') return;
      const found = SAMPLE_DATASETS.find((d) => d.id === id);
      if (!found) return;
      const next = buildStateFromRaw(found.id, found.title, found.subtitle, found.buildRawExport(), null);
      setLoaded(next);
      const defaultKey =
        next.report.items.find((i) => i.bucket === 'active_seamless')?.record.key ??
        next.report.items[0]?.record.key ??
        '';
      setSelectedSandboxKey(defaultKey);
      setStoreVersion((v) => v + 1);
      notify(`Loaded ${found.title}`);
    },
    [notify],
  );

  const handleImportCustom = useCallback(
    (rawText: string, fileName: string): { ok: boolean; error?: string } => {
      try {
        const next = buildStateFromRaw(
          'custom',
          `Custom Export — ${fileName}`,
          'Client-side parsed Lemon Squeezy export · zero server upload',
          rawText,
          fileName,
        );
        setLoaded(next);
        const defaultKey =
          next.report.items.find((i) => i.bucket === 'active_seamless')?.record.key ??
          next.report.items[0]?.record.key ??
          '';
        setSelectedSandboxKey(defaultKey);
        setStoreVersion((v) => v + 1);
        setActiveTab('audit');
        notify(`Audited ${next.report.summary.totalKeys} licenses from ${fileName}`);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    },
    [notify],
  );

  const handleTestKeyInSandbox = useCallback((licenseKey: string) => {
    setSelectedSandboxKey(licenseKey);
    setActiveTab('sandbox');
  }, []);

  const tabs = useMemo(
    () => [
      {
        id: 'audit' as TabId,
        label: 'Migration Audit',
        icon: FileCheck2,
        count: loaded.report.summary.activeMigratableCount,
      },
      {
        id: 'sandbox' as TabId,
        label: 'Drop-in API Sandbox',
        icon: TerminalSquare,
        count: null,
      },
      {
        id: 'signer' as TabId,
        label: 'Offline Ed25519 Signer',
        icon: KeyRound,
        count: null,
      },
      {
        id: 'webhooks' as TabId,
        label: 'MoR Webhooks & Deploy',
        icon: Webhook,
        count: 4,
      },
    ],
    [loaded.report.summary.activeMigratableCount],
  );

  return (
    <div className="kd-shell" id="top">
      <HeaderBar
        datasets={SAMPLE_DATASETS}
        activeDatasetId={loaded.datasetId}
        customFileName={loaded.customFileName}
        onSelectDataset={handleSelectDataset}
        onOpenImport={() => setImportOpen(true)}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
      />

      <nav className="kd-nav-bar" aria-label="KeyDock workbench sections">
        <div className="kd-nav-inner">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                className={`kd-tab-btn ${activeTab === tab.id ? 'active' : ''}`}
                aria-current={activeTab === tab.id ? 'page' : undefined}
                onClick={() => setActiveTab(tab.id)}
              >
                <Icon size={15} />
                <span>{tab.label}</span>
                {tab.count !== null && (
                  <span className="kd-tab-count tabular">{tab.count}</span>
                )}
              </button>
            );
          })}
        </div>
      </nav>

      <main className="kd-main">
        {activeTab === 'audit' && (
          <AuditTab
            datasetTitle={loaded.title}
            datasetSubtitle={loaded.subtitle}
            report={loaded.report}
            onTestKeyInSandbox={handleTestKeyInSandbox}
            onOpenBooking={(plan, paymentMethod = 'usd-invoice') =>
              setBookingState({ plan, paymentMethod })
            }
            onNotify={notify}
          />
        )}

        {activeTab === 'sandbox' && (
          <SandboxTab
            engine={loaded.engine}
            store={loaded.store}
            storeVersion={storeVersion}
            selectedKey={selectedSandboxKey}
            onSelectKey={setSelectedSandboxKey}
            onStoreMutated={() => setStoreVersion((v) => v + 1)}
            onNotify={notify}
          />
        )}

        {activeTab === 'signer' && (
          <SignerTab initialLicenseKey={selectedSandboxKey} onNotify={notify} />
        )}

        {activeTab === 'webhooks' && (
          <WebhooksDeployTab
            engine={loaded.engine}
            store={loaded.store}
            onStoreMutated={() => setStoreVersion((v) => v + 1)}
            onTestKeyInSandbox={handleTestKeyInSandbox}
            onOpenBooking={(plan, paymentMethod = 'usd-invoice') =>
              setBookingState({ plan, paymentMethod })
            }
            onNotify={notify}
          />
        )}
      </main>

      <footer className="kd-footer">
        <div className="kd-footer-inner">
          <span>
            KeyDock · MIT Open-Source MoR-Agnostic Licensing Hub · 100% browser-local audit
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
            <a href="https://github.com/sunxiuguo/keydock" target="_blank" rel="noreferrer">
              GitHub Repository
            </a>
            <button
              type="button"
              className="kd-btn kd-btn-sm"
              onClick={() =>
                setBookingState({ plan: KEYDOCK_PLAN_OPTIONS[0], paymentMethod: 'usd-invoice' })
              }
            >
              Book 48h Migration Sprint ($299–$450)
            </button>
          </div>
        </div>
      </footer>

      <ImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImport={handleImportCustom}
      />

      <SprintBookingModal
        open={bookingState !== null}
        initialPlan={bookingState?.plan ?? KEYDOCK_PLAN_OPTIONS[0]}
        initialPaymentMethod={bookingState?.paymentMethod ?? 'usd-invoice'}
        onClose={() => setBookingState(null)}
        onNotify={notify}
      />

      {toast && (
        <div className="kd-toast" role="status" aria-live="polite">
          <Check size={14} />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}
