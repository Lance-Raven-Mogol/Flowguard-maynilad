/** Reusable presentational blocks shared by the role dashboards. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import QRCode from 'qrcode';
import { Icon } from './Icon';
import { useToast } from '../../controllers/ToastContext';
import { printPieceLabels } from './print';

export function PanelHead({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="panel-head">
      <h2>{title}</h2>
      {action}
    </div>
  );
}

export function ActionButton({
  label,
  icon,
  onClick,
  variant = 'primary',
}: {
  label: string;
  icon?: string;
  onClick: () => void;
  variant?: 'primary' | 'secondary';
}) {
  return (
    <button className={variant === 'primary' ? 'btn-primary' : 'btn-secondary'} onClick={onClick}>
      {icon && <Icon name={icon} size={16} style={{ marginRight: 8 }} />}
      {label}
    </button>
  );
}

export interface InfoCard {
  icon: string;
  tint: string;
  color: string;
  label: string;
  value: string;
  note: string;
}

export function InfoCardGrid({ cards }: { cards: InfoCard[] }) {
  return (
    <section className="info-card-grid">
      {cards.map((c) => (
        <article className="panel" key={c.label}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
            <div style={{ width: 40, height: 40, borderRadius: 10, background: c.tint, display: 'grid', placeItems: 'center' }}>
              <Icon name={c.icon} size={20} color={c.color} />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>{c.label}</h3>
              <strong style={{ fontSize: 20, color: 'var(--text)' }}>{c.value}</strong>
            </div>
          </div>
          <p style={{ margin: 0, fontSize: 11, color: 'var(--muted)' }}>{c.note}</p>
        </article>
      ))}
    </section>
  );
}

export interface StatItem {
  icon: string;
  color: string;
  label: string;
  value: string;
}

export function StatList({ title, items }: { title: string; items: StatItem[] }) {
  return (
    <article className="panel">
      <PanelHead title={title} />
      <div style={{ padding: 20, display: 'grid', gap: 15 }}>
        {items.map((it) => (
          <div
            key={it.label}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: 12,
              background: '#f8f9fc',
              borderRadius: 6,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Icon name={it.icon} size={18} color={it.color} />
              <span style={{ fontSize: 14 }}>{it.label}</span>
            </div>
            <strong style={{ fontSize: 18, color: it.color }}>{it.value}</strong>
          </div>
        ))}
      </div>
    </article>
  );
}

export interface FaqEntry {
  q: string;
  a: string;
}

export function FaqAccordion({ items }: { items: FaqEntry[] }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <div className="faq-list">
      {items.map((item, i) => (
        <article className={`panel faq-item ${open === i ? 'is-open' : ''}`} key={item.q}>
          <button className="faq-question" onClick={() => setOpen(open === i ? null : i)}>
            <span>{item.q}</span>
            <Icon name="chevron-down" />
          </button>
          {open === i && <div className="faq-answer" style={{ padding: '0 16px 16px' }}>{item.a}</div>}
        </article>
      ))}
    </div>
  );
}

export interface ScheduleEntry {
  time: string;
  title: string;
  detail: string;
  color: string;
}

export function ScheduleTimeline({ entries }: { entries: ScheduleEntry[] }) {
  return (
    <section className="panel">
      <div style={{ display: 'grid', gap: 15, padding: 4 }}>
        {entries.map((e) => (
          <div key={e.title} style={{ padding: 15, borderLeft: `4px solid ${e.color}`, background: '#f8f9fc', borderRadius: 6 }}>
            <strong style={{ display: 'block', marginBottom: 5 }}>
              {e.time} - {e.title}
            </strong>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>{e.detail}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

export interface SettingsTab {
  id: string;
  label: string;
  content: ReactNode;
}

export function SettingsView({ tabs }: { tabs: SettingsTab[] }) {
  const [active, setActive] = useState(tabs[0]?.id);
  const { notify } = useToast();
  return (
    <div className="settings-grid">
      <aside className="panel settings-nav">
        {tabs.map((t) => (
          <button key={t.id} className={active === t.id ? 'active' : ''} onClick={() => setActive(t.id)}>
            {t.label}
          </button>
        ))}
      </aside>
      <div className="panel settings-content">
        {tabs.map((t) => (
          <div key={t.id} className="tab-content" style={{ display: active === t.id ? 'block' : 'none' }}>
            {t.content}
            <div style={{ marginTop: 20, display: 'flex', justifyContent: 'flex-end' }}>
              <button className="btn-primary" onClick={() => notify('Settings saved successfully!')}>
                Save Changes
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** A read-only labelled field used inside settings forms. */
export function Field({ label, value, type = 'text', readOnly }: { label: string; value?: string; type?: string; readOnly?: boolean }) {
  return (
    <div className="form-group">
      <label>{label}</label>
      <input type={type} defaultValue={value} readOnly={readOnly} style={readOnly ? { background: '#f8f9fc' } : undefined} />
    </div>
  );
}

