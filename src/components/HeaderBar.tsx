import { useEffect, useState } from 'react';
import { Github, KeyRound, Moon, Sun, Upload } from 'lucide-react';
import { LEMON_SQUEEZY_SHUTDOWN_ISO } from '../core/ls-migration.ts';
import type { SampleDatasetDescriptor } from '../samples/datasets.ts';

interface HeaderBarProps {
  datasets: SampleDatasetDescriptor[];
  activeDatasetId: string;
  customFileName: string | null;
  onSelectDataset: (id: string) => void;
  onOpenImport: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
}

function formatCountdown(nowMs: number): string {
  const targetMs = Date.parse(LEMON_SQUEEZY_SHUTDOWN_ISO);
  const diff = Math.max(0, targetMs - nowMs);
  if (diff === 0) return 'Lemon Squeezy API Sunset Reached';
  const totalSec = Math.floor(diff / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  return `${days}d ${String(hours).padStart(2, '0')}h ${String(mins).padStart(2, '0')}m to LS API sunset (2027-03-31)`;
}

export function HeaderBar({
  datasets,
  activeDatasetId,
  customFileName,
  onSelectDataset,
  onOpenImport,
  theme,
  onToggleTheme,
}: HeaderBarProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <header className="kd-header">
      <div className="kd-header-inner">
        <div className="kd-header-left">
          <a
            href="#top"
            className="kd-brand"
            onClick={(e) => {
              e.preventDefault();
            }}
          >
            <span className="kd-brand-mark" aria-hidden="true">
              <KeyRound size={16} strokeWidth={2.2} />
            </span>
            <span>KeyDock</span>
          </a>

          <div
            className="kd-countdown tabular"
            title="Lemon Squeezy permanently shuts down payment processing and License API on March 31, 2027."
          >
            <span className="kd-countdown-dot" aria-hidden="true" />
            <span>{formatCountdown(nowMs)}</span>
          </div>
        </div>

        <div className="kd-header-right">
          <select
            aria-label="Select license dataset"
            className="kd-select"
            value={activeDatasetId}
            onChange={(e) => onSelectDataset(e.target.value)}
          >
            {datasets.map((ds) => (
              <option key={ds.id} value={ds.id}>
                {ds.shortLabel}
              </option>
            ))}
            {customFileName && (
              <option value="custom">Custom: {customFileName}</option>
            )}
          </select>

          <button type="button" className="kd-btn" onClick={onOpenImport}>
            <Upload size={14} />
            <span>Import CSV / JSON</span>
          </button>

          <button
            type="button"
            className="kd-btn kd-btn-icon"
            aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
            title={theme === 'light' ? 'Dark vault mode' : 'Light paper mode'}
            onClick={onToggleTheme}
          >
            {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
          </button>

          <a
            href="https://github.com/sunxiuguo/keydock"
            target="_blank"
            rel="noreferrer"
            className="kd-btn kd-btn-icon"
            aria-label="KeyDock GitHub Repository"
            title="GitHub (MIT)"
          >
            <Github size={15} />
          </a>
        </div>
      </div>
    </header>
  );
}
