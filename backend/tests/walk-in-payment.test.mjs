// Run with: node --experimental-test-module-mocks --test tests/walk-in-payment.test.mjs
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

function seed(status = 'pending', extra = {}) {
  tables.clear();
  table('incidents').push({ id: 'inc1', ref_code: 'INC-0001', status: status === 'rejected' ? 'declined' : 'for_billing' });
  table('payments').push({
    id: 'bill1', ref_code: 'PAY-00001', customer_id: customer.id, customer_name: customer.fullName,
    customer_email: customer.email, incident_ref: 'INC-0001', amount: 1500, status, payment_method: 'GCash',
    payment_proof: [], ...extra,
  });
}
const bill = () => table('payments')[0];
const chooseWalkIn = () => resourceService.update('payments', customer, 'bill1', { payment_method: 'Walk-in' });

test('a customer can choose Walk-in without uploading proof; the bill stays unpaid', async () => {
  seed();
  await chooseWalkIn();
  assert.equal(bill().payment_method, 'Walk-in');
  assert.equal(bill().status, 'pending');
  assert.deepEqual(bill().payment_proof, []);
});

test('Walk-in cannot be used to sneak in other changes', async () => {
  seed();
  await resourceService.update('payments', customer, 'bill1', { payment_method: 'Walk-in', status: 'paid', amount: 1, amount_paid: 1500 });
  assert.equal(bill().status, 'pending');
  assert.equal(bill().amount, 1500);
  assert.equal(bill().amount_paid, null);
});

test('Walk-in on a rejected bill clears the declined proof and reopens the bill', async () => {
  seed('rejected', { payment_reference: 'GC-123', payment_proof: ['x.png'], verification_notes: 'Blurry' });
  await chooseWalkIn();
  assert.equal(bill().status, 'pending');
  assert.equal(bill().payment_reference, '');
  assert.deepEqual(bill().payment_proof, []);
  assert.equal(bill().verification_notes, '');
  assert.equal(table('incidents')[0].status, 'for_billing');
});

test('online payments still need proof', async () => {
  seed();
  await assert.rejects(
    resourceService.update('payments', customer, 'bill1', { payment_method: 'GCash', amount_paid: 1500 }),
    /proof are required/,
  );
});

test('customers cannot mark a bill as cash-paid themselves', async () => {
  seed();
  await assert.rejects(
    resourceService.update('payments', customer, 'bill1', { payment_method: 'Cash (Walk-in)' }),
    /recorded by staff/,
  );
});

test('Commercial settles a walk-in bill with Record Cash', async () => {
  seed();
  await chooseWalkIn();
  await resourceService.update('payments', commercial, 'bill1', {
    payment_method: 'Cash (Walk-in)', amount_paid: 1500, payment_reference: 'OR-0001', payment_date: '2026-12-15',
  });
  assert.equal(bill().status, 'paid');
  assert.equal(bill().payment_method, 'Cash (Walk-in)');
  assert.equal(table('incidents')[0].status, 'resolved');
});
