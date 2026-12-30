import { shiftBlock, shiftWindow } from './shifts.js';
import { startOfDay } from './days.js';
// Pure assignment logic. No chrome / network access, so it can be unit tested in Node.
//
// Roster entry: { id, name, role: 'primary'|'backup', removed: null|{reason,by,at},
//                 inactive?: bool, frozen?: bool, capOverride?: number, backlogOverride?: number }
// Load:         { [userId]: { active, total, byStatus: { [status]: n },
//                              backlog?: { total, byStatus } (all open cases, any severity) } }
// State:        { rotation: { primary: ptr|null, all: ptr|null }, credits: { [userId]: n },
//                 daily: { date, counts: { [userId]: n }, got: { [userId]: n New cases today } },
//                 track: { [caseId]: { u: userId, c: 1|0 (skip credit given), n: 1|0 (New case),
//                                      d: 'YYYY-MM-DD', at: ISO } } }
//                 ptr = { id, index, at }. primary = last Primary assigned (phase 1); all = last anyone.

export const NON_CAPACITY_STATUSES = new Set(['Solution Provided']);

export const tierOf = (e) => (e?.role === 'backup' ? 'backup' : 'primary');

export const BACKLOG_DEFAULT = 15;

export function capOf(e, capDefault) {
  const o = Number(e?.capOverride);
  return Number.isFinite(o) && o > 0 ? o : capDefault;
}

export function backlogOf(e, backlogDefault = BACKLOG_DEFAULT) {
  const o = Number(e?.backlogOverride);
  return Number.isFinite(o) && o > 0 ? o : (Number(backlogDefault) > 0 ? Number(backlogDefault) : BACKLOG_DEFAULT);
}

// limits: the Sev-1 cap as a number, or { cap, backlog } (backlog = Max Backlog default).
const limitsOf = (l) => (l && typeof l === 'object' ? l : { cap: l, backlog: BACKLOG_DEFAULT });

// Adds all-severity open counts (rows: OwnerId, Status, c) to load[id].backlog.
export function addBacklog(load, rows, userIds = []) {
  for (const id of userIds) (load[id] ||= { active: 0, total: 0, byStatus: {} }).backlog ||= { total: 0, byStatus: {} };
  for (const r of rows) {
    const n = Number(r.c ?? r.expr0 ?? 0);
    const slot = (load[r.OwnerId] ||= { active: 0, total: 0, byStatus: {} });
    const b = (slot.backlog ||= { total: 0, byStatus: {} });
    b.byStatus[r.Status] = (b.byStatus[r.Status] || 0) + n;
    b.total += n;
  }
  return load;
}

// Sev-1 load breakdown for hover text: "Active 2 / Cap 2 · Total 3 · Working 2 · Solution Provided 1".
export function sev1Text(l, cap) {
  const parts = Object.entries(l?.byStatus || {}).sort((x, y) => y[1] - x[1]).map(([s, n]) => `${s} ${n}`);
  return [`Open Sev 1s: Active ${l?.active ?? 0} / Cap ${cap} (Solution Provided not counted)`, `Total ${l?.total ?? 0}`, ...parts].join(' · ');
}

// "Total 15 · Working 5 · Need More Info 3 · …", largest first.
export function backlogText(b) {
  const parts = Object.entries(b?.byStatus || {}).sort((x, y) => y[1] - x[1]).map(([s, n]) => `${s} ${n}`);
  return [`Total ${b?.total ?? 0}`, ...parts].join(' · ');
}

export function buildLoad(groupRows, userIds = []) {
  const load = {};
  for (const id of userIds) load[id] = { active: 0, total: 0, byStatus: {} };
  for (const r of groupRows) {
    const id = r.OwnerId;
    const n = Number(r.c ?? r.expr0 ?? 0);
    const slot = (load[id] ||= { active: 0, total: 0, byStatus: {} });
    slot.byStatus[r.Status] = (slot.byStatus[r.Status] || 0) + n;
    slot.total += n;
    if (!NON_CAPACITY_STATUSES.has(r.Status)) slot.active += n;
  }
  return load;
}

