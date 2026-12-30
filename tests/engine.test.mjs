import test from 'node:test';
import assert from 'node:assert/strict';
import { pickRotation, decide, commit, simulate, buildLoad, lastRosterOwner, rosterMap, sortCases, normalizeOrder } from '../src/core/engine.js';
import { referenceWindow, previousWorkingDay, startOfDay } from '../src/core/days.js';
import { rosterRowsFromCsv, googleSheetCsvUrl, toCsv, parseCsv } from '../src/core/csv.js';

const E = (id, role = 'primary', extra = {}) => ({ id, name: id.toUpperCase(), role, removed: null, ...extra });
const today = '2026-12-24';
const base = (roster, extra = {}) => ({
  roster, load: {}, capDefault: 3, rotation: { primary: null, backup: null }, credits: {}, daily: { date: today, counts: {} }, history: {}, ...extra,
});

function assignNew(state, roster, load = {}) {
  const d = decide({ Id: 'c', GHO__c: false }, { ...base(roster, { load }), ...state });
  return { d, ...commit(state, d, d.userId, today, roster) };
}

test('round robin carries over across days', () => {
  const roster = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map((x) => E(x));
  let state = { rotation: {}, credits: {}, daily: { date: '2026-12-21', counts: {} } };
  const got = [];
  for (let k = 0; k < 5; k++) {
    const r = assignNew(state, roster);
    got.push(r.d.userId);
    state = r.state;
  }
  assert.deepEqual(got, ['a', 'b', 'c', 'd', 'e']);
  const tue = commit(state, decide({ Id: 'x' }, { ...base(roster), ...state, daily: { date: '2026-12-22', counts: {} } }), 'f', '2026-12-22', roster);
  assert.equal(tue.rule, 'rotation');
  assert.deepEqual(tue.state.daily.counts, { f: 1 });
});

test('skips removed, inactive, frozen and at-capacity engineers', () => {
  const roster = [E('a', 'primary', { removed: { reason: 'PTO' } }), E('b', 'primary', { inactive: true }), E('c', 'primary', { frozen: true }), E('d'), E('e')];
  const load = { d: { active: 3, total: 3, byStatus: {} } };
  assert.equal(pickRotation(base(roster, { load })).id, 'e');
});

test('solution provided does not count toward capacity', () => {
  const load = buildLoad([
    { OwnerId: 'a', Status: 'Working', c: 1 },
    { OwnerId: 'a', Status: 'Solution Provided', c: 5 },
    { OwnerId: 'a', Status: 'Need More Information', c: 1 },
  ], ['a', 'b']);
  assert.equal(load.a.active, 2);
  assert.equal(load.a.total, 7);
  assert.equal(load.b.active, 0);
});

test('backups only when all primaries unavailable; backups sit at the end', () => {
  const roster = normalizeOrder([E('x', 'backup'), E('a'), E('b')]);
  assert.deepEqual(roster.map((e) => e.id), ['a', 'b', 'x']);
  assert.equal(pickRotation(base(roster)).id, 'a');
  const load = { a: { active: 3 }, b: { active: 9 } };
  const r = pickRotation(base(roster, { load }));
  assert.equal(r.id, 'x');
  assert.equal(r.tier, 'backup');
});

test('GHO goes to last roster owner and does not move rotation', () => {
  const roster = [E('005a'), E('005b'), E('005c')];
  const history = {
    g1: [
      { NewValue: '00Gq', CreatedDate: '2026-12-23T10:00:00Z' },
      { NewValue: '005a', CreatedDate: '2026-12-23T10:05:00Z' },
      { NewValue: '005c', CreatedDate: '2026-12-23T14:00:00Z' },
      { NewValue: 'Some Name', CreatedDate: '2026-12-23T14:00:00Z' },
      { NewValue: '00Gq', CreatedDate: '2026-12-24T00:40:00Z' },
    ],
  };
  const ctx = base(roster, { history });
  const d = decide({ Id: 'g1', GHO__c: true }, ctx);
  assert.equal(d.rule, 'gho');
  assert.equal(d.userId, '005c');
  const { state, rule } = commit(ctx, d, d.userId, today, roster);
  assert.equal(rule, 'gho');
  assert.equal(state.rotation.primary, null);
  assert.deepEqual(state.daily.counts, {});
  assert.equal(decide({ Id: 'n', GHO__c: false }, { ...ctx, ...state }).userId, '005a');
});

