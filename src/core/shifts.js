// Shift windows per User.Engineer_Shift__c. Each shift is measured in its region's time zone, not the
// engineer's own TimeZoneSidKey: India-based AMER/EMEA teams work AMER/EMEA hours. Checked against the
// India-teams DST notice (2 Nov 2026 – 14 Mar 2027): PST 9:30 PM–6:30 AM IST = 8–5 Los Angeles,
// EST 6:30 PM–3:30 AM IST = 8–5 New York, EMEA 1:30–10:30 PM IST = 8–5 London. DST is handled by the zone.

import { ymdIn, addDays, startOfDay, previousWorkingDay } from './days.js';

export const SHIFT_DEFAULTS = {
  PST: { label: 'AMER-PST', tz: 'America/Los_Angeles', start: '08:00', end: '17:00' },
  EST: { label: 'AMER-EST', tz: 'America/New_York', start: '08:00', end: '17:00' },
  'AMER-LATAM': { label: 'AMER-LATAM', tz: 'America/Mexico_City', start: '08:00', end: '17:00' },
  EMEA: { label: 'EMEA', tz: 'Europe/London', start: '08:00', end: '17:00' },
  IST: { label: 'IST', tz: 'Asia/Kolkata', start: '08:00', end: '17:00' },
  'APAC-INDIA': { label: 'APAC-INDIA', tz: 'Asia/Kolkata', start: '08:00', end: '17:00' },
  'APAC-ANZ': { label: 'APAC-ANZ', tz: 'Australia/Sydney', start: '08:00', end: '17:00' },
};

export const CUTOFF_DEFAULT = 60;

export const shiftTable = (custom = {}) => {
  const out = {};
  for (const [k, v] of Object.entries(SHIFT_DEFAULTS)) out[k] = { ...v, ...(custom[k] || {}) };
  return out;
};

const toMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

// Minutes since local midnight and weekday (0 = Sunday) at `now` in time zone tz.
function localClock(now, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', weekday: 'short', hour: '2-digit', minute: '2-digit',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  return { min: Number(parts.hour) * 60 + Number(parts.minute), wd };
}

// { known, on, minsLeft, startsIn } for engineer e at `now`.
// Unknown or blank shift = always on (known: false), so nobody is blocked by missing data.
// Overnight windows (end < start) are supported. Weekends (Sat/Sun of the shift's start day) are off.
export function shiftState(e, now, table) {
  const s = table?.[e?.shift];
  const a = toMin(s?.start);
  const b = toMin(s?.end);
  if (!s || a == null || b == null || a === b) return { known: false, on: true, minsLeft: Infinity };
  const { min, wd } = localClock(now, s.tz);
  const len = (b - a + 1440) % 1440;
  const since = (min - a + 1440) % 1440;
  // Day the current (or most recent) shift started on.
  const startWd = since <= min ? wd : (wd + 6) % 7;
  const workday = startWd >= 1 && startWd <= 5;
  if (since < len && workday) return { known: true, on: true, minsLeft: len - since, label: s.label, tz: s.tz };
  return { known: true, on: false, minsLeft: 0, startsIn: (a - min + 1440) % 1440, label: s.label, tz: s.tz };
}

// Shift gate for new work. opts: { now, shifts, cutoffMin }. Without opts.now, no gate.
export function shiftBlock(e, opts) {
  if (!opts?.now) return null;
  const st = shiftState(e, opts.now, opts.shifts);
  if (!st.known) return null;
  if (!st.on) return { code: 'off', why: 'off shift', st };
  const cut = Number(opts.cutoffMin ?? CUTOFF_DEFAULT);
  if (cut > 0 && st.minsLeft <= cut) return { code: 'ending', why: `shift ends in ${fmtMins(st.minsLeft)}`, st };
  return null;
}

// Engineer's previous shift (on the previous working day), in the shift's time zone. Same shape as
// referenceWindow: start..refEnd = that shift; refEnd..todayStart = the weekend gap up to today's
// shift start (empty Tue–Fri). null when the engineer has no known shift.
export function shiftWindow(e, table, at = Date.now(), holidays = []) {
  const s = table?.[e?.shift];
  const a = toMin(s?.start);
  const b = toMin(s?.end);
  if (!s || a == null || b == null || a === b) return null;
  const len = ((b - a + 1440) % 1440) * 60000;
  const { min } = localClock(new Date(at), s.tz);
  const today = ymdIn(s.tz, at);
  const shiftDay = b < a && min < b ? addDays(today, -1) : today; // overnight shift still running
  const refDay = previousWorkingDay(shiftDay, holidays);
  const st = (d) => startOfDay(d, s.tz) + a * 60000;
  const start = st(refDay);
  const refEnd = start + len;
  const weekend = addDays(shiftDay, -1) !== refDay;
  return { start, refEnd, todayStart: weekend ? st(shiftDay) : refEnd, end: at, refDay, today: shiftDay, tz: s.tz };
}

export function fmtMins(m) {
  if (!Number.isFinite(m)) return '';
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h ? `${h}h${r ? ` ${r}m` : ''}` : `${r}m`;
}