// opts (optional): { now, shifts, cutoffMin } adds the shift gate (off shift / ending within cut-off).
export function eligibility(e, load, limits, opts = null) {
  if (!e) return { ok: false, why: 'not on roster' };
  if (e.removed) return { ok: false, why: `removed (${e.removed.reason || 'no reason'})` };
  if (e.inactive) return { ok: false, why: 'inactive' };
  if (e.frozen) return { ok: false, why: 'frozen' };
  if (e.manager) return { ok: false, why: 'manager' };
  if (e.swarmLead) return { ok: false, why: 'swarm lead' };
  const active = load[e.id]?.active ?? 0;
  const lim = limitsOf(limits);
  const cap = capOf(e, lim.cap);
  if (active >= cap) return { ok: false, why: `at Sev-1 capacity (${active}/${cap})` };
  const bl = load[e.id]?.backlog?.total;
  const max = backlogOf(e, lim.backlog);
  if (bl != null && bl > max) return { ok: false, why: `high backlog (${bl}/${max})` };
  const sb = shiftBlock(e, opts);
  if (sb) return { ok: false, why: sb.why, shift: sb.code };
  return { ok: true };
}

// Primaries first, backups at the end; order inside each tier is preserved.
export function normalizeOrder(roster) {
  return [...roster.filter((e) => tierOf(e) === 'primary'), ...roster.filter((e) => tierOf(e) === 'backup')];
}

// Primaries A–Z, then Backups A–Z (by name).
export function sortByName(roster) {
  const by = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
  return [...roster.filter((e) => tierOf(e) === 'primary').sort(by), ...roster.filter((e) => tierOf(e) === 'backup').sort(by)];
}

// Primaries then Backups; inside each, by shift start (UTC, same calendar day, so APAC-ANZ comes
// first and AMER-PST last), then A–Z. No or unknown shift goes last.
export function sortByShift(roster, table, at = Date.now()) {
  const ymd = new Date(at).toISOString().slice(0, 10);
  const startUtc = (e) => {
    const s = table?.[e.shift];
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s?.start || ''));
    return s && m ? startOfDay(ymd, s.tz) + (Number(m[1]) * 60 + Number(m[2])) * 60000 : Infinity;
  };
  const nm = (e) => String(e.name || '');
  const key = (a, b) => {
    const x = startUtc(a);
    const y = startUtc(b);
    if (x !== y) return x === Infinity ? 1 : y === Infinity ? -1 : x - y;
    return String(a.shift || '').localeCompare(String(b.shift || '')) || nm(a).localeCompare(nm(b), undefined, { sensitivity: 'base' });
  };
  return [...roster.filter((e) => tierOf(e) === 'primary').sort(key), ...roster.filter((e) => tierOf(e) === 'backup').sort(key)];
}

export const tierIds = (roster, tier) => roster.filter((e) => tierOf(e) === tier).map((e) => e.id);

function startIndex(ids, ptr) {
  if (!ids.length || !ptr) return 0;
  const i = ids.indexOf(ptr.id);
  if (i >= 0) return (i + 1) % ids.length;
  // The last-assigned engineer left the tier: whoever now sits at that position is next.
  return Math.max(0, Number(ptr.index) || 0) % ids.length;
}

export function pickFromTier(ids, ptr, credits, isOk) {
  const n = ids.length;
  if (!n) return null;
  const start = startIndex(ids, ptr);
  const consumed = [];
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n;
    const id = ids[i];
    if (!isOk(id)) continue;
    if ((credits[id] || 0) > 0) {
      consumed.push(id);
      continue;
    }
    return { id, index: i, consumed };
  }
  // Every eligible engineer holds a credit: each pays one, the first in turn gets the case.
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n;
    if (isOk(ids[i])) return { id: ids[i], index: i, consumed };
  }
  return null;
}

const okFn = (ctx) => {
  const byId = rosterMap(ctx.roster);
  return (id) => eligibility(byId.get(id), ctx.load, { cap: ctx.capDefault, backlog: ctx.backlogDefault }, ctx.shiftOpts).ok;
};