test('GHO owner at capacity or not on roster falls back to rotation', () => {
  const roster = [E('005a'), E('005b')];
  const history = { g: [{ NewValue: '005b', CreatedDate: '2026-12-23T10:00:00Z' }], h: [{ NewValue: '005zz', CreatedDate: '2026-12-23T10:00:00Z' }] };
  const full = decide({ Id: 'g', GHO__c: true }, base(roster, { history, load: { '005b': { active: 3 } } }));
  assert.equal(full.rule, 'rotation');
  assert.equal(full.userId, '005a');
  assert.match(full.reason, /at Sev-1 capacity/);
  assert.equal(full.kind, 'new');
  const off = decide({ Id: 'h', GHO__c: true }, base(roster, { history }));
  assert.equal(off.userId, '005a');
  assert.equal(off.kind, 'new');
});

test('override gives +1 credit; next-up stays next; credited engineer skipped once', () => {
  const roster = ['a', 'b', 'c', 'd'].map((x) => E(x));
  let state = { rotation: {}, credits: {}, daily: { date: today, counts: {} } };
  let r = assignNew(state, roster); // a
  state = r.state;
  const d = decide({ Id: 'o' }, { ...base(roster), ...state });
  assert.equal(d.userId, 'b');
  const ov = commit(state, d, 'd', today, roster);
  assert.equal(ov.rule, 'override');
  state = ov.state;
  assert.equal(state.credits.d, 1);
  assert.equal(state.daily.counts.d, 1);
  const seq = [];
  for (let k = 0; k < 4; k++) {
    r = assignNew(state, roster);
    seq.push(r.d.userId);
    state = r.state;
  }
  assert.deepEqual(seq, ['b', 'c', 'a', 'b']);
  assert.equal(state.credits.d, undefined);
});

test('pointer survives the last-assigned engineer being deleted from roster', () => {
  const roster = ['a', 'b', 'c'].map((x) => E(x));
  let state = { rotation: {}, credits: {}, daily: { date: today, counts: {} } };
  state = assignNew(state, roster).state; // a
  state = assignNew(state, roster).state; // b
  const after = roster.filter((e) => e.id !== 'b');
  assert.equal(pickRotation({ ...base(after), ...state }).id, 'c');
  const r2 = assignNew(state, after.concat(E('z')));
  assert.equal(r2.d.userId, 'c');
});

test('no eligible engineer', () => {
  const d = decide({ Id: 'x' }, base([E('a', 'primary', { removed: { reason: 'x' } })]));
  assert.equal(d.userId, null);
  assert.equal(d.rule, 'none');
});

test('simulate: GHO first then oldest new; each suggestion consumes rotation and capacity', () => {
  const roster = [E('005a'), E('005b')];
  const cases = [
    { Id: 'n2', GHO__c: false, CreatedDate: '2026-12-24T02:00:00Z' },
    { Id: 'n1', GHO__c: false, CreatedDate: '2026-12-24T01:00:00Z' },
    { Id: 'g', GHO__c: true, CreatedDate: '2026-12-20T00:00:00Z' },
    { Id: 'n3', GHO__c: false, CreatedDate: '2026-12-24T03:00:00Z' },
  ];
  const ctx = base(roster, { capDefault: 2, history: { g: [{ NewValue: '005b', CreatedDate: '2026-12-23T10:00:00Z' }] } });
  const out = simulate(cases, ctx, today).map((x) => [x.case.Id, x.decision.userId, x.decision.rule]);
  assert.deepEqual(out, [
    ['g', '005b', 'gho'],
    ['n1', '005a', 'rotation'],
    ['n2', '005b', 'rotation'],
    ['n3', '005a', 'rotation'],
  ]);
  assert.deepEqual(sortCases(cases).map((c) => c.Id), ['g', 'n1', 'n2', 'n3']);
});

test('lastRosterOwner matches 15/18-char ids and reports window', () => {
  const byId = rosterMap([E('005000000000009AAA')]);
  const lo = lastRosterOwner([
    { NewValue: '005000000000009', CreatedDate: '2026-12-21T17:09:17Z' },
    { NewValue: '00G000000000009AAA', CreatedDate: '2026-12-24T00:40:21Z' },
  ], byId);
  assert.deepEqual(lo, { id: '005000000000009AAA', from: '2026-12-21T17:09:17Z', until: '2026-12-24T00:40:21Z' });
});