/* --------------------------------------------------------- QR Label Modal */

export interface QRLabelProps {
  sku: string;
  name: string;
  supplier: string;
  category: string;
  unit: string;
  /** Stock batches of the item, for per-piece serial labels. */
  batches?: { batch_no: number; quantity_received: number; received_at?: string; po_number?: string | null }[];
  onClose: () => void;
}

/** Serial number of one piece (#4.5): Mat Code, batch and piece, e.g. 351-B2-0007. */
export const pieceSerial = (sku: string, batchNo: number, pieceNo: number): string =>
  `${sku}-B${batchNo}-${String(pieceNo).padStart(4, '0')}`;
/** Most labels printed at once, so the print window stays responsive. */
const MAX_PIECE_LABELS = 300;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Where a scanned QR code should open. VITE_APP_URL wins when set (the
 * deployed address). On localhost a phone can't reach "localhost", so the dev
 * server's LAN address is used instead (same Wi-Fi). Otherwise this origin.
 */
function qrAppOrigin(): { appOrigin: string; localOnly: boolean } {
  const configured = (import.meta.env.VITE_APP_URL ?? '').trim().replace(/\/+$/, '');
  if (configured) return { appOrigin: configured, localOnly: false };
  const { protocol, hostname, port, origin } = window.location;
  if (!LOCAL_HOSTS.has(hostname)) return { appOrigin: origin, localOnly: false };
  if (__LAN_IP__) return { appOrigin: `${protocol}//${__LAN_IP__}${port ? `:${port}` : ''}`, localOnly: false };
  return { appOrigin: origin, localOnly: true };
}

/**
 * Printable QR code label for a material.
 * The QR encodes the public URL: <origin>/material/<SKU>
 * Scanning with any phone camera opens FlowGuard's public material page — no login required.
 */