// Backups stay out until every Primary is covered today: got a New case, or is unavailable.
export function backupGate(ctx, isOk = okFn(ctx)) {
  const got = ctx.daily?.got || {};
  const uncovered = tierIds(ctx.roster, 'primary').filter((id) => isOk(id) && !(got[id] > 0));
  return { hasBackups: tierIds(ctx.roster, 'backup').length > 0, open: !uncovered.length, uncovered };
}

// Phase 1: round robin over Primaries. Phase 2 (every Primary covered): one round robin over
// Primaries + Backups, continuing after whoever was assigned last. Pointers carry over across days.
export function pickRotation(ctx) {
  const byId = rosterMap(ctx.roster);
  const isOk = okFn(ctx);
  const rot = ctx.rotation || {};
  const credits = ctx.credits || {};
  if (!backupGate(ctx, isOk).open) {
    const r = pickFromTier(tierIds(ctx.roster, 'primary'), rot.primary, credits, isOk);
    if (r) return { ...r, tier: 'primary', phase: 'primary' };
  }
  const r = pickFromTier(normalizeOrder(ctx.roster).map((e) => e.id), rot.all || rot.primary, credits, isOk);
  return r ? { ...r, tier: tierOf(byId.get(r.id)), phase: 'all' } : null;
}

export const rosterMap = (roster) => new Map(roster.map((e) => [e.id, e]));

// rows: CaseHistory owner changes for one case, any order. Only id values (005 user / 00G queue) count;
// the duplicate name rows are ignored. Returns ownership intervals, oldest first.
export function ownerIntervals(rows) {
  const ids = (rows || [])
    .filter((r) => typeof r.NewValue === 'string' && /^(005|00G)/.test(r.NewValue))
    .sort((a, b) => String(a.CreatedDate).localeCompare(String(b.CreatedDate)));
  return ids.map((r, i) => ({ id: r.NewValue, from: r.CreatedDate, until: ids[i + 1]?.CreatedDate || null }))
    .filter((x) => x.id.startsWith('005'));
}

const ms = (iso) => (iso == null ? null : new Date(iso).getTime());

// Kept for callers without a window: the latest roster owner in the history.
export function lastRosterOwner(rows, byId) {
  const iv = ownerIntervals(rows);
  for (let i = iv.length - 1; i >= 0; i--) {
    const id = matchRosterId(iv[i].id, byId);
    if (id) return { id, from: iv[i].from, until: iv[i].until };
  }
  return null;
}

const dayLabel = (t, tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(t));

// Handover owner for a queued case (window from referenceWindow):
//  1. a roster engineer who held it on the previous working day -> the latest of them;
//  2. else (case first picked up over the weekend) -> the earliest weekend roster handler.
// Ownership earlier today does not count: a case moved back to the queue today is unassigned.
// Returns { id, from, until, day, why, candidates: [{ id, day, why }] } (candidates in priority order).
// Holds shorter than MIN_HOLD_MS (pass-through transfers) are not handling.
export const MIN_HOLD_MS = 5 * 60 * 1000;
// With w.shifts (shift table), each engineer is checked against their own previous shift
// (shiftWindow); engineers without a known shift use the calendar-day window w.
export function handoverOwner(rows, byId, w) {
  const wins = new Map();
  const win = (id) => {
    if (!wins.has(id)) wins.set(id, (w.shifts && shiftWindow(byId.get(id), w.shifts, w.end, w.holidays)) || w);
    return wins.get(id);
  };
  const iv = ownerIntervals(rows)
    .map((x) => ({ ...x, id: matchRosterId(x.id, byId), f: ms(x.from), u: ms(x.until) ?? Infinity }))
    .filter((x) => x.id && x.u - x.f >= MIN_HOLD_MS);
  const ref = [];
  const gap = [];
  for (const x of iv) {
    const v = win(x.id);
    if (x.f < (v.refEnd ?? v.end) && x.u > v.start) ref.push({ ...x, v });
    else if (v.refEnd != null && v.todayStart > v.refEnd && x.f < v.todayStart && x.u > v.refEnd) gap.push({ ...x, v });
  }
  ref.sort((a, b) => b.f - a.f);
  gap.sort((a, b) => a.f - b.f);
  const seen = new Set();
  const candidates = [];
  for (const [x, why] of [...ref.map((x) => [x, 'last working day']), ...gap.map((x) => [x, 'first weekend handler'])]) {
    if (seen.has(x.id)) continue;
    seen.add(x.id);
    candidates.push({ id: x.id, from: x.from, until: x.until, day: dayLabel(Math.max(x.f, why === 'last working day' ? x.v.start : x.v.refEnd), x.v.tz), why });
  }
  return candidates.length ? { ...candidates[0], candidates } : null;
}

