// Run with: node --experimental-test-module-mocks --test tests/water-billing.test.mjs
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

const staff = (role, fullName) => ({ id: `u-${role}`, role, fullName, email: `${role}@x.com`, createdAt: '' });
const commercial = staff('commercial-department', 'Cora Commercial');
const inventory = staff('inventory-officer', 'Ivan Inventory');
const customer = { id: 'cust1', role: 'customer', fullName: 'Carla Customer', email: 'carla@x.com', createdAt: '', accountNumber: '12345678' };

function seed() {
  tables.clear();
  table('app_users').push(
    { id: 'cust1', role: 'customer', full_name: 'Carla Customer', email: 'carla@x.com', account_number: '12345678', serial_number: 'CUST-001' },
    { id: 'cust2', role: 'customer', full_name: 'Andy Applicant', email: 'andy@x.com', account_number: null },
  );
}

const thisMonth = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }).slice(0, 7);
const issue = (body = {}, user = commercial) => resourceService.create('payments', user, {
  bill_type: 'water', customer_id: 'cust1', billing_period: '2026-01', consumption: 12, amount: 350.5, due_date: '2026-02-15',
  ...body,
});

test('Commercial issues a water bill to a customer with a CAN', async () => {
  seed();
  const bill = await issue();
  assert.equal(bill.bill_type, 'water');
  assert.equal(bill.billing_period, '2026-01-01');
  assert.equal(bill.consumption, 12);
  assert.equal(bill.amount, 350.5);
  assert.equal(bill.status, 'unpaid');
  assert.equal(bill.customer_name, 'Carla Customer');
  assert.equal(bill.customer_email, 'carla@x.com');
  assert.equal(bill.customer_account_number, '12345678');
  assert.equal(bill.service_description, 'Water bill for January 2026');
  assert.match(bill.ref_code, /^PAY-\d{5}$/);
});

test('the customer, name and CAN always come from the account, not the request', async () => {
  seed();
  const bill = await issue({ customer_name: 'Someone Else', customer_email: 'x@y.com', customer_account_number: '99999999', incident_ref: 'INC-0001' });
  assert.equal(bill.customer_name, 'Carla Customer');
  assert.equal(bill.customer_email, 'carla@x.com');
  assert.equal(bill.customer_account_number, '12345678');
  assert.equal(bill.incident_ref, '');
});

test('a customer without a CAN gets no water bill', async () => {
  seed();
  await assert.rejects(issue({ customer_id: 'cust2' }), /no CAN yet/);
  assert.equal(table('payments').length, 0);
});

test('only one water bill per customer per month', async () => {
  seed();
  await issue();
  await assert.rejects(issue({ billing_period: '2026-01-01' }), /already has a water bill for January 2026/);
  await issue({ billing_period: '2026-02' });
  assert.equal(table('payments').length, 2);
});

test('an archived water bill can be issued again', async () => {
  seed();
  const first = await issue();
  first.archived = true;
  await issue();
  assert.equal(table('payments').length, 2);
});

test('the billing period, consumption, amount and due date are checked', async () => {
  seed();
  await assert.rejects(issue({ billing_period: '' }), /billing period/);
  await assert.rejects(issue({ billing_period: '2026-13' }), /billing period/);
  await assert.rejects(issue({ billing_period: '2999-01' }), /future month/);
  await assert.rejects(issue({ consumption: -1 }), /consumption/);
  await assert.rejects(issue({ consumption: '' }), /consumption/);
  await assert.rejects(issue({ amount: 0 }), /greater than zero/);
  await assert.rejects(issue({ due_date: '' }), /due date/);
  await issue({ billing_period: thisMonth, consumption: 0 });
});

test('only the Commercial Department or GM can issue water bills', async () => {
  seed();
  await assert.rejects(issue({}, inventory), /Only the Commercial Department/);
  await assert.rejects(issue({}, customer), /permission/);
});

test('a service bill ignores water-bill fields', async () => {
  seed();
  const bill = await resourceService.create('payments', commercial, {
    bill_type: 'service', billing_period: '2026-01', consumption: 9, customer_account_number: '1',
    customer_name: 'Carla Customer', customer_email: 'carla@x.com', amount: 500, due_date: '2026-02-15',
  });
  assert.equal(bill.bill_type, undefined);
  assert.equal(bill.billing_period, undefined);
  assert.equal(bill.consumption, undefined);
});

test('editing a water bill cannot move it to another customer or month', async () => {
  seed();
  const bill = await issue();
  await resourceService.update('payments', commercial, bill.id, {
    consumption: 15, amount: 420, billing_period: '2026-03', customer_id: 'cust2', customer_name: 'Andy Applicant', bill_type: 'service',
  });
  const saved = table('payments')[0];
  assert.equal(saved.consumption, 15);
  assert.equal(saved.amount, 420);
  assert.equal(saved.billing_period, '2026-01-01');
  assert.equal(saved.customer_id, 'cust1');
  assert.equal(saved.customer_name, 'Carla Customer');
  assert.equal(saved.bill_type, 'water');
  await assert.rejects(resourceService.update('payments', commercial, bill.id, { amount: 0 }), /greater than zero/);
});

test('the customer pays a water bill like any bill, and staff record cash', async () => {
  seed();
  const bill = await issue();
  await resourceService.update('payments', customer, bill.id, {
    payment_method: 'GCash', amount_paid: 350.5, payment_date: '2026-02-01', payment_reference: 'GC-1', payment_proof: ['p.png'],
  });
  assert.equal(table('payments')[0].status, 'for_verification');
  await resourceService.update('payments', commercial, bill.id, { status: 'paid', verification_notes: '' });
  assert.equal(table('payments')[0].status, 'paid');

  const second = await issue({ billing_period: '2026-02' });
  await resourceService.update('payments', commercial, second.id, {
    payment_method: 'Cash (Walk-in)', amount_paid: 350.5, payment_reference: 'OR-1', payment_date: '2026-03-01',
  });
  assert.equal(table('payments')[1].status, 'paid');
});

test('a customer only sees their own water bills', async () => {
  seed();
  await issue();
  table('payments').push({ id: 'other', bill_type: 'water', customer_id: 'someone', customer_email: 'z@x.com', amount: 1, status: 'unpaid' });
  const rows = await resourceService.list('payments', customer);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customer_id, 'cust1');
});
