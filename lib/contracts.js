'use strict';
// Contract licences: software bought on a contract (subscription or perpetual), with when it renews, who owns it,
// the PO number and supplier, and the licence number and/or licence files. Entered by IT in the app; nothing here
// comes from the snapshots, and snapshot retention never deletes it.
const { db, nowIso, transaction } = require('./db');
const { localYmd, isRealDate } = require('./snapshots');

// A renewal this many days away or fewer counts as coming up
const DUE_WITHIN_DAYS = 30;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 20;
const TYPES = { subscription: 'Subscription', perpetual: 'Perpetual' };
const LIMITS = { name: 200, supplier: 200, owner: 200, poNumber: 100, licenceNumber: 10000 };

db.exec(`
CREATE TABLE IF NOT EXISTS contracts (
  id             INTEGER PRIMARY KEY,
  name           TEXT NOT NULL,
  licence_type   TEXT NOT NULL CHECK (licence_type IN ('subscription','perpetual')),
  renewal_date   TEXT,                       -- YYYY-MM-DD; may be empty for a perpetual licence
  licence_number TEXT NOT NULL DEFAULT '',
  owner          TEXT NOT NULL DEFAULT '',
  po_number      TEXT NOT NULL DEFAULT '',
  supplier       TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL,
  created_by     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  updated_by     TEXT NOT NULL
);

-- Licence files are small (key files, certificates, PDFs), so they are kept in the database with everything else
CREATE TABLE IF NOT EXISTS contract_files (
  id          INTEGER PRIMARY KEY,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  size        INTEGER NOT NULL,
  data        BLOB NOT NULL,
  uploaded_at TEXT NOT NULL,
  uploaded_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS contract_files_contract ON contract_files(contract_id);
`);

const fail = (status, message) => Object.assign(new Error(message), { status });