function matchRosterId(value, byId) {
  if (byId.has(value)) return value;
  const short = String(value).slice(0, 15);
  for (const id of byId.keys()) if (id.slice(0, 15) === short) return id;
  return null;
}

// Returning = a roster engineer (this geo + this Product & Topic group) owned the case inside the
// reference window. The GHO flag is not required: any queue-owned case qualifies.
export function returningOwner(c, ctx) {
  if (c._reopen) return null; // a reopened case is assigned like a New case
  const byId = rosterMap(ctx.roster || []);
  return ctx.window ? handoverOwner(ctx.history?.[c.Id], byId, ctx.window) : lastRosterOwner(ctx.history?.[c.Id], byId);
}

export const caseKind = (c, ctx) => (returningOwner(c, ctx) ? 'returning' : 'new');

// Reopened first, then Returning, then New; oldest first inside each group.
export function sortCases(cases, ctx = {}) {
  const ret = new Map(cases.map((c) => [c.Id, c._reopen ? 2 : caseKind(c, ctx) === 'returning' ? 1 : 0]));
  return [...cases].sort((a, b) => {
    const g = ret.get(b.Id) - ret.get(a.Id);
    if (g) return g;
    return String(a.CreatedDate).localeCompare(String(b.CreatedDate));
  });
}

// ctx: { roster, load, capDefault, rotation, credits, history: { [caseId]: rows }, window: { start, end } }
export function decide(c, ctx) {
  const byId = rosterMap(ctx.roster);
  const rotation = pickRotation(ctx);
  const okOf = (id) => eligibility(byId.get(id), ctx.load, { cap: ctx.capDefault, backlog: ctx.backlogDefault }, ctx.shiftOpts);
  const nm = (id) => byId.get(id)?.name || id;
  const held = (x) => `${nm(x.id)} (${x.why}, ${x.day})`;
  let prefix = '';
  let alt = null;
  const lo = returningOwner(c, ctx);
  if (lo) {
    const el = okOf(lo.id);
    // Other roster engineers who also handled it: the first available one is the suggested alternate.
    const others = (lo.candidates || []).slice(1);
    const nextOk = others.find((x) => okOf(x.id).ok);
    if (el.ok) {
      if (nextOk) alt = { userId: nextOk.id, reason: `Also handled by ${held(nextOk)}` };
      return { caseId: c.Id, userId: lo.id, rule: 'gho', kind: 'returning', rotation, lastOwner: lo, alt, reason: `Returning: ${held(lo)}` };
    }
    prefix = `Returning owner ${held(lo)} is ${el.why} → rotation. `;
    if (nextOk) alt = { userId: nextOk.id, reason: `Also handled by ${held(nextOk)}; available` };
  }
  if (!rotation) return { caseId: c.Id, userId: null, rule: 'none', kind: 'new', rotation: null, alt, reason: `${prefix}No eligible engineer` };
  const e = byId.get(rotation.id);
  const re = c._reopen ? 'Reopened · ' : '';
  const how = rotation.tier === 'backup' ? 'Backup (every Primary had a New case today or is unavailable)' : 'Next in rotation';
  return { caseId: c.Id, userId: rotation.id, rule: rotation.tier === 'backup' ? 'backup' : 'rotation', kind: 'new', rotation, alt, reason: `${re}${prefix}${how}: ${e.name}` };
}

export function ensureDaily(state, today) {
  if (state.daily?.date === today) return state.daily;
  state.daily = { date: today, counts: {} };
  return state.daily;
}

