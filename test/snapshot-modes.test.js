'use strict';
// A second snapshot on the same day: "Add new groups" (topup) and "Retake today's snapshot" (retake)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.TZ = 'Europe/London';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'licrep-modes-'));

const { db } = require('../lib/db');
const snaps = require('../lib/snapshots');

const person = n => ({ id: `guid-${n}`, kind: 'user', username: `u${n}`, name: `Person ${n}`, email: `p${n}@x`, title: 'T', department: 'D', enabled: true });
const group = (name, ids, extra = {}) => ({ name, found: true, error: null, members: ids.map(person), ...extra });
const snapshot = (date, groups, extra = {}) => ({ version: 1, date, takenAt: new Date(`${date}T00:10:00`).toISOString(), groups, ...extra });
const members = (date, name) => snaps.members(snaps.snapshotByDate(date).id, name).map(m => m.name);

// Only two AD groups monitored, so "missing" is easy to follow
test.before(() => snaps.setMonitoredGroups(['A', 'B']));

test('a normal second run never replaces a complete snapshot', () => {
  snaps.importSnapshot(snapshot('2026-12-03', [group('A', [1, 2]), group('B', [3])]));
  assert.equal(snaps.importSnapshot(snapshot('2026-12-03', [group('A', [9]), group('B', [9])])).outcome, 'kept-existing');
  assert.deepEqual(members('2026-12-03', 'A'), ['Person 1', 'Person 2']);
});

test('options: complete with every group -> retake only; a group added since -> add new groups as well', () => {
  let o = snaps.snapshotOptions('2026-12-03');
  assert.deepEqual([o.take, o.topUp, o.retake, o.monthEnd], [false, false, true, false]);
  snaps.setMonitoredGroups(['A', 'B', 'C']);
  o = snaps.snapshotOptions('2026-12-03');
  assert.deepEqual([o.take, o.topUp, o.retake], [false, true, true]);
  assert.deepEqual(o.missing.map(g => [g.name, g.source]), [['C', 'ad']]);
  o = snaps.snapshotOptions('2026-12-04');   // no snapshot that day
  assert.deepEqual([o.take, o.topUp, o.retake, o.missing.length], [true, false, false, 0]);
});

test('add new groups: only groups not yet in the snapshot are added; the 00:10 figures for the rest stay', () => {
  const r = snaps.importSnapshot(snapshot('2026-12-03', [group('A', [7, 8, 9]), group('C', [4, 5])], { mode: 'topup' }));
  assert.deepEqual([r.outcome, r.status, r.added], ['topped-up', 'complete', ['C']]);
  assert.deepEqual(members('2026-12-03', 'A'), ['Person 1', 'Person 2']);   // untouched
  assert.deepEqual(members('2026-12-03', 'C'), ['Person 4', 'Person 5']);
  assert.equal(snaps.snapshotOptions('2026-12-03').topUp, false);
});

test('add new groups: a group that fails makes the snapshot partial, so it can be taken again in full', () => {
  snaps.setMonitoredGroups(['A', 'B', 'C', 'D']);
  const r = snaps.importSnapshot(snapshot('2026-12-03', [group('D', [], { found: false, error: 'Group not found in AD' })], { mode: 'topup' }));
  assert.equal(r.status, 'partial');
  assert.equal(snaps.snapshotByDate('2026-12-03').status, 'partial');
  assert.equal(snaps.snapshotOptions('2026-12-03').take, true);
  snaps.setMonitoredGroups(['A', 'B', 'C']);
});

test('add new groups needs a snapshot to add to', () => {
  const r = snaps.importSnapshot(snapshot('2026-12-05', [group('C', [1])], { mode: 'topup' }));
  assert.equal(r.outcome, 'rejected');
  assert.equal(snaps.snapshotByDate('2026-12-05'), null);
});

test('retake: replaces a complete snapshot only when the retake is complete', () => {
  snaps.importSnapshot(snapshot('2026-12-08', [group('A', [1]), group('B', [2]), group('C', [3])]));
  const failed = snaps.importSnapshot(snapshot('2026-12-08', [group('A', [5]), group('B', [], { error: 'DC down' }), group('C', [6])], { mode: 'retake' }));
  assert.equal(failed.outcome, 'kept-existing');
  assert.match(failed.reason, /not complete/);
  assert.deepEqual(members('2026-12-08', 'A'), ['Person 1']);
  const ok = snaps.importSnapshot(snapshot('2026-12-08', [group('A', [5]), group('B', [6]), group('C', [7])],
    { mode: 'retake', takenAt: '2026-12-08T14:00:00Z', requestedBy: 'it@x' }));
  assert.equal(ok.outcome, 'replaced');
  assert.deepEqual(members('2026-12-08', 'A'), ['Person 5']);
  assert.equal(snaps.snapshotByDate('2026-12-08').requestedBy, 'it@x');
});

test("retake: never on the 1st, whose 00:10 snapshot is last month's month-end", () => {
  snaps.importSnapshot(snapshot('2026-12-01', [group('A', [1]), group('B', [2]), group('C', [3])]));
  assert.equal(snaps.snapshotOptions('2026-12-01').retake, false);
  assert.equal(snaps.snapshotOptions('2026-12-01').monthEnd, true);
  const r = snaps.importSnapshot(snapshot('2026-12-01', [group('A', [9]), group('B', [9]), group('C', [9])], { mode: 'retake' }));
  assert.equal(r.outcome, 'kept-existing');
  assert.deepEqual(members('2026-12-01', 'A'), ['Person 1']);
  assert.equal(snaps.monthEnd('2026-11', '2026-12-02').snapshot.date, '2026-12-01');
});

test('unknown modes are rejected, and the request note carries the mode, the groups and the date', () => {
  assert.throws(() => snaps.normaliseSnapshot(snapshot('2026-12-09', [], { mode: 'sideways' })), /unknown mode/);
  snaps.writeRequest('it@x', { mode: 'topup', only: { groups: ['C'], entraGroups: [], cato: false } });
  const note = JSON.parse(fs.readFileSync(snaps.REQUEST_FILE, 'utf8'));
  assert.deepEqual([note.requestedBy, note.mode, note.only.groups, note.date], ['it@x', 'topup', ['C'], snaps.localYmd()]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE date = '2026-12-05'").get().n, 0);
});