test('csv roster parsing', () => {
  const rows = rosterRowsFromCsv('\uFEFFName,Email,Role,Order\r\n"Rana, Ashish",A@X.com,Backup,2\nB,b@x.com,primary,1\n,,,\nC,,,\n');
  assert.deepEqual(rows.map((r) => [r.name, r.email, r.role]), [['B', 'b@x.com', 'primary'], ['Rana, Ashish', 'a@x.com', 'backup'], ['C', '', 'primary']]);
  assert.throws(() => rosterRowsFromCsv('Foo\n1'), /Email/);
  assert.equal(googleSheetCsvUrl('https://docs.google.com/spreadsheets/d/AbC_1-x/edit#gid=42'), 'https://docs.google.com/spreadsheets/d/AbC_1-x/export?format=csv&gid=42');
  assert.equal(googleSheetCsvUrl('https://example.com'), null);
  assert.deepEqual(parseCsv(toCsv([['a,b', 'q"x', 'line\nbreak']])), [['a,b', 'q"x', 'line\nbreak']]);
});

const LA = 'America/Los_Angeles';
const H = (iso) => new Date(iso).getTime();

test('previous working day: Monday reaches back to Friday', () => {
  assert.equal(previousWorkingDay('2026-12-22'), '2026-12-21'); // Tue -> Mon
  assert.equal(previousWorkingDay('2026-12-21'), '2026-12-18'); // Mon -> Fri
  assert.equal(previousWorkingDay('2026-12-20'), '2026-12-18'); // Sun -> Fri
  assert.equal(startOfDay('2026-12-18', LA), H('2026-12-18T08:00:00Z'));
  assert.equal(startOfDay('2026-07-01', LA), H('2026-07-01T07:00:00Z'));
  const w = referenceWindow(LA, H('2026-12-21T18:00:00Z')); // Mon 10:00 PST
  assert.equal(w.refDay, '2026-12-18');
  assert.equal(w.start, H('2026-12-18T08:00:00Z'));
});

test('returning: roster engineer owned it in the window, GHO flag not required', () => {
  const roster = [E('005a'), E('005b'), E('005c')];
  const window = referenceWindow(LA, H('2026-12-22T18:00:00Z')); // Tue: window from Mon 00:00 PST
  const history = {
    y: [{ NewValue: '005c', CreatedDate: '2026-12-21T17:00:00Z' }, { NewValue: '00Gq', CreatedDate: '2026-12-22T01:00:00Z' }],
    old: [{ NewValue: '005c', CreatedDate: '2026-12-15T17:00:00Z' }, { NewValue: '00Gq', CreatedDate: '2026-12-16T01:00:00Z' }],
    other: [{ NewValue: '005zz', CreatedDate: '2026-12-21T17:00:00Z' }, { NewValue: '00Gq', CreatedDate: '2026-12-22T01:00:00Z' }],
  };
  const ctx = base(roster, { history, window });
  const y = decide({ Id: 'y', GHO__c: false }, ctx);
  assert.deepEqual([y.userId, y.kind, y.rule], ['005c', 'returning', 'gho']);
  assert.equal(decide({ Id: 'old', GHO__c: true }, ctx).kind, 'new');
  assert.equal(decide({ Id: 'other', GHO__c: true }, ctx).kind, 'new');
});

test('weekend handler gets it back on Monday; owner whose shift spans into the window counts', () => {
  const roster = [E('005a'), E('005w')];
  const window = referenceWindow(LA, H('2026-12-21T17:00:00Z')); // Mon 09:00 PST
  const history = {
    wk: [{ NewValue: '005w', CreatedDate: '2026-12-20T18:00:00Z' }, { NewValue: '00Gq', CreatedDate: '2026-12-21T02:00:00Z' }],
    span: [{ NewValue: '005a', CreatedDate: '2026-12-17T20:00:00Z' }, { NewValue: '00Gq', CreatedDate: '2026-12-18T10:00:00Z' }],
  };
  const ctx = base(roster, { history, window });
  assert.equal(decide({ Id: 'wk' }, ctx).userId, '005w');
  assert.equal(decide({ Id: 'span' }, ctx).userId, '005a');
  const off = decide({ Id: 'wk' }, base([E('005a'), E('005w', 'primary', { removed: { reason: 'PTO' } })], { history, window }));
  assert.deepEqual([off.userId, off.kind], ['005a', 'new']);
});

test('managers are never eligible', () => {
  const roster = [E('m', 'primary', { manager: true }), E('a')];
  assert.equal(pickRotation(base(roster)).id, 'a');
  const d = decide({ Id: 'x' }, base([E('m', 'primary', { manager: true })]));
  assert.equal(d.userId, null);
});

