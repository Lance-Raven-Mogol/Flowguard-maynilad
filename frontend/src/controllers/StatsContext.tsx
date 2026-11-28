/**
 * Stats controller — fetches every operational entity once for the dashboard
 * shell and shares the snapshot with the overview, the sidebar badges and the
 * topbar notification bell. A single source of truth keeps those three in sync.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  RESOURCE_CHANGE_EVENT,
  RESOURCE_CHANGE_KEY,
  resourceService,
  type EntityRow,
} from '../services/resourceService';
import { api } from '../services/apiClient';
import { startVisiblePolling } from '../services/polling';
import { useAuth } from './AuthContext';

/** Minimal user shape needed for job-level promotion alerts. */
export interface StatsUser {
  id: string;
  fullName: string;
  role: string;
  jobLevel: string | null;
  isArchived: boolean;
}

export interface DashboardStats {
  incidents: EntityRow[];
  jobOrders: EntityRow[];
  materials: EntityRow[];
  materialRequests: EntityRow[];
  assets: EntityRow[];
  advisories: EntityRow[];
  payments: EntityRow[];
  /** Not in Good Condition leftovers — Inventory Officer and General Manager only. */
  wasteDisposals: EntityRow[];
  /** Staff user list — populated only for the General Manager role; empty for others. */
  users: StatsUser[];
}

const EMPTY: DashboardStats = {
  incidents: [],
  jobOrders: [],
  materials: [],
  materialRequests: [],
  assets: [],
  advisories: [],
  payments: [],
  wasteDisposals: [],
  users: [],
};

const ENTITIES: [keyof Omit<DashboardStats, 'users'>, string][] = [
  ['incidents', 'incidents'],
  ['jobOrders', 'job-orders'],
  ['materials', 'materials'],
  ['materialRequests', 'material-requests'],
  ['assets', 'assets'],
  ['advisories', 'advisories'],
  ['payments', 'payments'],
  ['wasteDisposals', 'waste-disposals'],
];

interface StatsValue {
  stats: DashboardStats;
  loading: boolean;
  reload: () => Promise<void>;
}

const StatsContext = createContext<StatsValue | null>(null);


export function StatsProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const canFetchUsers = user?.role === 'general-manager';
  const canFetchPayments = ['general-manager', 'commercial-department', 'customer'].includes(user?.role ?? '');
  const canFetchWaste = ['general-manager', 'inventory-officer'].includes(user?.role ?? '');
  const accessibleEntities = useMemo(
    () => ENTITIES.filter(([key]) =>
      (key !== 'payments' || canFetchPayments) &&
      (key !== 'wasteDisposals' || canFetchWaste)),
    [canFetchPayments, canFetchWaste],
  );
  const [stats, setStats] = useState<DashboardStats>(EMPTY);
  const [loading, setLoading] = useState(true);

  /** Only GM dashboard alerts need the staff list; skip requests for other roles. */
  const fetchUsers = useCallback(async (): Promise<StatsUser[]> => {
    if (!canFetchUsers) return [];
    try {
      const res = await api.get<{ data: Array<{ id: string; fullName: string; role: string; jobLevel: string | null; isArchived: boolean }> }>('/users');
      return res.data.map((u) => ({
        id: u.id,
        fullName: u.fullName,
        role: u.role,
        jobLevel: u.jobLevel ?? null,
        isArchived: u.isArchived ?? false,
      }));
    } catch {
      return [];
    }
  }, [canFetchUsers]);

  /** Full fetch — shows the loading state (used on first mount). */
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const [results, users] = await Promise.all([
        Promise.all(accessibleEntities.map(([, slug]) => resourceService.list(slug).catch(() => [] as EntityRow[]))),
        fetchUsers(),
      ]);
      const next = { ...EMPTY };
      accessibleEntities.forEach(([key], i) => {
        next[key] = results[i];
      });
      next.users = users;
      setStats(next);
    } finally {
      setLoading(false);
    }
  }, [accessibleEntities, fetchUsers]);

  /** Silent background fetch — no loading flash, just updates the data. */
  const silentReload = useCallback(async () => {
    try {
      const [results, users] = await Promise.all([
        Promise.all(accessibleEntities.map(([, slug]) => resourceService.list(slug).catch(() => [] as EntityRow[]))),
        fetchUsers(),
      ]);
      const next = { ...EMPTY };
      accessibleEntities.forEach(([key], i) => {
        next[key] = results[i];
      });
      next.users = users;
      setStats(next);
    } catch {
      /* network blip — keep the last good snapshot */
    }
  }, [accessibleEntities, fetchUsers]);

  // Initial load.
  useEffect(() => {
    reload();
  }, [reload]);

  // Background polling — fallback for changes made from another browser or
  // device. Paused while the tab is hidden; same-browser changes, focus and
  // tab-visible events below refresh immediately.
  useEffect(() => startVisiblePolling(silentReload), [silentReload]);

  // Refresh immediately when another FlowGuard tab creates/updates a record,
  // and whenever this dashboard becomes active again. Polling remains the
  // fallback for changes made from another browser or device.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === RESOURCE_CHANGE_KEY) void silentReload();
    };
    const onResourceChange = () => void silentReload();
    const onFocus = () => void silentReload();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void silentReload();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(RESOURCE_CHANGE_EVENT, onResourceChange);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(RESOURCE_CHANGE_EVENT, onResourceChange);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [silentReload]);

  const value = useMemo(() => ({ stats, loading, reload }), [stats, loading, reload]);
  return <StatsContext.Provider value={value}>{children}</StatsContext.Provider>;
}

