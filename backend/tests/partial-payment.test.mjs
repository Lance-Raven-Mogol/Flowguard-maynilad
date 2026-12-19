// Run with: node --experimental-test-module-mocks --test tests/partial-payment.test.mjs
// (after `npm run build`: the tests import the compiled service from dist/)
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

process.env.SUPABASE_URL = '';
process.env.SUPABASE_SERVICE_ROLE_KEY = '';
process.env.SUPABASE_SECRET_KEY = '';

// In-memory stand-in for the Supabase-backed resource repository.
const tables = new Map();
const table = (name) => (tables.has(name) ? tables.get(name) : tables.set(name, []).get(name));
let seq = 0;
const repo = {
  listRows: async (name) => table(name).filter((r) => !r.archived),
  insertRow: async (name, values) => { const row = { id: `id-${++seq}`, created_at: new Date().toISOString(), ...values }; table(name).push(row); return row; },
  updateRow: async (name, id, values) => { const row = table(name).find((r) => r.id === id); if (!row) return null; Object.assign(row, values); return row; },
  deleteRow: async (name, id) => { tables.set(name, table(name).filter((r) => r.id !== id)); },
  deleteRowsBy: async () => {},
  getRowById: async (name, id) => table(name).find((r) => r.id === id) ?? null,
  findRowsBy: async (name, column, value) => table(name).filter((r) => r[column] === value),
  updateRowsBy: async () => {},
  renameIncidentReporter: async () => {},
};
mock.module('../dist/models/resourceRepo.js', { namedExports: repo });
const { resourceService } = await import('../dist/services/resource.service.js');

const user = (role, fullName) => ({ id: `u-${role}`, role, fullName, email: `${role}@x.com`, createdAt: '' });
const customer = user('customer', 'Carla Customer');
const commercial = user('commercial-department', 'Cora Commercial');

function seed(extra = {}) {
  tables.clear();
  table('incidents').push({ id: 'inc1', ref_code: 'INC-0001', status: 'for_billing' });
  table('payments').push({
    id: 'bill1', ref_code: 'PAY-00001', customer_id: customer.id, customer_name: customer.fullName,
    customer_email: customer.email, incident_ref: 'INC-0001', amount: 1500, status: 'unpaid',
    payment_method: 'GCash', account_name: 'Maynilad', payment_proof: [], ...extra,
  });
}
const bill = () => table('payments')[0];
const incident = () => table('incidents')[0];
const audits = () => table('audit_logs');

const submitOnline = (amount, ref = 'GC-1') => resourceService.update('payments', customer, 'bill1', {
  payment_method: 'GCash', amount_paid: amount, payment_date: '2026-12-10', payment_reference: ref, payment_proof: ['p.png'],
});
const verify = () => resourceService.update('payments', commercial, 'bill1', { status: 'paid', verification_notes: '' });
const recordCash = (amount, or = 'OR-1') => resourceService.update('payments', commercial, 'bill1', {
  payment_method: 'Cash (Walk-in)', amount_paid: amount, payment_reference: or, payment_date: '2026-12-12',
});

test('verifying an online payment below the amount leaves the bill Partially Paid', async () => {
  seed();
  await submitOnline(500);
  assert.equal(bill().status, 'for_verification');
  const row = await verify();
  assert.equal(row.status, 'partially_paid');
  assert.equal(bill().paid_date, null);
  assert.equal(bill().installments.length, 1);
  assert.equal(bill().installments[0].amount, 500);
  assert.equal(bill().installments[0].method, 'GCash');
  assert.equal(bill().installments[0].reference, 'GC-1');
  assert.deepEqual(bill().installments[0].proof, ['p.png']);
  assert.equal(bill().installments[0].confirmed_by, commercial.fullName);
  // The payment now lives in the installments; the bill is ready for the next one.
  assert.equal(bill().amount_paid, null);
  assert.equal(bill().payment_reference, '');
  assert.deepEqual(bill().payment_proof, []);
  // The complaint is not resolved until the bill is fully paid.
  assert.equal(incident().status, 'for_billing');
});