test('swarm leads are never eligible', () => {
  const roster = [E('s', 'primary', { swarmLead: true }), E('a')];
  assert.equal(pickRotation(base(roster)).id, 'a');
});

import { shiftState, shiftBlock, shiftTable } from '../src/core/shifts.js';

const T = shiftTable();
const at = (iso) => new Date(iso);

test('shift: PST on at 10:00 LA, ending inside last hour, off after 17:00', () => {
  const e = { shift: 'PST' };
  // Thu 24 Dec 2026, PST = UTC-8
  assert.equal(shiftState(e, at('2026-12-24T18:00:00Z'), T).on, true);
  assert.equal(shiftBlock(e, { now: at('2026-12-24T18:00:00Z'), shifts: T, cutoffMin: 60 }), null);
  assert.equal(shiftBlock(e, { now: at('2026-12-25T00:30:00Z'), shifts: T, cutoffMin: 60 }).code, 'ending');
  assert.equal(shiftBlock(e, { now: at('2026-12-25T01:30:00Z'), shifts: T, cutoffMin: 60 }).code, 'off');
});

test('shift: weekend off, unknown shift always on, cut-off 0 disables ending', () => {
  assert.equal(shiftState({ shift: 'EMEA' }, at('2026-12-26T11:00:00Z'), T).on, false); // Saturday
  assert.equal(shiftBlock({ shift: '' }, { now: at('2026-12-26T11:00:00Z'), shifts: T }), null);
  assert.equal(shiftBlock({ shift: 'EMEA' }, { now: at('2026-12-24T16:30:00Z'), shifts: T, cutoffMin: 0 }), null);
});

test('shift: overnight window and DST follow the zone', () => {
  const t = shiftTable({ IST: { start: '22:00', end: '06:00' } });
  assert.equal(shiftState({ shift: 'IST' }, at('2026-12-24T20:00:00Z'), t).on, true); // 01:30 Fri IST, started Thu
  // EST in July (UTC-4): 08:30 NY = 12:30Z on
  assert.equal(shiftState({ shift: 'EST' }, at('2026-07-15T12:30:00Z'), T).on, true);
});

test('rotation skips engineers ending their shift; returning owner off shift goes to rotation', () => {
  const now = at('2026-12-25T00:30:00Z'); // 16:30 LA Thu, 19:30 NY → EST off
  const P = '005000000000001AAA', I = '005000000000002AAA';
  const roster = [E(P, 'primary', { shift: 'PST' }), E(I, 'primary', { shift: '' })];
  const ctx = base(roster, { shiftOpts: { now, shifts: T, cutoffMin: 60 } });
  assert.equal(pickRotation(ctx).id, I);
  const hist = { c1: [{ NewValue: P, CreatedDate: '2026-12-24T17:00:00Z' }, { NewValue: '00G000000000001AAA', CreatedDate: '2026-12-24T23:00:00Z' }] };
  const d = decide({ Id: 'c1' }, { ...ctx, history: hist });
  assert.equal(d.kind, 'new');
  assert.equal(d.userId, I);
  assert.match(d.reason, /shift ends in/);
  // Same case earlier in the day: owner on shift → stays Returning.
  const d2 = decide({ Id: 'c1' }, { ...ctx, history: hist, shiftOpts: { now: at('2026-12-24T23:30:00Z'), shifts: T, cutoffMin: 60 } });
  assert.equal(d2.kind, 'returning');
  assert.equal(d2.userId, P);
});