export function useStats(): StatsValue {
  const ctx = useContext(StatsContext);
  if (!ctx) throw new Error('useStats must be used within a StatsProvider');
  return ctx;
}

/* --------------------------------------------------- Derived insights ----- */
const isOpen = (i: EntityRow) => i.status !== 'resolved';

/** Completed job orders with released materials not used, returned or reported damaged (#4.4). */
function unreturnedMaterials(jobOrders: EntityRow[]): EntityRow[] {
  return jobOrders.filter((j) => {
    const acc = j.material_accounting as { unaccounted_total?: number } | null | undefined;
    return !j.archived && Number(acc?.unaccounted_total ?? 0) > 0;
  });
}
/** "1 pc Degree Bend, 2 m Pipe" — what a job order still has to return. */
function unreturnedText(job: EntityRow): string {
  const acc = job.material_accounting as { items?: { material_name: string; unit: string; unaccounted: number }[] } | null | undefined;
  return (acc?.items ?? []).filter((i) => i.unaccounted > 0).map((i) => `${i.unaccounted} ${i.unit} ${i.material_name}`.replace(/\s+/g, ' ')).join(', ');
}
const unreturnedKey = (job: EntityRow) =>
  `unreturned:${String(job.id)}:${Number((job.material_accounting as { unaccounted_total?: number } | null)?.unaccounted_total ?? 0)}`;

export interface Alert {
  /** Stable identity for read/seen tracking — independent of the user's name. */
  key: string;
  icon: string;
  title: string;
  detail: string;
  tone: 'info' | 'warn' | 'danger';
  /** Sidebar view id to open when this notification is clicked. */
  view: string;
}

/** Stable key for an aggregate alert: tag + the sorted ids it covers. */
const aggKey = (tag: string, rows: EntityRow[]) => `${tag}:${rows.map((r) => r.id).sort().join(',')}`;

/** Urgency → alert tone mapping. */
const urgencyTone = (urgency: unknown): Alert['tone'] => {
  if (urgency === 'high') return 'danger';
  if (urgency === 'medium') return 'warn';
  return 'info';
};

/** In stock but at the reorder point or down to 10 units — time to add stock (#7). */
const needsRestock = (m: EntityRow): boolean => {
  const qty = Number(m.quantity ?? 0);
  return !m.archived && m.status !== 'defective' && qty > 0 && qty <= Math.max(10, Number(m.min_level ?? 10));
};

/** Human-readable incident status label. */
const INCIDENT_STATUS_WORD: Record<string, string> = {
  under_verification: 'Pending',
  in_progress: 'Ongoing',
  for_estimation: 'Priced',
  for_billing: 'Billing',
};
const incidentStatusLabel = (status: unknown): string =>
  INCIDENT_STATUS_WORD[String(status ?? '')] ?? String(status ?? '');