// Applies an assignment of decision's case to chosenId. Returns { state, rule } without mutating input.
export function commit(state, decision, chosenId, today, roster = []) {
  const s = {
    rotation: { primary: null, all: null, ...structuredClone(state.rotation || {}) },
    credits: structuredClone(state.credits || {}),
    daily: structuredClone(state.daily || { date: '', counts: {} }),
    track: structuredClone(state.track || {}),
  };
  const daily = ensureDaily(s, today);
  const rot = decision.rotation;
  let rule;
  if (decision.rule === 'gho' && chosenId === decision.userId) {
    rule = 'gho';
  } else if (rot && chosenId === rot.id) {
    rule = rot.tier === 'backup' ? 'backup' : 'rotation';
    const at = new Date().toISOString();
    const idx = (ids) => (roster.length ? ids.indexOf(chosenId) : rot.index);
    if (rot.tier === 'primary') s.rotation.primary = { id: chosenId, index: idx(tierIds(roster, 'primary')), at };
    s.rotation.all = { id: chosenId, index: idx(normalizeOrder(roster).map((e) => e.id)), at };
    for (const id of rot.consumed) {
      s.credits[id] = Math.max(0, (s.credits[id] || 0) - 1);
      if (!s.credits[id]) delete s.credits[id];
      // The skip is paid by that engineer's oldest unused override, so undoing a different case
      // later never removes a skip that is still owed.
      const own = Object.values(s.track).filter((t) => t.u === id && t.c === 1).sort((a, b) => String(a.at).localeCompare(String(b.at)))[0];
      if (own) { own.c = 0; own.used = 1; }
    }
    daily.counts[chosenId] = (daily.counts[chosenId] || 0) + 1;
  } else {
    rule = 'override';
    if (roster.some((e) => e.id === chosenId)) s.credits[chosenId] = (s.credits[chosenId] || 0) + 1;
    daily.counts[chosenId] = (daily.counts[chosenId] || 0) + 1;
  }
  // Any non-Returning assignment is a New case for the Backup gate.
  const isNew = rule !== 'gho';
  if (isNew) daily.got = { ...(daily.got || {}), [chosenId]: (daily.got?.[chosenId] || 0) + 1 };
  if (decision.caseId) {
    daily.cases = [...new Set([...(daily.cases || []), decision.caseId])];
    s.track[decision.caseId] = { u: chosenId, c: rule === 'override' && roster.some((e) => e.id === chosenId) ? 1 : 0, n: isNew ? 1 : 0, d: today, at: new Date().toISOString() };
  }
  return { state: s, rule };
}

// Assignments made outside Easy Assign in the last 12 h (OrgCS, Omni, another tool) to roster engineers.
// Every one counts +1 (any GEO). A New (or Reopened) one also gives one skip credit, like an override,
// so whoever was next stays next; a Returning one gives no skip. Each case is absorbed once, so every
// manager's refresh is idempotent.
export function absorbExternal(state, todayList, today) {
  const s = { ...state, credits: { ...(state.credits || {}) }, track: { ...(state.track || {}) } };
  const daily = s.daily?.date === today ? structuredClone(s.daily) : { date: today, counts: {} };
  s.daily = daily;
  const mine = new Set(daily.cases || []);
  const ext = new Set(daily.ext || []);
  const ids = [];
  for (const x of todayList || []) {
    if (mine.has(x.caseId) || ext.has(x.caseId)) continue;
    if (String(s.track[x.caseId]?.u || '').slice(0, 15) === String(x.userId).slice(0, 15)) continue;
    const isNew = x.kind === 'new';
    ext.add(x.caseId);
    daily.counts[x.userId] = (daily.counts[x.userId] || 0) + 1;
    if (isNew) {
      s.credits[x.userId] = (s.credits[x.userId] || 0) + 1;
      daily.got = { ...(daily.got || {}), [x.userId]: (daily.got?.[x.userId] || 0) + 1 };
    }
    s.track[x.caseId] = { u: x.userId, c: isNew ? 1 : 0, n: isNew ? 1 : 0, e: 1, d: today, at: x.at || new Date().toISOString() };
    ids.push(x.caseId);
  }
  daily.ext = [...ext];
  return { state: s, ids };
}