test('handover: Fri handler wins over weekend; weekend-created case goes to first weekend handler', async () => {
  const { handoverOwner, absorbExternal } = await import('../src/core/engine.js');
  const byId = rosterMap([E('005a'), E('005b'), E('005c')]);
  const w = referenceWindow(LA, H('2026-12-21T18:00:00Z')); // Mon 10:00 PST; Fri = 12-18
  const q = (t) => ({ NewValue: '00Gq', CreatedDate: t });
  const own = (id, t) => ({ NewValue: id, CreatedDate: t });
  const fri = [own('005a', '2026-12-18T18:00:00Z'), q('2026-12-19T01:00:00Z'), own('005b', '2026-12-19T18:00:00Z'), q('2026-12-20T01:00:00Z'), own('005c', '2026-12-20T18:00:00Z'), q('2026-12-21T01:00:00Z')];
  const h1 = handoverOwner(fri, byId, w);
  assert.equal(h1.id, '005a');
  assert.deepEqual(h1.candidates.map((x) => x.id), ['005a', '005b', '005c']);
  const sat = fri.slice(2);
  assert.equal(handoverOwner(sat, byId, w).id, '005b');
  assert.equal(handoverOwner(sat, byId, w).why, 'first weekend handler');
  // Owned earlier today, back in the queue now: nobody's.
  assert.equal(handoverOwner([own('005a', '2026-12-21T16:00:00Z'), q('2026-12-21T17:00:00Z')], byId, w), null);
  // 16-second pass-through is not handling.
  assert.equal(handoverOwner([own('005a', '2026-12-18T18:00:00Z'), own('005b', '2026-12-18T18:00:16Z'), q('2026-12-18T23:00:00Z')], byId, w).id, '005b');
  // External assignment: +1 for New and Returning; New also gives one skip credit; absorbed once.
  const st = { rotation: {}, credits: {}, daily: { date: '2026-12-21', counts: {} } };
  const list = [{ caseId: 'k1', userId: '005b', kind: 'new' }, { caseId: 'k2', userId: '005c', kind: 'returning' }];
  const r1 = absorbExternal(st, list, '2026-12-21');
  assert.deepEqual([r1.ids, r1.state.credits, r1.state.daily.counts], [['k1', 'k2'], { '005b': 1 }, { '005b': 1, '005c': 1 }]);
  assert.deepEqual(absorbExternal(r1.state, list, '2026-12-21').ids, []);
  // k1 moved back to the queue: −1 today and the skip credit is removed; then given to 005c: counted for 005c.
  const { reconcileTracked } = await import('../src/core/engine.js');
  const now = Date.now();
  const r2 = reconcileTracked(r1.state, { k1: '00Gq' }, '2026-12-21', now);
  assert.deepEqual([r2.undone.length, r2.state.credits, r2.state.daily.counts, Object.keys(r2.state.track)], [1, {}, { '005c': 1 }, ['k2']]);
  const r3 = absorbExternal(r2.state, [{ caseId: 'k1', userId: '005c', kind: 'new' }], '2026-12-21');
  assert.deepEqual([r3.state.credits, r3.state.daily.counts], [{ '005c': 1 }, { '005c': 2 }]);
  // Still owned: untouched.
  assert.equal(reconcileTracked(r3.state, { k1: '005c' }, '2026-12-21', now).undone.length, 0);
  // Older than 12 h: no longer watched (dropped, nothing undone).
  const old = reconcileTracked(r3.state, { k1: '00Gq' }, '2026-12-21', now + 13 * 3600e3);
  assert.deepEqual([old.undone.length, old.state.track], [0, {}]);
});

test('decide: unavailable returning owner falls to rotation with next-option alternate', () => {
  const roster = [E('005a', 'primary', { removed: { reason: 'PTO' } }), E('005b'), E('005c')];
  const window = referenceWindow(LA, H('2026-12-21T18:00:00Z'));
  const history = { x: [{ NewValue: '005a', CreatedDate: '2026-12-18T18:00:00Z' }, { NewValue: '00Gq', CreatedDate: '2026-12-19T01:00:00Z' }, { NewValue: '005c', CreatedDate: '2026-12-19T18:00:00Z' }, { NewValue: '00Gq', CreatedDate: '2026-12-20T01:00:00Z' }] };
  const d = decide({ Id: 'x' }, base(roster, { history, window }));
  assert.deepEqual([d.userId, d.kind, d.alt?.userId], ['005b', 'new', '005c']);
  assert.match(d.reason, /Returning owner .* is removed/);
});

test('multi-select regions: blank caught, old geo profiles keep working', async () => {
  const { regionsOf, homeGeo, BLANK } = await import('../src/core/geo.js');
  assert.deepEqual(regionsOf({ geo: 'EMEA' }), ['EMEA']);
  assert.deepEqual(regionsOf({ regions: ['JP'], geo: 'EMEA' }), ['EMEA']);
  assert.equal(homeGeo(['AMER-PST', 'AMER-EST', 'IST']), 'AMER');
  assert.equal(homeGeo(['IST', 'APAC']), 'APAC');
  assert.equal(homeGeo([BLANK]), 'AMER');
});

