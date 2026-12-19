/**
 * Monthly Report (panel feedback #10) — one page for the General Manager: pick a
 * month and see what was billed and collected, which materials left inventory,
 * the complaints filed, and the job orders finished. Print it or export a CSV.
 * Archived records are left out.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { useAuth } from '../../controllers/AuthContext';
import { ApiError } from '../../services/apiClient';
import { resourceService, type EntityRow } from '../../services/resourceService';
import { incidentCategory, incidentStatusLabel, incidentTypeLabel } from '../../config/modules';
import { ActionButton, PanelHead } from '../components/panels';
import { printHtml } from '../components/print';

const CASH_WALK_IN = 'Cash (Walk-in)';

const pad = (n: number) => String(n).padStart(2, '0');
const monthKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
/** Month of a timestamp, in local time ('' if not a date). */
const monthOfTimestamp = (v: unknown): string => {
  if (!v) return '';
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? '' : monthKey(d);
};
/** Month of a date-only value such as '2026-12-15'. */
const monthOfDate = (v: unknown): string => (/^\d{4}-\d{2}/.test(String(v ?? '')) ? String(v).slice(0, 7) : '');
const monthLabel = (key: string) =>
  new Date(`${key}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });
const shiftMonth = (key: string, by: number) => {
  const [y, m] = key.split('-').map(Number);
  return monthKey(new Date(y, m - 1 + by, 1));
};

const amountText = (n: number) => n.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const peso = (n: number) => `₱ ${amountText(n)}`;
const sum = (rows: EntityRow[], value: (r: EntityRow) => number) => rows.reduce((s, r) => s + value(r), 0);
const billAmount = (r: EntityRow) => Number(r.amount ?? 0) || 0;
/** What was actually received for a paid bill. */
const collectedAmount = (r: EntityRow) =>
  r.amount_paid !== null && r.amount_paid !== undefined && r.amount_paid !== '' ? Number(r.amount_paid) || 0 : billAmount(r);
/** A bill's confirmed payments (verified online or recorded cash), for bills paid in parts (#3). */
const installmentsOf = (r: EntityRow): EntityRow[] => (Array.isArray(r.installments) ? r.installments as EntityRow[] : []);
/** What is still owed on a bill: its amount less the payments made, or nothing once Paid. */
const balanceOf = (r: EntityRow) =>
  String(r.status) === 'paid' ? 0 : Math.max(0, billAmount(r) - installmentsOf(r).reduce((s, i) => s + (Number(i.amount) || 0), 0));
/**
 * Every payment received on a bill, each as a row with its own amount, method
 * and date: one per payment of a bill paid in parts, or the single payment of
 * a bill paid before partial payments were kept.
 */
const paymentsOf = (r: EntityRow): EntityRow[] => {
  const list = installmentsOf(r);
  if (list.length) {
    return list.map((i) => ({ ...r, amount_paid: i.amount, payment_method: i.method, paid_date: String(i.date || '').slice(0, 10) || String(i.confirmed_at ?? '').slice(0, 10) }));
  }
  return String(r.status) === 'paid' ? [{ ...r, paid_date: r.paid_date || r.payment_date }] : [];
};
const dateText = (v: unknown) => {
  const d = v ? new Date(String(v)) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString('en-PH', { dateStyle: 'medium' }) : '—';
};
const isMrf = (r: EntityRow) => (String(r.request_type ?? '').trim() || 'mrf') === 'mrf';
const OPEN_COMPLAINT = (status: string) => !['resolved', 'cancelled'].includes(status);

interface ReleasedItem { key: string; name: string; sku: string; unit: string; quantity: number; cost: number | null }
interface CompletedJob { row: EntityRow; completedAt: string; fromSchedule: boolean }

const toCsv = (rows: string[][]): string =>
  rows.map((r) => r.map((cell) => (/[",\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join(',')).join('\r\n');

export function MonthlyReport() {
  const { user } = useAuth();
  const thisMonth = monthKey(new Date());
  const [month, setMonth] = useState(thisMonth);
  const [data, setData] = useState<{
    payments: EntityRow[]; incidents: EntityRow[]; jobOrders: EntityRow[]; requests: EntityRow[]; logs: EntityRow[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reportRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    Promise.all([
      resourceService.list('payments'),
      resourceService.list('incidents'),
      resourceService.list('job-orders'),
      resourceService.list('material-requests'),
      // Only used to date job order completions; the report still works without it.
      resourceService.list('audit-logs').catch(() => [] as EntityRow[]),
    ])
      .then(([payments, incidents, jobOrders, requests, logs]) => {
        if (active) setData({ payments, incidents, jobOrders, requests, logs });
      })
      .catch((cause) => { if (active) setError(cause instanceof ApiError ? cause.message : 'Unable to load the report data.'); });
    return () => { active = false; };
  }, []);

  const report = useMemo(() => {
    if (!data) return null;
    const live = (rows: EntityRow[]) => rows.filter((r) => !r.archived);

    // ── Billing & collections
    const payments = live(data.payments);
    const issued = payments.filter((r) => monthOfTimestamp(r.created_at) === month);
    // Payments received this month, partial payments included.
    const paid = payments.flatMap(paymentsOf).filter((r) => monthOfDate(r.paid_date) === month);
    const cash = paid.filter((r) => String(r.payment_method ?? '') === CASH_WALK_IN);
    const online = paid.filter((r) => String(r.payment_method ?? '') !== CASH_WALK_IN);
    const unpaid = issued.filter((r) => String(r.status) !== 'paid');

    // ── Materials released from inventory (MRFs released this month)
    const released = live(data.requests).filter((r) =>
      isMrf(r) && String(r.status) === 'released' && monthOfTimestamp(r.released_at) === month);
    const items = new Map<string, ReleasedItem>();
    for (const mrf of released) {
      const lines: EntityRow[] = Array.isArray(mrf.items) && mrf.items.length
        ? (mrf.items as EntityRow[])
        : [{ id: String(mrf.id), material_sku: mrf.material_sku, material_name: mrf.material_name, quantity: mrf.quantity, unit: mrf.unit }];
      for (const line of lines) {
        const sku = String(line.material_sku ?? '').trim();
        const name = String(line.material_name ?? sku ?? '').trim() || 'Unnamed material';
        const key = sku || `custom:${name.toLowerCase()}`;
        const item = items.get(key) ?? { key, name, sku, unit: String(line.unit ?? ''), quantity: 0, cost: null };
        item.quantity += Number(line.quantity ?? 0) || 0;
        if (line.amount !== undefined && line.amount !== null) item.cost = (item.cost ?? 0) + (Number(line.amount) || 0);
        items.set(key, item);
      }
    }
    const releasedItems = [...items.values()].sort((a, b) => a.name.localeCompare(b.name));
    const releasedCost = releasedItems.reduce((s, i) => s + (i.cost ?? 0), 0);

    // ── Complaints filed this month
    const filed = live(data.incidents).filter((r) => monthOfTimestamp(r.created_at) === month);
    const byConcern = new Map<string, { category: string; concern: string; count: number }>();
    const byStatus = new Map<string, number>();
    for (const r of filed) {
      const type = String(r.type ?? '');
      const entry = byConcern.get(type) ?? { category: incidentCategory(type).label, concern: incidentTypeLabel(type), count: 0 };
      entry.count += 1;
      byConcern.set(type, entry);
      const status = incidentStatusLabel(r.status);
      byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
    }
    const concerns = [...byConcern.values()].sort((a, b) => b.count - a.count || a.concern.localeCompare(b.concern));
    const statuses = [...byStatus.entries()].sort((a, b) => b[1] - a[1]);
    const resolved = filed.filter((r) => String(r.status) === 'resolved').length;
    const stillOpen = filed.filter((r) => OPEN_COMPLAINT(String(r.status))).length;

    // ── Job orders completed this month (dated by the audit log entry that completed them)
    const completedOn = new Map<string, string>();
    for (const log of data.logs) {
      const details = (log.details ?? {}) as Record<string, unknown>;
      if (log.entity !== 'job-orders' || log.action !== 'update' || details.status !== 'completed') continue;
      const id = String(log.entity_id ?? '');
      const at = String(log.created_at ?? '');
      if (id && at && (!completedOn.has(id) || at > completedOn.get(id)!)) completedOn.set(id, at);
    }
    const jobOrders = live(data.jobOrders);
    const completed: CompletedJob[] = jobOrders
      .filter((r) => String(r.status) === 'completed')
      .map((row) => {
        const logged = completedOn.get(String(row.id));
        return { row, completedAt: logged ?? String(row.scheduled_date ?? ''), fromSchedule: !logged };
      })
      .filter((j) => (j.fromSchedule ? monthOfDate(j.completedAt) : monthOfTimestamp(j.completedAt)) === month)
      .sort((a, b) => a.completedAt.localeCompare(b.completedAt));
    const createdJobs = jobOrders.filter((r) => monthOfTimestamp(r.created_at) === month).length;

    return {
      issued, paid, cash, online, unpaid,
      released, releasedItems, releasedCost,
      filed, concerns, statuses, resolved, stillOpen,
      completed, createdJobs,
    };
  }, [data, month]);

  const title = `Monthly Report — ${monthLabel(month)}`;

  const exportCsv = () => {
    if (!report) return;
    const r = report;
    const rows: string[][] = [
      ['Monthly Report', monthLabel(month)],
      [],
      ['Billing & Collections', 'Count', 'Amount (PHP)'],
      ['Bills issued', String(r.issued.length), amountText(sum(r.issued, billAmount))],
      ['Collected (all)', String(r.paid.length), amountText(sum(r.paid, collectedAmount))],
      ['Collected online', String(r.online.length), amountText(sum(r.online, collectedAmount))],
      ['Collected walk-in cash', String(r.cash.length), amountText(sum(r.cash, collectedAmount))],
      ["This month's bills not yet paid (balance)", String(r.unpaid.length), amountText(sum(r.unpaid, balanceOf))],
      [],
      ['Materials Released', 'SKU', 'Quantity', 'Unit', 'Cost (PHP, FIFO)'],
      ...r.releasedItems.map((i) => [i.name, i.sku || 'Non-stock', String(i.quantity), i.unit, i.cost === null ? '' : amountText(i.cost)]),
      ['Total', '', '', '', amountText(r.releasedCost)],
      [],
      ['Complaints by Concern', 'Category', 'Count'],
      ...r.concerns.map((c) => [c.concern, c.category, String(c.count)]),
      ['Total filed', '', String(r.filed.length)],
      [],
      ['Complaints by Status (today)', 'Count'],
      ...r.statuses.map(([status, count]) => [status, String(count)]),
      [],
      ['Job Orders Completed', 'Title', 'Team', 'Team Leader', 'Completed On', 'Complaint'],
      ...r.completed.map((j) => [
        String(j.row.ref_code ?? ''), String(j.row.title ?? ''), String(j.row.team_name ?? j.row.team ?? ''),
        String(j.row.team_leader ?? ''), dateText(j.completedAt), String(j.row.incident_ref ?? ''),
      ]),
    ];
    const url = URL.createObjectURL(new Blob([`﻿${toCsv(rows)}`], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `monthly-report-${month}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const print = () => printHtml(title, reportRef.current?.innerHTML ?? '', user?.fullName);

  return (
    <>
      <PanelHead
        title="Monthly Report"
        action={
          <div className="panel-head-actions">
            <div className="date-range is-set month-picker" role="group" aria-label="Report month">
              <button type="button" className="month-picker-step" aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))}>
                <ChevronLeft />
              </button>
              <CalendarDays aria-hidden="true" />
              <input type="month" aria-label="Month" value={month} max={thisMonth} onChange={(e) => e.target.value && setMonth(e.target.value)} />
              <button type="button" className="month-picker-step" aria-label="Next month" disabled={month >= thisMonth} onClick={() => setMonth(shiftMonth(month, 1))}>
                <ChevronRight />
              </button>
            </div>
            <ActionButton label="Export CSV" icon="download" variant="secondary" onClick={exportCsv} />
            <ActionButton label="Print" icon="printer" variant="secondary" onClick={print} />
          </div>
        }
      />

      {error ? (
        <p style={{ color: '#e25577', padding: '8px 2px' }}>{error}</p>
      ) : !report ? (
        <p style={{ color: 'var(--muted)', padding: '8px 2px' }}>Loading the report…</p>
      ) : (
        <div className="monthly-report" ref={reportRef}>
          <div className="report-summary">
            <div><span>Total Collected</span><strong>{peso(sum(report.paid, collectedAmount))}</strong><small>{report.paid.length} payment{report.paid.length === 1 ? '' : 's'} received</small></div>
            <div><span>Total Billed</span><strong>{peso(sum(report.issued, billAmount))}</strong><small>{report.issued.length} bill{report.issued.length === 1 ? '' : 's'} issued</small></div>
            <div><span>Materials Released</span><strong>{peso(report.releasedCost)}</strong><small>{report.released.length} MRF{report.released.length === 1 ? '' : 's'} released</small></div>
            <div><span>Complaints Filed</span><strong>{report.filed.length}</strong><small>{report.resolved} resolved · {report.stillOpen} still open</small></div>
            <div><span>Job Orders Completed</span><strong>{report.completed.length}</strong><small>{report.createdJobs} created this month</small></div>
          </div>

          <section className="panel report-section">
            <h3 className="detail-section-title">Billing &amp; Collections</h3>
            <div className="charges-readonly-wrap">
              <table className="charges-readonly-table">
                <thead><tr><th>Item</th><th className="num">Count</th><th className="num">Amount</th></tr></thead>
                <tbody>
                  <tr><td>Bills issued this month</td><td className="num">{report.issued.length}</td><td className="num">{peso(sum(report.issued, billAmount))}</td></tr>
                  <tr><td>Collected online (GCash, Maya, bank)</td><td className="num">{report.online.length}</td><td className="num">{peso(sum(report.online, collectedAmount))}</td></tr>
                  <tr><td>Collected walk-in cash</td><td className="num">{report.cash.length}</td><td className="num">{peso(sum(report.cash, collectedAmount))}</td></tr>
                  <tr><td>This month's bills not yet paid (balance left)</td><td className="num">{report.unpaid.length}</td><td className="num">{peso(sum(report.unpaid, balanceOf))}</td></tr>
                </tbody>
                <tfoot><tr><td>Total collected</td><td className="num">{report.paid.length}</td><td className="num">{peso(sum(report.paid, collectedAmount))}</td></tr></tfoot>
              </table>
            </div>
            <p className="report-note">Collected counts the payments received this month, partial payments included, also on bills issued in earlier months.</p>
          </section>

          <section className="panel report-section">
            <h3 className="detail-section-title">Materials Released from Inventory</h3>
            {report.releasedItems.length === 0 ? <p className="report-empty">No material requests were released this month.</p> : (
              <div className="charges-readonly-wrap">
                <table className="charges-readonly-table">
                  <thead><tr><th>Material</th><th>SKU</th><th className="num">Quantity</th><th className="num">Cost (FIFO)</th></tr></thead>
                  <tbody>
                    {report.releasedItems.map((i) => (
                      <tr key={i.key}>
                        <td>{i.name}</td>
                        <td>{i.sku || 'Non-stock'}</td>
                        <td className="num">{i.quantity} {i.unit}</td>
                        <td className="num">{i.cost === null ? '—' : peso(i.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot><tr><td colSpan={3}>Total ({report.released.length} MRF{report.released.length === 1 ? '' : 's'})</td><td className="num">{peso(report.releasedCost)}</td></tr></tfoot>
                </table>
              </div>
            )}
          </section>

          <section className="panel report-section">
            <h3 className="detail-section-title">Complaints Filed</h3>
            {report.filed.length === 0 ? <p className="report-empty">No complaints were filed this month.</p> : (
              <div className="report-split">
                <div className="charges-readonly-wrap">
                  <table className="charges-readonly-table">
                    <thead><tr><th>Category</th><th>Concern</th><th className="num">Count</th></tr></thead>
                    <tbody>
                      {report.concerns.map((c) => (
                        <tr key={`${c.category}-${c.concern}`}><td>{c.category}</td><td>{c.concern}</td><td className="num">{c.count}</td></tr>
                      ))}
                    </tbody>
                    <tfoot><tr><td colSpan={2}>Total filed</td><td className="num">{report.filed.length}</td></tr></tfoot>
                  </table>
                </div>
                <div className="charges-readonly-wrap">
                  <table className="charges-readonly-table">
                    <thead><tr><th>Status (as of today)</th><th className="num">Count</th></tr></thead>
                    <tbody>
                      {report.statuses.map(([status, count]) => (
                        <tr key={status}><td>{status}</td><td className="num">{count}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          <section className="panel report-section">
            <h3 className="detail-section-title">Job Orders Completed</h3>
            {report.completed.length === 0 ? <p className="report-empty">No job orders were completed this month.</p> : (
              <div className="charges-readonly-wrap">
                <table className="charges-readonly-table">
                  <thead><tr><th>Ref</th><th>Title</th><th>Team</th><th>Team Leader</th><th>Completed On</th><th>Complaint</th></tr></thead>
                  <tbody>
                    {report.completed.map((j) => (
                      <tr key={String(j.row.id)}>
                        <td>{String(j.row.ref_code ?? '')}</td>
                        <td>{String(j.row.title ?? '')}</td>
                        <td>{String(j.row.team_name ?? j.row.team ?? '—')}</td>
                        <td>{String(j.row.team_leader ?? '—')}</td>
                        <td>{dateText(j.completedAt)}{j.fromSchedule ? ' *' : ''}</td>
                        <td>{String(j.row.incident_ref ?? '') || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {report.completed.some((j) => j.fromSchedule) && (
              <p className="report-note">* No completion record found; the scheduled work date is shown instead.</p>
            )}
          </section>
        </div>
      )}
    </>
  );
}
