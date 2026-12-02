// Time and check-in logic shared by the API and the worker. No AWS calls here.

export const GRACE_MS = 15 * 60 * 1000;      // time after "you forgot" before friends are told
export const STALE_MS = 60 * 60 * 1000;      // don't send anything for occurrences older than this past the grace period

const fmtCache = new Map();
function fmt(tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }));
  }
  return fmtCache.get(tz);
}

export function isValidTz(tz) {
  try { fmt(tz); return true; } catch { return false; }
}

// Local wall-clock parts of an instant in a time zone.
export function partsIn(tz, ms) {
  const o = {};
  for (const p of fmt(tz).formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour, mi: +o.minute };
}

// Instant (ms) for a local wall-clock time in a time zone.
export function zonedToUtc(tz, y, m, d, h, mi) {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let ms = guess;
  for (let i = 0; i < 2; i++) {
    const p = partsIn(tz, ms);
    const offset = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - ms;
    ms = guess - offset;
  }
  return ms;
}

const pad = (n) => String(n).padStart(2, '0');

function occ(tz, y, m, d, time) {
  const [h, mi] = time.split(':').map(Number);
  const n = new Date(Date.UTC(y, m - 1, d)); // normalizes day overflow
  const Y = n.getUTCFullYear(), M = n.getUTCMonth() + 1, D = n.getUTCDate();
  return { key: `${Y}-${pad(M)}-${pad(D)}T${time}`, ms: zonedToUtc(tz, Y, M, D, h, mi) };
}

// Most recent occurrence at or before now (last) and the next one after now (next).
export function occurrences(t, tz, now) {
  let last = null, next = null;
  if (t.repeat === 'once') {
    const [y, m, d] = t.date.split('-').map(Number);
    const o = occ(tz, y, m, d, t.time);
    if (o.ms <= now) last = o; else next = o;
  } else {
    const p = partsIn(tz, now);
    const today = occ(tz, p.y, p.m, p.d, t.time);
    if (today.ms <= now) { last = today; next = occ(tz, p.y, p.m, p.d + 1, t.time); }
    else { last = occ(tz, p.y, p.m, p.d - 1, t.time); next = today; }
  }
  // Nothing counts from before the check-in time was created.
  if (last && last.ms < (t.createdAt ?? 0)) last = null;
  return { last, next };
}

// Which occurrence the checkbox refers to right now (null = nothing left, e.g. a finished one-time check-in).
export function boxFor(t, tz, now) {
  const { last, next } = occurrences(t, tz, now);
  if (last && now < last.ms + GRACE_MS && t.alertedFor !== last.key) {
    return { ...last, late: t.doneFor !== last.key };
  }
  return next ? { ...next, late: false } : null;
}

// What the worker should do for this check-in time right now: 'remind', 'alert', or null.
export function action(t, tz, now) {
  const { last } = occurrences(t, tz, now);
  if (!last) return null;
  if (t.doneFor === last.key || t.alertedFor === last.key) return null;
  if (now < last.ms + GRACE_MS) {
    return t.remindedFor === last.key ? null : { kind: 'remind', key: last.key };
  }
  if (t.remindedFor === last.key && now < last.ms + GRACE_MS + STALE_MS) {
    return { kind: 'alert', key: last.key };
  }
  return null;
}