const customerCanTrackIncident = (incident: EntityRow, customerId: string, fullName: string): boolean =>
  String(incident.reported_by_id ?? '') === customerId ||
  String(incident.reported_by ?? '').trim().toLowerCase() === fullName.trim().toLowerCase() ||
  String(incident.bill_to_customer_id ?? '') === customerId ||
  String(incident.bill_to_customer_name ?? '').trim().toLowerCase() === fullName.trim().toLowerCase();

const planVersion = (incident: EntityRow): string => {
  if (incident.site_action_updated_at) return String(incident.site_action_updated_at);
  const text = String(incident.site_action ?? '');
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = ((hash << 5) - hash + text.charCodeAt(index)) | 0;
  return Math.abs(hash).toString(36);
};

const sitePlanBadgeId = (incident: EntityRow): string => `site-plan:${incident.id}:${planVersion(incident)}`;
/** Findings the Zone Specialist sent to the Commercial Department for review. */
const findingsToReview = (incidents: EntityRow[]): EntityRow[] => incidents.filter((i) =>
  i.status === 'under_verification' && String(i.remarks ?? '').trim() !== '' &&
  (String(i.findings_status ?? '') || 'pending') === 'pending');
/** Findings the Commercial Department sent back to the Zone Specialist. */
const findingsDisapproved = (incidents: EntityRow[]): EntityRow[] => incidents.filter((i) =>
  i.status === 'under_verification' && i.findings_status === 'disapproved');
const findingsBadgeId = (incident: EntityRow): string =>
  `findings:${incident.id}:${String(incident.findings_status ?? 'pending')}:${String(incident.findings_reviewed_at ?? incident.findings_submitted_at ?? '')}`;
const billingBadgeId = (bill: EntityRow): string => `billing:${bill.id}:${String(bill.status ?? 'unpaid')}`;
const wasteBadgeId = (w: EntityRow): string => `waste:${w.id}:${String(w.status ?? '')}`;
const paymentStatusLabel = (status: unknown): string =>
  String(status ?? 'unpaid').replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
const paymentTone = (status: unknown): Alert['tone'] => {
  if (['rejected', 'overdue', 'late'].includes(String(status))) return 'danger';
  if (['unpaid', 'pending', 'for_verification'].includes(String(status))) return 'warn';
  return 'info';
};

const isMrf = (r: EntityRow) => (String(r.request_type ?? '').trim() || 'mrf') === 'mrf';
/** MRF workflow step names (Inventory verifies → GM approves → Inventory releases). */
const MRF_STEP_LABEL: Record<string, string> = {
  pending: 'For Stock Verification',
  verified: 'Stock verified, for GM approval',
  approved: 'Approved, for release',
  released: 'Released',
  rejected: 'Rejected',
};

