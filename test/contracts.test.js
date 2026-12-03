'use strict';
// Contract licences: starts the real server (development sign-in, throwaway data folder) and checks the API
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'licrep-contracts-'));
const PORT = 4000 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
let server;

test.before(async () => {
  const env = { ...process.env, DATA_DIR, PORT: String(PORT), AUTH_MODE: 'dev', APP_CONFIG: '', CATO_API_KEY: '', CATO_ACCOUNT_ID: '' };
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 100 && !log.includes('listening'); i++) await new Promise(r => setTimeout(r, 100));
  assert.match(log, /listening/, log);
});
test.after(() => server?.kill());

async function signIn(role) {
  const res = await fetch(`${BASE}/auth/dev-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role }) });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const call = (url, opts = {}) => fetch(`${BASE}${url}`, { ...opts, headers: { Cookie: cookie, ...(opts.headers || {}) } });
  call.json = (method, url, body) => call(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return call;
}

// The server works in UK time
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const base = { licenceType: 'subscription', supplier: 'Softcat', owner: 'IT Service Desk', poNumber: 'PO-1001' };

test('signed out: refused', async () => {
  assert.equal((await fetch(`${BASE}/api/contracts`)).status, 401);
});

test('an admin adds contract licences; required fields and dates are checked', async () => {
  const admin = await signIn('admin');
  const post = body => admin.json('POST', '/api/contracts', body);
  assert.equal((await post({ ...base, renewalDate: addDays(today(), 10) })).status, 400);                     // no name
  assert.equal((await post({ ...base, name: 'X' })).status, 400);                                             // subscription, no date
  assert.equal((await post({ ...base, name: 'X', renewalDate: '2026-02-30' })).status, 400);                 // not a real date
  assert.equal((await post({ ...base, name: 'X', renewalDate: addDays(today(), 1), licenceType: 'rental' })).status, 400);
  assert.equal((await post({ ...base, name: 'X', renewalDate: addDays(today(), 1), supplier: ' ' })).status, 400);
  assert.equal((await post({ ...base, name: 'X', renewalDate: addDays(today(), 1), owner: '' })).status, 400);

  const res = await post({ ...base, name: '  Adobe   Acrobat Pro ', renewalDate: addDays(today(), 10), licenceNumber: 'AAAA-BBBB\nCCCC-DDDD' });
  assert.equal(res.status, 201);
  const c = await res.json();
  assert.equal(c.name, 'Adobe Acrobat Pro');
  assert.equal(c.licenceNumber, 'AAAA-BBBB\nCCCC-DDDD');
  assert.equal(c.status, 'due');
  assert.equal(c.daysLeft, 10);
  assert.equal((await post({ ...base, name: 'Visio (passed)', renewalDate: addDays(today(), -3) })).status, 201);
  assert.equal((await post({ ...base, name: 'Renews today', renewalDate: today() })).status, 201);
  assert.equal((await post({ ...base, name: 'Next year', renewalDate: addDays(today(), 31) })).status, 201);
  // A perpetual licence doesn't need a renewal date
  const perp = await post({ ...base, name: 'SolidWorks', licenceType: 'perpetual', poNumber: '' });
  assert.equal(perp.status, 201);
  assert.equal((await perp.json()).status, 'none');

  const list = await (await admin('/api/contracts')).json();
  assert.equal(list.dueWithinDays, 30);
  assert.deepEqual(list.contracts.map(x => [x.name, x.status, x.daysLeft]), [
    ['Visio (passed)', 'overdue', -3], ['Renews today', 'due', 0], ['Adobe Acrobat Pro', 'due', 10], ['Next year', 'ok', 31], ['SolidWorks', 'none', null],
  ]);
  assert.ok(list.contracts.every(x => !('licenceNumber' in x)), 'the list never carries licence numbers');
  const meta = await (await admin('/api/meta')).json();
  assert.equal(meta.contractsDue, 3);
});

test('a viewer sees contracts and renewals, but not licence numbers or files, and cannot change anything', async () => {
  const admin = await signIn('admin');
  const viewer = await signIn('viewer');
  const created = await (await admin.json('POST', '/api/contracts', { ...base, name: 'Viewer check', renewalDate: addDays(today(), 100), licenceNumber: 'SECRET-KEY' })).json();
  const up = await admin.json('POST', `/api/contracts/${created.id}/files`, { filename: 'key.lic', data: Buffer.from('licence file').toString('base64') });
  const fileId = (await up.json()).files[0].id;

  const seen = await (await viewer(`/api/contracts/${created.id}`)).json();
  assert.equal(seen.name, 'Viewer check');
  assert.equal(seen.hasLicenceNumber, true);
  assert.equal(seen.fileCount, 1);
  assert.ok(!('licenceNumber' in seen) && !('files' in seen));
  assert.ok((await (await viewer('/api/contracts')).json()).contracts.some(x => x.id === created.id));

  assert.equal((await viewer.json('POST', '/api/contracts', { ...base, name: 'No', renewalDate: today() })).status, 403);
  assert.equal((await viewer.json('PUT', `/api/contracts/${created.id}`, { ...base, name: 'No', renewalDate: today() })).status, 403);
  assert.equal((await viewer.json('DELETE', `/api/contracts/${created.id}`, {})).status, 403);
  assert.equal((await viewer(`/api/contracts/${created.id}/files/${fileId}`)).status, 403);
  assert.equal((await viewer.json('POST', `/api/contracts/${created.id}/files`, { filename: 'x.txt', data: 'eA==' })).status, 403);
  assert.equal((await viewer.json('DELETE', `/api/contracts/${created.id}/files/${fileId}`, {})).status, 403);
});

test('licence files: upload past the 100 KB request limit, download as an attachment, size limit, remove', async () => {
  const admin = await signIn('admin');
  const c = await (await admin.json('POST', '/api/contracts', { ...base, name: 'Files', renewalDate: addDays(today(), 60) })).json();
  const bytes = Buffer.alloc(1024 * 1024, 7);   // 1 MB: well over the app-wide 100 KB body limit
  const up = await admin.json('POST', `/api/contracts/${c.id}/files`, { filename: '..\\folder/../licence <1>.dat', data: bytes.toString('base64') });
  assert.equal(up.status, 201);
  const after = await up.json();
  assert.equal(after.files.length, 1);
  assert.equal(after.files[0].filename, 'licence <1>.dat');
  assert.equal(after.files[0].size, bytes.length);

  const dl = await admin(`/api/contracts/${c.id}/files/${after.files[0].id}`);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename="licence _1_.dat"; filename\*=UTF-8''licence%20%3C1%3E\.dat$/);
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(Buffer.from(await dl.arrayBuffer()).equals(bytes));

  // Over 5 MB, not base64, empty, or for another contract's file id
  const big = await admin.json('POST', `/api/contracts/${c.id}/files`, { filename: 'big.bin', data: Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64') });
  assert.equal(big.status, 413);
  assert.equal((await admin.json('POST', `/api/contracts/${c.id}/files`, { filename: 'bad.bin', data: 'not base64!' })).status, 400);
  assert.equal((await admin.json('POST', `/api/contracts/${c.id}/files`, { filename: 'empty.bin', data: '' })).status, 400);
  assert.equal((await admin.json('POST', '/api/contracts/99999/files', { filename: 'a.txt', data: 'eA==' })).status, 404);
  assert.equal((await admin(`/api/contracts/99999/files/${after.files[0].id}`)).status, 404);
  // Other routes keep the 100 KB limit
  assert.equal((await admin.json('POST', '/api/contracts', { ...base, name: 'x'.repeat(200 * 1024), renewalDate: today() })).status, 413);

  const removed = await admin.json('DELETE', `/api/contracts/${c.id}/files/${after.files[0].id}`, {});
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).files.length, 0);
});

test('edit and delete are logged, without the licence number; deleting removes the files too', async () => {
  const admin = await signIn('admin');
  const c = await (await admin.json('POST', '/api/contracts', { ...base, name: 'Edit me', renewalDate: addDays(today(), 5), licenceNumber: 'OLD-KEY-123' })).json();
  await admin.json('POST', `/api/contracts/${c.id}/files`, { filename: 'a.lic', data: 'eA==' });
  const put = await admin.json('PUT', `/api/contracts/${c.id}`, { ...base, name: 'Edit me', renewalDate: addDays(today(), 370), poNumber: 'PO-2002', licenceNumber: 'NEW-KEY-456' });
  assert.equal(put.status, 200);
  const edited = await put.json();
  assert.equal(edited.status, 'ok');
  assert.equal(edited.licenceNumber, 'NEW-KEY-456');
  assert.equal(edited.updatedBy, 'dev.admin@localhost');

  assert.equal((await admin.json('DELETE', `/api/contracts/${c.id}`, {})).status, 200);
  assert.equal((await admin(`/api/contracts/${c.id}`)).status, 404);
  assert.equal((await admin(`/api/contracts/${c.id}/files/1`)).status, 404);

  const activity = await (await admin('/api/admin/activity')).json();
  const mine = activity.filter(a => /Edit me/.test(a.detail || ''));
  assert.deepEqual(mine.map(a => a.action).reverse(), ['Added a contract licence', 'Attached a licence file', 'Changed a contract licence', 'Deleted a contract licence']);
  const change = mine.find(a => a.action === 'Changed a contract licence').detail;
  assert.match(change, /PO number PO-1001 → PO-2002/);
  assert.match(change, /licence number changed/);
  assert.ok(!JSON.stringify(activity).includes('KEY-'), 'licence numbers are never written to the activity log');
});