test('board scope: Routing Log shift wins; 2 h open-to-all for new cases; Preferred Shift after; blank stays; JP never', async () => {
  const { caseInScope, scopeWhy } = await import('../src/core/geo.js');
  const regs = ['AMER-PST', 'AMER-EST'];
  const now = Date.parse('2026-12-30T18:00:00Z');
  const young = '2026-12-30T17:30:00Z';
  const old = '2026-12-30T15:00:00Z';
  const rl = (reason, shift) => ({ Transfer_Reason__c: reason, Preferred_Shift_New_Value__c: shift });
  // Under 2 h: open to all unless a Routing Log entry set a shift.
  assert.ok(caseInScope({ CreatedDate: young, Preferred_Shift__c: 'EMEA' }, regs, now));
  assert.ok(!caseInScope({ CreatedDate: young, _route: rl('GHO', 'EMEA') }, regs, now));
  assert.ok(caseInScope({ CreatedDate: young, _route: rl('Topic Change', 'AMER-EST') }, regs, now));
  assert.match(scopeWhy({ CreatedDate: young }, now), /New Sev 1 · Open To All \(1h 30m left\)/);
  // 2 h and older: Preferred Shift decides whatever GHO__c says; blank stays.
  assert.ok(!caseInScope({ CreatedDate: old, GHO__c: false, Preferred_Shift__c: 'EMEA' }, regs, now));
  assert.ok(caseInScope({ CreatedDate: old, GHO__c: false, Preferred_Shift__c: 'AMER-PST' }, regs, now));
  assert.ok(caseInScope({ CreatedDate: old, Preferred_Shift__c: null, Support_Region__c: 'IST' }, regs, now));
  // Any Transfer Reason with a shift counts.
  assert.ok(!caseInScope({ CreatedDate: old, Preferred_Shift__c: 'AMER-PST', _route: rl('Dispatched', 'APAC') }, regs, now));
  assert.equal(scopeWhy({ CreatedDate: old, _route: rl('Topic Change', 'EMEA') }, now), 'Topic Change → EMEA (Routing Log)');
  // Reopened in the last 2 h: open to all, even when routed elsewhere.
  assert.ok(caseInScope({ CreatedDate: old, _reopenAt: young, _route: rl('GHO', 'EMEA') }, regs, now));
  // JP never, even when new or reopened.
  assert.ok(!caseInScope({ CreatedDate: young, Support_Region__c: 'JP' }, regs, now));
  assert.ok(!caseInScope({ CreatedDate: old, _reopenAt: young, Preferred_Shift__c: 'JP' }, ['JP', ...regs], now));
});

test('backups locked until every Primary had a New case today or is unavailable; then one round robin', async () => {
  const { backupGate } = await import('../src/core/engine.js');
  const roster = normalizeOrder([E('a'), E('b'), E('x', 'backup'), E('y', 'backup')]);
  let state = { rotation: {}, credits: {}, daily: { date: today, counts: {} } };
  const seq = [];
  for (let k = 0; k < 6; k++) { const r = assignNew(state, roster); seq.push(r.d.userId); state = r.state; }
  assert.deepEqual(seq, ['a', 'b', 'x', 'y', 'a', 'b']);
  // An unavailable Primary counts as covered.
  const st2 = { rotation: { primary: { id: 'a', index: 0 }, all: { id: 'a', index: 0 } }, credits: {}, daily: { date: today, counts: {}, got: { a: 1 } } };
  const ctx2 = { ...base(roster, { load: { b: { active: 3 } } }), ...st2 };
  assert.equal(backupGate(ctx2).open, true);
  assert.equal(pickRotation(ctx2).id, 'x');
  // Returning (gho) does not cover; override does.
  const ctx3 = { ...base(roster), ...st2 };
  assert.deepEqual(backupGate(ctx3).uncovered, ['b']);
  // b gets an out-of-turn case while a is suggested (pointer after b).
  const st3 = { ...st2, rotation: { primary: { id: 'b', index: 1 } } };
  const sug = decide({ Id: 'q' }, { ...base(roster), ...st3 });
  assert.equal(sug.userId, 'a');
  const ov = commit(st3, sug, 'b', today, roster);
  assert.equal(ov.rule, 'override');
  assert.equal(backupGate({ ...base(roster), ...ov.state }).open, true);
  // Next day: back to Primaries first, pointer carries over (after b → a).
  const next = { ...state, daily: { date: '2026-12-25', counts: {} } };
  assert.equal(decide({ Id: 'n' }, { ...base(roster), ...next, daily: next.daily }).userId, 'a');
  assert.equal(pickRotation({ ...base(roster), ...next }).phase, 'primary');
});

