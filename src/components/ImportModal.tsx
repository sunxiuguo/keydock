import { useRef, useState } from 'react';
import { FileSpreadsheet, ShieldCheck, Upload, X } from 'lucide-react';

interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  onImport: (rawText: string, fileName: string) => { ok: boolean; error?: string };
}

export function ImportModal({ open, onClose, onImport }: ImportModalProps) {
  const [pasteText, setPasteText] = useState('');
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  if (!open) return null;

  const handleFile = async (file: File) => {
    setError(null);
    const text = await file.text();
    const res = onImport(text, file.name);
    if (res.ok) {
      setPasteText('');
      onClose();
    } else {
      setError(res.error ?? 'Failed to parse file.');
    }
  };

  const handleSubmitPaste = () => {
    setError(null);
    const res = onImport(pasteText, 'pasted-export.csv');
    if (res.ok) {
      setPasteText('');
      onClose();
    } else {
      setError(res.error ?? 'Failed to parse pasted content.');
    }
  };

  return (
    <div
      className="kd-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="kd-import-title"
      onClick={onClose}
    >
      <div className="kd-modal" onClick={(e) => e.stopPropagation()}>
        <div className="kd-panel-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileSpreadsheet size={16} />
            <h2 id="kd-import-title" className="kd-h2">
              Import Lemon Squeezy CSV or JSON Export
            </h2>
          </div>
          <button
            type="button"
            className="kd-btn kd-btn-icon"
            aria-label="Close modal"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="kd-panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
          <div
            className={`kd-dropzone ${dragging ? 'dragging' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              const file = e.dataTransfer.files[0];
              if (file) void handleFile(file);
            }}
            onClick={() => fileRef.current?.click()}
          >
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.json,.txt"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleFile(file);
              }}
            />
            <Upload size={20} style={{ marginBottom: 6, color: 'var(--accent)' }} />
            <div style={{ fontWeight: 600 }}>Drop your Lemon Squeezy export file here, or click to browse</div>
            <div className="kd-subtitle">
              Accepts Lemon Squeezy License CSV, REST API <code>/v1/license-keys</code> JSON, or KeyDock Seed JSON
            </div>
          </div>

          <div className="kd-field">
            <label className="kd-label" htmlFor="kd-paste-export">
              Or paste CSV / JSON directly
            </label>
            <textarea
              id="kd-paste-export"
              className="kd-textarea mono"
              rows={7}
              placeholder={`key,status,activation_limit,instances_count,customer_email,payment_method,billing_type\n38B1460A-5104-4067-A91D-77B872934D51,active,3,2,alex@studio.dev,paypal,subscription`}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
            />
          </div>

          {error && (
            <div className="kd-verdict danger" role="alert">
              <div>
                <div className="kd-verdict-title">Parse Error</div>
                <div className="kd-verdict-desc">{error}</div>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--ok)' }}>
              <ShieldCheck size={15} />
              <span>100% browser-local parsing — keys never leave your device</span>
            </div>

            <div className="kd-actions-row">
              <button type="button" className="kd-btn" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="kd-btn kd-btn-primary"
                disabled={!pasteText.trim()}
                onClick={handleSubmitPaste}
              >
                Run Migration Audit
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