/** Role-aware notification feed derived from the live snapshot. */
export function buildAlerts(stats: DashboardStats, role: string, fullName: string, userId = ''): Alert[] {
  const alerts: Alert[] = [];
  const outOfStock = stats.materials.filter((m) => m.status === 'out_of_stock' || Number(m.quantity) === 0);
  const lowStock = stats.materials.filter(needsRestock);
  const defective = stats.materials.filter((m) => m.status === 'defective');
  const mrfs = stats.materialRequests.filter(isMrf);
  const mrfsToVerify = mrfs.filter((r) => r.status === 'pending');
  const mrfsToApprove = mrfs.filter((r) => r.status === 'verified');
  const mrfsToRelease = mrfs.filter((r) => r.status === 'approved');
  const criticalAssets = stats.assets.filter((a) => Number(a.health_score) < 15 || a.condition === 'dispose' || a.condition === 'needs_replacement');
  const openIncidents = stats.incidents.filter(isOpen);
  const draftAdvisories = stats.advisories.filter((a) => a.status !== 'published' && a.status !== 'approved');
  const pendingPurchases = stats.materialRequests.filter((r) => r.request_type === 'purchase' && r.status === 'pending');
  const overduePayments = stats.payments.filter((p) => p.status === 'overdue' || p.status === 'late');
  const pendingSupplies = stats.materialRequests.filter((r) => r.request_type === 'general' && r.status === 'pending');
  const incidentsWithSitePlan = stats.incidents.filter((i) => String(i.site_action ?? '').trim() !== '');
  const activeWaste = stats.wasteDisposals.filter((w) => !w.archived);
  const wasteToDispose = activeWaste.filter((w) => w.status === 'pending_disposal' || w.status === 'rejected');
  const wasteToVerify = activeWaste.filter((w) => w.status === 'disposed');
  const unreturned = unreturnedMaterials(stats.jobOrders);

  // Which sidebar view each alert kind opens, per role.
  const incView = role === 'general-manager' ? 'incidents' : role === 'zone-specialist' ? 'investigations' : 'joborders';
  const matView = role === 'general-manager' ? 'inventory' : 'materials';
  const mrfView = role === 'general-manager' ? 'requests' : 'mrf';

  if (role === 'customer') {
    const trackable = stats.incidents.filter((i) => customerCanTrackIncident(i, userId, fullName));
    const mine = trackable.filter(isOpen);
    mine.forEach((i) =>
      alerts.push({
        key: `inc:${i.id}:${i.status}`,
        view: 'complaints',
        icon: 'message-square',
        title: `Complaint ${i.ref_code} is ${incidentStatusLabel(i.status)}`,
        detail: String(i.description ?? ''),
        tone: 'info',
      }),
    );
    trackable
      .filter((i) => String(i.site_action ?? '').trim() !== '')
      .forEach((i) => alerts.push({
        key: sitePlanBadgeId(i),
        view: 'complaints',
        icon: 'clipboard-list',
        title: `Site visit plan added for ${i.ref_code}`,
        detail: String(i.site_action).slice(0, 100),
        tone: 'info',
      }));
    stats.payments.forEach((bill) => {
      const status = String(bill.status ?? 'unpaid');
      const title = status === 'unpaid' || status === 'pending'
        ? `New bill ${bill.ref_code ?? ''}`
        : status === 'for_verification'
          ? `Payment for ${bill.ref_code ?? ''} is under verification`
          : status === 'paid'
            ? `Payment confirmed for ${bill.ref_code ?? ''}`
            : `Bill ${bill.ref_code ?? ''} — ${paymentStatusLabel(status)}`;
      alerts.push({
        key: billingBadgeId(bill),
        view: 'billing',
        icon: 'credit-card',
        title,
        detail: `PHP ${Number(bill.amount ?? 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })} · ${String(bill.service_description ?? bill.incident_ref ?? '')}`.slice(0, 110),
        tone: paymentTone(status),
      });
    });
    stats.advisories
      .filter((a) => a.status === 'published' || a.status === 'approved')
      .slice(0, 3)
      .forEach((a) => alerts.push({ key: `adv:${a.id}`, view: 'advisories', icon: 'megaphone', title: String(a.title), detail: String(a.area ?? ''), tone: a.type === 'emergency' ? 'danger' : 'info' }));
    return alerts;
  }

  if (role === 'commercial-department') {
    incidentsWithSitePlan.forEach((i) => alerts.push({
      key: sitePlanBadgeId(i),
      view: 'incidents',
      icon: 'clipboard-list',
      title: `Site visit plan added for ${i.ref_code}`,
      detail: `${String(i.reported_by ?? 'Customer')} · ${String(i.site_action).slice(0, 80)}`,
      tone: 'info',
    }));
    findingsToReview(stats.incidents).forEach((i) => alerts.push({
      key: findingsBadgeId(i),
      view: 'incidents',
      icon: 'clipboard-check',
      title: `Review the investigation findings for ${i.ref_code}`,
      detail: `${String(i.reported_by ?? 'Customer')} · ${String(i.remarks).slice(0, 80)}`,
      tone: 'warn',
    }));
    stats.payments
      .filter((bill) => ['for_verification', 'overdue', 'late'].includes(String(bill.status ?? '')))
      .forEach((bill) => alerts.push({
        key: billingBadgeId(bill),
        view: 'billing',
        icon: 'credit-card',
        title: String(bill.status) === 'for_verification'
          ? `Payment awaiting verification — ${bill.ref_code ?? ''}`
          : `Overdue bill — ${bill.ref_code ?? ''}`,
        detail: `${String(bill.customer_name ?? 'Customer')} · PHP ${Number(bill.amount ?? 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
        tone: paymentTone(bill.status),
      }));
  }

  if (['inventory-officer', 'general-manager'].includes(role)) {
    if (outOfStock.length) alerts.push({ key: aggKey('outofstock', outOfStock), view: matView, icon: 'package-x', title: `${outOfStock.length} material(s) out of stock`, detail: outOfStock.map((m) => m.name).slice(0, 3).join(', '), tone: 'danger' });
    if (lowStock.length) alerts.push({ key: aggKey('lowstock', lowStock), view: matView, icon: 'alert-triangle', title: `${lowStock.length} material(s) need restocking`, detail: `Add stock: ${lowStock.map((m) => `${m.name} (${m.quantity} left)`).slice(0, 3).join(', ')}`, tone: 'warn' });
    if (defective.length) alerts.push({ key: aggKey('defective', defective), view: matView, icon: 'package-x', title: `${defective.length} defective item(s)`, detail: 'Flagged for disposal / review', tone: 'danger' });
    if (role === 'inventory-officer') {
      if (mrfsToVerify.length) alerts.push({ key: aggKey('mrf-verify', mrfsToVerify), view: mrfView, icon: 'file-input', title: `${mrfsToVerify.length} MRF(s) need stock verification`, detail: 'Check stock, then send to the General Manager', tone: 'warn' });
      if (mrfsToRelease.length) alerts.push({ key: aggKey('mrf-release', mrfsToRelease), view: mrfView, icon: 'package-check', title: `${mrfsToRelease.length} MRF(s) ready for release`, detail: 'Approved by the General Manager', tone: 'info' });
      wasteToDispose.forEach((w) => alerts.push({
        key: wasteBadgeId(w),
        view: 'waste',
        icon: 'trash-2',
        title: w.status === 'rejected'
          ? `Disposal ${w.ref_code} was rejected by the GM`
          : `Dispose ${w.quantity} ${w.unit ?? ''} of ${w.material_name}`.replace(/\s+/g, ' '),
        detail: w.status === 'rejected'
          ? String(w.verification_notes ?? 'Redo the disposal').slice(0, 100)
          : `Not in Good Condition · ${String(w.job_order_ref ?? '')} · ${String(w.reported_by ?? '')}`,
        tone: w.status === 'rejected' ? 'danger' : 'warn',
      }));
    } else {
      if (mrfsToApprove.length) alerts.push({ key: aggKey('mrf-approve', mrfsToApprove), view: mrfView, icon: 'file-input', title: `${mrfsToApprove.length} MRF(s) awaiting your approval`, detail: 'Stock verified by the Inventory Officer', tone: 'warn' });
      wasteToVerify.forEach((w) => alerts.push({
        key: wasteBadgeId(w),
        view: 'waste',
        icon: 'trash-2',
        title: `Verify disposal ${w.ref_code}`,
        detail: `${w.quantity} ${w.unit ?? ''} of ${w.material_name} · disposed by ${String(w.disposed_by ?? 'Inventory')}`.replace(/\s+/g, ' '),
        tone: 'warn',
      }));
    }
    if (pendingPurchases.length) alerts.push({ key: aggKey('purchase', pendingPurchases), view: 'purchase', icon: 'shopping-cart', title: `${pendingPurchases.length} purchase request(s) pending`, detail: 'Awaiting approval', tone: 'warn' });
  }

  // Per-incident alerts for staff roles — each new complaint gets its own key
  // so the bell lights up immediately when a new one arrives, even if the user
  // has already seen previous incidents.
  if (role === 'zone-specialist') {
    findingsDisapproved(stats.incidents).forEach((i) => alerts.push({
      key: findingsBadgeId(i),
      view: incView,
      icon: 'circle-x',
      title: `Findings for ${i.ref_code} were disapproved`,
      detail: String(i.findings_reason ?? 'Correct and resubmit the findings').slice(0, 100),
      tone: 'danger',
    }));
  }

  if (['zone-specialist', 'technical-team', 'general-manager'].includes(role)) {
    openIncidents.forEach((i) =>
      alerts.push({
        key: `inc:${i.id}:${i.status}`,
        view: incView,
        icon: 'message-square',
        title: `Complaint ${i.ref_code} — ${incidentStatusLabel(i.status)}`,
        detail: `${String(i.urgency ?? 'medium')} urgency · ${String(i.location ?? i.description ?? '')}`.slice(0, 80),
        tone: urgencyTone(i.urgency),
      }),
    );
    if (criticalAssets.length) alerts.push({ key: aggKey('asset', criticalAssets), view: 'assets', icon: 'wrench', title: `${criticalAssets.length} asset(s) need attention`, detail: criticalAssets.map((a) => a.name).slice(0, 3).join(', '), tone: 'warn' });
  }

  if (role === 'general-manager') {
    // Staff members whose job level hasn't been set yet.
    const JOB_LEVEL_ROLES = new Set(['zone-specialist', 'technical-team', 'inventory-officer', 'contractor']);
    const unleveled = stats.users.filter((u) => !u.isArchived && JOB_LEVEL_ROLES.has(u.role) && u.jobLevel === null);
    if (unleveled.length) {
      alerts.push({
        key: `joblevel:unset:${unleveled.map((u) => u.id).sort().join(',')}`,
        view: 'users',
        icon: 'badge',
        title: `${unleveled.length} staff member${unleveled.length === 1 ? '' : 's'} without a job level`,
        detail: `Set job levels for: ${unleveled.map((u) => u.fullName).slice(0, 3).join(', ')}${unleveled.length > 3 ? ` +${unleveled.length - 3} more` : ''}`,
        tone: 'info',
      });
    }
    if (draftAdvisories.length) alerts.push({ key: aggKey('draftadv', draftAdvisories), view: 'advisories', icon: 'megaphone', title: `${draftAdvisories.length} advisory(ies) awaiting publish`, detail: 'Review and approve', tone: 'info' });
    if (overduePayments.length) alerts.push({ key: aggKey('overdue', overduePayments), view: 'payments', icon: 'credit-card', title: `${overduePayments.length} payment(s) overdue`, detail: 'Follow up required', tone: 'danger' });
    if (pendingSupplies.length) alerts.push({ key: aggKey('supplies', pendingSupplies), view: 'requests', icon: 'package', title: `${pendingSupplies.length} supply request(s) pending`, detail: 'Awaiting fulfillment', tone: 'warn' });
  }

  // Unused materials not yet returned: the Inventory Officer and GM follow up,
  // the team leader of the job order is reminded to return them.
  const unreturnedAlert = (j: EntityRow, view: string, leader: boolean): Alert => ({
    key: unreturnedKey(j),
    view,
    icon: 'package-x',
    title: leader
      ? `Return the unused materials of ${String(j.ref_code ?? '')}`
      : `${String(j.ref_code ?? '')}: unused materials not yet returned`,
    detail: `${unreturnedText(j)}${leader ? ' · Materials → Log Leftovers' : ` · Team leader ${String(j.team_leader ?? '—')}`}`.slice(0, 120),
    tone: 'danger',
  });
  if (role === 'inventory-officer' || role === 'general-manager') {
    unreturned.forEach((j) => alerts.push(unreturnedAlert(j, role === 'inventory-officer' ? 'mrf' : 'joborders', false)));
  }
  if (['contractor', 'inhouse-team'].includes(role)) {
    unreturned
      .filter((j) => String(j.team_leader ?? '').trim().toLowerCase() === fullName.trim().toLowerCase())
      .forEach((j) => alerts.push(unreturnedAlert(j, 'joborders', true)));
  }

  // Requesters hear about each step of their own MRFs.
  if (['technical-team', 'contractor', 'inhouse-team'].includes(role)) {
    const requestsView = role === 'technical-team' ? 'materials' : 'requests';
    mrfs
      .filter((r) => r.status !== 'pending' && (String(r.requested_by_id ?? '') === userId || String(r.requested_by ?? '').toLowerCase() === fullName.toLowerCase()))
      .forEach((r) => alerts.push({
        key: `mrf:${r.id}:${r.status}`,
        view: requestsView,
        icon: 'file-input',
        title: `MRF ${r.ref_code} — ${MRF_STEP_LABEL[String(r.status)] ?? String(r.status)}`,
        detail: `${String(r.job_order_ref ?? '')} · ${String(r.material_name ?? '')}`.replace(/^ · /, '').slice(0, 100),
        tone: r.status === 'rejected' ? 'danger' : 'info',
      }));
  }
  return alerts;
}

const ids = (rows: EntityRow[]) => rows.map((r) => String(r.id));

/**
 * The item ids contributing to each sidebar badge, keyed by view id. Tracking
 * ids (not just counts) lets the notification layer mark a tab's items as seen
 * when it's opened, so the badge clears until genuinely new items arrive.
 */
export function buildBadgeItems(stats: DashboardStats, role: string, fullName: string, userId = ''): Record<string, string[]> {
  const open = ids(stats.incidents.filter(isOpen));
  const mrfs = stats.materialRequests.filter(isMrf);
  const mrfsToVerify = ids(mrfs.filter((r) => r.status === 'pending'));
  const mrfsToApprove = ids(mrfs.filter((r) => r.status === 'verified'));
  const mrfsToRelease = ids(mrfs.filter((r) => r.status === 'approved'));
  const outOfStock = ids(stats.materials.filter((m) => m.status === 'out_of_stock' || Number(m.quantity) === 0));
  const lowStock = ids(stats.materials.filter(needsRestock));
  const activeJobs = ids(stats.jobOrders.filter((j) => j.status === 'pending' || j.status === 'in_progress'));
  const draftAdv = ids(stats.advisories.filter((a) => a.status !== 'published' && a.status !== 'approved'));
  const pendingPurchases = ids(stats.materialRequests.filter((r) => r.request_type === 'purchase' && r.status === 'pending'));
  const overduePayments = ids(stats.payments.filter((p) => p.status === 'overdue' || p.status === 'late'));
  const pendingSupplies = ids(stats.materialRequests.filter((r) => r.request_type === 'general' && r.status === 'pending'));
  const sitePlanItems = stats.incidents
    .filter((i) => String(i.site_action ?? '').trim() !== '')
    .map(sitePlanBadgeId);
  const billingItems = stats.payments.map(billingBadgeId);
  const billingReviewItems = stats.payments
    .filter((bill) => ['for_verification', 'overdue', 'late'].includes(String(bill.status ?? '')))
    .map(billingBadgeId);

  const JOB_LEVEL_ROLES = new Set(['zone-specialist', 'technical-team', 'inventory-officer', 'contractor']);
  const activeWaste = stats.wasteDisposals.filter((w) => !w.archived);
  const wasteToDispose = activeWaste.filter((w) => w.status === 'pending_disposal' || w.status === 'rejected').map(wasteBadgeId);
  const wasteToVerify = activeWaste.filter((w) => w.status === 'disposed').map(wasteBadgeId);
  const unreturnedJobs = unreturnedMaterials(stats.jobOrders).map(unreturnedKey);

  const unlevedUsers = stats.users
    .filter((u) => !u.isArchived && JOB_LEVEL_ROLES.has(u.role) && u.jobLevel === null)
    .map((u) => u.id);

  switch (role) {
    case 'customer':
      {
        const trackable = stats.incidents.filter((i) => customerCanTrackIncident(i, userId, fullName));
      return {
        complaints: [
          ...ids(trackable.filter(isOpen)),
          ...trackable.filter((i) => String(i.site_action ?? '').trim() !== '').map(sitePlanBadgeId),
        ],
        billing: billingItems,
      };
      }
    case 'zone-specialist':
      return { investigations: [...open, ...findingsDisapproved(stats.incidents).map(findingsBadgeId)] };
    case 'technical-team':
      return { joborders: activeJobs };
    case 'inventory-officer':
      return { materials: [...outOfStock, ...lowStock], mrf: [...mrfsToVerify, ...mrfsToRelease, ...pendingPurchases, ...unreturnedJobs], waste: wasteToDispose };
    case 'general-manager':
      return { incidents: open, joborders: unreturnedJobs, requests: [...mrfsToApprove, ...pendingSupplies, ...pendingPurchases], advisories: draftAdv, payments: overduePayments, inventory: [...outOfStock, ...lowStock], users: unlevedUsers, waste: wasteToVerify };
    case 'commercial-department':
      return { incidents: [...sitePlanItems, ...findingsToReview(stats.incidents).map(findingsBadgeId)], billing: billingReviewItems };
    default:
      return {};
  }
}
