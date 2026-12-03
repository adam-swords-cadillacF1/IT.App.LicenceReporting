'use strict';
// Contract licences (/api/contracts). Everyone signed in sees the list and renewals; only admins (IT) add, change
// or delete them, and only admins see licence numbers and licence files.
const express = require('express');
const contracts = require('../lib/contracts');
const { logActivity } = require('../lib/db');

const router = express.Router();
const fail = (status, message) => Object.assign(new Error(message), { status });
const who = req => req.user.email || req.user.name;
const isAdmin = req => req.user.role === 'admin';
const adminOnly = (req, res, next) => (isAdmin(req) ? next() : next(fail(403, 'Only IT admins can do that')));

function idParam(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw fail(404, 'Not found');
  return id;
}

router.get('/', (req, res) => {
  res.json({ dueWithinDays: contracts.DUE_WITHIN_DAYS, maxFileBytes: contracts.MAX_FILE_BYTES, contracts: contracts.list() });
});

router.get('/:id', (req, res) => res.json(contracts.get(idParam(req.params.id), { full: isAdmin(req) })));

router.post('/', adminOnly, (req, res) => {
  const id = contracts.create(req.body, who(req));
  const c = contracts.get(id, { full: true });
  logActivity(who(req), 'Added a contract licence', `${c.name} (${contracts.TYPES[c.licenceType]}${c.renewalDate ? `, renews ${c.renewalDate}` : ''})`);
  res.status(201).json(c);
});

router.put('/:id', adminOnly, (req, res) => {
  const id = idParam(req.params.id);
  const changes = contracts.update(id, req.body, who(req));
  const c = contracts.get(id, { full: true });
  if (changes.length) logActivity(who(req), 'Changed a contract licence', `${c.name}: ${changes.join('; ')}`);
  res.json(c);
});

router.delete('/:id', adminOnly, (req, res) => {
  const name = contracts.remove(idParam(req.params.id));
  logActivity(who(req), 'Deleted a contract licence', name);
  res.json({ ok: true });
});

// ── Licence files ──

// Uploads are JSON with the file base64-encoded, so they get their own size limit. server.js leaves this route out of
// the app-wide 100 KB body limit, so the larger body is only read once the admin check has passed.
const uploadBody = express.json({ limit: Math.ceil(contracts.MAX_FILE_BYTES * 1.4) + 4096 });

router.post('/:id/files', adminOnly, uploadBody, (req, res) => {
  const id = idParam(req.params.id);
  const f = contracts.addFile(id, req.body, who(req));
  logActivity(who(req), 'Attached a licence file', `${f.contract}: ${f.filename}`);
  res.status(201).json(contracts.get(id, { full: true }));
});

router.get('/:id/files/:fileId', adminOnly, (req, res) => {
  const f = contracts.getFile(idParam(req.params.id), idParam(req.params.fileId));
  logActivity(who(req), 'Downloaded a licence file', `${f.contract}: ${f.filename}`);
  // Always a download, never shown in the browser, whatever the file is
  res.set({
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${f.filename.replace(/[^\w .-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(f.filename)}`,
    'Content-Length': f.data.length,
  });
  res.end(f.data);
});

router.delete('/:id/files/:fileId', adminOnly, (req, res) => {
  const id = idParam(req.params.id);
  const f = contracts.removeFile(id, idParam(req.params.fileId), who(req));
  logActivity(who(req), 'Removed a licence file', `${f.contract}: ${f.filename}`);
  res.json(contracts.get(id, { full: true }));
});

module.exports = { router };