function daysBetween(fromYmd, toYmd) {
  const t = ymd => { const [y, m, d] = ymd.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((t(toYmd) - t(fromYmd)) / 86400000);
}

// overdue: the renewal date has passed; due: renews within DUE_WITHIN_DAYS; ok: later; none: no renewal date
function renewalStatus(renewalDate, today = localYmd()) {
  if (!renewalDate) return { status: 'none', daysLeft: null };
  const daysLeft = daysBetween(today, renewalDate);
  return { status: daysLeft < 0 ? 'overdue' : daysLeft <= DUE_WITHIN_DAYS ? 'due' : 'ok', daysLeft };
}

function shape(row, { full, today }) {
  const c = {
    id: row.id, name: row.name, licenceType: row.licence_type, renewalDate: row.renewal_date || null,
    owner: row.owner, poNumber: row.po_number, supplier: row.supplier,
    hasLicenceNumber: Boolean(row.licence_number), fileCount: row.file_count ?? 0,
    createdAt: row.created_at, createdBy: row.created_by, updatedAt: row.updated_at, updatedBy: row.updated_by,
    ...renewalStatus(row.renewal_date, today),
  };
  if (full) c.licenceNumber = row.licence_number;
  return c;
}

const SELECT = `SELECT c.*, (SELECT COUNT(*) FROM contract_files f WHERE f.contract_id = c.id) AS file_count FROM contracts c`;

// Soonest renewal first; licences with no renewal date last
function list() {
  const today = localYmd();
  return db.prepare(`${SELECT} ORDER BY c.renewal_date IS NULL, c.renewal_date, c.name COLLATE NOCASE`).all()
    .map(row => shape(row, { full: false, today }));
}

// full: include the licence number and the file list (admins only)
function get(id, { full = false } = {}) {
  const row = db.prepare(`${SELECT} WHERE c.id = ?`).get(id);
  if (!row) throw fail(404, 'That contract licence no longer exists');
  const c = shape(row, { full, today: localYmd() });
  if (full) {
    c.files = db.prepare('SELECT id, filename, size, uploaded_at AS uploadedAt, uploaded_by AS uploadedBy FROM contract_files WHERE contract_id = ? ORDER BY id')
      .all(id).map(f => ({ ...f }));
  }
  return c;
}

// How many renewals need attention: passed, or within DUE_WITHIN_DAYS (shown next to the menu item)
function dueCount() {
  const today = localYmd();
  return db.prepare('SELECT renewal_date FROM contracts WHERE renewal_date IS NOT NULL').all()
    .filter(r => ['overdue', 'due'].includes(renewalStatus(r.renewal_date, today).status)).length;
}

function text(body, key, label, { required = false } = {}) {
  const value = String(body?.[key] ?? '').replace(/\r\n/g, '\n').trim();
  if (required && !value) throw fail(400, `${label} is required`);
  if (value.length > LIMITS[key]) throw fail(400, `${label} can be at most ${LIMITS[key]} characters`);
  // Single-line fields lose any line breaks; the licence number can span lines (e.g. a pasted key block)
  return key === 'licenceNumber' ? value : value.replace(/\s+/g, ' ');
}

function validate(body) {
  const name = text(body, 'name', 'Name of licence', { required: true });
  const licenceType = String(body?.licenceType ?? '');
  if (!TYPES[licenceType]) throw fail(400, 'Choose Subscription or Perpetual');
  const renewalDate = String(body?.renewalDate ?? '').trim() || null;
  if (renewalDate && !isRealDate(renewalDate)) throw fail(400, 'Renewal date must be a date (YYYY-MM-DD)');
  if (!renewalDate && licenceType === 'subscription') throw fail(400, 'A subscription needs a renewal date');
  return {
    name,
    licence_type: licenceType,
    renewal_date: renewalDate,
    licence_number: text(body, 'licenceNumber', 'Licence number'),
    owner: text(body, 'owner', 'Licence owner', { required: true }),
    po_number: text(body, 'poNumber', 'PO number'),
    supplier: text(body, 'supplier', 'Supplier', { required: true }),
  };
}

const COLUMNS = ['name', 'licence_type', 'renewal_date', 'licence_number', 'owner', 'po_number', 'supplier'];
const COLUMN_NAMES = { name: 'name', licence_type: 'type', renewal_date: 'renewal date', licence_number: 'licence number',
  owner: 'owner', po_number: 'PO number', supplier: 'supplier' };

function create(body, who) {
  const v = validate(body);
  const now = nowIso();
  const { lastInsertRowid } = db.prepare(`INSERT INTO contracts (${COLUMNS.join(', ')}, created_at, created_by, updated_at, updated_by)
    VALUES (${COLUMNS.map(() => '?').join(', ')}, ?, ?, ?, ?)`).run(...COLUMNS.map(k => v[k]), now, who, now, who);
  return Number(lastInsertRowid);
}

// Returns what changed, for the activity log. The licence number's value is never logged, only that it changed.
function update(id, body, who) {
  const before = db.prepare('SELECT * FROM contracts WHERE id = ?').get(id);
  if (!before) throw fail(404, 'That contract licence no longer exists');
  const v = validate(body);
  const changed = COLUMNS.filter(k => (before[k] ?? null) !== (v[k] ?? null));
  if (!changed.length) return [];
  db.prepare(`UPDATE contracts SET ${COLUMNS.map(k => `${k} = ?`).join(', ')}, updated_at = ?, updated_by = ? WHERE id = ?`)
    .run(...COLUMNS.map(k => v[k]), nowIso(), who, id);
  return changed.map(k => {
    if (k === 'licence_number') return 'licence number changed';
    const show = x => (k === 'licence_type' ? TYPES[x] : x || '(blank)');
    return `${COLUMN_NAMES[k]} ${show(before[k])} → ${show(v[k])}`;
  });
}

function remove(id) {
  const row = db.prepare('SELECT name FROM contracts WHERE id = ?').get(id);
  if (!row) throw fail(404, 'That contract licence no longer exists');
  db.prepare('DELETE FROM contracts WHERE id = ?').run(id);
  return row.name;
}

// Keeps only the file's own name (no folders), without control characters
function cleanFilename(value) {
  const name = String(value ?? '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  if (!name || name === '.' || name === '..') throw fail(400, 'The file needs a name');
  return name;
}

// data is the file's contents, base64-encoded (uploads are JSON, like every other request to the app)
function addFile(contractId, { filename, data } = {}, who) {
  const name = cleanFilename(filename);
  const b64 = String(data ?? '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4) throw fail(400, 'The file could not be read');
  const bytes = Buffer.from(b64, 'base64');
  if (!bytes.length) throw fail(400, `${name} is empty`);
  if (bytes.length > MAX_FILE_BYTES) throw fail(413, `${name} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
  return transaction(() => {
    const contract = db.prepare('SELECT name FROM contracts WHERE id = ?').get(contractId);
    if (!contract) throw fail(404, 'That contract licence no longer exists');
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM contract_files WHERE contract_id = ?').get(contractId);
    if (n >= MAX_FILES) throw fail(400, `A contract licence can have at most ${MAX_FILES} files`);
    const now = nowIso();
    const { lastInsertRowid } = db.prepare('INSERT INTO contract_files (contract_id, filename, size, data, uploaded_at, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(contractId, name, bytes.length, bytes, now, who);
    db.prepare('UPDATE contracts SET updated_at = ?, updated_by = ? WHERE id = ?').run(now, who, contractId);
    return { id: Number(lastInsertRowid), filename: name, size: bytes.length, contract: contract.name };
  });
}

function getFile(contractId, fileId) {
  const row = db.prepare(`SELECT f.filename, f.data, c.name AS contract FROM contract_files f JOIN contracts c ON c.id = f.contract_id
    WHERE f.id = ? AND f.contract_id = ?`).get(fileId, contractId);
  if (!row) throw fail(404, 'That file no longer exists');
  return { filename: row.filename, data: Buffer.from(row.data), contract: row.contract };
}

function removeFile(contractId, fileId, who) {
  const row = db.prepare(`SELECT f.filename, c.name AS contract FROM contract_files f JOIN contracts c ON c.id = f.contract_id
    WHERE f.id = ? AND f.contract_id = ?`).get(fileId, contractId);
  if (!row) throw fail(404, 'That file no longer exists');
  transaction(() => {
    db.prepare('DELETE FROM contract_files WHERE id = ?').run(fileId);
    db.prepare('UPDATE contracts SET updated_at = ?, updated_by = ? WHERE id = ?').run(nowIso(), who, contractId);
  });
  return row;
}

module.exports = {
  DUE_WITHIN_DAYS, MAX_FILE_BYTES, MAX_FILES, TYPES,
  renewalStatus, list, get, dueCount, create, update, remove, addFile, getFile, removeFile, cleanFilename,
};
