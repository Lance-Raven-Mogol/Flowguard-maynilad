/**
 * Frontend domain model — mirrors the backend contract in `backend/src/models`.
 * Keeping a typed copy here means the views never deal with `any`.
 */

export type Role =
  | 'customer'
  | 'zone-specialist'
  | 'general-manager'
  | 'inventory-officer'
  | 'technical-team'
  | 'contractor'
  | 'inhouse-team'
  | 'commercial-department';

export const ROLES: { value: Role; label: string }[] = [
  { value: 'customer', label: 'Customer' },
  { value: 'zone-specialist', label: 'Zone Specialist' },
  { value: 'general-manager', label: 'General Manager' },
  { value: 'inventory-officer', label: 'Inventory Officer' },
  { value: 'technical-team', label: 'Technical Team' },
  { value: 'contractor', label: 'Contractor' },
  { value: 'inhouse-team', label: 'In-house Team' },
  { value: 'commercial-department', label: 'Commercial Department' },
];

export interface User {
  id: string;
  fullName: string;
  email: string;
  role: Role;
  avatarUrl?: string | null;
  createdAt: string;
  startDate?: string | null;
  isArchived?: boolean;
  barangay?: string;
  otpEnabled?: boolean;
  jobLevel?: string | null;
  serialNumber?: string | null;
  isSenior?: boolean;
  seniorIdNumber?: string | null;
  termsAcceptedAt?: string | null;
  /** CAN (Customer Account Number): set once the customer is a registered Maynilad customer. */
  accountNumber?: string | null;
  /** A customer without a CAN by this time is deactivated. */
  registrationDeadline?: string | null;
}

/** paid = green, pending = amber, overdue = red, info = blue, muted = grey. */
export type StatusTone = 'paid' | 'pending' | 'overdue' | 'info' | 'muted';
export type BadgeTone = 'high' | 'medium' | 'low';

export interface Metric {
  id: string;
  label: string;
  value: string;
  hint?: string;
  trend?: 'up' | 'down';
  icon: string;
  accent: 'customers' | 'revenue' | 'profit' | 'invoices';
}

export interface TableCell {
  text: string;
  strong?: boolean;
  status?: StatusTone;
  badge?: BadgeTone;
  swatch?: string;
  /** 0–1 fill for a small progress bar under the (status) pill. */
  meter?: number;
  /** A smaller second line under the value, e.g. the time slot under a date. */
  sub?: string;
}

export interface TableRow {
  id: string;
  cells: TableCell[];
}

export interface ResourceTable {
  id: string;
  columns: string[];
  rows: TableRow[];
}

export interface DashboardData {
  role: Role;
  greeting: string;
  metrics: Metric[];
  tables: Record<string, ResourceTable>;
}

export interface AuthResponse {
  token: string;
  user: User;
}