test('reopened case is assigned like a New case: no returning owner, rotation, override gives a skip', () => {
  const roster = [E('005a'), E('005b')];
  const history = { r: [{ NewValue: '005b', CreatedDate: '2026-12-23T10:00:00Z' }, { NewValue: '00Gq', CreatedDate: '2026-12-23T20:00:00Z' }] };
  const ctx = base(roster, { history });
  assert.equal(decide({ Id: 'r' }, ctx).rule, 'gho');
  const d = decide({ Id: 'r', _reopen: true }, ctx);
  assert.deepEqual([d.userId, d.rule, d.kind], ['005a', 'rotation', 'new']);
  assert.match(d.reason, /^Reopened · /);
  const ov = commit({ rotation: {}, credits: {}, daily: { date: today, counts: {} } }, d, '005b', today, roster);
  assert.deepEqual([ov.rule, ov.state.credits['005b'], ov.state.daily.got['005b']], ['override', 1, 1]);
});

test('skip credits: using one marks that override; undoing another case keeps an owed skip', async () => {
  const { reconcileTracked } = await import('../src/core/engine.js');
  const roster = ['a', 'b', 'c'].map((x) => E(x));
  const now = Date.now();
  const iso = (m) => new Date(now - m * 60000).toISOString();
  let st = { rotation: { primary: { id: 'c', index: 2 } }, credits: { a: 2 }, daily: { date: today, counts: { a: 2 } },
    track: { k1: { u: 'a', c: 1, n: 1, d: today, at: iso(60) }, k2: { u: 'a', c: 1, n: 1, d: today, at: iso(30) } } };
  const d = decide({ Id: 'k3' }, { ...base(roster), ...st });
  assert.equal(d.userId, 'b'); // a skipped once
  st = commit(st, d, 'b', today, roster).state;
  assert.deepEqual([st.credits.a, st.track.k1.c, st.track.k2.c], [1, 0, 1]);
  // k1 (the used one) moves away: the skip still owed for k2 stays.
  const r = reconcileTracked(st, { k1: '00Gq' }, today, now);
  assert.equal(r.state.credits.a, 1);
});

test('returning by shift hours: each engineer checked against their own previous shift; holidays skipped', async () => {
  const { handoverOwner } = await import('../src/core/engine.js');
  const { shiftWindow } = await import('../src/core/shifts.js');
  const T2 = shiftTable();
  const P = E('005p', 'primary', { shift: 'PST' });
  const N = E('005n', 'primary', { shift: 'EST' });
  const byId = rosterMap([P, N]);
  const now = Date.parse('2026-12-30T18:00:00Z'); // Wed 10:00 LA, 13:00 NY
  const w = { ...referenceWindow(LA, now), shifts: T2 };
  const q = (t) => ({ NewValue: '00Gq', CreatedDate: t });
  const own = (id, t) => ({ NewValue: id, CreatedDate: t });
  // P held it Tue 10:00–12:00 LA (in shift): Returning.
  assert.equal(handoverOwner([own('005p', '2026-12-29T18:00:00Z'), q('2026-12-29T20:00:00Z')], byId, w)?.id, '005p');
  // P held it Tue 19:00–21:00 LA (after shift): New.
  assert.equal(handoverOwner([own('005p', '2026-12-30T03:00:00Z'), q('2026-12-30T05:00:00Z')], byId, w), null);
  // N held it Tue 16:00–16:30 NY (in EST shift, after PST-day midnight logic would differ): Returning.
  assert.equal(handoverOwner([own('005n', '2026-12-29T21:00:00Z'), q('2026-12-29T21:30:00Z')], byId, w)?.id, '005n');
  // Monday: weekend holder counts as first weekend handler.
  const mon = Date.parse('2026-12-28T18:00:00Z');
  const wm = { ...referenceWindow(LA, mon), shifts: T2 };
  const h = handoverOwner([own('005p', '2026-12-26T18:00:00Z'), q('2026-12-26T20:00:00Z')], byId, wm);
  assert.deepEqual([h?.id, h?.why], ['005p', 'first weekend handler']);
  // Holiday: Fri 1 Jan off → Monday 4 Jan looks back to Thu 31 Dec.
  const sw = shiftWindow(P, T2, Date.parse('2027-01-04T18:00:00Z'), ['2027-01-01']);
  assert.equal(sw.refDay, '2026-12-31');
  // No shift: calendar-day window.
  const X = E('005x');
  assert.equal(handoverOwner([own('005x', '2026-12-30T03:00:00Z'), q('2026-12-30T05:00:00Z')], rosterMap([X]), w)?.id, '005x');
});