test('the customer pays the rest and the bill becomes Paid', async () => {
  seed();
  await submitOnline(500);
  await verify();
  await submitOnline(1000, 'GC-2');
  assert.equal(bill().status, 'for_verification');
  const row = await verify();
  assert.equal(row.status, 'paid');
  assert.ok(bill().paid_date);
  assert.deepEqual(bill().installments.map((i) => i.amount), [500, 1000]);
});

test('a customer cannot pay more than the remaining balance', async () => {
  seed();
  await submitOnline(500);
  await verify();
  await assert.rejects(submitOnline(1000.01), /more than the remaining balance of ₱1,000\.00/);
  await assert.rejects(
    resourceService.update('payments', customer, 'bill1', {
      payment_method: 'GCash', amount_paid: 1600, payment_date: '2026-12-10', payment_reference: 'x', payment_proof: ['p.png'],
    }),
    /remaining balance/,
  );
});

test('cash below the balance is a partial payment; the last cash payment settles the bill and resolves the complaint', async () => {
  seed();
  const first = await recordCash(600, 'OR-1');
  assert.equal(first.status, 'partially_paid');
  assert.equal(bill().installments[0].method, 'Cash (Walk-in)');
  assert.equal(bill().installments[0].reference, 'OR-1');
  assert.equal(incident().status, 'for_billing');
  const last = await recordCash(900, 'OR-2');
  assert.equal(last.status, 'paid');
  assert.equal(bill().paid_date, '2026-12-12');
  assert.equal(bill().payment_method, 'Cash (Walk-in)');
  assert.equal(incident().status, 'resolved');
});

test('cash cannot exceed the remaining balance', async () => {
  seed();
  await recordCash(1000);
  await assert.rejects(recordCash(600), /more than the remaining balance of ₱500\.00/);
});

test('online and cash payments can be mixed', async () => {
  seed();
  await submitOnline(300);
  await verify();
  await recordCash(1200, 'OR-9');
  assert.equal(bill().status, 'paid');
  assert.deepEqual(bill().installments.map((i) => i.method), ['GCash', 'Cash (Walk-in)']);
});

test('cash cannot be recorded while an online payment waits for verification', async () => {
  seed();
  await submitOnline(500);
  await assert.rejects(recordCash(500), /waiting for verification/);
});

test('a rejected payment keeps the earlier payments; Walk-in after it returns to Partially Paid', async () => {
  seed();
  await submitOnline(500);
  await verify();
  await submitOnline(400, 'GC-BAD');
  await resourceService.update('payments', commercial, 'bill1', { status: 'rejected', verification_notes: 'Blurry' });
  assert.equal(bill().status, 'rejected');
  assert.equal(bill().installments.length, 1);
  await resourceService.update('payments', customer, 'bill1', { payment_method: 'Walk-in' });
  assert.equal(bill().status, 'partially_paid');
});

test('a full payment in one go still settles the bill, and is kept as a payment', async () => {
  seed();
  await submitOnline(1500);
  const row = await verify();
  assert.equal(row.status, 'paid');
  assert.equal(bill().installments.length, 1);
  assert.equal(bill().payment_reference, 'GC-1');
});

test('the amount of a partly paid bill cannot drop to what was already paid', async () => {
  seed();
  await recordCash(1000);
  await assert.rejects(
    resourceService.update('payments', commercial, 'bill1', { amount: 1000 }),
    /₱1,000\.00 has already been paid/,
  );
  await resourceService.update('payments', commercial, 'bill1', { amount: 1200 });
  assert.equal(bill().amount, 1200);
});

test('the audit log records each payment amount without copying the proof photos', async () => {
  seed();
  await submitOnline(500);
  await verify();
  const log = audits().at(-1);
  assert.equal(log.details.status, 'partially_paid');
  assert.equal(log.details.amount_paid, 500);
  assert.equal(log.details.payment_method, 'GCash');
  assert.equal(log.details.partial_payment, true);
  assert.equal(log.details.balance, 1000);
  assert.equal('installments' in log.details, false);
});

test('the customer cannot write the payments list themselves', async () => {
  seed();
  await resourceService.update('payments', customer, 'bill1', {
    payment_method: 'GCash', amount_paid: 100, payment_date: '2026-12-10', payment_reference: 'x', payment_proof: ['p.png'],
    installments: [{ amount: 1500 }],
  });
  assert.equal(bill().installments, undefined);
});
