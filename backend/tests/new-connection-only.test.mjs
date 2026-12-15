// Run with: node --experimental-test-module-mocks --test tests/new-connection-only.test.mjs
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

const customer = (accountNumber) => ({
  id: 'u-cust', role: 'customer', fullName: 'Carla Customer', email: 'carla@x.com', createdAt: '', accountNumber,
});
const applicant = customer(null);
const registered = customer('CAN-000123');

const file = (user, type) => resourceService.create('incidents', user, {
  type, description: 'Concern', location: 'Purok 1, Brgy. Uno', images: ['photo.png'],
});

test('a customer without a CAN can apply for a New connection', async () => {
  tables.clear();
  const row = await file(applicant, 'new-connection');
  assert.equal(row.type, 'new-connection');
  assert.equal(row.reported_by_id, applicant.id);
});

test('a customer without a CAN cannot file any other concern', async () => {
  tables.clear();
  await assert.rejects(file(applicant, 'leak'), /only apply for a New connection/);
  await assert.rejects(file(applicant, undefined), /only apply for a New connection/);
  assert.equal(table('incidents').length, 0);
});

test('a registered customer can file any concern', async () => {
  tables.clear();
  const row = await file(registered, 'leak');
  assert.equal(row.type, 'leak');
});

test('a customer without a CAN cannot edit an application into another concern', async () => {
  tables.clear();
  const row = await file(applicant, 'new-connection');
  await assert.rejects(
    resourceService.update('incidents', applicant, row.id, { type: 'no-water' }),
    /only apply for a New connection/,
  );
  assert.equal(table('incidents')[0].type, 'new-connection');
  await resourceService.update('incidents', applicant, row.id, { description: 'Updated address details' });
  assert.equal(table('incidents')[0].description, 'Updated address details');
});