test('reconcileTracked keeps only the last 12 h and drops unbacked skip credits', async () => {
  const { reconcileTracked } = await import('../src/core/engine.js');
  const now = Date.parse('2026-12-29T18:00:00Z');
  const st = {
    credits: { u1: 1, u2: 2 },
    daily: { date: '2026-12-29', counts: { u1: 1, u2: 2 } },
    track: { a: { u: 'u2', c: 1, d: '2026-12-29', at: '2026-12-29T10:00:00Z' }, b: { u: 'u2', c: 1, d: '2026-12-28', at: '2026-12-28T22:12:00Z' } },
  };
  const r = reconcileTracked(st, {}, '2026-12-29', now);
  assert.deepEqual([r.state.credits, r.state.daily.counts, Object.keys(r.state.track)], [{ u2: 1 }, { u2: 1 }, ['a']]);
});

test('chatter: SLA text and post body', async () => {
  const { slaText, chatterBody } = await import('../src/core/chatter.js');
  const now = Date.parse('2026-12-30T10:00:00Z');
  assert.equal(slaText(null, null, now), 'Not Set');
  assert.equal(slaText('Met', '2026-12-30T12:00:00Z', now), 'Met');
  assert.equal(slaText('Violated', null, now), 'Violated');
  assert.equal(slaText('Completed After Violation', '2026-12-30T08:00:00Z', now), 'Completed After Violation');
  assert.equal(slaText('In Progress', null, now), 'In Progress');
  assert.equal(slaText('In Progress', '2026-12-30T12:15:30Z', now), 'In Progress (2h 16m)');
  assert.equal(slaText('In Progress', '2026-12-30T09:30:00Z', now), 'In Progress');
  const b = chatterBody({ caseId: '500x', userId: '005a', managerId: '005m', kind: 'returning', sla: 'Met' });
  const flat = b.body.messageSegments.map((x) => x.text ?? (x.id ? `@${x.id}` : x.type === 'MarkupEnd' ? '\n' : '')).join('');
  assert.equal(flat, 'Hi @005a, A Returning Sev-1 case has been assigned to you. Please prioritise!!!\nSLA : Met\nFYI: @005m\nThanks!!!\n');
  assert.equal(b.visibility, 'InternalUsers');
});

test('sortByName: Primaries A–Z then Backups A–Z', async () => {
  const { sortByName } = await import('../src/core/engine.js');
  const r = [E('c'), E('b', 'backup'), E('a'), E('d', 'backup'), { ...E('e'), name: 'aa' }];
  assert.deepEqual(sortByName(r).map((e) => e.id), ['a', 'e', 'c', 'b', 'd']);
});

test('high backlog skips like Sev-1 capacity; override wins', async () => {
  const { eligibility, addBacklog, backlogText, sortByShift } = await import('../src/core/engine.js');
  const load = addBacklog({ a: { active: 1, total: 1, byStatus: {} } }, [{ OwnerId: 'a', Status: 'Working', c: 10 }, { OwnerId: 'a', Status: 'Need More Info', c: 6 }], ['a']);
  assert.equal(eligibility(E('a'), load, { cap: 3, backlog: 15 }).why, 'high backlog (16/15)');
  assert.equal(eligibility(E('a', 'primary', { backlogOverride: 20 }), load, { cap: 3, backlog: 15 }).ok, true);
  assert.match(eligibility(E('a'), { a: { active: 3 } }, 3).why, /^at Sev-1 capacity/);
  assert.equal(backlogText(load.a.backlog), 'Total 16 · Working 10 · Need More Info 6');
  const { shiftTable } = await import('../src/core/shifts.js');
  const r = sortByShift([E('z', 'primary', { shift: 'PST' }), E('b', 'backup', { shift: 'EST' }), E('y', 'primary', { shift: 'EST' }), E('x', 'primary'), E('w', 'primary', { shift: 'EST' }), E('v', 'primary', { shift: 'APAC-ANZ' })], shiftTable(), Date.parse('2026-12-30T12:00:00Z'));
  assert.deepEqual(r.map((e) => e.id), ['v', 'w', 'y', 'z', 'x', 'b']);
});

test('pointer carries over days; reset (null pointer) starts at top but skip credits still apply', () => {
  const roster = [E('a'), E('b'), E('c'), E('d')];
  const yday = base(roster, { rotation: { primary: { id: 'b', index: 1 }, all: { id: 'b', index: 1 } }, daily: { date: '2026-12-23', counts: {} } });
  assert.equal(pickRotation(yday).id, 'c');
  const reset = base(roster, { rotation: { primary: null, all: null }, credits: { a: 1 } });
  const r = pickRotation(reset);
  assert.equal(r.id, 'b');
  assert.deepEqual(r.consumed, ['a']);
});
