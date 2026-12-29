import { shiftBlock } from './shifts.js';
// Pure assignment logic. No chrome / network access, so it can be unit tested in Node.
//
// Roster entry: { id, name, role: 'primary'|'backup', removed: null|{reason,by,at},
//                 inactive?: bool, frozen?: bool, capOverride?: number }
// Load:         { [userId]: { active, total, byStatus: { [status]: n } } }
// State:        { rotation: { primary: ptr|null, backup: ptr|null }, credits: { [userId]: n },
//                 daily: { date, counts: { [userId]: n } },   ptr = { id, index }
//                 track: { [caseId]: { u: userId, c: 1|0 (skip credit given), d: 'YYYY-MM-DD', at: ISO } } }

export const NON_CAPACITY_STATUSES = new Set(['Solution Provided']);
export const TIERS = ['primary', 'backup'];

export const tierOf = (e) => (e?.role === 'backup' ? 'backup' : 'primary');

export function capOf(e, capDefault) {
  const o = Number(e?.capOverride);
  return Number.isFinite(o) && o > 0 ? o : capDefault;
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
export function eligibility(e, load, capDefault, opts = null) {
  if (!e) return { ok: false, why: 'not on roster' };
  if (e.removed) return { ok: false, why: `removed (${e.removed.reason || 'no reason'})` };
  if (e.inactive) return { ok: false, why: 'inactive' };
  if (e.frozen) return { ok: false, why: 'frozen' };
  if (e.manager) return { ok: false, why: 'manager' };
  if (e.swarmLead) return { ok: false, why: 'swarm lead' };
  const active = load[e.id]?.active ?? 0;
  const cap = capOf(e, capDefault);
  if (active >= cap) return { ok: false, why: `at capacity (${active}/${cap})` };
  const sb = shiftBlock(e, opts);
  if (sb) return { ok: false, why: sb.why, shift: sb.code };
  return { ok: true };
}

// Primaries first, backups at the end; order inside each tier is preserved.
export function normalizeOrder(roster) {
  return [...roster.filter((e) => tierOf(e) === 'primary'), ...roster.filter((e) => tierOf(e) === 'backup')];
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

export function pickRotation(ctx) {
  const byId = rosterMap(ctx.roster);
  const isOk = (id) => eligibility(byId.get(id), ctx.load, ctx.capDefault, ctx.shiftOpts).ok;
  for (const tier of TIERS) {
    const r = pickFromTier(tierIds(ctx.roster, tier), ctx.rotation?.[tier], ctx.credits || {}, isOk);
    if (r) return { ...r, tier };
  }
  return null;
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
export function handoverOwner(rows, byId, w) {
  const iv = ownerIntervals(rows)
    .map((x) => ({ ...x, id: matchRosterId(x.id, byId), f: ms(x.from), u: ms(x.until) ?? Infinity }))
    .filter((x) => x.id && x.u - x.f >= MIN_HOLD_MS);
  const within = (a, b) => iv.filter((x) => x.f < b && x.u > a);
  const ref = within(w.start, w.refEnd ?? w.end).sort((a, b) => b.f - a.f);
  const gap = w.refEnd != null && w.todayStart > w.refEnd ? within(w.refEnd, w.todayStart).sort((a, b) => a.f - b.f) : [];
  const seen = new Set();
  const candidates = [];
  for (const [x, why] of [...ref.map((x) => [x, 'last working day']), ...gap.map((x) => [x, 'first weekend handler'])]) {
    if (seen.has(x.id)) continue;
    seen.add(x.id);
    candidates.push({ id: x.id, from: x.from, until: x.until, day: dayLabel(Math.max(x.f, why === 'last working day' ? w.start : w.refEnd), w.tz), why });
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
  const byId = rosterMap(ctx.roster || []);
  return ctx.window ? handoverOwner(ctx.history?.[c.Id], byId, ctx.window) : lastRosterOwner(ctx.history?.[c.Id], byId);
}

export const caseKind = (c, ctx) => (returningOwner(c, ctx) ? 'returning' : 'new');

export function sortCases(cases, ctx = {}) {
  const ret = new Map(cases.map((c) => [c.Id, caseKind(c, ctx) === 'returning']));
  return [...cases].sort((a, b) => {
    const g = Number(ret.get(b.Id)) - Number(ret.get(a.Id));
    if (g) return g;
    return String(a.CreatedDate).localeCompare(String(b.CreatedDate));
  });
}

// ctx: { roster, load, capDefault, rotation, credits, history: { [caseId]: rows }, window: { start, end } }
export function decide(c, ctx) {
  const byId = rosterMap(ctx.roster);
  const rotation = pickRotation(ctx);
  const okOf = (id) => eligibility(byId.get(id), ctx.load, ctx.capDefault, ctx.shiftOpts);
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
  const how = rotation.tier === 'backup' ? 'Backup (all primaries unavailable)' : 'Next in rotation';
  return { caseId: c.Id, userId: rotation.id, rule: rotation.tier === 'backup' ? 'backup' : 'rotation', kind: 'new', rotation, alt, reason: `${prefix}${how}: ${e.name}` };
}

export function ensureDaily(state, today) {
  if (state.daily?.date === today) return state.daily;
  state.daily = { date: today, counts: {} };
  return state.daily;
}

// Applies an assignment of decision's case to chosenId. Returns { state, rule } without mutating input.
export function commit(state, decision, chosenId, today, roster = []) {
  const s = {
    rotation: { primary: null, backup: null, ...structuredClone(state.rotation || {}) },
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
    s.rotation[rot.tier] = { id: chosenId, index: rot.index };
    for (const id of rot.consumed) {
      s.credits[id] = Math.max(0, (s.credits[id] || 0) - 1);
      if (!s.credits[id]) delete s.credits[id];
    }
    daily.counts[chosenId] = (daily.counts[chosenId] || 0) + 1;
  } else {
    rule = 'override';
    if (roster.some((e) => e.id === chosenId)) s.credits[chosenId] = (s.credits[chosenId] || 0) + 1;
    daily.counts[chosenId] = (daily.counts[chosenId] || 0) + 1;
  }
  if (decision.caseId) {
    daily.cases = [...new Set([...(daily.cases || []), decision.caseId])];
    s.track[decision.caseId] = { u: chosenId, c: rule === 'override' && roster.some((e) => e.id === chosenId) ? 1 : 0, d: today, at: new Date().toISOString() };
  }
  return { state: s, rule };
}

// Assignments made outside Easy Assign today (OrgCS, Omni, another tool) to roster engineers.
// A New one counts like an override: +1 today and one skip credit, so whoever was next stays next.
// Returning ones give +0. Each case is absorbed once (daily.ext), so every manager's refresh is idempotent.
export function absorbExternal(state, todayList, today) {
  const s = { ...state, credits: { ...(state.credits || {}) }, track: { ...(state.track || {}) } };
  const daily = s.daily?.date === today ? structuredClone(s.daily) : { date: today, counts: {} };
  s.daily = daily;
  const mine = new Set(daily.cases || []);
  const ext = new Set(daily.ext || []);
  const ids = [];
  for (const x of todayList || []) {
    if (x.kind !== 'new' || mine.has(x.caseId) || ext.has(x.caseId)) continue;
    if (String(s.track[x.caseId]?.u || '').slice(0, 15) === String(x.userId).slice(0, 15)) continue;
    ext.add(x.caseId);
    s.credits[x.userId] = (s.credits[x.userId] || 0) + 1;
    daily.counts[x.userId] = (daily.counts[x.userId] || 0) + 1;
    s.track[x.caseId] = { u: x.userId, c: 1, d: today, at: x.at || new Date().toISOString() };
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
      daily.ext = (daily.ext || []).filter((x) => x !== cid);
      daily.cases = (daily.cases || []).filter((x) => x !== cid);
    }
    delete s.track[cid];
    undone.push({ caseId: cid, userId: t.u, credit: !!t.c, owner: owners[cid] || '' });
  }
  // Only the last 12 h count: per-engineer counts are the tracked cases they still hold, and a skip
  // credit must be backed by a tracked override (older or untracked credits are dropped).
  const counts = {};
  const backed = {};
  for (const t of Object.values(s.track)) {
    counts[t.u] = (counts[t.u] || 0) + 1;
    if (t.c) backed[t.u] = (backed[t.u] || 0) + 1;
  }
  for (const [u, n] of Object.entries(s.credits)) {
    const keep = Math.min(n, backed[u] || 0);
    if (keep > 0) s.credits[u] = keep; else delete s.credits[u];
  }
  const keys = new Set(Object.keys(s.track));
  s.daily = {
    ...(daily?.date === today ? daily : {}), date: today, counts,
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
  }
  return out;
}
