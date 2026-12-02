import test from 'node:test';
import assert from 'node:assert/strict';
import { zonedToUtc, boxFor, action, GRACE_MS } from './schedule.mjs';

const tz = 'America/Los_Angeles';
const at = (y, m, d, h, mi) => zonedToUtc(tz, y, m, d, h, mi);

test('zonedToUtc handles PST and PDT', () => {
  assert.equal(new Date(at(2026, 12, 1, 21, 0)).toISOString(), '2026-12-02T05:00:00.000Z');
  assert.equal(new Date(at(2026, 7, 1, 21, 0)).toISOString(), '2026-07-02T04:00:00.000Z');
});

const daily = { time: '21:00', repeat: 'daily', createdAt: at(2026, 11, 1, 0, 0) };

test('early check counts for tonight', () => {
  const now = at(2026, 12, 1, 10, 0);
  const b = boxFor(daily, tz, now);
  assert.equal(b.key, '2026-12-01T21:00');
  const t = { ...daily, doneFor: b.key };
  assert.equal(action(t, tz, at(2026, 12, 1, 21, 0)), null);
  assert.equal(action(t, tz, at(2026, 12, 1, 21, 20)), null);
});

test('forgot -> remind -> alert', () => {
  const t = { ...daily };
  const a1 = action(t, tz, at(2026, 12, 1, 21, 0));
  assert.deepEqual(a1, { kind: 'remind', key: '2026-12-01T21:00' });
  t.remindedFor = a1.key;
  assert.equal(action(t, tz, at(2026, 12, 1, 21, 10)), null);
  const a2 = action(t, tz, at(2026, 12, 1, 21, 15));
  assert.deepEqual(a2, { kind: 'alert', key: '2026-12-01T21:00' });
  t.alertedFor = a2.key;
  assert.equal(action(t, tz, at(2026, 12, 1, 21, 16)), null);
  // box moves on to tomorrow after the alert
  assert.equal(boxFor(t, tz, at(2026, 12, 1, 21, 16)).key, '2026-12-02T21:00');
});

test('late check within 15 minutes cancels alert', () => {
  const t = { ...daily, remindedFor: '2026-12-01T21:00' };
  const b = boxFor(t, tz, at(2026, 12, 1, 21, 5));
  assert.equal(b.key, '2026-12-01T21:00');
  assert.equal(b.late, true);
  t.doneFor = b.key;
  assert.equal(action(t, tz, at(2026, 12, 1, 21, 15)), null);
});

test('new time already passed today does not fire', () => {
  const t = { time: '08:00', repeat: 'daily', createdAt: at(2026, 12, 1, 9, 0) };
  assert.equal(action(t, tz, at(2026, 12, 1, 9, 1)), null);
  assert.equal(boxFor(t, tz, at(2026, 12, 1, 9, 1)).key, '2026-12-02T08:00');
});

test('one-time check-in', () => {
  const t = { time: '14:30', repeat: 'once', date: '2026-12-03', createdAt: at(2026, 12, 1, 9, 0) };
  assert.equal(boxFor(t, tz, at(2026, 12, 2, 9, 0)).key, '2026-12-03T14:30');
  assert.equal(action(t, tz, at(2026, 12, 3, 14, 30)).kind, 'remind');
  t.doneFor = '2026-12-03T14:30';
  assert.equal(boxFor(t, tz, at(2026, 12, 3, 14, 50)), null);
});

test('stale occurrences are not alerted after an outage', () => {
  const t = { ...daily, remindedFor: '2026-12-01T21:00' };
  assert.equal(action(t, tz, at(2026, 12, 1, 21, 0) + GRACE_MS + 2 * 3600e3), null);
});