export function QRLabelModal({ sku, name, supplier, category, unit, batches = [], onClose }: QRLabelProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { notify } = useToast();
  // Per-piece serial labels: one QR per piece of a batch.
  const pieceBatches = batches.filter((b) => Number(b.quantity_received) > 0);
  const [batchNo, setBatchNo] = useState(String(pieceBatches[pieceBatches.length - 1]?.batch_no ?? ''));
  const batch = pieceBatches.find((b) => String(b.batch_no) === batchNo);
  const [from, setFrom] = useState('1');
  const [to, setTo] = useState(String(batch?.quantity_received ?? ''));
  const [printing, setPrinting] = useState(false);

  // Encode the public /material/:sku URL so scanning opens the material detail page directly.
  const { appOrigin, localOnly } = qrAppOrigin();
  const qrText = `${appOrigin}/material/${encodeURIComponent(sku)}`;

  const pickBatch = (value: string) => {
    setBatchNo(value);
    setFrom('1');
    setTo(String(pieceBatches.find((b) => String(b.batch_no) === value)?.quantity_received ?? ''));
  };
  const printPieces = async () => {
    if (!batch) return notify('Choose a batch.', 'error');
    const first = Number(from);
    const last = Number(to);
    const max = Number(batch.quantity_received);
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last > max) {
      return notify(`Enter a piece range from 1 to ${max}.`, 'error');
    }
    if (last - first + 1 > MAX_PIECE_LABELS) {
      return notify(`Print at most ${MAX_PIECE_LABELS} labels at a time.`, 'error');
    }
    setPrinting(true);
    try {
      const labels = [];
      for (let piece = first; piece <= last; piece += 1) {
        const serial = pieceSerial(sku, Number(batch.batch_no), piece);
        const url = `${qrText}?serial=${encodeURIComponent(serial)}`;
        labels.push({ serial, qr: await QRCode.toDataURL(url, { width: 220, margin: 2, errorCorrectionLevel: 'M' }) });
      }
      printPieceLabels({ sku, name, unit, batchNo: Number(batch.batch_no), of: max }, labels);
    } catch {
      notify('Could not create the serial labels.', 'error');
    } finally {
      setPrinting(false);
    }
  };

  useEffect(() => {
    if (!canvasRef.current) return;
    QRCode.toCanvas(canvasRef.current, qrText, {
      width: 220,
      margin: 3,
      errorCorrectionLevel: 'M',
      color: { dark: '#000000', light: '#ffffff' },
    }).catch(() => {/* silent */});
  }, [qrText]);

  return (
    <div className="modal-overlay is-active" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal-card">
        <div className="modal-header">
          <h3>QR Label — {sku}</h3>
          <button className="modal-close" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className="modal-body">
          {/* Printable label — this is what gets printed */}
          <div className="qr-label" id="qr-print-area">
            <canvas ref={canvasRef} className="qr-canvas" />
            <div className="qr-label-info">
              <p className="qr-label-name">{name}</p>
              <p className="qr-label-sku">{sku}</p>
              {supplier && <p className="qr-label-meta"><strong>Supplier:</strong> {supplier}</p>}
              {category && <p className="qr-label-meta"><strong>Category:</strong> {category}</p>}
              {unit     && <p className="qr-label-meta"><strong>Unit:</strong> {unit}</p>}
              <p className="qr-label-scan-hint">Scan to view material details</p>
            </div>
          </div>
          <p style={{ margin: '12px 0 0', fontSize: 12, color: 'var(--muted)' }}>
            Scan this QR code with any phone camera to read the material details instantly — no app needed.
          </p>
          <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--muted)', overflowWrap: 'anywhere' }}>
            Opens <a href={qrText} target="_blank" rel="noreferrer">{qrText}</a>
          </p>
          {localOnly && (
            <p style={{ margin: '6px 0 0', fontSize: 12, color: '#b26b00' }}>
              This link only works on this computer, so a phone can't open it. Set VITE_APP_URL to the
              address phones use to reach FlowGuard.
            </p>
          )}

          <div className="piece-labels">
            <p className="piece-labels-title">Serial labels per piece</p>
            {pieceBatches.length === 0 ? (
              <small>No stock batches yet. Serial labels are made per batch once stock is received.</small>
            ) : (
              <>
                <small>
                  Each piece gets its own serial number (Mat Code – batch – piece, e.g. {pieceSerial(sku, Number(batch?.batch_no ?? 1), 1)}).
                  Scanning it shows the batch it came in: date received, PO Number and supplier.
                </small>
                <div className="piece-labels-fields">
                  <label>
                    <span>Batch</span>
                    <select value={batchNo} onChange={(e) => pickBatch(e.target.value)}>
                      {pieceBatches.map((b) => (
                        <option key={b.batch_no} value={String(b.batch_no)}>
                          Batch #{b.batch_no} · {Number(b.quantity_received)} {unit || 'pcs'}{b.po_number ? ` · ${b.po_number}` : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    <span>From piece</span>
                    <input type="number" min={1} value={from} onChange={(e) => setFrom(e.target.value)} />
                  </label>
                  <label>
                    <span>To piece</span>
                    <input type="number" min={1} max={batch?.quantity_received} value={to} onChange={(e) => setTo(e.target.value)} />
                  </label>
                </div>
                <button type="button" className="btn-secondary" onClick={() => void printPieces()} disabled={printing}>
                  <Icon name="printer" size={15} style={{ marginRight: 6 }} />
                  {printing ? 'Preparing…' : 'Print Serial Labels'}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn-secondary" onClick={onClose}>Close</button>
          <button className="btn-primary" onClick={() => window.print()}>
            <Icon name="printer" size={15} style={{ marginRight: 6 }} />
            Print Label
          </button>
        </div>
      </div>
    </div>
  );
}

