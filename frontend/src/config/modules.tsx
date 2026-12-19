/**
 * Operational module configurations — thin wrappers over <LiveModule> that map
 * each FlowGuard module from the paper (incidents, job orders, inventory,
 * material requests, assets + health scoring, advisories, users) to live data.
 */
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactDOM from 'react-dom';
import { Eye, EyeOff } from 'lucide-react';
import type { BadgeTone, Metric, ResourceTable, StatusTone, TableCell } from '../models/types';
import { ROLES } from '../models/types';
import { useAuth } from '../controllers/AuthContext';
import { useToast } from '../controllers/ToastContext';
import { useStats } from '../controllers/StatsContext';
import { Icon } from '../views/components/Icon';
import { api, ApiError } from '../services/apiClient';
import { startVisiblePolling } from '../services/polling';
import { resourceService, type EntityRow } from '../services/resourceService';
import { ImageUpload, LiveModule, StatusSelect, type ModuleColumn, type ModuleField, type RowActionCtx, AutocompleteInput } from '../views/components/LiveModule';
import { DataTable } from '../views/components/DataTable';
import { MetricsGrid } from '../views/components/MetricsGrid';
import { Modal } from '../views/components/Modal';
import { ActionButton, PanelHead, QRLabelModal } from '../views/components/panels';
import { printCostEstimate, printInvestigationForm, printTable, type EstimateLine } from '../views/components/print';
import { StockCountPanel } from '../views/inventory/StockCountPanel';
import { batchesOf, fifoPlan, nextBatchNo, openBatches, planTotal, stockValue, type BatchSlice, type StockBatch } from '../models/stockBatches';
import { SENIOR_DISCOUNT_PERCENT, SENIOR_DISCOUNT_RATE } from '../views/components/TermsAndConditions';
import { isApplicantCustomer, NEW_CONNECTION_TYPE } from './customerAccess';

const roleLabel = (role: unknown): string => ROLES.find((r) => r.value === role)?.label ?? String(role ?? '');

/* ------------------------------------------------------------------ helpers */
const GREEN = new Set(['active', 'resolved', 'completed', 'released', 'published', 'approved', 'in_stock', 'good', 'paid']);
const RED = new Set(['inactive', 'rejected', 'cancelled', 'declined', 'needs_replacement', 'dispose', 'defective', 'overdue', 'critical', 'out_of_stock', 'unpaid']);
const AMBER = new Set(['for_billing', 'for_estimation', 'partially_paid']);

function statusTone(v: unknown): StatusTone {
  const k = String(v ?? '').toLowerCase();
  if (GREEN.has(k)) return 'paid';
  if (RED.has(k)) return 'overdue';
  if (AMBER.has(k)) return 'pending';
  return 'pending';
}
const titleCase = (v: unknown): string =>
  String(v ?? '').replace(/[_-]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

const statusCell = (v: unknown): TableCell => ({ text: titleCase(v), status: statusTone(v) });
const workflowStatusLabel = (v: unknown): string => String(v ?? '').toLowerCase() === 'pending' ? 'Ongoing' : titleCase(v);

/* MRF workflow: Team Leader files → General Manager approves (stock checked) →
 * Inventory Officer releases. Only the GM can reject. 'verified' is from the
 * old flow (Inventory verified stock first); those still wait for the GM. */
const MRF_STATUS_LABEL: Record<string, string> = {
  pending: 'For GM Approval',
  verified: 'For GM Approval',
  approved: 'For Release',
  released: 'Released',
  rejected: 'Rejected',
};
/* Inventory levels. Safety stock is never released, so a material never hits 0
 * through an MRF; at or below CRITICAL_STOCK units it needs restocking now. */
const CRITICAL_STOCK = 10;
const safetyLevel = (m: EntityRow): number => Math.max(0, Number(m.safety_level ?? 1));
/** Units an MRF may take — everything above the safety stock. */
const usableStock = (m: EntityRow): number => Math.max(0, Number(m.quantity ?? 0) - safetyLevel(m));
type StockLevel = { id: 'safety' | 'critical' | 'reorder' | 'normal'; label: string; tone: 'danger' | 'warn' | 'ok' };
function stockLevel(m: EntityRow): StockLevel {
  const qty = Number(m.quantity ?? 0);
  if (qty <= safetyLevel(m)) return { id: 'safety', label: 'Safety Stock', tone: 'danger' };
  if (qty <= CRITICAL_STOCK) return { id: 'critical', label: 'Critical', tone: 'danger' };
  if (qty <= Number(m.min_level ?? 10)) return { id: 'reorder', label: 'Reorder', tone: 'warn' };
  return { id: 'normal', label: 'Normal', tone: 'ok' };
}
const needsRestock = (m: EntityRow): boolean => !m.archived && m.status !== 'defective' && stockLevel(m).id !== 'normal';

const isMrfRow = (row: EntityRow): boolean => (String(row.request_type ?? '').trim() || 'mrf') === 'mrf';
/** Status label for any request row — MRFs use their workflow step names. */
const requestStatusLabel = (row: EntityRow): string =>
  isMrfRow(row) ? MRF_STATUS_LABEL[String(row.status)] ?? titleCase(row.status) : workflowStatusLabel(row.status);
/**
 * A job order gets one MRF (the backend enforces it). Returns that MRF, if
 * filed — a rejected or archived one does not count, so the team can file again.
 */
const activeMrfFor = (requests: EntityRow[], jobOrderRef: unknown): EntityRow | undefined => {
  const ref = String(jobOrderRef ?? '').trim().toUpperCase();
  if (!ref) return undefined;
  return requests.find((r) =>
    isMrfRow(r) && !r.archived && String(r.status) !== 'rejected' &&
    String(r.job_order_ref ?? '').trim().toUpperCase() === ref,
  );
};

interface MrfItem { material_sku: string; material_name: string; quantity: number; unit: string; }
/** The materials on a request — its `items` list, or the legacy single-item fields. */
function mrfItems(row: EntityRow): MrfItem[] {
  const list = Array.isArray(row.items) ? (row.items as EntityRow[]) : [];
  const source = list.length
    ? list
    : [{ material_sku: row.material_sku, material_name: row.material_name, quantity: row.quantity, unit: row.unit }];
  return source.map((item) => ({
    material_sku: String(item.material_sku ?? '').trim(),
    material_name: String(item.material_name ?? item.material_sku ?? '').trim(),
    quantity: Number(item.quantity ?? 0),
    unit: String(item.unit ?? '').trim(),
  }));
}
/** "PVC Pipe × 4, Gate Valve × 2 +1 more" */
function mrfItemsSummary(row: EntityRow, max = 2): string {
  const items = mrfItems(row);
  const shown = items.slice(0, max).map((i) => `${i.material_name} × ${i.quantity}`).join(', ');
  return items.length > max ? `${shown} +${items.length - max} more` : shown;
}
const badgeCell = (text: string, tone: BadgeTone): TableCell => ({ text, badge: tone });
const money = (v: unknown): string =>
  '₱ ' + Number(v || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateShort = (v: unknown): string => {
  if (!v) return '—';
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleDateString('en-GB');
};
/** Date and time, e.g. "Dec 15, 2026, 2:35 PM". */
const dateTimeText = (v: unknown): string => {
  const when = v ? new Date(String(v)) : null;
  return when && !Number.isNaN(when.getTime())
    ? when.toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' })
    : '—';
};
const jobScheduleText = (row: EntityRow): string => {
  if (!row.scheduled_date) return '—';
  const period = String(row.schedule_period ?? 'AM');
  const start = String(row.scheduled_start_time ?? '').slice(0, 5);
  const end = String(row.scheduled_end_time ?? '').slice(0, 5);
  return `${dateShort(row.scheduled_date)} · ${period}${start && end ? ` · ${start}–${end}` : ''}`;
};
const count = (rows: EntityRow[], pred: (r: EntityRow) => boolean) => String(rows.filter(pred).length);
/** Today's date as YYYY-MM-DD — used as the min for scheduling date pickers. */
const todayISO = (): string => new Date().toISOString().slice(0, 10);
/** Today's date (YYYY-MM-DD) in the browser's local time zone. */
const localTodayISO = (): string => new Date().toLocaleDateString('en-CA');

/**
 * Target completion of a job order, set by the Commercial Department.
 * `overdue` is true while unfinished work is past its target date.
 */
function jobTarget(row: EntityRow): { date: string; text: string; overdue: boolean; dueToday: boolean } {
  const date = String(row.target_completion_date ?? '').slice(0, 10);
  if (!date) return { date: '', text: '—', overdue: false, dueToday: false };
  const open = !['completed', 'cancelled'].includes(String(row.status ?? ''));
  const today = localTodayISO();
  const overdue = open && date < today;
  const dueToday = open && date === today;
  return { date, text: `${dateShort(date)}${overdue ? ' · Overdue' : dueToday ? ' · Due today' : ''}`, overdue, dueToday };
}

const metric = (id: string, label: string, value: string, icon: string, accent: Metric['accent']): Metric => ({
  id, label, value, icon, accent,
});

const WRITE: Record<string, string[]> = {
  incidents: ['customer', 'zone-specialist', 'technical-team', 'general-manager', 'commercial-department'],
  'job-orders': ['technical-team', 'general-manager', 'commercial-department'],
  materials: ['inventory-officer', 'general-manager'],
  suppliers: ['inventory-officer', 'general-manager'],
  'material-requests': ['zone-specialist', 'technical-team', 'contractor', 'inhouse-team', 'inventory-officer', 'general-manager'],
  assets: ['technical-team', 'zone-specialist', 'contractor', 'inhouse-team', 'general-manager'],
  advisories: ['technical-team', 'general-manager'],
  payments: ['general-manager', 'commercial-department'],
};

interface ModuleProps {
  filter?: string;
  navigate?: (viewId: string) => void;
}

/** Edit button shown only for active rows. */
function EditBtn({ c }: { c: RowActionCtx }) {
  if (c.archived) return null;
  return (
    <button className="btn-action" onClick={c.edit} disabled={c.busy}>
      Edit
    </button>
  );
}

/** Archive (active) or Restore (archived) toggle for a row. */
function ArchiveBtn({ c }: { c: RowActionCtx }) {
  return c.archived ? (
    <button className="btn-action" onClick={c.restore} disabled={c.busy}>
      Restore
    </button>
  ) : (
    <button className="btn-action btn-archive" onClick={c.archive} disabled={c.busy}>
      Archive
    </button>
  );
}

/* --------------------------------------------------- Detail / view helpers */
/** A single label/value row inside a detail (view) modal. */
function DetailRow({ label, children }: { label: string; children?: ReactNode }) {
  const empty = children == null || children === '' ;
  return (
    <div className="detail-row">
      <dt>{label}</dt>
      <dd>{empty ? '—' : children}</dd>
    </div>
  );
}

/** Read-only gallery of attached images; click to enlarge in a lightbox. */
function ImageGallery({ images }: { images?: unknown }) {
  const list = Array.isArray(images) ? (images as string[]) : [];
  const [zoom, setZoom] = useState<string | null>(null);
  if (!list.length) return null;
  return (
    <>
      <p className="detail-section-title">Attached Photos ({list.length})</p>
      <div className="detail-gallery">
        {list.map((src, i) => (
          <button key={i} type="button" onClick={() => setZoom(src)} title="Click to enlarge">
            <img src={src} alt={`Attachment ${i + 1}`} />
          </button>
        ))}
      </div>
      {zoom && (
        <div className="image-lightbox" onClick={() => setZoom(null)} role="dialog" aria-label="Enlarged photo">
          <img src={zoom} alt="Enlarged attachment" />
          <button type="button" className="image-lightbox-close" aria-label="Close">
            ✕
          </button>
        </div>
      )}
    </>
  );
}

/** Generic "View" row action — opens a read-only detail modal. */
/** Print-button props for read-only detail modals — the General Manager can print any record. */
function useGmPrint() {
  const { user } = useAuth();
  return { printable: user?.role === 'general-manager', printedBy: user?.fullName };
}

function ViewAction({ title, children, wide }: { title: string; children: ReactNode; wide?: boolean }) {
  const gmPrint = useGmPrint();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn-action" onClick={() => setOpen(true)}>
        View
      </button>
      {open && (
        <Modal
          title={title}
          open
          wide={wide}
          onClose={() => setOpen(false)}
          {...gmPrint}
        >
          {children}
        </Modal>
      )}
    </>
  );
}


/* ------------------------------------------------ Tech-team assignment */
interface UserLite {
  id: string;
  fullName: string;
  role: string;
  availability?: 'available' | 'busy';
  activeJobOrderRef?: string | null;
  activeJobOrderTitle?: string | null;
  jobAssignments?: Array<{
    ref: string;
    title: string;
    date: string;
    period: string;
    startTime: string;
    endTime: string;
    status: string;
  }>;
  weeklyRoster?: Array<{
    weekday: number;
    amNoWork: boolean;
    pmNoWork: boolean;
    amStart: string;
    amEnd: string;
    pmStart: string;
    pmEnd: string;
  }>;
}

function isAvailableForJob(member: UserLite, date: string, period: 'AM' | 'PM', start: string, end: string): boolean {
  if (!date) return false;
  if ((member.jobAssignments ?? []).some((assignment) => assignment.date === date)) return false;
  const day = new Date(`${date}T00:00:00`).getDay();
  const weekday = day === 0 ? 7 : day;
  const roster = (member.weeklyRoster ?? []).find((entry) => entry.weekday === weekday);
  if (!roster) return true;
  if (period === 'AM' && roster.amNoWork) return false;
  if (period === 'PM' && roster.pmNoWork) return false;
  const rosterStart = period === 'AM' ? roster.amStart : roster.pmStart;
  const rosterEnd = period === 'AM' ? roster.amEnd : roster.pmEnd;
  return !start || !end || (start >= rosterStart && end <= rosterEnd);
}

/**
 * Fetches all assignable team accounts (technical-team, inhouse-team,
 * contractor) from /users/team-members in one call, then exposes them
 * split by role so the job-order form can filter by the chosen team type.
 */
function useAllTeamMembers(): {
  inhouseMembers: UserLite[];
  contractorMembers: UserLite[];
  loading: boolean;
  error: string | null;
} {
  const [all, setAll] = useState<UserLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api
      .get<{ data: UserLite[] }>('/users/team-members')
      .then((r) => { if (alive) setAll(r.data); })
      .catch(() => alive && setError('Could not load team accounts.'))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, []);
  const inhouseMembers  = all.filter((u) => u.role === 'inhouse-team');
  const contractorMembers = all.filter((u) => u.role === 'contractor');
  return { inhouseMembers, contractorMembers, loading, error };
}

/**
 * A styled single-select dropdown for picking a team leader.
 * Shows an avatar initial + full name per option.
 */
function LeaderSelect({
  members,
  value,
  onChange,
  placeholder = 'Select a team leader…',
}: {
  members: UserLite[];
  value: string;
  onChange: (name: string) => void;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const selected = members.find((m) => m.fullName === value);

  return (
    <div className="ls-wrap" ref={ref}>
      <button
        type="button"
        className={`ls-trigger${open ? ' is-open' : ''}${selected ? ' is-filled' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {selected ? (
          <>
            <span className="ls-avatar">{selected.fullName[0].toUpperCase()}</span>
            <span className="ls-name">{selected.fullName}</span>
          </>
        ) : (
          <span className="ls-placeholder">{placeholder}</span>
        )}
        <svg className="ls-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {open && (
        <ul className="ls-list" role="listbox">
          {members.length === 0 && <li className="team-option-empty">No available team members for this date.</li>}
          {members.map((m) => (
            <li
              key={m.id}
              role="option"
              aria-selected={m.fullName === value}
              aria-disabled={m.availability === 'busy'}
              className={`ls-option${m.fullName === value ? ' is-selected' : ''}${m.availability === 'busy' ? ' is-disabled' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                if (m.availability === 'busy') return;
                onChange(m.fullName);
                setOpen(false);
              }}
            >
              <span className="ls-avatar">{m.fullName[0].toUpperCase()}</span>
              <span className="team-option-copy">
                <span className="ls-name">{m.fullName}</span>
                {m.availability === 'busy' && m.activeJobOrderRef && <small>{m.activeJobOrderRef}</small>}
              </span>
              <span className={`availability-pill ${m.availability === 'busy' ? 'is-busy' : ''}`}>{m.availability === 'busy' ? 'Busy' : 'Available'}</span>
              {m.fullName === value && (
                <svg className="ls-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * A styled multi-select dropdown for picking team members.
 * Shows a summary chip when closed; expands to a scrollable card list.
 */
function MembersMultiSelect({
  members,
  value,
  onChange,
  placeholder = 'Select team members…',
  leaderName = '',
}: {
  members: UserLite[];
  value: string[];
  onChange: (names: string[]) => void;
  placeholder?: string;
  leaderName?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const toggle = (member: UserLite) => {
    if (member.availability === 'busy' && !value.includes(member.fullName)) return;
    onChange(value.includes(member.fullName) ? value.filter((x) => x !== member.fullName) : [...value, member.fullName]);
  };

  return (
    <div className="ms-wrap" ref={ref}>
      <button
        type="button"
        className={`ms-trigger${open ? ' is-open' : ''}${value.length > 0 ? ' is-filled' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {value.length > 0 ? (
          <div className="ms-chips">
            {value.slice(0, 2).map((name) => (
              <span key={name} className="ms-chip">{name}</span>
            ))}
            {value.length > 2 && <span className="ms-chip ms-chip-more">+{value.length - 2}</span>}
          </div>
        ) : (
          <span className="ls-placeholder">{placeholder}</span>
        )}
        <svg className="ls-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {open && (
        <div className="ms-dropdown" role="listbox" aria-multiselectable="true">
          <p className="ms-hint">Click to select/deselect — {value.length} selected</p>
          {members.length === 0 && <p className="team-option-empty">No available team members for this date.</p>}
          {members.map((m) => {
            const selected = value.includes(m.fullName);
            const isLeader = leaderName && m.fullName === leaderName;
            const busy = m.availability === 'busy';
            return (
              <button
                key={m.id}
                type="button"
                role="option"
                aria-selected={selected}
                aria-disabled={busy && !selected}
                className={`ms-option${selected ? ' is-selected' : ''}${busy && !selected ? ' is-disabled' : ''}`}
                onMouseDown={(e) => { e.preventDefault(); toggle(m); }}
              >
                <span className="ls-avatar">{m.fullName[0].toUpperCase()}</span>
                <span className="ms-option-name">
                  {m.fullName}
                  {isLeader && (
                    <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--blue)', fontWeight: 600 }}>Leader</span>
                  )}
                  {busy && <small className="team-option-job">{m.activeJobOrderRef ?? 'Ongoing Job Order'}</small>}
                </span>
                <span className={`availability-pill ${busy ? 'is-busy' : ''}`}>{busy ? 'Busy' : 'Available'}</span>
                <span className={`ms-tick${selected ? ' is-selected' : ''}`}>
                  {selected ? (
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Commercial Department creates the pending work order after a complaint is resolved. */
function JobOrderForm({
  incident,
  onClose,
  onCreated,
}: {
  incident?: EntityRow;
  onClose: () => void;
  onCreated: () => Promise<void> | void;
}) {
  const { notify } = useToast();
  const [title, setTitle] = useState(
    incident ? `${titleCase(incident.type)} — ${String(incident.location ?? '')}`.trim().replace(/—\s*$/, '').trim() : '',
  );
  const [scope, setScope] = useState(incident ? String(incident.remarks || incident.description || '') : '');
  const [target, setTarget] = useState('');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!title.trim()) return notify('A job title is required.', 'error');
    if (!target) return notify('Set the target completion date: when the work must be finished.', 'error');
    if (target < localTodayISO()) return notify('The target completion date cannot be in the past.', 'error');
    setSaving(true);
    try {
      await resourceService.create('job-orders', {
        title: title.trim(),
        incident_ref: incident ? String(incident.ref_code ?? '') : '',
        scope: scope.trim(),
        target_completion_date: target,
        status: 'pending',
      });
      notify('Pending job order created. The Technical Team can now assign the crew.');
      await onCreated();
      onClose();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not create the job order.', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={incident ? `Create Job Order — Complaint ${incident.ref_code}` : 'Create Job Order'}
      open
      wide
      onClose={onClose}
      onSubmit={save}
      submitText="Create Pending Job Order"
      submitting={saving}
    >
      {incident && (
        <div className="form-group">
          <label>Linked Complaint</label>
          <input value={`${incident.ref_code} — ${titleCase(incident.type)}`} readOnly />
          <small style={{ display: 'block', marginTop: 6, color: 'var(--muted)' }}>
            Automatically associated with the complaint you opened.
          </small>
        </div>
      )}
      <div className="form-group">
        <label>Job Title</label>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Repair main line leak" />
      </div>
      <div className="form-group">
        <label>Scope of Work</label>
        <textarea value={scope} onChange={(e) => setScope(e.target.value)} placeholder="What needs to be done…" />
      </div>
      <div className="form-group">
        <label>Target Completion Date</label>
        <input type="date" min={localTodayISO()} value={target} onChange={(e) => setTarget(e.target.value)} required />
        <small style={{ display: 'block', marginTop: 6, color: 'var(--muted)' }}>
          When the work must be finished. The Technical Team must schedule the crew on or before this date.
        </small>
      </div>

      <p style={{ color: 'var(--muted)', fontSize: 13 }}>
        Team type, team name, leader, and members will be assigned by the Technical Team.
      </p>

    </Modal>
  );
}

/** Commercial Department may also raise a standalone pending work order. */
function CreateJobOrderButton({ onCreated }: { onCreated: () => Promise<void> }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <ActionButton label="Create Job Order" icon="plus-circle" onClick={() => setOpen(true)} />
      {open && (
        <JobOrderForm
          onClose={() => setOpen(false)}
          onCreated={onCreated}
        />
      )}
    </>
  );
}

/** Technical Team completes the assignment on a pending job order. */
function JobOrderAssignmentForm({
  row,
  onClose,
  onAssigned,
}: {
  row: EntityRow;
  onClose: () => void;
  onAssigned: () => Promise<void>;
}) {
  const { notify } = useToast();
  const { inhouseMembers, contractorMembers, loading, error } = useAllTeamMembers();
  const initialTeam = row.team === 'contractor' ? 'contractor' : 'in-house';
  const [teamType, setTeamType] = useState<'in-house' | 'contractor'>(initialTeam);
  const [teamName, setTeamName] = useState(String(row.team_name ?? ''));
  const [leader, setLeader] = useState(String(row.team_leader ?? ''));
  const [picked, setPicked] = useState<string[]>(
    Array.isArray(row.team_members) ? (row.team_members as string[]).map(String) : [],
  );
  const [scheduled, setScheduled] = useState(String(row.scheduled_date ?? ''));
  const [schedulePeriod, setSchedulePeriod] = useState<'AM' | 'PM'>(String(row.schedule_period) === 'PM' ? 'PM' : 'AM');
  const [startTime, setStartTime] = useState(String(row.scheduled_start_time ?? '08:00').slice(0, 5));
  const [endTime, setEndTime] = useState(String(row.scheduled_end_time ?? '12:00').slice(0, 5));
  const [saving, setSaving] = useState(false);
  const target = jobTarget(row);
  const targetDate = target.date;
  const memberPool = teamType === 'in-house' ? inhouseMembers : contractorMembers;
  const availableMemberPool = scheduled
    ? memberPool
        .filter((member) => isAvailableForJob(member, scheduled, schedulePeriod, startTime, endTime))
        .map((member) => ({ ...member, availability: 'available' as const }))
    : [];
  const poolLabel = teamType === 'in-house' ? 'In-house Team' : 'Contractor';

  const changeType = (next: 'in-house' | 'contractor') => {
    setTeamType(next);
    setLeader('');
    setPicked([]);
  };

  const removeUnavailableSelections = (date: string, selectedPeriod: 'AM' | 'PM', start: string, end: string) => {
    const stillAvailable = (name: string) => {
      const member = memberPool.find((candidate) => candidate.fullName === name);
      return Boolean(member && isAvailableForJob(member, date, selectedPeriod, start, end));
    };
    if (leader && !stillAvailable(leader)) setLeader('');
    setPicked((current) => current.filter(stillAvailable));
  };

  const changeScheduledDate = (next: string) => {
    setScheduled(next);
    removeUnavailableSelections(next, schedulePeriod, startTime, endTime);
  };

  const changePeriod = (next: 'AM' | 'PM') => {
    setSchedulePeriod(next);
    if (next === 'AM') {
      setStartTime('08:00');
      setEndTime('12:00');
      removeUnavailableSelections(scheduled, next, '08:00', '12:00');
    } else {
      setStartTime('13:00');
      setEndTime('17:00');
      removeUnavailableSelections(scheduled, next, '13:00', '17:00');
    }
  };

  const changeStartTime = (next: string) => {
    setStartTime(next);
    removeUnavailableSelections(scheduled, schedulePeriod, next, endTime);
  };

  const changeEndTime = (next: string) => {
    setEndTime(next);
    removeUnavailableSelections(scheduled, schedulePeriod, startTime, next);
  };

  const save = async () => {
    if (!teamName.trim()) return notify('Enter a team name.', 'error');
    if (!leader) return notify('Select a team leader.', 'error');
    if (!scheduled) return notify('Select a scheduled date.', 'error');
    if (targetDate && scheduled > targetDate) {
      return notify(`This job order must be finished by ${dateShort(targetDate)}. Schedule the crew on or before that date.`, 'error');
    }
    if (!startTime || !endTime || startTime >= endTime) return notify('Enter a valid Job Order start and end time.', 'error');
    const membersList = [leader, ...picked.filter((name) => name !== leader)];
    setSaving(true);
    try {
      await resourceService.update('job-orders', String(row.id), {
        team: teamType,
        team_name: teamName.trim(),
        team_leader: leader,
        team_members: membersList,
        assigned_to: membersList.join(', '),
        scheduled_date: scheduled,
        schedule_period: schedulePeriod,
        scheduled_start_time: startTime,
        scheduled_end_time: endTime,
        status: 'in_progress',
      });
      notify('Team assigned. The job order is now ongoing.');
      await onAssigned();
      onClose();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not assign the team.', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title={`Assign Team — ${row.ref_code}`} open wide onClose={onClose} onSubmit={save} submitText="Assign & Start" submitting={saving}>
      <div className="form-group">
        <label>Job Order</label>
        <input value={String(row.title ?? '')} readOnly />
      </div>
      {targetDate && (
        <p className={`team-availability-hint${target.overdue ? ' is-warning' : ''}`}>
          Must be finished by <strong>{dateShort(targetDate)}</strong> (set by the Commercial Department).
          {target.overdue && ' This target date has passed. Ask the Commercial Department to move it.'}
        </p>
      )}
      <div className="form-group">
        <label>Team Type</label>
        <select value={teamType} onChange={(e) => changeType(e.target.value as 'in-house' | 'contractor')}>
          <option value="in-house">In-house Team</option>
          <option value="contractor">Contractor</option>
        </select>
      </div>
      <div className="form-group">
        <label>Team Name</label>
        <input value={teamName} onChange={(e) => setTeamName(e.target.value)} placeholder="e.g. Alpha Crew" />
      </div>
      <div className="job-schedule-fields">
        <div className="form-group">
          <label>Scheduled Date</label>
          <input type="date" min={todayISO()} max={targetDate || undefined} value={scheduled} onChange={(e) => changeScheduledDate(e.target.value)} />
        </div>
        <div className="form-group">
          <label>Time Slot</label>
          <select value={schedulePeriod} onChange={(e) => changePeriod(e.target.value as 'AM' | 'PM')}>
            <option value="AM">AM</option>
            <option value="PM">PM</option>
          </select>
        </div>
        <div className="form-group">
          <label>Start Time</label>
          <input type="time" value={startTime} onChange={(e) => changeStartTime(e.target.value)} />
        </div>
        <div className="form-group">
          <label>End Time</label>
          <input type="time" value={endTime} onChange={(e) => changeEndTime(e.target.value)} />
        </div>
      </div>
      {!scheduled && <p className="team-availability-hint">Select the Job Order date first to load available personnel.</p>}
      {scheduled && availableMemberPool.length === 0 && <p className="team-availability-hint is-warning">No {poolLabel.toLowerCase()} members are available on this date.</p>}
      <div className="form-group">
        <label>Team Leader <span style={{ color: 'var(--muted)', fontWeight: 400 }}>({poolLabel})</span></label>
        {loading ? <p>Loading accounts…</p> : error ? <p style={{ color: '#e25577' }}>{error}</p> : (
          <LeaderSelect key={`${teamType}-${scheduled}`} members={availableMemberPool} value={leader} onChange={setLeader} placeholder={scheduled ? `Select an available ${poolLabel.toLowerCase()} leader…` : 'Select a date first'} />
        )}
      </div>
      <div className="form-group">
        <label>Team Members <span style={{ color: 'var(--muted)', fontWeight: 400 }}>({poolLabel} — optional)</span></label>
        {loading ? <p>Loading accounts…</p> : error ? <p style={{ color: '#e25577' }}>{error}</p> : (
          <MembersMultiSelect key={`${teamType}-${scheduled}`} members={availableMemberPool} value={picked} onChange={setPicked} leaderName={leader} />
        )}
      </div>
    </Modal>
  );
}

/** Commercial Department sets or moves the date an unfinished job order must be done by. */
function JobOrderTargetButton({ c }: { c: RowActionCtx }) {
  const { notify } = useToast();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState('');
  const [saving, setSaving] = useState(false);
  const current = jobTarget(c.row);
  const scheduled = String(c.row.scheduled_date ?? '').slice(0, 10);
  const minDate = scheduled && scheduled > localTodayISO() ? scheduled : localTodayISO();

  if (c.archived || ['completed', 'cancelled'].includes(String(c.row.status))) return null;

  const show = () => {
    setTarget(current.date);
    setOpen(true);
  };
  const save = async () => {
    if (!target) return notify('Select the target completion date.', 'error');
    if (target < minDate) {
      return notify(
        scheduled && target < scheduled
          ? `The crew is already scheduled on ${dateShort(scheduled)}. Pick that date or later.`
          : 'The target completion date cannot be in the past.',
        'error',
      );
    }
    setSaving(true);
    try {
      await resourceService.update('job-orders', String(c.row.id), { target_completion_date: target });
      notify('Target completion date saved.');
      await c.reload();
      setOpen(false);
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not save the target completion date.', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button className="btn-action" onClick={show} disabled={c.busy}>
        {current.date ? 'Target Date' : 'Set Target Date'}
      </button>
      {open && (
        <Modal title={`Target Completion — ${c.row.ref_code}`} open onClose={() => setOpen(false)} onSubmit={save} submitText="Save" submitting={saving}>
          <div className="form-group">
            <label>Job Order</label>
            <input value={String(c.row.title ?? '')} readOnly />
          </div>
          <div className="form-group">
            <label>Target Completion Date</label>
            <input type="date" min={minDate} value={target} onChange={(e) => setTarget(e.target.value)} required />
            <small style={{ display: 'block', marginTop: 6, color: 'var(--muted)' }}>
              {scheduled
                ? `The crew is scheduled on ${dateShort(scheduled)}, so the target cannot be earlier than that.`
                : 'The Technical Team must schedule the crew on or before this date.'}
            </small>
          </div>
        </Modal>
      )}
    </>
  );
}

/**
 * Team leader's last step on an ongoing job order: register the asset that was
 * installed (linked to this job order), or state why no new asset was installed.
 */
/* ------------------------------------- Unused materials of a job order (#4.4) */
interface ReleasedMaterialQty { material_sku: string; material_name: string; unit: string; released: number }

/** How much of each inventory item this job order's MRFs took out of stock (mirrors the backend). */
function releasedMaterialsOf(jobOrderRef: string, mrfs: EntityRow[]): ReleasedMaterialQty[] {
  const bySku = new Map<string, ReleasedMaterialQty>();
  for (const mrf of mrfs) {
    if (String(mrf.job_order_ref ?? '') !== jobOrderRef || !isMrfRow(mrf) || !mrf.stock_deducted || mrf.archived) continue;
    if (String(mrf.status) === 'rejected') continue;
    for (const raw of Array.isArray(mrf.items) ? (mrf.items as EntityRow[]) : []) {
      const sku = String(raw.material_sku ?? '').trim();
      if (!sku || raw.amount === undefined) continue; // custom items are bought outside inventory
      const entry = bySku.get(sku) ?? { material_sku: sku, material_name: String(raw.material_name ?? sku), unit: String(raw.unit ?? ''), released: 0 };
      entry.released += Number(raw.quantity ?? 0);
      bySku.set(sku, entry);
    }
  }
  return [...bySku.values()];
}

/** Released vs used / returned / damaged, per material — computed by the backend. */
interface MaterialAccountingItem extends ReleasedMaterialQty { used: number; returned: number; damaged: number; unaccounted: number }
interface MaterialAccounting { items: MaterialAccountingItem[]; unaccounted_total: number }
const materialAccountingOf = (row: EntityRow): MaterialAccounting | null =>
  row.material_accounting && typeof row.material_accounting === 'object' ? (row.material_accounting as MaterialAccounting) : null;
/** What a job order's team leader recorded as used, per material code. */
const usedQtyOf = (row: EntityRow | undefined, sku: string): number | null => {
  const used = row && Array.isArray(row.used_materials) ? (row.used_materials as EntityRow[]) : [];
  const entry = used.find((u) => String(u.material_sku ?? '') === sku);
  return entry ? Number(entry.quantity ?? 0) : null;
};

/** Staff view: released vs used, returned and reported damaged, and what is still out. */
function MaterialAccountingView({ row }: { row: EntityRow }) {
  const acc = materialAccountingOf(row);
  if (!acc || !acc.items.length) return null;
  return (
    <>
      <p className="detail-section-title">Unused Materials Check</p>
      {acc.unaccounted_total > 0 ? (
        <p className="material-accounting-warn">
          Unused materials not yet returned. The team leader must return them (Materials → Log Unused Materials).
        </p>
      ) : (
        <p className="material-accounting-ok">Every released material is used, returned or reported.</p>
      )}
      <div className="mrf-items-table-wrap">
        <table className="mrf-items-table">
          <thead>
            <tr>
              <th>Material</th>
              <th className="num">Released</th>
              <th className="num">Used</th>
              <th className="num">Returned</th>
              <th className="num">Damaged</th>
              <th className="num">Not returned</th>
            </tr>
          </thead>
          <tbody>
            {acc.items.map((i) => (
              <tr key={i.material_sku}>
                <td>{i.material_name}<small style={{ display: 'block', color: 'var(--muted)' }}>{i.material_sku}</small></td>
                <td className="num">{i.released} {i.unit}</td>
                <td className="num">{i.used}</td>
                <td className="num">{i.returned}</td>
                <td className="num">{i.damaged}</td>
                <td className="num">{i.unaccounted > 0 ? <span className="status overdue">{i.unaccounted} {i.unit}</span> : '0'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function CompleteJobOrderButton({ c }: { c: RowActionCtx }) {
  const { notify } = useToast();
  const { stats } = useStats();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'asset' | 'none'>('asset');
  const [name, setName] = useState('');
  const [type, setType] = useState('');
  const [location, setLocation] = useState('');
  const [installDate, setInstallDate] = useState('');
  const [lifespan, setLifespan] = useState('10');
  const [condition, setCondition] = useState('good');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  // Released materials and how many of each were used (the rest must be returned).
  const [released, setReleased] = useState<ReleasedMaterialQty[]>([]);
  const [usedQty, setUsedQty] = useState<Record<string, string>>({});
  const [loadingReleased, setLoadingReleased] = useState(false);

  if (c.archived || String(c.row.status) !== 'in_progress') return null;

  const show = () => {
    const incident = stats.incidents.find((i) => String(i.ref_code) === String(c.row.incident_ref ?? ''));
    setMode('asset');
    setName(String(c.row.title ?? ''));
    setType('');
    setLocation(String(incident?.location ?? ''));
    setInstallDate(localTodayISO());
    setLifespan('10');
    setCondition('good');
    setReason('');
    setReleased([]);
    setUsedQty({});
    setOpen(true);
    setLoadingReleased(true);
    resourceService.list('material-requests')
      .then((mrfs) => setReleased(releasedMaterialsOf(String(c.row.ref_code ?? ''), mrfs)))
      .catch(() => notify('Could not load the released materials.', 'error'))
      .finally(() => setLoadingReleased(false));
  };

  const save = async () => {
    if (loadingReleased) return;
    for (const m of released) {
      const raw = String(usedQty[m.material_sku] ?? '').trim();
      const qty = Number(raw);
      if (raw === '' || !Number.isInteger(qty) || qty < 0 || qty > m.released) {
        return notify(`Enter how many ${m.unit || 'units'} of "${m.material_name}" were used (0 to ${m.released}).`, 'error');
      }
    }
    const usedMaterials = released.map((m) => ({ material_sku: m.material_sku, quantity: Number(usedQty[m.material_sku]) }));
    let body: Record<string, unknown>;
    if (mode === 'asset') {
      if (!name.trim()) return notify('Enter the name of the installed asset.', 'error');
      if (!type.trim()) return notify('Enter the asset type (e.g. Pipe, Meter, Valve).', 'error');
      if (!location.trim()) return notify('Enter where the asset was installed.', 'error');
      if (!installDate || installDate > localTodayISO()) return notify('Enter a valid installation date (today or earlier).', 'error');
      const years = Number(lifespan);
      if (!Number.isFinite(years) || years <= 0) return notify('Enter the expected lifespan in years.', 'error');
      body = {
        status: 'completed',
        completion_asset: {
          name: name.trim(),
          type: type.trim(),
          location: location.trim(),
          install_date: installDate,
          expected_lifespan_years: years,
          condition,
        },
      };
    } else {
      if (!reason.trim()) return notify('State why no new asset was installed.', 'error');
      body = { status: 'completed', no_asset_reason: reason.trim() };
    }
    body.used_materials = usedMaterials;
    const toReturn = released.reduce((sum, m) => sum + (m.released - Number(usedQty[m.material_sku])), 0);
    setSaving(true);
    try {
      await resourceService.update('job-orders', String(c.row.id), body);
      notify(`${mode === 'asset' ? 'Asset registered. The job order is now completed.' : 'Job order completed.'}${toReturn > 0 ? ' Return the unused materials: Materials → Log Unused Materials.' : ''}`);
      await c.reload();
      setOpen(false);
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not complete the job order.', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button className="btn-action" onClick={show} disabled={c.busy}>Complete Job</button>
      {open && (
        <Modal
          title={`Complete Job Order — ${c.row.ref_code}`}
          open
          wide
          onClose={() => setOpen(false)}
          onSubmit={save}
          submitText={mode === 'asset' ? 'Register Asset & Complete' : 'Complete Job Order'}
          submitting={saving}
        >
          <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: 0 }}>
            Last step: register what your team installed so it is tracked in the Asset Registry.
          </p>
          <div className="form-group">
            <label>What was done?</label>
            <select value={mode} onChange={(e) => setMode(e.target.value as 'asset' | 'none')}>
              <option value="asset">Installed a new asset (pipe, meter, valve…)</option>
              <option value="none">No new asset installed (e.g. repair only)</option>
            </select>
          </div>
          {mode === 'asset' ? (
            <>
              <div className="form-group">
                <label>Asset Name</label>
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Service Line 25mm" />
              </div>
              <div className="form-group">
                <label>Type</label>
                <input value={type} onChange={(e) => setType(e.target.value)} placeholder="Pipe / Pump / Meter / Valve" />
              </div>
              <div className="form-group">
                <label>Location</label>
                <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Purok / Street, Barangay, Municipality" />
              </div>
              <div className="job-schedule-fields">
                <div className="form-group">
                  <label>Installation Date</label>
                  <input type="date" max={localTodayISO()} value={installDate} onChange={(e) => setInstallDate(e.target.value)} />
                </div>
                <div className="form-group">
                  <label>Expected Lifespan (years)</label>
                  <input type="number" min={1} value={lifespan} onChange={(e) => setLifespan(e.target.value)} />
                </div>
                <div className="form-group">
                  <label>Condition</label>
                  <select value={condition} onChange={(e) => setCondition(e.target.value)}>
                    {CONDITION.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
              </div>
            </>
          ) : (
            <div className="form-group">
              <label>Reason</label>
              <textarea
                value={reason}
                maxLength={500}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Repair only: patched the existing main line"
              />
            </div>
          )}
          <div className="form-group used-materials-group">
            <label>Materials Used</label>
            {loadingReleased ? (
              <small style={{ color: 'var(--muted)' }}>Loading released materials…</small>
            ) : released.length === 0 ? (
              <small style={{ color: 'var(--muted)' }}>No materials were released to this job order.</small>
            ) : (
              <>
                <small style={{ color: 'var(--muted)', display: 'block', marginBottom: 8 }}>
                  How many of each released material did the team actually use? Whatever was not used must be returned.{' '}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => setUsedQty(Object.fromEntries(released.map((m) => [m.material_sku, String(m.released)])))}
                  >
                    All were used
                  </button>
                </small>
                <div className="mrf-items-table-wrap">
                  <table className="mrf-items-table used-materials-table">
                    <thead>
                      <tr>
                        <th>Material</th>
                        <th className="num">Released</th>
                        <th className="num">Used</th>
                        <th className="num">To return</th>
                      </tr>
                    </thead>
                    <tbody>
                      {released.map((m) => {
                        const raw = usedQty[m.material_sku] ?? '';
                        const used = Number(raw);
                        const valid = raw !== '' && Number.isInteger(used) && used >= 0 && used <= m.released;
                        return (
                          <tr key={m.material_sku}>
                            <td>{m.material_name}<small style={{ display: 'block', color: 'var(--muted)' }}>{m.material_sku}</small></td>
                            <td className="num">{m.released} {m.unit}</td>
                            <td className="num">
                              <input
                                type="number"
                                min={0}
                                max={m.released}
                                step={1}
                                aria-label={`Used ${m.material_name}`}
                                value={raw}
                                onChange={(e) => setUsedQty((prev) => ({ ...prev, [m.material_sku]: e.target.value }))}
                              />
                            </td>
                            <td className="num">
                              {valid
                                ? m.released - used > 0 ? <span className="status pending">{m.released - used} {m.unit}</span> : '0'
                                : '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}

function AssignJobOrderButton({ c }: { c: RowActionCtx }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn-action" onClick={() => setOpen(true)} disabled={c.busy}>Assign Team</button>
      {open && <JobOrderAssignmentForm row={c.row} onClose={() => setOpen(false)} onAssigned={c.reload} />}
    </>
  );
}

/* --------------------------------------------------------------- Incidents */
// One-word labels, matching the dashboard overview.
const INCIDENT_STATUS = [
  { value: 'under_verification', label: 'Pending' },
  { value: 'in_progress', label: 'Ongoing' },
  { value: 'for_estimation', label: 'Priced' },
  { value: 'for_billing', label: 'Billing' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'declined', label: 'Declined' },
];
export const incidentStatusLabel = (v: unknown): string =>
  INCIDENT_STATUS.find((o) => o.value === String(v ?? ''))?.label ?? titleCase(v);
/**
 * Complaint categories and the concerns under each. `free` marks categories
 * that are normally covered by the water utility (no charge to the customer);
 * leaks depend on whether the line is public or private.
 */
const INCIDENT_CATEGORIES = [
  { id: 'water-quality', label: 'Water Quality', color: '#0ea5e9', free: true, types: [
    { value: 'odor-water', label: 'Foul-smelling water (Mabaho)' },
    { value: 'dirty-water', label: 'Dirty / cloudy water (Madumi / Malabo)' },
  ] },
  { id: 'water-supply', label: 'Water Supply', color: '#6366f1', free: true, types: [
    { value: 'low-pressure', label: 'Low water pressure (Mahina)' },
    { value: 'no-water', label: 'No water (Walang tubig)' },
  ] },
  { id: 'leak', label: 'Leak / Pipe', color: '#f59e0b', free: null, types: [
    { value: 'leak', label: 'Pipe leak' },
    { value: 'burst-main', label: 'Burst main' },
  ] },
  { id: 'service', label: 'Service Request', color: '#10b981', free: false, types: [
    { value: 'new-connection', label: 'New connection' },
    { value: 'reconnection', label: 'Reconnection' },
    { value: 'meter-replacement', label: 'Meter transfer / replacement' },
    { value: 'disconnection', label: 'Disconnection' },
  ] },
  { id: 'other', label: 'Other', color: '#94a3b8', free: null, types: [
    { value: 'other', label: 'Other concern' },
    { value: 'complaint', label: 'General complaint' },
  ] },
];
const INCIDENT_TYPE_OPTIONS = INCIDENT_CATEGORIES.flatMap((category) =>
  category.types
    // 'complaint' is kept only so older records still display; not offered for new ones.
    .filter((type) => type.value !== 'complaint')
    .map((type) => ({ ...type, group: category.label })),
);
export const incidentCategory = (type: unknown) =>
  INCIDENT_CATEGORIES.find((category) => category.types.some((t) => t.value === String(type ?? ''))) ??
  INCIDENT_CATEGORIES[INCIDENT_CATEGORIES.length - 1];
export const incidentTypeLabel = (type: unknown): string =>
  INCIDENT_CATEGORIES.flatMap((category) => category.types).find((t) => t.value === String(type ?? ''))?.label ?? titleCase(type);
const URGENCY = ['low', 'medium', 'high'];

interface BillingCustomerOption {
  id: string;
  fullName: string;
  email: string;
  serialNumber?: string | null;
  barangay?: string;
  /** CAN: only registered customers (with one) can be the Bill To. */
  accountNumber?: string | null;
}

/** Registered Maynilad customers: the only ones who can be billed. */
const registeredCustomers = (customers: BillingCustomerOption[]): BillingCustomerOption[] =>
  customers.filter((customer) => String(customer.accountNumber ?? '').trim() !== '');

/** Searchable customer/account-owner picker matching the app's modern comboboxes. */
function BillToCustomerSelect({
  customers,
  value,
  loading,
  onChange,
}: {
  customers: BillingCustomerOption[];
  value: string;
  loading: boolean;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const selected = customers.find((customer) => customer.id === value);
  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return customers;
    return customers.filter((customer) =>
      `${customer.fullName} ${customer.serialNumber ?? ''} ${customer.accountNumber ?? ''}`.toLowerCase().includes(normalized),
    );
  }, [customers, query]);

  useEffect(() => {
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, []);

  const showOptions = () => {
    if (loading) return;
    setQuery('');
    setOpen(true);
  };

  return (
    <div className="combobox bill-to-combobox" ref={wrapRef}>
      <div className={`combobox-control${selected ? ' is-linked' : ''}`}>
        <input
          role="combobox"
          aria-expanded={open}
          aria-controls="bill-to-customer-options"
          value={open ? query : selected?.fullName ?? ''}
          placeholder={loading ? 'Loading customers…' : 'Search registered customer or CAN'}
          disabled={loading}
          onFocus={showOptions}
          onChange={(event) => {
            setQuery(event.target.value);
            onChange('');
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setOpen(false);
              setQuery('');
            }
          }}
        />
        {selected?.accountNumber && <span className="combobox-chip">CAN {selected.accountNumber}</span>}
        <button
          type="button"
          className="combobox-caret"
          aria-label="Toggle customer accounts"
          disabled={loading}
          onClick={() => open ? (setOpen(false), setQuery('')) : showOptions()}
        >
          ▾
        </button>
      </div>
      {open && (
        <ul id="bill-to-customer-options" className="combobox-list" role="listbox">
          {customers.length === 0 ? (
            <li className="combobox-empty">No registered customers yet. The Commercial Department generates the CAN in Customer Accounts.</li>
          ) : filtered.length === 0 ? (
            <li className="combobox-empty">No matching registered customer.</li>
          ) : filtered.map((customer) => {
            const isSelected = customer.id === value;
            return (
              <li
                key={customer.id}
                role="option"
                aria-selected={isSelected}
                className={`combobox-option${isSelected ? ' is-selected' : ''}`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onChange(customer.id);
                  setOpen(false);
                  setQuery('');
                }}
              >
                <span className="combobox-sku">{customer.accountNumber ? `CAN ${customer.accountNumber}` : customer.serialNumber || 'NO SERIAL'}</span>
                <span className="combobox-name">{customer.fullName}</span>
                {isSelected && <span className="combobox-selected-mark">✓</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* --------------------------------------------- Itemized charges (#2 / #16) */
/** The two parts of a Maynilad cost estimate: I. Installation and II. Tapping. */
type ChargeSection = 'installation' | 'tapping';
const CHARGE_SECTIONS: { id: ChargeSection; roman: string; label: string }[] = [
  { id: 'installation', roman: 'I', label: 'Installation' },
  { id: 'tapping', roman: 'II', label: 'Tapping' },
];
const sectionOf = (line: { section?: unknown }): ChargeSection => (line.section === 'tapping' ? 'tapping' : 'installation');

interface ChargeLine {
  kind: 'material' | 'nonstock' | 'labor' | 'fee' | 'discount' | 'application_fee' | 'guarantee_fee';
  /** Part of the estimate the line belongs to (default: installation). */
  section?: ChargeSection;
  description: string;
  material_sku: string;
  quantity: number;
  unit: string;
  unit_price: number;
  amount: number;
}
const CHARGE_KIND_LABEL: Record<ChargeLine['kind'], string> = {
  material: 'Material', nonstock: 'Non-stock', labor: 'Labor', fee: 'Other fee', discount: 'Discount',
  application_fee: 'Application Fee', guarantee_fee: 'Guarantee Deposit',
};
/** Lines priced as quantity × unit cost: inventory materials and non-stock items (labor is a flat price). */
const hasQty = (kind: ChargeLine['kind']) => kind === 'material' || kind === 'nonstock';
/** Discounts are stored as negative amounts; show them as "− ₱ x". */
const signedMoney = (v: unknown): string => (Number(v) < 0 ? `− ${money(-Number(v))}` : money(v));
const noChargeLabel = 'No charge — covered by Maynilad';
const chargeLines = (row: EntityRow): ChargeLine[] => (Array.isArray(row.charges) ? (row.charges as ChargeLine[]) : []);
/** Only materials and non-stock show qty + unit cost columns; labor and fees show amount only. */
const showsQty = (line: ChargeLine) =>
  line.kind === 'nonstock' || (line.kind === 'material' && Boolean(line.material_sku));

/* ----------------------------------------- Cost Breakdown (Commercial, #3.1) */
/** Concern of a New Water Connection: its bill must carry the Application Fee. */
const isNewConnection = (row?: EntityRow) => String(row?.type ?? '') === NEW_CONNECTION_TYPE;
interface CommercialFees { application: string; guarantee: string }
const noFees = (): CommercialFees => ({ application: '', guarantee: '' });
const round2 = (n: number) => Math.round(n * 100) / 100;
/** VAT on every cost line of the Cost Breakdown — not on the Application Fee or Guarantee Deposit. */
const VAT_RATE = 0.12;
const COST_PARTS: { section: ChargeSection; kinds: ChargeLine['kind'][]; kind: ChargeLine['kind']; label: string }[] = [
  { section: 'installation', kinds: ['material', 'nonstock'], kind: 'material', label: 'I. A. Installation Material Cost' },
  { section: 'installation', kinds: ['labor'], kind: 'labor', label: 'I. B. Installation Labor Cost' },
  { section: 'tapping', kinds: ['material', 'nonstock'], kind: 'material', label: 'II. A. Tapping Material Cost' },
  { section: 'tapping', kinds: ['labor'], kind: 'labor', label: 'II. B. Tapping Labor Cost' },
];
const FEE_KINDS: ChargeLine['kind'][] = ['application_fee', 'guarantee_fee'];

/**
 * What the customer is sent, mirroring the backend (Maynilad estimate format):
 * materials (non-stock included) and labor summed per section with 12% VAT,
 * other fees likewise, then the Application Fee and Guarantee Deposit. A price
 * typed by hand (no itemized estimate) is billed as typed, without VAT.
 */
function costBreakdownLines(technical: ChargeLine[], fees: CommercialFees, vat = true): ChargeLine[] {
  const tag = vat ? ' (w/ 12% VAT)' : '';
  const withVat = (amount: number) => round2(vat ? amount * (1 + VAT_RATE) : amount);
  const line = (kind: ChargeLine['kind'], description: string, amount: number, section?: ChargeSection): ChargeLine =>
    ({ kind, section, description, material_sku: '', quantity: 1, unit: '', unit_price: amount, amount });
  const lines: ChargeLine[] = [];
  for (const part of COST_PARTS) {
    const subtotal = round2(technical
      .filter((l) => sectionOf(l) === part.section && part.kinds.includes(l.kind))
      .reduce((total, l) => total + Number(l.amount ?? 0), 0));
    if (subtotal > 0) lines.push(line(part.kind, `${part.label}${tag}`, withVat(subtotal), part.section));
  }
  for (const l of technical) {
    if (l.kind === 'fee') lines.push(line('fee', `${l.description}${tag}`, withVat(Number(l.amount ?? 0)), sectionOf(l)));
  }
  const application = round2(Number(fees.application) || 0);
  const guarantee = round2(Number(fees.guarantee) || 0);
  if (application > 0) lines.push(line('application_fee', 'Application Fee', application));
  if (guarantee > 0) lines.push(line('guarantee_fee', 'Guarantee Deposit', guarantee));
  return lines;
}
const linesTotal = (lines: ChargeLine[]) => round2(lines.reduce((total, l) => total + Number(l.amount ?? 0), 0));
/** A bill's lines are a Cost Breakdown (summary lines), not an itemized list. */
const isCostBreakdown = (lines: ChargeLine[]) =>
  lines.length > 0 && lines.every((l) => !l.material_sku && l.kind !== 'nonstock' && !(l.kind === 'labor' && l.unit));
/** The Application Fee and Guarantee Deposit on a bill, if any. */
const feesOfBill = (bill?: EntityRow): CommercialFees | null => {
  if (!bill) return null;
  const amountOf = (kind: ChargeLine['kind']) => chargeLines(bill).filter((l) => l.kind === kind).reduce((sum, l) => sum + Number(l.amount ?? 0), 0);
  return { application: String(amountOf('application_fee') || ''), guarantee: String(amountOf('guarantee_fee') || '') };
};

/** " CAN 12345678 generated …" when settling an Application Fee bill registered the customer. */
const canGeneratedNote = (bill: EntityRow): string =>
  bill.generated_can
    ? ` Application Fee paid: CAN ${String(bill.generated_can)} generated for ${String(bill.customer_name ?? 'the customer')}.`
    : '';

/** The bill issued for a complaint, if any (its charges are the Cost Breakdown). */
const billOfIncident = (payments: EntityRow[], incident: EntityRow): EntityRow | undefined =>
  payments.find((p) => !p.archived && String(p.incident_ref ?? '') === String(incident.ref_code ?? ''));

/** Customer-facing Cost Breakdown: cost lines, Total Cost, fees, Grand Total. */
function CostBreakdownTable({ lines, total }: { lines: ChargeLine[]; total: unknown }) {
  const cost = lines.filter((l) => !FEE_KINDS.includes(l.kind) && l.kind !== 'discount');
  const fees = lines.filter((l) => FEE_KINDS.includes(l.kind));
  const discounts = lines.filter((l) => l.kind === 'discount');
  return (
    <div className="mrf-items-table-wrap">
      <table className="mrf-items-table cost-breakdown-table">
        <thead>
          <tr>
            <th>Cost Breakdown</th>
            <th className="num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {cost.map((l, i) => (
            <tr key={`c-${i}`}><td>{l.description}</td><td className="num">{money(l.amount)}</td></tr>
          ))}
          {(fees.length > 0 || discounts.length > 0) && cost.length > 0 && (
            <tr className="cost-breakdown-subtotal"><td>Total Cost</td><td className="num">{money(linesTotal(cost))}</td></tr>
          )}
          {[...fees, ...discounts].map((l, i) => (
            <tr key={`f-${i}`}><td>{l.description}</td><td className="num">{signedMoney(l.amount)}</td></tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th>Grand Total</th>
            <th className="num">{money(total)}</th>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** Print the Maynilad-format Cost Estimate sheet of a complaint (staff only). */
function printCostEstimateOf(incident: EntityRow, materials: EntityRow[], fees: CommercialFees | null, preparedBy: string) {
  const technical = chargeLines(incident);
  // A material priced over several FIFO batches is one line on the sheet.
  const merged: EstimateLine[] = [];
  for (const l of technical) {
    const section = sectionOf(l);
    const same = l.kind === 'material' && l.material_sku
      ? merged.find((m) => m.kind === 'material' && m.code === l.material_sku && m.section === section)
      : undefined;
    if (same) {
      same.quantity += Number(l.quantity ?? 0);
      same.amount = round2(same.amount + Number(l.amount ?? 0));
      same.unitCost = round2(same.amount / same.quantity);
      continue;
    }
    const material = l.material_sku ? materials.find((m) => String(m.sku) === l.material_sku) : undefined;
    merged.push({
      kind: l.kind === 'nonstock' ? 'material' : l.kind === 'labor' ? 'labor' : 'fee',
      section,
      code: l.material_sku,
      description: String(material?.name ?? l.description),
      quantity: Number(l.quantity ?? 1),
      unit: String(l.unit ?? ''),
      unitCost: Number(l.unit_price ?? l.amount ?? 0),
      amount: Number(l.amount ?? 0),
    });
  }
  const breakdown = costBreakdownLines(technical, fees ?? noFees());
  const cost = breakdown.filter((l) => !FEE_KINDS.includes(l.kind));
  printCostEstimate({
    refCode: String(incident.ref_code ?? ''),
    date: new Date().toLocaleDateString('en-PH', { dateStyle: 'medium' }),
    customerName: String(incident.bill_to_customer_name ?? incident.reported_by ?? ''),
    address: String(incident.location ?? ''),
    nature: isNewConnection(incident) ? 'NWSC (New Water Service Connection)' : incidentTypeLabel(incident.type),
    lines: merged,
    breakdown: cost.map((l) => ({ label: l.description, amount: l.amount })),
    totalCost: linesTotal(cost),
    applicationFee: fees ? Number(fees.application) || 0 : null,
    guaranteeDeposit: fees ? Number(fees.guarantee) || 0 : null,
  }, preparedBy);
}

/**
 * Commercial's Cost Breakdown step inside the billing form: the Technical
 * Team's estimate for reference (internal), the Application Fee and Guarantee
 * Deposit only Commercial can set, and a preview of exactly what the customer gets.
 */
function CostBreakdownFields({
  incident,
  serviceAmount,
  serviceDescription,
  fees,
  onFees,
}: {
  incident: EntityRow;
  /** Amount typed by hand when the Technical Team did not itemize a price. */
  serviceAmount: number;
  serviceDescription: string;
  fees: CommercialFees;
  onFees: (fees: CommercialFees) => void;
}) {
  const { user } = useAuth();
  const { stats } = useStats();
  const technical = chargeLines(incident);
  const itemized = technical.length > 0;
  const base: ChargeLine[] = itemized
    ? technical
    : serviceAmount > 0
      ? [{ kind: 'fee', description: serviceDescription.trim() || 'Service charge', material_sku: '', quantity: 1, unit: '', unit_price: serviceAmount, amount: serviceAmount }]
      : [];
  const lines = costBreakdownLines(base, fees, itemized);
  const feeInput = (key: keyof CommercialFees, label: string, required: boolean) => (
    <div className="form-group">
      <label>{label}{!required && <span className="address-optional"> (optional)</span>}</label>
      <div className="peso-input">
        <span>₱</span>
        <input
          type="text"
          inputMode="decimal"
          placeholder="0.00"
          value={fees[key]}
          onChange={(e) => { if (/^\d*(\.\d{0,2})?$/.test(e.target.value)) onFees({ ...fees, [key]: e.target.value }); }}
        />
      </div>
    </div>
  );
  return (
    <div className="cost-breakdown-fields">
      {itemized && (
        <details className="technical-estimate">
          <summary>Technical Team estimate <small>(internal, not sent to the customer) · {money(linesTotal(technical))} before VAT</small></summary>
          <ChargesTable lines={technical} total={linesTotal(technical)} />
        </details>
      )}
      <div className="form-grid">
        {feeInput('application', 'Application Fee', isNewConnection(incident))}
        {feeInput('guarantee', 'Guarantee Deposit', false)}
      </div>
      {isNewConnection(incident) && (
        <small className="cost-breakdown-note">
          New Water Connection: once this bill is paid and confirmed, the customer's CAN is generated automatically.
        </small>
      )}
      <div className="form-group">
        <label>Cost Breakdown <span className="address-optional">(what the customer receives{itemized ? ', 12% VAT on each cost' : ''})</span></label>
        {lines.length > 0
          ? <CostBreakdownTable lines={lines} total={linesTotal(lines)} />
          : <small style={{ color: 'var(--muted)' }}>Nothing to bill yet.</small>}
        {itemized && (
          <button
            type="button"
            className="link-button"
            style={{ marginTop: 8, justifySelf: 'start' }}
            onClick={() => printCostEstimateOf(incident, stats.materials, fees, user?.fullName ?? '')}
          >
            Print Cost Estimate
          </button>
        )}
      </div>
    </div>
  );
}

/** Read-only itemized estimate (Technical Team, internal), grouped by section. */
function ChargesTable({ lines, total }: { lines: ChargeLine[]; total: unknown }) {
  const sectioned = lines.some((l) => sectionOf(l) === 'tapping');
  const groups = sectioned
    ? CHARGE_SECTIONS.map((sec) => ({ sec, lines: lines.filter((l) => sectionOf(l) === sec.id) })).filter((g) => g.lines.length)
    : [{ sec: null, lines }];
  // Only show the Qty / Unit Price columns when at least one line is priced per unit.
  const showQtyCols = lines.some(showsQty);
  const colCount = showQtyCols ? 5 : 3;
  return (
    <div className="charges-readonly-wrap">
      <table className="charges-readonly-table">
        <thead>
          <tr>
            <th>Type</th>
            <th>Description</th>
            {showQtyCols && <th className="num">Qty</th>}
            {showQtyCols && <th className="num">Unit Price</th>}
            <th className="num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <Fragment key={g.sec?.id ?? 'all'}>
              {g.sec && (
                <tr className="charges-section-row">
                  <td colSpan={colCount - 1}>{g.sec.roman}. {g.sec.label}</td>
                  <td className="num">{money(linesTotal(g.lines))}</td>
                </tr>
              )}
              {g.lines.map((line, i) => (
                <tr key={`${line.kind}-${i}`}>
                  <td><span className={`charge-pill is-${line.kind}`}>{CHARGE_KIND_LABEL[line.kind] ?? line.kind}</span></td>
                  <td>
                    {line.description}
                    {line.material_sku && <small className="charges-sku">{line.material_sku}</small>}
                    {line.kind === 'nonstock' && line.unit && <small className="charges-sku">{line.unit}</small>}
                  </td>
                  {showQtyCols ? (
                    <>
                      <td className="num">{showsQty(line) ? `${line.quantity} ${line.unit ?? ''}`.trim() : '—'}</td>
                      <td className="num">{showsQty(line) ? money(line.unit_price) : '—'}</td>
                    </>
                  ) : null}
                  <td className="num">{signedMoney(line.amount)}</td>
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={colCount - 1}>Total Price</td>
            <td className="num">{money(total)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

interface ChargeDraft {
  key: string;
  kind: ChargeLine['kind'];
  section: ChargeSection;
  sku: string;
  quantity: string;
  description: string;
  amount: string;
  /** Non-stock items: the UM and the cost per unit, entered by the Technical Team. */
  unit: string;
  unitPrice: string;
}
const newChargeDraft = (kind: ChargeLine['kind'], section: ChargeSection = 'installation'): ChargeDraft => ({
  key: Math.random().toString(36).slice(2),
  kind,
  section,
  sku: '',
  quantity: '1',
  description: '',
  amount: '',
  unit: '',
  unitPrice: '',
});
/** A number with at most 2 decimals, or '' while typing. */
const isDecimalInput = (v: string) => /^\d*(\.\d{0,2})?$/.test(v);
/** A line priced by hand: quantity × the cost per unit for non-stock; flat price for labor. */
const perUnitAmount = (d: ChargeDraft) =>
  d.kind === 'labor' || d.kind === 'fee'
    ? Math.round((Number(d.unitPrice) || 0) * 100) / 100
    : Math.round((Number(d.quantity) || 0) * (Number(d.unitPrice) || 0) * 100) / 100;
const chargeDraftsFrom = (row: EntityRow): ChargeDraft[] => {
  const lines = chargeLines(row);
  if (!lines.length) {
    // Start from the Zone Specialist's required materials — only labor and fees are left to add.
    const required = Array.isArray(row.required_materials) ? (row.required_materials as { material_sku: string; quantity: number }[]) : [];
    const materials = required.length
      ? required.map((m) => ({ ...newChargeDraft('material'), sku: String(m.material_sku), quantity: String(m.quantity) }))
      : [newChargeDraft('material')];
    return [...materials, newChargeDraft('labor')];
  }
  // A material priced over several FIFO batches is saved as one line per
  // batch price — edit it as one line with its full quantity again.
  const drafts: ChargeDraft[] = [];
  for (const line of lines) {
    const section = sectionOf(line);
    const same = line.kind === 'material'
      ? drafts.find((d) => d.kind === 'material' && d.sku === line.material_sku && d.section === section)
      : undefined;
    if (same) {
      same.quantity = String(Number(same.quantity) + Number(line.quantity));
      continue;
    }
    const perUnit = line.kind === 'nonstock';
    // Labor is a flat price: older lines may carry only an amount.
    const laborPrice = String(line.unit_price ?? line.amount ?? '');
    drafts.push({
      ...newChargeDraft(line.kind, section),
      sku: line.material_sku,
      quantity: String(line.quantity),
      description: line.description,
      amount: hasQty(line.kind) ? '' : String(line.amount ?? ''),
      unit: perUnit ? String(line.unit ?? '') : '',
      unitPrice: perUnit ? String(line.unit_price) : line.kind === 'labor' ? laborPrice : '',
    });
  }
  return drafts;
};

/**
 * Technical Team pricing: materials from inventory (unit price × qty), labor,
 * and other fees, totalled live. This total is the price itself — the
 * Commercial Department bills it or waives it (no charge).
 */
/**
 * Inventory-only material picker: type the code (SKU) or the name and the
 * matching items show up, codes that start with what was typed first.
 * Only an existing inventory item can be picked (no free text).
 */
function InventoryPicker({
  materials,
  sku,
  onChange,
  describe,
}: {
  materials: EntityRow[];
  sku: string;
  onChange: (sku: string) => void;
  /** Extra detail on each option, e.g. the price or the stock on hand. */
  describe: (material: EntityRow) => string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(-1);
  const [dropPos, setDropPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const selected = materials.find((m) => String(m.sku) === sku);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return materials.slice(0, 50);
    const code = (m: EntityRow) => String(m.sku ?? '').toLowerCase();
    return materials
      .filter((m) => `${m.sku ?? ''} ${m.name ?? ''} ${m.category ?? ''}`.toLowerCase().includes(q))
      .sort((a, b) => Number(code(b).startsWith(q)) - Number(code(a).startsWith(q)))
      .slice(0, 50);
  }, [materials, query]);

  const computePos = () => {
    if (!wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    setDropPos({ top: rect.bottom + 4, left: rect.left, width: rect.width });
  };

    useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const close = () => { setOpen(false); setQuery(''); setHighlight(-1); };
  const pick = (m: EntityRow) => { onChange(String(m.sku ?? '')); close(); };
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setHighlight((h) => Math.min(h + 1, filtered.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === 'Enter' && open) {
      e.preventDefault();
      const target = filtered[highlight >= 0 ? highlight : 0];
      if (target) pick(target);
    } else if (e.key === 'Escape') {
      close();
    }
  };

  return (
    <div className="combobox inventory-picker" ref={wrapRef}>
      <div className={`combobox-control${selected ? ' is-linked' : ''}`}>
        <input
          role="combobox"
          aria-expanded={open}
          aria-label="Material"
          value={open ? query : String(selected?.name ?? '')}
          placeholder="Type the code (SKU) or name…"
          onFocus={() => { setQuery(''); computePos(); setOpen(true); }}
          onChange={(e) => { setQuery(e.target.value); computePos(); setOpen(true); setHighlight(-1); }}
          onKeyDown={onKeyDown}
        />
        {selected && <span className="combobox-chip">{String(selected.sku ?? '')}</span>}
        <button
          type="button"
          className="combobox-caret"
          tabIndex={-1}
          aria-label="Toggle inventory list"
          onClick={() => { if (open) { close(); } else { computePos(); setOpen(true); } }}
        >
          ▾
        </button>
      </div>
      {open && dropPos ? ReactDOM.createPortal(
        <ul
          className="combobox-list"
          role="listbox"
          style={{ position: 'fixed', top: dropPos.top, left: dropPos.left, width: dropPos.width, zIndex: 9999 }}
        >
          {filtered.length === 0 ? (
            <li className="combobox-empty">No item matches.</li>
          ) : filtered.map((m, i) => (
            <li
              key={String(m.id)}
              role="option"
              aria-selected={String(m.sku) === sku}
              className={`combobox-option${i === highlight ? ' is-active' : ''}${String(m.sku) === sku ? ' is-selected' : ''}`}
              onMouseDown={(e) => { e.preventDefault(); pick(m); }}
              onMouseEnter={() => setHighlight(i)}
            >
              <span className="combobox-sku">{String(m.sku ?? '')}</span>
              <span className="combobox-name">{String(m.name ?? '')}</span>
              <span className="combobox-stock">{describe(m)}</span>
            </li>
          ))}
        </ul>,
        document.body,
      ) : null}
    </div>
  );
}

function ChargesEditor({
  drafts,
  onDrafts,
  prefilled = false,
}: {
  drafts: ChargeDraft[];
  onDrafts: (drafts: ChargeDraft[]) => void;
  /** The material lines came from the Zone Specialist's required materials. */
  prefilled?: boolean;
}) {
  const { stats } = useStats();
  // Read-only FIFO batches of a material, so the estimate can be checked.
  const [batchTarget, setBatchTarget] = useState<EntityRow | null>(null);
  const priced = stats.materials.filter((m) => !m.archived && Number(m.unit_price ?? 0) > 0);
  const materialOf = (sku: string) => priced.find((m) => String(m.sku) === sku);
  // A prefilled material without a unit price still shows, so it is not silently lost.
  const unpricedOf = (sku: string) =>
    sku && !materialOf(sku) ? stats.materials.find((m) => String(m.sku) === sku) : undefined;
  // Materials are priced FIFO: oldest batch first, each at its own price.
  const planOf = (d: ChargeDraft): BatchSlice[] => fifoPlan(materialOf(d.sku), Number(d.quantity) || 0);
  const lineAmount = (d: ChargeDraft) =>
    d.kind === 'material' ? planTotal(planOf(d)) : d.kind === 'nonstock' || d.kind === 'labor' ? perUnitAmount(d) : Number(d.amount) || 0;
  const sumOf = (list: ChargeDraft[]) => round2(list.reduce((sum, d) => sum + lineAmount(d), 0));
  const total = sumOf(drafts);
  const update = (key: string, patch: Partial<ChargeDraft>) =>
    onDrafts(drafts.map((d) => (d.key === key ? { ...d, ...patch } : d)));

  const renderLine = (d: ChargeDraft) => {
    const mat = d.kind === 'material' ? materialOf(d.sku) ?? unpricedOf(d.sku) : undefined;
    return (
      <div className="charge-line" key={d.key}>

        {/* col 1: pill + description/picker */}
        <div className="charge-item">
          <span className={`charge-pill is-${d.kind}`}>{CHARGE_KIND_LABEL[d.kind]}</span>
          {d.kind === 'material' ? (
            <InventoryPicker
              materials={unpricedOf(d.sku) ? [unpricedOf(d.sku)!, ...priced] : priced}
              sku={d.sku}
              onChange={(next) => update(d.key, { sku: next })}
              describe={(m) => Number(m.unit_price ?? 0) > 0
                ? `${money(m.unit_price)} / ${String(m.unit ?? 'unit')}`
                : 'no unit price'}
            />
          ) : (
            <input
              value={d.description}
              aria-label="Description"
              placeholder={
                d.kind === 'labor' ? 'Work description'
                : d.kind === 'nonstock' ? 'Item name'
                : 'Description'
              }
              onChange={(e) => update(d.key, { description: e.target.value })}
            />
          )}
          {mat && !materialOf(d.sku) && (
            <small className="charge-hint is-warn">No unit price — counts as ₱0.00</small>
          )}
        </div>

        {/* col 2: qty / UM — labor has no quantity, only price; fee has no qty either */}
        {d.kind === 'material' ? (
          <div className="charge-qty-field">
            <input type="number" min={1} step={1} aria-label="Quantity"
              value={d.quantity}
              onChange={(e) => update(d.key, { quantity: e.target.value })}
            />
            <span>{mat ? String(mat.unit ?? 'units') : 'units'}</span>
          </div>
        ) : d.kind === 'nonstock' ? (
          <div className="charge-qty-field">
            <input type="text" inputMode="decimal" aria-label="Quantity"
              value={d.quantity}
              onChange={(e) => { if (isDecimalInput(e.target.value)) update(d.key, { quantity: e.target.value }); }}
            />
            <input className="charge-um-short" aria-label="UM" placeholder="UM" maxLength={8}
              value={d.unit}
              onChange={(e) => update(d.key, { unit: e.target.value })}
            />
          </div>
        ) : (
          <span />
        )}

        {/* col 3: unit price / amount */}
        {d.kind === 'material' ? (
          <span className="charge-auto-price">auto</span>
        ) : (
          <div className="charge-peso-field">
            <span>₱</span>
            <input
              type="text" inputMode="decimal"
              aria-label={d.kind === 'fee' ? 'Amount' : d.kind === 'labor' ? 'Labor price' : 'Unit price'}
              placeholder="0.00"
              value={d.kind === 'fee' ? d.amount : d.unitPrice}
              onChange={(e) => {
                if (!isDecimalInput(e.target.value)) return;
                d.kind === 'fee'
                  ? update(d.key, { amount: e.target.value })
                  : update(d.key, { unitPrice: e.target.value });
              }}
            />
          </div>
        )}

        {/* col 4: subtotal */}
        <strong className="charge-amount">{money(lineAmount(d))}</strong>

        {/* col 5: remove */}
        <button type="button" className="charge-remove" aria-label="Remove" title="Remove"
          onClick={() => onDrafts(drafts.filter((x) => x.key !== d.key))}
        >✕</button>
      </div>
    );
  };

  return (
    <div className="charges-editor">
      {batchTarget && <BatchesModal material={batchTarget} onClose={() => setBatchTarget(null)} />}
      <p className="detail-section-title">Price Breakdown</p>
      {prefilled && (
        <p className="required-materials-note">
          Materials are from the Zone Specialist (under Installation). Add labor, and anything for Tapping.
        </p>
      )}
      <div className="charges-card">
        {CHARGE_SECTIONS.map((sec) => {
          const lines = drafts.filter((d) => d.section === sec.id);
          const materials = lines.filter((d) => d.kind === 'material' || d.kind === 'nonstock');
          const labor = lines.filter((d) => d.kind === 'labor');
          const add = (kind: ChargeLine['kind']) => onDrafts([...drafts, newChargeDraft(kind, sec.id)]);
          return (
            <section className="charge-section" key={sec.id}>
              <div className="charge-section-head">
                <strong>{sec.roman}. {sec.label}</strong>
                <span>
                  Materials {money(sumOf(materials))} · Labor {money(sumOf(labor))}
                </span>
              </div>
              {lines.length > 0 ? (
                <>
                  <div className="charge-line charge-line-head" aria-hidden="true">
                    <span>Item</span>
                    <span>Qty / UM</span>
                    <span>Price</span>
                    <span className="num">Subtotal</span>
                    <span />
                  </div>
                  {lines.map(renderLine)}
                </>
              ) : (
                <p className="charges-empty">No {sec.label.toLowerCase()} lines yet.</p>
              )}
              <div className="charges-add">
                <button type="button" className="charge-add-btn" onClick={() => add('material')}>+ Material</button>
                <button type="button" className="charge-add-btn" onClick={() => add('nonstock')}>+ Non-stock item</button>
                <button type="button" className="charge-add-btn" onClick={() => add('labor')}>+ Labor</button>
                <button type="button" className="charge-add-btn" onClick={() => add('fee')}>+ Other fee</button>
              </div>
            </section>
          );
        })}
        <div className="charges-total">
          <span>Total Price <small>(before 12% VAT)</small></span>
          <strong>{money(total)}</strong>
        </div>
      </div>
      <small className="charges-footnote">
        Material prices come from Inventory. Non-stock items (cement, gravel, sand…) are priced per unit (quantity × unit cost);
        labor is a flat price (no quantity). The Commercial Department adds the 12% VAT, the Application Fee and the Guarantee Deposit in the customer's Cost Breakdown.
        {priced.length === 0 && ' No inventory item has a unit price yet — set prices in the Material List first.'}
      </small>
    </div>
  );
}

/* ------------------------------------------------------------ Site Visit Plan (#19) */

interface SiteVisitMaterialDraft { key: string; sku: string; quantity: string }
interface SiteVisitDraft {
  date: string;
  period: 'AM' | 'PM';
  companions: string[];
  materials: SiteVisitMaterialDraft[];
  notes: string;
}
interface SiteVisitMaterial { material_sku: string; name: string; quantity: number; unit: string }

let siteVisitKeySeq = 0;
const newSiteVisitMaterial = (): SiteVisitMaterialDraft => ({ key: `sv-${++siteVisitKeySeq}`, sku: '', quantity: '1' });
const emptySiteVisit = (): SiteVisitDraft => ({ date: '', period: 'AM', companions: [], materials: [], notes: '' });

const siteVisitCompanions = (row: EntityRow): string[] =>
  Array.isArray(row.site_visit_companions) ? (row.site_visit_companions as unknown[]).map(String) : [];
const siteVisitMaterials = (row: EntityRow): SiteVisitMaterial[] =>
  Array.isArray(row.site_visit_materials) ? (row.site_visit_materials as SiteVisitMaterial[]) : [];

/* ------------------------------------------- Required materials (entered once) */
/**
 * The Commercial Department encodes the materials the repair needs once, on
 * the complaint, from the signed Investigation Form. The Technical Team's price
 * breakdown, the Job Order and the team leader's MRF all start from this list,
 * so nobody types it again.
 */
const requiredMaterials = (row?: EntityRow): SiteVisitMaterial[] =>
  row && Array.isArray(row.required_materials) ? (row.required_materials as SiteVisitMaterial[]) : [];
const requiredMaterialDrafts = (row: EntityRow): SiteVisitMaterialDraft[] =>
  requiredMaterials(row).map((m) => ({ ...newSiteVisitMaterial(), sku: m.material_sku, quantity: String(m.quantity) }));

/** Returns an error message, or '' when the list can be saved. */
function materialListProblem(list: SiteVisitMaterialDraft[]): string {
  for (const m of list) {
    const qty = Number(m.quantity);
    if (!m.sku) return 'Select a material for every required material line, or remove the empty line.';
    if (!Number.isInteger(qty) || qty <= 0) return 'Enter a whole-number quantity for every required material.';
  }
  if (new Set(list.map((m) => m.sku)).size !== list.length) return 'A required material is listed twice.';
  return '';
}

/** Commercial: encode the required materials from inventory, with quantities. */
function RequiredMaterialsEditor({
  value,
  onChange,
  siteVisit,
}: {
  value: SiteVisitMaterialDraft[];
  onChange: (next: SiteVisitMaterialDraft[]) => void;
  /** Site Visit Plan materials, offered as a one-click starting point. */
  siteVisit: SiteVisitMaterial[];
}) {
  const { stats } = useStats();
  const inventory = stats.materials.filter((m) => !m.archived);
  const update = (key: string, patch: Partial<SiteVisitMaterialDraft>) =>
    onChange(value.map((m) => (m.key === key ? { ...m, ...patch } : m)));
  return (
    <div className="required-materials-editor">
      {value.length === 0 && (
        <p className="required-materials-empty">No materials listed yet. Add what the repair needs so the next departments don't have to type it again.</p>
      )}
      {value.map((m) => {
        const picked = inventory.find((x) => String(x.sku) === m.sku);
        return (
          <div className="site-visit-material-row" key={m.key}>
            <InventoryPicker
              materials={inventory}
              sku={m.sku}
              onChange={(next) => update(m.key, { sku: next })}
              describe={(x) => `${Number(x.quantity ?? 0)} ${String(x.unit ?? 'units')} in stock`}
            />
            <input
              type="number"
              min={1}
              step={1}
              aria-label="Quantity"
              value={m.quantity}
              onChange={(e) => update(m.key, { quantity: e.target.value })}
            />
            <span className="site-visit-unit">{picked ? String(picked.unit ?? 'units') : ''}</span>
            <button
              type="button"
              className="mrf-item-remove"
              aria-label="Remove material"
              onClick={() => onChange(value.filter((x) => x.key !== m.key))}
            >
              ✕
            </button>
          </div>
        );
      })}
      <div className="charges-add">
        <button type="button" className="btn-action" onClick={() => onChange([...value, newSiteVisitMaterial()])}>
          + Material
        </button>
        {siteVisit.length > 0 && value.length === 0 && (
          <button
            type="button"
            className="btn-action"
            onClick={() => onChange(siteVisit.map((m) => ({ ...newSiteVisitMaterial(), sku: m.material_sku, quantity: String(m.quantity) })))}
          >
            Copy from Site Visit Plan
          </button>
        )}
      </div>
    </div>
  );
}

/** Read-only list of the required materials from the investigation. */
function RequiredMaterialsView({ row, stock = false }: { row?: EntityRow; stock?: boolean }) {
  const { stats } = useStats();
  const list = requiredMaterials(row);
  if (!list.length) return <p>No required materials listed.</p>;
  return (
    <div className="mrf-items-table-wrap">
      <table className="mrf-items-table required-materials-table">
        <thead>
          <tr>
            <th>Material</th>
            <th>SKU</th>
            <th className="num">Qty</th>
            {stock && <th className="num">In Stock</th>}
          </tr>
        </thead>
        <tbody>
          {list.map((m) => {
            const inv = stats.materials.find((x) => String(x.sku) === m.material_sku);
            return (
              <tr key={m.material_sku}>
                <td>{m.name}</td>
                <td>{m.material_sku}</td>
                <td className="num">{`${m.quantity} ${m.unit}`}</td>
                {stock && <td className="num">{inv ? `${Number(inv.quantity ?? 0)} ${String(inv.unit ?? '')}` : '—'}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Plain-text summary saved to `site_action`. Notifications, the activity feed
 * and the "plan saved" lock all read that column, so it stays filled.
 */
function siteVisitSummary(d: SiteVisitDraft, materials: EntityRow[]): string {
  const lines = [`Visit: ${dateShort(d.date)} (${d.period})`];
  if (d.companions.length) lines.push(`With: ${d.companions.join(', ')}`);
  const items = d.materials.map((m) => {
    const mat = materials.find((x) => String(x.sku) === m.sku);
    return `${String(mat?.name ?? m.sku)} ×${m.quantity}`;
  });
  if (items.length) lines.push(`Bring: ${items.join(', ')}`);
  if (d.notes.trim()) lines.push(`Notes: ${d.notes.trim()}`);
  return lines.join('\n');
}

/** Returns an error message, or '' when the draft can be saved. */
function siteVisitProblem(d: SiteVisitDraft): string {
  if (!d.date) return 'Select the date of the site visit.';
  for (const m of d.materials) {
    const qty = Number(m.quantity);
    if (!m.sku) return 'Select a material for every material line, or remove the empty line.';
    if (!Number.isInteger(qty) || qty <= 0) return 'Enter a whole-number quantity for every material.';
  }
  if (new Set(d.materials.map((m) => m.sku)).size !== d.materials.length) return 'A material is listed twice.';
  return '';
}

/** Zone specialist: structured Site Visit Plan — date, companions, materials, notes. */
function SiteVisitPlanEditor({ value, onChange }: { value: SiteVisitDraft; onChange: (next: SiteVisitDraft) => void }) {
  const { stats } = useStats();
  const { user } = useAuth();
  const [people, setPeople] = useState<UserLite[]>([]);
  useEffect(() => {
    let alive = true;
    api
      .get<{ data: UserLite[] }>('/users/team-members?include=zone-specialist')
      .then((r) => { if (alive) setPeople(r.data.filter((u) => u.fullName !== user?.fullName)); })
      .catch(() => { /* companions stay empty; the plan can still be saved */ });
    return () => { alive = false; };
  }, [user?.fullName]);

  const inventory = stats.materials.filter((m) => !m.archived);
  const today = new Date().toISOString().slice(0, 10);
  // Anyone already on a job order that day/period is shown as busy.
  const companionPool = people.map((p) => ({
    ...p,
    availability: value.date && !isAvailableForJob(p, value.date, value.period, '', '') ? 'busy' as const : 'available' as const,
  }));
  const set = (patch: Partial<SiteVisitDraft>) => onChange({ ...value, ...patch });
  const updateMaterial = (key: string, patch: Partial<SiteVisitMaterialDraft>) =>
    set({ materials: value.materials.map((m) => (m.key === key ? { ...m, ...patch } : m)) });

  return (
    <div className="site-visit-editor">
      <div className="site-visit-when">
        <div className="form-group">
          <label>Visit Date</label>
          <input type="date" min={today} value={value.date} onChange={(e) => set({ date: e.target.value })} required />
        </div>
        <div className="form-group">
          <label>Time</label>
          <select value={value.period} onChange={(e) => set({ period: e.target.value === 'PM' ? 'PM' : 'AM' })}>
            <option value="AM">AM</option>
            <option value="PM">PM</option>
          </select>
        </div>
      </div>
      <div className="form-group">
        <label>Companions <span className="address-optional">(optional)</span></label>
        <MembersMultiSelect
          members={companionPool}
          value={value.companions}
          onChange={(companions) => set({ companions })}
          placeholder="Select who comes along…"
        />
      </div>
      <div className="form-group">
        <label>Materials to Bring <span className="address-optional">(optional)</span></label>
        {value.materials.length > 0 && (
          <p className="required-materials-note">These are taken out of inventory when you save the plan.</p>
        )}
        {value.materials.map((m) => {
          const picked = inventory.find((x) => String(x.sku) === m.sku);
          return (
            <div className="site-visit-material-row" key={m.key}>
              <select value={m.sku} onChange={(e) => updateMaterial(m.key, { sku: e.target.value })} aria-label="Material">
                <option value="">Select material…</option>
                {inventory.map((x) => (
                  <option key={String(x.id)} value={String(x.sku)}>
                    {`${String(x.name)} — ${Number(x.quantity ?? 0)} ${String(x.unit ?? 'units')} in stock`}
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={1}
                step={1}
                aria-label="Quantity"
                value={m.quantity}
                onChange={(e) => updateMaterial(m.key, { quantity: e.target.value })}
              />
              <span className="site-visit-unit">{picked ? String(picked.unit ?? 'units') : ''}</span>
              <button
                type="button"
                className="mrf-item-remove"
                aria-label="Remove material"
                onClick={() => set({ materials: value.materials.filter((x) => x.key !== m.key) })}
              >
                ✕
              </button>
            </div>
          );
        })}
        <button type="button" className="btn-action" onClick={() => set({ materials: [...value.materials, newSiteVisitMaterial()] })}>
          + Material
        </button>
      </div>
      <div className="form-group" style={{ marginBottom: 0 }}>
        <label>Notes <span className="address-optional">(optional)</span></label>
        <textarea value={value.notes} onChange={(e) => set({ notes: e.target.value })} placeholder="Planned work during the site visit…" />
      </div>
    </div>
  );
}

/** Read-only Site Visit Plan. Legacy plans (text only) show their saved text. */
function SiteVisitPlanView({ row }: { row: EntityRow }) {
  if (!row.site_visit_date) {
    return <p>{String(row.site_action ?? '') || 'No site action added yet.'}</p>;
  }
  const companions = siteVisitCompanions(row);
  const materials = siteVisitMaterials(row);
  return (
    <dl className="detail-list site-visit-view">
      <DetailRow label="Visit Date">{`${dateShort(row.site_visit_date)} · ${String(row.site_visit_period ?? 'AM')}`}</DetailRow>
      <DetailRow label="Companions">{companions.join(', ') || 'Zone Specialist only'}</DetailRow>
      <DetailRow label="Materials to Bring">
        {materials.length
          ? materials.map((m) => `${m.name} ×${m.quantity} ${m.unit}`).join(', ')
          : 'None'}
      </DetailRow>
      {String(row.site_visit_notes ?? '').trim() && <DetailRow label="Notes">{String(row.site_visit_notes)}</DetailRow>}
    </dl>
  );
}

/** Read-only detail body for a complaint/incident, incl. customer photos + remarks. */
function IncidentDetail({ row, hideRemarks = false }: { row: EntityRow; hideRemarks?: boolean }) {
  const { stats } = useStats();
  const { user } = useAuth();
  const hasEstimate = row.estimated_cost !== null && row.estimated_cost !== undefined && Number(row.estimated_cost) > 0;
  // The Cost Breakdown the Commercial Department sent with the bill.
  const bill = billOfIncident(stats.payments, row);
  const breakdown = bill ? chargeLines(bill) : [];
  return (
    <>
      <p className="detail-section-title">Complaint Details</p>
      <dl className="detail-list complaint-detail-grid">
        <DetailRow label="Reference">{String(row.ref_code ?? '')}</DetailRow>
        <DetailRow label="Category">{incidentCategory(row.type).label}</DetailRow>
        <DetailRow label="Concern">{incidentTypeLabel(row.type)}</DetailRow>
        <DetailRow label="Status">{incidentStatusLabel(row.status)}</DetailRow>
        <DetailRow label="Urgency">{row.urgency ? titleCase(row.urgency) : '— Not yet assessed'}</DetailRow>
        <DetailRow label="Location">{String(row.location ?? '')}</DetailRow>
        <DetailRow label="Complainant">{String(row.reported_by ?? '')}</DetailRow>
        {!hideRemarks && (
          <DetailRow label="Billing Owner">
            {String(row.bill_to_customer_name ?? row.reported_by ?? '')}
            {row.bill_to_serial_number ? ` (${String(row.bill_to_serial_number)})` : ''}
          </DetailRow>
        )}
        <DetailRow label="Filed On">{dateTimeText(row.created_at)}</DetailRow>
        {hasEstimate && <DetailRow label="Price">{money(chargeLines(row).length > 0 ? linesTotal(chargeLines(row)) : row.estimated_cost)}</DetailRow>}
        {bill && <DetailRow label="Amount Billed">{money(bill.amount)}</DetailRow>}
        {row.billable === false && <DetailRow label="Charge">{noChargeLabel}</DetailRow>}
      </dl>
      {breakdown.length > 0 && (
        <>
          <p className="detail-section-title">Cost Breakdown</p>
          {isCostBreakdown(breakdown)
            ? <CostBreakdownTable lines={breakdown} total={bill?.amount} />
            : <ChargesTable lines={breakdown} total={bill?.amount} />}
        </>
      )}
      {chargeLines(row).length > 0 && (
        <>
          <p className="detail-section-title">
            Price Breakdown <span className="address-optional">(Technical Team, internal)</span>{' '}
            <button
              type="button"
              className="link-button"
              onClick={() => printCostEstimateOf(row, stats.materials, feesOfBill(bill), user?.fullName ?? '')}
            >
              Print Cost Estimate
            </button>
          </p>
          <ChargesTable lines={chargeLines(row)} total={linesTotal(chargeLines(row))} />
          {row.billable === false && <p className="charges-waived">{noChargeLabel} — the customer pays nothing.</p>}
        </>
      )}
      <div className="complaint-narratives">
        <section className="complaint-note-card">
          <span>Description</span>
          <p>{String(row.description ?? '') || '—'}</p>
        </section>
        {!hideRemarks && (
          <>
            <section className="complaint-note-card is-site-action">
              <span>Site Visit Plan</span>
              <SiteVisitPlanView row={row} />
            </section>
            <section className="complaint-note-card is-remarks">
              <span>Investigation Findings</span>
              <p>{String(row.remarks ?? '') || 'No findings added yet.'}</p>
            </section>
          </>
        )}
      </div>
      {!hideRemarks && requiredMaterials(row).length > 0 && (
        <>
          <p className="detail-section-title">Required Materials (from the investigation)</p>
          <RequiredMaterialsView row={row} stock />
        </>
      )}
      <ImageGallery images={row.images} />
    </>
  );
}

/**
 * Inline "Issue Bill" form shown inside the incident View modal for commercial-department.
 * Pre-fills the incident ref and shows the estimated cost for reference.
 */
interface BillableUser {
  id: string;
  fullName: string;
  email: string;
  serialNumber?: string | null;
  isSenior?: boolean;
  seniorIdNumber?: string | null;
}

/**
 * Senior citizen discount at billing (Terms and Conditions). Shown only for a
 * customer registered as a senior; on by default, staff can turn it off when
 * the ID can't be verified. The backend computes the actual discount line.
 */
function SeniorDiscountField({
  customer,
  baseAmount,
  apply,
  onApply,
}: {
  customer?: BillableUser;
  baseAmount: number;
  apply: boolean;
  onApply: (apply: boolean) => void;
}) {
  if (customer?.isSenior !== true) return null;
  const discount = Math.round(baseAmount * SENIOR_DISCOUNT_RATE * 100) / 100;
  return (
    <div className="form-group senior-discount-box">
      <label className="senior-toggle">
        <input type="checkbox" checked={apply} onChange={(e) => onApply(e.target.checked)} />
        <span>Apply senior citizen discount ({SENIOR_DISCOUNT_PERCENT}%)</span>
      </label>
      <small style={{ color: 'var(--muted)', display: 'block', marginTop: 4 }}>
        Registered senior citizen{customer.seniorIdNumber ? ` — SC ID ${customer.seniorIdNumber}` : ''}. Check the ID when the customer pays.
      </small>
      {apply && baseAmount > 0 && (
        <dl className="senior-discount-sum">
          <div><dt>Price</dt><dd>{money(baseAmount)}</dd></div>
          <div><dt>Less senior discount</dt><dd>− {money(discount)}</dd></div>
          <div><dt>Amount due</dt><dd><strong>{money(baseAmount - discount)}</strong></dd></div>
        </dl>
      )}
    </div>
  );
}

function IssueBillInline({
  incident,
  onIssued,
}: {
  incident: EntityRow;
  onIssued: () => Promise<void>;
}) {
  const { notify } = useToast();
  const { stats } = useStats();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(
    Number(incident.estimated_cost ?? 0) > 0 ? String(incident.estimated_cost) : '',
  );
  // Itemized complaints bill the Technical Team's exact price (full payment).
  const itemized = chargeLines(incident).length > 0;
  // Commercial decides: bill the price, or no charge (covered by Maynilad).
  const [noCharge, setNoCharge] = useState(incidentCategory(incident.type).free === true);
  const category = incidentCategory(incident.type);
  const [dueDate, setDueDate] = useState('');
  const [description, setDescription] = useState(String(incident.description ?? ''));
  const [profiles, setProfiles] = useState<EntityRow[]>([]);
  const [profileIds, setProfileIds] = useState<string[]>([]);
  const [users, setUsers] = useState<BillableUser[]>([]);
  // null = follow the customer's senior status; true/false = staff override.
  const [seniorChoice, setSeniorChoice] = useState<boolean | null>(null);
  const [fees, setFees] = useState<CommercialFees>(noFees);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);

  // Check if a bill already exists for this incident.
  const alreadyBilled = stats.payments.some(
    (p) => String(p.incident_ref ?? '') === String(incident.ref_code ?? ''),
  );

  const load = async () => {
    setLoading(true);
    try {
      const [pms, userResp] = await Promise.all([
        resourceService.list('payment-methods'),
        api.get<{ data: BillableUser[] }>('/users'),
      ]);
      setProfiles(pms.filter((p) => !p.archived));
      setUsers(userResp.data);
    } catch {
      notify('Could not load payment options.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const openForm = () => { setOpen(true); void load(); };
  const toggleProfile = (id: string) =>
    setProfileIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);

  const customerName = String(incident.bill_to_customer_name ?? incident.reported_by ?? '');
  const customer = users.find((u) =>
    String(u.id) === String(incident.bill_to_customer_id ?? '') ||
    u.fullName.trim().toLowerCase() === customerName.trim().toLowerCase(),
  );
  const selectedProfiles = profiles.filter((p) => profileIds.includes(String(p.id)));
  const applySenior = customer?.isSenior === true && (seniorChoice ?? true);
  // The Total Amount Due = the Cost Breakdown's Grand Total: for itemized
  // complaints the price with 12% VAT on each cost line, plus the Application
  // Fee and Guarantee Deposit (no VAT on those). A price typed by hand is
  // billed as typed, without VAT.
  const baseAmount = itemized
    ? linesTotal(costBreakdownLines(chargeLines(incident), fees))
    : round2((Number(amount) || 0) + (Number(fees.application) || 0) + (Number(fees.guarantee) || 0));

  const submit = async () => {
    if (noCharge) {
      if (!window.confirm(`Mark ${String(incident.ref_code ?? 'this complaint')} as no charge? It will be Resolved with no bill.`)) return;
      setSaving(true);
      try {
        await resourceService.update('incidents', String(incident.id), { billable: false, status: 'resolved' });
        notify('Marked as no charge. Complaint resolved — no bill issued.');
        setOpen(false);
        await onIssued();
      } catch (cause) {
        notify(cause instanceof ApiError ? cause.message : 'Could not mark as no charge.', 'error');
      } finally { setSaving(false); }
      return;
    }
    if (!customer?.email) { notify('No registered email found for this customer.', 'error'); return; }
    if (isNewConnection(incident) && !(Number(fees.application) > 0)) { notify('Enter the Application Fee of this New Water Connection.', 'error'); return; }
    if (!(baseAmount > 0)) { notify('Enter the billing amount.', 'error'); return; }
    if (!dueDate) { notify('Set a due date.', 'error'); return; }
    if (selectedProfiles.length === 0) { notify('Select at least one payment profile.', 'error'); return; }

    setSaving(true);
    try {
      await resourceService.create('payments', {
        customer_id: customer.id,
        customer_name: customerName,
        customer_email: customer.email,
        customer_serial_number: customer.serialNumber ?? '',
        incident_ref: String(incident.ref_code ?? ''),
        job_order_ref: '',
        service_description: description,
        amount: Number(amount) || 0,
        application_fee: Number(fees.application) || 0,
        guarantee_fee: Number(fees.guarantee) || 0,
        senior_discount: applySenior,
        due_date: dueDate,
        payment_method: selectedProfiles.map((p) => String(p.payment_method)).join(' / '),
        account_name: selectedProfiles.map((p) => String(p.account_name)).join(' / '),
        account_number: selectedProfiles.map((p) => String(p.account_number || '')).filter(Boolean).join(' / '),
        payment_qr: selectedProfiles.flatMap((p) => Array.isArray(p.payment_qr) ? p.payment_qr as string[] : []),
      });
      // Advance incident to for_billing after bill is issued.
      await resourceService.update('incidents', String(incident.id), {
        status: 'for_billing',
      });
      notify('Bill issued. Incident moved to Billing.');
      setOpen(false);
      await onIssued();
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not issue the bill.', 'error');
    } finally { setSaving(false); }
  };

  if (alreadyBilled) {
    return (
      <p style={{ marginTop: 14, color: 'var(--muted)', fontSize: 13 }}>
        A bill has already been issued for this complaint.
      </p>
    );
  }

  return (
    <>
      <div style={{ marginTop: 18 }}>
        <ActionButton label="Bill Customer" icon="file-text" onClick={openForm} />
      </div>
      {open && (
        <Modal
          title={`Billing — ${incident.ref_code}`}
          open
          wide
          onClose={() => setOpen(false)}
          onSubmit={submit}
          submitText={noCharge ? 'Mark as No Charge' : 'Issue Bill'}
          submitting={saving}
        >
          {loading ? <p className="billing-helper">Loading payment options…</p> : (
            <>
              <div className="form-group">
                <label>Incident</label>
                <input value={`${incident.ref_code} — ${String(incident.description ?? '').slice(0, 60)}`} readOnly />
              </div>
              <div className="form-group">
                <label>Billing Owner</label>
                <input value={customerName} readOnly />
                {customer?.serialNumber && <small style={{ color: 'var(--muted)', display: 'block', marginTop: 4 }}>Serial: {customer.serialNumber}</small>}
                {customer?.email
                  ? <small style={{ color: 'var(--muted)', display: 'block', marginTop: 4 }}>{customer.email}</small>
                  : <small style={{ color: '#e25577', display: 'block', marginTop: 4 }}>No registered account email found.</small>}
              </div>
              <div className="form-group">
                <label>Charge</label>
                <div className="charge-choice" role="radiogroup" aria-label="Charge">
                  <label className={!noCharge ? 'is-active' : ''}>
                    <input type="radio" name={`charge-${String(incident.id)}`} checked={!noCharge} onChange={() => setNoCharge(false)} />
                    <span><strong>With charge</strong><small>Send the customer a Cost Breakdown and bill</small></span>
                  </label>
                  <label className={noCharge ? 'is-active' : ''}>
                    <input type="radio" name={`charge-${String(incident.id)}`} checked={noCharge} onChange={() => setNoCharge(true)} />
                    <span><strong>No charge</strong><small>Covered by Maynilad — resolved with no bill</small></span>
                  </label>
                </div>
                <small style={{ color: 'var(--muted)', display: 'block', marginTop: 6 }}>
                  {category.free === true
                    ? `${category.label} concerns are normally free.`
                    : category.free === false
                    ? `${category.label} is normally charged to the customer.`
                    : 'Leaks: free for public lines, charged for private lines.'}
                </small>
              </div>
              {!noCharge && (<>
              <div className="form-group">
                <label>Service Description</label>
                <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
              </div>
              <CostBreakdownFields
                incident={incident}
                serviceAmount={itemized ? 0 : Number(amount) || 0}
                serviceDescription={description}
                fees={fees}
                onFees={setFees}
              />
              <div className="form-grid">
                <div className="form-group">
                  <label>{itemized ? 'Total Amount Due' : 'Service Price'}</label>
                  <div className="peso-input">
                    <span>₱</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      readOnly={itemized}
                      value={itemized ? String(baseAmount) : amount}
                      onChange={(e) => { const v = e.target.value; if (/^\d*(\.\d{0,2})?$/.test(v)) setAmount(v); }}
                      onKeyDown={(e) => { if (['-', '+', 'e', 'E'].includes(e.key)) e.preventDefault(); }}
                      placeholder="0.00"
                    />
                  </div>
                </div>
                <div className="form-group">
                  <label>Due Date</label>
                  <input type="date" min={todayISO()} value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
                </div>
              </div>
              <SeniorDiscountField customer={customer} baseAmount={baseAmount} apply={applySenior} onApply={setSeniorChoice} />
              <div className="form-group">
                <label>Payment Profile {profileIds.length > 0 && <span className="profile-count-badge">{profileIds.length} selected</span>}</label>
                {profiles.length === 0
                  ? <small style={{ color: '#e25577' }}>No payment profiles saved. Add one via Payment Options.</small>
                  : (
                    <div className="profile-card-list">
                      {profiles.map((p) => {
                        const selected = profileIds.includes(String(p.id));
                        return (
                          <div
                            key={String(p.id)}
                            className={`selected-payment-profile profile-card-selectable${selected ? ' profile-card-active' : ''}`}
                            onClick={() => toggleProfile(String(p.id))}
                            role="checkbox"
                            aria-checked={selected}
                            tabIndex={0}
                            onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggleProfile(String(p.id)); } }}
                          >
                            {selected && <span className="profile-card-check" aria-hidden="true">✓</span>}
                            <div className="selected-payment-icon">
                              {Array.isArray(p.payment_qr) && p.payment_qr[0]
                                ? <img src={String(p.payment_qr[0])} alt="QR" />
                                : <span>₱</span>}
                            </div>
                            <div className="selected-payment-copy">
                              <small>{selected ? 'Selected — click to remove' : 'Click to select'}</small>
                              <strong>{String(p.name)}</strong>
                              <span>{String(p.payment_method)}</span>
                            </div>
                            <dl>
                              <div><dt>{paymentOptionLabels(p.payment_method).name}</dt><dd>{String(p.account_name)}</dd></div>
                              <div><dt>{paymentOptionLabels(p.payment_method).number}</dt><dd>{String(p.account_number || 'Not provided')}</dd></div>
                            </dl>
                          </div>
                        );
                      })}
                    </div>
                  )}
              </div>
              </>)}
            </>
          )}
        </Modal>
      )}
    </>
  );
}

/**
 * "View" action for incidents. Opens a detail modal; zone specialists can also
 * add/edit the remarks forwarded to the technical team directly inside it.
 */
/** The complainant's customer account, used to pre-fill the Investigation Form. */
function findComplainant(row: EntityRow, customers: BillingCustomerOption[]): BillingCustomerOption | undefined {
  const byId = (id: unknown) => (id ? customers.find((u) => u.id === String(id)) : undefined);
  const name = String(row.reported_by ?? '').trim().toLowerCase();
  return byId(row.reported_by_id)
    ?? (name ? customers.find((u) => u.fullName.trim().toLowerCase() === name) : undefined)
    ?? byId(row.bill_to_customer_id);
}

function printIncidentInvestigationForm(row: EntityRow, customers: BillingCustomerOption[], printedBy?: string): void {
  const customer = findComplainant(row, customers);
  printInvestigationForm({
    refCode: String(row.ref_code ?? ''),
    filedOn: dateShort(row.created_at),
    category: incidentCategory(row.type).label,
    concern: incidentTypeLabel(row.type),
    urgency: row.urgency ? titleCase(row.urgency) : '',
    description: String(row.description ?? ''),
    customerName: customer?.fullName ?? String(row.reported_by ?? ''),
    serialNumber: customer?.serialNumber ?? String(row.bill_to_serial_number ?? ''),
    address: String(row.location ?? ''),
    barangay: customer?.barangay ?? '',
    visitDate: row.site_visit_date ? `${dateShort(row.site_visit_date)} · ${String(row.site_visit_period ?? 'AM')}` : '',
  }, printedBy);
}

/** Where the Commercial Department's review of the findings stands. */
function FindingsReviewNote({ row, state }: { row: EntityRow; state: string }) {
  const by = String(row.findings_reviewed_by ?? '').trim();
  const on = row.findings_reviewed_at ? dateShort(row.findings_reviewed_at) : '';
  const reviewer = [by, on].filter(Boolean).join(' · ');
  if (state === 'approved') {
    return (
      <p className="findings-review-note is-approved" style={{ marginTop: 14, fontSize: 13 }}>
        <Icon name="check-circle" size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
        Findings approved by the Commercial Department{reviewer ? ` (${reviewer})` : ''}.
      </p>
    );
  }
  if (state === 'disapproved') {
    return (
      <section className="complaint-note-card is-disapproved" style={{ marginTop: 14 }}>
        <span>Findings Disapproved{reviewer ? ` · ${reviewer}` : ''}</span>
        <p>{String(row.findings_reason ?? '') || 'No reason given.'}</p>
      </section>
    );
  }
  return (
    <p className="findings-review-note" style={{ marginTop: 14, color: 'var(--muted)', fontSize: 13 }}>
      Findings are waiting for the Commercial Department's review.
    </p>
  );
}

function IncidentViewButton({
  c,
  canPlanSiteVisit = false,
  canEncodeFindings = false,
  canReviewFindings = false,
  canCreateJobOrder = false,
  showCustomerBilling = false,
  canEditUrgency = false,
  canEstimate = false,
  canIssueBill = false,
}: {
  c: RowActionCtx;
  /** Zone Specialist: plans the site visit, then encodes the findings, materials and billing owner. */
  canPlanSiteVisit?: boolean;
  /** Zone Specialist: encodes the investigation findings (sent to Commercial for review). */
  canEncodeFindings?: boolean;
  /** Commercial Department: double-checks the findings, then approves or disapproves them. */
  canReviewFindings?: boolean;
  canCreateJobOrder?: boolean;
  showCustomerBilling?: boolean;
  canEditUrgency?: boolean;
  canEstimate?: boolean;
  canIssueBill?: boolean;
}) {
  const gmPrint = useGmPrint();
  const { user } = useAuth();
  const { stats } = useStats();
  const { notify } = useToast();
  const [open, setOpen] = useState(false);
  const [showJobForm, setShowJobForm] = useState(false);
  const [remarks, setRemarks] = useState('');
  const [reqMaterials, setReqMaterials] = useState<SiteVisitMaterialDraft[]>([]);
  const [siteVisit, setSiteVisit] = useState<SiteVisitDraft>(emptySiteVisit);
  const [billToCustomerId, setBillToCustomerId] = useState('');
  const [customers, setCustomers] = useState<BillingCustomerOption[]>([]);
  const [customersLoading, setCustomersLoading] = useState(false);
  const [urgency, setUrgency] = useState('');
  const [chargeDrafts, setChargeDrafts] = useState<ChargeDraft[]>([]);
  const freeConcern = incidentCategory(c.row.type).free === true;
  const [saving, setSaving] = useState(false);
  const [disapproving, setDisapproving] = useState(false);
  const [disapproveReason, setDisapproveReason] = useState('');
  const urgencyEditable = canEditUrgency && !c.archived;
  // Technical team can enter estimate only when complaint is in_progress.
  const estimateEditable = canEstimate && !c.archived && c.row.status === 'in_progress';

  const hasRemarks = String(c.row.remarks ?? '').trim() !== '';
  const hasSavedSitePlan = String(c.row.site_action ?? '').trim() !== '';
  const underVerification = c.row.status === 'under_verification';
  // Commercial's review of the findings. Findings saved before the review step
  // existed have no status yet and count as waiting for review.
  const findingsReview = String(c.row.findings_status ?? '') || (hasRemarks ? 'pending' : '');
  // Zone Specialist: the Site Visit Plan is saved once, then locked.
  const sitePlanEditable = canPlanSiteVisit && !c.archived && !hasSavedSitePlan;
  // Zone Specialist: encodes the findings after the site visit, and can correct
  // them until the Commercial Department approves them.
  const findingsEditable = canEncodeFindings && !c.archived && hasSavedSitePlan && underVerification;
  const materialsEditable = findingsEditable;
  // Commercial: approves or disapproves findings that are waiting for review.
  const reviewable = canReviewFindings && !c.archived && underVerification && hasRemarks && findingsReview === 'pending';
  // The form is printed once Commercial has set the urgency (that assigns it to the ZS).
  const canPrintForm = (canPlanSiteVisit || canReviewFindings) && !c.archived && Boolean(c.row.urgency);
  // A job order already exists for this incident — no second one may be created.
  const linkedJobOrder = stats.jobOrders.find(
    (j) => String(j.incident_ref ?? '') === String(c.row.ref_code ?? ''),
  );
  const hasJobOrder = Boolean(linkedJobOrder);
  // Technical Team and GM can dispatch a job order once the complaint is Resolved
  // — no zone-specialist remark required for these roles.
  // For other roles, a remark must exist first.
  const remarksOk = canCreateJobOrder || hasRemarks;
  const canDispatch = canCreateJobOrder && !c.archived && remarksOk && c.row.status === 'resolved' && !hasJobOrder;

  const afterCreate = async () => {
    setShowJobForm(false);
    setOpen(false);
    await c.reload();
  };

  const openModal = () => {
    setRemarks(String(c.row.remarks ?? ''));
    setReqMaterials(requiredMaterialDrafts(c.row));
    setSiteVisit(emptySiteVisit());
    setBillToCustomerId(String(c.row.bill_to_customer_id ?? ''));
    setUrgency(String(c.row.urgency ?? ''));
    setChargeDrafts(chargeDraftsFrom(c.row));
    setDisapproving(false);
    setDisapproveReason('');
    setOpen(true);
    // Customer accounts: the Bill To picker and the form's serial no. / barangay.
    if (findingsEditable || canPrintForm) {
      setCustomersLoading(true);
      void api.get<{ data: BillingCustomerOption[] }>('/users/customers')
        .then(({ data }) => {
          setCustomers(data);
          if (findingsEditable && !c.row.bill_to_customer_id) {
            const complainant = findComplainant(c.row, isNewConnection(c.row) ? data : registeredCustomers(data));
            if (complainant) setBillToCustomerId(complainant.id);
          }
        })
        .catch((cause) => notify(cause instanceof ApiError ? cause.message : 'Could not load customer accounts.', 'error'))
        .finally(() => setCustomersLoading(false));
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      const patch: Record<string, unknown> = {};

      // Zone Specialist: persist and permanently lock the Site Visit Plan.
      if (sitePlanEditable) {
        const problem = siteVisitProblem(siteVisit);
        if (problem) {
          notify(problem, 'error');
          setSaving(false);
          return;
        }
        patch.site_action = siteVisitSummary(siteVisit, stats.materials);
        patch.site_visit_date = siteVisit.date;
        patch.site_visit_period = siteVisit.period;
        patch.site_visit_companions = siteVisit.companions;
        patch.site_visit_materials = siteVisit.materials.map((m) => ({ material_sku: m.sku, quantity: Number(m.quantity) }));
        patch.site_visit_notes = siteVisit.notes.trim();
      }

      if (urgencyEditable) {
        if (!URGENCY.includes(urgency)) {
          notify('Please select an urgency.', 'error');
          setSaving(false);
          return;
        }
        patch.urgency = urgency;
      }

      // Zone Specialist: encode the findings; saving sends them to Commercial for review.
      if (findingsEditable) {
        if (!remarks.trim()) {
          notify('Enter the investigation findings.', 'error');
          setSaving(false);
          return;
        }
        // Free concerns (water quality / supply) don't need a billing owner.
        if (!billToCustomerId && !freeConcern) {
          notify('Select the customer account that should receive the bill.', 'error');
          setSaving(false);
          return;
        }
        if (materialsEditable) {
          const problem = materialListProblem(reqMaterials);
          if (problem) {
            notify(problem, 'error');
            setSaving(false);
            return;
          }
          patch.required_materials = reqMaterials.map((m) => ({ material_sku: m.sku, quantity: Number(m.quantity) }));
        }
        patch.remarks = remarks.trim();
        if (billToCustomerId) patch.bill_to_customer_id = billToCustomerId;
      }

      // Technical team: price with breakdown → Priced.
      if (estimateEditable) {
        if (chargeDrafts.length === 0) {
          notify('Add at least one line to the price breakdown.', 'error');
          setSaving(false);
          return;
        }
        for (const d of chargeDrafts) {
          const qty = Number(d.quantity);
          const problem = d.kind === 'material'
            ? !d.sku ? 'Select a material for every material line.'
              : !Number.isInteger(qty) || qty <= 0 ? 'Enter a whole-number quantity for every material.' : ''
            : d.kind === 'labor'
              ? !d.description.trim() ? 'Enter the work description of every labor line.'
                : !(Number(d.unitPrice) > 0) ? `Enter the labor price for "${d.description.trim()}".` : ''
            : d.kind === 'nonstock'
              ? !d.description.trim() ? 'Name every non-stock item.'
                : !(qty > 0) ? `Enter a quantity for "${d.description.trim()}".`
                  : !(Number(d.unitPrice) > 0) ? `Enter the unit cost of "${d.description.trim()}".` : ''
            : !d.description.trim() ? 'Describe every fee line.'
              : !(Number(d.amount) > 0) ? `Enter an amount for "${d.description.trim()}".` : '';
          if (problem) {
            notify(problem, 'error');
            setSaving(false);
            return;
          }
        }
        patch.charges = chargeDrafts.map((d) => d.kind === 'material'
          ? { kind: 'material', section: d.section, material_sku: d.sku, quantity: Number(d.quantity) }
          : d.kind === 'labor'
            ? { kind: 'labor', section: d.section, description: d.description.trim(), quantity: 1, amount: Number(d.unitPrice) }
          : d.kind === 'nonstock'
            ? { kind: 'nonstock', section: d.section, description: d.description.trim(), quantity: Number(d.quantity), unit: d.unit.trim(), unit_price: Number(d.unitPrice) }
          : { kind: d.kind, section: d.section, description: d.description.trim(), amount: Number(d.amount) });
        patch.status = 'for_estimation';
      }

      if (Object.keys(patch).length > 0) await c.update(patch);
      setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  // Commercial: Approve (-> In Progress) or Disapprove with a reason (-> back to the ZS).
  const review = async (decision: 'approved' | 'disapproved') => {
    if (decision === 'disapproved' && !disapproveReason.trim()) {
      notify('Give the reason for disapproval so the Zone Specialist knows what to fix.', 'error');
      return;
    }
    setSaving(true);
    try {
      await c.update(decision === 'approved'
        ? { findings_status: 'approved' }
        : { findings_status: 'disapproved', findings_reason: disapproveReason.trim() });
      setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  // Show Save button if there are editable fields.
  const hasEdits = sitePlanEditable || findingsEditable || urgencyEditable || estimateEditable;
  const submitText = estimateEditable
    ? 'Submit Price'
    : sitePlanEditable
      ? 'Save Site Visit Plan'
      : findingsEditable
        ? findingsReview === 'disapproved' ? 'Resubmit Findings' : hasRemarks ? 'Update Findings' : 'Submit Findings'
        : 'Save Changes';

  return (
    <>
      <button className="btn-action" onClick={openModal} disabled={c.busy}>
        View
      </button>
      {open && (
        <Modal
          title={`Complaint ${c.row.ref_code}`}
          open
          {...gmPrint}
          wide
          onClose={() => setOpen(false)}
          onSubmit={hasEdits ? save : undefined}
          submitText={submitText}
          submitting={saving}
        >
          <IncidentDetail row={c.row} hideRemarks={sitePlanEditable || findingsEditable} />
          {canPrintForm && (
            <div className="investigation-form-print" style={{ marginTop: 18 }}>
              <ActionButton
                label="Print Investigation Form"
                icon="printer"
                variant="secondary"
                onClick={() => printIncidentInvestigationForm(c.row, customers, user?.fullName)}
              />
              <p style={{ marginTop: 8, color: 'var(--muted)', fontSize: 13 }}>
                {canPlanSiteVisit
                  ? 'Bring this to the complainant: write the findings and required materials on it and have the registered customer sign. Then encode the findings below.'
                  : 'Filled in and signed on site. Use it to double-check the findings the Zone Specialist encoded.'}
              </p>
            </div>
          )}
          {!showCustomerBilling && hasRemarks && findingsReview && (
            <FindingsReviewNote row={c.row} state={findingsReview} />
          )}
          {canReviewFindings && !c.archived && underVerification && !hasRemarks && (
            <p style={{ marginTop: 14, color: 'var(--muted)', fontSize: 13 }}>
              {hasSavedSitePlan
                ? 'Waiting for the Zone Specialist to encode the investigation findings.'
                : 'Waiting for the Zone Specialist to plan the site visit.'}
            </p>
          )}
          {reviewable && (
            <div className="findings-review" style={{ marginTop: 18 }}>
              <p className="detail-section-title">Review the Findings</p>
              <p style={{ marginTop: 0, color: 'var(--muted)', fontSize: 13 }}>
                Check that the Zone Specialist's findings, required materials and billing owner are complete.
              </p>
              {disapproving ? (
                <>
                  <div className="form-group" style={{ marginTop: 12, marginBottom: 12 }}>
                    <label>Reason for Disapproval</label>
                    <textarea
                      value={disapproveReason}
                      onChange={(e) => setDisapproveReason(e.target.value)}
                      placeholder="What is missing or wrong? e.g. No meter reading; the gate valve is not in the required materials"
                      autoFocus
                    />
                  </div>
                  <div className="btn-row">
                    <button className="btn-danger" disabled={saving} onClick={() => void review('disapproved')}>
                      <Icon name="x-circle" size={16} style={{ marginRight: 8 }} />
                      Send Back to Zone Specialist
                    </button>
                    <button className="btn-secondary" disabled={saving} onClick={() => setDisapproving(false)}>Cancel</button>
                  </div>
                </>
              ) : (
                <div className="btn-row" style={{ marginTop: 12 }}>
                  <button className="btn-primary" disabled={saving} onClick={() => void review('approved')}>
                    <Icon name="check-circle" size={16} style={{ marginRight: 8 }} />
                    Approve
                  </button>
                  <button className="btn-danger" disabled={saving} onClick={() => setDisapproving(true)}>
                    <Icon name="x-circle" size={16} style={{ marginRight: 8 }} />
                    Disapprove
                  </button>
                </div>
              )}
            </div>
          )}
          {showCustomerBilling && linkedJobOrder && (
            <>
              <p className="detail-section-title job-order-section-title">Job Order Details</p>
              <dl className="detail-list complaint-detail-grid job-order-detail-grid">
                <DetailRow label="Reference">{String(linkedJobOrder.ref_code ?? '')}</DetailRow>
                <DetailRow label="Job Title">{String(linkedJobOrder.title ?? '—')}</DetailRow>
                <DetailRow label="Status">{jobStatusLabel(linkedJobOrder.status)}</DetailRow>
                <DetailRow label="Team">{String(linkedJobOrder.team_name || titleCase(linkedJobOrder.team) || '—')}</DetailRow>
                <DetailRow label="Team Leader">{String(linkedJobOrder.team_leader ?? '—')}</DetailRow>
                <DetailRow label="Team Members">
                  {Array.isArray(linkedJobOrder.team_members)
                    ? (linkedJobOrder.team_members as string[]).join(', ') || '—'
                    : String(linkedJobOrder.assigned_to ?? '—')}
                </DetailRow>
                <DetailRow label="Scheduled Date">{jobScheduleText(linkedJobOrder)}</DetailRow>
              </dl>
              <div className="complaint-narratives job-order-narratives">
                <section className="complaint-note-card is-job-scope">
                  <span>Scope of Work</span>
                  <p>{String(linkedJobOrder.scope ?? '') || 'No scope of work provided yet.'}</p>
                </section>
              </div>
            </>
          )}
          {showCustomerBilling && !linkedJobOrder && c.row.status !== 'under_verification' && c.row.status !== 'resolved' && (
            <p style={{ marginTop: 14, color: 'var(--muted)', fontSize: 13 }}>
              No work order has been dispatched for this complaint yet.
            </p>
          )}
          {urgencyEditable && (
            <div className="form-group" style={{ marginTop: 18, marginBottom: 0 }}>
              <label>Urgency</label>
              <select
                value={urgency}
                onChange={(e) => setUrgency(e.target.value)}
                required
              >
                <option value="" disabled>Select an urgency</option>
                {URGENCY.map((u) => (
                  <option key={u} value={u}>{titleCase(u)}</option>
                ))}
              </select>
            </div>
          )}
          {sitePlanEditable && (
            <div className="form-group" style={{ marginTop: 18, marginBottom: 0 }}>
              <label>Site Visit Plan</label>
              <SiteVisitPlanEditor value={siteVisit} onChange={setSiteVisit} />
            </div>
          )}
          {findingsEditable && (
            <>
              <div className="form-group" style={{ marginTop: 18, marginBottom: 0 }}>
                <label>Site Visit Plan</label>
                <div className="locked-site-plan"><SiteVisitPlanView row={c.row} /></div>
              </div>
                <div className="form-group bill-to-reveal" style={{ marginTop: 18, marginBottom: 0 }}>
                  <label>Findings <span className="address-optional">(reviewed by the Commercial Department)</span></label>
                  <textarea
                    value={remarks}
                    onChange={(e) => setRemarks(e.target.value)}
                    placeholder="What did you verify on site? e.g. Leak on the customer's 1/2-inch line beside the meter"
                  />
                </div>
                <div className="form-group bill-to-reveal" style={{ marginTop: 18, marginBottom: 0 }}>
                  <label>
                    Required Materials <span className="address-optional">(carried to the Technical Team, Job Order and MRF)</span>
                  </label>
                  {materialsEditable ? (
                    <RequiredMaterialsEditor value={reqMaterials} onChange={setReqMaterials} siteVisit={siteVisitMaterials(c.row)} />
                  ) : (
                    <div className="locked-site-plan"><RequiredMaterialsView row={c.row} /></div>
                  )}
                </div>
                <div className="form-group bill-to-reveal" style={{ marginTop: 18, marginBottom: 0 }}>
                  <label>Bill To{freeConcern && <span className="address-optional"> (optional — this concern is normally free)</span>}</label>
                  <BillToCustomerSelect
                    customers={isNewConnection(c.row) ? customers : registeredCustomers(customers)}
                    value={billToCustomerId}
                    loading={customersLoading}
                    onChange={setBillToCustomerId}
                  />
                  {isNewConnection(c.row) && (
                    <small style={{ color: 'var(--muted)', display: 'block', marginTop: 6 }}>
                      New Water Connection: the applicant may not have a CAN yet. It is generated once they pay the Application Fee.
                    </small>
                  )}
                </div>
            </>
          )}
          {/* Technical Team: itemized charges — only while the complaint is Ongoing */}
          {estimateEditable && (
            <ChargesEditor
              drafts={chargeDrafts}
              onDrafts={setChargeDrafts}
              prefilled={chargeLines(c.row).length === 0 && requiredMaterials(c.row).length > 0}
            />
          )}
          {canEstimate && !estimateEditable && !c.archived && (
            <p style={{ marginTop: 14, color: 'var(--muted)', fontSize: 13 }}>
              {Number(c.row.estimated_cost ?? 0) > 0
                ? `Price of ${money(c.row.estimated_cost)} has been submitted.`
                : 'The price can be entered once the complaint is Ongoing.'}
            </p>
          )}
          {/* Commercial Department: Issue Bill button for for_estimation incidents */}
          {canIssueBill && c.row.status === 'for_estimation' && (
            <IssueBillInline incident={c.row} onIssued={async () => { setOpen(false); await c.reload(); }} />
          )}
          {canIssueBill && c.row.status !== 'for_estimation' && c.row.status !== 'for_billing' && c.row.status !== 'resolved' && (
            <p style={{ marginTop: 14, color: 'var(--muted)', fontSize: 13 }}>
              Billing opens once the Technical Team submits the price.
            </p>
          )}
          {canDispatch && (
            <div style={{ marginTop: 18 }}>
              <ActionButton label="Create Job Order" icon="clipboard-list" onClick={() => setShowJobForm(true)} />
            </div>
          )}
          {canCreateJobOrder && !canDispatch && !reviewable && (
            <p style={{ marginTop: 16, color: 'var(--muted)', fontSize: 13 }}>
              {hasJobOrder
                ? 'A job order has already been created for this complaint.'
                : 'A job order can be created once the complaint status is set to "Resolved".'}
            </p>
          )}
        </Modal>
      )}
      {showJobForm && (
        <JobOrderForm incident={c.row} onClose={() => setShowJobForm(false)} onCreated={afterCreate} />
      )}
    </>
  );
}

export function IncidentsModule({ filter, mine = false, title }: ModuleProps & { mine?: boolean; title?: string }) {
  const { user } = useAuth();
  const role = user!.role;
  const canWrite = WRITE.incidents.includes(role);
  const manage = !mine && role !== 'customer';
  // Urgency assessment belongs exclusively to the Commercial Department.
  const canManageUrgency = role === 'commercial-department';
  const { stats } = useStats();
  // No CAN yet: the customer can only apply for (and see) a New connection (#1).
  const applicant = mine && isApplicantCustomer(user);

  const columns: ModuleColumn[] = [
    { header: 'Ref', cell: (r) => ({ text: String(r.ref_code), strong: true }) },
    { header: 'Category', cell: (r) => ({ text: incidentCategory(r.type).label, swatch: incidentCategory(r.type).color }) },
    { header: 'Concern', cell: (r) => incidentTypeLabel(r.type) },
    {
      // Staff see the Technical Team's price; a customer sees what they were billed.
      header: 'Price',
      cell: (r) => {
        if (r.billable === false) return { text: 'No charge', status: 'paid' };
        if (Number(r.estimated_cost ?? 0) > 0) return money(r.estimated_cost);
        const bill = role === 'customer' ? billOfIncident(stats.payments, r) : undefined;
        return bill ? money(bill.amount) : '—';
      },
    },
    { header: 'Description', cell: (r) => String(r.description ?? '') },
    { header: 'Location', cell: (r) => String(r.location ?? '—') },
    { header: 'Urgency', cell: (r) => r.urgency ? badgeCell(titleCase(r.urgency), String(r.urgency) as BadgeTone) : { text: '—' } },
    { header: 'Status', cell: (r) => ({ ...statusCell(r.status), text: incidentStatusLabel(r.status) }) },
    { header: 'Date Filed', cell: (r) => dateTimeText(r.created_at) },
  ];

  const fields: ModuleField[] = [
    applicant
      ? {
          name: 'type', label: 'Concern', kind: 'select',
          optionList: INCIDENT_TYPE_OPTIONS.filter((option) => option.value === NEW_CONNECTION_TYPE),
          default: NEW_CONNECTION_TYPE,
          hint: 'New accounts can only apply for a New connection. Other concerns open once you are a registered customer with a CAN.',
        }
      : { name: 'type', label: 'Concern', kind: 'select', optionList: INCIDENT_TYPE_OPTIONS, default: 'odor-water', hint: 'Pick the closest concern — it sets the complaint category.' },
    { name: 'description', label: 'Description', kind: 'textarea', placeholder: 'Describe the concern…' },
    { name: 'location', label: 'Location', kind: 'address', default: user!.barangay ?? '', required: true, hint: 'Purok / street is free text; pick the barangay and municipality from the list.' },
    ...(canManageUrgency ? [{
      name: 'urgency',
      label: 'Urgency',
      kind: 'select' as const,
      options: URGENCY,
      default: 'medium',
    }] : []),
    { name: 'images', label: 'Photos (required)', kind: 'images', maxFiles: 5, required: true },
    // Reporter is always the signed-in account — read-only, never editable.
    {
      name: 'reported_by',
      label: 'Reported By',
      default: user!.fullName,
      readOnly: true,
      hint: `${user!.fullName} · ${roleLabel(role)} (auto-filled from your account)`,
    },
  ];

  const actions = canWrite
    ? (c: RowActionCtx) => {
        const customerIsReporter =
          role !== 'customer' ||
          String(c.row.reported_by_id ?? '') === user!.id ||
          (!c.row.reported_by_id && String(c.row.reported_by ?? '').trim().toLowerCase() === user!.fullName.trim().toLowerCase());
        return <>
          {manage && !c.archived && !['zone-specialist', 'technical-team'].includes(role) && (
            <StatusSelect value={String(c.row.status)} options={INCIDENT_STATUS} disabled={c.busy} onChange={(s) => c.update({ status: s })} />
          )}
          <div className="btn-row">
            {(manage || role === 'customer') && (
              <IncidentViewButton
                c={c}
                canPlanSiteVisit={role === 'zone-specialist'}
                canEncodeFindings={role === 'zone-specialist'}
                canReviewFindings={role === 'commercial-department'}
                canCreateJobOrder={['general-manager', 'commercial-department'].includes(role)}
                canEditUrgency={canManageUrgency}
                showCustomerBilling={role === 'customer'}
                canEstimate={role === 'technical-team'}
                canIssueBill={role === 'commercial-department'}
              />
            )}
            {customerIsReporter && <EditBtn c={c} />}
            {customerIsReporter && <ArchiveBtn c={c} />}
          </div>
        </>
      }
    : undefined;

  return (
    <LiveModule
      entity="incidents"
      title={applicant ? 'My New Connection Application' : title ?? (mine ? 'My Complaints & Inquiries' : 'Incident Management')}
      createLabel={applicant ? 'Apply for New Connection' : 'File Complaint'}
      columns={columns}
      tableClassName="incidents-table"
      fields={fields}
      canWrite={canWrite}
      filter={filter}
      rowFilter={
        role === 'zone-specialist'
          ? (r) => r.urgency != null && String(r.urgency).trim() !== ''
          : role === 'customer' && mine
            ? (r) =>
                (!applicant || String(r.type ?? '') === NEW_CONNECTION_TYPE) && (
                  String(r.reported_by_id ?? '') === user!.id ||
                  String(r.reported_by ?? '').trim().toLowerCase() === user!.fullName.trim().toLowerCase() ||
                  String(r.bill_to_customer_id ?? '') === user!.id
                )
            : undefined
      }
      mineField={mine && role !== 'customer' ? 'reported_by' : undefined}
      mineValue={mine ? user!.fullName : undefined}
      actions={actions}
      quickFilters={(rows) => INCIDENT_CATEGORIES
        .map((category) => ({
          id: `category:${category.id}`,
          label: category.label,
          color: category.color,
          hint: String(rows.filter((row) => incidentCategory(row.type).id === category.id).length),
          matches: (row: EntityRow) => incidentCategory(row.type).id === category.id,
        }))
        .filter((item) => item.hint !== '0')}
      metrics={
        manage
          ? (rows) => [
              metric('i1', 'Total Incidents', String(rows.length), 'message-square', 'customers'),
              metric('i2', 'Open', count(rows, (r) => r.status !== 'resolved'), 'clock', 'revenue'),
              metric('i3', 'High Urgency', count(rows, (r) => r.urgency === 'high'), 'alert-triangle', 'profit'),
              metric('i4', 'Resolved', count(rows, (r) => r.status === 'resolved'), 'check-circle', 'invoices'),
            ]
          : undefined
      }
    />
  );
}

/* -------------------------------------------------------------- Job Orders */
const JOB_STATUS = [
  { value: 'pending', label: 'Pending Assignment' },
  { value: 'in_progress', label: 'Ongoing' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
];
/** Each job order status gets its own colour in the table. */
const JOB_STATUS_TONE: Record<string, StatusTone> = {
  pending: 'pending',
  in_progress: 'info',
  completed: 'paid',
  cancelled: 'overdue',
};
const jobIsOpen = (row: EntityRow) => !['completed', 'cancelled'].includes(String(row.status ?? ''));
/** Whole days from today to a YYYY-MM-DD date (negative = past). */
const daysFromToday = (date: string): number =>
  Math.round((Date.parse(`${date}T00:00:00`) - Date.parse(`${localTodayISO()}T00:00:00`)) / 86_400_000);
const inDaysText = (days: number) => (days === 1 ? 'Tomorrow' : `In ${days} days`);

/** Schedule column: the date as a coloured pill, the time slot under it. */
function jobScheduleCell(row: EntityRow): TableCell {
  const date = String(row.scheduled_date ?? '').slice(0, 10);
  if (!date) return { text: 'Not scheduled', status: 'muted' };
  const start = String(row.scheduled_start_time ?? '').slice(0, 5);
  const end = String(row.scheduled_end_time ?? '').slice(0, 5);
  const slot = `${String(row.schedule_period ?? 'AM')}${start && end ? ` · ${start}–${end}` : ''}`;
  if (!jobIsOpen(row)) return { text: dateShort(date), status: 'muted', sub: slot };
  const days = daysFromToday(date);
  if (days === 0) return { text: dateShort(date), status: 'pending', sub: `Today · ${slot}` };
  if (days > 0) return { text: dateShort(date), status: 'info', sub: `${slot} · ${inDaysText(days)}` };
  return { text: dateShort(date), status: 'muted', sub: slot };
}

/** Target column: green when done, red when overdue, amber due today, blue upcoming. */
function jobTargetCell(row: EntityRow): TableCell {
  const target = jobTarget(row);
  if (!target.date) return { text: 'Not set', status: 'muted' };
  const text = dateShort(target.date);
  const status = String(row.status ?? '');
  if (status === 'completed') return { text, status: 'paid', sub: 'Job completed' };
  if (status === 'cancelled') return { text, status: 'muted', sub: 'Cancelled' };
  if (target.overdue) {
    const late = -daysFromToday(target.date);
    return { text, status: 'overdue', sub: `Overdue by ${late} day${late === 1 ? '' : 's'}` };
  }
  if (target.dueToday) return { text, status: 'pending', sub: 'Due today' };
  return { text, status: 'info', sub: inDaysText(daysFromToday(target.date)) };
}

const ASSIGNED_TEAM_STATUS = JOB_STATUS.filter((status) => ['in_progress', 'completed', 'cancelled'].includes(status.value));
const jobStatusLabel = (value: unknown): string =>
  JOB_STATUS.find((status) => status.value === String(value ?? ''))?.label ?? titleCase(value);

/** Full job-order detail incl. the linked complaint + zone-specialist remarks. */
function JobOrderDetail({ row }: { row: EntityRow }) {
  const { stats } = useStats();
  const incident = stats.incidents.find((i) => String(i.ref_code) === String(row.incident_ref));
  return (
    <>
      <p className="detail-section-title">Job Order Details</p>
      <dl className="detail-list complaint-detail-grid job-order-detail-grid">
        <DetailRow label="Reference">{String(row.ref_code ?? '')}</DetailRow>
        <DetailRow label="Title">{String(row.title ?? '')}</DetailRow>
        <DetailRow label="Status">{jobStatusLabel(row.status)}</DetailRow>
        <DetailRow label="Team">{titleCase(row.team)}</DetailRow>
        <DetailRow label="Team Name">{String(row.team_name ?? '')}</DetailRow>
        <DetailRow label="Team Leader">{String(row.team_leader ?? '')}</DetailRow>
        <DetailRow label="Team Members">
          {Array.isArray(row.team_members) ? (row.team_members as string[]).join(', ') : String(row.assigned_to ?? '')}
        </DetailRow>
        <DetailRow label="Scheduled">{jobScheduleText(row)}</DetailRow>
        <DetailRow label="Target Completion">
          {(() => {
            const target = jobTarget(row);
            if (!target.date) return '— Not set';
            return target.overdue || target.dueToday
              ? <span className={`status ${target.overdue ? 'overdue' : 'pending'}`}>{target.text}</span>
              : target.text;
          })()}
        </DetailRow>
        <DetailRow label="Linked Complaint">{String(row.incident_ref ?? '')}</DetailRow>
        {String(row.status) === 'completed' && (
          <DetailRow label="Registered Asset">
            {row.asset_tag
              ? String(row.asset_tag)
              : row.no_asset_reason
              ? `None: ${String(row.no_asset_reason)}`
              : '— Not recorded'}
          </DetailRow>
        )}
      </dl>
      <div className="complaint-narratives job-order-narratives">
        <section className="complaint-note-card is-job-scope">
          <span>Scope of Work</span>
          <p>{String(row.scope ?? '') || 'No scope of work provided yet.'}</p>
        </section>
      </div>

      {incident ? (
        <>
          <p className="detail-section-title job-order-section-title">Linked Complaint Details</p>
          <dl className="detail-list complaint-detail-grid">
            <DetailRow label="Reference">{String(incident.ref_code ?? '')}</DetailRow>
            <DetailRow label="Type">{titleCase(incident.type)}</DetailRow>
            <DetailRow label="Urgency">{titleCase(incident.urgency)}</DetailRow>
            <DetailRow label="Location">{String(incident.location ?? '')}</DetailRow>
            <DetailRow label="Complainant">{String(incident.reported_by ?? '')}</DetailRow>
            <DetailRow label="Billing Owner">
              {String(incident.bill_to_customer_name ?? incident.reported_by ?? '')}
              {incident.bill_to_serial_number ? ` (${String(incident.bill_to_serial_number)})` : ''}
            </DetailRow>
          </dl>
          <div className="complaint-narratives">
            <section className="complaint-note-card">
              <span>Description</span>
              <p>{String(incident.description ?? '') || '—'}</p>
            </section>
            <section className="complaint-note-card is-site-action">
              <span>Site Visit Plan</span>
              <SiteVisitPlanView row={incident} />
            </section>
            <section className="complaint-note-card is-remarks">
              <span>Investigation Findings</span>
              <p>{String(incident.remarks ?? '') || 'No findings added yet.'}</p>
            </section>
          </div>
          <p className="detail-section-title">Required Materials (from the investigation)</p>
          <RequiredMaterialsView row={incident} stock />
          <ImageGallery images={incident.images} />
        </>
      ) : row.incident_ref ? (
        <p style={{ color: 'var(--muted)', fontSize: 13 }}>Linked complaint {String(row.incident_ref)} not found.</p>
      ) : null}

      <MaterialAccountingView row={row} />
      <JobOrderMaterialCost row={row} />
    </>
  );
}

interface JobMaterialCost {
  total: number;
  released_total: number;
  returned_total: number;
  billed: number | null;
  mrf_refs: string[];
  items: { material_sku: string; material_name: string; quantity: number; unit: string; amount: number; batches: BatchSlice[] }[];
}

/**
 * What the materials used on this job order actually cost (FIFO): released
 * through its MRFs, minus usable leftovers returned to stock, each priced by
 * the batch it came out of — next to what the customer was billed for them.
 */
function JobOrderMaterialCost({ row }: { row: EntityRow }) {
  const cost = row.material_cost as JobMaterialCost | undefined;
  if (!cost) return null; // customers don't see internal costs
  const diff = cost.billed === null ? null : Math.round((cost.billed - cost.total) * 100) / 100;
  return (
    <>
      <p className="detail-section-title">Materials Cost (FIFO)</p>
      {cost.items.length === 0 ? (
        <p style={{ color: 'var(--muted)', fontSize: 13 }}>
          No materials have been taken out of stock for this job order yet. The cost appears once its MRF is approved.
        </p>
      ) : (
        <>
          <div className="mrf-items-table-wrap">
            <table className="mrf-items-table">
              <thead>
                <tr>
                  <th>Material</th>
                  <th className="num">Used</th>
                  <th>From batches</th>
                  <th className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {cost.items.map((item) => (
                  <tr key={item.material_sku}>
                    <td>{item.material_name}<small>{item.material_sku}</small></td>
                    <td className="num">{item.quantity} {item.unit}</td>
                    <td>
                      {item.batches.length
                        ? item.batches.map((b) => `#${b.batch_no} × ${b.quantity} @ ${money(b.unit_price)}`).join(' + ')
                        : '—'}
                    </td>
                    <td className="num">{money(item.amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th colSpan={3}>Actual materials cost</th>
                  <th className="num">{money(cost.total)}</th>
                </tr>
              </tfoot>
            </table>
          </div>
          <dl className="detail-list complaint-detail-grid job-cost-grid">
            <DetailRow label="Released (MRF)">
              {money(cost.released_total)}{cost.mrf_refs.length ? ` · ${cost.mrf_refs.join(', ')}` : ''}
            </DetailRow>
            <DetailRow label="Returned to stock">{cost.returned_total > 0 ? `− ${money(cost.returned_total)}` : money(0)}</DetailRow>
            {cost.billed !== null && <DetailRow label="Billed for materials">{money(cost.billed)}</DetailRow>}
            {diff !== null && (
              <DetailRow label="Difference">
                <span style={{ color: diff < 0 ? 'var(--bad)' : diff > 0 ? 'var(--good)' : undefined, fontWeight: 700 }}>
                  {diff === 0 ? 'Matches the bill' : diff > 0 ? `${money(diff)} over cost` : `${money(-diff)} under cost`}
                </span>
              </DetailRow>
            )}
          </dl>
        </>
      )}
    </>
  );
}

type ReturnQuality = 'good' | 'fair' | 'damaged';

/* ---- Self-disposed / replaced materials (no MRF/SKU link) ---- */
interface SelfDisposeRow {
  key: string;
  name: string;
  quantity: string;
  unit: string;
  condition: ReturnQuality;
  remarks: string;
}

const newSelfDisposeRow = (): SelfDisposeRow => ({
  key: Math.random().toString(36).slice(2),
  name: '',
  quantity: '',
  unit: '',
  condition: 'damaged',
  remarks: '',
});

interface ReturnRow {
  id: string;
  /** An MRF that released this SKU — the audit entry is filed against it. */
  mrfId: string;
  sku: string;
  name: string;
  released: number;
  alreadyLogged: number;   // total qty already logged (returned + discarded) in previous submissions
  remaining: number;       // released - alreadyLogged — the true max for this submission
  unit: string;
  returnQty: string;
  quality: ReturnQuality;
  isUsable: boolean;
  /** Team leader's note on a Not in Good Condition item (goes to Waste Management). */
  remarks: string;
}

/**
 * Modal for logging leftover materials after a completed job order.
 * - Fetches released MRF rows fresh from the API (never stale).
 * - Only shows items linked to an inventory SKU (custom/unnamed materials excluded).
 * - Qty is hard-capped to the released amount on every keystroke.
 * - Writes one audit-log entry per item on submit.
 * - Usable items are added back to inventory; items Not in Good Condition go to
 *   Waste Management for the Inventory Officer to dispose (GM verifies).
 */
function MaterialReturnModal({
  jobOrderRef,
  onClose,
  onDone,
}: {
  jobOrderRef: string;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const { notify } = useToast();
  const { stats } = useStats();
  // What the team leader recorded as used at completion: only the rest is a leftover.
  const jobOrder = stats.jobOrders.find((j) => String(j.ref_code ?? '').trim().toUpperCase() === jobOrderRef.trim().toUpperCase());
  const usedKey = JSON.stringify(jobOrder?.used_materials ?? []);

  const [rows, setRows] = useState<ReturnRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [selfDisposeRows, setSelfDisposeRows] = useState<SelfDisposeRow[]>([]);
  const [showSelfDispose, setShowSelfDispose] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([
      resourceService.list('material-requests'),
      resourceService.list('materials'),
      resourceService.list('audit-logs'),
    ])
      .then(([mrfs, materials, auditLogs]) => {
        if (!alive) return;
        const ref = jobOrderRef.trim().toUpperCase();

        // Sum previously logged qty per SKU for this job order
        const loggedQtyBySku: Record<string, number> = {};
        auditLogs
          .filter((l) => l.action === 'leftover_log' || l.entity === 'materials')
          .forEach((l) => {
            const d = (l.details ?? {}) as Record<string, unknown>;
            const loggedJobRef = String(d.job_order_ref ?? d.returned_from_job_order ?? '').trim().toUpperCase();
            if (loggedJobRef !== ref) return;
            const sku = String(d.material_sku ?? d.sku ?? '').trim();
            if (!sku) return;
            loggedQtyBySku[sku] = (loggedQtyBySku[sku] ?? 0) + Number(d.qty_leftover ?? d.returned_quantity ?? 0);
          });

        // Every released inventory-linked item on this job order's MRFs, summed per SKU.
        const releasedBySku = new Map<string, { mrfId: string; name: string; unit: string; released: number }>();
        mrfs
          .filter((r) =>
            String(r.job_order_ref ?? '').trim().toUpperCase() === ref &&
            String(r.status ?? '') === 'released' &&
            isMrfRow(r),
          )
          .forEach((r) => {
            mrfItems(r).forEach((item) => {
              const sku = item.material_sku;
              if (!sku || !materials.some((m) => String(m.sku ?? '').trim() === sku)) return;
              const entry = releasedBySku.get(sku);
              if (entry) entry.released += item.quantity;
              else releasedBySku.set(sku, { mrfId: String(r.id), name: item.material_name, unit: item.unit, released: item.quantity });
            });
          });

        setRows([...releasedBySku].map(([sku, entry]) => {
          const mat = materials.find((m) => String(m.sku ?? '').trim() === sku);
          const alreadyLogged = loggedQtyBySku[sku] ?? 0;
          const used = usedQtyOf(jobOrder, sku) ?? 0;
          return {
            id: sku,
            mrfId: entry.mrfId,
            sku,
            name: entry.name || String(mat?.name ?? sku),
            released: entry.released,
            alreadyLogged,
            remaining: Math.max(0, entry.released - used - alreadyLogged),
            unit: entry.unit || String(mat?.unit ?? 'units'),
            returnQty: '',
            quality: 'good' as ReturnQuality,
            isUsable: true,
            remarks: '',
          };
        }));
      })
      .catch(() => alive && notify('Could not load released materials.', 'error'))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [jobOrderRef, usedKey]);

  const setRow = <K extends keyof ReturnRow>(id: string, field: K, value: ReturnRow[K]) =>
    setRows((prev) => prev.map((r) => r.id === id ? { ...r, [field]: value } : r));

  const handleQtyChange = (id: string, raw: string) => {
    const row = rows.find((r) => r.id === id);
    if (!row) return;
    const parsed = parseFloat(raw);
    if (!Number.isNaN(parsed) && parsed > row.remaining) {
      setRow(id, 'returnQty', String(row.remaining));
    } else {
      setRow(id, 'returnQty', raw);
    }
  };

  const setQuality = (id: string, quality: ReturnQuality) =>
    setRows((prev) => prev.map((r) =>
      r.id === id ? { ...r, quality, isUsable: quality !== 'damaged' } : r,
    ));

  // Not in Good Condition can't be rated "Good" — default it to Damaged.
  const setUsable = (id: string, isUsable: boolean) =>
    setRows((prev) => prev.map((r) =>
      r.id === id ? { ...r, isUsable, quality: !isUsable && r.quality === 'good' ? 'damaged' : r.quality } : r,
    ));

  const save = async () => {
    const active = rows.filter((r) => Number(r.returnQty) > 0);
    const activeSelf = selfDisposeRows.filter((r) => r.name.trim() || Number(r.quantity) > 0);

    if (active.length === 0 && activeSelf.length === 0) {
      notify('Enter an unused quantity for at least one item, or add a replaced/disposed material.', 'error');
      return;
    }
    // Guard: never log more than the remaining (released − already logged) per item
    const overLimitItem = active.find((r) => Number(r.returnQty) > r.remaining);
    if (overLimitItem) {
      notify(`Qty for "${overLimitItem.name}" exceeds the remaining ${overLimitItem.remaining} ${overLimitItem.unit}.`, 'error');
      return;
    }
    for (const r of activeSelf) {
      if (!r.name.trim()) { notify('Enter the material name for every replaced/disposed item.', 'error'); return; }
      if (!(Number(r.quantity) > 0)) { notify(`Enter a valid quantity for "${r.name.trim()}".`, 'error'); return; }
    }

    setSaving(true);
    try {
      const allMaterials = await resourceService.list('materials');

      for (const item of active) {
        const qty = Number(item.returnQty);

        // Restock inventory only for usable items.
        // The backend automatically writes a materials/update audit log entry
        // (action:'update', movement_type:'stock_in') when we update the quantity,
        // so we must NOT also write a leftover_log for usable items — that would
        // produce a duplicate row in Inventory History.
        if (item.isUsable) {
          const mat = allMaterials.find((m) => String(m.sku ?? '').trim() === item.sku);
          if (mat) {
            // Returned stock goes back into the FIFO batch it was released from.
            await resourceService.update('materials', String(mat.id), { return_job_order_ref: jobOrderRef, return_quantity: qty });
          } else {
            notify(`${item.sku} not found — skipped restocking.`, 'error');
          }
          // No leftover_log here — the backend's automatic stock_in audit covers it.
        } else {
          // Not in Good Condition → Waste Management. The backend also files the
          // leftover_log, so Inventory History and "Already Logged" stay correct.
          await resourceService.create('waste-disposals', {
            job_order_ref: jobOrderRef,
            mrf_id: item.mrfId,
            material_sku: item.sku,
            material_name: item.name,
            quantity: qty,
            unit: item.unit,
            condition: item.quality,
            remarks: item.remarks.trim(),
          });
        }
      }

      const restocked = active.filter((r) => r.isUsable).length;
      const forDisposal = active.filter((r) => !r.isUsable).length;
      const parts: string[] = [];
      if (restocked > 0) parts.push(`${restocked} item(s) returned to inventory`);
      if (forDisposal > 0) parts.push(`${forDisposal} item(s) sent to the Inventory Officer for disposal`);

      // Self-disposed / replaced items (no MRF link)
      for (const item of activeSelf) {
        await resourceService.create('waste-disposals', {
          job_order_ref: jobOrderRef,
          material_name: item.name.trim(),
          material_sku: '',
          quantity: Number(item.quantity),
          unit: item.unit.trim(),
          condition: item.condition,
          remarks: item.remarks.trim(),
        });
      }
      if (activeSelf.length > 0) parts.push(`${activeSelf.length} replaced/disposed item(s) logged`);

      notify(parts.join(', ') + '.');

      await onDone();
      onClose();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not submit the unused materials log.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const qualityOptions: { value: ReturnQuality; label: string; cls: string }[] = [
    { value: 'good',    label: 'Good',    cls: 'is-good' },
    { value: 'fair',    label: 'Fair',    cls: 'is-fair' },
    { value: 'damaged', label: 'Damaged', cls: 'is-damaged' },
  ];

  return (
    <Modal
      title="Log Unused Materials"
      open
      wide
      onClose={onClose}
      onSubmit={rows.length > 0 ? save : undefined}
      submitText="Submit Unused Materials"
      submitting={saving}
    >
      <p style={{ margin: '0 0 20px', color: 'var(--muted)', fontSize: 13, lineHeight: 1.6 }}>
        Rate the condition of each unused item. <strong>Usable</strong> items will be restocked.
        Items <strong>Not in Good Condition</strong> go to the Inventory Officer for disposal.
      </p>

      {loading ? (
        <p style={{ color: 'var(--muted)', padding: '8px 0' }}>Loading released materials…</p>
      ) : rows.length === 0 ? (
        <div className="return-empty-state">
          <p>No inventory materials were released for <strong>{jobOrderRef}</strong>.</p>
          <small>Only MRF items with an inventory SKU that have been released appear here.</small>
        </div>
      ) : (
        <div className="return-materials-list">
          {rows.map((r) => {
            const qty = Number(r.returnQty);
            const hasQty = qty > 0;
            const overLimit = qty > r.remaining;
            const fullyLogged = r.remaining === 0;
            return (
              <div
                key={r.id}
                className={`return-material-card${hasQty && !overLimit ? (r.isUsable ? ' is-restock' : ' is-discard') : ''}${fullyLogged ? ' is-fully-logged' : ''}`}
              >
                {/* Header */}
                <div className="return-card-header">
                  <div className="return-card-identity">
                    <span className="combobox-sku">{r.sku}</span>
                    <span className="return-card-name">{r.name}</span>
                  </div>
                  <div className="return-card-badges">
                    <span className="return-card-badge">
                      Released: <strong>{r.released} {r.unit}</strong>
                    </span>
                    {r.alreadyLogged > 0 && (
                      <span className="return-card-badge is-logged">
                        Already Logged: <strong>{r.alreadyLogged} {r.unit}</strong>
                      </span>
                    )}
                    <span className={`return-card-badge${r.remaining === 0 ? ' is-zero' : ' is-remaining'}`}>
                      Remaining: <strong>{r.remaining} {r.unit}</strong>
                    </span>
                  </div>
                </div>

                {/* Body */}
                <div className="return-card-body">

                  {/* Qty Unused */}
                  <div className="return-qty-row">
                    <label>Qty Unused</label>
                    <div className={`return-qty-input-wrap${overLimit ? ' is-over' : ''}`}>
                      <input
                        type="number"
                        min="0"
                        max={r.remaining}
                        step="any"
                        placeholder="0"
                        disabled={fullyLogged}
                        value={r.returnQty}
                        onChange={(e) => handleQtyChange(r.id, e.target.value)}
                      />
                      <span className="return-qty-unit">{r.unit}</span>
                    </div>
                    {fullyLogged
                      ? <span className="return-qty-hint is-done">All previously logged</span>
                      : overLimit
                      ? <span className="return-qty-error">Cannot exceed {r.remaining} {r.unit}</span>
                      : <span className="return-qty-hint">Max: {r.remaining} {r.unit}</span>
                    }
                  </div>

                  {/* Condition + Return to Inventory */}
                  <div className="return-toggles-row">
                    <div className="return-toggle-group">
                      <label>Condition</label>
                      <div className="return-quality-toggle">
                        {qualityOptions.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            className={`return-quality-btn${r.quality === opt.value ? ` ${opt.cls}` : ''}`}
                            onClick={() => setQuality(r.id, opt.value)}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="return-toggle-group">
                      <label>Where does it go?</label>
                      <div className="return-usable-toggle">
                        <button
                          type="button"
                          className={`return-usable-btn${r.isUsable ? ' is-yes' : ''}`}
                          onClick={() => setUsable(r.id, true)}
                        >
                          ✓ Back to Inventory
                        </button>
                        <button
                          type="button"
                          className={`return-usable-btn${!r.isUsable ? ' is-no' : ''}`}
                          onClick={() => setUsable(r.id, false)}
                        >
                          ✕ Not in Good Condition
                        </button>
                      </div>
                    </div>
                  </div>

                  {!r.isUsable && (
                    <div className="return-qty-row return-remarks-row">
                      <label>Remarks</label>
                      <input
                        type="text"
                        maxLength={500}
                        placeholder="What is wrong with it? e.g. cracked, bent, rusted"
                        value={r.remarks}
                        onChange={(e) => setRow(r.id, 'remarks', e.target.value)}
                      />
                    </div>
                  )}

                  {/* Outcome strip */}
                  {hasQty && !overLimit && (
                    <div className={`return-card-outcome${r.isUsable ? ' is-restock' : ' is-discard'}`}>
                      {r.isUsable
                        ? `✓ ${qty} ${r.unit} of "${r.name}" (${r.quality}) will be returned to inventory`
                        : `✕ ${qty} ${r.unit} of "${r.name}" (${r.quality}) is Not in Good Condition and goes to the Inventory Officer for disposal`}
                    </div>
                  )}

                </div>
              </div>
            );
          })}
        </div>
      )}
      {/* ── Replaced / Disposed materials (no MRF link) ── */}
      <div className="self-dispose-section">
        <button
          type="button"
          className="self-dispose-toggle"
          onClick={() => {
            setShowSelfDispose((v) => !v);
            if (!showSelfDispose && selfDisposeRows.length === 0) setSelfDisposeRows([newSelfDisposeRow()]);
          }}
        >
          {showSelfDispose ? '▾' : '▸'} Log Replaced / Disposed Materials
          <span className="address-optional"> (materials you removed that weren't from MRF stock)</span>
        </button>
        {showSelfDispose && (
          <div className="self-dispose-inline">
            <div className="self-dispose-list" style={{ marginTop: 10 }}>
              {selfDisposeRows.map((r, idx) => (
                <div className="self-dispose-card" key={r.key}>
                  <div className="self-dispose-card-head">
                    <span className="self-dispose-num">Item {idx + 1}</span>
                    {selfDisposeRows.length > 1 && (
                      <button type="button" className="mrf-item-remove" aria-label="Remove"
                        onClick={() => setSelfDisposeRows((prev) => prev.filter((x) => x.key !== r.key))}>✕</button>
                    )}
                  </div>
                  <div className="self-dispose-fields">
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label>Material Name</label>
                      <input value={r.name} placeholder="e.g. Gate valve 2in, PVC coupling"
                        onChange={(e) => setSelfDisposeRows((prev) => prev.map((x) => x.key === r.key ? { ...x, name: e.target.value } : x))} />
                    </div>
                    <div className="self-dispose-qty-row">
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label>Quantity</label>
                        <input type="number" min="0.01" step="any" placeholder="0" value={r.quantity}
                          onChange={(e) => setSelfDisposeRows((prev) => prev.map((x) => x.key === r.key ? { ...x, quantity: e.target.value } : x))} />
                      </div>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label>Unit <span className="address-optional">(optional)</span></label>
                        <input placeholder="pcs / m / kg" maxLength={12} value={r.unit}
                          onChange={(e) => setSelfDisposeRows((prev) => prev.map((x) => x.key === r.key ? { ...x, unit: e.target.value } : x))} />
                      </div>
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label>Condition</label>
                      <div className="return-quality-toggle">
                        {qualityOptions.map((opt) => (
                          <button key={opt.value} type="button"
                            className={`return-quality-btn${r.condition === opt.value ? ` ${opt.cls}` : ''}`}
                            onClick={() => setSelfDisposeRows((prev) => prev.map((x) => x.key === r.key ? { ...x, condition: opt.value } : x))}>
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label>Remarks <span className="address-optional">(optional)</span></label>
                      <input placeholder="e.g. corroded, broken on removal" maxLength={500} value={r.remarks}
                        onChange={(e) => setSelfDisposeRows((prev) => prev.map((x) => x.key === r.key ? { ...x, remarks: e.target.value } : x))} />
                    </div>
                  </div>
                </div>
              ))}
            </div>
            <button type="button" className="btn-action mrf-item-add" style={{ marginTop: 8 }}
              onClick={() => setSelfDisposeRows((prev) => [...prev, newSelfDisposeRow()])}>
              + Add another material
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}
/**
 * Leftover materials that are Not in Good Condition. The team leader reports
 * them on Log Unused Materials → the Inventory Officer disposes them with photo proof
 * → the General Manager verifies the disposal from the photos (or rejects it,
 * sending it back to the officer).
 */
const WASTE_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  pending_disposal: { label: 'Pending Disposal', tone: 'pending' },
  disposed: { label: 'For GM Verification', tone: 'pending' },
  verified: { label: 'Verified', tone: 'paid' },
  rejected: { label: 'Rejected — Redo', tone: 'overdue' },
};
const wasteStatusLabel = (v: unknown) => WASTE_STATUS[String(v ?? '')]?.label ?? titleCase(v);
const DISPOSAL_METHODS = [
  'Sold to junk shop / scrap buyer',
  'Sent to recycling facility',
  'Brought to the municipal disposal site',
  'Hauled away by a licensed waste hauler',
  'Kept in the warehouse scrap area',
  'Other',
];

function WasteDetail({ row }: { row: EntityRow }) {
  const status = String(row.status ?? '');
  const photos = Array.isArray(row.disposal_images) ? row.disposal_images : [];
  return (
    <>
      <p className="detail-section-title">Reported by the Team Leader</p>
      <dl className="detail-list">
        <DetailRow label="Waste Ref">{String(row.ref_code ?? '')}</DetailRow>
        <DetailRow label="Status">{wasteStatusLabel(status)}</DetailRow>
        <DetailRow label="Material">{`${String(row.material_name ?? '')}${row.material_sku ? ` (${String(row.material_sku)})` : ''}`}</DetailRow>
        <DetailRow label="Quantity">{`${Number(row.quantity ?? 0)} ${String(row.unit ?? '')}`.trim()}</DetailRow>
        <DetailRow label="Condition">{`Not in Good Condition · ${titleCase(row.condition)}`}</DetailRow>
        <DetailRow label="Job Order">{String(row.job_order_ref ?? '')}</DetailRow>
        <DetailRow label="Reported By">{`${String(row.reported_by ?? '—')}${row.reported_by_role ? ` · ${roleLabel(row.reported_by_role)}` : ''}`}</DetailRow>
        <DetailRow label="Reported On">{dateTimeText(row.created_at)}</DetailRow>
        {Boolean(row.remarks) && <DetailRow label="Remarks">{String(row.remarks)}</DetailRow>}
      </dl>

      {(status !== 'pending_disposal' || photos.length > 0) && Boolean(row.disposed_by) && (
        <>
          <p className="detail-section-title">Disposal by the Inventory Officer</p>
          <dl className="detail-list">
            <DetailRow label="Method">{String(row.disposal_method ?? '')}</DetailRow>
            <DetailRow label="Location">{String(row.disposal_location ?? '')}</DetailRow>
            <DetailRow label="Disposed By">{String(row.disposed_by ?? '')}</DetailRow>
            <DetailRow label="Disposed On">{dateTimeText(row.disposed_at)}</DetailRow>
            {Boolean(row.disposal_notes) && <DetailRow label="Notes">{String(row.disposal_notes)}</DetailRow>}
          </dl>
          <ImageGallery images={photos} />
        </>
      )}

      {Boolean(row.verified_by) && (
        <>
          <p className="detail-section-title">General Manager's Review</p>
          <dl className="detail-list">
            <DetailRow label="Decision">{status === 'rejected' ? 'Rejected' : 'Verified'}</DetailRow>
            <DetailRow label="Reviewed By">{String(row.verified_by ?? '')}</DetailRow>
            <DetailRow label="Reviewed On">{dateTimeText(row.verified_at)}</DetailRow>
            {Boolean(row.verification_notes) && <DetailRow label="Notes">{String(row.verification_notes)}</DetailRow>}
          </dl>
        </>
      )}
    </>
  );
}

/** Inventory Officer: record how and where the item was disposed, with photo proof. */
function DisposeWasteAction({ c }: { c: RowActionCtx }) {
  const { notify } = useToast();
  const { reload: reloadStats } = useStats();
  const [open, setOpen] = useState(false);
  const [method, setMethod] = useState(DISPOSAL_METHODS[0]);
  const [otherMethod, setOtherMethod] = useState('');
  const [location, setLocation] = useState('');
  const [photos, setPhotos] = useState<string[]>([]);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const isRejected = c.row.status === 'rejected';

  const start = () => {
    const previous = String(c.row.disposal_method ?? '');
    const known = DISPOSAL_METHODS.includes(previous);
    setMethod(previous ? (known ? previous : 'Other') : DISPOSAL_METHODS[0]);
    setOtherMethod(previous && !known ? previous : '');
    setLocation(String(c.row.disposal_location ?? ''));
    setPhotos([]);
    setNotes(String(c.row.disposal_notes ?? ''));
    setOpen(true);
  };

  const save = async () => {
    const finalMethod = method === 'Other' ? otherMethod.trim() : method;
    if (!finalMethod) return notify('Type the disposal method for "Other".', 'error');
    if (!location.trim()) return notify('Enter where the material was disposed.', 'error');
    if (photos.length === 0) return notify('Attach at least one photo as proof of disposal.', 'error');
    setSaving(true);
    try {
      await resourceService.update('waste-disposals', c.row.id, {
        status: 'disposed',
        disposal_method: finalMethod,
        disposal_location: location.trim(),
        disposal_images: photos,
        disposal_notes: notes.trim(),
      });
      await Promise.all([c.reload(), reloadStats()]);
      notify('Disposal recorded. It is now waiting for the General Manager to verify.');
      setOpen(false);
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not record the disposal.', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button className="btn-action" type="button" onClick={start} disabled={c.busy}>
        {isRejected ? 'Redo Disposal' : 'Dispose'}
      </button>
      {open && (
        <Modal
          title={`${isRejected ? 'Redo Disposal' : 'Dispose'} — ${String(c.row.ref_code ?? '')}`}
          open
          wide
          onClose={() => setOpen(false)}
          onSubmit={save}
          submitText="Submit for GM Verification"
          submitting={saving}
        >
          {isRejected && (
            <div className="billing-rejected-banner" role="alert">
              <div className="billing-rejected-icon">✕</div>
              <div>
                <strong>The General Manager rejected the last disposal</strong>
                <p>{String(c.row.verification_notes || 'Redo the disposal and attach clearer photos.')}</p>
              </div>
            </div>
          )}
          <div className="billing-amount-card" style={{ marginBottom: 20 }}>
            <span>Not in Good Condition</span>
            <strong>{`${Number(c.row.quantity ?? 0)} ${String(c.row.unit ?? '')}`.trim()} · {String(c.row.material_name ?? '')}</strong>
            <small>
              {String(c.row.material_sku ?? '')} · {String(c.row.job_order_ref ?? '')} · Reported by {String(c.row.reported_by ?? '—')}
              {c.row.remarks ? ` · "${String(c.row.remarks)}"` : ''}
            </small>
          </div>
          <div className="form-grid">
            <div className="form-group">
              <label>Disposal Method</label>
              <select value={method} onChange={(e) => setMethod(e.target.value)}>
                {DISPOSAL_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
              {method === 'Other' && (
                <input
                  className="disposal-other-input"
                  value={otherMethod}
                  maxLength={80}
                  autoFocus
                  onChange={(e) => setOtherMethod(e.target.value)}
                  placeholder="Type the disposal method (required)"
                  aria-label="Other disposal method"
                />
              )}
            </div>
            <div className="form-group">
              <label>Disposal Location</label>
              <input value={location} maxLength={200} onChange={(e) => setLocation(e.target.value)} placeholder="e.g. Boac Municipal MRF, Brgy. Tabi" />
            </div>
          </div>
          <div className="form-group">
            <label>Photo Proof of Disposal (required)</label>
            <ImageUpload value={photos} onChange={setPhotos} maxFiles={5} />
          </div>
          <div className="form-group">
            <label>Notes (optional)</label>
            <textarea value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Cut into pieces before hauling, receipt no. 1234" />
          </div>
        </Modal>
      )}
    </>
  );
}

/** General Manager: check the disposal photos, then verify or reject. */
function VerifyWasteAction({ c }: { c: RowActionCtx }) {
  const { notify } = useToast();
  const { reload: reloadStats } = useStats();
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  const decide = async (status: 'verified' | 'rejected') => {
    if (status === 'rejected' && !notes.trim()) {
      return notify('Enter a reason so the Inventory Officer knows what to fix.', 'error');
    }
    setSaving(true);
    try {
      await resourceService.update('waste-disposals', c.row.id, { status, verification_notes: notes.trim() });
      await Promise.all([c.reload(), reloadStats()]);
      notify(status === 'verified' ? 'Disposal verified.' : 'Disposal rejected and sent back to the Inventory Officer.');
      setOpen(false);
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not save your review.', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button className="btn-action" type="button" onClick={() => { setNotes(''); setOpen(true); }} disabled={c.busy}>
        Verify
      </button>
      {open && (
        <Modal title={`Verify Disposal — ${String(c.row.ref_code ?? '')}`} open wide onClose={() => setOpen(false)} closeText="Close">
          <WasteDetail row={c.row} />
          <div className="payment-review-controls">
            <div className="form-group">
              <label>Notes / Rejection Reason</label>
              <textarea value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} placeholder="Required when rejecting, e.g. the photo does not show the disposal site" />
            </div>
            <div className="payment-review-actions">
              <button className="btn-secondary payment-reject" type="button" disabled={saving} onClick={() => void decide('rejected')}>Reject</button>
              <button className="btn-primary" type="button" disabled={saving} onClick={() => void decide('verified')}>Verify Disposal</button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

export function WasteManagementModule({ filter }: ModuleProps) {
  const { user } = useAuth();
  const role = user!.role;
  const isGM = role === 'general-manager';
  const canDispose = role === 'inventory-officer' || isGM;

  const columns: ModuleColumn[] = [
    { header: 'Ref', cell: (r) => ({ text: String(r.ref_code ?? '—'), strong: true }) },
    { header: 'Material', cell: (r) => `${String(r.material_name ?? '')}${r.material_sku ? ` · ${String(r.material_sku)}` : ''}` },
    { header: 'Qty', cell: (r) => `${Number(r.quantity ?? 0)} ${String(r.unit ?? '')}`.trim() },
    { header: 'Condition', cell: (r) => ({ text: titleCase(r.condition), badge: (r.condition === 'damaged' ? 'high' : 'medium') as BadgeTone }) },
    { header: 'Job Order', cell: (r) => String(r.job_order_ref ?? '—') },
    { header: 'Reported By', cell: (r) => String(r.reported_by ?? '—') },
    { header: 'Status', cell: (r) => ({ text: wasteStatusLabel(r.status), status: WASTE_STATUS[String(r.status)]?.tone ?? 'pending' }) },
  ];

  return (
    <LiveModule
      entity="waste-disposals"
      title="Waste Management"
      columns={columns}
      tableClassName="waste-table"
      canWrite={isGM}
      filter={filter}
      metrics={(rows) => [
        metric('w1', 'Pending Disposal', count(rows, (r) => r.status === 'pending_disposal' || r.status === 'rejected'), 'trash-2', 'profit'),
        metric('w2', 'For GM Verification', count(rows, (r) => r.status === 'disposed'), 'eye', 'revenue'),
        metric('w3', 'Verified', count(rows, (r) => r.status === 'verified'), 'shield-check', 'invoices'),
        metric('w4', 'Total Reported', String(rows.length), 'package-x', 'customers'),
      ]}
      quickFilters={(rows) => Object.entries(WASTE_STATUS)
        .map(([status, s]) => ({
          id: `status:${status}`,
          label: s.label,
          hint: String(rows.filter((r) => r.status === status).length),
          matches: (r: EntityRow) => r.status === status,
        }))
        .filter((item) => item.hint !== '0')}
      actions={(c) => {
        const status = String(c.row.status ?? '');
        return (
          <div className="btn-row">
            <ViewAction title={`Waste ${String(c.row.ref_code ?? '')}`} wide>
              <WasteDetail row={c.row} />
            </ViewAction>
            {!c.archived && canDispose && (status === 'pending_disposal' || status === 'rejected') && <DisposeWasteAction c={c} />}
            {!c.archived && isGM && status === 'disposed' && <VerifyWasteAction c={c} />}
            {isGM && <ArchiveBtn c={c} />}
          </div>
        );
      }}
    />
  );
}

/** Status badge colour for a material request status. */
function mrfStatusTone(status: unknown): string {
  const s = String(status ?? '').toLowerCase();
  if (s === 'released') return 'mrf-status--released';
  if (s === 'approved') return 'mrf-status--approved';
  if (s === 'verified') return 'mrf-status--verified';
  if (s === 'rejected') return 'mrf-status--rejected';
  return 'mrf-status--pending';
}

/**
 * "View" action for a job order — clean read-only detail modal.
 * No materials section here; that lives in JobOrderMaterialsButton.
 */
function JobOrderViewButton({ row }: { row: EntityRow }) {
  const gmPrint = useGmPrint();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn-action" onClick={() => setOpen(true)}>
        View
      </button>
      {open && (
        <Modal title={`Job Order ${row.ref_code}`} open wide onClose={() => setOpen(false)} closeText="Close" {...gmPrint}>
          <JobOrderDetail row={row} />
        </Modal>
      )}
    </>
  );
}

/**
 * Dedicated "Materials" action button — visible only to the team leader of a
 * specific job order (and GM). Opens a focused modal that shows:
 *   1. A live list of all material requests filed for this job order
 *   2. A "Request Materials" button (active job orders only)
 *   3. A "Log Unused Materials" button (completed job orders only)
 */
function JobOrderMaterialsButton({ row, onReload }: { row: EntityRow; onReload: () => Promise<void> }) {
  const gmPrint = useGmPrint();
  const { user } = useAuth();
  const role = user!.role;
  const isGM = role === 'general-manager';
  const isLeader = String(row.team_leader ?? '').toLowerCase() === user!.fullName.toLowerCase();
  const canRequest = isGM
    ? WRITE['material-requests'].includes(role)
    : WRITE['material-requests'].includes(role) && isLeader;
  const isActive = ['pending', 'in_progress'].includes(String(row.status));
  const isCompleted = String(row.status) === 'completed';
  const canReturn = isCompleted && (isGM || isLeader);

  const [open, setOpen] = useState(false);
  const [reqOpen, setReqOpen] = useState(false);
  const [returnOpen, setReturnOpen] = useState(false);
  const [mrfs, setMrfs] = useState<EntityRow[]>([]);
  const [mrfsLoading, setMrfsLoading] = useState(false);

  const loadMrfs = async () => {
    setMrfsLoading(true);
    try {
      const all = await resourceService.list('material-requests');
      const ref = String(row.ref_code ?? '').trim().toUpperCase();
      setMrfs(all.filter((r) => String(r.job_order_ref ?? '').trim().toUpperCase() === ref));
    } catch {
      // non-fatal — list stays empty
    } finally {
      setMrfsLoading(false);
    }
  };

  const openModal = () => {
    setOpen(true);
    void loadMrfs();
  };

  const afterRequest = async () => {
    await onReload();
    void loadMrfs();
  };
  const requestedMrf = activeMrfFor(mrfs, row.ref_code);

  return (
    <>
      <button className="btn-action btn-materials" onClick={openModal}>
        Materials
      </button>
      {open && (
        <Modal
          title={`Materials — ${row.ref_code}`}
          open
          {...gmPrint}
          wide
          onClose={() => setOpen(false)}
          closeText="Close"
        >
          {/* Job order identity strip */}
          <div className="jo-mrf-modal-header">
            <div className="jo-mrf-modal-title-block">
              <span className="jo-mrf-modal-ref">{String(row.ref_code ?? '')}</span>
              <span className="jo-mrf-modal-joname">{String(row.title ?? '')}</span>
            </div>
            <span className={`jo-mrf-modal-status status-pill--${String(row.status ?? '').replace(/_/g, '-')}`}>
              {jobStatusLabel(row.status)}
            </span>
          </div>

          {/* Materials list */}
          <p className="detail-section-title" style={{ marginTop: 20 }}>Materials Requested</p>
          {mrfsLoading ? (
            <p className="jo-mrf-loading">Loading materials…</p>
          ) : mrfs.length === 0 ? (
            <p className="jo-mrf-empty">No material requests filed for this job order yet.</p>
          ) : (
            <div className="jo-mrf-list">
              {mrfs.map((mrf) => {
                const rt = String(mrf.request_type ?? 'mrf').toLowerCase();
                const typeLabel = rt === 'general' ? 'General' : rt === 'purchase' ? 'Purchase' : 'MRF';
                return (
                  <div className="jo-mrf-row" key={String(mrf.id)}>
                    <div className="jo-mrf-ref">
                      <span className="jo-mrf-ref-code">{String(mrf.ref_code ?? '—')}</span>
                      <span className="jo-mrf-type-badge">{typeLabel}</span>
                    </div>
                    <div className="jo-mrf-info">
                      {mrfItems(mrf).map((item, i) => (
                        <span className="jo-mrf-name" key={`${item.material_sku}-${i}`}>
                          {item.material_name} × {item.quantity}{item.unit ? ` ${item.unit}` : ''}
                          {item.material_sku && <span className="jo-mrf-sku">{item.material_sku}</span>}
                        </span>
                      ))}
                    </div>
                    <div className="jo-mrf-qty">
                      {mrfItems(mrf).length} item{mrfItems(mrf).length === 1 ? '' : 's'}
                    </div>
                    <div className="jo-mrf-requester">
                      {String(mrf.requested_by ?? '—')}
                    </div>
                    <span className={`jo-mrf-status ${mrfStatusTone(mrf.status)}`}>
                      {requestStatusLabel(mrf)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* Actions — one material request per job order */}
          {canRequest && isActive && !mrfsLoading && (
            requestedMrf ? (
              <p className="mrf-once-note">
                Materials have already been requested for this job order ({String(requestedMrf.ref_code ?? 'MRF')}).
                Only one material request is allowed per job order.
              </p>
            ) : (
              <div className="jo-mrf-actions">
                <p className="mrf-once-note">You can request materials only once for this job order. Include everything the job needs.</p>
                <ActionButton label="Request Materials" icon="hammer" onClick={() => setReqOpen(true)} />
              </div>
            )
          )}
          {canReturn && (
            <div style={{ marginTop: 12 }}>
              <ActionButton label="Log Unused Materials" icon="package" onClick={() => setReturnOpen(true)} />
            </div>
          )}
        </Modal>
      )}
      {reqOpen && (
        <RequestForm
          lockedJobOrderRef={String(row.ref_code)}
          onClose={() => setReqOpen(false)}
          onCreated={afterRequest}
        />
      )}
      {returnOpen && (
        <MaterialReturnModal
          jobOrderRef={String(row.ref_code)}
          onClose={() => setReturnOpen(false)}
          onDone={onReload}
        />
      )}
    </>
  );
}

export function JobOrdersModule({ filter, readOnly = false, title }: ModuleProps & { readOnly?: boolean; title?: string }) {
  const { user } = useAuth();
  const role = user!.role;
  const canWrite = !readOnly && WRITE['job-orders'].includes(role);
  const isGM = role === 'general-manager';
  const isTechTeam = role === 'technical-team';
  const isCommercial = role === 'commercial-department';
  const isContractor = role === 'contractor';
  const isInhouseTeam = role === 'inhouse-team';
  // Contractors and in-house team members only see job orders assigned to them.
  // Technical-team and managers see everything.
  const me = user!.fullName.toLowerCase();
  const rowFilter =
    isContractor || isInhouseTeam
      ? (r: EntityRow) => {
          const members = Array.isArray(r.team_members)
            ? (r.team_members as string[]).map((s) => String(s).toLowerCase())
            : [];
          const assigned = String(r.assigned_to ?? '').toLowerCase();
          return members.includes(me) || assigned.includes(me);
        }
      : undefined;

  const columns: ModuleColumn[] = [
    { header: 'Ref', cell: (r) => ({ text: String(r.ref_code), strong: true }) },
    { header: 'Title', cell: (r) => String(r.title ?? '') },
    { header: 'Team', cell: (r) => String(r.team_name || titleCase(r.team) || '—') },
    { header: 'Assigned To', cell: (r) => String(r.assigned_to ?? '—') },
    { header: 'Schedule', cell: jobScheduleCell },
    { header: 'Target', cell: jobTargetCell },
    { header: 'Status', cell: (r) => ({ text: jobStatusLabel(r.status), status: JOB_STATUS_TONE[String(r.status)] ?? 'muted' }) },
  ];

  const fields: ModuleField[] = [
    { name: 'title', label: 'Title', placeholder: 'e.g. Repair main line leak' },
    { name: 'incident_ref', label: 'Linked Incident Ref', placeholder: 'INC-XXXX (optional)' },
    { name: 'scope', label: 'Scope of Work', kind: 'textarea' },
    { name: 'team', label: 'Team', kind: 'select', optionList: [{ value: 'in-house', label: 'In-house Team' }, { value: 'contractor', label: 'Contractor' }] },
    { name: 'assigned_to', label: 'Assigned To', placeholder: 'Crew or contractor name' },
    { name: 'scheduled_date', label: 'Scheduled Date', kind: 'date' },
    { name: 'schedule_period', label: 'Time Slot', kind: 'select', optionList: [{ value: 'AM', label: 'AM' }, { value: 'PM', label: 'PM' }] },
    { name: 'scheduled_start_time', label: 'Start Time', kind: 'time' },
    { name: 'scheduled_end_time', label: 'End Time', kind: 'time' },
    { name: 'status', label: 'Status', kind: 'select', optionList: JOB_STATUS },
  ];

  // View button: full detail for all roles.
  const viewAction = (c: RowActionCtx) => <JobOrderViewButton row={c.row} />;
  // Materials button: visible only to the team leader of a row (and GM).
  const materialsAction = (c: RowActionCtx) => <JobOrderMaterialsButton row={c.row} onReload={c.reload} />;
  const isLeaderOf = (c: RowActionCtx) =>
    String(c.row.team_leader ?? '').toLowerCase() === me;

  /** Technical Team assigns pending work orders; assigned crew leaders own later status updates. */
  const techTeamActions = (c: RowActionCtx) => {
    return (
      <div className="btn-row">
        {viewAction(c)}
        {isLeaderOf(c) && materialsAction(c)}
        {!c.archived && String(c.row.status) === 'pending' && <AssignJobOrderButton c={c} />}
      </div>
    );
  };

  /**
   * Contractor / In-house team: if the logged-in user is the team leader of this
   * specific job order they can update the status; otherwise view only.
   */
  const contractorActions = (c: RowActionCtx) => {
    const isLeaderOfRow = isLeaderOf(c);
    return (
      <>
        {/* Completing goes through "Complete Job" (asset registration), so the select only offers Cancel. */}
        {!c.archived && isLeaderOfRow && String(c.row.status) === 'in_progress' && (
          <StatusSelect
            value={String(c.row.status)}
            options={ASSIGNED_TEAM_STATUS.filter((s) => s.value !== 'completed')}
            disabled={c.busy}
            onChange={(s) => c.update({ status: s })}
          />
        )}
        <div className="btn-row">
          {viewAction(c)}
          {isLeaderOfRow && <CompleteJobOrderButton c={c} />}
          {isLeaderOfRow && materialsAction(c)}
        </div>
      </>
    );
  };

  return (
    <LiveModule
      entity="job-orders"
      title={title ?? 'Job Order Management'}
      createLabel="Create Job Order"
      columns={columns}
      tableClassName="job-orders-table"
      fields={fields}
      canWrite={canWrite}
      filter={filter}
      rowFilter={rowFilter}
      actionLabel="Action"
      archivable={canWrite && !isContractor && !isInhouseTeam}
      renderCreate={({ reload }) => (
        (isCommercial || isGM) ? <CreateJobOrderButton onCreated={reload} /> : null
      )}
      metrics={(rows) => [
        metric('j1', 'Total Job Orders', String(rows.length), 'clipboard-list', 'customers'),
        metric('j2', 'Ongoing', count(rows, (r) => r.status === 'in_progress'), 'wrench', 'revenue'),
        metric('j3', 'Pending Assignment', count(rows, (r) => r.status === 'pending'), 'clock', 'profit'),
        metric('j4', 'Completed', count(rows, (r) => r.status === 'completed'), 'check-circle', 'invoices'),
      ]}
      actions={
        isContractor || isInhouseTeam
          ? contractorActions
          : isTechTeam
          ? techTeamActions
          : canWrite
          ? (c) => (
              <>
                {!c.archived && !isCommercial && (
                  <StatusSelect
                    value={String(c.row.status)}
                    options={JOB_STATUS}
                    disabled={c.busy}
                    onChange={(s) => c.update({ status: s })}
                  />
                )}
                <div className="btn-row">
                  {viewAction(c)}
                  {isCommercial && <JobOrderTargetButton c={c} />}
                  {isGM && materialsAction(c)}
                  {!isCommercial && <EditBtn c={c} />}
                  <ArchiveBtn c={c} />
                </div>
              </>
            )
          : (c) => viewAction(c)
      }
    />
  );
}

/* --------------------------------------------------------------- Materials */
function useSupplierOptions() {
  const [suppliers, setSuppliers] = useState<EntityRow[]>([]);
  useEffect(() => {
    resourceService.list('suppliers').then(setSuppliers).catch(() => setSuppliers([]));
  }, []);
  return suppliers
    .filter((supplier) => !supplier.archived && supplier.status !== 'inactive')
    .map((supplier) => ({ value: String(supplier.id), label: String(supplier.name) }));
}

function RestockBtn({ c }: { c: RowActionCtx }) {
  const { notify } = useToast();
  const supplierOptions = useSupplierOptions();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [price, setPrice] = useState('');
  const [reference, setReference] = useState('');
  const [poNumber, setPoNumber] = useState('');
  const [supplierId, setSupplierId] = useState(String(c.row.supplier_id ?? ''));
  const [saving, setSaving] = useState(false);
  const current = Number(c.row.quantity ?? 0);
  const added = Number(amount || 0);
  const unitPrice = Number(price || 0);
  const unit = String(c.row.unit ?? 'units');
  const batchNo = nextBatchNo(c.row);
  const lastBatch = batchesOf(c.row).slice(-1)[0];

  const reset = () => {
    setAmount('');
    setPrice('');
    setReference('');
    setPoNumber('');
    setSupplierId(String(c.row.supplier_id ?? ''));
  };
  const close = () => {
    if (saving) return;
    setOpen(false);
    reset();
  };

  const save = async () => {
    if (!Number.isInteger(added) || added <= 0) {
      notify('Enter a whole-number restock quantity greater than zero.', 'error');
      return;
    }
    if (!(unitPrice > 0)) {
      notify('Enter the unit price (per piece) of this batch.', 'error');
      return;
    }
    if (!poNumber.trim()) {
      notify('Enter the Purchase Order (PO) Number of this restock.', 'error');
      return;
    }
    const supplier = supplierOptions.find((option) => option.value === supplierId);
    if (!supplier) {
      notify('Select the supplier this stock came from.', 'error');
      return;
    }
    setSaving(true);
    try {
      // Every restock is a new FIFO batch of the same item, with its own price.
      await resourceService.update('materials', c.row.id, {
        quantity: current + added,
        restock: true,
        restock_unit_price: unitPrice,
        restock_reference: reference.trim(),
        restock_po_number: poNumber.trim(),
        supplier_id: supplier.value,
        supplier: supplier.label,
        source: 'external',
      });
      await c.reload();
      notify(`${c.row.name ?? 'Material'} restocked by ${added} ${unit} as Batch #${batchNo} at ${money(unitPrice)} each (PO ${poNumber.trim()}).`);
      setOpen(false);
      reset();
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Restock failed.', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button className="btn-action btn-restock" type="button" onClick={() => setOpen(true)} disabled={c.busy}>
        Restock
      </button>
      <Modal title="Restock Material" open={open} onClose={close} onSubmit={save} submitText="Add to Stock" submitting={saving}>
        <div className="restock-material-card">
          <span>Material</span>
          <strong>{String(c.row.name ?? 'Unnamed material')}</strong>
          <small>{String(c.row.sku ?? '')}</small>
        </div>
        <div className="restock-stock-summary" aria-label="Stock calculation">
          <div><span>Current stock</span><strong>{current} {unit}</strong></div>
          <b>+</b>
          <div><span>To add</span><strong>{added > 0 ? added : 0} {unit}</strong></div>
          <b>=</b>
          <div className="restock-new-total"><span>New stock</span><strong>{current + (added > 0 ? added : 0)} {unit}</strong></div>
        </div>
        <div className="form-group restock-quantity-field">
          <label htmlFor={`restock-${c.row.id}`}>Quantity to add</label>
          <input
            id={`restock-${c.row.id}`}
            type="number"
            min="0.01"
            step="any"
            inputMode="decimal"
            autoFocus
            placeholder="Enter quantity"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') void save(); }}
          />
          <small>This amount will be added to the current stock and recorded in Inventory History.</small>
        </div>
        <div className="form-group restock-quantity-field">
          <label htmlFor={`restock-price-${c.row.id}`}>Unit price per piece (₱) — Batch #{batchNo}</label>
          <input
            id={`restock-price-${c.row.id}`}
            type="number"
            min="0.01"
            step="0.01"
            inputMode="decimal"
            placeholder={lastBatch ? `Last batch: ${Number(lastBatch.unit_price).toFixed(2)}` : 'e.g. 150.00'}
            value={price}
            onChange={(event) => setPrice(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') void save(); }}
          />
          <small>
            This restock is saved as its own batch at this price.
            {added > 0 && unitPrice > 0 && ` Batch value: ${money(added * unitPrice)}.`}
            {' '}Stock goes out First In, First Out — the oldest batch is used (and priced) first.
          </small>
        </div>
        <div className="form-group">
          <label htmlFor={`restock-po-${c.row.id}`}>PO Number (Purchase Order)</label>
          <input
            id={`restock-po-${c.row.id}`}
            placeholder="e.g. PO-2026-0001"
            value={poNumber}
            maxLength={60}
            onChange={(event) => setPoNumber(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') void save(); }}
          />
          <small>Required. Shows where this batch came from in Stock Batches and Inventory History.</small>
        </div>
        <div className="form-group">
          <label htmlFor={`restock-ref-${c.row.id}`}>Delivery / invoice reference <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
          <input
            id={`restock-ref-${c.row.id}`}
            placeholder="e.g. DR-10293"
            value={reference}
            onChange={(event) => setReference(event.target.value)}
          />
        </div>
        <div className="form-group">
          <label htmlFor={`restock-supplier-${c.row.id}`}>Supplier</label>
          <select id={`restock-supplier-${c.row.id}`} value={supplierId} onChange={(event) => setSupplierId(event.target.value)}>
            <option value="">Select supplier</option>
            {supplierOptions.map((supplier) => <option key={supplier.value} value={supplier.value}>{supplier.label}</option>)}
          </select>
          <small>Select where this restocked batch came from.</small>
        </div>
      </Modal>
    </>
  );
}

/** The FIFO batches of one material: what is left of each and at what price. */
function BatchesModal({ material, onClose }: { material: EntityRow; onClose: () => void }) {
  const [showUsed, setShowUsed] = useState(false);
  const list = batchesOf(material);
  const open = openBatches(material);
  const used = list.filter((b) => !(Number(b.quantity_remaining) > 0));
  const unit = String(material.unit ?? 'units');
  const nextOut = open[0];
  const onHand = open.reduce((sum, b) => sum + Number(b.quantity_remaining || 0), 0);
  const prices = open.map((b) => Number(b.unit_price || 0));
  const priceRange = prices.length > 1 && Math.min(...prices) !== Math.max(...prices)
    ? `${money(Math.min(...prices))} – ${money(Math.max(...prices))}`
    : null;
  const when = (v: unknown) => {
    const d = v ? new Date(String(v)) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString('en-PH', { dateStyle: 'medium' }) : '—';
  };

  const card = (b: StockBatch, order: number | null) => {
    const left = Number(b.quantity_remaining || 0);
    const received = Number(b.quantity_received || 0);
    const pct = received > 0 ? Math.min(100, Math.round((left / received) * 100)) : 0;
    const isNext = nextOut?.id === b.id;
    const source = [b.po_number ? `PO ${b.po_number}` : '', b.supplier, b.reference].filter(Boolean).join(' · ');
    return (
      <li key={b.id} className={`batch-card${isNext ? ' is-next' : ''}${left > 0 ? '' : ' is-used'}`}>
        <div className="batch-card-no">
          <span>Batch</span>
          <strong>#{b.batch_no}</strong>
        </div>
        <div className="batch-card-body">
          <div className="batch-card-top">
            {isNext && <span className="batch-pill is-next">Next out</span>}
            {!isNext && order !== null && <span className="batch-pill">{ordinal(order)} out</span>}
            {left <= 0 && <span className="batch-pill is-used">Used up</span>}
            <small>Received {when(b.received_at)}</small>
          </div>
          <p className="batch-card-source" title={source || undefined}>{source || 'No supplier recorded'}</p>
          <div className="batch-meter" aria-label={`${left} of ${received} ${unit} left`}>
            <span style={{ width: `${pct}%` }} />
          </div>
          <small className="batch-card-qty">
            <b>{left}</b> of {received} {unit} left
          </small>
        </div>
        <div className="batch-card-price">
          <strong>{money(b.unit_price)}</strong>
          <small>per {unit}</small>
          <em>{money(left * Number(b.unit_price || 0))}</em>
        </div>
      </li>
    );
  };

  return (
    <Modal title="Stock Batches" open onClose={onClose} wide closeText="Close">
      <div className="batch-hero">
        <div className="batch-hero-name">
          <span>{String(material.sku ?? '')}</span>
          <strong>{String(material.name ?? 'Unnamed material')}</strong>
        </div>
        <div className="batch-stats">
          <div><span>On hand</span><strong>{onHand} {unit}</strong></div>
          <div><span>Stock value</span><strong>{money(stockValue(material))}</strong></div>
          <div className="is-next">
            <span>Next out</span>
            <strong>{nextOut ? money(nextOut.unit_price) : '—'}</strong>
            <small>{nextOut ? `Batch #${nextOut.batch_no}` : 'No stock'}</small>
          </div>
        </div>
      </div>

      {open.length > 0 && (
        <div className="batch-flow">
          <div className="batch-flow-head">
            <span>First In, First Out</span>
            <small>{priceRange ? `Prices on hand: ${priceRange}` : `${open.length} batch${open.length === 1 ? '' : 'es'} on hand`}</small>
          </div>
          <div className="batch-flow-bar" role="img" aria-label="Stock on hand by batch, oldest first">
            {open.map((b, i) => (
              <span
                key={b.id}
                className={`tone-${Math.min(i, 3)}`}
                style={{ flexGrow: Number(b.quantity_remaining || 0) }}
                title={`Batch #${b.batch_no}: ${Number(b.quantity_remaining)} ${unit} @ ${money(b.unit_price)}`}
              >
                #{b.batch_no}
              </span>
            ))}
          </div>
          <div className="batch-flow-axis"><span>← Goes out first</span><span>Newest</span></div>
        </div>
      )}

      {list.length === 0 ? (
        <div className="batch-empty">
          <strong>No batches yet</strong>
          <span>Restock this item to add a batch with its own price per piece.</span>
        </div>
      ) : (
        <>
          {open.length > 0 && <ul className="batch-list">{open.map((b, i) => card(b, i + 1))}</ul>}
          {used.length > 0 && (
            <>
              <button type="button" className="batch-used-toggle" onClick={() => setShowUsed((v) => !v)} aria-expanded={showUsed}>
                {showUsed ? 'Hide' : 'Show'} used-up batches ({used.length})
              </button>
              {showUsed && <ul className="batch-list">{used.map((b) => card(b, null))}</ul>}
            </>
          )}
        </>
      )}
    </Modal>
  );
}

const ordinal = (n: number): string => {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
};

/** Derive a display colour from a material's own `color` field.
 *  If the value is a valid CSS colour (e.g. "blue", "#ff0000") it is used as-is.
 *  Otherwise the text is hashed to a stable hue so any string produces a colour. */
function materialColor(colorField: unknown): string | undefined {
  const raw = String(colorField ?? '').trim();
  if (!raw) return undefined;
  return categoryColor(raw, raw); // use raw as both seed and explicit — handles css names + free text
}

function categoryColor(category: unknown, explicitColor?: unknown): string {
  const supplied = String(explicitColor ?? '').trim();
  if (/^(#[0-9a-f]{3,8}|[a-z]+|hsl\(.+\)|rgb\(.+\))$/i.test(supplied)) return supplied;
  const name = String(category ?? 'Uncategorized');
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return `hsl(${hash} 65% 52%)`;
}

function materialStockStatus(quantity: unknown, minLevel: unknown, requestedStatus?: unknown): string {
  if (requestedStatus === 'defective') return 'defective';
  const stock = Number(quantity ?? 0);
  const minimum = Number(minLevel ?? 10);
  if (stock <= 0) return 'out_of_stock';
  if (stock <= minimum) return 'low_stock';
  return 'in_stock';
}

/** "#1 × 10 @ ₱ 100.00 + #2 × 2 @ ₱ 120.00 = ₱ 1,240.00" — the FIFO batches a movement used. */
function batchMovementText(details: Record<string, unknown>): string {
  const slices = Array.isArray(details.batches) ? (details.batches as BatchSlice[]) : [];
  if (slices.length) {
    const parts = slices.map((b) => `${b.batch_no ? `#${b.batch_no}` : 'new'} × ${Number(b.quantity)} @ ${money(b.unit_price)}`);
    const total = details.total_cost ?? (slices.length > 1 ? planTotal(slices) : undefined);
    return `${parts.join(' + ')}${total !== undefined ? ` = ${money(total)}` : ''}`;
  }
  if (details.batch_no) return `Batch #${String(details.batch_no)}${details.unit_price !== undefined ? ` @ ${money(details.unit_price)}` : ''}`;
  return '—';
}

function InventoryHistory({ filter }: ModuleProps) {
  const [logs, setLogs] = useState<EntityRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    resourceService.list('audit-logs')
      .then((rows) => {
        if (!active) return;
        setLogs(rows.filter((row) => {
          // Standard material stock movements
          if (row.entity === 'materials') {
            const details = (row.details ?? {}) as Record<string, unknown>;
            return row.action === 'stock_movement' || row.action === 'create' ||
              (row.action === 'update' && ('quantity_change' in details || 'quantity' in details));
          }
          // Leftover log entries (entity = material-requests, action = leftover_log)
          if (row.action === 'leftover_log') return true;
          return false;
        }));
      })
      .catch((cause) => {
        if (active) setError(cause instanceof ApiError ? cause.message : 'Unable to load inventory history.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const table = useMemo<ResourceTable>(() => ({
    id: 'inventory-history',
    columns: ['Date & Time', 'Material', 'Movement', 'Change', 'Previous', 'New Stock', 'Batch / Price (FIFO)', 'PO Number', 'Supplier / Reference', 'Performed By'],
    rows: logs.map((row) => {
      const details = (row.details ?? {}) as Record<string, unknown>;

      // ── Leftover log entries ──────────────────────────────────────────
      if (row.action === 'leftover_log') {
        const qty    = Number(details.qty_leftover ?? 0);
        const unit   = String(details.unit ?? '').trim();
        const status = String(details.leftover_status ?? 'discarded');
        const restocked = details.restocked === true;
        const movLabel  = restocked ? 'Returned' : status === 'not_good_condition' ? 'Not in Good Condition' : 'Discarded';
        const when = row.created_at ? new Date(String(row.created_at)) : null;
        const timestamp = when && !Number.isNaN(when.getTime())
          ? when.toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' })
          : '—';
        return {
          id: String(row.id),
          cells: [
            { text: timestamp },
            { text: String(details.material_name ?? details.material_sku ?? 'Unknown'), strong: true },
            { text: movLabel, badge: (restocked ? 'low' : 'high') as BadgeTone },
            { text: restocked ? `+${qty}${unit ? ` ${unit}` : ''}` : `${qty}${unit ? ` ${unit}` : ''}`, strong: true },
            { text: '—' },
            { text: '—' },
            { text: '—' },
            { text: '—' },
            { text: `JO: ${String(details.job_order_ref ?? '—')} · ${details.waste_ref ? `Waste ${String(details.waste_ref)}` : titleCase(status)}` },
            { text: String(row.actor ?? titleCase(row.actor_role ?? 'System')) },
          ],
        };
      }

      // ── Standard material stock movements ────────────────────────────
      const previous = details.previous_quantity;
      const next = details.new_quantity ?? details.quantity;
      const rawChange = details.quantity_change;
      const change = rawChange === undefined && previous !== undefined && next !== undefined
        ? Number(next) - Number(previous)
        : Number(rawChange ?? 0);
      const movement = String(details.movement_type ?? (row.action === 'create' ? 'initial_stock' : 'adjustment'));
      const movementLabel =
        movement === 'stock_out'     ? 'Released' :
        movement === 'initial_stock' ? 'Initial'  :
        movement === 'stock_in'      ? 'Restocked' :
        movement === 'stock_count'   ? 'Counted'  :
        change > 0 ? 'Restocked' : change < 0 ? 'Released' : 'Adjusted';
      const unit = String(details.unit ?? '').trim();
      const formatQty = (value: unknown) => value === undefined || value === null ? '—' : `${Number(value)}${unit ? ` ${unit}` : ''}`;
      const when = row.created_at ? new Date(String(row.created_at)) : null;
      const timestamp = when && !Number.isNaN(when.getTime())
        ? when.toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' })
        : '—';
      return {
        id: String(row.id),
        cells: [
          { text: timestamp },
          { text: String(details.material_name ?? details.name ?? details.sku ?? 'Unknown material'), strong: true },
          { text: movementLabel, badge: (change < 0 ? 'high' : change > 0 ? 'low' : 'medium') as BadgeTone },
          { text: `${change > 0 ? '+' : ''}${formatQty(change)}`, strong: true },
          { text: formatQty(previous) },
          { text: formatQty(next) },
          { text: batchMovementText(details) },
          { text: String(details.po_number ?? '').trim() || '—', strong: Boolean(details.po_number) },
          { text: String(details.supplier ?? details.reference ?? details.source ?? '—') },
          { text: String(row.actor ?? titleCase(row.actor_role ?? 'System')) },
        ],
      };
    }),
  }), [logs]);

  if (loading) return <p style={{ color: 'var(--muted)', padding: '8px 2px' }}>Loading inventory history…</p>;
  if (error) return <p style={{ color: '#e25577', padding: '8px 2px' }}>{error}</p>;
  return (
    <>
      <PanelHead title="Inventory Movement History" />
      <DataTable table={table} filter={filter} className="inventory-history-table" />
    </>
  );
}

export function MaterialsModule({ filter, readOnly = false, title }: ModuleProps & { readOnly?: boolean; title?: string }) {
  const { user } = useAuth();
  const role = user!.role;
  const canWrite = !readOnly && WRITE.materials.includes(role);
  const supplierOptions = useSupplierOptions();
  const [activeTab, setActiveTab] = useState<'inventory' | 'history' | 'count'>('inventory');
  const canCount = ['inventory-officer', 'general-manager'].includes(role) && !readOnly;
  const [qrTarget, setQrTarget] = useState<EntityRow | null>(null);
  const [batchTarget, setBatchTarget] = useState<EntityRow | null>(null);
  const [purchaseTarget, setPurchaseTarget] = useState<EntityRow | null>(null);
  const { stats, reload: reloadStats } = useStats();
  // Restock warnings go to the people who can reorder.
  const showRestock = ['inventory-officer', 'general-manager'].includes(role);
  const restockItems = stats.materials
    .filter(needsRestock)
    .sort((a, b) => Number(a.quantity ?? 0) - Number(b.quantity ?? 0));

  const columns: ModuleColumn[] = [
    { header: 'Mat Code', cell: (r) => ({ text: String(r.sku), strong: true }) },
    { header: 'Material', cell: (r) => {
      const mc = materialColor(r.color);
      return mc
        ? { text: String(r.name ?? ''), swatch: mc }
        : String(r.name ?? '');
    } },
    { header: 'Category', cell: (r) => ({ text: String(r.category ?? 'Uncategorized'), swatch: categoryColor(r.category) }) },
    { header: 'Stock', cell: (r) => `${r.quantity ?? 0} ${r.unit ?? ''}`.trim() },
    { header: 'Weight', cell: (r) => r.weight_kg ? `${r.weight_kg} kg` : '—' },
    { header: 'Size', cell: (r) => String(r.size ?? '—') },
    // FIFO: the price of the batch that goes out next.
    { header: 'Unit Price', cell: (r) => money(r.unit_price) },
    {
      header: 'Batches',
      cell: (r) => {
        const open = openBatches(r);
        return open.length > 1 ? `${open.length} batches` : open.length === 1 ? `Batch #${open[0].batch_no}` : '—';
      },
    },
    {
      header: 'Level',
      cell: (r) => {
        if (r.status === 'defective') return statusCell('defective');
        const level = stockLevel(r);
        // Bar is full at twice the minimum level.
        const full = Math.max(1, Number(r.min_level ?? 10) * 2);
        return {
          text: level.label,
          status: level.tone === 'ok' ? 'paid' : level.tone === 'warn' ? 'pending' : 'overdue',
          meter: Number(r.quantity ?? 0) / full,
        };
      },
    },
  ];

  const fields: ModuleField[] = [
    {
      name: 'sku',
      label: 'Mat Code',
      placeholder: 'e.g. 351',
      required: true,
      createOnly: true,
      hint: 'From the Maynilad Stock Material Catalogue. Numbers only; it cannot be changed later.',
    },
    {
      name: 'name',
      label: 'Material Description',
      placeholder: 'e.g. BEND:PIPE;2IN,45 DEG,MI,FTE',
      hint: 'As written in the Stock Material Catalogue.',
    },
    {
      name: 'category',
      label: 'Category',
      placeholder: 'Pipes / Valves / Meters…',
      suggestionsFromRows: (rows) => Array.from(new Map(
        rows
          .map((row) => String(row.category ?? '').trim())
          .filter(Boolean)
          .map((category) => [category.toLocaleLowerCase(), category]),
      ).values()).sort((a, b) => a.localeCompare(b)),
      hint: 'Type to choose an existing category, or enter a new one.',
    },
    { name: 'description', label: 'Description', kind: 'textarea' },
    {
      name: 'quantity',
      label: 'Quantity',
      kind: 'number',
      default: '0',
      hint: 'This first stock is saved as Batch #1.',
      editReadOnly: true,
      editHint: 'Use Restock to add stock as a new batch with its own price, or Stock Count to correct it.',
    },
    {
      name: 'po_number',
      label: 'PO Number (Purchase Order)',
      placeholder: 'e.g. PO-2026-0001',
      required: true,
      createOnly: true,
      visibleWhen: (values) => Number(values.quantity ?? 0) > 0,
      hint: 'The Purchase Order this initial stock (Batch #1) was bought under.',
    },
    { name: 'min_level', label: 'Reorder Point (Minimum Level)', kind: 'number', default: '10', hint: 'At or below this level the item is flagged Reorder and a restock warning appears.' },
    { name: 'safety_level', label: 'Safety Stock', kind: 'number', default: '1', hint: 'Units that must always stay in stock — MRFs can never take the item below this, so it never reaches 0.' },
    { name: 'unit', label: 'Unit', default: 'units' },
    { name: 'weight_kg', label: 'Weight (kg)', kind: 'number' },
    { name: 'size', label: 'Size', placeholder: 'e.g. 50mm, 4 inches' },
    { name: 'color', label: 'Color', placeholder: 'e.g. Blue, Red' },
    {
      name: 'unit_price',
      label: 'Unit Price per piece (₱)',
      kind: 'number',
      hint: 'The price of Batch #1. Each restock gets its own price.',
      editHint: 'Corrects the price of the batch that goes out next (FIFO). Restocks get their own price.',
    },
    {
      name: 'source',
      label: 'Source',
      kind: 'select',
      styledSelect: true,
      optionList: [{ value: 'mother-company', label: 'Mother Company' }, { value: 'external', label: 'External Supplier' }],
    },
    {
      name: 'supplier_id',
      label: 'Supplier',
      kind: 'select',
      optionList: [{ value: '', label: 'Select external supplier' }, ...supplierOptions],
      visibleWhen: (values) => values.source === 'external',
      hint: 'Manage available supplier profiles from the Suppliers module.',
    },
  ];

  return (
    <>
      {!readOnly && <div className="inventory-tabs" role="tablist" aria-label="Inventory views">
        <button type="button" role="tab" aria-selected={activeTab === 'inventory'} className={activeTab === 'inventory' ? 'active' : ''} onClick={() => setActiveTab('inventory')}>Current Inventory</button>
        <button type="button" role="tab" aria-selected={activeTab === 'history'} className={activeTab === 'history' ? 'active' : ''} onClick={() => setActiveTab('history')}>Inventory History</button>
        {canCount && (
          <button type="button" role="tab" aria-selected={activeTab === 'count'} className={activeTab === 'count' ? 'active' : ''} onClick={() => setActiveTab('count')}>Stock Count (Scan)</button>
        )}
      </div>}
      {activeTab === 'inventory' && showRestock && restockItems.length > 0 && (
        <RestockBanner items={restockItems} onPurchase={setPurchaseTarget} />
      )}
      {activeTab === 'count' ? (
        <StockCountPanel />
      ) : activeTab === 'history' ? (
        <InventoryHistory filter={filter} />
      ) : (
        <LiveModule
          entity="materials"
          title={title ?? 'Material List & Stock Levels'}
          tableClassName="inventory-materials-table"
      createLabel="Add New Item"
      columns={columns}
      fields={fields}
      prepareValues={(values) => ({
        ...values,
        status: materialStockStatus(values.quantity, values.min_level),
        supplier_id: values.source === 'external' ? values.supplier_id : null,
        supplier: values.source === 'external'
          ? supplierOptions.find((supplier) => supplier.value === values.supplier_id)?.label ?? ''
          : '',
      })}
      canWrite={canWrite}
      filter={filter}
      metrics={(rows) => [
        metric('m1', 'Total Items', String(rows.length), 'box', 'customers'),
        metric('m2', 'Critical / Safety', count(rows, (r) => r.status !== 'defective' && ['critical', 'safety'].includes(stockLevel(r).id)), 'package-x', 'profit'),
        metric('m3', 'Reorder', count(rows, (r) => r.status !== 'defective' && stockLevel(r).id === 'reorder'), 'alert-triangle', 'revenue'),
        metric('m4', 'Inventory Value', money(rows.reduce((s, r) => s + stockValue(r), 0)), 'wallet', 'invoices'),
      ]}
      quickFilters={(rows) => Array.from(new Set(rows.map((row) => String(row.category ?? 'Uncategorized'))))
        .sort((a, b) => a.localeCompare(b))
        .map((category) => ({
          id: `category:${category}`,
          label: category,
          color: categoryColor(category),
          hint: `${rows.filter((row) => String(row.category ?? 'Uncategorized') === category).reduce((sum, row) => sum + Number(row.quantity ?? 0), 0)} units`,
          matches: (row: EntityRow) => String(row.category ?? 'Uncategorized') === category,
        }))}
      actions={
        (c) => (
          <>
            <div className="btn-row">
              <button className="btn-action" title="Print QR label" onClick={() => setQrTarget(c.row)}>
                QR
              </button>
              <button className="btn-action btn-batches" title="Stock batches (FIFO)" onClick={() => setBatchTarget(c.row)}>
                Batches
              </button>
            </div>
            {canWrite && (
              <div className="btn-row">
                <RestockBtn c={c} />
                <EditBtn c={c} />
                <ArchiveBtn c={c} />
              </div>
            )}
          </>
        )
      }
        />
      )}
      {purchaseTarget && (
        <RequestForm
          purchaseFor={purchaseTarget}
          onClose={() => setPurchaseTarget(null)}
          onCreated={() => reloadStats()}
        />
      )}
      {batchTarget && <BatchesModal material={batchTarget} onClose={() => setBatchTarget(null)} />}
      {qrTarget && (
        <QRLabelModal
          sku={String(qrTarget.sku ?? '')}
          name={String(qrTarget.name ?? '')}
          supplier={String(qrTarget.supplier ?? '')}
          category={String(qrTarget.category ?? '')}
          unit={String(qrTarget.unit ?? '')}
          batches={batchesOf(qrTarget).map((b) => ({
            batch_no: Number(b.batch_no),
            quantity_received: Number(b.quantity_received ?? 0),
            received_at: String(b.received_at ?? ''),
            po_number: b.po_number ? String(b.po_number) : null,
          }))}
          onClose={() => setQrTarget(null)}
        />
      )}
    </>
  );
}

/** "Kailangan nang mag-add ng stock" — every item at Reorder level or below. */
function RestockBanner({ items, onPurchase }: { items: EntityRow[]; onPurchase: (m: EntityRow) => void }) {
  const [expanded, setExpanded] = useState(false);
  const urgent = items.some((m) => stockLevel(m).tone === 'danger');
  const shown = expanded ? items : items.slice(0, 5);
  return (
    <section className={`restock-banner${urgent ? ' is-danger' : ''}`} role="alert">
      <div className="restock-banner-head">
        <Icon name="alert-triangle" size={20} />
        <div>
          <strong>{items.length} item{items.length === 1 ? '' : 's'} need restocking</strong>
          <small>At or below the reorder point, or down to {CRITICAL_STOCK} units or fewer. Create a purchase request to add stock.</small>
        </div>
      </div>
      <ul>
        {shown.map((m) => {
          const level = stockLevel(m);
          return (
            <li key={String(m.id)}>
              <div className="restock-item">
                <span className={`status ${level.tone === 'warn' ? 'pending' : 'overdue'}`}>{level.label}</span>
                <strong>{String(m.name ?? '')}</strong>
                <span>{`${Number(m.quantity ?? 0)} ${String(m.unit ?? 'units')} left · reorder at ${Number(m.min_level ?? 10)}`}</span>
              </div>
              <button type="button" className="btn-action" onClick={() => onPurchase(m)}>Create Purchase Request</button>
            </li>
          );
        })}
      </ul>
      {items.length > 5 && (
        <button type="button" className="btn-action" style={{ marginTop: 8 }} onClick={() => setExpanded((v) => !v)}>
          {expanded ? 'Show fewer' : `Show all ${items.length}`}
        </button>
      )}
    </section>
  );
}

/* ------------------------------------------------------- Material Requests */


/**
 * Searchable Material field — a combobox that lets the user either pick an
 * existing inventory item (linking its SKU) or type a brand-new custom material
 * (no SKU). Selecting from the list links the SKU; typing anything clears the
 * link and treats the text as a custom material.
 */
function MaterialCombobox({
  inventory,
  value,
  onChange,
}: {
  inventory: EntityRow[];
  value: { name: string; sku: string };
  onChange: (next: { name: string; sku: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const wrapRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const q = value.name.trim().toLowerCase();
    const list = q
      ? inventory.filter((m) => `${m.sku} ${m.name}`.toLowerCase().includes(q))
      : inventory;
    return list.slice(0, 50);
  }, [inventory, value.name]);

    useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const pick = (m: EntityRow) => {
    onChange({ name: String(m.name ?? ''), sku: String(m.sku ?? '') });
    setOpen(false);
    setHighlight(-1);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return setOpen(true);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, filtered.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === 'Enter' && open && highlight >= 0 && filtered[highlight]) {
      e.preventDefault();
      pick(filtered[highlight]);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div className="combobox" ref={wrapRef}>
      <div className={`combobox-control${value.sku ? ' is-linked' : ''}`}>
        <input
          role="combobox"
          aria-expanded={open}
          value={value.name}
          onChange={(e) => {
            // Typing = a custom material; drop any previously linked SKU.
            onChange({ name: e.target.value, sku: '' });
            setOpen(true);
            setHighlight(-1);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search inventory or type a new material…"
        />
        {value.sku && <span className="combobox-chip">{value.sku}</span>}
        <button
          type="button"
          className="combobox-caret"
          tabIndex={-1}
          aria-label="Toggle inventory list"
          onClick={() => setOpen((o) => !o)}
        >
          ▾
        </button>
      </div>

      {value.sku ? (
        <small className="combobox-hint is-linked">✓ Linked to inventory — stock will be deducted on approval.</small>
      ) : value.name.trim() ? (
        <small className="combobox-hint is-custom">New custom material — not linked to inventory, no stock deducted.</small>
      ) : (
        <small className="combobox-hint">Pick an item to link its SKU, or just type a name.</small>
      )}

      {open && (
        <ul className="combobox-list" role="listbox">
          {filtered.length === 0 ? (
            <li className="combobox-empty">
              No inventory match — “{value.name.trim()}” will be saved as a custom material.
            </li>
          ) : (
            filtered.map((m, i) => (
              <li
                key={String(m.id)}
                role="option"
                aria-selected={value.sku === String(m.sku)}
                className={`combobox-option${i === highlight ? ' is-active' : ''}${
                  value.sku === String(m.sku) ? ' is-selected' : ''
                }`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(m);
                }}
                onMouseEnter={() => setHighlight(i)}
              >
                <span className="combobox-sku">{String(m.sku)}</span>
                <span className="combobox-name">{String(m.name ?? '')}</span>
                <span className="combobox-stock">
                  {Number(m.quantity ?? 0)} {String(m.unit ?? 'units')}
                </span>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}

/**
 * Searchable Job Order field — an optional combobox over active job orders.
 * Selecting one links its reference to the request; it can be cleared back to
 * "no job order". Typing filters by reference, title or linked complaint; free
 * text is never stored (only a real selection or blank is committed).
 */
function JobOrderCombobox({
  jobOrders,
  value,
  onChange,
}: {
  jobOrders: EntityRow[];
  value: string;
  onChange: (ref: string) => void;
}) {
  const labelOf = (j: EntityRow) => `${String(j.ref_code)} — ${String(j.title || 'Untitled')}`;
  const selected = jobOrders.find((j) => String(j.ref_code) === value) ?? null;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(-1);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Reflect the committed selection in the input whenever it changes.
  useEffect(() => {
    const s = jobOrders.find((j) => String(j.ref_code) === value) ?? null;
    setQuery(s ? labelOf(s) : '');
  }, [value, jobOrders]);

  const close = () => {
    setOpen(false);
    setHighlight(-1);
    setQuery(selected ? labelOf(selected) : ''); // discard un-committed typing
  };

    useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) close();
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  });

  const q = query.trim().toLowerCase();
  const showingSelected = selected && q === labelOf(selected).toLowerCase();
  const filtered = useMemo(() => {
    const list =
      !q || showingSelected
        ? jobOrders
        : jobOrders.filter((j) =>
            `${j.ref_code} ${j.title ?? ''} ${j.incident_ref ?? ''}`.toLowerCase().includes(q),
          );
    return list.slice(0, 50);
  }, [jobOrders, q, showingSelected]);

  const pick = (j: EntityRow) => {
    onChange(String(j.ref_code));
    setOpen(false);
    setHighlight(-1);
  };
  const clear = () => {
    onChange('');
    setQuery('');
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return setOpen(true);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, filtered.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === 'Enter' && open && highlight >= 0 && filtered[highlight]) {
      e.preventDefault();
      pick(filtered[highlight]);
    } else if (e.key === 'Escape') {
      close();
    }
  };

  return (
    <div className="combobox" ref={wrapRef}>
      <div className={`combobox-control${value ? ' is-linked' : ''}`}>
        <input
          role="combobox"
          aria-expanded={open}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setHighlight(-1);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search a job order (optional)…"
        />
        {value && (
          <button type="button" className="combobox-caret" tabIndex={-1} aria-label="Clear job order" onClick={clear}>
            ✕
          </button>
        )}
        <button
          type="button"
          className="combobox-caret"
          tabIndex={-1}
          aria-label="Toggle job order list"
          onClick={() => setOpen((o) => !o)}
        >
          ▾
        </button>
      </div>

      {value ? (
        <small className="combobox-hint is-linked">✓ Linked to {value}.</small>
      ) : (
        <small className="combobox-hint">Optional — leave blank to file without a job order.</small>
      )}

      {open && (
        <ul className="combobox-list" role="listbox">
          {filtered.length === 0 ? (
            <li className="combobox-empty">No matching job order.</li>
          ) : (
            filtered.map((j, i) => (
              <li
                key={String(j.id)}
                role="option"
                aria-selected={value === String(j.ref_code)}
                className={`combobox-option${i === highlight ? ' is-active' : ''}${
                  value === String(j.ref_code) ? ' is-selected' : ''
                }`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(j);
                }}
                onMouseEnter={() => setHighlight(i)}
              >
                <span className="combobox-sku">{String(j.ref_code)}</span>
                <span className="combobox-name">{String(j.title || 'Untitled')}</span>
                <span className="combobox-stock">{j.incident_ref ? String(j.incident_ref) : ''}</span>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}

/**
 * Unified Request create modal — handles both MRF-type requests (linked to
 * job orders / inventory SKUs, for Technical Team) and General requests
 * (informal internal supply requests from staff).
 *
 * When opened from a job order, `lockedJobOrderRef` pre-fills and locks the
 * Job Order Ref field and forces request_type to 'mrf'.
 */
function RequestForm({
  lockedJobOrderRef,
  purchaseFor,
  onClose,
  onCreated,
}: {
  lockedJobOrderRef?: string;
  /** Start a purchase request pre-filled from this inventory item (low-stock shortcut). */
  purchaseFor?: EntityRow;
  onClose: () => void;
  onCreated: () => Promise<void> | void;
}) {
  const { user } = useAuth();
  const { notify } = useToast();
  const { stats } = useStats();
  const role = user!.role;

  // MRFs are filed for job orders — by team leaders (in-house / contractor) and
  // by the roles that manage inventory and job orders.
  const isFieldTeam = role === 'contractor' || role === 'inhouse-team';
  const canUseMrf = isFieldTeam || ['technical-team', 'inventory-officer', 'general-manager'].includes(role);
  const canUsePurchase = ['technical-team', 'inventory-officer', 'general-manager'].includes(role);
  const defaultType = canUseMrf ? 'mrf' : 'general';

  // Only active, in-stock inventory can be requested by SKU.
  const inventory = stats.materials.filter(
    (m) => !m.archived && m.status !== 'defective' && usableStock(m) > 0,
  );
  // Active job orders available to link to an MRF — team leaders only see the
  // job orders they lead. A job order that already has its one MRF is left out.
  const activeJobOrders = stats.jobOrders.filter((j) =>
    ['pending', 'in_progress'].includes(String(j.status)) &&
    (!isFieldTeam || String(j.team_leader ?? '').trim().toLowerCase() === user!.fullName.trim().toLowerCase()) &&
    !activeMrfFor(stats.materialRequests, j.ref_code),
  );
  const supplierOptions = useSupplierOptions();

  // Low-stock shortcut: order enough to get back to twice the minimum level.
  const restockQty = purchaseFor
    ? Math.max(1, Number(purchaseFor.min_level ?? 10) * 2 - Number(purchaseFor.quantity ?? 0))
    : 1;
  const [form, setForm] = useState({
    request_type: lockedJobOrderRef ? 'mrf' : purchaseFor && canUsePurchase ? 'purchase' : defaultType,
    material_name: String(purchaseFor?.name ?? ''),
    material_sku: '',
    quantity: String(restockQty),
    job_order_ref: lockedJobOrderRef ?? '',
    reason: '',
    // general: price info auto-filled from inventory when an item is picked
    unit_price: purchaseFor?.unit_price != null ? String(purchaseFor.unit_price) : '',
    linked_unit: '',
    // purchase fields
    category: String(purchaseFor?.category ?? ''),
    description: String(purchaseFor?.description ?? ''),
    unit: String(purchaseFor?.unit ?? 'units'),
    min_level: String(purchaseFor?.min_level ?? '10'),
    weight_kg: purchaseFor?.weight_kg != null ? String(purchaseFor.weight_kg) : '',
    size: String(purchaseFor?.size ?? ''),
    color: String(purchaseFor?.color ?? ''),
    source: 'external',
    supplier_id: String(purchaseFor?.supplier_id ?? ''),
    justification: purchaseFor
      ? `Low stock: ${Number(purchaseFor.quantity ?? 0)} ${String(purchaseFor.unit ?? 'units')} left (minimum ${Number(purchaseFor.min_level ?? 10)}).`
      : '',
  });
  // MRF: one form, many materials.
  const newItem = () => ({ key: Math.random().toString(36).slice(2), name: '', sku: '', quantity: '1' });
  const [items, setItems] = useState(() => [newItem()]);
  const updateItem = (key: string, patch: Partial<ReturnType<typeof newItem>>) =>
    setItems((list) => list.map((item) => (item.key === key ? { ...item, ...patch } : item)));

  // Start the MRF from the Zone Specialist's required materials for the job
  // order's complaint — only while the rows are still untouched.
  const [prefilledFrom, setPrefilledFrom] = useState('');
  useEffect(() => {
    const ref = form.job_order_ref.trim();
    if (form.request_type !== 'mrf' || !ref || prefilledFrom === ref) return;
    if (!items.every((item) => !item.name.trim() && !item.sku)) return;
    // New job orders get the required materials as an auto-created MRF — don't file them twice.
    const hasMrf = stats.materialRequests.some(
      (r) => (String(r.request_type ?? '') || 'mrf') === 'mrf' && String(r.job_order_ref ?? '') === ref && String(r.status) !== 'rejected',
    );
    if (hasMrf) return;
    const job = stats.jobOrders.find((j) => String(j.ref_code ?? '') === ref);
    const incident = job ? stats.incidents.find((i) => String(i.ref_code ?? '') === String(job.incident_ref ?? '')) : undefined;
    const required = requiredMaterials(incident);
    if (!required.length) return;
    setPrefilledFrom(ref);
    setItems(required.map((m) => ({ ...newItem(), name: m.name, sku: m.material_sku, quantity: String(m.quantity) })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.job_order_ref, form.request_type, stats.jobOrders, stats.incidents, stats.materialRequests]);
  const stockOf = (sku: string) => (sku ? inventory.find((m) => String(m.sku) === sku) : undefined);
  const [saving, setSaving] = useState(false);
  // A job order gets one MRF, so it is confirmed before it is filed.
  const [confirming, setConfirming] = useState(false);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const isMrf = form.request_type === 'mrf';
  const isGeneral = form.request_type === 'general';
  const isPurchase = form.request_type === 'purchase';

  const validateMrf = (): string | null => {
    if (isFieldTeam && !form.job_order_ref) return 'Select the job order these materials are for.';
    for (const item of items) {
      const label = item.name.trim() || 'a material';
      if (!item.name.trim()) return 'Enter or pick a material for every row, or remove the empty row.';
      const qty = Number(item.quantity);
      if (!Number.isInteger(qty) || qty <= 0) return `Enter a whole-number quantity for ${label}.`;
    }
    // Same SKU on two rows is merged by the server — check the combined amount.
    const totals = new Map<string, number>();
    items.forEach((item) => item.sku && totals.set(item.sku, (totals.get(item.sku) ?? 0) + Number(item.quantity)));
    for (const [sku, qty] of totals) {
      const stock = stockOf(sku);
      if (stock && qty > usableStock(stock)) {
        return `Only ${usableStock(stock)} ${stock.unit ?? 'units'} of ${stock.name} can be released (requested ${qty}; ${safetyLevel(stock)} kept as safety stock).`;
      }
    }
    return null;
  };

  const isOneTimeMrf = isMrf && form.job_order_ref.trim() !== '';

  const save = async () => {
    if (isMrf) {
      const problem = validateMrf();
      if (problem) return notify(problem, 'error');
    } else if (!form.material_name.trim()) {
      return notify('Item name is required.', 'error');
    }
    if (isOneTimeMrf && !confirming) {
      setConfirming(true);
      return;
    }
    setSaving(true);
    try {
      const base = {
        request_type: form.request_type,
        material_name: form.material_name.trim(),
        quantity: form.quantity,
        requested_by: user!.fullName,
        requested_by_id: user!.id,
      };
      const payload = isMrf
        ? {
            request_type: 'mrf',
            job_order_ref: form.job_order_ref,
            items: items.map((item) => ({
              material_sku: item.sku,
              material_name: item.name.trim(),
              quantity: Number(item.quantity),
            })),
          }
        : isGeneral
        ? {
            ...base,
            reason: form.reason.trim(),
            // Include SKU, unit price, and total cost when an inventory item was linked.
            ...(form.material_sku ? { material_sku: form.material_sku } : {}),
            ...(Number(form.unit_price) > 0
              ? {
                  unit_price: form.unit_price,
                  total_cost: String(Number(form.quantity || 0) * Number(form.unit_price)),
                }
              : {}),
          }
        : {
            // purchase
            ...base,
            category: form.category.trim(),
            description: form.description.trim(),
            unit: form.unit,
            min_level: form.min_level,
            weight_kg: form.weight_kg,
            size: form.size.trim(),
            color: form.color.trim(),
            unit_price: form.unit_price,
            total_cost: String(Number(form.quantity || 0) * Number(form.unit_price || 0)),
            source: form.source,
            supplier_id: form.source === 'external' ? form.supplier_id : null,
            supplier: form.source === 'external'
              ? supplierOptions.find((s) => s.value === form.supplier_id)?.label ?? ''
              : 'Mother Company',
            justification: form.justification.trim(),
          };

      await resourceService.create('material-requests', payload);
      notify(isMrf ? 'MRF submitted — sent to the General Manager for approval.' : 'Request submitted successfully!');
      await onCreated();
      onClose();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Something went wrong.', 'error');
    } finally {
      setSaving(false);
    }
  };

  // Last step before a one-time MRF is filed: make sure nothing is missing.
  if (confirming) {
    return (
      <Modal
        title={`Submit Material Request — ${form.job_order_ref.trim()}`}
        open
        wide
        onClose={() => setConfirming(false)}
        closeText="Go Back"
        onSubmit={() => void save()}
        submitText="Yes, Submit Request"
        submitting={saving}
      >
        <p className="mrf-once-note" style={{ marginTop: 0 }}>
          <strong>This is a one-time request.</strong> After you submit, you can no longer request more materials
          for {form.job_order_ref.trim()}. Check that every material and quantity below is complete. Click
          {' '}<strong>Go Back</strong> to add or change anything.
        </p>
        <p className="detail-section-title">Materials ({items.length})</p>
        <ul className="mrf-confirm-list">
          {items.map((item) => {
            const unit = String(stockOf(item.sku)?.unit ?? '');
            return (
              <li key={item.key}>
                {item.name.trim()} × {item.quantity}{unit ? ` ${unit}` : ''}
                {!item.sku && ' (not in inventory)'}
              </li>
            );
          })}
        </ul>
      </Modal>
    );
  }

  return (
    <Modal
      title={lockedJobOrderRef ? `Request Materials — ${lockedJobOrderRef}` : 'New Request'}
      open
      wide={isMrf}
      onClose={onClose}
      onSubmit={save}
      submitText={isOneTimeMrf ? 'Review & Submit' : 'Submit'}
      submitting={saving}
    >
      {/* Request type switcher */}
      {canUseMrf && !lockedJobOrderRef && (
        <div className="form-group">
          <label>Request Type</label>
          <select value={form.request_type} onChange={set('request_type')}>
            <option value="mrf">Material Request Form (MRF) — materials for a job order</option>
            <option value="general">General Request — informal supply request</option>
            {canUsePurchase && <option value="purchase">Purchase Request — procurement with pricing &amp; supplier</option>}
          </select>
        </div>
      )}

      {/* ── MRF: job order link ── */}
      {isMrf && (
        <div className="form-group">
          <label>Job Order Ref{isFieldTeam ? '' : ' (optional)'}</label>
          {lockedJobOrderRef ? (
            <>
              <input value={form.job_order_ref} readOnly />
              <small style={{ display: 'block', marginTop: 6, color: 'var(--muted)' }}>Linked to this job order.</small>
            </>
          ) : (
            <>
              <JobOrderCombobox
                jobOrders={activeJobOrders}
                value={form.job_order_ref}
                onChange={(ref) => setForm((f) => ({ ...f, job_order_ref: ref }))}
              />
              <small style={{ display: 'block', marginTop: 6, color: 'var(--muted)' }}>
                Job orders that already have a material request are not listed. Only one request is allowed per job order.
              </small>
            </>
          )}
        </div>
      )}

      {/* ── MRF: every material on one form ── */}
      {isMrf && (
        <div className="form-group">
          <label>Materials</label>
          {isOneTimeMrf && (
            <p className="mrf-once-note">
              <strong>One-time request:</strong> you can request materials only once for this job order.
              Add every material the job needs before you submit.
            </p>
          )}
          {prefilledFrom && prefilledFrom === form.job_order_ref.trim() && (
            <p className="required-materials-note">
              Filled in from the Zone Specialist's required materials for {prefilledFrom}. Adjust the quantities if needed.
            </p>
          )}
          <div className="mrf-item-editor">
            {items.map((item, index) => {
              const stock = stockOf(item.sku);
              const short = stock && Number(item.quantity) > usableStock(stock);
              const left = stock ? Number(stock.quantity ?? 0) - Number(item.quantity || 0) : null;
              const dropsLow = !short && left !== null && left <= CRITICAL_STOCK;
              return (
                <div className="mrf-item-row" key={item.key}>
                  <span className="mrf-item-num">{index + 1}</span>
                  <div className="mrf-item-material">
                    <MaterialCombobox
                      inventory={inventory}
                      value={{ name: item.name, sku: item.sku }}
                      onChange={(next) => updateItem(item.key, { name: next.name, sku: next.sku })}
                    />
                  </div>
                  <div className="mrf-item-qty">
                    <input
                      type="number"
                      min={1}
                      step={1}
                      aria-label={`Quantity for material ${index + 1}`}
                      value={item.quantity}
                      onChange={(e) => updateItem(item.key, { quantity: e.target.value })}
                    />
                    {stock && (
                      <small className={short ? 'is-short' : dropsLow ? 'is-warn' : undefined}>
                        {usableStock(stock)} {String(stock.unit ?? 'units')} available
                        {dropsLow && ` · only ${left} left after this — needs restocking`}
                      </small>
                    )}
                  </div>
                  <button
                    type="button"
                    className="mrf-item-remove"
                    aria-label={`Remove material ${index + 1}`}
                    disabled={items.length === 1}
                    onClick={() => setItems((list) => list.filter((x) => x.key !== item.key))}
                  >
                    ✕
                  </button>
                </div>
              );
            })}
            <button type="button" className="btn-action mrf-item-add" onClick={() => setItems((list) => [...list, newItem()])}>
              + Add another material
            </button>
          </div>
          <small style={{ display: 'block', marginTop: 6, color: 'var(--muted)' }}>
            Goes to the General Manager for approval, then to the Inventory Officer for release.
          </small>
        </div>
      )}

      {/* ── Item name ── */}
      {!isMrf && (
      <div className="form-group">
        <label>{isPurchase ? 'Material to Purchase' : 'Item Name'}</label>
        {isGeneral ? (
          <MaterialCombobox
            inventory={inventory}
            value={{ name: form.material_name, sku: form.material_sku }}
            onChange={(next) => {
              // When an inventory item is picked, pull its unit price and unit
              // so the estimated total can be shown. Clear them on custom text.
              const picked = inventory.find((m) => String(m.sku) === next.sku);
              setForm((f) => ({
                ...f,
                material_name: next.name,
                material_sku: next.sku,
                unit_price: picked ? String(picked.unit_price ?? '') : '',
                linked_unit: picked ? String(picked.unit ?? '') : '',
              }));
            }}
          />
        ) : (
          <input
            value={form.material_name}
            onChange={(e) => setForm((f) => ({ ...f, material_name: e.target.value }))}
            placeholder={isPurchase ? 'e.g. Gate Valve 50mm' : 'What do you need?'}
          />
        )}
      </div>
      )}

      {/* ── Purchase: category + description ── */}
      {isPurchase && (
        <>
          <div className="form-group">
            <label>Category</label>
            <AutocompleteInput
              value={form.category}
              suggestions={Array.from(new Set(
                stats.materials
                  .map((m) => String(m.category ?? '').trim())
                  .filter(Boolean),
              )).sort((a, b) => a.localeCompare(b))}
              placeholder="Pipes / Valves / Meters…"
              onChange={(v) => setForm((f) => ({ ...f, category: v }))}
            />
          </div>
          <div className="form-group">
            <label>Description</label>
            <textarea value={form.description} onChange={set('description')} rows={2} placeholder="Additional details" />
          </div>
        </>
      )}

      {/* ── Quantity + unit ── */}
      {!isMrf && (
        <div className="form-group">
          <label>Quantity</label>
          <input type="number" min={1} value={form.quantity} onChange={set('quantity')} />
        </div>
      )}
      {isPurchase && (
        <div className="form-group">
          <label>Unit</label>
          <input value={form.unit} onChange={set('unit')} placeholder="pcs / meters / kg…" />
        </div>
      )}

      {/* ── General: estimated total (shown only when an inventory item with a price is linked) ── */}
      {isGeneral && Number(form.unit_price) > 0 && (
        <div className="form-group">
          <label>Estimated Total</label>
          <input
            value={`₱ ${(Number(form.quantity || 0) * Number(form.unit_price)).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`}
            readOnly
          />
          <small style={{ display: 'block', marginTop: 4, color: 'var(--muted)' }}>
            {Number(form.quantity || 0)} {form.linked_unit || 'unit(s)'} × ₱{Number(form.unit_price).toLocaleString('en-PH', { minimumFractionDigits: 2 })} per {form.linked_unit || 'unit'}
          </small>
        </div>
      )}

      {/* ── General: reason ── */}
      {isGeneral && (
        <div className="form-group">
          <label>Reason</label>
          <textarea value={form.reason} onChange={set('reason')} placeholder="Why do you need this?" rows={3} />
        </div>
      )}

      {/* ── Purchase: specs + pricing ── */}
      {isPurchase && (
        <>
          <div className="form-group">
            <label>Minimum Stock Level</label>
            <input type="number" min={0} value={form.min_level} onChange={set('min_level')} />
            <small style={{ display: 'block', marginTop: 4, color: 'var(--muted)' }}>Minimum level to set when this item is added to inventory.</small>
          </div>
          <div className="form-group">
            <label>Weight (kg)</label>
            <input type="number" min={0} step="0.01" value={form.weight_kg} onChange={set('weight_kg')} />
          </div>
          <div className="form-group">
            <label>Size</label>
            <input value={form.size} onChange={set('size')} placeholder="e.g. 50mm, 4 inches" />
          </div>
          <div className="form-group">
            <label>Color</label>
            <input value={form.color} onChange={set('color')} placeholder="e.g. Blue, Red" />
          </div>
          <div className="form-group">
            <label>Unit Price (₱)</label>
            <input type="number" min={0} step="0.01" value={form.unit_price} onChange={set('unit_price')} />
          </div>
          <div className="form-group">
            <label>Estimated Total</label>
            <input
              value={`₱ ${(Number(form.quantity || 0) * Number(form.unit_price || 0)).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`}
              readOnly
            />
          </div>
          <div className="form-group">
            <label>Source</label>
            <select value={form.source} onChange={set('source')}>
              <option value="external">External Supplier</option>
              <option value="mother-company">Mother Company</option>
            </select>
          </div>
          {form.source === 'external' && (
            <div className="form-group">
              <label>Supplier</label>
              <select value={form.supplier_id} onChange={set('supplier_id')}>
                <option value="">Select supplier</option>
                {supplierOptions.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select>
            </div>
          )}
          <div className="form-group">
            <label>Justification</label>
            <textarea value={form.justification} onChange={set('justification')} placeholder="Why is this purchase needed?" rows={3} />
          </div>
        </>
      )}

      {/* ── Requested by (always) ── */}
      <div className="form-group">
        <label>Requested By</label>
        <input value={user!.fullName} readOnly />
        <small style={{ display: 'block', marginTop: 6, color: 'var(--muted)' }}>
          {user!.fullName} · {roleLabel(role)} (auto-filled from your account)
        </small>
      </div>
    </Modal>
  );
}

/** Trigger button that opens the unified Request modal. */
function RequestButton({
  onCreated,
  lockedJobOrderRef,
  label = 'New Request',
  icon = 'plus-circle',
}: {
  onCreated: () => Promise<void> | void;
  lockedJobOrderRef?: string;
  label?: string;
  icon?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <ActionButton label={label} icon={icon} onClick={() => setOpen(true)} />
      {open && (
        <RequestForm
          lockedJobOrderRef={lockedJobOrderRef}
          onClose={() => setOpen(false)}
          onCreated={onCreated}
        />
      )}
    </>
  );
}

// Legacy alias so Job Order inline "Request Materials" buttons still compile.
export const MaterialRequestButton = RequestButton;

const GENERAL_STATUS = [
  { value: 'pending', label: 'Ongoing' },
  { value: 'approved', label: 'Approved' },
  { value: 'released', label: 'Released' },
  { value: 'rejected', label: 'Rejected' },
];

const PURCHASE_STATUS = [
  { value: 'pending', label: 'Ongoing' },
  { value: 'approved', label: 'Approved' },
  { value: 'ordered', label: 'Ordered' },
  { value: 'received', label: 'Received' },
  { value: 'rejected', label: 'Rejected' },
];

const requestStatusOptions = (requestType: string) =>
  requestType === 'purchase' ? PURCHASE_STATUS : GENERAL_STATUS;

/** Materials on a request with live stock — what the Inventory Officer checks. */
function MrfItemsTable({ row, showStock = true }: { row: EntityRow; showStock?: boolean }) {
  const { stats } = useStats();
  const items = mrfItems(row);
  // After approval each item carries what it cost, batch by batch (FIFO).
  const costs = (Array.isArray(row.items) ? (row.items as EntityRow[]) : []).map((item) => ({
    amount: item.amount,
    batches: Array.isArray(item.batches) ? (item.batches as BatchSlice[]) : [],
  }));
  const showCost = costs.some((c) => c.amount !== undefined);
  return (
    <div className="mrf-items-table-wrap">
      <table className="mrf-items-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Material</th>
            <th>SKU</th>
            <th className="num">Requested</th>
            {showStock && <th className="num" title="Stock above the safety level">Available</th>}
            {showStock && <th>Check</th>}
            {showCost && <th className="num" title="Priced from the batches it came out of (First In, First Out)">Cost (FIFO)</th>}
          </tr>
        </thead>
        <tbody>
          {items.map((item, i) => {
            const material = item.material_sku
              ? stats.materials.find((m) => String(m.sku) === item.material_sku && !m.archived)
              : undefined;
            const inStock = material ? usableStock(material) : null;
            const unit = item.unit || String(material?.unit ?? '');
            const check = !item.material_sku
              ? { text: 'Custom — not in inventory', cls: 'is-custom' }
              : inStock === null
              ? { text: 'Not found', cls: 'is-short' }
              : inStock >= item.quantity
              ? { text: 'Available', cls: 'is-ok' }
              : { text: `Short by ${item.quantity - inStock}`, cls: 'is-short' };
            return (
              <tr key={`${item.material_sku}-${i}`}>
                <td>{i + 1}</td>
                <td>{item.material_name || '—'}</td>
                <td>{item.material_sku || '—'}</td>
                <td className="num">{item.quantity} {unit}</td>
                {showStock && <td className="num">{inStock === null ? '—' : `${inStock} ${unit}`}</td>}
                {showStock && <td><span className={`mrf-check ${check.cls}`}>{check.text}</span></td>}
                {showCost && (
                  <td className="num">
                    {costs[i]?.amount !== undefined ? money(costs[i].amount) : '—'}
                    {(costs[i]?.batches.length ?? 0) > 0 && (
                      <small>{costs[i].batches.map((b) => `#${b.batch_no} × ${b.quantity} @ ${money(b.unit_price)}`).join(' + ')}</small>
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Items that inventory cannot cover right now (linked SKUs only). */
function mrfShortages(row: EntityRow, materials: EntityRow[]): string[] {
  return mrfItems(row)
    .filter((item) => item.material_sku)
    .flatMap((item) => {
      const material = materials.find((m) => String(m.sku) === item.material_sku && !m.archived);
      const inStock = material ? usableStock(material) : 0;
      return inStock >= item.quantity ? [] : [`${item.material_name}: ${inStock} available, ${item.quantity} requested`];
    });
}

/**
 * Workflow buttons for one MRF, by role and step:
 *   General Manager   — Review & Approve / Reject (for GM approval; stock is checked here)
 *   Inventory Officer — Release (approved)
 */
function MrfWorkflowActions({ c }: { c: RowActionCtx }) {
  const { user } = useAuth();
  const { notify } = useToast();
  const { stats } = useStats();
  const role = user!.role;
  const status = String(c.row.status);
  const [review, setReview] = useState<'approve' | 'release' | null>(null);
  const [saving, setSaving] = useState(false);

  if (c.archived) return null;

  const move = async (to: string, done: string) => {
    setSaving(true);
    try {
      await resourceService.update('material-requests', String(c.row.id), { status: to });
      notify(done);
      setReview(null);
      await c.reload();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not update the request.', 'error');
    } finally {
      setSaving(false);
    }
  };
  const reject = () => {
    if (window.confirm(`Reject ${String(c.row.ref_code)}? The team leader will need to file a new request.`)) {
      void move('rejected', `${String(c.row.ref_code)} rejected.`);
    }
  };

  const shortages = review ? mrfShortages(c.row, stats.materials) : [];
  const step = review === 'approve'
    ? { title: 'Approve Material Request', submit: 'Approve', to: 'approved', done: 'Approved — sent to the Inventory Officer for release.', blocked: shortages.length > 0 }
    : { title: 'Release Materials', submit: 'Mark Released', to: 'released', done: 'Materials released.', blocked: false };

  return (
    <>
      {role === 'general-manager' && (status === 'pending' || status === 'verified') && (
        <button className="btn-action btn-restock" disabled={c.busy || saving} onClick={() => setReview('approve')}>Review &amp; Approve</button>
      )}
      {role === 'inventory-officer' && status === 'approved' && (
        <button className="btn-action btn-restock" disabled={c.busy || saving} onClick={() => setReview('release')}>Release</button>
      )}

      {review && (
        <Modal
          title={`${step.title} — ${String(c.row.ref_code ?? '')}`}
          open
          wide
          onClose={() => setReview(null)}
          onSubmit={step.blocked ? undefined : () => void move(step.to, step.done)}
          submitText={step.submit}
          submitting={saving}
        >
          <dl className="detail-list">
            <DetailRow label="Job Order">{String(c.row.job_order_ref || '—')}</DetailRow>
            <DetailRow label="Requested By">{String(c.row.requested_by ?? '—')}</DetailRow>
            {String(c.row.verified_by ?? '') && <DetailRow label="Stock Verified By">{`${String(c.row.verified_by)} · ${dateShort(c.row.verified_at)}`}</DetailRow>}
            {String(c.row.approved_by ?? '') && <DetailRow label="Approved By">{`${String(c.row.approved_by)} · ${dateShort(c.row.approved_at)}`}</DetailRow>}
          </dl>
          <p className="detail-section-title">Materials ({mrfItems(c.row).length})</p>
          <MrfItemsTable row={c.row} showStock={review !== 'release'} />
          {step.blocked && (
            <p className="mrf-review-warning">
              Not enough stock for: {shortages.join('; ')}. Reject this request, or restock first.
            </p>
          )}
          {review !== 'release' && (
            <div className="mrf-review-reject">
              <button type="button" className="btn-danger" disabled={saving} onClick={reject}>Reject Request</button>
            </div>
          )}
        </Modal>
      )}
    </>
  );
}

/**
 * Row-level status control for general / purchase requests.
 *
 * Approval workflow:
 *   Pending → Approved (GM only) → Released (Inventory Officer)
 *          ↘ Rejected  (GM only)
 */
function RequestStatusActions({
  c,
  canApprove,
  canRelease,
}: {
  c: RowActionCtx;
  canApprove: boolean;  // GM only — can approve or reject
  canRelease: boolean;  // Inventory Officer — can only release an already-approved request
}) {
  const t = String(c.row.request_type ?? 'mrf');
  return (
    <>
      {/* GM: can approve or reject (full status options) */}
      {canApprove && !c.archived && (
        <StatusSelect
          value={String(c.row.status)}
          options={requestStatusOptions(t)}
          disabled={c.busy}
          onChange={(s) => void c.update({ status: s })}
        />
      )}
      {/* Inventory Officer: can only release a GM-approved request */}
      {!canApprove && canRelease && !c.archived && String(c.row.status) === 'approved' && (
        <StatusSelect
          value={String(c.row.status)}
          options={[
            { value: 'approved', label: 'Approved' },
            { value: 'released', label: 'Released' },
          ]}
          disabled={c.busy}
          onChange={(s) => void c.update({ status: s })}
        />
      )}
    </>
  );
}

/**
 * Unified Requests module — MRF, General, and Purchase requests in one table.
 * Replaces MaterialRequestsModule, SupplyRequestsModule, and PurchaseRequestsModule.
 */
export function RequestsModule({ filter, title }: ModuleProps & { title?: string }) {
  const { user } = useAuth();
  const { stats } = useStats();
  const role = user!.role;
  const canWrite = WRITE['material-requests'].includes(role);
  // General / purchase requests: GM approves or rejects; Inventory Officer
  // releases. MRFs have their own step buttons (MrfWorkflowActions).
  const canApprove = role === 'general-manager';
  const canRelease = role === 'inventory-officer';

  // The General Manager sees everything. The Inventory Officer works every MRF
  // plus their own requests. Everyone else sees only their own requests.
  const isGM = role === 'general-manager';
  const isMine = (row: EntityRow) =>
    // Match by stored ID first; fall back to name for legacy rows.
    String(row.requested_by_id ?? '').trim() === user!.id ||
    String(row.requested_by ?? '').trim().toLowerCase() === user!.fullName.trim().toLowerCase();
  const rowFilter = isGM
    ? undefined
    : role === 'inventory-officer'
    ? (row: EntityRow) => isMrfRow(row) || isMine(row)
    : isMine;

  const columns: ModuleColumn[] = [
    { header: 'Ref', cell: (r) => ({ text: String(r.ref_code), strong: true }) },
    {
      header: 'Type',
      cell: (r) => {
        const t = String(r.request_type ?? 'mrf');
        if (t === 'mrf') return 'MRF';
        if (t === 'purchase') return 'Purchase';
        return 'General';
      },
    },
    { header: 'Item', cell: (r) => (isMrfRow(r) ? mrfItemsSummary(r) : String(r.material_name ?? r.material_sku ?? '')) },
    {
      header: 'Qty',
      cell: (r) => {
        const n = isMrfRow(r) ? mrfItems(r).length : 1;
        return n > 1 ? `${n} items` : `${r.quantity ?? 0}${r.unit ? ` ${r.unit}` : ''}`.trim();
      },
    },
    {
      // Live stock check while an MRF is still waiting — after GM approval the
      // stock is already reserved, so there is nothing left to check.
      header: 'Stock',
      cell: (r) => {
        if (!isMrfRow(r) || !['pending', 'verified'].includes(String(r.status))) return '—';
        const short = mrfShortages(r, stats.materials).length;
        return short
          ? { text: `Short (${short} item${short === 1 ? '' : 's'})`, status: 'overdue' }
          : { text: 'Stock OK', status: 'paid' };
      },
    },
    {
      header: 'Details',
      cell: (r) => {
        const t = String(r.request_type ?? 'mrf');
        if (t === 'mrf') return String(r.job_order_ref ?? '—');
        if (t === 'purchase') return String(r.total_cost ? `₱ ${Number(r.total_cost).toLocaleString('en-PH', { minimumFractionDigits: 2 })}` : '—');
        return String(r.reason ?? '—');
      },
    },
    { header: 'Requested By', cell: (r) => String(r.requested_by ?? '—') },
    { header: 'Status', cell: (r) => ({ text: requestStatusLabel(r), status: statusTone(r.status) }) },
  ];

  return (
    <LiveModule
      entity="material-requests"
      title={title ?? 'Requests'}
      createLabel="New Request"
      columns={columns}
      tableClassName="requests-table"
      fields={[]}
      canWrite={canWrite}
      filter={filter}
      rowFilter={rowFilter}
      renderCreate={({ reload }) => <RequestButton onCreated={reload} />}
      metrics={(rows) => [
        metric('req1', 'Total Requests', String(rows.length), 'file-input', 'customers'),
        metric('req2', 'Awaiting Review', count(rows, (r) => r.status === 'pending' || r.status === 'verified'), 'clock', 'revenue'),
        metric('req3', 'Approved / For Release', count(rows, (r) => r.status === 'approved'), 'check-circle', 'profit'),
        metric('req4', 'Released / Received', count(rows, (r) => r.status === 'released' || r.status === 'received'), 'package-check', 'invoices'),
      ]}
      actions={(c) => {
        const t = String(c.row.request_type ?? 'mrf');
        return (
          <div className="req-actions">
            <div className="req-actions-top">
              <ViewAction title={`Request ${c.row.ref_code}`} wide>
              <dl className="detail-list">
                <DetailRow label="Reference">{String(c.row.ref_code ?? '')}</DetailRow>
                <DetailRow label="Type">
                  {t === 'mrf' ? 'Material Request Form (MRF)' : t === 'purchase' ? 'Purchase Request' : 'General Request'}
                </DetailRow>
                {!isMrfRow(c.row) && (<>
                  <DetailRow label="Item">{String(c.row.material_name ?? c.row.material_sku ?? '—')}</DetailRow>
                  {String(c.row.material_sku ?? '') && <DetailRow label="SKU">{String(c.row.material_sku)}</DetailRow>}
                  <DetailRow label="Quantity">{`${c.row.quantity ?? 0}${c.row.unit ? ` ${c.row.unit}` : ''}`}</DetailRow>
                </>)}
                {/* MRF fields */}
                {String(c.row.job_order_ref ?? '') && <DetailRow label="Job Order">{String(c.row.job_order_ref)}</DetailRow>}
                {/* General fields */}
                {String(c.row.reason ?? '') && <DetailRow label="Reason">{String(c.row.reason)}</DetailRow>}
                {/* Estimated total for general requests linked to inventory */}
                {t === 'general' && Number(c.row.total_cost ?? 0) > 0 && (
                  <DetailRow label="Estimated Total">{money(c.row.total_cost)}</DetailRow>
                )}
                {/* Purchase fields */}
                {t === 'purchase' && (<>
                  {String(c.row.category ?? '') && <DetailRow label="Category">{String(c.row.category)}</DetailRow>}
                  {String(c.row.description ?? '') && <DetailRow label="Description">{String(c.row.description)}</DetailRow>}
                  {Number(c.row.min_level ?? 0) > 0 && <DetailRow label="Min Level">{String(c.row.min_level)}</DetailRow>}
                  {Number(c.row.weight_kg ?? 0) > 0 && <DetailRow label="Weight">{`${c.row.weight_kg} kg`}</DetailRow>}
                  {String(c.row.size ?? '') && <DetailRow label="Size">{String(c.row.size)}</DetailRow>}
                  {String(c.row.color ?? '') && <DetailRow label="Color">{String(c.row.color)}</DetailRow>}
                  <DetailRow label="Unit Price">{money(c.row.unit_price)}</DetailRow>
                  <DetailRow label="Total Cost">{money(c.row.total_cost)}</DetailRow>
                  <DetailRow label="Source">{titleCase(c.row.source ?? 'external')}</DetailRow>
                  <DetailRow label="Supplier">{String(c.row.supplier ?? '—')}</DetailRow>
                  {String(c.row.justification ?? '') && <DetailRow label="Justification">{String(c.row.justification)}</DetailRow>}
                </>)}
                <DetailRow label="Requested By">{String(c.row.requested_by ?? '—')}</DetailRow>
                <DetailRow label="Status">{requestStatusLabel(c.row)}</DetailRow>
                <DetailRow label="Submitted On">{dateShort(c.row.created_at)}</DetailRow>
                {String(c.row.verified_by ?? '') && <DetailRow label="Stock Verified By">{`${String(c.row.verified_by)} · ${dateShort(c.row.verified_at)}`}</DetailRow>}
                {String(c.row.approved_by ?? '') && <DetailRow label="Approved By">{`${String(c.row.approved_by)} · ${dateShort(c.row.approved_at)}`}</DetailRow>}
                {String(c.row.released_by ?? '') && <DetailRow label="Released By">{`${String(c.row.released_by)} · ${dateShort(c.row.released_at)}`}</DetailRow>}
              </dl>
              {isMrfRow(c.row) && (
                <>
                  <p className="detail-section-title">Materials ({mrfItems(c.row).length})</p>
                  <MrfItemsTable row={c.row} showStock={['pending', 'verified'].includes(String(c.row.status))} />
                </>
              )}
            </ViewAction>
            {canWrite && (
              isMrfRow(c.row)
                ? <MrfWorkflowActions c={c} />
                : <RequestStatusActions c={c} canApprove={canApprove} canRelease={canRelease} />
            )}
            </div>
            {(role === 'general-manager' || role === 'inventory-officer') && <ArchiveBtn c={c} />}
          </div>
        );
      }}
    />
  );
}

// Legacy aliases
export const MaterialRequestsModule = RequestsModule;
export const PurchaseRequestsModule = RequestsModule;

/* ------------------------------------------------------- Assets + Health */
const CONDITION = [
  { value: 'good', label: 'Good' },
  { value: 'needs_maintenance', label: 'Needs Maintenance' },
  { value: 'needs_replacement', label: 'Needs Replacement' },
  { value: 'dispose', label: 'Dispose' },
];

export function AssetsModule({ filter, title }: ModuleProps & { title?: string }) {
  const { user } = useAuth();
  const role = user!.role;
  const canWrite = WRITE.assets.includes(role);

  const columns: ModuleColumn[] = [
    { header: 'Tag', cell: (r) => ({ text: String(r.asset_tag), strong: true }) },
    { header: 'Asset', cell: (r) => String(r.name ?? '') },
    { header: 'Type', cell: (r) => String(r.type ?? '—') },
    { header: 'Location', cell: (r) => String(r.location ?? '—') },
    { header: 'Health', cell: (r) => ({ text: `${r.health_score ?? '—'} · ${r.health_label ?? ''}`.trim(), status: statusTone(r.health_label) }) },
    { header: 'Remaining', cell: (r) => `${r.remaining_years ?? 0} yrs` },
  ];

  const fields: ModuleField[] = [
    { name: 'name', label: 'Asset Name', placeholder: 'e.g. Distribution Main A' },
    { name: 'type', label: 'Type', placeholder: 'Pipe / Pump / Meter / Valve' },
    { name: 'location', label: 'Location', kind: 'address' },
    { name: 'install_date', label: 'Installation Date', kind: 'date', allowPast: true },
    { name: 'expected_lifespan_years', label: 'Expected Lifespan (years)', kind: 'number', default: '10' },
    { name: 'last_maintenance', label: 'Last Maintenance', kind: 'date', allowPast: true },
    { name: 'condition', label: 'Condition', kind: 'select', optionList: CONDITION },
  ];

  return (
    <LiveModule
      entity="assets"
      title={title ?? 'Asset Lifecycle Monitoring'}
      createLabel="Register Asset"
      columns={columns}
      tableClassName="gm-incidents-table assets-table"
      fields={fields}
      canWrite={canWrite}
      filter={filter}
      metrics={(rows) => [
        metric('a1', 'Total Assets', String(rows.length), 'box', 'customers'),
        metric('a2', 'Needs Attention', count(rows, (r) => r.condition === 'needs_maintenance' || r.condition === 'needs_replacement'), 'wrench', 'revenue'),
        metric('a3', 'Critical', count(rows, (r) => Number(r.health_score) < 15 || r.condition === 'dispose'), 'alert-triangle', 'profit'),
        metric('a4', 'Healthy', count(rows, (r) => Number(r.health_score) >= 70), 'shield-check', 'invoices'),
      ]}
      actions={
        canWrite
          ? (c) => (
              <>
                <ViewAction title={`Asset ${c.row.asset_tag}`} wide>
                  <p className="detail-section-title">Asset Details</p>
                  <dl className="detail-list">
                    <DetailRow label="Asset Tag">{String(c.row.asset_tag ?? '')}</DetailRow>
                    <DetailRow label="Asset Name">{String(c.row.name ?? '')}</DetailRow>
                    <DetailRow label="Type">{String(c.row.type ?? '—')}</DetailRow>
                    <DetailRow label="Location">{String(c.row.location ?? '—')}</DetailRow>
                    <DetailRow label="Job Order">{String(c.row.job_order_ref || '—')}</DetailRow>
                    <DetailRow label="Installation Date">{dateShort(c.row.install_date)}</DetailRow>
                    <DetailRow label="Last Maintenance">{dateShort(c.row.last_maintenance)}</DetailRow>
                    <DetailRow label="Expected Lifespan">{`${c.row.expected_lifespan_years ?? 0} years`}</DetailRow>
                    <DetailRow label="Remaining Lifespan">{`${c.row.remaining_years ?? 0} years`}</DetailRow>
                    <DetailRow label="Condition">{titleCase(c.row.condition)}</DetailRow>
                    <DetailRow label="Health">{`${c.row.health_score ?? '—'} · ${c.row.health_label ?? ''}`.trim()}</DetailRow>
                    <DetailRow label="Recommended Action">{String(c.row.recommendation ?? '—')}</DetailRow>
                  </dl>
                </ViewAction>
                {!c.archived && <StatusSelect value={String(c.row.condition)} options={CONDITION} disabled={c.busy} onChange={(s) => c.update({ condition: s })} />}
                <EditBtn c={c} />
                <ArchiveBtn c={c} />
              </>
            )
          : undefined
      }
    />
  );
}

/* -------------------------------------------------------------- Advisories */
const ADVISORY_STATUS = [
  { value: 'draft', label: 'Draft' },
  { value: 'approved', label: 'Approved & Published' },
];
const ADVISORY_TYPE_BADGE: Record<string, BadgeTone> = { emergency: 'high', interruption: 'medium', maintenance: 'low' };

/** Advisory type labels for display inside the view modal. */
const ADVISORY_TYPE_LABEL: Record<string, string> = {
  maintenance: 'Scheduled Maintenance',
  interruption: 'Service Interruption',
  emergency: 'Emergency',
};

/**
 * Read-only modal that shows the full advisory details and lets the
 * Commercial Department share it directly to Facebook.
 */
function ViewAdvisoryModal({ row, onClose }: { row: EntityRow; onClose: () => void }) {
  const { notify } = useToast();
  const typeLabel = ADVISORY_TYPE_LABEL[String(row.type)] ?? titleCase(row.type);
  const typeEmoji =
    row.type === 'emergency' ? '🚨' : row.type === 'interruption' ? '⚠️' : '🔧';
  const [copied, setCopied] = useState(false);

  /**
   * Build the Facebook post text — bilingual (Filipino + English), structured.
   *
   * Format:
   *   [emoji] [TYPE] — SERVICE ADVISORY
   *   Maynilad Water Services – Boac, Marinduque
   *
   *   📢 [Title]
   *   📍 Affected Area: [area]
   *   📅 Date Issued: [date]
   *
   *   [body]
   *
   *   Para sa mga katanungan...
   *   #MayniladBoac #ServiceAdvisory #[Type]
   */
  const buildPostText = (): string => {
    const dateIssued = new Date(
      String(row.published_at ?? row.created_at),
    ).toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric' });

    const typeTag = String(row.type ?? '').replace(/[^a-zA-Z]/g, '');
    const tag = typeTag.charAt(0).toUpperCase() + typeTag.slice(1);

    return [
      `${typeEmoji} ${typeLabel.toUpperCase()} — SERVICE ADVISORY`,
      `Maynilad Water Services – Boac, Marinduque`,
      ``,
      `📢 ${String(row.title)}`,
      `📍 Affected Area: ${String(row.area ?? 'To be announced')}`,
      `📅 Date Issued: ${dateIssued}`,
      ``,
      String(row.body ?? ''),
      ``,
      `Nais naming ipaabot ang aming paghingi ng paumanhin para sa abot-kamay na abala.`,
      `We apologize for any inconvenience this may cause.`,
      ``,
      `Para sa mga katanungan, makipag-ugnayan sa aming opisina.`,
      `For inquiries, please contact our office.`,
      ``,
      `#MayniladBoac #ServiceAdvisory #${tag}`,
    ].join('\n');
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(buildPostText());
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    } catch {
      notify('Hindi ma-kopya ang text. I-copy mo manually mula sa preview.', 'error');
    }
  };

  const postText = buildPostText();

  return (
    <Modal
      title="Service Advisory"
      open
      wide
      onClose={onClose}
    >
      {/* Type + Status banner */}
      <div className={`adv-modal-banner adv-modal-banner--${String(row.type)}`}>
        <span className="adv-modal-banner-emoji">{typeEmoji}</span>
        <div>
          <p className="adv-modal-banner-type">{typeLabel}</p>
          <p className="adv-modal-banner-status">
            {row.status === 'published' ? 'Published' : 'Approved & Published'}
          </p>
        </div>
      </div>

      {/* Details grid */}
      <dl>
        <div className="detail-row">
          <dt>Title</dt>
          <dd className="adv-modal-title">{String(row.title)}</dd>
        </div>
        <div className="detail-row">
          <dt>Affected Area</dt>
          <dd>{String(row.area ?? '—')}</dd>
        </div>
        <div className="detail-row">
          <dt>Date Issued</dt>
          <dd>{dateShort(row.published_at ?? row.created_at)}</dd>
        </div>
        <div className="detail-row">
          <dt>Details</dt>
          <dd className="adv-modal-body-text">{String(row.body ?? '—')}</dd>
        </div>
      </dl>

      {/* Post preview */}
      <div className="adv-modal-preview">
        <div className="adv-modal-preview-header">
          <span className="adv-modal-preview-label">Post Preview</span>
          <span className="adv-modal-preview-hint">Ready to paste on Facebook</span>
        </div>
        <pre className="adv-modal-preview-text">{postText}</pre>
      </div>

      {/* Copy button */}
      <button
        type="button"
        className={`adv-modal-copy-btn${copied ? ' is-copied' : ''}`}
        onClick={handleCopy}
      >
        {copied ? (
          <>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
            Nakopya! I-paste na sa Facebook
          </>
        ) : (
          <>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            Copy Post Text
          </>
        )}
      </button>
    </Modal>
  );
}

export function AdvisoriesModule({ filter, readOnly = false, title }: ModuleProps & { readOnly?: boolean; title?: string }) {
  const { user } = useAuth();
  const role = user!.role;
  const canWrite = !readOnly && WRITE.advisories.includes(role);
  // Only the General Manager can approve/publish advisories.
  // Technical-team can only create (always draft) and edit content — no status control.
  const canApprove = role === 'general-manager';
  // Commercial Department can view approved/published advisories and share them.
  const isCommercial = role === 'commercial-department';

  const [viewRow, setViewRow] = useState<EntityRow | null>(null);

  const columns: ModuleColumn[] = [
    { header: 'Title', cell: (r) => ({ text: String(r.title), strong: true }) },
    { header: 'Area', cell: (r) => String(r.area ?? '—') },
    { header: 'Type', cell: (r) => badgeCell(titleCase(r.type), ADVISORY_TYPE_BADGE[String(r.type)] ?? 'low') },
    { header: 'Status', cell: (r) => statusCell(r.status) },
    { header: 'Created', cell: (r) => dateShort(r.created_at) },
  ];

  const fields: ModuleField[] = [
    { name: 'title', label: 'Title', placeholder: 'Advisory headline' },
    { name: 'body', label: 'Details', kind: 'textarea', placeholder: 'Advisory details…' },
    { name: 'area', label: 'Affected Area', placeholder: 'Brgy. / Poblacion' },
    { name: 'type', label: 'Type', kind: 'select', optionList: [{ value: 'maintenance', label: 'Scheduled Maintenance' }, { value: 'interruption', label: 'Service Interruption' }, { value: 'emergency', label: 'Emergency' }] },
    // GM can set status on create; technical-team always creates as draft (field hidden).
    ...(canApprove ? [{ name: 'status', label: 'Status', kind: 'select' as const, optionList: ADVISORY_STATUS }] : []),
  ];

  /** Whether a row is approved/published — only these get the View button. */
  const isPublished = (row: EntityRow) =>
    row.status === 'approved' || row.status === 'published';

  return (
    <>
      <LiveModule
        entity="advisories"
        title={title ?? 'Service Advisory Management'}
        createLabel="Create Advisory"
        columns={columns}
        fields={fields}
        // Technical-team always creates as draft regardless of what the form sends.
        prepareValues={!canApprove ? (values) => ({ ...values, status: 'draft' }) : undefined}
        canWrite={canWrite}
        filter={filter}
        rowFilter={readOnly ? (r) => isPublished(r) : undefined}
        actions={
          canWrite || isCommercial
            ? (c) => (
                <>
                  {/* Only GM sees the approve/publish dropdown */}
                  {canApprove && !c.archived && (
                    <StatusSelect
                      value={String(c.row.status)}
                      options={ADVISORY_STATUS}
                      disabled={c.busy}
                      onChange={(s) => c.update({ status: s })}
                    />
                  )}
                  {/* View button — shown to Commercial Department for approved/published advisories */}
                  {isCommercial && isPublished(c.row) && (
                    <button
                      className="btn-action btn-view"
                      disabled={c.busy}
                      onClick={() => setViewRow(c.row)}
                    >
                      View
                    </button>
                  )}
                  {canWrite && <EditBtn c={c} />}
                  {canWrite && <ArchiveBtn c={c} />}
                </>
              )
            : undefined
        }
      />

      {/* View Advisory modal — shown when a row is selected */}
      {viewRow && (
        <ViewAdvisoryModal row={viewRow} onClose={() => setViewRow(null)} />
      )}
    </>
  );
}

/* ----------------------------------------------------- Users (admin only) */

/** Default job level titles per role — what someone holds when first assigned. */
const JOB_LEVEL_DEFAULTS: Record<string, string[]> = {
  'zone-specialist':   ['Junior Zone Specialist', 'Senior Zone Specialist'],
  'technical-team':    ['Junior Technician', 'Senior Technician'],
  'inventory-officer': ['Junior Inventory Officer', 'Senior Inventory Officer'],
  'contractor':        ['Junior Contractor', 'Senior Contractor'],
  'inhouse-team':      ['Junior In-house Technician', 'Senior In-house Technician'],
  'general-manager':   ['General Manager'],
};

/** Roles that can have a job level (customers and GMs are excluded from manual editing). */
const JOB_LEVEL_ROLES = new Set(['zone-specialist', 'technical-team', 'inventory-officer', 'contractor', 'inhouse-team']);

interface UserRow {
  id: string;
  fullName: string;
  email: string;
  role: string;
  jobLevel?: string | null;
  createdAt: string;
  startDate?: string | null;
  isArchived?: boolean;
  barangay?: string;
}
const BLANK_USER = { fullName: '', email: '', password: '', role: 'customer', startDate: '' };
const DEFAULT_TEMPORARY_PASSWORD = 'Password123';

export function UsersPanel({ filter }: ModuleProps) {
  const { notify } = useToast();
  const [rows, setRows] = useState<UserRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [form, setForm] = useState(BLANK_USER);
  const [showArchived, setShowArchived] = useState(false);
  const [showTemporaryPassword, setShowTemporaryPassword] = useState(false);
  const [roleFilter, setRoleFilter] = useState<string>('all');

  // Job-level edit modal state
  const [jobLevelTarget, setJobLevelTarget] = useState<UserRow | null>(null);
  const [jobLevelValue, setJobLevelValue] = useState('');
  const [savingJobLevel, setSavingJobLevel] = useState(false);

  const load = () =>
    api
      .get<{ data: UserRow[] }>('/users')
      .then((r) => setRows(r.data))
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Failed to load users.'));

  useEffect(() => {
    load();
  }, []);

  const createUser = async () => {
    setSubmitting(true);
    try {
      await api.post('/users', form);
      notify('User account created successfully!');
      setOpen(false);
      setForm(BLANK_USER);
      setShowTemporaryPassword(false);
      await load();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not create user.', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const changeRole = async (id: string, role: string) => {
    setBusyId(id);
    try {
      await api.patch(`/users/${id}/role`, { role });
      notify('Role updated! Email confirmation will be sent.');
      await load();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not update role.', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const archiveUser = async (id: string) => {
    setBusyId(id);
    try {
      await api.patch(`/users/${id}/archive`, {});
      notify('User archived (resigned). Account preserved in audit trail.');
      await load();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not archive user.', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const restoreUser = async (id: string) => {
    setBusyId(id);
    try {
      await api.patch(`/users/${id}/restore`, {});
      notify('User restored successfully!');
      await load();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not restore user.', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const openJobLevelModal = (u: UserRow) => {
    setJobLevelTarget(u);
    setJobLevelValue(u.jobLevel ?? JOB_LEVEL_DEFAULTS[u.role]?.[0] ?? '');
  };

  const saveJobLevel = async () => {
    if (!jobLevelTarget || !jobLevelValue.trim()) return;
    setSavingJobLevel(true);
    try {
      await api.patch(`/users/${jobLevelTarget.id}/job-level`, { jobLevel: jobLevelValue.trim() });
      notify(`Job level updated to "${jobLevelValue.trim()}".`);
      setJobLevelTarget(null);
      await load();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not update job level.', 'error');
    } finally {
      setSavingJobLevel(false);
    }
  };

  const roleOptions = ROLES.map((r) => ({ value: r.value, label: r.label }));

  const openCreateUser = () => {
    setForm({ ...BLANK_USER, password: DEFAULT_TEMPORARY_PASSWORD });
    setShowTemporaryPassword(false);
    setOpen(true);
  };

  const closeCreateUser = () => {
    setOpen(false);
    setShowTemporaryPassword(false);
  };

  // Roles that actually appear in the user list (excluding customer for the filter bar)
  const staffRoles = ROLES.filter((r) => r.value !== 'customer');
  const roleFilteredRows = rows.filter((u) => {
    if (showArchived ? !u.isArchived : u.isArchived) return false;
    if (roleFilter === 'all') return true;
    return u.role === roleFilter;
  });

  const table = useMemo(
    () => ({
      id: 'users',
      columns: ['Name', 'Email', 'Role', 'Job Level', 'Start Date', 'Status'],
      rows: roleFilteredRows.map((u) => ({
        id: u.id,
        cells: [
          { text: u.fullName, strong: true } as TableCell,
          { text: u.email },
          badgeCell(titleCase(u.role), 'low'),
          { text: u.jobLevel ?? (JOB_LEVEL_DEFAULTS[u.role]?.[0] ?? '—') },
          { text: u.startDate ? dateShort(u.startDate) : '—' },
          u.isArchived ? badgeCell('Archived', 'high') : { text: 'Active', status: 'paid' as StatusTone },
        ],
      })),
    }),
    [roleFilteredRows],
  );

  return (
    <>
      {/* Role filter bar */}
      <div className="quick-filter-bar" aria-label="Filter by role">
        <button type="button" className={roleFilter === 'all' ? 'active' : ''} onClick={() => setRoleFilter('all')}>
          All Roles
        </button>
        {staffRoles.map((r) => (
          <button key={r.value} type="button" className={roleFilter === r.value ? 'active' : ''} onClick={() => setRoleFilter(r.value)}>
            {r.label}
            <strong>{rows.filter((u) => u.role === r.value && !u.isArchived).length}</strong>
          </button>
        ))}
      </div>

      <PanelHead
        title="User Management"
        action={
          <div style={{ display: 'flex', gap: 8 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
              Show Archived
            </label>
            <ActionButton label="Add User" icon="user-plus" onClick={openCreateUser} />
          </div>
        }
      />
      {error ? (
        <p style={{ color: '#e25577' }}>{error}</p>
      ) : (
        <DataTable
          table={table}
          filter={filter}
          actionLabel="Action"
          className=" users-table"
          renderActions={(id) => {
            const u = rows.find((x) => x.id === id);
            if (!u) return null;
            const busy = busyId === id;
            return (
              <div className="user-actions">
                <StatusSelect
                  value={u.role}
                  options={roleOptions}
                  disabled={busy}
                  onChange={(role) => changeRole(id, role)}
                />
                <div className="user-action-btns">
                  {JOB_LEVEL_ROLES.has(u.role) && !u.isArchived && (
                    <button className="btn-action" disabled={busy} onClick={() => openJobLevelModal(u)}>
                      Set Level
                    </button>
                  )}
                  {u.isArchived ? (
                    <button className="btn-action btn-restore" disabled={busy} onClick={() => restoreUser(id)}>
                      Restore
                    </button>
                  ) : (
                    <button className="btn-action btn-archive" disabled={busy} onClick={() => archiveUser(id)}>
                      Resign
                    </button>
                  )}
                </div>
              </div>
            );
          }}
        />
      )}

      {/* Job Level Modal */}
      {jobLevelTarget && (
        <Modal
          title={`Job Level — ${jobLevelTarget.fullName}`}
          open
          onClose={() => setJobLevelTarget(null)}
          onSubmit={saveJobLevel}
          submitText="Save"
          submitting={savingJobLevel}
        >
          <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--muted)' }}>
            Role: <strong>{titleCase(jobLevelTarget.role)}</strong>
          </p>
          <div className="form-group">
            <label>Job Level</label>
            <select
              value={jobLevelValue}
              onChange={(e) => setJobLevelValue(e.target.value)}
            >
              {(JOB_LEVEL_DEFAULTS[jobLevelTarget.role] ?? []).map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
            </select>
          </div>
        </Modal>
      )}

      {open && (
        <Modal title="Add Staff User" open onClose={closeCreateUser} onSubmit={createUser} submitText="Create User" submitting={submitting}>
          <div className="form-group">
            <label>Full Name</label>
            <input value={form.fullName} onChange={(e) => setForm((f) => ({ ...f, fullName: e.target.value }))} placeholder="Full name" />
          </div>
          <div className="form-group">
            <label>Email</label>
            <input type="email" value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} placeholder="name@flowguard.ph" />
          </div>
          <div className="form-group">
            <label>Temporary Password</label>
            <div className="dashboard-password-field">
              <input
                type={showTemporaryPassword ? 'text' : 'password'}
                value={form.password}
                onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
                placeholder="Min. 6 characters"
                autoComplete="new-password"
              />
              <button
                type="button"
                onClick={() => setShowTemporaryPassword((visible) => !visible)}
                aria-label={showTemporaryPassword ? 'Hide temporary password' : 'Show temporary password'}
                title={showTemporaryPassword ? 'Hide password' : 'Show password'}
              >
                {showTemporaryPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          </div>
          <div className="form-group">
            <label>Start Date (Join Date)</label>
            <input type="date" value={form.startDate} onChange={(e) => setForm((f) => ({ ...f, startDate: e.target.value }))} />
          </div>
          <div className="form-group">
            <label>Role</label>
            <select value={form.role} onChange={(e) => setForm((f) => ({ ...f, role: e.target.value }))}>
              {ROLES.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>
          </div>
          <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 8 }}>
            A confirmation email will be sent to the user upon account creation and role changes.
          </p>
        </Modal>
      )}
    </>
  );
}

/* ------------------------------------------------------- Audit Log (read-only) */
const ACTION_BADGE: Record<string, BadgeTone> = {
  register: 'low',
  admin_create_user: 'low',
  role_change: 'medium',
  resign: 'high',
  reactivate: 'low',
  profile_update: 'medium',
  password_change: 'medium',
  otp_enabled: 'low',
  otp_disabled: 'medium',
  create: 'low',
  update: 'medium',
  delete: 'high',
  leftover_log: 'medium',
};
/** Audit action names as shown on screen; the stored names stay the same. */
const ACTION_LABEL: Record<string, string> = { leftover_log: 'Unused Materials Log' };
const auditActionLabel = (action: unknown): string => ACTION_LABEL[String(action ?? '')] ?? titleCase(action);

export function AuditLogsModule({ filter }: ModuleProps) {
  const columns: ModuleColumn[] = [
    { header: 'Timestamp', cell: (r) => dateShort(r.created_at) },
    { header: 'Action', cell: (r) => badgeCell(auditActionLabel(r.action), ACTION_BADGE[String(r.action)] ?? 'medium') },
    { header: 'Description', cell: (r) => {
      const d = r.details as Record<string, unknown> | null;
      if (d?.description) return String(d.description);
      // Fallback: construct from available data
      const actor = String(r.actor ?? 'System');
      const target = d?.target_name ? String(d.target_name) : '';
      return target ? `${actor} performed ${auditActionLabel(r.action)} on "${target}"` : `${actor} performed ${auditActionLabel(r.action)}`;
    }},
    { header: 'Time', cell: (r) => {
      if (!r.created_at) return '—';
      const d = new Date(String(r.created_at));
      return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    }},
  ];

  return (
    <LiveModule
      entity="audit-logs"
      title="Audit Log"
      columns={columns}
      fields={[]}
      canWrite={false}
      filter={filter}
      metrics={(rows) => [
        metric('al1', 'Total Entries', String(rows.length), 'scroll', 'customers'),
        metric('al2', 'Account Events', count(rows, (r) => ['register', 'admin_create_user', 'resign', 'reactivate'].includes(String(r.action))), 'users', 'revenue'),
        metric('al3', 'Security Events', count(rows, (r) => ['role_change', 'password_change', 'otp_enabled', 'otp_disabled'].includes(String(r.action))), 'shield', 'profit'),
        metric('al4', 'Profile Updates', count(rows, (r) => r.action === 'profile_update'), 'edit', 'invoices'),
      ]}
    />
  );
}

/* ---------------------------------------------------------- Suppliers */
const SUPPLIER_STATUS = [
  { value: 'active', label: 'Active' },
  { value: 'inactive', label: 'Inactive' },
];

export function SuppliersModule({ filter }: ModuleProps) {
  const { user } = useAuth();
  const canWrite = WRITE.suppliers.includes(user!.role);
  const columns: ModuleColumn[] = [
    { header: 'Supplier', cell: (r) => ({ text: String(r.name ?? ''), strong: true }) },
    { header: 'Contact Person', cell: (r) => String(r.contact_person ?? '—') },
    { header: 'Email', cell: (r) => String(r.email ?? '—') },
    { header: 'Phone', cell: (r) => String(r.phone ?? '—') },
    { header: 'Address', cell: (r) => String(r.address ?? '—') },
    { header: 'Status', cell: (r) => statusCell(r.status) },
  ];
  const fields: ModuleField[] = [
    { name: 'name', label: 'Supplier Name', placeholder: 'Registered business name' },
    { name: 'contact_person', label: 'Contact Person' },
    { name: 'email', label: 'Email' },
    { name: 'phone', label: 'Phone Number' },
    { name: 'address', label: 'Address', kind: 'textarea' },
    { name: 'notes', label: 'Notes', kind: 'textarea' },
    { name: 'status', label: 'Status', kind: 'select', optionList: SUPPLIER_STATUS },
  ];
  return (
    <LiveModule
      entity="suppliers"
      title="Supplier Profiles"
      createLabel="Add Supplier"
      columns={columns}
      fields={fields}
      canWrite={canWrite}
      filter={filter}
      metrics={(rows) => [
        metric('sp1', 'Total Suppliers', String(rows.length), 'users', 'customers'),
        metric('sp2', 'Active', count(rows, (r) => r.status !== 'inactive'), 'check-circle', 'profit'),
        metric('sp3', 'Inactive', count(rows, (r) => r.status === 'inactive'), 'archive', 'invoices'),
      ]}
      actions={canWrite ? (c) => <><EditBtn c={c} /><ArchiveBtn c={c} /></> : undefined}
    />
  );
}

/* ------------------------------------------------------- E-Billing / Payments */
const PAYMENT_STATUS = [
  { value: 'pending', label: 'Pending' },
  { value: 'paid', label: 'Paid' },
  { value: 'late', label: 'Late' },
  { value: 'overdue', label: 'Overdue' },
];

export function LegacyPaymentsModule({ filter }: ModuleProps) {
  const { user } = useAuth();
  const role = user!.role;
  const canWrite = WRITE.payments.includes(role);

  const columns: ModuleColumn[] = [
    { header: 'Ref', cell: (r) => ({ text: String(r.ref_code), strong: true }) },
    { header: 'Customer', cell: (r) => String(r.customer_name ?? '') },
    { header: 'Amount', cell: (r) => money(r.amount) },
    { header: 'Due Date', cell: (r) => dateShort(r.due_date) },
    { header: 'Paid Date', cell: (r) => dateShort(r.paid_date) },
    { header: 'Status', cell: (r) => statusCell(r.status) },
  ];

  const fields: ModuleField[] = [
    { name: 'customer_name', label: 'Customer Name' },
    { name: 'customer_email', label: 'Customer Email', placeholder: 'email@example.com' },
    { name: 'amount', label: 'Amount (₱)', kind: 'number' },
    { name: 'due_date', label: 'Due Date', kind: 'date' },
    { name: 'paid_date', label: 'Paid Date', kind: 'date' },
    { name: 'status', label: 'Status', kind: 'select', optionList: PAYMENT_STATUS },
    { name: 'notes', label: 'Notes', kind: 'textarea' },
  ];

  return (
    <LiveModule
      entity="payments"
      title="E-Billing & Payments"
      createLabel="Record Payment"
      columns={columns}
      fields={fields}
      canWrite={canWrite}
      filter={filter}
      metrics={(rows) => [
        metric('pay1', 'Total Records', String(rows.length), 'credit-card', 'customers'),
        metric('pay2', 'Paid', count(rows, (r) => r.status === 'paid'), 'check-circle', 'revenue'),
        metric('pay3', 'Late', count(rows, (r) => r.status === 'late'), 'clock', 'profit'),
        metric('pay4', 'Overdue', count(rows, (r) => r.status === 'overdue'), 'alert-triangle', 'invoices'),
      ]}
      actions={(c) => (
        <>
          <ViewAction title={`Payment ${c.row.ref_code}`} wide>
            <dl className="detail-list">
              <DetailRow label="Reference">{String(c.row.ref_code ?? '')}</DetailRow>
              <DetailRow label="Customer">{String(c.row.customer_name ?? '')}</DetailRow>
              <DetailRow label="Email">{String(c.row.customer_email ?? '—')}</DetailRow>
              <DetailRow label="Amount">{money(c.row.amount)}</DetailRow>
              <DetailRow label="Due Date">{dateShort(c.row.due_date)}</DetailRow>
              <DetailRow label="Paid Date">{dateShort(c.row.paid_date)}</DetailRow>
              <DetailRow label="Status">{titleCase(c.row.status)}</DetailRow>
              <DetailRow label="Notes">{String(c.row.notes ?? '—')}</DetailRow>
            </dl>
          </ViewAction>
          {canWrite && (
            <>
              {!c.archived && <StatusSelect value={String(c.row.status)} options={PAYMENT_STATUS} disabled={c.busy} onChange={(s) => c.update({ status: s })} />}
              <EditBtn c={c} />
              <ArchiveBtn c={c} />
            </>
          )}
        </>
      )}
    />
  );
}

const billingStatusLabel = (value: unknown): string => {
  const status = String(value ?? 'unpaid');
  if (status === 'pending') return 'Unpaid';
  if (status === 'for_verification') return 'For Verification';
  if (status === 'rejected') return 'Payment Rejected';
  if (status === PARTIALLY_PAID) return 'Partially Paid';
  return titleCase(status);
};

/* ------------------------------------------------- Partial payment (#3) */
/** Part of the bill is paid, the rest is still owed. The bill stays open for the next payment. */
const PARTIALLY_PAID = 'partially_paid';
/** The confirmed payments on a bill (verified online or recorded cash), oldest first. */
const installmentsOf = (bill: EntityRow): EntityRow[] => (Array.isArray(bill.installments) ? bill.installments as EntityRow[] : []);
/** How much of a bill has been confirmed paid so far. */
const paidSoFar = (bill: EntityRow): number => round2(installmentsOf(bill).reduce((sum, entry) => sum + (Number(entry.amount) || 0), 0));
/** What is still owed: the whole amount until a payment is confirmed, less each payment after. */
const balanceOf = (bill: EntityRow): number =>
  String(bill.status) === 'paid' ? 0 : Math.max(0, round2(Number(bill.amount ?? 0) - paidSoFar(bill)));
/** Some of the bill is paid, but not all of it. */
const isPartlyPaid = (bill: EntityRow): boolean => String(bill.status) !== 'paid' && paidSoFar(bill) > 0;
/** The Amount cell of a billing table: the bill's amount, with what is left under it once partly paid. */
const billAmountCell = (bill: EntityRow): TableCell =>
  ({ text: money(bill.amount), sub: isPartlyPaid(bill) ? `Balance ${money(balanceOf(bill))}` : undefined });
/** A customer can pay a bill in these states (all of it, or part of it). */
const PAYABLE = ['pending', 'unpaid', 'overdue', PARTIALLY_PAID];

/** The payments made on a bill so far, with what is still owed. */
function InstallmentsTable({ row }: { row: EntityRow }) {
  const list = installmentsOf(row);
  // A bill paid in full at once already shows that payment in its details.
  if (!list.length || (list.length === 1 && String(row.status) === 'paid')) return null;
  const withProof = list.map((entry, i) => ({ entry, i })).filter(({ entry }) => Array.isArray(entry.proof) && entry.proof.length > 0);
  return (
    <>
      <p className="detail-section-title">Payments Made</p>
      <div className="charges-readonly-wrap">
        <table className="charges-readonly-table installments-table">
          <thead><tr><th>#</th><th>Date</th><th>Method</th><th>Reference / OR</th><th>Confirmed By</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {list.map((entry, i) => (
              <tr key={i}>
                <td>{i + 1}</td>
                <td>{dateShort(entry.date)}</td>
                <td>{String(entry.method || '—')}</td>
                <td>{String(entry.reference || '—')}</td>
                <td>{String(entry.confirmed_by || '—')}</td>
                <td className="num">{money(entry.amount)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr><td colSpan={5}>Total Paid</td><td className="num">{money(paidSoFar(row))}</td></tr>
            <tr><td colSpan={5}>Remaining Balance</td><td className="num">{money(balanceOf(row))}</td></tr>
          </tfoot>
        </table>
      </div>
      {withProof.length > 0 && (
        <details className="installment-proofs">
          <summary>Proof of the online payments ({withProof.length})</summary>
          {withProof.map(({ entry, i }) => (
            <div key={i}>
              <small>Payment #{i + 1} · {dateShort(entry.date)} · {money(entry.amount)}</small>
              <ImageGallery images={entry.proof} />
            </div>
          ))}
        </details>
      )}
    </>
  );
}

/** Online methods a customer can pay with; cash is paid at the office and recorded by staff. */
const ONLINE_PAYMENT_METHODS = ['GCash', 'Maya', 'Bank Transfer'];
const CASH_WALK_IN = 'Cash (Walk-in)';
/** Chosen by the customer: they will pay in cash at the office. Staff then use Record Cash. */
const WALK_IN = 'Walk-in';
const isCashPayment = (row: EntityRow) => String(row.payment_method ?? '') === CASH_WALK_IN;
const isWalkInPending = (row: EntityRow) =>
  String(row.payment_method ?? '') === WALK_IN && !['paid', 'for_verification'].includes(String(row.status));

/* ------------------------------------------------------ Water Billing (#11) */
/** A monthly water bill the Commercial Department issues to a customer with a CAN. */
const isWaterBill = (row: EntityRow) => String(row.bill_type ?? '') === 'water';
/** A billing period ('2026-01-01') as "Jan 2026", or "January 2026" with month 'long'. */
const periodLabel = (v: unknown, month: 'short' | 'long' = 'short'): string => {
  const m = String(v ?? '').match(/^(\d{4})-(\d{2})/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, 1).toLocaleDateString('en-US', { month, year: 'numeric' }) : '—';
};
const cubicMeters = (v: unknown): string => `${Number(v ?? 0).toLocaleString('en-PH', { maximumFractionDigits: 2 })} cu.m.`;
/** What is still owed on a bill: all of it until a payment is confirmed, less each partial payment. */
const unpaidOf = balanceOf;
/** The current month as YYYY-MM: the default billing period, and the latest allowed. */
const thisMonth = (): string => localTodayISO().slice(0, 7);
const byPeriodDesc = (a: EntityRow, b: EntityRow) => String(b.billing_period ?? '').localeCompare(String(a.billing_period ?? ''));

/**
 * Total Unpaid of a customer's water bills, split as on the bill: the Latest
 * Unpaid is what is left on the newest bill, the Previous Unpaid what is left
 * on all the older ones.
 */
function waterUnpaid(bills: EntityRow[]): { previous: number; latest: number; total: number; latestBill?: EntityRow } {
  const [latestBill, ...older] = [...bills].sort(byPeriodDesc);
  const latest = latestBill ? unpaidOf(latestBill) : 0;
  const previous = round2(older.reduce((sum, bill) => sum + unpaidOf(bill), 0));
  return { previous, latest, total: round2(previous + latest), latestBill };
}

/** What the customer does for a walk-in payment. */
function WalkInInstructions({ row }: { row: EntityRow }) {
  return (
    <div className="walk-in-instructions" role="note">
      <strong>How to pay at the office</strong>
      <ol>
        <li>Go to our business office during office hours.</li>
        <li>Give your bill reference <b>{String(row.ref_code ?? '')}</b> to the cashier and pay <b>{money(balanceOf(row))}</b> in cash{isPartlyPaid(row) ? ' (your remaining balance)' : ''}.</li>
        <li>Keep the Official Receipt (OR) the cashier gives you.</li>
        <li>Your bill will show as <b>Paid</b> once the Commercial Department records the payment. No upload is needed.</li>
      </ol>
      <small>You may also pay only part of it. Your bill then shows as <b>Partially Paid</b>, and you pay the rest later.</small>
    </div>
  );
}

export function BillingDetails({ row, customer = false }: { row: EntityRow; customer?: boolean }) {
  const walkIn = isWalkInPending(row);
  const cash = isCashPayment(row) || walkIn;
  const partly = isPartlyPaid(row);
  return (
    <>
      <div className="billing-amount-card">
        {partly
          ? <><span>Remaining Balance</span><strong>{money(balanceOf(row))}</strong><small>Paid {money(paidSoFar(row))} of {money(row.amount)} · Due {dateShort(row.due_date)}</small></>
          : <><span>Amount Due</span><strong>{money(row.amount)}</strong><small>Due {dateShort(row.due_date)}</small></>}
      </div>
      {customer && row.status === 'rejected' && (
        <div className="payment-resubmit-hint" role="alert" style={{ marginBottom: 16 }}>
          Your previous payment was declined. See the reason above and resubmit below.
        </div>
      )}
      <dl className="detail-list">
        <DetailRow label="Bill Reference">{String(row.ref_code ?? '')}</DetailRow>
        {isWaterBill(row) ? <>
          <DetailRow label="CAN">{String(row.customer_account_number || '—')}</DetailRow>
          <DetailRow label="Billing Period">{periodLabel(row.billing_period, 'long')}</DetailRow>
          <DetailRow label="Consumption">{cubicMeters(row.consumption)}</DetailRow>
        </> : <>
          <DetailRow label="Incident">{String(row.incident_ref || '—')}</DetailRow>
          <DetailRow label="Job Order">{String(row.job_order_ref || '—')}</DetailRow>
          <DetailRow label="Service">{String(row.service_description ?? row.notes ?? '—')}</DetailRow>
        </>}
        {!customer && <DetailRow label="Customer">{String(row.customer_name ?? '')}</DetailRow>}
        {!customer && <DetailRow label="Email">{String(row.customer_email ?? '')}</DetailRow>}
        <DetailRow label="Status">{billingStatusLabel(row.status)}</DetailRow>
        {partly && <DetailRow label="Bill Amount">{money(row.amount)}</DetailRow>}
        {partly && <DetailRow label="Paid So Far">{money(paidSoFar(row))}</DetailRow>}
        <DetailRow label="Payment Method">{walkIn ? 'Walk-in (pay at the office)' : String(row.payment_method || '—')}</DetailRow>
        {!cash && <DetailRow label="Account Name">{String(row.account_name ?? '—')}</DetailRow>}
        {!cash && <DetailRow label="Account Number">{String(row.account_number ?? '—')}</DetailRow>}
        {Boolean(row.payment_reference) && <DetailRow label={cash ? 'OR Number' : 'Submitted Reference'}>{String(row.payment_reference)}</DetailRow>}
        {row.amount_paid != null && <DetailRow label={cash ? 'Amount Received' : 'Amount Submitted'}>{money(row.amount_paid)}</DetailRow>}
        {Boolean(row.payment_date) && <DetailRow label="Payment Date">{dateShort(row.payment_date)}</DetailRow>}
        {Boolean(row.recorded_by) && <DetailRow label="Recorded By">{String(row.recorded_by)}</DetailRow>}
        {Boolean(row.verification_notes) && <DetailRow label="Verification Notes">{String(row.verification_notes)}</DetailRow>}
      </dl>
      {walkIn && (customer
        ? <WalkInInstructions row={row} />
        : <div className="payment-resubmit-hint">The customer will pay in cash at the office. Use <b>Record Cash</b> once they pay.</div>)}
      <InstallmentsTable row={row} />
      {chargeLines(row).length > 0 && <><p className="detail-section-title">Statement of Account</p>{isCostBreakdown(chargeLines(row)) ? <CostBreakdownTable lines={chargeLines(row)} total={row.amount} /> : <ChargesTable lines={chargeLines(row)} total={row.amount} />}</>}
      {!cash && Array.isArray(row.payment_qr) && row.payment_qr.length > 0 && <><p className="detail-section-title">Scan to Pay</p><ImageGallery images={row.payment_qr} /></>}
      {Array.isArray(row.payment_proof) && row.payment_proof.length > 0 && <><p className="detail-section-title">Payment Proof</p><ImageGallery images={row.payment_proof} /></>}
    </>
  );
}

function CustomerBillingAction({ c }: { c: RowActionCtx }) {
  const gmPrint = useGmPrint();
  const { notify } = useToast();
  const [open, setOpen] = useState(false);
  const [resubmitOpen, setResubmitOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const isRejected = String(c.row.status) === 'rejected';
  const offered = String(c.row.payment_method ?? '');
  const defaultMethod = offered === WALK_IN
    ? WALK_IN
    : ONLINE_PAYMENT_METHODS.find((m) => offered.includes(m))
      ?? (/bank/i.test(offered) ? 'Bank Transfer' : /face to face/i.test(offered) ? WALK_IN : 'GCash');
  const balance = balanceOf(c.row);
  const partly = isPartlyPaid(c.row);
  const [method, setMethod] = useState(defaultMethod);
  const [amount, setAmount] = useState(String(balance));
  const [paymentDate, setPaymentDate] = useState(todayISO());
  const [reference, setReference] = useState('');
  const [proof, setProof] = useState<string[]>([]);
  const payable = PAYABLE.includes(String(c.row.status));
  const walkIn = method === WALK_IN;
  // Less than the balance is a partial payment: the rest stays on the bill.
  const short = Number(amount) > 0 && Number(amount) < balance;

  const resetForm = () => {
    setMethod(defaultMethod);
    setAmount(String(balance));
    setPaymentDate(todayISO());
    setReference('');
    setProof([]);
  };

  const openResubmit = () => {
    resetForm();
    setResubmitOpen(true);
  };

  const submit = async () => {
    if (walkIn) {
      setSaving(true);
      try {
        await resourceService.update('payments', c.row.id, { payment_method: WALK_IN });
        await c.reload();
        notify('Walk-in selected. Pay at the office; your bill will be marked Paid once staff record it.');
        setResubmitOpen(false);
        setOpen(false);
      } catch (cause) {
        notify(cause instanceof ApiError ? cause.message : 'Could not save the walk-in option.', 'error');
      } finally { setSaving(false); }
      return;
    }
    if (!method.trim() || !(Number(amount) > 0) || !paymentDate || !reference.trim() || proof.length === 0) {
      notify('Complete every payment field and attach a screenshot.', 'error');
      return;
    }
    if (Number(amount) > balance) {
      notify(`The amount is more than your remaining balance of ${money(balance)}.`, 'error');
      return;
    }
    setSaving(true);
    try {
      await resourceService.update('payments', c.row.id, {
        payment_method: method, amount_paid: Number(amount), payment_date: paymentDate,
        payment_reference: reference.trim(), payment_proof: proof,
        status: 'for_verification',
      });
      await c.reload();
      notify(short
        ? `Partial payment submitted for verification. Once verified, ${money(round2(balance - Number(amount)))} will remain on your bill.`
        : 'Payment proof submitted for verification.');
      setResubmitOpen(false);
      setOpen(false);
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not submit payment proof.', 'error');
    } finally { setSaving(false); }
  };

  return (
    <>
      <button className="btn-action" type="button" onClick={() => setOpen(true)}>
        {payable || isRejected ? 'View / Pay' : 'View Bill'}
      </button>

      {/* ── Main bill modal ── */}
      <Modal
        title={`Bill ${c.row.ref_code}`}
        open={open}
        printable printedBy={gmPrint.printedBy}
        wide
        onClose={() => setOpen(false)}
        closeText="Close"
      >
        {/* Rejection banner */}
        {isRejected && (
          <div className="billing-rejected-banner" role="alert">
            <div className="billing-rejected-icon">✕</div>
            <div>
              <strong>Your payment was declined</strong>
              <p>{String(c.row.verification_notes || 'Please review your payment details and resubmit.')}</p>
            </div>
          </div>
        )}

        <BillingDetails row={c.row} customer />

        {/* Action buttons at bottom */}
        {(payable || isRejected) && (
          <div style={{ marginTop: 20, display: 'flex', justifyContent: 'flex-end' }}>
            <button className="btn-primary" type="button" onClick={isRejected ? openResubmit : () => { setOpen(false); setResubmitOpen(true); resetForm(); }}>
              {isRejected ? 'Resubmit Payment' : isWalkInPending(c.row) ? 'Change Payment Method' : partly ? 'Pay Remaining Balance' : 'Submit Payment'}
            </button>
          </div>
        )}
      </Modal>

      {/* ── Resubmit / pay modal ── */}
      <Modal
        title={isRejected ? 'Resubmit Payment' : 'Submit Payment'}
        open={resubmitOpen}
        wide
        onClose={() => setResubmitOpen(false)}
        onSubmit={submit}
        submitText={walkIn ? 'Confirm Walk-in' : isRejected ? 'Resubmit' : 'Submit Proof'}
        submitting={saving}
      >
        <div className="billing-amount-card" style={{ marginBottom: 20 }}>
          <span>{partly ? 'Remaining Balance' : 'Amount Due'}</span>
          <strong>{money(balance)}</strong>
          <small>
            Bill {String(c.row.ref_code)}{partly ? ` · Paid ${money(paidSoFar(c.row))} of ${money(c.row.amount)}` : ''} · Due {dateShort(c.row.due_date)}
          </small>
        </div>
        {!walkIn && Array.isArray(c.row.payment_qr) && (c.row.payment_qr as string[]).length > 0 && (
          <>
            <p className="detail-section-title">Scan to Pay</p>
            <ImageGallery images={c.row.payment_qr} />
          </>
        )}
        <div className="form-grid">
          <div className="form-group">
            <label>Payment Method</label>
            <select value={method} onChange={(e) => setMethod(e.target.value)}>
              {ONLINE_PAYMENT_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
              <option value={WALK_IN}>Walk-in (pay at the office)</option>
            </select>
            {!walkIn && (
              <small style={{ display: 'block', marginTop: 4, color: 'var(--muted)' }}>
                Paying in cash? Choose Walk-in.
              </small>
            )}
          </div>
          {!walkIn && <>
          <div className="form-group">
            <label>Amount Paid (₱)</label>
            <input type="number" min="0.01" max={balance} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <small style={{ display: 'block', marginTop: 4, color: Number(amount) > balance ? '#e25577' : short ? '#b45309' : 'var(--muted)' }}>
              {Number(amount) > balance
                ? `More than the ${partly ? 'remaining balance' : 'amount due'} (${money(balance)}).`
                : short
                  ? `Partial payment: ${money(round2(balance - Number(amount)))} will remain on your bill.`
                  : 'You may pay less than this (partial payment) and pay the rest later.'}
            </small>
          </div>
          <div className="form-group">
            <label>Payment Date</label>
            <input type="date" max={todayISO()} value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} />
          </div>
          <div className="form-group">
            <label>Reference Number</label>
            <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Transaction / confirmation number" />
          </div>
          </>}
        </div>
        {walkIn ? <WalkInInstructions row={c.row} /> : (
          <div className="form-group">
            <label>Screenshot / Proof of Payment</label>
            <ImageUpload value={proof} onChange={setProof} maxFiles={3} />
          </div>
        )}
      </Modal>
    </>
  );
}

/** Staff record a walk-in cash payment against its Official Receipt — the bill is paid at once. */
function RecordCashPaymentAction({ c }: { c: RowActionCtx }) {
  const { notify } = useToast();
  const { reload: reloadStats } = useStats();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [orNumber, setOrNumber] = useState('');
  const [paidOn, setPaidOn] = useState(todayISO());
  const [saving, setSaving] = useState(false);
  if (![...PAYABLE, 'rejected'].includes(String(c.row.status)) || c.archived) return null;
  const balance = balanceOf(c.row);
  const partly = isPartlyPaid(c.row);

  const start = () => {
    setAmount(String(balance));
    setOrNumber('');
    setPaidOn(todayISO());
    setOpen(true);
  };
  const save = async () => {
    if (!(Number(amount) > 0)) return notify('Enter the amount received.', 'error');
    if (Number(amount) > balance) return notify(`The amount is more than the ${partly ? 'remaining balance' : 'amount due'} of ${money(balance)}.`, 'error');
    if (!orNumber.trim()) return notify('Enter the Official Receipt (OR) number.', 'error');
    if (!paidOn) return notify('Enter the payment date.', 'error');
    setSaving(true);
    try {
      const settled = await resourceService.update('payments', c.row.id, {
        payment_method: CASH_WALK_IN,
        amount_paid: Number(amount),
        payment_reference: orNumber.trim(),
        payment_date: paidOn,
        verification_notes: `Walk-in cash payment, OR #${orNumber.trim()}`,
      });
      await Promise.all([c.reload(), reloadStats()]);
      notify(String(settled.status) === 'paid'
        ? `Cash payment recorded. Bill ${String(c.row.ref_code ?? '')} is now Paid.${canGeneratedNote(settled)}`
        : `Partial payment of ${money(amount)} recorded. Remaining balance on ${String(c.row.ref_code ?? '')}: ${money(balanceOf(settled))}.`);
      setOpen(false);
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not record the cash payment.', 'error');
    } finally { setSaving(false); }
  };
  // Less than the balance is a partial payment: the bill stays open for the rest.
  const short = Number(amount) > 0 && Number(amount) < balance;
  const over = Number(amount) > balance;
  return (
    <>
      <button className="btn-action" type="button" onClick={start}>Record Cash</button>
      <Modal title={`Record Cash Payment — ${String(c.row.ref_code ?? '')}`} open={open} onClose={() => setOpen(false)} onSubmit={save} submitText={short ? 'Record Partial Payment' : 'Mark as Paid'} submitting={saving}>
        <div className="billing-amount-card" style={{ marginBottom: 16 }}>
          <span>{partly ? 'Remaining Balance' : 'Amount Due'}</span>
          <strong>{money(balance)}</strong>
          <small>{String(c.row.customer_name ?? '')}{partly ? ` · Paid ${money(paidSoFar(c.row))} of ${money(c.row.amount)}` : ''} · Due {dateShort(c.row.due_date)}</small>
        </div>
        <div className="form-grid">
          <div className="form-group">
            <label>Amount Received (₱)</label>
            <input type="number" min="0.01" max={balance} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
            {short && <small style={{ display: 'block', marginTop: 4, color: '#b45309' }}>Partial payment: {money(round2(balance - Number(amount)))} will remain unpaid.</small>}
            {over && <small style={{ display: 'block', marginTop: 4, color: '#e25577' }}>More than the {partly ? 'remaining balance' : 'amount due'}.</small>}
          </div>
          <div className="form-group">
            <label>Payment Date</label>
            <input type="date" max={todayISO()} value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
          </div>
        </div>
        <div className="form-group">
          <label>Official Receipt (OR) Number</label>
          <input value={orNumber} onChange={(e) => setOrNumber(e.target.value)} placeholder="e.g. 0012345" />
        </div>
        <small style={{ color: 'var(--muted)' }}>
          {short
            ? `No proof upload needed. The bill becomes Partially Paid and stays open for the rest${c.row.incident_ref ? '; its complaint is resolved once the bill is fully paid' : ''}.`
            : `No proof upload needed — the bill is marked Paid right away${c.row.incident_ref ? ' and its complaint is resolved' : ''}.`}
        </small>
      </Modal>
    </>
  );
}

function BillingReviewAction({ c }: { c: RowActionCtx }) {
  const gmPrint = useGmPrint();
  const { notify } = useToast();
  const { stats } = useStats();
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState(String(c.row.verification_notes ?? ''));
  const [saving, setSaving] = useState(false);
  const reviewable = c.row.status === 'for_verification';
  const balance = balanceOf(c.row);
  // The customer sent less than what is owed: verifying it is a partial payment.
  const partial = reviewable && Number(c.row.amount_paid) > 0 && Number(c.row.amount_paid) < balance;
  const decide = async (status: 'paid' | 'rejected') => {
    if (status === 'rejected' && !notes.trim()) return notify('Enter a rejection reason for the customer.', 'error');
    setSaving(true);
    try {
      const decided = await resourceService.update('payments', c.row.id, { status, verification_notes: notes.trim() });
      // A partial payment leaves the bill open: its complaint stays in Billing.
      const settled = String(decided.status) === 'paid';

      // Auto-update the linked incident status.
      const incidentRef = String(c.row.incident_ref ?? '').trim();
      if (incidentRef) {
        const incident = stats.incidents.find((i) => String(i.ref_code ?? '') === incidentRef);
        if (incident && !incident.archived) {
          if (status === 'paid' && settled && String(incident.status) === 'for_billing') {
            // Payment confirmed → incident is fully resolved.
            try {
              await resourceService.update('incidents', String(incident.id), { status: 'resolved' });
            } catch { /* non-blocking — billing record is already saved */ }
          } else if (status === 'rejected' && String(incident.status) === 'for_billing') {
            // Payment rejected → mark incident as declined so customer knows.
            try {
              await resourceService.update('incidents', String(incident.id), { status: 'declined' });
            } catch { /* non-blocking */ }
          }
        }
      }

      await c.reload();
      notify(status === 'rejected'
        ? `Payment rejected; customer may resubmit.${incidentRef ? ' Incident marked as Declined.' : ''}`
        : settled
          ? `Payment verified as Paid.${incidentRef ? ' Incident marked as Resolved.' : ''}${canGeneratedNote(decided)}`
          : `Partial payment verified. Remaining balance: ${money(balanceOf(decided))}. The bill is Partially Paid.`);
      setOpen(false);
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not review payment.', 'error');
    } finally { setSaving(false); }
  };
  return <>
    <button className="btn-action" type="button" onClick={() => setOpen(true)}>{reviewable ? 'Review' : 'View'}</button>
    <Modal title={`${reviewable ? 'Review' : 'Payment'} ${c.row.ref_code}`} open={open} wide onClose={() => setOpen(false)} printable printedBy={gmPrint.printedBy}>
      <BillingDetails row={c.row} />
      {reviewable && <div className="payment-review-controls">
        {partial && (
          <div className="payment-resubmit-hint" role="note" style={{ marginBottom: 14 }}>
            <b>Partial payment.</b> The customer sent {money(c.row.amount_paid)} of the {money(balance)} still owed.
            Verifying it leaves {money(round2(balance - Number(c.row.amount_paid)))} unpaid, and the bill stays open as Partially Paid
            {c.row.incident_ref ? '. Its complaint is resolved once the bill is fully paid.' : '.'}
          </div>
        )}
        <div className="form-group"><label>Verification Notes / Rejection Reason</label><textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Required when rejecting" /></div>
        <div className="payment-review-actions">
          <button className="btn-secondary payment-reject" disabled={saving} onClick={() => void decide('rejected')}>Reject Payment</button>
          <button className="btn-primary" disabled={saving} onClick={() => void decide('paid')}>{partial ? 'Verify Partial Payment' : 'Verify as Paid'}</button>
        </div>
      </div>}
    </Modal>
  </>;
}

/* ------------------------------------------------------- Payment options --- */
/** The kinds of payment option Commercial can save. Others carries its own name (e.g. Maya). */
const PAYMENT_OPTION_KINDS = ['GCash', 'Bank', 'Face to face', 'Others'] as const;
type PaymentOptionKind = typeof PAYMENT_OPTION_KINDS[number];

/** The dropdown choice for a saved method; older free-text values map to the closest one. */
const paymentOptionKind = (method: unknown): PaymentOptionKind => {
  const m = String(method ?? '').trim();
  if (/gcash/i.test(m)) return 'GCash';
  if (/bank/i.test(m)) return 'Bank';
  if (/face to face|walk-?in|over the counter|^cash/i.test(m)) return 'Face to face';
  return 'Others';
};

/** What the two account fields mean for each kind, on the form and wherever a profile is shown. */
const paymentOptionLabels = (method: unknown) => {
  switch (paymentOptionKind(method)) {
    case 'GCash': return { name: 'Account Name', number: 'GCash Number' };
    case 'Bank': return { name: 'Account Name', number: 'Account Number' };
    case 'Face to face': return { name: 'Pay At', number: 'Address / Office Hours' };
    default: return { name: 'Account Name', number: 'Account Number / Details' };
  }
};

interface PaymentOptionDraft {
  name: string;
  kind: PaymentOptionKind;
  /** The method's name when kind is Others, e.g. Maya or Palawan Express. */
  other: string;
  accountName: string;
  accountNumber: string;
  qr: string[];
}

const emptyPaymentOption = (): PaymentOptionDraft =>
  ({ name: '', kind: 'GCash', other: '', accountName: '', accountNumber: '', qr: [] });

const paymentOptionDraftOf = (profile: EntityRow): PaymentOptionDraft => {
  const kind = paymentOptionKind(profile.payment_method);
  return {
    name: String(profile.name ?? ''),
    kind,
    other: kind === 'Others' ? String(profile.payment_method ?? '') : '',
    accountName: String(profile.account_name ?? ''),
    accountNumber: String(profile.account_number ?? ''),
    qr: Array.isArray(profile.payment_qr) ? profile.payment_qr as string[] : [],
  };
};

/** The row to save, or an error to show. Face to face has no QR. */
const paymentOptionValues = (d: PaymentOptionDraft): { values?: Record<string, unknown>; error?: string } => {
  const method = d.kind === 'Others' ? d.other.trim() : d.kind;
  if (!d.name.trim()) return { error: 'Enter a profile name.' };
  if (!method) return { error: 'Specify the payment method (e.g. Maya).' };
  if (!d.accountName.trim()) {
    return { error: d.kind === 'Face to face' ? 'Enter where the customer pays (office or cashier).' : 'Enter the account name.' };
  }
  return {
    values: {
      name: d.name.trim(),
      payment_method: method,
      account_name: d.accountName.trim(),
      account_number: d.accountNumber.trim(),
      payment_qr: d.kind === 'Face to face' ? [] : d.qr,
    },
  };
};

/** The Add / Edit Payment Option form: a method dropdown, then the fields that method needs. */
function PaymentOptionFields({ draft, onChange }: { draft: PaymentOptionDraft; onChange: (next: PaymentOptionDraft) => void }) {
  const set = (patch: Partial<PaymentOptionDraft>) => onChange({ ...draft, ...patch });
  const faceToFace = draft.kind === 'Face to face';
  const labels = paymentOptionLabels(draft.kind === 'Others' ? draft.other : draft.kind);
  const namePlaceholder = {
    GCash: 'e.g. Main GCash',
    Bank: 'e.g. BDO – Collections Account',
    'Face to face': 'e.g. Business Area Office',
    Others: 'e.g. Maya Collections',
  }[draft.kind];
  return (
    <>
      <div className="form-grid">
        <div className="form-group">
          <label>Payment Method</label>
          <select value={draft.kind} onChange={(e) => set({ kind: e.target.value as PaymentOptionKind })}>
            {PAYMENT_OPTION_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </div>
        {draft.kind === 'Others' && (
          <div className="form-group">
            <label>Specify Method</label>
            <input value={draft.other} onChange={(e) => set({ other: e.target.value })} placeholder="e.g. Maya, Palawan Express" />
          </div>
        )}
        <div className="form-group">
          <label>Profile Name</label>
          <input value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder={namePlaceholder} />
        </div>
        <div className="form-group">
          <label>{faceToFace ? 'Pay At (Office / Cashier)' : labels.name}</label>
          <input
            value={draft.accountName}
            onChange={(e) => set({ accountName: e.target.value })}
            placeholder={faceToFace ? 'e.g. Maynilad Business Area Office – Cashier' : 'Name on the account'}
          />
        </div>
        <div className="form-group">
          <label>{labels.number} <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
          <input
            value={draft.accountNumber}
            onChange={(e) => set({ accountNumber: e.target.value })}
            placeholder={faceToFace ? 'e.g. 123 Main St., Mon–Fri 8AM–5PM' : draft.kind === 'GCash' ? '09XX XXX XXXX' : ''}
          />
        </div>
      </div>
      {faceToFace ? (
        <small style={{ display: 'block', color: 'var(--muted)' }}>
          Face to face: the customer pays in cash at the office, and staff record it with Record Cash. No QR code needed.
        </small>
      ) : (
        <div className="form-group">
          <label>QR Code <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
          <ImageUpload value={draft.qr} onChange={(qr) => set({ qr })} maxFiles={1} />
        </div>
      )}
    </>
  );
}

/**
 * A single saved payment profile card — shows full details including QR code,
 * with inline edit and delete capability.
 */
function PaymentProfileCard({ profile, onDeleted }: { profile: EntityRow; onDeleted: () => void }) {
  const { notify } = useToast();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [draft, setDraft] = useState<PaymentOptionDraft>(() => paymentOptionDraftOf(profile));
  const labels = paymentOptionLabels(profile.payment_method);

  const startEdit = () => { setDraft(paymentOptionDraftOf(profile)); setEditing(true); };

  const save = async () => {
    const { values, error } = paymentOptionValues(draft);
    if (!values) { notify(error!, 'error'); return; }
    setSaving(true);
    try {
      await resourceService.update('payment-methods', String(profile.id), values);
      notify('Payment profile updated.');
      setEditing(false);
      onDeleted(); // refresh parent list
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not update profile.', 'error');
    } finally { setSaving(false); }
  };

  const remove = async () => {
    if (!confirm(`Delete payment profile "${String(profile.name)}"?`)) return;
    setDeleting(true);
    try {
      await resourceService.update('payment-methods', String(profile.id), { archived: true });
      notify('Payment profile removed.');
      onDeleted();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not delete profile.', 'error');
    } finally { setDeleting(false); }
  };

  if (editing) {
    return (
      <div className="payment-profile-card payment-profile-card--editing">
        <PaymentOptionFields draft={draft} onChange={setDraft} />
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8 }}>
          <button className="btn-action" onClick={() => setEditing(false)} disabled={saving}>Cancel</button>
          <button className="btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save Changes'}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="payment-profile-card">
      <div className="payment-profile-card__qr">
        {Array.isArray(profile.payment_qr) && profile.payment_qr[0]
          ? <img src={String(profile.payment_qr[0])} alt={`${String(profile.name)} QR`} />
          : <span className="payment-profile-card__qr-placeholder">₱</span>}
      </div>
      <div className="payment-profile-card__body">
        <strong className="payment-profile-card__name">{String(profile.name)}</strong>
        <span className="payment-profile-card__method">{String(profile.payment_method)}</span>
        <dl className="payment-profile-card__details">
          <div><dt>{labels.name}</dt><dd>{String(profile.account_name)}</dd></div>
          {Boolean(profile.account_number) && <div><dt>{labels.number}</dt><dd>{String(profile.account_number ?? '')}</dd></div>}
        </dl>
      </div>
      <div className="payment-profile-card__actions">
        <button className="btn-action" onClick={startEdit}>Edit</button>
        <button className="btn-action btn-archive" onClick={remove} disabled={deleting}>{deleting ? '…' : 'Delete'}</button>
      </div>
    </div>
  );
}

/** Where the customer can pay: Commercial picks one or more saved payment profiles for the bill. */
function PaymentProfilePicker({ profiles, selected, onToggle }: { profiles: EntityRow[]; selected: string[]; onToggle: (id: string) => void }) {
  return (
    <div className="form-group">
      <label>Payment Information {selected.length > 0 && <span className="profile-count-badge">{selected.length} selected</span>}</label>
      {profiles.length === 0 ? (
        <small style={{ color: '#e25577' }}>No payment profiles saved. Add one via Payment Information first.</small>
      ) : (
        <div className="profile-card-list">
          {profiles.map((p) => {
            const isSelected = selected.includes(String(p.id));
            return (
              <div
                key={String(p.id)}
                className={`selected-payment-profile profile-card-selectable${isSelected ? ' profile-card-active' : ''}`}
                onClick={() => onToggle(String(p.id))}
                role="checkbox"
                aria-checked={isSelected}
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); onToggle(String(p.id)); } }}
              >
                {isSelected && <span className="profile-card-check" aria-hidden="true">✓</span>}
                <div className="selected-payment-icon">
                  {Array.isArray(p.payment_qr) && p.payment_qr[0]
                    ? <img src={String(p.payment_qr[0])} alt={` QR`} />
                    : <span>₱</span>}
                </div>
                <div className="selected-payment-copy">
                  <small>{isSelected ? 'Selected — click to remove' : 'Click to select'}</small>
                  <strong>{String(p.name)}</strong>
                  <span>{String(p.payment_method)}</span>
                </div>
                <dl>
                  <div><dt>{paymentOptionLabels(p.payment_method).name}</dt><dd>{String(p.account_name)}</dd></div>
                  <div><dt>{paymentOptionLabels(p.payment_method).number}</dt><dd>{String(p.account_number || 'Not provided')}</dd></div>
                </dl>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The bill's payment details, copied from the chosen payment profiles. */
const paymentFieldsOf = (selectedProfiles: EntityRow[]) => ({
  payment_method: selectedProfiles.map((p) => String(p.payment_method)).join(' / '),
  account_name: selectedProfiles.map((p) => String(p.account_name)).join(' / '),
  account_number: selectedProfiles.map((p) => String(p.account_number || '')).filter(Boolean).join(' / '),
  payment_qr: selectedProfiles.flatMap((p) => Array.isArray(p.payment_qr) ? p.payment_qr as string[] : []),
});

interface BillingUser extends BillableUser {
  role: string;
}
interface BillableWork {
  key: string;
  label: string;
  /** Incident awaiting its final bill (for_billing status). */
  incident: EntityRow;
  /** True when a payment record already references this work item. */
  alreadyBilled?: boolean;
}

function BillingControls({
  onCreated,
  profiles,
  onPaymentOptions,
  onTransactions,
}: {
  onCreated: () => Promise<void>;
  profiles: EntityRow[];
  onPaymentOptions?: () => void;
  onTransactions?: () => void;
}) {
  const { notify } = useToast();
  const [issueOpen, setIssueOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [works, setWorks] = useState<BillableWork[]>([]);
  const [users, setUsers] = useState<BillingUser[]>([]);
  const [seniorChoice, setSeniorChoice] = useState<boolean | null>(null);
  const [fees, setFees] = useState<CommercialFees>(noFees);
  const [workKey, setWorkKey] = useState('');
  const [profileIds, setProfileIds] = useState<string[]>([]);
  const [amount, setAmount] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [existingBills, setExistingBills] = useState<EntityRow[]>([]);

  // All bills loaded for the "already billed" check and display.
  const [allBills, setAllBills] = useState<EntityRow[]>([]);

  const loadOptions = async () => {
    setLoading(true);
    try {
      const [incidents, bills, userResponse] = await Promise.all([
        resourceService.list('incidents'),
        resourceService.list('payments'),
        api.get<{ data: BillingUser[] }>('/users'),
      ]);

      setAllBills(bills);

      // --- Incident-backed billable work (status = for_billing) ---
      const incidentWorks: BillableWork[] = incidents
        .filter((i) => String(i.status ?? '') === 'for_billing' && !i.archived)
        .map((i) => {
          const alreadyBilled = bills.some((b) => String(b.incident_ref ?? '') === String(i.ref_code));
          return {
            key: `inc:${i.id}`,
            label: `[Incident] ${i.ref_code} — ${String(i.description ?? '').slice(0, 45)} ` +
              `(Complainant: ${i.reported_by}; Bill to: ${i.bill_to_customer_name ?? i.reported_by})${alreadyBilled ? ' ✓ Billed' : ''}`,
            incident: i,
            alreadyBilled,
          };
        });

      setWorks(incidentWorks);
      setUsers(userResponse.data);
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not load bill options.', 'error');
    } finally { setLoading(false); }
  };

  const openIssue = () => { setIssueOpen(true); void loadOptions(); };
  const selectedWork = works.find((work) => work.key === workKey);
  const selectedProfiles = profiles.filter((p) => profileIds.includes(String(p.id)));

  const customerName = String(selectedWork?.incident.bill_to_customer_name ?? selectedWork?.incident.reported_by ?? '');

  const customer = users.find((u) =>
    String(u.id) === String(selectedWork?.incident.bill_to_customer_id ?? '') ||
    u.fullName.trim().toLowerCase() === customerName.trim().toLowerCase(),
  );

  // Existing bills for the currently selected work item.
  useEffect(() => {
    if (!selectedWork) { setExistingBills([]); return; }
    setExistingBills(allBills.filter((b) => String(b.incident_ref ?? '') === String(selectedWork.incident.ref_code)));
  }, [workKey, allBills]);

  const applySenior = customer?.isSenior === true && (seniorChoice ?? true);
  const itemizedWork = Boolean(selectedWork && chargeLines(selectedWork.incident).length);
  // The Total Amount Due = the Cost Breakdown's Grand Total: for itemized
  // incidents the price with 12% VAT on each cost line, plus the Application
  // Fee and Guarantee Deposit (no VAT on those). A price typed by hand is
  // billed as typed, without VAT.
  const baseAmount = itemizedWork
    ? linesTotal(costBreakdownLines(chargeLines(selectedWork!.incident), fees))
    : round2((Number(amount) || 0) + (Number(fees.application) || 0) + (Number(fees.guarantee) || 0));

  const selectWork = (key: string) => {
    setWorkKey(key);
    setSeniorChoice(null);
    setFees(noFees());
    const work = works.find((item) => item.key === key);
    setDescription(String(work?.incident.description ?? ''));
    setAmount(Number(work?.incident.estimated_cost ?? 0) > 0 ? String(work?.incident.estimated_cost) : '');
  };

  const toggleProfile = (id: string) =>
    setProfileIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);

  const issueBill = async () => {
    if (!selectedWork) { notify('Select an incident with status Billing.', 'error'); return; }
    if (!customer?.email) { notify('No registered account email found for this customer.', 'error'); return; }
    if (isNewConnection(selectedWork.incident) && !(Number(fees.application) > 0)) { notify('Enter the Application Fee of this New Water Connection.', 'error'); return; }
    if (!(baseAmount > 0)) { notify('Enter the billing amount.', 'error'); return; }
    if (!dueDate) { notify('Set a due date.', 'error'); return; }
    if (selectedProfiles.length === 0) {
      notify('Select at least one payment profile, or add one via Payment Options.', 'error'); return;
    }

    setSaving(true);
    try {
      const paymentFields = paymentFieldsOf(selectedProfiles);

      await resourceService.create('payments', {
        customer_id: customer.id,
        customer_name: customerName,
        customer_email: customer.email,
        customer_serial_number: customer.serialNumber ?? '',
        incident_ref: String(selectedWork.incident.ref_code ?? ''),
        job_order_ref: '',
        service_description: description,
        notes: '',
        amount: Number(amount) || 0,
        application_fee: Number(fees.application) || 0,
        guarantee_fee: Number(fees.guarantee) || 0,
        senior_discount: applySenior,
        due_date: dueDate,
        ...paymentFields,
      });

      await onCreated();
      notify('Bill issued to the customer.');
      setIssueOpen(false);
      setWorkKey(''); setAmount(''); setDueDate(''); setDescription(''); setProfileIds([]); setFees(noFees());
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not issue the bill.', 'error');
    } finally { setSaving(false); }
  };

  return <>
    <div className="panel-head-actions">
      {onTransactions && (
        <ActionButton label="Transaction History" icon="history" variant="secondary" onClick={onTransactions} />
      )}
      {onPaymentOptions && (
        <ActionButton label="Payment Options" icon="wallet" variant="secondary" onClick={onPaymentOptions} />
      )}
      <ActionButton label="Issue Final Bill" icon="plus-circle" onClick={openIssue} />
    </div>
    <Modal title="Issue Final Bill" open={issueOpen} wide onClose={() => setIssueOpen(false)} onSubmit={issueBill} submitText="Issue Bill" submitting={saving}>
      {loading ? <p className="billing-helper">Loading billable work…</p> : <>
        {/* Work selector — only show unbilled items */}
        <div className="form-group">
          <label>Incident (Billing)</label>
          <select value={workKey} onChange={(e) => selectWork(e.target.value)}>
            <option value="">Select…</option>
            {works.filter((w) => !w.alreadyBilled).map((work) => (
              <option key={work.key} value={work.key}>{work.label}</option>
            ))}
          </select>
          {works.length > 0 && works.every((w) => w.alreadyBilled) && (
            <small style={{ color: 'var(--muted)' }}>All billable items have already been billed.</small>
          )}
          {works.length === 0 && !loading && (
            <small style={{ color: 'var(--muted)' }}>No items ready to bill. Set an incident status to "Billing" first.</small>
          )}
        </div>

        {/* Existing bills for selected work */}
        {existingBills.length > 0 && (
          <div className="billing-existing-bills">
            <p className="detail-section-title" style={{ marginTop: 0 }}>
              Existing Bill{existingBills.length > 1 ? 's' : ''} for this Incident
            </p>
            {existingBills.map((b) => (
              <div key={String(b.id)} className="billing-existing-bill-row">
                <span className="billing-existing-ref">{String(b.ref_code ?? '')}</span>
                <span className="billing-existing-amount">{money(b.amount)}</span>
                <span className="billing-existing-due">Due {dateShort(b.due_date)}</span>
                <span className={`billing-existing-status status-${String(b.status ?? 'pending')}`}>
                  {billingStatusLabel(b.status)}
                </span>
              </div>
            ))}
          </div>
        )}

        {selectedWork && (
          <div className="billing-customer-preview">
            <span>Billing Owner</span>
            <strong>{customerName || 'Unknown customer'}</strong>
            <small>
              {customer?.email ?? 'No matching registered email'}
              {customer?.serialNumber ? ` · ${customer.serialNumber}` : ''}
            </small>
          </div>
        )}

        {selectedWork && (
          <CostBreakdownFields
            incident={selectedWork.incident}
            serviceAmount={itemizedWork ? 0 : Number(amount) || 0}
            serviceDescription={description}
            fees={fees}
            onFees={setFees}
          />
        )}

        <div className="form-grid">
          <div className="form-group"><label>{itemizedWork || !selectedWork ? 'Total Amount Due' : 'Service Price'}</label><div className="peso-input"><span>₱</span><input type="text" inputMode="decimal" readOnly={itemizedWork} value={itemizedWork ? String(baseAmount) : amount} onChange={(e) => { const next = e.target.value; if (/^\d*(\.\d{0,2})?$/.test(next)) setAmount(next); }} onKeyDown={(e) => { if (['-', '+', 'e', 'E'].includes(e.key)) e.preventDefault(); }} placeholder="0.00" /></div></div>
          <div className="form-group"><label>Due Date</label><input type="date" min={todayISO()} value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></div>
        </div>

        <SeniorDiscountField customer={customer} baseAmount={baseAmount} apply={applySenior} onApply={setSeniorChoice} />

        <PaymentProfilePicker profiles={profiles} selected={profileIds} onToggle={toggleProfile} />

        <div className="form-group"><label>Service Description</label><textarea value={description} onChange={(e) => setDescription(e.target.value)} /></div>
      </>}
    </Modal>
  </>;
}



/** Paid bills stay in Billing for a week, then live only in Transaction History. */
const BILL_HISTORY_AFTER_DAYS = 7;
const movedToHistory = (bill: EntityRow): boolean => {
  if (String(bill.status) !== 'paid') return false;
  const done = new Date(String(bill.paid_date || bill.payment_date || bill.created_at || ''));
  return !Number.isNaN(done.getTime()) && Date.now() - done.getTime() > BILL_HISTORY_AFTER_DAYS * 86_400_000;
};

/**
 * A bill's staff actions, laid out like the Incidents table: Record Cash full
 * width on top (while the bill is unpaid), then View / Edit / Archive spread
 * evenly in one row.
 */
function StaffBillActions({ c }: { c: RowActionCtx }) {
  const { user } = useAuth();
  return (
    <>
      {['general-manager', 'commercial-department'].includes(user!.role) && <RecordCashPaymentAction c={c} />}
      <div className="btn-row">
        <BillingReviewAction c={c} />
        <EditBtn c={c} />
        <ArchiveBtn c={c} />
      </div>
    </>
  );
}

/** How a bill was actually paid; before payment its method is only the offered destination. */
const paidVia = (r: EntityRow): string => (isWalkInPending(r)
  ? 'Walk-in (to pay at office)'
  : ['paid', 'for_verification'].includes(String(r.status)) ? String(r.payment_method || '—')
  // Partly paid: how the last payment came in.
  : String(installmentsOf(r).slice(-1)[0]?.method || '—'));

/** The Unpaid metric of a billing table: bills with something still owed, partly paid ones included. */
const unpaidMetric = (id: string, rows: EntityRow[]): Metric => {
  const partial = count(rows, (r) => String(r.status) === PARTIALLY_PAID);
  return {
    ...metric(id, 'Unpaid', count(rows, (r) => ['pending', 'unpaid', PARTIALLY_PAID].includes(String(r.status))), 'clock', 'revenue'),
    hint: partial === '0' ? undefined : `${partial} partially paid`,
  };
};

/**
 * Billing has two parts that are never mixed (#11): Service Bills (final bills
 * from a complaint or job order) and Water Billing (the monthly water bill).
 * A customer without a CAN only has service bills, so sees no tabs.
 */
export function BillingModule({ filter, navigate }: ModuleProps) {
  const { user } = useAuth();
  const customer = user!.role === 'customer';
  const hasWaterBilling = !isApplicantCustomer(user);
  const [tab, setTab] = useState<'service' | 'water'>('service');

  // ── Payment profiles (needed in the Issue Final Bill modal) ──
  const [profiles, setProfiles] = useState<EntityRow[]>([]);

  const loadProfiles = async () => {
    try {
      const saved = await resourceService.list('payment-methods');
      setProfiles(saved.filter((p) => !p.archived));
    } catch {
      // ignore — profiles just won't appear in the bill modal
    }
  };

  useEffect(() => {
    if (!customer) void loadProfiles();
  }, [customer]);

  const columns: ModuleColumn[] = [
    { header: 'Ref', cell: (r) => ({ text: String(r.ref_code), strong: true }) },
    ...(!customer ? [{ header: 'Customer', cell: (r: EntityRow) => String(r.customer_name ?? '') }] : []),
    { header: 'Service Ref', cell: (r) => String(r.job_order_ref || r.incident_ref || '—') },
    { header: 'Amount', cell: billAmountCell },
    { header: 'Due Date', cell: (r) => dateShort(r.due_date) },
    { header: 'Paid Via', cell: paidVia },
    { header: 'Status', cell: (r) => ({ ...statusCell(r.status), text: billingStatusLabel(r.status) }) },
  ];
  const fields: ModuleField[] = [
    { name: 'customer_name', label: 'Customer Name' },
    { name: 'customer_email', label: 'Customer Email', placeholder: 'Customer account email' },
    { name: 'incident_ref', label: 'Resolved Incident Ref', placeholder: 'INC-XXXX (use this or Job Order)' },
    { name: 'job_order_ref', label: 'Completed Job Order Ref', placeholder: 'JO-XXXX (use this or Incident)' },
    { name: 'service_description', label: 'Service Description', kind: 'textarea' },
    { name: 'amount', label: 'Final Amount (PHP)', kind: 'number' },
    { name: 'due_date', label: 'Due Date', kind: 'date' },
    { name: 'payment_method', label: 'Payment Method', placeholder: 'GCash / Maya / Bank Transfer' },
    { name: 'account_name', label: 'Account Name' },
    { name: 'account_number', label: 'Account Number' },
    { name: 'payment_qr', label: 'Payment QR Code', kind: 'images' },
    { name: 'notes', label: 'Billing Notes', kind: 'textarea' },
  ];

  const water = hasWaterBilling && tab === 'water';
  return (
    <>
      {hasWaterBilling && (
        <div className="inventory-tabs" role="tablist" aria-label="Bill type">
          <button type="button" role="tab" aria-selected={tab === 'service'} className={tab === 'service' ? 'active' : ''} onClick={() => setTab('service')}>Service Bills</button>
          <button type="button" role="tab" aria-selected={tab === 'water'} className={tab === 'water' ? 'active' : ''} onClick={() => setTab('water')}>{customer ? 'Water Billing' : 'Water Bills'}</button>
        </div>
      )}
      {water && customer && <WaterBillingPanel filter={filter ?? ''} />}
      {water && !customer && <WaterBillsModule filter={filter ?? ''} navigate={navigate} profiles={profiles} />}
      {!water && (
        <LiveModule
          entity="payments" title={customer ? 'My Billing' : 'Billing'} createLabel="Issue Final Bill"
          columns={columns} fields={customer ? [] : fields} canWrite={!customer} filter={filter} archivable={!customer}
          tableClassName={customer ? 'billing-table bills-customer' : 'billing-table bills-staff'}
          rowFilter={customer ? (r) => !isWaterBill(r) : (r) => !isWaterBill(r) && !movedToHistory(r)}
          renderCreate={!customer ? ({ reload }) => <BillingControls onCreated={reload} profiles={profiles} onPaymentOptions={navigate ? () => navigate('payment-options') : undefined} onTransactions={navigate ? () => navigate('transactions') : undefined} /> : undefined}
          metrics={(rows) => [
            metric('bill1', customer ? 'My Bills' : 'Total Bills', String(rows.length), 'credit-card', 'customers'),
            unpaidMetric('bill2', rows),
            metric('bill3', 'For Verification', count(rows, (r) => r.status === 'for_verification'), 'shield', 'profit'),
            metric('bill4', 'Paid', count(rows, (r) => r.status === 'paid'), 'check-circle', 'invoices'),
          ]}
          actions={(c) => customer
            ? <CustomerBillingAction c={c} />
            : <StaffBillActions c={c} />}
        />
      )}
    </>
  );
}

/** Commercial issues one month's water bill to a registered customer (one with a CAN). */
function IssueWaterBillButton({ profiles, onCreated }: { profiles: EntityRow[]; onCreated: () => Promise<void> }) {
  const { notify } = useToast();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [customers, setCustomers] = useState<BillingCustomerOption[]>([]);
  const [bills, setBills] = useState<EntityRow[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [period, setPeriod] = useState(thisMonth);
  const [consumption, setConsumption] = useState('');
  const [amount, setAmount] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [profileIds, setProfileIds] = useState<string[]>([]);

  const start = () => {
    setCustomerId(''); setPeriod(thisMonth()); setConsumption(''); setAmount(''); setDueDate(''); setProfileIds([]);
    setOpen(true);
    setLoading(true);
    Promise.all([api.get<{ data: BillingCustomerOption[] }>('/users/customers'), resourceService.list('payments')])
      .then(([response, rows]) => {
        setCustomers(registeredCustomers(response.data));
        setBills(rows.filter((row) => isWaterBill(row) && !row.archived));
      })
      .catch((cause) => notify(cause instanceof ApiError ? cause.message : 'Could not load the registered customers.', 'error'))
      .finally(() => setLoading(false));
  };

  const customer = customers.find((c) => c.id === customerId);
  const customerBills = bills.filter((bill) => String(bill.customer_id ?? '') === customerId);
  const sameMonth = customerBills.find((bill) => String(bill.billing_period ?? '').slice(0, 7) === period);
  const lastBill = [...customerBills].sort(byPeriodDesc)[0];
  const previousUnpaid = round2(customerBills.reduce((sum, bill) => sum + unpaidOf(bill), 0));
  const selectedProfiles = profiles.filter((p) => profileIds.includes(String(p.id)));
  const toggleProfile = (id: string) =>
    setProfileIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);

  const submit = async () => {
    if (!customer) return notify('Select the registered customer to bill.', 'error');
    if (!period) return notify('Choose the billing period.', 'error');
    if (sameMonth) return notify(`${customer.fullName} already has a water bill for ${periodLabel(period, 'long')}.`, 'error');
    if (consumption.trim() === '' || !(Number(consumption) >= 0)) return notify('Enter the consumption in cubic meters.', 'error');
    if (!(Number(amount) > 0)) return notify('Enter the amount of the water bill.', 'error');
    if (!dueDate) return notify('Set a due date.', 'error');
    if (selectedProfiles.length === 0) return notify('Select at least one payment profile, or add one via Payment Options.', 'error');
    setSaving(true);
    try {
      const bill = await resourceService.create('payments', {
        bill_type: 'water',
        customer_id: customer.id,
        customer_name: customer.fullName,
        customer_email: customer.email,
        billing_period: period,
        consumption: Number(consumption),
        amount: Number(amount),
        due_date: dueDate,
        notes: '',
        ...paymentFieldsOf(selectedProfiles),
      });
      await onCreated();
      notify(`Water bill ${String(bill.ref_code ?? '')} for ${periodLabel(bill.billing_period, 'long')} issued to ${customer.fullName}.`);
      setOpen(false);
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not issue the water bill.', 'error');
    } finally { setSaving(false); }
  };

  const blockSigns = (e: React.KeyboardEvent<HTMLInputElement>) => { if (['-', '+', 'e', 'E'].includes(e.key)) e.preventDefault(); };
  return <>
    <ActionButton label="Issue Water Bill" icon="droplet" onClick={start} />
    <Modal title="Issue Water Bill" open={open} wide onClose={() => setOpen(false)} onSubmit={submit} submitText="Issue Water Bill" submitting={saving}>
      {loading ? <p className="billing-helper">Loading registered customers…</p> : <>
        <div className="form-group">
          <label>Customer</label>
          <BillToCustomerSelect customers={customers} value={customerId} loading={loading} onChange={setCustomerId} />
          <small style={{ display: 'block', marginTop: 4, color: 'var(--muted)' }}>Only registered customers (with a CAN) get a water bill.</small>
        </div>
        {customer && (
          <div className="billing-customer-preview">
            <span>CAN {String(customer.accountNumber ?? '')}</span>
            <strong>{customer.fullName}</strong>
            <small>
              {customer.email}
              {lastBill ? ` · Last bill: ${periodLabel(lastBill.billing_period)}, ${cubicMeters(lastBill.consumption)}` : ' · First water bill'}
            </small>
          </div>
        )}
        <div className="form-grid">
          <div className="form-group">
            <label>Billing Period</label>
            <input type="month" max={thisMonth()} value={period} onChange={(e) => setPeriod(e.target.value)} />
            {sameMonth && <small style={{ display: 'block', marginTop: 4, color: '#e25577' }}>Already billed for this month ({String(sameMonth.ref_code ?? '')}).</small>}
          </div>
          <div className="form-group">
            <label>Consumption (cu.m.)</label>
            <input type="number" min="0" step="0.01" inputMode="decimal" value={consumption} onChange={(e) => setConsumption(e.target.value)} onKeyDown={blockSigns} placeholder="0" />
          </div>
          <div className="form-group">
            <label>Amount</label>
            <div className="peso-input"><span>₱</span><input type="text" inputMode="decimal" value={amount} onChange={(e) => { const next = e.target.value; if (/^\d*(\.\d{0,2})?$/.test(next)) setAmount(next); }} onKeyDown={blockSigns} placeholder="0.00" /></div>
          </div>
          <div className="form-group">
            <label>Due Date</label>
            <input type="date" min={todayISO()} value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </div>
        </div>
        {customer && (
          <div className="water-unpaid-split">
            <div><span>Previous Unpaid</span><strong>{money(previousUnpaid)}</strong></div>
            <div><span>This Bill</span><strong>{money(Number(amount) || 0)}</strong></div>
            <div className="is-total"><span>Total Unpaid</span><strong>{money(previousUnpaid + (Number(amount) || 0))}</strong></div>
          </div>
        )}
        <PaymentProfilePicker profiles={profiles} selected={profileIds} onToggle={toggleProfile} />
      </>}
    </Modal>
  </>;
}

/** Staff list of every water bill: issue, verify, record cash, correct and archive. */
function WaterBillsModule({ filter, navigate, profiles }: { filter: string; navigate?: (viewId: string) => void; profiles: EntityRow[] }) {
  const columns: ModuleColumn[] = [
    { header: 'Ref', cell: (r) => ({ text: String(r.ref_code), strong: true }) },
    { header: 'Customer', cell: (r) => String(r.customer_name ?? '') },
    { header: 'CAN', cell: (r) => String(r.customer_account_number || '—') },
    { header: 'Billing Period', cell: (r) => periodLabel(r.billing_period) },
    { header: 'Consumption', cell: (r) => cubicMeters(r.consumption) },
    { header: 'Amount', cell: billAmountCell },
    { header: 'Due Date', cell: (r) => dateShort(r.due_date) },
    // No Paid Via column here, so the table fits; how it was paid is in View.
    { header: 'Status', cell: (r) => ({ ...statusCell(r.status), text: billingStatusLabel(r.status) }) },
  ];
  // Corrections only: the customer and the month a bill is for never change.
  const fields: ModuleField[] = [
    { name: 'consumption', label: 'Consumption (cu.m.)', kind: 'number' },
    { name: 'amount', label: 'Amount (PHP)', kind: 'number' },
    { name: 'due_date', label: 'Due Date', kind: 'date' },
    { name: 'notes', label: 'Billing Notes', kind: 'textarea' },
  ];
  return (
    <LiveModule
      entity="payments" title="Water Bills" createLabel="Issue Water Bill"
      columns={columns} fields={fields} canWrite filter={filter} archivable
      tableClassName="billing-table water-bills"
      rowFilter={(r) => isWaterBill(r) && !movedToHistory(r)}
      renderCreate={({ reload }) => (
        <div className="panel-head-actions">
          {navigate && <ActionButton label="Transaction History" icon="history" variant="secondary" onClick={() => navigate('transactions')} />}
          {navigate && <ActionButton label="Payment Options" icon="wallet" variant="secondary" onClick={() => navigate('payment-options')} />}
          <IssueWaterBillButton profiles={profiles} onCreated={reload} />
        </div>
      )}
      metrics={(rows) => [
        metric('wb1', 'Water Bills', String(rows.length), 'droplet', 'customers'),
        metric('wb2', 'Total Unpaid', money(rows.reduce((sum, r) => sum + unpaidOf(r), 0)), 'clock', 'revenue'),
        metric('wb3', 'For Verification', count(rows, (r) => r.status === 'for_verification'), 'shield', 'profit'),
        metric('wb4', 'Paid', count(rows, (r) => r.status === 'paid'), 'check-circle', 'invoices'),
      ]}
      actions={(c) => <StaffBillActions c={c} />}
    />
  );
}

/**
 * The customer's Water Billing (#11), laid out like the paper bill: the CAN on
 * top, one line per month of the year (Billing Period, Consumption, Amount,
 * Total Unpaid), the Total Unpaid split into Previous and Latest Unpaid, and
 * the payment history.
 */
function WaterBillingPanel({ filter }: { filter: string }) {
  const { user } = useAuth();
  const [bills, setBills] = useState<EntityRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [year, setYear] = useState(() => thisMonth().slice(0, 4));

  const load = async () => {
    try {
      const rows = await resourceService.list('payments');
      setBills(rows.filter((row) => isWaterBill(row) && !row.archived));
      setError('');
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Could not load your water bills.');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    return startVisiblePolling(load, undefined, { refreshOnVisible: true });
  }, []);

  const can = String(user?.accountNumber ?? '');
  const unpaid = waterUnpaid(bills);
  const billOf = new Map(bills.map((bill) => [String(bill.billing_period ?? '').slice(0, 7), bill]));
  const years = Array.from(new Set([thisMonth().slice(0, 4), ...[...billOf.keys()].map((month) => month.slice(0, 4))]))
    .filter(Boolean).sort().reverse();
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
  const none: TableCell = { text: '—' };

  const statement: ResourceTable = {
    id: 'water-billing',
    columns: ['Billing Period', 'Consumption', 'Amount', 'Total Unpaid', 'Due Date', 'Status'],
    rows: months.map((month) => {
      const bill = billOf.get(month);
      const period: TableCell = { text: periodLabel(month), strong: true, sub: bill ? String(bill.ref_code ?? '') : undefined };
      if (!bill) return { id: month, cells: [period, none, none, none, none, none] };
      return {
        id: month,
        cells: [
          period,
          { text: cubicMeters(bill.consumption) },
          { text: money(bill.amount) },
          { text: money(unpaidOf(bill)), sub: isPartlyPaid(bill) ? `Paid ${money(paidSoFar(bill))}` : undefined },
          { text: dateShort(bill.due_date) },
          { ...statusCell(bill.status), text: billingStatusLabel(bill.status) },
        ],
      };
    }),
  };

  // One line per payment (#3): each confirmed payment of a bill paid in parts,
  // then the payment still waiting for verification or rejected.
  interface PaymentLine { id: string; date: string; bill: EntityRow; amount: unknown; method: unknown; reference: unknown; status: TableCell }
  const payments: PaymentLine[] = bills.flatMap((bill) => {
    const lines: PaymentLine[] = installmentsOf(bill).map((entry, i, list) => ({
      id: `${String(bill.id)}:${i}`,
      date: String(entry.date ?? ''),
      bill,
      amount: entry.amount,
      method: entry.method,
      reference: entry.reference,
      // The payment that settled the bill shows Paid; the ones before it are partial payments.
      status: String(bill.status) === 'paid' && i === list.length - 1
        ? { ...statusCell('paid'), text: 'Paid' }
        : { text: 'Partial Payment', status: 'paid' },
    }));
    const status = String(bill.status);
    const date = String(bill.payment_date || bill.paid_date || '');
    // A bill paid before partial payments has no list: its one payment is on the bill.
    const pending = ['for_verification', 'rejected'].includes(status) || (status === 'paid' && !lines.length);
    if (pending && date) {
      lines.push({
        id: String(bill.id), date, bill,
        amount: bill.amount_paid ?? bill.amount, method: bill.payment_method, reference: bill.payment_reference,
        status: { ...statusCell(bill.status), text: billingStatusLabel(bill.status) },
      });
    }
    return lines;
  }).sort((a, b) => b.date.localeCompare(a.date));
  const history: ResourceTable = {
    id: 'water-payment-history',
    columns: ['Payment Date', 'Billing Period', 'Bill Ref', 'Amount Paid', 'Paid Via', 'Reference / OR', 'Status'],
    rows: payments.map((line) => ({
      id: line.id,
      cells: [
        { text: dateShort(line.date) },
        { text: periodLabel(line.bill.billing_period) },
        { text: String(line.bill.ref_code ?? ''), strong: true },
        { text: money(line.amount) },
        { text: String(line.method || '—') },
        { text: String(line.reference || '—') },
        line.status,
      ],
    })),
  };

  // The bill's View / Pay button, outside a LiveModule table.
  const actionsOf = (bill: EntityRow): RowActionCtx => ({
    row: bill, busy: false, archived: false, reload: load,
    update: async () => undefined, remove: () => undefined, archive: () => undefined, restore: () => undefined, edit: () => undefined,
  });
  const latestPeriod = unpaid.latestBill ? periodLabel(unpaid.latestBill.billing_period) : '';

  return (
    <>
      <MetricsGrid metrics={[
        { ...metric('wbc1', 'Total Unpaid', money(unpaid.total), 'wallet', 'revenue'), hint: 'Previous Unpaid + Latest Unpaid' },
        { ...metric('wbc2', 'Previous Unpaid', money(unpaid.previous), 'history', 'invoices'), hint: 'Older bills not yet paid' },
        { ...metric('wbc3', 'Latest Unpaid', money(unpaid.latest), 'droplet', 'customers'), hint: latestPeriod ? `${latestPeriod} bill` : 'No bill yet' },
        { ...metric('wbc4', 'CAN', can || '—', 'id-card', 'profit'), hint: 'Customer Account Number' },
      ]} />
      <PanelHead
        title={`Water Billing${can ? ` · CAN ${can}` : ''}`}
        action={
          <div className="panel-head-actions">
            <select className="water-year-select" aria-label="Year" value={year} onChange={(e) => setYear(e.target.value)}>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
            <ActionButton
              label="Print"
              icon="printer"
              variant="secondary"
              onClick={() => printTable(`Water Billing ${year} · CAN ${can}`, statement, user?.fullName)}
            />
          </div>
        }
      />
      {loading ? (
        <p className="billing-helper">Loading your water bills…</p>
      ) : error ? (
        <p style={{ color: '#e25577', padding: '8px 2px' }}>{error}</p>
      ) : (
        <DataTable
          table={statement}
          filter={filter}
          className="billing-table water-statement"
          actionLabel="Bill"
          renderActions={(month) => { const bill = billOf.get(month); return bill ? <CustomerBillingAction c={actionsOf(bill)} /> : null; }}
        />
      )}
      <PanelHead title="Payment History" />
      <DataTable table={history} filter={filter} className="billing-table water-history" />
    </>
  );
}

/* ------------------------------------------------- Payment Options */
export function PaymentOptionsModule() {
  const { notify } = useToast();
  const [profiles, setProfiles] = useState<EntityRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [addOpen, setAddOpen] = useState(false);
  const [draft, setDraft] = useState<PaymentOptionDraft>(emptyPaymentOption);
  const [saving, setSaving] = useState(false);

  const loadProfiles = async () => {
    setLoading(true);
    try {
      const saved = await resourceService.list('payment-methods');
      setProfiles(saved.filter((p) => !p.archived));
    } catch {
      // silently ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadProfiles(); }, []);

  const addProfile = async () => {
    const { values, error } = paymentOptionValues(draft);
    if (!values) { notify(error!, 'error'); return; }
    setSaving(true);
    try {
      await resourceService.create('payment-methods', values);
      await loadProfiles();
      notify('Payment option saved.');
      setDraft(emptyPaymentOption());
      setAddOpen(false);
    } catch (cause) {
      notify(cause instanceof ApiError ? cause.message : 'Could not save payment option.', 'error');
    } finally { setSaving(false); }
  };

  const closeModal = () => {
    setAddOpen(false);
    setDraft(emptyPaymentOption());
  };

  return (
    <>
      <div className="billing-payment-info-panel panel">
        <div className="billing-payment-info-head">
          <div>
            <h3 className="billing-payment-info-title">Payment Options</h3>
            <p className="billing-payment-info-sub">
              {loading
                ? 'Loading…'
                : profiles.length > 0
                  ? `${profiles.length} active payment option${profiles.length !== 1 ? 's' : ''}`
                  : 'No payment options saved yet'}
            </p>
          </div>
          <button className="btn-primary billing-add-payment-btn" onClick={() => setAddOpen(true)}>
            + Add Payment Option
          </button>
        </div>

        {loading ? (
          <p style={{ color: 'var(--muted)', padding: '8px 0' }}>Loading payment options…</p>
        ) : profiles.length === 0 ? (
          <p style={{ color: 'var(--muted)', padding: '8px 0' }}>
            No payment options yet. Add one to attach it to bills you issue.
          </p>
        ) : (
          <div className="billing-payment-info-list">
            {profiles.map((p) => (
              <PaymentProfileCard key={String(p.id)} profile={p} onDeleted={loadProfiles} />
            ))}
          </div>
        )}
      </div>

      <Modal
        title="Add Payment Option"
        open={addOpen}
        wide
        onClose={closeModal}
        onSubmit={addProfile}
        submitText="Save Payment Option"
        submitting={saving}
      >
        <PaymentOptionFields draft={draft} onChange={setDraft} />
      </Modal>
    </>
  );
}

/* ------------------------------------------------ Customer Service Chat --- */
interface SupportThread {
  key: string;
  customerId: string;
  customerName: string;
  customerEmail: string;
  incidentRef: string;
  messages: EntityRow[];
}

export function InquiriesModule({ filter = '' }: ModuleProps) {
  const { user } = useAuth();
  const { stats } = useStats();
  const { notify } = useToast();
  const isCustomer = user!.role === 'customer';
  const [messages, setMessages] = useState<EntityRow[]>([]);
  const [selectedKey, setSelectedKey] = useState(isCustomer ? 'general' : '');
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  const load = async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      setMessages(await resourceService.list('support-messages'));
      setError('');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load inquiries.');
    } finally {
      if (!quiet) setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // Support inbox is chat-like, so it polls faster than tables — but still
    // pauses while the tab is hidden and catches up when it's visible again.
    return startVisiblePolling(() => load(true), 15_000, { refreshOnVisible: true });
  }, []);

  const threads = useMemo<SupportThread[]>(() => {
    const grouped = new Map<string, SupportThread>();
    for (const message of messages) {
      const customerId = String(message.customer_id ?? '');
      const incidentRef = String(message.incident_ref ?? '');
      const key = `${customerId}|${incidentRef || 'general'}`;
      const thread = grouped.get(key) ?? {
        key,
        customerId,
        customerName: String(message.customer_name ?? 'Customer'),
        customerEmail: String(message.customer_email ?? ''),
        incidentRef,
        messages: [],
      };
      thread.messages.push(message);
      grouped.set(key, thread);
    }
    return [...grouped.values()]
      .map((thread) => ({ ...thread, messages: thread.messages.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))) }))
      .filter((thread) => {
        const query = filter.trim().toLowerCase();
        return !query || thread.customerName.toLowerCase().includes(query) || thread.incidentRef.toLowerCase().includes(query);
      })
      .sort((a, b) => String(b.messages[b.messages.length - 1]?.created_at ?? '').localeCompare(String(a.messages[a.messages.length - 1]?.created_at ?? '')));
  }, [messages, filter]);

  const ownIncidents = useMemo(
    () => stats.incidents.filter((incident) =>
      String(incident.reported_by ?? '').trim().toLowerCase() === user!.fullName.trim().toLowerCase(),
    ),
    [stats.incidents, user],
  );

  useEffect(() => {
    if (!isCustomer && !selectedKey && threads[0]) setSelectedKey(threads[0].key);
  }, [isCustomer, selectedKey, threads]);

  const selectedThread = isCustomer
    ? threads.find((thread) => thread.incidentRef === (selectedKey === 'general' ? '' : selectedKey))
    : threads.find((thread) => thread.key === selectedKey);
  const visibleMessages = selectedThread?.messages ?? [];

  useEffect(() => {
    // Scroll only the message pane. scrollIntoView() also moves the dashboard
    // page itself, which can hide the chat title/header under the top bar.
    const messagePane = endRef.current?.parentElement;
    if (messagePane) messagePane.scrollTo({ top: messagePane.scrollHeight, behavior: 'smooth' });
  }, [visibleMessages.length, selectedKey]);

  const send = async () => {
    const message = draft.trim();
    if (!message || sending) return;
    if (!isCustomer && !selectedThread) return notify('Select a conversation first.', 'error');
    setSending(true);
    try {
      await resourceService.create('support-messages', {
        message,
        customer_id: isCustomer ? user!.id : selectedThread!.customerId,
        incident_ref: isCustomer ? (selectedKey === 'general' ? '' : selectedKey) : selectedThread!.incidentRef,
      });
      setDraft('');
      await load(true);
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Message could not be sent.', 'error');
    } finally {
      setSending(false);
    }
  };

  const conversationTitle = isCustomer
    ? selectedKey === 'general' ? 'General Customer Service' : `Incident ${selectedKey}`
    : selectedThread
      ? `${selectedThread.customerName} · ${selectedThread.incidentRef || 'General Customer Service'}`
      : 'Select a conversation';

  return (
    <>
      <PanelHead title="Inquiries & Customer Service" />
      <div className="support-chat-layout">
        <aside className="support-thread-list">
          <h3>{isCustomer ? 'Conversations' : 'Customer Inquiries'}</h3>
          {isCustomer ? (
            <>
              <button className={selectedKey === 'general' ? 'active' : ''} onClick={() => setSelectedKey('general')}>
                <strong>General Customer Service</strong>
                <span>Questions not tied to an incident</span>
              </button>
              {ownIncidents.map((incident) => (
                <button key={String(incident.id)} className={selectedKey === incident.ref_code ? 'active' : ''} onClick={() => setSelectedKey(String(incident.ref_code))}>
                  <strong>Incident {String(incident.ref_code)}</strong>
                  <span>{String(incident.description ?? '')}</span>
                </button>
              ))}
            </>
          ) : loading ? <p>Loading conversations…</p> : threads.length === 0 ? (
            <p className="support-empty">No customer inquiries yet.</p>
          ) : threads.map((thread) => (
            <button key={thread.key} className={selectedKey === thread.key ? 'active' : ''} onClick={() => setSelectedKey(thread.key)}>
              <strong>{thread.customerName}</strong>
              <span>{thread.incidentRef ? `Incident ${thread.incidentRef}` : 'General Customer Service'}</span>
              <small>{String(thread.messages[thread.messages.length - 1]?.message ?? '')}</small>
            </button>
          ))}
        </aside>

        <section className="support-conversation">
          <header>
            <strong>{conversationTitle}</strong>
            {!isCustomer && selectedThread?.customerEmail && <span>{selectedThread.customerEmail}</span>}
          </header>
          <div className="support-message-list">
            {error ? <p className="support-error">{error}</p> : loading ? <p>Loading messages…</p> : visibleMessages.length === 0 ? (
              <div className="support-empty-chat"><strong>No messages yet</strong><span>Send the first message to start this conversation.</span></div>
            ) : visibleMessages.map((message) => {
              const mine = String(message.sender_id) === user!.id;
              return (
                <div key={String(message.id)} className={`support-message${mine ? ' mine' : ''}`}>
                  <div>
                    <strong>{mine ? 'You' : String(message.sender_name ?? 'Customer Service')}</strong>
                    <p>{String(message.message ?? '')}</p>
                    <time>{new Date(String(message.created_at)).toLocaleString('en-PH')}</time>
                  </div>
                </div>
              );
            })}
            <div ref={endRef} />
          </div>
          {(isCustomer || selectedThread) && (
            <div className="support-composer">
              <textarea
                value={draft}
                maxLength={2000}
                placeholder="Type your message…"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <button type="button" onClick={() => void send()} disabled={!draft.trim() || sending}>{sending ? 'Sending…' : 'Send'}</button>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

/* --------------------------------------------------- Supply Requests */
// SupplyRequestsModule is superseded by RequestsModule (which handles both
// MRF and General/supply request types in one unified view). This alias is
// kept so existing imports in roleViews.tsx continue to compile while the
// transition is completed.
export const SupplyRequestsModule = RequestsModule;