// Suggests an engineer for every case in order, as if each suggestion were accepted.
// A tracked assignment whose case is no longer owned by that engineer (moved back to the queue, or
// to someone else) is undone: −1 today (if it was today) and the skip credit it gave is removed.
// The case is then untracked, so a later owner (e.g. another roster engineer) is counted afresh.
// owners: { [caseId]: currentOwnerId } for the cases read from OrgCS (missing = not checked, kept).
// Only assignments from the last TRACK_MS (12 h) are watched; older ones are dropped.
export const TRACK_MS = 12 * 60 * 60 * 1000;
export function reconcileTracked(state, owners, today, now = Date.now()) {
  const s = { ...state, credits: { ...(state.credits || {}) }, track: { ...(state.track || {}) } };
  const daily = s.daily?.date === today ? structuredClone(s.daily) : s.daily;
  const undone = [];
  for (const [cid, t] of Object.entries(s.track)) {
    const at = Date.parse(t.at || t.d);
    if (!(now - at <= TRACK_MS)) { delete s.track[cid]; continue; }
    if (!(cid in owners) || String(owners[cid] || '').slice(0, 15) === String(t.u).slice(0, 15)) continue;
    if (t.c && s.credits[t.u] > 0) { s.credits[t.u] -= 1; if (!s.credits[t.u]) delete s.credits[t.u]; }
    if (daily?.date === today) {
      if (t.d === today && daily.counts?.[t.u] > 0) { daily.counts[t.u] -= 1; if (!daily.counts[t.u]) delete daily.counts[t.u]; }
      if (t.n && t.d === today && daily.got?.[t.u] > 0) { daily.got = { ...daily.got, [t.u]: daily.got[t.u] - 1 }; if (!daily.got[t.u]) delete daily.got[t.u]; }
      daily.ext = (daily.ext || []).filter((x) => x !== cid);
      daily.cases = (daily.cases || []).filter((x) => x !== cid);
    }
    delete s.track[cid];
    undone.push({ caseId: cid, userId: t.u, credit: !!t.c, owner: owners[cid] || '' });
  }
  // Only the last 12 h count: per-engineer counts are the tracked cases they still hold, and each skip
  // credit is one tracked, still-unused override (older or untracked credits are dropped).
  const counts = {};
  const backed = {};
  const got = { ...(daily?.date === today ? daily.got || {} : {}) };
  const gotTrack = {};
  for (const t of Object.values(s.track)) {
    counts[t.u] = (counts[t.u] || 0) + 1;
    if (t.c === 1) backed[t.u] = (backed[t.u] || 0) + 1;
    if (t.d === today && (t.n ?? t.c)) gotTrack[t.u] = (gotTrack[t.u] || 0) + 1;
  }
  for (const [u, n] of Object.entries(gotTrack)) got[u] = Math.max(got[u] || 0, n);
  s.credits = backed;
  const keys = new Set(Object.keys(s.track));
  s.daily = {
    ...(daily?.date === today ? daily : {}), date: today, counts, got,
    cases: (daily?.date === today ? daily.cases || [] : []).filter((x) => keys.has(x)),
    ext: (daily?.date === today ? daily.ext || [] : []).filter((x) => keys.has(x)),
  };
  return { state: s, undone };
}

export function simulate(cases, ctx, today) {
  let state = { rotation: ctx.rotation, credits: ctx.credits, daily: ctx.daily };
  const load = structuredClone(ctx.load || {});
  const out = [];
  for (const c of sortCases(cases, ctx)) {
    const d = decide(c, { ...ctx, ...state, load });
    out.push({ case: c, decision: d });
    if (!d.userId) continue;
    state = commit(state, d, d.userId, today, ctx.roster).state;
    const slot = (load[d.userId] ||= { active: 0, total: 0, byStatus: {} });
    slot.active += 1;
    slot.total += 1;
    if (slot.backlog) slot.backlog.total += 1;
  }
  return out;
}
