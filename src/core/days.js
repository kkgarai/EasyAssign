// Calendar helpers in a given IANA time zone. Pure, Node-testable.

function tzOffsetMs(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(ms / 1000) * 1000;
}

export function ymdIn(tz, at = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
}

export function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function weekday(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// UTC ms of local midnight for ymd in tz.
export function startOfDay(ymd, tz) {
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - tzOffsetMs(guess, tz);
  return guess - tzOffsetMs(first, tz);
}

// holidays: optional list of 'YYYY-MM-DD' (profile Setup → Shift Hours) skipped like weekends.
export function previousWorkingDay(ymd, holidays = []) {
  const off = new Set(holidays);
  let p = addDays(ymd, -1);
  for (let k = 0; k < 30 && (weekday(p) === 0 || weekday(p) === 6 || off.has(p)); k++) p = addDays(p, -1);
  return p;
}

// Calendar Returning window (engineers without a known shift): from the start of the previous working
// day (Mon -> Fri, so the weekend and holidays are included) up to `at`.
export function referenceWindow(tz, at = Date.now(), holidays = []) {
  const today = ymdIn(tz, at);
  const refDay = previousWorkingDay(today, holidays);
  // refEnd..todayStart is the weekend gap (empty Tue-Fri).
  return { start: startOfDay(refDay, tz), refEnd: startOfDay(addDays(refDay, 1), tz), end: at, refDay, today, todayStart: startOfDay(today, tz), tz };
}
