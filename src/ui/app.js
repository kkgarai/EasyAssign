import { setInstance, userInfo, recordUrl, describe, queryAll, idList } from '../core/sf.js';
import * as data from '../core/data.js';
import { postAssignChatter } from '../core/chatter.js';
import * as store from '../core/store.js';
import { regionsOf, homeGeo, regionLabel, BLANK, GEO_MAP, OUT_OF_SCOPE, caseInScope, scopeWhy, caseGeoLabel, isJpCase, isReopenFresh, FRESH_MS } from '../core/geo.js';
import { simulate, decide, commit, normalizeOrder, sortByName, sortByShift, eligibility, capOf, backlogOf, backlogText, sev1Text, BACKLOG_DEFAULT, tierOf, ensureDaily, sortCases, caseKind as kindOf, rosterMap, handoverOwner, absorbExternal, reconcileTracked, TRACK_MS, backupGate } from '../core/engine.js';
import { referenceWindow } from '../core/days.js';
import { shiftTable, shiftState, shiftBlock, fmtMins, CUTOFF_DEFAULT, SHIFT_DEFAULTS } from '../core/shifts.js';
import { rosterRowsFromCsv, googleSheetCsvUrl, toCsv } from '../core/csv.js';

const GEO_TZ = { AMER: 'America/Los_Angeles', EMEA: 'Europe/London', APAC: 'Asia/Kolkata' };
const AUTO_MS = 5 * 60 * 1000;

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const app = {
  settings: null,
  profileName: 'Default',
  profile: null,
  managers: [],
  managersAt: 0,
  taxonomy: [],
  regions: [],
  taxonomyAt: 0,
  me: null,
  board: null,
  busy: false,
  timer: null,
  seen: null, // case Ids on the board after the last scan; null = no baseline yet
  filter: 'all',
};

const THEME_MQ = window.matchMedia('(prefers-color-scheme: dark)');

// Choice: system (follows the OS, default) | light | dark. Old "black" = dark.
const themeChoice = () => { const t = app.settings?.theme; return t === 'black' ? 'dark' : ['light', 'dark'].includes(t) ? t : 'system'; };
function themePref() {
  const t = themeChoice();
  return t === 'system' ? (THEME_MQ.matches ? 'dark' : 'light') : t;
}

function applyTheme() {
  const pref = themePref();
  document.documentElement.dataset.theme = pref;
}

// ---------- helpers ----------

function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = kind;
  t.hidden = false;
  clearTimeout(toast.h);
  toast.h = setTimeout(() => { t.hidden = true; }, kind === 'bad' ? 9000 : 4000);
}

// Day and Returning window follow the roster's shift time zone (most common shift among the roster),
// falling back to the GEO's zone.
function profileTz(p = app.profile) {
  const t = shiftTable(p?.shifts);
  const n = {};
  for (const e of p?.roster || []) { const z = !e.removed && t[e.shift]?.tz; if (z) n[z] = (n[z] || 0) + 1; }
  return Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] || GEO_TZ[p?.geo] || 'UTC';
}

function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: profileTz(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function age(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  const h = Math.floor(ms / 3600000);
  if (h < 1) return `${Math.max(0, Math.floor(ms / 60000))}m`;
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

// Times are stored in UTC; shown in this computer's time zone with the zone name (e.g. "IST").
const TZ_NAME = Intl.DateTimeFormat().resolvedOptions().timeZone;
// dateStyle/timeStyle cannot be combined with timeZoneName (TypeError "Invalid option"), so use fields.
const TIME_FMT = new Intl.DateTimeFormat([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const fmtTime = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : TIME_FMT.format(d);
};
// Log time zone: chosen per user, saved only in this browser (settings.logTz). '' = computer's zone.
const LOG_TZ_CHOICES = [
  ['', `Computer (${TZ_NAME})`], ['UTC', 'UTC'],
  ['America/Los_Angeles', 'AMER-PST · Los Angeles'], ['America/New_York', 'AMER-EST · New York'], ['America/Mexico_City', 'LATAM · Mexico City'],
  ['Europe/London', 'EMEA · London'], ['Asia/Kolkata', 'IST · Kolkata'], ['Australia/Sydney', 'APAC-ANZ · Sydney'],
];
const logTz = () => app.settings?.logTz || TZ_NAME;
const fmtLogTime = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat([], { timeZone: logTz(), year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(d);
};

// Short time in the Log time zone picker (same zone everywhere on the page).
const fmtShort = (iso) => {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return String(iso || '');
  return new Intl.DateTimeFormat([], { timeZone: logTz(), weekday: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(d);
};
const fmtUtc = (iso) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC') : String(iso || '');
};
const byName = (id) => app.profile.roster.find((e) => e.id === id)?.name || id;
const actor = () => app.me?.name || 'unknown';

// Saves the current profile. In shared mode a concurrent save by someone else raises CONFLICT:
// their version is loaded and the user is asked to redo the change, so nothing is overwritten.
async function saveProfile() {
  app.profile.roster = normalizeOrder(app.profile.roster);
  try {
    const meta = await store.saveProfile(app.profileName, app.profile);
    if (meta?.version) app.profile._meta = meta;
    paintStorage();
  } catch (err) {
    if (err?.code !== 'CONFLICT') throw err;
    await reloadProfile();
    throw new Error(`${err.message} Their version is now loaded — please redo your change.`);
  }
}

// Pulls the latest copy of the active profile (shared mode), keeping live user status.
async function reloadProfile() {
  const status = new Map(app.profile.roster.map((e) => [e.id, { inactive: e.inactive, frozen: e.frozen, manager: e.manager, swarmLead: e.swarmLead, shift: e.shift, region: e.region }]));
  app.profile = await store.getProfile(app.profileName);
  for (const e of app.profile.roster) if (status.has(e.id)) Object.assign(e, status.get(e.id));
  if (!app.draft?.dirty) app.draft = null;
  paintStorage();
  if (!$('tab-setup').hidden) renderSetup();
}

// Applies fn(profile) to the latest shared copy and saves; retries when someone saved in between.
async function mutateShared(fn) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await reloadProfile();
    fn(app.profile);
    try {
      await saveProfile();
      return;
    } catch (err) {
      if (attempt === 3 || !/redo your change/.test(err.message)) throw err;
    }
  }
}

// ---------- Setup draft ----------
// Setup edits go to a local draft (chrome.storage.local, one per profile). The Board and Assign keep
// using the saved web copy (app.profile) until Save To Web, so half-done edits never route cases.
// S() is the copy Setup reads and edits: the draft if one exists, else a fresh clone of the web copy.
const SETUP_KEYS = ['geo', 'regions', 'capDefault', 'backlogDefault', 'managerIds', 'taxonomyIds', 'plans', 'roster', 'excluded', 'shifts', 'cutoffMin', 'holidays'];

function S() {
  app.draft ||= { base: app.profile?._meta?.version || 0, profile: structuredClone(app.profile), changes: [], dirty: false };
  return app.draft.profile;
}

// Live fields refreshed from OrgCS on every load; never a Setup change.
const LIVE_FIELDS = ['inactive', 'frozen', 'manager', 'swarmLead', 'shift', 'region', 'title'];
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).filter((kk) => !LIVE_FIELDS.includes(kk) && x[kk] !== undefined && x[kk] !== null && x[kk] !== '').sort().map((kk) => [kk, x[kk]]))
  : x));

// Setup keys where the draft really differs from the saved web copy (empty = nothing to save).
function draftDiff() {
  const d = app.draft;
  if (!d?.profile || !app.profile) return [];
  const keys = SETUP_KEYS.filter((k) => {
    const a = k === 'roster' ? normalizeOrder(d.profile.roster || []) : d.profile[k];
    const b = k === 'roster' ? normalizeOrder(app.profile.roster || []) : app.profile[k];
    return stable(a ?? null) !== stable(b ?? null);
  });
  if (d.resetRotation) keys.push('rotation');
  return keys;
}

// A draft that matches the saved copy (edits undone, or already saved elsewhere) is dropped.
async function dropEmptyDraft() {
  if (!app.draft || draftDiff().length) return false;
  app.draft = null;
  await store.clearDraft(app.profileName);
  return true;
}

async function saveDraft() {
  const d = app.draft || (S(), app.draft);
  d.profile.roster = normalizeOrder(d.profile.roster);
  d.dirty = true;
  d.at = new Date().toISOString();
  const { dirty, ...rest } = d;
  await store.saveDraft(app.profileName, rest);
  paintStorage();
}

async function editDraft(fn) {
  fn(S());
  await saveDraft();
}

// Queued with the draft and sent to the Log on Save To Web (with the time the change was made).
async function logDraft(action, entry, detail = '') {
  S();
  app.draft.changes.push({ kind: 'roster', action, userId: entry?.id, user: entry?.name, detail, by: actor(), profile: app.profileName, at: new Date().toISOString() });
  await saveDraft();
}

async function saveToWeb() {
  const d = app.draft;
  if (!d?.dirty) return;
  if (await dropEmptyDraft()) { paintStorage(); toast('Nothing to save: Setup already matches the saved version.', 'ok'); return; }
  let meta;
  let latest;
  for (let attempt = 0; attempt < 4; attempt++) {
    latest = await store.getProfile(app.profileName);
    const v = latest._meta.version;
    if (attempt === 0 && v !== d.base && !confirm(`${latest._meta.by || 'Someone'} saved this profile at ${fmtTime(latest._meta.at)} after you started editing.\n\nSave To Web replaces Scope, Managers and Roster with your version. Rotation, skip credits and today's counts from the web are kept.\n\nContinue?`)) return;
    const next = { ...latest, state: latest.state };
    for (const k of SETUP_KEYS) next[k] = structuredClone(d.profile[k]);
    // Reset moves only the pointer back to the top; skip credits, tracked cases and today's counts stay.
    if (d.resetRotation) next.state = { ...latest.state, rotation: { primary: null, all: null } };
    next.roster = normalizeOrder(next.roster || []);
    try {
      meta = await store.saveProfile(app.profileName, next);
      latest = next;
      break;
    } catch (err) {
      if (err?.code !== 'CONFLICT' || attempt === 3) throw err;
    }
  }
  latest._meta = meta;
  if (meta.rosterId) latest.rosterId = meta.rosterId;
  app.profile = latest;
  const n = d.changes.length;
  await store.appendLogs([...d.changes, { kind: 'profile', action: 'save', detail: `${n} change(s) saved to web`, by: actor(), profile: app.profileName }]);
  app.draft = null;
  await store.clearDraft(app.profileName);
  // Keep the current board on screen; the refresh below replaces it with the new scope.
  if (app.board) app.board.stale = true;
  app.seen = null; // scope changed: the next refresh sets a new baseline instead of alerting
  paintStorage();
  if (!$('tab-setup').hidden) renderSetup(); else renderBoard();
  toast(`Saved to web. Everyone now sees your changes.`, 'ok');
  if (app.profile.roster.length && app.profile.taxonomyIds.length) guard(() => refreshBoard({ quiet: true }), 'Refresh');
}

async function discardDraft() {
  if (!app.draft?.dirty) return;
  if (!confirm(`Discard ${app.draft.changes.length || 'your'} unsaved Setup change(s)? The saved web version is reloaded.`)) return;
  await store.clearDraft(app.profileName);
  app.draft = null;
  paintStorage();
  if (!$('tab-setup').hidden) renderSetup(); else renderBoard();
  toast('Unsaved changes discarded.', 'ok');
}

function paintStorage() {
  const b = $('storageBadge');
  if (!b) return;
  const m = app.profile?._meta;
  const id = m?.rosterId || app.profile?.rosterId || '';
  const diff = app.draft?.dirty ? draftDiff() : [];
  if (app.draft?.dirty && !diff.length) dropEmptyDraft().then((gone) => gone && paintStorage());
  const dirty = diff.length > 0;
  $('saveWeb').hidden = !dirty;
  $('discardDraft').hidden = !dirty;
  if ($('setupCheck') && !$('tab-setup').hidden) paintSetupCheck();
  if ($('draftNote')) $('draftNote').hidden = !dirty;
  if (dirty) {
    const LABELS = { geo: 'GEO', regions: 'GEO', capDefault: 'Max Sev-1 Capacity', backlogDefault: 'Max Backlog', managerIds: 'Managers', taxonomyIds: 'Product & Topic', plans: 'Success Plans', roster: 'Roster', excluded: 'Roster', shifts: 'Shift Hours', cutoffMin: 'Shift Cut-Off', holidays: 'Holidays', rotation: 'Rotation Reset' };
    const parts = [...new Set(diff.map((k) => LABELS[k] || k))];
    b.className = 'tag cap';
    b.textContent = `${id ? `${id} · ` : ''}Unsaved (${parts.length})`;
    b.title = `Not saved yet: ${parts.join(', ')}.\nThese Setup changes are on this computer only. Click Save To Web to share them; until then the Board uses the saved version.`;
  } else {
    b.className = 'tag next';
    b.textContent = m?.version ? `${id ? `${id} · ` : ''}Saved` : 'Not Saved Yet';
    b.title = m?.by ? `Saved to the shared Google Sheet (version ${m.version})\nLast saved by ${m.by} · ${fmtTime(m.at)}` : 'This profile is not in the shared Google Sheet yet. Make a change in Setup and click Save To Web.';
  }
}

async function guard(fn, label) {
  try {
    return await fn();
  } catch (e) {
    console.error(label, e);
    toast(`${label ? `${label}: ` : ''}${e.message || e}`, 'bad');
    return undefined;
  }
}

async function logRoster(action, entry, detail = '') {
  await store.appendLog('roster', { action, userId: entry?.id, user: entry?.name, detail, by: actor(), profile: app.profileName });
}

// ---------- tabs / profiles ----------

function showTab(name) {
  document.querySelectorAll('.tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === name);
    b.setAttribute('aria-selected', String(b.dataset.tab === name));
  });
  for (const t of ['board', 'setup', 'log']) $(`tab-${t}`).hidden = t !== name;
  if (name === 'log') renderLog();
  if (name === 'setup') renderSetup();
  if (name === 'board') {
    try { renderBoard(); } catch (err) { console.error('Board', err); toast(`Board: ${err.message || err}`, 'bad'); }
    // Empty board (first open, profile switch, after Save To Web) loads itself; no Refresh click needed.
    const ready = app.profile?.roster.length && app.profile?.taxonomyIds.length;
    if (ready && (!app.board || app.board.stale || app.refreshQueued)) guard(() => refreshBoard({ quiet: true }), 'Refresh');
  }
}

async function renderProfiles() {
  const profiles = await store.getProfiles();
  const sel = $('profileSelect');
  sel.innerHTML = Object.keys(profiles).sort().map((n) => `<option ${n === app.profileName ? 'selected' : ''}>${esc(n)}</option>`).join('');
}

async function loadProfile(name) {
  app.profileName = name;
  app.profile = await store.getProfile(name);
  const d = await store.getDraft(name);
  app.draft = d ? { changes: [], ...d, dirty: true } : null;
  app.settings.activeProfile = name;
  await store.saveSettings(app.settings);
  app.board = null;
  app.seen = null;
  await renderProfiles();
  paintStorage();
}

// ---------- setup ----------

async function loadManagers(force = false) {
  const r = await store.cached('managers:v2', data.fetchManagers, { force });
  app.managers = r.data;
  app.managersAt = r.at;
}

async function loadRegions(force = false) {
  const r = await store.cached('regions', data.fetchRegions, { force });
  app.regions = r.data;
}

// Geo picker: every OrgCS region value + (Blank). Values are grouped under their geo for reading.
function renderGeoFilter() {
  const sel = new Set(regionsOf(S()));
  const vals = [...new Set([...app.regions, ...sel])].filter((v) => v !== BLANK && !OUT_OF_SCOPE.has(v));
  const order = ['AMER', 'EMEA', 'APAC'];
  const geoOf = (v) => order.find((g) => GEO_MAP[g].includes(v)) || 'Other';
  const groups = [...order, 'Other'].map((g) => [g, vals.filter((v) => geoOf(v) === g).sort()]).filter(([, vs]) => vs.length);
  const box = (v, label = v) => `<label><input type="checkbox" value="${esc(v)}" ${sel.has(v) ? 'checked' : ''}> ${esc(label)}</label>`;
  $('geoList').innerHTML = groups.map(([g, vs]) => `<div class="menu-group">${esc(g)}</div>${vs.map((v) => box(v)).join('')}`).join('')
    || '<p class="muted small">Loading shifts from OrgCS…</p>';
  const list = [...sel];
  $('geoSummary').textContent = regionLabel(list);
  $('geoSummary').title = `Cases sent to: ${list.join(', ')} (Routing Log shift, else Preferred Shift).\nNo shift, created in the last 2 h, or reopened in the last 2 h: every GEO.\nReturning follows each engineer's own shift.`;
}

async function loadTaxonomy(force = false) {
  const r = await store.cached('taxonomy', data.fetchTaxonomy, { force });
  app.taxonomy = r.data;
  app.taxonomyAt = r.at;
}

function renderPicklist({ list, selected, filter, box, chips, meta, at, label }) {
  const f = filter.trim().toLowerCase();
  const sel = new Set(selected);
  const matches = list.filter((x) => !f || `${x.Name || ''} ${x.sub || ''}`.toLowerCase().includes(f));
  const scroll = box.scrollTop;
  box.innerHTML = matches.map((x) => `<label><input type="checkbox" value="${esc(x.Id)}" ${sel.has(x.Id) ? 'checked' : ''}> ${esc(x.Name)}${x.sub ? ` <span class="muted small">${esc(x.sub)}</span>` : ''}</label>`).join('')
    || '<p class="muted small" style="padding:6px">No matches.</p>';
  box.scrollTop = scroll;
  // Selected ids no longer in the list (inactive manager, deactivated Product & Topic) stay visible
  // so they can be removed; otherwise they would silently stay in the scope.
  const known = new Set(list.map((x) => x.Id));
  chips.innerHTML = list.filter((x) => sel.has(x.Id)).map((x) => `<span class="chip" data-id="${esc(x.Id)}" title="Click to remove">${esc(x.Name)}</span>`).join('')
    + [...sel].filter((id) => !known.has(id)).map((id) => `<span class="chip missing" data-id="${esc(id)}" title="No longer active in OrgCS. Click to remove">${esc(id)} (Not Found)</span>`).join('');
  meta.textContent = `${sel.size} selected · ${list.length} ${label}${at ? ` · updated ${new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short' })}` : ''}`;
}

function renderManagers() {
  renderPicklist({
    list: app.managers.map((m) => ({ ...m, sub: m.teamSize ? `${m.teamSize} engineers` : '' })),
    selected: S().managerIds,
    filter: $('mgrSearch').value,
    box: $('mgrList'),
    chips: $('mgrChips'),
    meta: $('mgrMeta'),
    at: app.managersAt,
    label: 'active managers',
  });
}

function renderTaxonomy() {
  renderPicklist({
    list: app.taxonomy.map((t) => ({ ...t, sub: [t.Skill_Queue_Name__c].filter(Boolean).join(' ') })),
    selected: S().taxonomyIds,
    filter: $('taxSearch').value,
    box: $('taxList'),
    chips: $('taxChips'),
    meta: $('taxMeta'),
    at: app.taxonomyAt,
    label: 'active Product & Topics',
  });
}

function statusTags(e, load) {
  // Board passes load and shows the saved web copy; Setup shows the draft.
  const P = load ? app.profile : S();
  const tags = [];
  if (e.inactive) tags.push('<span class="tag off">Inactive</span>');
  if (e.frozen) tags.push('<span class="tag off">Frozen</span>');
  if (e.removed) tags.push(`<span class="tag off" title="${esc(`${e.removed.by} · ${fmtTime(e.removed.at)}`)}">Removed: ${esc(e.removed.reason)}</span>`);
  if (tierOf(e) === 'backup') tags.push('<span class="tag backup">Backup</span>');
  const so = shiftOpts(P);
  const st = shiftState(e, so.now, so.shifts);
  if (st.known) {
    const sb = shiftBlock(e, so);
    if (sb?.code === 'off') tags.push(`<span class="tag off" title="${esc(`${st.label}, ${st.tz}. Starts in ${fmtMins(st.startsIn)}`)}">Off Shift</span>`);
    else if (sb?.code === 'ending') tags.push(`<span class="tag cap" title="${esc(`${st.label}, ${st.tz}. No new cases in the last ${so.cutoffMin} min`)}">Ends In ${esc(fmtMins(st.minsLeft))}</span>`);
  }
  const L = load || app.board?.load;
  if (L) {
    const el = eligibility(e, L, limits(load ? P : app.profile));
    const PP = load ? P : app.profile;
    if (!el.ok && el.why.startsWith('at Sev-1 capacity')) tags.push(`<span class="tag cap" title="${esc(sev1Text(L[e.id], capOf(e, PP.capDefault)))}">At Sev-1 Capacity</span>`);
    if (!el.ok && el.why.startsWith('high backlog')) tags.push(`<span class="tag cap" title="${esc(`All open cases (any severity) vs Max Backlog ${backlogOf(e, PP.backlogDefault)}: ${backlogText(L[e.id]?.backlog)}`)}">High Backlog</span>`);
  }
  if (e.id === app.nextUp) tags.push('<span class="tag next">Next Up</span>');
  const cr = app.profile.state.credits?.[e.id];
  if (cr) {
    const mine = Object.values(app.profile.state.track || {}).filter((t) => t.u === e.id && t.c === 1).map((t) => Date.parse(t.at) + TRACK_MS).sort((a, b) => a - b);
    const exp = mine[0] ? ` · expires ${fmtShort(new Date(mine[0]).toISOString())}` : '';
    tags.push(`<span class="tag credit" title="Received ${cr} out-of-turn case(s) in the last 12 h; skipped once per case in rotation${exp}">Skip ×${cr}</span>`);
  }
  return tags.join('') || '<span class="tag next">Eligible</span>';
}

function renderRoster(flashId = null) {
  const r = S().roster;
  const sel = (app.sel ||= new Set());
  for (const id of [...sel]) if (!r.some((e) => e.id === id)) sel.delete(id);
  $('rosterRows').innerHTML = r.map((e, i) => `
    <tr draggable="true" data-id="${esc(e.id)}" class="${sel.has(e.id) ? 'selected' : ''}">
      <td class="chk"><input type="checkbox" data-act="sel" ${sel.has(e.id) ? 'checked' : ''}></td>
      <td><span class="handle">☰</span> ${i + 1}</td>
      <td>${esc(e.name)}<div class="muted small">${esc(e.email || '')}</div></td>
      <td>${esc(e.managerName || '')}</td>
      <td>${esc([e.region, e.shift].filter(Boolean).join(' / '))}</td>
      <td><select data-act="role"><option value="primary" ${tierOf(e) === 'primary' ? 'selected' : ''}>Primary</option><option value="backup" ${tierOf(e) === 'backup' ? 'selected' : ''}>Backup</option></select></td>
      <td><input data-act="cap" type="number" min="1" max="50" style="width:64px" value="${esc(e.capOverride ?? '')}" placeholder="${esc(S().capDefault)}"></td>
      <td><input data-act="backlog" type="number" min="1" max="200" style="width:64px" value="${esc(e.backlogOverride ?? '')}" placeholder="${esc(backlogOf(null, S().backlogDefault))}"></td>
      <td>${statusTags(e)}</td>
      <td class="act-cell">${e.removed ? '<button class="ghost" data-act="restore">Add Back</button>' : '<button class="ghost danger" data-act="remove">Remove</button>'}</td>
    </tr>`).join('') || '<tr><td colspan="10" class="muted">Roster is empty. Add managers\' engineers or import a sheet.</td></tr>';
  if (flashId) {
    const tr = [...$('rosterRows').rows].find((x) => x.dataset.id === flashId);
    if (tr) { tr.classList.add('flash'); tr.scrollIntoView({ block: 'nearest' }); }
  }
  paintSelection();
  const live = r.filter((e) => !e.removed && !e.inactive && !e.frozen);
  $('rosterMeta').textContent = `${r.length} on roster · ${live.filter((e) => tierOf(e) === 'primary').length} primary / ${live.filter((e) => tierOf(e) === 'backup').length} backup available`;
  const ex = S().excluded || [];
  $('excludedCount').textContent = ex.length;
  $('excludedList').innerHTML = ex.map((x) => `<li>${esc(x.name)} — ${esc(x.why)}</li>`).join('');
}

// Ready check at the top of Setup.
function paintSetupCheck() {
  const p = S();
  const ok = (b, label) => `<span class="${b ? 'ok' : 'no'}">${b ? '✓' : '✗'} ${esc(label)}</span>`;
  const dirty = app.draft?.dirty && draftDiff().length;
  $('setupCheck').innerHTML = [
    ok(regionsOf(p).length, `GEO: ${regionLabel(regionsOf(p))}`),
    ok(p.taxonomyIds?.length, `Product & Topic (${p.taxonomyIds?.length || 0})`),
    ok(p.roster?.filter((e) => !e.removed).length, `Roster (${p.roster?.filter((e) => !e.removed).length || 0} active)`),
    ok(!dirty, dirty ? 'Unsaved: click Save To Web' : 'Saved To Web'),
  ].join('');
}

async function renderSetup() {
  paintSetupCheck();
  renderGeoFilter();
  guard(async () => { if (!app.regions.length) { await loadRegions(); renderGeoFilter(); } }, 'GEO');
  $('capDefault').value = S().capDefault;
  $('backlogDefault').value = backlogOf(null, S().backlogDefault);
  renderPlanFilter();
  renderRoster();
  await Promise.all([
    guard(async () => { if (!app.managers.length) await loadManagers(); renderManagers(); }, 'Managers'),
    guard(async () => { if (!app.taxonomy.length) await loadTaxonomy(); renderTaxonomy(); }, 'Product & Topic'),
  ]);
}

async function applyLiveStatus(entries) {
  const status = await data.fetchUserStatus(entries.map((e) => e.id));
  for (const e of entries) Object.assign(e, status[e.id] || { inactive: true, frozen: false, manager: false, swarmLead: false });
}

const excludedRole = (e) => (e.manager ? 'manager' : e.swarmLead ? 'swarm lead' : null);

function paintSelection() {
  const r = S().roster;
  const sel = app.sel || new Set();
  const picked = r.filter((e) => sel.has(e.id));
  const n = picked.length;
  const canRemove = picked.filter((e) => !e.removed).length;
  const canRestore = picked.filter((e) => e.removed).length;
  $('selMeta').hidden = !n;
  $('selMeta').textContent = `${n} selected`;
  $('bulkRemove').hidden = !canRemove;
  $('bulkRemove').textContent = `Remove Selected (${canRemove})`;
  $('bulkRestore').hidden = !canRestore;
  $('bulkRestore').textContent = `Add Back Selected (${canRestore})`;
  $('bulkClear').hidden = !n;
  const all = $('selAll');
  all.checked = !!r.length && n === r.length;
  all.indeterminate = n > 0 && n < r.length;
}

// Remove / Add Back is availability, not Setup: it is saved to the shared copy at once (so the
// Board and other managers update right away) and mirrored into any open draft.
async function setRemoved(ids, removed) {
  const apply = (prof) => { for (const x of prof.roster) if (ids.has(x.id) && (!removed || !x.removed)) x.removed = removed ? { ...removed } : null; };
  await mutateShared(apply);
  // Our own save must not look like someone else's edit when the draft is later saved.
  if (app.draft) { apply(app.draft.profile); app.draft.base = app.profile._meta?.version || app.draft.base; await saveDraft(); await dropEmptyDraft(); }
  paintStorage();
  if (app.board) renderBoard();
}

// Remove popup: reason dropdown + free-text box. A reason or text is required.
// Accepts one engineer or several; all get the same reason.
function openRemove(target) {
  const list = Array.isArray(target) ? target : [target];
  const dlg = $('removeDlg');
  $('removeName').textContent = list.length === 1 ? list[0].name : `${list.length} engineers`;
  $('removeList').hidden = list.length === 1;
  $('removeList').innerHTML = list.length === 1 ? '' : list.map((e) => `<li>${esc(e.name)}</li>`).join('');
  $('removeOk').textContent = list.length === 1 ? 'Remove' : `Remove ${list.length}`;
  $('removeReason').value = '';
  $('removeText').value = '';
  $('removeErr').hidden = true;
  $('removeOk').disabled = false;
  dlg.dataset.ids = JSON.stringify(list.map((e) => e.id));
  dlg.showModal();
  $('removeReason').focus();
}

function bindRemoveDialog() {
  const dlg = $('removeDlg');
  $('removeCancel').onclick = () => dlg.close();
  dlg.addEventListener('click', (ev) => { if (ev.target === dlg) dlg.close(); });
  $('removeForm').onsubmit = (ev) => {
    ev.preventDefault();
    const r = $('removeReason').value;
    const t = $('removeText').value.trim();
    if (!r && !t) { $('removeErr').hidden = false; $('removeReason').focus(); return; }
    const reason = r && t ? `${r}: ${t}` : (r || t);
    const ids = new Set(JSON.parse(dlg.dataset.ids || '[]'));
    const list = S().roster.filter((x) => ids.has(x.id));
    if (!list.length) { dlg.close(); return; }
    $('removeOk').disabled = true;
    guard(async () => {
      // High Backlog: the log records each engineer's live backlog (all open cases, any severity) by Status.
      const backlog = r === 'High Backlog' ? await data.fetchBacklog([...ids]) : null;
      const removed = { reason, by: actor(), at: new Date().toISOString() };
      await setRemoved(ids, removed);
      for (const e of list) {
        const detail = list.length > 1 ? `${reason} (bulk ×${list.length})` : reason;
        await logRoster('remove', e, backlog ? `${detail} · Backlog: ${backlogText(backlog[e.id])}` : detail);
      }
      for (const id of ids) app.sel?.delete(id);
      dlg.close();
      renderRoster();
      toast(list.length === 1 ? `${list[0].name} removed: ${reason}` : `${list.length} engineers removed: ${reason}`, 'ok');
    }, 'Remove').finally(() => { $('removeOk').disabled = false; });
  };
}

// Managers and swarm leads never stay on a roster: drop any found (e.g. promoted since the roster was built).
function applyDrop(p, mgrs) {
  const ids = new Set(mgrs.map((m) => m.id));
  p.roster = p.roster.filter((e) => !ids.has(e.id));
  const ex = (p.excluded || []).filter((x) => !ids.has(x.id));
  p.excluded = [...ex, ...mgrs.map((m) => ({ id: m.id, name: m.name, why: excludedRole(m) }))];
}

// Setup (Re-check Status): change the draft.
async function dropManagers() {
  const mgrs = S().roster.filter((e) => excludedRole(e));
  if (!mgrs.length) return 0;
  applyDrop(S(), mgrs);
  for (const m of mgrs) await logDraft('remove', m, `auto: ${excludedRole(m)}`);
  return mgrs.length;
}

// Board refresh: change the saved web copy at once (and any open draft, so Save To Web cannot add them back).
async function dropManagersWeb() {
  const mgrs = app.profile.roster.filter((e) => excludedRole(e));
  if (!mgrs.length) return 0;
  await mutateShared((prof) => applyDrop(prof, mgrs));
  for (const m of mgrs) await logRoster('remove', m, `auto: ${excludedRole(m)}`);
  if (app.draft?.dirty) { applyDrop(app.draft.profile, mgrs); await saveDraft(); }
  return mgrs.length;
}

function userToEntry(u, role = 'primary') {
  return {
    id: u.Id, name: u.Name, email: (u.Email || '').toLowerCase(), managerId: u.ManagerId, managerName: u.Manager?.Name || '',
    region: u.Support_Region__c || '', shift: u.Engineer_Shift__c || '', tz: u.TimeZoneSidKey || '', role, removed: null,
  };
}

async function addEntries(candidates, source, replace = false) {
  await applyLiveStatus(candidates);
  const excluded = [];
  const keep = [];
  for (const c of candidates) {
    if (excludedRole(c)) excluded.push({ id: c.id, name: c.name, why: excludedRole(c) });
    else if (c.inactive || c.frozen) excluded.push({ id: c.id, name: c.name, why: c.inactive ? 'inactive' : 'frozen' });
    else keep.push(c);
  }
  const roster = replace ? [] : [...S().roster];
  const fresh = !roster.length;
  const have = new Set(roster.map((e) => e.id));
  let added = 0;
  for (const c of keep) {
    if (have.has(c.id)) continue;
    roster.push(c);
    have.add(c.id);
    added++;
    await logDraft('add', c, source);
  }
  // A new roster (empty before, or replaced) starts sorted by shift; additions to an existing one go to the end.
  S().roster = fresh ? sortByShift(roster, shiftTable(S().shifts)) : normalizeOrder(roster);
  const exIds = new Set(excluded.map((x) => x.id));
  S().excluded = [...(replace ? [] : (S().excluded || []).filter((x) => !exIds.has(x.id) && !have.has(x.id))), ...excluded];
  await saveDraft();
  renderRoster();
  return { added, excluded: excluded.length };
}

async function buildFromManagers() {
  const ids = S().managerIds;
  if (!ids.length) return toast('Select at least one manager.');
  // Always live: a cached team would miss new joiners and people who moved teams.
  const team = await data.fetchTeams(ids);
  const r = await addEntries(team.map((u) => userToEntry(u)), 'manager');
  toast(`Added ${r.added} engineer(s). Excluded ${r.excluded} (managers, swarm leads, inactive or frozen).`, 'ok');
}

async function importSheet(text) {
  const rows = rosterRowsFromCsv(text);
  if (!rows.length) throw new Error('No rows found in sheet.');
  const users = await data.findUsers({ emails: rows.filter((r) => r.email).map((r) => r.email), names: rows.filter((r) => !r.email).map((r) => r.name) });
  const byEmail = new Map(users.map((u) => [(u.Email || '').toLowerCase(), u]));
  const byNm = new Map();
  for (const u of users) {
    const k = u.Name.toLowerCase();
    if (!byNm.has(k)) byNm.set(k, []);
    byNm.get(k).push(u);
  }
  const entries = [];
  const unmatched = [];
  for (const r of rows) {
    let u = r.email ? byEmail.get(r.email) : null;
    if (!u && r.name) {
      const hits = (byNm.get(r.name.toLowerCase()) || []).filter((x) => x.IsActive);
      if (hits.length === 1) u = hits[0];
      else if (hits.length > 1) { unmatched.push(`${r.name} (ambiguous: ${hits.length} users)`); continue; }
    }
    if (!u) { unmatched.push(r.email || r.name); continue; }
    entries.push(userToEntry(u, r.role));
  }
  const res = await addEntries(entries, 'sheet', $('sheetReplace').checked);
  $('sheetResult').innerHTML = `Added ${res.added}. Excluded ${res.excluded} (managers, swarm leads, inactive or frozen).${unmatched.length ? `<br><span style="color:var(--bad)">Not matched (${unmatched.length}): ${esc(unmatched.join(', '))}</span>` : ''}`;
}

// ---------- profile management ----------

async function renderProfileRows() {
  const profiles = await store.getProfiles();
  const names = Object.keys(profiles).sort();
  $('profileRows').innerHTML = names.map((n) => {
    const p = profiles[n];
    const cur = n === app.profileName;
    return `<tr data-name="${esc(n)}"${cur ? ' class="selected"' : ''}>
      <td class="pid">${p.id ? `<code>${esc(p.id)}</code>` : '<span class="muted small" title="Assigned on the next Save To Web after the Apps Script is redeployed">Pending</span>'}</td>
      <td class="pname"><strong>${esc(n)}</strong>${cur ? ' <span class="tag next">Open</span>' : ''}</td>
      <td class="psaved small">${p.at ? `${esc(fmtTime(p.at))}<div class="muted">${esc(p.by || '')}</div>` : '<span class="muted">Not Saved Yet</span>'}</td>
      <td class="pact"><div class="row-actions">
        ${cur ? '' : '<button type="button" class="ghost small-btn" data-pact="open">Open</button>'}
        <button type="button" class="ghost small-btn" data-pact="rename">Rename</button>
        <button type="button" class="ghost small-btn" data-pact="dup">Duplicate</button>
        <button type="button" class="ghost small-btn danger" data-pact="delete">Delete</button>
      </div></td>
    </tr>`;
  }).join('');
}

function askName(msg, def) {
  const n = prompt(msg, def)?.trim();
  if (!n) return null;
  if (n.length > 60) throw new Error('Name too long (max 60 characters).');
  return n;
}

async function profileExists(name) {
  return Object.prototype.hasOwnProperty.call(await store.getProfiles(), name);
}

function bindProfileDialog() {
  const dlg = $('profileDlg');
  $('profileManage').onclick = () => guard(async () => { await renderProfileRows(); dlg.showModal(); }, 'Profiles');
  $('profileClose').onclick = () => dlg.close();
  dlg.addEventListener('click', (ev) => { if (ev.target === dlg) dlg.close(); });

  const afterChange = async (openName) => {
    if (openName) await loadProfile(openName);
    else await renderProfiles();
    await renderProfileRows();
    if (!$('tab-setup').hidden) renderSetup(); else renderBoard();
  };

  $('profileCreate').onclick = () => guard(async () => {
    const name = askName('Name for the new blank profile:', '');
    if (!name) return;
    if (await profileExists(name)) throw new Error(`A profile named "${name}" already exists.`);
    await store.saveProfile(name, store.newProfile());
    await afterChange(name);
    toast(`Created "${name}".`, 'ok');
  }, 'New profile');

  $('profileSaveAs').onclick = () => guard(async () => {
    const name = askName('Save the open profile as:', `${app.profileName} copy`);
    if (!name) return;
    if (await profileExists(name)) throw new Error(`A profile named "${name}" already exists.`);
    const copy = structuredClone(S());
    delete copy.rosterId;
    await store.saveProfile(name, copy);
    await afterChange(name);
    toast(`Saved as "${name}".`, 'ok');
  }, 'Save as');

  $('profileRows').onclick = (ev) => guard(async () => {
    const act = ev.target.closest('button[data-pact]')?.dataset.pact;
    const name = ev.target.closest('tr')?.dataset.name;
    if (!act || !name) return;
    if (act === 'open') {
      await afterChange(name);
      dlg.close();
      showTab('board');
      return;
    }
    if (act === 'rename') {
      const to = askName(`Rename "${name}" to:`, name);
      if (!to || to === name) return;
      if (await profileExists(to)) throw new Error(`A profile named "${to}" already exists.`);
      await store.renameProfile(name, to);
      await store.appendLog('profile', { action: 'rename', detail: `${name} → ${to}`, by: actor(), profile: to });
      await afterChange(name === app.profileName ? to : null);
      toast(`Renamed to "${to}".`, 'ok');
      return;
    }
    if (act === 'dup') {
      const to = askName(`Duplicate "${name}" as:`, `${name} copy`);
      if (!to) return;
      if (await profileExists(to)) throw new Error(`A profile named "${to}" already exists.`);
      const copy = await store.getProfile(name);
      delete copy.rosterId;
      await store.saveProfile(to, copy);
      await afterChange(null);
      toast(`Duplicated as "${to}".`, 'ok');
      return;
    }
    if (act === 'delete') {
      if (!confirm(`Delete profile "${name}" for everyone? Its roster and rotation are removed from the shared store. The log is kept.`)) return;
      await store.deleteProfile(name);
      await store.appendLog('profile', { action: 'delete', detail: name, by: actor(), profile: name });
      let open = null;
      if (name === app.profileName) open = Object.keys(await store.getProfiles()).sort()[0] || 'Default';
      await afterChange(open);
      toast(`Deleted "${name}".`, 'ok');
    }
  }, 'Profiles');
}

// ---------- shift hours ----------

function renderShiftRows() {
  const t = shiftTable(S().shifts);
  const now = new Date();
  $('cutoffMin').value = S().cutoffMin ?? CUTOFF_DEFAULT;
  $('holidayList').value = (S().holidays || []).join(', ');
  $('shiftRows').innerHTML = Object.entries(t).map(([k, v]) => {
    const n = S().roster.filter((e) => e.shift === k).length;
    const local = new Intl.DateTimeFormat('en-GB', { timeZone: v.tz, hour: '2-digit', minute: '2-digit', weekday: 'short' }).format(now);
    return `<tr data-k="${esc(k)}">
      <td><strong>${esc(v.label)}</strong><div class="muted small">${n} on roster</div></td>
      <td><input data-f="tz" value="${esc(v.tz)}" list="tzList"></td>
      <td><input data-f="start" type="time" value="${esc(v.start)}"></td>
      <td><input data-f="end" type="time" value="${esc(v.end)}"></td>
      <td class="small muted">${esc(local)}</td>
    </tr>`;
  }).join('');
}

function bindShiftDialog() {
  const dlg = $('shiftDlg');
  $('openShifts').onclick = () => { renderShiftRows(); dlg.showModal(); };
  $('shiftClose').onclick = () => dlg.close();
  dlg.addEventListener('click', (ev) => { if (ev.target === dlg) dlg.close(); });
  $('shiftReset').onclick = () => guard(async () => {
    S().shifts = {};
    S().cutoffMin = CUTOFF_DEFAULT;
    await logDraft('shifts', null, 'reset to defaults');
    renderShiftRows();
    renderRoster();
  }, 'Shift Hours');
  $('cutoffMin').onchange = () => guard(async () => {
    const v = Math.max(0, Math.min(240, Math.round(Number($('cutoffMin').value) || 0)));
    S().cutoffMin = v;
    $('cutoffMin').value = v;
    await logDraft('shifts', null, `cut-off ${v} min`);
    renderRoster();
  }, 'Shift Hours');
  $('holidayList').onchange = () => guard(async () => {
    const raw = $('holidayList').value.split(/[\s,;]+/).filter(Boolean);
    const bad = raw.filter((x) => !/^\d{4}-\d{2}-\d{2}$/.test(x) || Number.isNaN(Date.parse(x)));
    if (bad.length) { $('holidayList').value = (S().holidays || []).join(', '); throw new Error(`Use YYYY-MM-DD: ${bad.join(', ')}`); }
    S().holidays = [...new Set(raw)].sort();
    $('holidayList').value = S().holidays.join(', ');
    await logDraft('shifts', null, `holidays: ${S().holidays.join(', ') || 'none'}`);
  }, 'Holidays');
  $('shiftRows').onchange = (ev) => guard(async () => {
    const k = ev.target.closest('tr')?.dataset.k;
    const f = ev.target.dataset.f;
    if (!k || !f) return;
    let v = ev.target.value.trim();
    if (f === 'tz') {
      try { new Intl.DateTimeFormat('en-US', { timeZone: v }); } catch { ev.target.value = shiftTable(S().shifts)[k].tz; throw new Error(`Unknown time zone "${v}".`); }
    } else if (!/^\d{2}:\d{2}$/.test(v)) return;
    S().shifts = { ...(S().shifts || {}) };
    S().shifts[k] = { ...(S().shifts[k] || {}), [f]: v };
    if (S().shifts[k][f] === SHIFT_DEFAULTS[k][f]) delete S().shifts[k][f];
    await logDraft('shifts', null, `${SHIFT_DEFAULTS[k].label} ${f} = ${v}`);
    renderShiftRows();
    renderRoster();
  }, 'Shift Hours');
}

function bindSetup() {
  bindRemoveDialog();
  bindAssignErrDialog();
  bindShiftDialog();
  $('sortRoster').onclick = async () => {
    if (!S().roster.length) return toast('The roster is empty.');
    if (!confirm('Re-sort the roster alphabetically?\n\nPrimaries A–Z, then Backups A–Z. The rotation continues after whoever got the last case. Goes to the draft until Save To Web.')) return;
    S().roster = sortByName(S().roster);
    await logDraft('sort', null, 'roster sorted A–Z');
    renderRoster();
    toast('Roster sorted A–Z. Save To Web to share it.', 'ok');
  };
  $('sortShift').onclick = async () => {
    if (!S().roster.length) return toast('The roster is empty.');
    if (!confirm('Re-sort the roster by shift?\n\nPrimaries, then Backups; inside each, by shift start time (earliest first, e.g. AMER-EST before AMER-PST), then A–Z. No shift goes last. The rotation continues after whoever got the last case. Goes to the draft until Save To Web.')) return;
    S().roster = sortByShift(S().roster, shiftTable(S().shifts));
    await logDraft('sort', null, 'roster sorted by shift');
    renderRoster();
    toast('Roster sorted by shift. Save To Web to share it.', 'ok');
  };
  $('openImport').onclick = () => { $('sheetResult').innerHTML = ''; $('importDlg').showModal(); };
  $('importClose').onclick = () => $('importDlg').close();
  $('importDlg').addEventListener('click', (ev) => { if (ev.target === $('importDlg')) $('importDlg').close(); });
  $('selAll').onchange = () => {
    app.sel = new Set($('selAll').checked ? S().roster.map((e) => e.id) : []);
    renderRoster();
  };
  $('bulkClear').onclick = () => { app.sel = new Set(); renderRoster(); };
  $('bulkRemove').onclick = () => {
    const list = S().roster.filter((e) => app.sel?.has(e.id) && !e.removed);
    if (list.length) openRemove(list);
  };
  $('bulkRestore').onclick = () => guard(async () => {
    const list = S().roster.filter((e) => app.sel?.has(e.id) && e.removed);
    if (!list.length || !confirm(`Add back ${list.length} engineer(s)?`)) return;
    const ids = new Set(list.map((e) => e.id));
    await setRemoved(ids, null);
    for (const e of list) await logRoster('add-back', e, list.length > 1 ? `bulk ×${list.length}` : '');
    app.sel = new Set();
    renderRoster();
    toast(`${list.length} engineer(s) added back.`, 'ok');
  }, 'Add Back');
  $('who').onclick = () => checkSession(true);

  $('geoList').onchange = () => guard(async () => {
    const picked = [...$('geoList').querySelectorAll('input:checked')].map((x) => x.value);
    if (!picked.length) { toast('Pick at least one GEO.', 'bad'); renderGeoFilter(); return; }
    S().regions = picked;
    S().geo = homeGeo(picked);
    await logDraft('scope', null, `GEO: ${regionLabel(picked)}`);
    await saveDraft();
    renderGeoFilter();
  }, 'GEO');
  $('geoRefresh').onclick = () => guard(async () => { await loadRegions(true); renderGeoFilter(); }, 'GEO');
  document.addEventListener('click', (ev) => { if (!ev.target.closest('#geoFilter')) $('geoFilter').open = false; });
  $('capDefault').onchange = async () => {
    const v = Math.max(1, Math.round(Number($('capDefault').value) || 1));
    S().capDefault = v;
    $('capDefault').value = v;
    await saveDraft();
    renderRoster();
  };
  $('backlogDefault').onchange = async () => {
    const v = Math.max(1, Math.round(Number($('backlogDefault').value) || BACKLOG_DEFAULT));
    S().backlogDefault = v;
    $('backlogDefault').value = v;
    await saveDraft();
    renderRoster();
  };

  $('mgrSearch').oninput = renderManagers;
  $('taxSearch').oninput = renderTaxonomy;
  $('refreshMgr').onclick = () => guard(async () => { await loadManagers(true); renderManagers(); }, 'Managers');
  $('refreshTax').onclick = () => guard(async () => { await loadTaxonomy(true); renderTaxonomy(); }, 'Product & Topic');

  const toggler = (key, rerender) => (ev) => guard(async () => {
    const id = ev.target.value || ev.target.dataset.id;
    if (!id) return;
    const set = new Set(S()[key]);
    if (ev.target.type === 'checkbox') ev.target.checked ? set.add(id) : set.delete(id);
    else set.delete(id);
    S()[key] = [...set];
    await saveDraft();
    rerender();
  }, 'Selection');
  $('mgrList').onchange = toggler('managerIds', renderManagers);
  $('mgrChips').onclick = toggler('managerIds', renderManagers);
  $('taxList').onchange = toggler('taxonomyIds', renderTaxonomy);
  $('taxChips').onclick = toggler('taxonomyIds', renderTaxonomy);

  $('buildFromMgr').onclick = () => guard(buildFromManagers, 'Build roster');

  $('sheetFile').onchange = () => guard(async () => {
    const f = $('sheetFile').files[0];
    if (f) await importSheet(await f.text());
    $('sheetFile').value = '';
  }, 'Sheet import');
  $('sheetFetch').onclick = () => guard(async () => {
    const url = googleSheetCsvUrl($('sheetUrl').value);
    if (!url) throw new Error('Not a Google Sheets link.');
    const res = await fetch(url, { credentials: 'include' });
    const text = await res.text();
    if (!res.ok || /^\s*<!doctype html|<html/i.test(text)) throw new Error('Could not read the sheet as CSV. Check sharing, or download it as CSV and use the file option.');
    await importSheet(text);
  }, 'Sheet link');

  $('recheckRoster').onclick = () => guard(async () => {
    await applyLiveStatus(S().roster);
    const n = await dropManagers();
    renderRoster();
    toast(`Status re-checked.${n ? ` Removed ${n} manager(s)/swarm lead(s).` : ''}`, 'ok');
  }, 'Re-check');
  $('resetRotation').onclick = async () => {
    if (!confirm('Reset the round-robin position?\n\nThe next New case goes to the first eligible Primary at the top of the roster. Skips, capacity, shift, backlog and Backup rules still apply as usual; skip credits and today\'s counts are kept. Goes to the draft until Save To Web.')) return;
    S().state.rotation = { primary: null, all: null };
    app.draft.resetRotation = true;
    await saveDraft();
    await logDraft('reset-rotation', null);
    renderRoster();
  };
  $('clearRoster').onclick = async () => {
    if (!confirm('Remove everyone from this roster?')) return;
    S().roster = [];
    S().excluded = [];
    await saveDraft();
    await logDraft('clear', null);
    renderRoster();
  };

  const rows = $('rosterRows');
  let lastSel = null;
  rows.addEventListener('click', (ev) => {
    const box = ev.target.closest('input[data-act="sel"]');
    if (!box) return;
    const ids = S().roster.map((e) => e.id);
    const id = box.closest('tr').dataset.id;
    if (ev.shiftKey && lastSel && ids.includes(lastSel)) {
      const [a, b] = [ids.indexOf(lastSel), ids.indexOf(id)].sort((x, y) => x - y);
      for (const x of ids.slice(a, b + 1)) app.sel[box.checked ? 'add' : 'delete'](x);
      setTimeout(() => renderRoster(), 0);
    }
    lastSel = id;
  });
  rows.onclick = (ev) => guard(async () => {
    const act = ev.target.closest('button[data-act]')?.dataset.act;
    const id = ev.target.closest('tr')?.dataset.id;
    const e = S().roster.find((x) => x.id === id);
    if (!e || !['remove', 'restore'].includes(act)) return;
    if (act === 'remove') return openRemove(e);
    await setRemoved(new Set([id]), null);
    await logRoster('add-back', e);
    renderRoster();
  });
  rows.onchange = (ev) => guard(async () => {
    if (ev.target.dataset.act === 'sel') {
      const tr = ev.target.closest('tr');
      (app.sel ||= new Set())[ev.target.checked ? 'add' : 'delete'](tr.dataset.id);
      tr.classList.toggle('selected', ev.target.checked);
      paintSelection();
      return;
    }
    const id = ev.target.closest('tr')?.dataset.id;
    const e = S().roster.find((x) => x.id === id);
    if (!e) return;
    const act = ev.target.dataset.act;
    if (act === 'role') {
      const role = ev.target.value === 'backup' ? 'backup' : 'primary';
      // Re-sort at once (Primaries first, Backups at the end; order inside each group kept),
      // then save. A new Primary goes to the end of the Primaries; a new Backup to the top of the Backups.
      e.role = role;
      S().roster = normalizeOrder(S().roster);
      renderRoster(id);
      await editDraft((prof) => {
        const x = prof.roster.find((y) => y.id === id);
        if (x) x.role = role;
        prof.roster = normalizeOrder(prof.roster);
      });
      await logDraft('role', e, role);
    } else if (act === 'cap') {
      const v = Math.round(Number(ev.target.value));
      const cap = v > 0 ? v : undefined;
      await editDraft((prof) => {
        const x = prof.roster.find((y) => y.id === id);
        if (x) x.capOverride = cap;
      });
      await logDraft('cap', e, cap ?? 'default');
    } else if (act === 'backlog') {
      const v = Math.round(Number(ev.target.value));
      const max = v > 0 ? v : undefined;
      await editDraft((prof) => {
        const x = prof.roster.find((y) => y.id === id);
        if (x) x.backlogOverride = max;
      });
      await logDraft('backlog', e, max ?? 'default');
    }
    renderRoster(act === 'role' ? id : null);
  });

  let dragId = null;
  rows.ondragstart = (ev) => { dragId = ev.target.closest('tr')?.dataset.id; ev.target.classList.add('dragging'); };
  rows.ondragend = (ev) => ev.target.classList.remove('dragging');
  rows.ondragover = (ev) => ev.preventDefault();
  rows.ondrop = async (ev) => {
    ev.preventDefault();
    const overId = ev.target.closest('tr')?.dataset.id;
    if (!dragId || !overId || dragId === overId) return;
    const r = S().roster;
    const from = r.findIndex((x) => x.id === dragId);
    const [moved] = r.splice(from, 1);
    r.splice(r.findIndex((x) => x.id === overId), 0, moved);
    await saveDraft();
    await logDraft('reorder', moved, `position ${S().roster.findIndex((x) => x.id === moved.id) + 1}`);
    renderRoster();
  };
}

// ---------- board ----------

function ctx() {
  const p = app.profile;
  ensureDaily(p.state, today());
  return {
    roster: p.roster,
    load: app.board.load,
    capDefault: p.capDefault,
    backlogDefault: p.backlogDefault,
    rotation: p.state.rotation,
    credits: p.state.credits,
    daily: p.state.daily,
    history: app.board.history,
    window: app.board.window,
    shiftOpts: shiftOpts(p),
  };
}

// Shift gate for the Board: evaluated at render time, so the 5-minute refresh keeps it current.
const limits = (p = app.profile) => ({ cap: p.capDefault, backlog: p.backlogDefault });

function shiftOpts(p = app.profile) {
  return { now: new Date(), shifts: shiftTable(p.shifts), cutoffMin: p.cutoffMin ?? CUTOFF_DEFAULT };
}

async function refreshBoard({ quiet = false } = {}) {
  // A refresh asked for while another runs (e.g. Save To Web during auto-refresh) runs right after it.
  if (app.busy) { app.refreshQueued = true; return; }
  app.refreshQueued = false;
  if (!app.profile.taxonomyIds.length || !app.profile.roster.length) {
    app.board = null;
    renderBoard();
    if (!quiet) toast('Pick Product & Topics and build a roster in Setup first.');
    return;
  }
  app.busy = true;
  $('refreshBoard').disabled = true;
  if (!app.board && !$('tab-board').hidden) renderBoard(); // show "Loading…" on an empty board
  try {
    await reloadProfile();
    const p = app.profile;
    await applyLiveStatus(p.roster);
    if (await dropManagersWeb()) toast('Managers / swarm leads removed from the roster automatically.', 'ok');
    const [queued, reopened] = await Promise.all([
      data.fetchQueueCases(p.taxonomyIds),
      data.fetchReopened(p.taxonomyIds, new Date(Date.now() - FRESH_MS).toISOString()),
    ]);
    // Reopened in the last 2 h: queued, or held by someone who is not an active roster engineer.
    const active = new Set(p.roster.filter((e) => !e.removed && !e.inactive && !e.frozen).map((e) => e.id.slice(0, 15)));
    const reAt = new Map(reopened.map((c) => [c.Id, c._reopenAt]));
    const byCase = new Map(queued.map((c) => [c.Id, c]));
    for (const c of reopened) if (!byCase.has(c.Id) && !active.has(String(c.OwnerId).slice(0, 15))) byCase.set(c.Id, c);
    const cases = [...byCase.values()];
    for (const c of cases) if (reAt.has(c.Id)) c._reopenAt = reAt.get(c.Id);
    const routes = await data.fetchLatestRouting(cases.map((c) => c.Id));
    for (const c of cases) c._route = routes[c.Id] || null;
    // Product & Topic (query) and Success Plan always apply; JP never. The GEO split happens at render
    // time (sections), so the 2 h rules switch at the right moment between refreshes.
    const allPlans = [...new Set(cases.map((c) => c.Case_Support_level__c).filter(Boolean))];
    const all = cases.filter((c) => planIn(p.plans, c.Case_Support_level__c) && !isJpCase(c));
    const ids = p.roster.map((e) => e.id);
    const [load, history] = await Promise.all([data.fetchLoad(ids), ownerHistory(all)]);
    const window = boardWindow(p);
    // If a pending assignment cannot be saved yet, skip the outside-assignment scan this time so the
    // case is not counted as an override.
    const replayed = await replayPending().then(() => true, () => false);
    const todayList = await fetchTodayAssignments(p, window).catch((err) => ({ error: err.message }));
    if (replayed && Array.isArray(todayList)) await syncExternal(todayList);
    app.board = { all, load, history, window, today: todayList, allPlans, at: new Date(), done: new Map() };
    renderBoard();
    const sec = sections(app.board);
    notifyNewCases([...sec.reopen, ...sec.mine]);
  } finally {
    app.busy = false;
    $('refreshBoard').disabled = false;
    if (app.refreshQueued) setTimeout(() => guard(() => refreshBoard({ quiet: true }), 'Refresh'), 0);
  }
}

// Returning window: each engineer's own previous shift (holidays skipped); the calendar day in the
// roster's main shift zone for engineers without a shift.
function boardWindow(p) {
  return { ...referenceWindow(profileTz(p), Date.now(), p.holidays || []), shifts: shiftTable(p.shifts), holidays: p.holidays || [] };
}

// Owner history, re-read only for cases whose LastModifiedDate changed (an owner change bumps it).
const histCache = new Map();
async function ownerHistory(cases) {
  const need = cases.filter((c) => histCache.get(c.Id)?.lm !== c.LastModifiedDate);
  const rows = await data.fetchOwnerHistory(need.map((c) => c.Id));
  for (const c of need) histCache.set(c.Id, { lm: c.LastModifiedDate, rows: rows[c.Id] || [] });
  return Object.fromEntries(cases.map((c) => [c.Id, histCache.get(c.Id)?.rows || []]));
}

// Board sections at `now`: Reopened (last 2 h), Selected GEO (mine), other GEOs (rest).
function sections(b, now = Date.now()) {
  const regions = regionsOf(app.profile);
  const out = { reopen: [], mine: [], rest: [] };
  for (const c of b?.all || []) {
    c._reopen = isReopenFresh(c, now);
    c._other = false;
    if (c._reopen) { out.reopen.push(c); continue; }
    if (c.Owner?.Type && c.Owner.Type !== 'Queue') continue; // reopened, held off-roster, older than 2 h
    if (caseInScope(c, regions, now)) out.mine.push(c);
    else { c._other = true; out.rest.push(c); }
  }
  return out;
}
const sectionKey = (s) => ['reopen', 'mine', 'rest'].map((k) => s[k].map((c) => c.Id).join(',')).join('|');

// An assignment written to OrgCS whose shared save failed is replayed here, before the 12 h scan
// would otherwise count it as an outside (override) assignment.
async function replayPending() {
  const list = await store.getPendingCommits(app.profileName);
  if (!list.length) return;
  await mutateShared((prof) => {
    for (const x of list) {
      if (prof.state.track?.[x.caseId]) continue;
      prof.state = commit(prof.state, x.decision, x.userId, x.today, prof.roster).state;
    }
  });
  await store.setPendingCommits(app.profileName, []);
}

// Cases assigned to roster engineers outside Easy Assign in the last 12 h count like an override
// (+1, skip credit). Also undoes the count and skip credit of tracked cases that left the engineer since
// (moved back to the queue or to someone else), so only cases the engineer still holds count.
async function syncExternal(todayList) {
  const st = app.profile.state;
  const legacy = !st.track && (st.daily?.ext?.length || st.daily?.cases?.length) ? await legacyTrack(st) : null;
  const track = legacy || st.track || {};
  const owners = await data.fetchOwners(Object.keys(track));
  const ownerIds = Object.fromEntries(Object.entries(owners).map(([k, v]) => [k, v.id]));
  let ids = [];
  let undone = [];
  let changed = false;
  await mutateShared((prof) => {
    ensureDaily(prof.state, today());
    if (legacy && !prof.state.track) prof.state.track = legacy;
    const rec = reconcileTracked(prof.state, ownerIds, today());
    undone = rec.undone;
    let s = rec.state;
    const r = absorbExternal(s, todayList, today());
    s = reconcileTracked({ ...s, ...r.state }, {}, today()).state;
    ids = r.ids;
    const pick = (x) => JSON.stringify([x.track || {}, x.credits || {}, x.daily?.counts || {}, x.daily?.date]);
    changed = !!(legacy || undone.length || ids.length || pick(s) !== pick(prof.state));
    prof.state = { ...prof.state, ...s };
    if (!changed) throw Object.assign(new Error('no-op'), { noop: true });
  }).catch((err) => { if (!err?.noop) throw err; });
  for (const x of todayList.filter((t) => ids.includes(t.caseId))) await logAssignExternal(x);
  for (const u of undone) {
    const e = app.profile.roster.find((r) => r.id === u.userId);
    const o = owners[u.caseId];
    const where = String(o?.id || '').startsWith('00G') ? `back to the queue (${o.name})` : `to ${o?.name || 'someone else'}`;
    await store.appendLog('assign-undone', {
      caseId: u.caseId, userId: u.userId, user: e?.name || u.userId, rule: 'undo',
      detail: `Moved ${where} after assignment: −1 today${u.credit ? ', skip credit removed' : ''}`, by: 'Easy Assign', profile: app.profileName, geo: app.profile.geo,
    }).catch(() => {});
  }
}

// Profiles saved before tracking existed: rebuild the tracked cases from OrgCS owner history.
// The engineer counted for a case = the latest roster engineer who got it on that day and holds a
// count for it. Easy Assign cases (daily.cases) take their skip credit from the Log rule.
async function legacyTrack(st) {
  const day = st.daily.date;
  const ext = new Set(st.daily.ext || []);
  const all = [...new Set([...ext, ...(st.daily.cases || [])])];
  const hist = await data.fetchOwnerHistory(all);
  const counts = st.daily.counts || {};
  const roster = new Map(app.profile.roster.map((e) => [e.id.slice(0, 15), e.id]));
  const logRule = new Map((await store.getLog()).filter((l) => l.kind === 'assign' && l.caseId).map((l) => [l.caseId, l.rule]));
  const out = {};
  for (const cid of all) {
    const got = (hist[cid] || []).filter((r) => /^005/.test(String(r.NewValue)) && roster.has(String(r.NewValue).slice(0, 15)))
      .map((r) => ({ u: roster.get(String(r.NewValue).slice(0, 15)), at: r.CreatedDate }))
      .filter((x) => counts[x.u] > 0 && String(x.at).slice(0, 10) >= day);
    const pick = got[got.length - 1];
    if (!pick) continue;
    out[cid] = { u: pick.u, c: ext.has(cid) || logRule.get(cid) === 'override' ? 1 : 0, d: day, at: pick.at };
  }
  return out;
}

async function logAssignExternal(x) {
  await store.appendLog('assign-external', {
    caseId: x.caseId, caseNumber: x.caseNumber, userId: x.userId, user: x.user, rule: 'override',
    detail: `${x.reason} | by ${x.by} | +1 today, skipped once in rotation`, by: x.by, profile: app.profileName, geo: app.profile.geo,
  }).catch(() => {});
}

// Compares this scan with the previous one. The first scan only sets the baseline.
// Alerts only for cases this refresh added to the Board (not on it after the previous refresh).
// No alert on the first load, after a profile switch, or after a scope change (Save To Web),
// because those change what the Board shows rather than bring in new cases.
function notifyNewCases(cases) {
  const prev = app.seen;
  app.seen = new Set(cases.map((c) => c.Id));
  app.freshIds = null;
  if (!prev) return;
  const fresh = cases.filter((c) => !prev.has(c.Id));
  app.freshIds = new Set(fresh.map((c) => c.Id));
  if (!fresh.length || !$('alertSound').checked) return;
  const re = fresh.filter((c) => c._reopen).length;
  const ret = fresh.filter((c) => !c._reopen && caseKind(c) === 'returning').length;
  const title = re === fresh.length
    ? `${re} Reopened Sev 1 Case${re > 1 ? 's' : ''}`
    : `${fresh.length} New Sev 1 Case${fresh.length > 1 ? 's' : ''} On The Board${re ? ` (${re} Reopened)` : ''}`;
  const nums = fresh.slice(0, 5).map((c) => `${c.CaseNumber}${c._reopen ? ' (Reopened)' : ''}`).join(', ') + (fresh.length > 5 ? ` +${fresh.length - 5} more` : '');
  const message = `${fresh.length - ret - re} New · ${ret} Returning · ${re} Reopened\n${nums}`;
  showNewAlert(title, fresh);
  chime();
  document.title = `(${fresh.length}) Easy Assign`;
  try {
    chrome.notifications.create(`ea-${Date.now()}`, {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message, priority: 2, requireInteraction: true,
    });
  } catch { /* notifications unavailable: the toast still shows */ }
}

function eligibleOptions(exceptId) {
  const p = app.profile;
  return p.roster
    .filter((e) => !e.inactive && !e.frozen && !e.removed && e.id !== exceptId)
    .map((e) => {
      const l = app.board.load[e.id]?.active ?? 0;
      const full = l >= capOf(e, p.capDefault);
      const bl = app.board.load[e.id]?.backlog?.total;
      const high = bl != null && bl > backlogOf(e, p.backlogDefault);
      const sb = shiftBlock(e, shiftOpts(p));
      return `<option value="${esc(e.id)}">${esc(e.name)} (${l}/${capOf(e, p.capDefault)})${full ? ' — full' : ''}${high ? ' — high backlog' : ''}${sb ? ` — ${sb.why}` : ''}${tierOf(e) === 'backup' ? ' · backup' : ''}</option>`;
    }).join('');
}

function caseKind(c) {
  return app.board ? kindOf(c, ctx()) : 'new';
}

const kindTag = (c, kind = caseKind(c)) => (kind === 'returning'
  ? `<span class="tag returning" title="A roster engineer held it during their previous shift${c.GHO__c ? ' · GHO' : ''}">Returning</span>`
  : `<span class="tag new" title="No roster engineer held it during their previous shift. Counts in rotation.">New</span>`);
const reopenTag = (c) => (c.Reopen_count__c > 0
  ? `<span class="tag reopen" title="${esc(c._reopenAt ? `Reopened ${fmtTime(c._reopenAt)}` : 'Reopened earlier')}">Reopened${c.Reopen_count__c > 1 ? ` ×${c.Reopen_count__c}` : ''}</span>` : '');
const ownerTag = (c) => (c.Owner?.Type && c.Owner.Type !== 'Queue'
  ? `<span class="tag owner" title="Held by someone who is not an active roster engineer">Owner: ${esc(c.Owner?.Name || c.OwnerId)}</span>` : '');
const claimTag = (c) => { const n = app.claims?.get(c.Id); return n ? `<span class="tag claim" title="Someone else has this case open in Assign">${esc(n)} Is Assigning…</span>` : ''; };

// Assignments in the last 12 h: the latest owner change per case, kept only when the case is still
// owned by that roster engineer. A case moved back to the queue is unassigned, so it counts for nobody.
// Scope uses the Board rule at the time of the assignment (Routing Log shift, 2 h new / reopened).
// Returning if the engineer was its handover owner (previous shift / weekend), else New. Reopened = New.
async function fetchTodayAssignments(p, window) {
  const sinceMs = Date.now() - TRACK_MS;
  // Every roster engineer (the selected managers' teams), any Product & Topic / Success Plan / GEO.
  const rows = await data.fetchTodayOwnerChanges(p.roster.map((e) => e.id), new Date(sinceMs).toISOString());
  const byId = rosterMap(p.roster);
  const match = (v) => [...byId.keys()].find((id) => id.slice(0, 15) === String(v).slice(0, 15));
  const nameRows = new Map(rows.filter((r) => !/^(005|00G)/.test(String(r.NewValue))).map((r) => [`${r.CaseId}|${r.CreatedDate}`, r]));
  const latest = new Map();
  for (const r of rows) if (/^(005|00G)/.test(String(r.NewValue)) && !latest.has(r.CaseId)) latest.set(r.CaseId, r); // rows are newest first
  const cand = [...latest.values()].filter((r) => String(r.NewValue).startsWith('005') && match(r.NewValue)
    && String(r.Case?.OwnerId || '').slice(0, 15) === String(r.NewValue).slice(0, 15));
  const ids = cand.map((r) => r.CaseId);
  const [routes, reAt] = await Promise.all([
    data.fetchLatestRouting(ids),
    data.fetchReopenTimes(cand.filter((r) => r.Case?.Reopen_count__c > 0).map((r) => r.CaseId), new Date(sinceMs - FRESH_MS).toISOString()),
  ]);
  // Every case given to a roster engineer counts, whatever its GEO.
  const hits = cand.filter((r) => {
    const c = r.Case || {};
    c._route = routes[r.CaseId] || null;
    if (reAt[r.CaseId] && Date.parse(reAt[r.CaseId]) <= Date.parse(r.CreatedDate)) c._reopenAt = reAt[r.CaseId];
    return true;
  });
  const hist = await data.fetchOwnerHistory(hits.map((r) => r.CaseId));
  return hits.map((r) => {
    const uid = match(r.NewValue);
    const reopen = isReopenFresh(r.Case, Date.parse(r.CreatedDate));
    const ho = reopen ? null : handoverOwner(hist[r.CaseId], byId, { ...window, end: Date.parse(r.CreatedDate) });
    const mine = ho?.candidates.find((x) => x.id === uid);
    const viaTool = (p.state.daily?.date === today() ? p.state.daily.cases || [] : []).includes(r.CaseId) || p.state.track?.[r.CaseId]?.c === 0;
    const how = viaTool ? 'Easy Assign' : 'OrgCS';
    return {
      caseId: r.CaseId, caseNumber: r.Case?.CaseNumber, subject: r.Case?.Subject, account: r.Case?.Account?.Name,
      pt: r.Case?.CaseRoutingTaxonomy_Name__c, plan: r.Case?.Case_Support_level__c || '', userId: uid, user: byId.get(uid)?.name || uid,
      from: nameRows.get(`${r.CaseId}|${r.CreatedDate}`)?.OldValue || '', by: r.CreatedBy?.Name || '', at: r.CreatedDate,
      kind: mine ? 'returning' : 'new',
      reason: mine ? `Returning: handled ${mine.why === 'first weekend handler' ? 'first over the weekend' : 'on the last working day'} (${mine.day}) · via ${how}`
        : `${reopen ? 'Reopened' : 'New'}: counts in rotation · via ${how}`,
      reopen, geo: caseGeoLabel(r.Case || {}),
    };
  });
}

function renderToday() {
  const t = app.board?.today;
  const box = $('todayRows');
  if (!t) { box.innerHTML = '<tr><td colspan="6" class="muted">Refresh to load.</td></tr>'; $('todayMeta').textContent = ''; return; }
  if (t.error) { box.innerHTML = `<tr><td colspan="6" class="err-text">${esc(t.error)}</td></tr>`; return; }
  const n = t.filter((x) => x.kind === 'new').length;
  $('todayMeta').textContent = `${t.length} total · ${n} new · ${t.length - n} returning`;
  const list = app.filter === 'all' ? t : t.filter((x) => x.kind === app.filter);
  box.innerHTML = list.map((x) => `<tr>
    <td><a class="case-num" href="${esc(recordUrl(x.caseId))}" target="_blank">${esc(x.caseNumber)}</a><div class="flags">${kindTag({}, x.kind)}${x.reopen ? '<span class="tag reopen">Reopened</span>' : ''}<span class="tag geo">GEO: ${esc(x.geo || 'Blank')}</span></div></td>
    <td><div class="subject" title="${esc(x.subject || '')}">${esc(x.subject || '')}</div></td>
    <td>${esc(x.account || '')}${planTag(x.plan)}</td>
    <td>${esc(x.pt || '')}</td>
    <td><strong class="assignee">${esc(x.user)}</strong><div class="muted small">from ${esc(x.from || '—')}</div>${x.reason ? `<div class="reason">${esc(x.reason)}</div>` : ''}</td>
    <td class="small" title="${esc(fmtUtc(x.at))}">${esc(fmtShort(x.at))}<div class="muted">by ${esc(x.by)}</div></td>
  </tr>`).join('') || '<tr><td colspan="6" class="muted">No assignments to roster engineers in the last 12 hours.</td></tr>';
}

const sim = (c) => app.forecast?.get(c.Id);

// ---------- Success Plan scope (Case_Support_level__c, label "Success Plan") ----------
// Part of the profile scope (Setup, shared on Save To Web). Empty = every plan. Cases outside the
// chosen plans are left out of the Board, the rotation and Assignments (Last 12 h).
const NO_PLAN = '(No Plan)';
// Values seen on open Sev 1s in OrgCS (Dec 2026); others found on cases are added at run time.
const PLAN_VALUES = ['Signature Success', 'Partner Premier', 'Standard', 'Premier', 'Premier+', 'Signature', 'Business Plus',
  'Gov Premier', 'Gov Signature Success', 'US Signature Success', 'Retail Cloud', 'US Premier', 'Premier Priority', 'Premium', 'Legacy Standard'];
const planOf = (v) => v || NO_PLAN;
const planIn = (plans, v) => !plans?.length || plans.includes(planOf(v));
// Reason a Rest All case gets no forecast: where it was handed and by whom, vs the picked GEOs.
function otherWhy(c) {
  const r = c._route;
  const when = r?.CreatedDate ? new Date(r.CreatedDate).toLocaleDateString([], { day: 'numeric', month: 'short' }) : '';
  const by = r?.CreatedBy?.Name ? ` by ${r.CreatedBy.Name}${when ? `, ${when}` : ''}` : '';
  return `${scopeWhy(c)}${r?.Preferred_Shift_New_Value__c ? by : ''}. Outside your selected GEO (${regionLabel(regionsOf(app.profile))}), so no rotation turn. Assign To… counts as a manual pick (+1, skipped once).`;
}
const geoTag = (c) => {
  const g = caseGeoLabel(c);
  const src = `${scopeWhy(c)}${c.Support_Region__c ? ` · Support Region: ${c.Support_Region__c}` : ''}`;
  return `<span class="tag geo${g === 'Blank' ? ' blank' : ''}${c._other ? ' other' : ''}" title="${esc(src)}">GEO: ${esc(g)}</span>`;
};
const planTag = (v) => (v ? `<div><span class="tag plan" title="Success Plan">${esc(v)}</span></div>` : '');
const planLabel = (plans) => (!plans?.length ? 'All Plans' : plans.length === 1 ? plans[0] : `${plans.length} Plans`);

function renderPlanFilter() {
  const sel = new Set(S().plans || []);
  const seen = (app.board?.allPlans || []);
  const names = [...new Set([...PLAN_VALUES, ...seen, ...sel])].filter((v) => v !== NO_PLAN).sort((a, b) => a.localeCompare(b));
  names.push(NO_PLAN);
  $('planList').innerHTML = names.map((v) => `<label><input type="checkbox" value="${esc(v)}" ${sel.has(v) ? 'checked' : ''}> ${esc(v)}</label>`).join('');
  const list = [...sel];
  $('planSummary').textContent = !list.length ? 'All Plans' : list.length <= 2 ? list.join(', ') : `${list.slice(0, 2).join(', ')} +${list.length - 2}`;
  $('planSummary').title = list.length ? `Included: ${list.join(', ')}` : 'Every Success Plan is included. Click to pick.';
  $('planFilter').classList.toggle('active', sel.size > 0);
}

async function setPlans(list) {
  S().plans = list;
  await logDraft('scope', null, `Success Plan: ${planLabel(list)}`);
  await saveDraft();
  renderPlanFilter();
}

const altLine = (d) => (d?.alt && d.alt.userId !== d.userId
  ? `<div class="reason alt">Next Option: <strong>${esc(byName(d.alt.userId))}</strong> · ${esc(d.alt.reason)}</div>` : '');

function renderBoard() {
  const p = app.profile;
  $('draftNote').hidden = !(app.draft?.dirty && draftDiff().length);
  // Names from the cached Product & Topic list (7-day cache); loaded once in the background if missing.
  if (!app.taxonomy?.length && !app.taxLoading) app.taxLoading = loadTaxonomy().then(() => renderBoard(), () => {});
  const taxNames = p.taxonomyIds.map((id) => app.taxonomy?.find((t) => t.Id === id)?.Name || id);
  const live = p.roster.filter((e) => !e.removed && !e.inactive && !e.frozen).length;
  $('boardTitle').textContent = `Scope · ${regionLabel(regionsOf(p))}`;
  $('boardTitle').title = [
    `GEO: ${regionLabel(regionsOf(p))}`,
    `Product & Topic (${taxNames.length}): ${taxNames.join(', ') || 'none'}`,
    `Success Plans: ${p.plans?.length ? p.plans.join(', ') : 'All Plans'}`,
    `Roster: ${p.roster.length} engineers (${live} available)`,
    '',
    'Click to open Setup.',
  ].join('\n');
  document.querySelectorAll('#caseFilter button').forEach((btn) => btn.classList.toggle('on', btn.dataset.f === app.filter));
  if (!app.board) {
    $('boardMeta').textContent = '';
    $('unassignedMeta').textContent = '';
    for (const k of ['all', 'new', 'returning']) $(`cnt-${k}`).textContent = '0';
    const ready = p.roster.length && p.taxonomyIds.length;
    const msg = !ready ? 'Pick Product & Topics and build a roster in Setup to load cases.' : app.busy ? 'Loading unassigned Sev 1s…' : 'Could not load. Click Refresh to try again.';
    $('caseRows').innerHTML = `<tr><td colspan="6" class="muted">${msg}</td></tr>`;
    $('loadRows').innerHTML = '';
    $('nextBanner').hidden = true;
    $('rotNote').innerHTML = '';
    renderToday();
    return;
  }
  const b = app.board;
  const sec = sections(b);
  app.secKey = sectionKey(sec);
  const notDone = (list) => list.filter((c) => !b.done.has(c.Id));
  // Forecast runs over Reopened + Selected GEO cases (other GEOs never take a rotation turn).
  const pending = [...notDone(sec.reopen), ...notDone(sec.mine)];
  const sim = new Map(simulate(pending, ctx(), today()).map((x) => [x.case.Id, x.decision]));
  app.forecast = sim;
  const gv = ['mine', 'all', 'reopen'].includes(app.geoView) ? app.geoView : 'mine';
  $('gv-mine').textContent = notDone(sec.mine).length;
  $('gv-all').textContent = notDone(sec.mine).length + notDone(sec.reopen).length + notDone(sec.rest).length;
  $('gv-reopen').textContent = notDone(sec.reopen).length;
  $('geoView').querySelector('[data-v="reopen"]').classList.toggle('alert', notDone(sec.reopen).length > 0);
  document.querySelectorAll('#geoView button').forEach((btn) => btn.classList.toggle('on', btn.dataset.v === gv));
  const pool = gv === 'reopen' ? sec.reopen : gv === 'mine' ? sec.mine : [...sec.reopen, ...sec.mine, ...sec.rest];
  const poolPending = notDone(pool);
  const byAge = (x, y) => String(x.CreatedDate).localeCompare(String(y.CreatedDate));
  const all = [...sortCases(poolPending.filter((c) => !c._other), ctx()), ...poolPending.filter((c) => c._other).sort(byAge), ...pool.filter((c) => b.done.has(c.Id))];
  const ordered = app.filter === 'all' ? all : all.filter((c) => caseKind(c) === app.filter);
  $('cnt-all').textContent = poolPending.length;
  $('cnt-new').textContent = poolPending.filter((c) => caseKind(c) === 'new').length;
  $('cnt-returning').textContent = poolPending.filter((c) => caseKind(c) === 'returning').length;
  $('boardMeta').textContent = b.stale ? 'updating to the saved Setup…' : `refreshed ${b.at.toLocaleTimeString()}`;
  $('unassignedMeta').textContent = `${poolPending.length} pending`;
  paintNextBanner();

  const tpl = $('assignCell');
  const tbody = $('caseRows');
  tbody.innerHTML = '';
  if (!ordered.length) {
    const what = app.filter === 'all' ? '' : `${app.filter} `;
    const where = gv === 'reopen' ? 'reopened in the last 2 hours' : gv === 'mine' ? 'for the selected GEO' : 'for this scope';
    tbody.innerHTML = `<tr><td colspan="6" class="muted">No ${what}unassigned Sev 1s ${where}.</td></tr>`;
  }
  for (const c of ordered) {
    const done = b.done.get(c.Id);
    const d = sim.get(c.Id);
    const tr = document.createElement('tr');
    tr.dataset.id = c.Id;
    if (app.freshIds?.has(c.Id) && !done) tr.classList.add('fresh');
    if (done) tr.className = done.error ? 'err' : 'done';
    const forecast = done
      ? (done.error ? `<span class="err-text">${esc(done.error)}</span>` : `✔ ${esc(done.name)} <span class="muted small">(${esc(done.rule)})</span>`)
      : c._other ? `<strong class="muted">No Forecasted Engineer</strong><div class="reason">${esc(otherWhy(c))}</div>`
      : d?.userId ? `<strong class="fc fc-${esc(d.rule === 'gho' ? 'returning' : d.rule)}">${esc(byName(d.userId))}</strong><div class="reason">${esc(d.reason)}</div>${altLine(d)}`
        : `<span class="err-text">${esc(d?.reason || 'No eligible engineer')}</span>${altLine(d)}`;
    tr.innerHTML = `
      <td><a class="case-num" href="${esc(recordUrl(c.Id))}" target="_blank">${esc(c.CaseNumber)}</a><div class="flags">${reopenTag(c)}${kindTag(c)}${geoTag(c)}${ownerTag(c)}${claimTag(c)}</div>
          <div class="muted small" title="${esc(fmtTime(c.CreatedDate))}">${age(c.CreatedDate)} old · ${esc(scopeWhy(c))}</div></td>
      <td><div class="subject" title="${esc(c.Subject || '')}">${esc(c.Subject || '')}</div></td>
      <td>${esc(c.Account?.Name || '')}${planTag(c.Case_Support_level__c)}</td>
      <td>${esc(c.CaseRoutingTaxonomy_Name__c || '')}</td>
      <td>${forecast}</td>
      <td></td>`;
    if (!done || done.error) {
      const cell = tpl.content.cloneNode(true);
      const go = cell.querySelector('.go');
      const other = cell.querySelector('.other');
      go.disabled = c._other || !d?.userId;
      if (c._other) go.hidden = true;
      other.insertAdjacentHTML('beforeend', eligibleOptions(c._other ? null : d?.userId));
      go.onclick = () => doAssign(c, d?.userId, go, other);
      other.onchange = () => other.value && doAssign(c, other.value, go, other);
      tr.lastElementChild.append(cell);
    }
    tbody.append(tr);
  }

  renderLoad();
  renderToday();
}

// "Next Up" on the Board bar: who the next New case goes to.
function paintNextBanner() {
  const el = $('nextBanner');
  if (!app.board) { el.hidden = true; return; }
  const d = decide({ Id: '_', GHO__c: false }, ctx());
  el.hidden = false;
  el.textContent = d.userId ? `Next Up: ${byName(d.userId)}` : 'Next Up: Nobody Eligible';
  el.title = d.reason;
}

// Where the rotation continues from, and whether Backups are in.
function paintRotNote() {
  const p = app.profile;
  const rot = p.state.rotation || {};
  const last = [rot.all, rot.primary].filter((x) => x?.id).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))[0];
  const g = backupGate(ctx());
  const from = last ? `Continues From: <strong>${esc(byName(last.id))}</strong>${last.at ? ` (${esc(fmtShort(last.at))})` : ''}` : 'Rotation starts at the first eligible Primary';
  const gate = !g.hasBackups ? '' : g.open ? ' · <strong>Backups In Rotation</strong>'
    : ` · Backups Locked: ${g.uncovered.length} Primar${g.uncovered.length > 1 ? 'ies' : 'y'} not yet covered today`;
  $('rotNote').innerHTML = from + gate;
  $('rotNote').title = g.uncovered.length ? `Not yet covered today: ${g.uncovered.map(byName).join(', ')}` : '';
}

function renderLoad() {
  const p = app.profile;
  const b = app.board;
  const list = $('loadRows');
  const nextNew = decide({ Id: '_', GHO__c: false }, ctx()).userId;
  app.nextUp = nextNew;
  paintRotNote();
  // Last-12 h counts come from OrgCS (any assigner) when loaded, else from this tool's counter.
  const todayBy = {};
  if (Array.isArray(b.today)) for (const x of b.today) (todayBy[x.userId] ||= { new: 0, returning: 0 })[x.kind] += 1;
  const local = p.state.daily?.date === today() ? p.state.daily.counts : {};
  const so = shiftOpts(p);
  const rows = p.roster.map((e) => ({ e, el: eligibility(e, b.load, limits(p), so) }))
    .filter((r) => app.loadView !== 'available' || r.el.ok);
  const avail = rows.filter((r) => r.el.ok).length;
  $('loadMeta').textContent = `${avail}/${p.roster.length} Available`;
  const scroll = list.scrollTop;
  list.innerHTML = rows.map(({ e, el }) => {
    const l = b.load[e.id] || { active: 0, byStatus: {} };
    const cap = capOf(e, p.capDefault);
    const pct = Math.min(100, Math.round((l.active / Math.max(cap, 1)) * 100));
    const lvl = l.active >= cap ? 'full' : pct >= 67 ? 'mid' : '';
    const t = todayBy[e.id] || { new: local[e.id] || 0, returning: 0 };
    const isNext = e.id === nextNew;
    const off = e.inactive || e.frozen || e.removed || el.shift === 'off';
    const tags = statusTags(e, b.load);
    const status = Object.entries(l.byStatus).sort((a, b2) => b2[1] - a[1])
      .map(([s, n]) => `<span title="${esc(s)}">${esc(s)} ${n}</span>`).join('');
    return `<li class="eng${isNext ? ' next' : ''}${off ? ' off' : ''}" title="${esc(el.ok ? 'Eligible' : el.why)}">
      <div class="eng-top">
        <span class="eng-name">${esc(e.name)}</span>
        ${isNext ? '<span class="tag next">Next Up</span>' : ''}
        <span class="eng-num">${l.active}/${cap}</span>
      </div>
      <div class="meter ${lvl}"><i style="width:${pct}%"></i></div>
      <div class="eng-meta"><span>Last 12 h: ${t.new} New · ${t.returning} Returning</span><span>${l.total || 0} Open${l.backlog ? ` · <span title="${esc(backlogText(l.backlog))}">Backlog ${l.backlog.total}/${backlogOf(e, p.backlogDefault)}</span>` : ''}</span></div>
      ${tags.includes('Eligible') ? '' : `<div class="eng-tags">${tags}</div>`}
      ${status ? `<div class="eng-status">${status}</div>` : ''}
    </li>`;
  }).join('') || '<li class="eng muted">No engineers match.</li>';
  list.scrollTop = scroll;
}

async function doAssign(c, userId, go, other, opts = {}) {
  if (!userId) return;
  if (app.busy) { toast('Another action is running. Try again in a moment.'); other.value = ''; return; }
  const shownId = userId;
  const wasSuggested = userId === sim(c)?.userId;
  // Re-check against the latest shared copy before asking: someone else may have just assigned.
  app.busy = true;
  try { await reloadProfile(); } finally { app.busy = false; }
  const outside = (d) => ({ ...d, userId: null, rotation: null, alt: null, rule: 'override', kind: 'new', reason: `Outside selected GEO (${caseGeoLabel(c)})` });
  const claimer = app.claims?.get(c.Id);
  if (claimer && !confirm(`${claimer} is assigning ${c.CaseNumber} right now.\n\nContinue anyway?`)) { other.value = ''; return; }
  let live = c._other ? outside(decide(c, ctx())) : decide(c, ctx());
  if (wasSuggested && live.userId && live.userId !== shownId) {
    if (!confirm(`The suggestion changed (someone else assigned or edited the roster in the meantime).\n\nWas: ${byName(shownId)}\nNow: ${byName(live.userId)} · ${live.reason}\n\nAssign to ${byName(live.userId)} instead?\n(Cancel = stop; pick from Assign To… for someone else.)`)) { renderBoard(); return; }
    userId = live.userId;
  }
  const p = app.profile;
  const e = p.roster.find((x) => x.id === userId);
  if (!e) { toast('That engineer is no longer on the roster.', 'bad'); renderBoard(); return; }
  const isSuggested = userId === live.userId;
  const isRotationPick = userId === live.rotation?.id;
  if (!isSuggested && !isRotationPick) {
    const el = eligibility(e, app.board.load, limits(p), shiftOpts(p));
    const warn = el.ok ? '' : `\n\nWarning: ${e.name} is ${el.why}.`;
    const geoNote = c._other ? `\n${c.CaseNumber} is outside your selected GEO (GEO: ${caseGeoLabel(c)}).` : '';
    if (!opts.noConfirm && !confirm(`Assign ${c.CaseNumber} to ${e.name} out of turn?${geoNote}\nThey get +1 and will be skipped once in rotation.${warn}`)) { other.value = ''; return; }
  } else if (!opts.noConfirm && app.settings.confirmAssign !== false && !confirm(`Assign ${c.CaseNumber} to ${e.name}?`)) {
    other.value = '';
    return;
  }
  go.disabled = true;
  other.disabled = true;
  app.busy = true;
  let claimed = false;
  try {
    // Claim case + engineer in the sheet so a second person cannot assign either at the same time.
    await store.claim(app.profileName, c.Id, userId, actor());
    claimed = true;
    await reloadProfile();
    live = c._other ? outside(decide(c, ctx())) : decide(c, ctx());
    const el = eligibility(e, app.board.load, limits(p));
    const checked = el.ok || isSuggested || isRotationPick;
    const cap = checked ? capOf(e, p.capDefault) : null;
    const backlog = checked ? backlogOf(e, p.backlogDefault) : null;
    const held = c.Owner?.Type && c.Owner.Type !== 'Queue' ? c.OwnerId : null;
    await data.assignCase({ caseId: c.Id, userId, cap, backlog, expectOwner: held });
    // Commit against the latest shared state: if another manager assigned in between, the
    // decision is recomputed on their rotation so the pointer never moves backwards.
    let rule;
    let fresh;
    try {
      await mutateShared((prof) => {
        fresh = c._other ? outside(decide(c, ctx())) : decide(c, ctx());
        const r = commit(prof.state, fresh, userId, today(), prof.roster);
        prof.state = r.state;
        rule = r.rule;
      });
    } catch (err) {
      // OrgCS has the new owner; keep the rotation change locally and replay it on the next refresh,
      // so it is not counted later as an outside (override) assignment.
      const q = await store.getPendingCommits(app.profileName);
      await store.setPendingCommits(app.profileName, [...q, { caseId: c.Id, userId, decision: fresh || live, today: today(), at: new Date().toISOString() }]);
      rule = commit(app.profile.state, fresh || live, userId, today(), p.roster).rule;
      toast(`${c.CaseNumber} assigned in OrgCS. Sheet sync pending (${err.message}); it is saved on the next refresh.`, 'bad');
    }
    const slot = (app.board.load[userId] ||= { active: 0, total: 0, byStatus: {} });
    slot.active += 1;
    slot.total += 1;
    slot.byStatus[c.Status] = (slot.byStatus[c.Status] || 0) + 1;
    if (slot.backlog) { slot.backlog.total += 1; slot.backlog.byStatus[c.Status] = (slot.backlog.byStatus[c.Status] || 0) + 1; }
    app.board.done.set(c.Id, { name: e.name, rule });
    (app.board.today ||= []).unshift?.({
      caseId: c.Id, caseNumber: c.CaseNumber, subject: c.Subject, account: c.Account?.Name, pt: c.CaseRoutingTaxonomy_Name__c,
      plan: c.Case_Support_level__c || '', userId, user: e.name, from: c.Owner?.Name || 'queue', by: actor(), at: new Date().toISOString(), kind: live.kind === 'returning' && rule === 'gho' ? 'returning' : 'new', reopen: !!c._reopen,
      reason: `${rule === 'override' ? `Manual pick (suggested ${byName(live.userId)}); +1, skipped once` : live.reason} · via Easy Assign`,
    });
    await store.appendLog('assign', {
      caseId: c.Id, caseNumber: c.CaseNumber, userId, user: e.name, rule,
      detail: `${live.reason}${rule === 'override' ? ` | overridden (suggested ${byName(live.userId)})` : ''}${live.alt ? ` | next option ${byName(live.alt.userId)}: ${live.alt.reason}` : ''} | from ${c.Owner?.Name || 'queue'}`,
      by: actor(), profile: app.profileName, geo: p.geo,
    });
    toast(`${c.CaseNumber} → ${e.name} (${rule})`, 'ok');
    const postKind = live.kind === 'returning' && rule === 'gho' ? 'returning' : 'new';
    try {
      await postAssignChatter({ caseId: c.Id, userId, kind: postKind });
    } catch (err) {
      await store.appendLog('chatter-failed', { caseId: c.Id, caseNumber: c.CaseNumber, userId, user: e.name, detail: err.message, by: actor(), profile: app.profileName });
      toast(`${c.CaseNumber} assigned, but the Chatter post failed: ${err.message}`, 'bad');
    }
  } catch (err) {
    const ex = await explainAssignError(err, c, e);
    app.board.done.set(c.Id, { error: ex.short });
    showAssignError(ex, c, userId);
    await store.appendLog('assign-failed', { caseId: c.Id, caseNumber: c.CaseNumber, userId, user: e.name, detail: err.message, by: actor(), profile: app.profileName });
  } finally {
    if (claimed) await store.release(app.profileName, c.Id, userId);
    app.busy = false;
    renderBoard();
  }
}

// Plain-language reason for a failed Assign: { title, what, field, fix, short, raw }.
let caseFields = null;
// Lookup fields to fix: [{ name, label, target, id, display }]. Uses the fields OrgCS named; if it named
// none, every lookup field on Case that has a lookup filter and a value on this case.
async function lookupFieldsToFix(caseId, named) {
  try {
    caseFields ||= (await describe('Case')).fields || [];
  } catch { caseFields = []; }
  const byName = new Map(caseFields.map((f) => [f.name, f]));
  const list = named.length ? named.map((n) => byName.get(n) || { name: n, label: n })
    : caseFields.filter((f) => f.type === 'reference' && f.filteredLookupInfo && f.name !== 'OwnerId');
  if (!list.length) return [];
  const rel = (f) => (f.relationshipName ? `${f.relationshipName}.Name` : null);
  let rec = {};
  const cols = (withNames) => [...new Set(list.flatMap((f) => [f.name, withNames && rel(f)].filter(Boolean)))].join(', ');
  try {
    [rec] = await queryAll(`SELECT ${cols(true)} FROM Case WHERE Id IN (${idList([caseId])})`);
  } catch {
    try { [rec] = await queryAll(`SELECT ${cols(false)} FROM Case WHERE Id IN (${idList([caseId])})`); } catch { rec = {}; }
  }
  rec ||= {};
  return list
    .filter((f) => named.length || rec[f.name])
    .map((f) => {
      const id = rec[f.name] || '';
      const nm = f.relationshipName ? rec[f.relationshipName]?.Name : '';
      return { name: f.name, label: f.label || f.name, target: f.referenceTo?.[0] || '', id, display: id ? (nm ? `${nm} (${id})` : id) : '' };
    });
}

const fieldLine = (f) => `${f.label} (${f.name})${f.display ? ` — current value: ${f.display}` : ''}`;

async function explainAssignError(err, c, e) {
  const raw = `${err.code ? `[${err.code}] ` : ''}${err.message || err}`;
  const who = e?.name || 'the engineer';
  const base = { raw, field: '' };
  if (err.code === 'LOOKUP_FILTER') {
    const named = [...new Set((err.details || []).flatMap((d) => d.fields || []))];
    const pick = await lookupFieldsToFix(c.Id, named);
    const fields = pick.map(fieldLine);
    return {
      ...base,
      pick,
      title: `OrgCS Blocked The Owner Change On ${c.CaseNumber}`,
      what: `The case was NOT assigned to ${who}. OrgCS re-checks every lookup field on the case when it is saved, and one of them holds a value its lookup filter no longer allows. Pick a valid value below to fix it and assign in one step, or fix it in OrgCS.`,
      field: !fields.length ? 'OrgCS did not say which field, and no filtered lookup field on this case has a value. Check the lookup fields on the case in OrgCS.'
        : named.length ? `Field to fix:\n${fields.join('\n')}`
        : `OrgCS did not name the field. One of these lookup fields (they have lookup filters) is the likely cause:\n${fields.join('\n')}`,
      fix: pick.length ? 'Pick a new value below (the list comes from OrgCS and follows the lookup filter) and click Save Field & Assign. Or open the case in OrgCS, fix the field there, then click Assign again.'
        : 'Open the case in OrgCS, pick a valid value for that field and save the case, then click Assign again.',
      short: `Not assigned: a lookup field on the case fails its OrgCS filter${pick.length ? ` (${pick.map((f) => `${f.label} (${f.name})`).join(', ')})` : ''}. Fix it, then Assign again.`,
    };
  }
  const known = {
    STALE: ['Case Changed Since The Last Refresh', 'Click Refresh to load the latest cases.'],
    INELIGIBLE: [`${who} Cannot Take Cases`, 'Pick another engineer, or Re-check Status in Setup.'],
    AT_CAPACITY: [`${who} Is At Sev-1 Capacity`, 'Pick another engineer, or raise their Sev-1 cap in Setup.'],
    HIGH_BACKLOG: [`${who} Has A High Backlog`, 'Pick another engineer, or raise their Max Backlog in Setup.'],
    NOT_APPLIED: ['OrgCS Did Not Keep The New Owner', 'A flow, trigger or Omni changed the owner back. Check the case in OrgCS.'],
    SESSION_EXPIRED: ['OrgCS Session Expired', 'Log in to OrgCS in this Chrome profile, then click Assign again.'],
    NO_SESSION: ['Not Signed In To OrgCS', 'Log in to OrgCS in this Chrome profile, then click Assign again.'],
  }[err.code] || ['OrgCS Rejected The Assignment', 'Read the message above. Fix the case in OrgCS if needed, then click Assign again.'];
  return { ...base, title: `${known[0]} (${c.CaseNumber})`, what: `The case was NOT assigned. ${err.message || err}`, fix: known[1], short: `Not assigned: ${err.message || err}` };
}

function showAssignError(ex, c, userId) {
  $('aeTitle').textContent = ex.title;
  $('aeWhat').textContent = ex.what;
  $('aeField').hidden = !ex.field;
  $('aeField').textContent = ex.field;
  $('aeFix').textContent = ex.fix;
  $('aeRaw').textContent = ex.raw;
  $('aeOpen').href = recordUrl(c.Id);
  app.aeCtx = { c, userId, pick: ex.pick || [] };
  renderFixer(c, ex.pick || []);
  const dlg = $('assignErrDlg');
  if (!dlg.open) dlg.showModal();
}

// One OrgCS-backed picker per lookup field to fix. The list follows the field's lookup filter.
function renderFixer(c, pick) {
  const box = $('aeFixer');
  app.aeChoice = {};
  box.hidden = !pick.length;
  $('aeSave').hidden = !pick.length;
  $('aeSave').disabled = true;
  $('aeSave').textContent = pick.length > 1 ? 'Save Fields & Assign' : 'Save Field & Assign';
  $('aeSaveErr').hidden = true;
  box.innerHTML = pick.map((f) => `<div class="ae-pick" data-f="${esc(f.name)}" data-t="${esc(f.target)}">
      <div><b>${esc(f.label)}</b> <span class="muted small">(${esc(f.name)})</span></div>
      <div class="muted small">Current value: ${esc(f.display || 'empty')}</div>
      <input type="search" placeholder="Search ${esc(f.label)} in OrgCS…">
      <ul class="ae-results"><li class="muted small">Loading values from OrgCS…</li></ul>
      <div class="ae-chosen small"></div>
    </div>`).join('');
  for (const el of box.querySelectorAll('.ae-pick')) {
    const f = el.dataset.f;
    const inp = el.querySelector('input');
    const ul = el.querySelector('.ae-results');
    const chosen = el.querySelector('.ae-chosen');
    let seq = 0;
    let h;
    const load = async () => {
      const my = ++seq;
      ul.innerHTML = '<li class="muted small">Searching OrgCS…</li>';
      try {
        const r = await data.lookupOptions(c.Id, f, el.dataset.t, inp.value);
        if (my !== seq) return;
        const short = inp.value.trim().length < 2;
        ul.innerHTML = (r.items.length
          ? r.items.map((x) => `<li><button type="button" class="ae-opt${app.aeChoice[f]?.id === x.id ? ' sel' : ''}" data-id="${esc(x.id)}" data-n="${esc(x.name)}">${esc(x.name)}</button></li>`).join('')
          : `<li class="muted small">${short ? 'Type at least 2 characters to search.' : 'No matching values in OrgCS.'}</li>`)
          + (r.filtered ? '' : '<li class="warn-text small">The OrgCS lookup filter could not be applied to this list, so OrgCS may still refuse a value.</li>');
      } catch (err) {
        if (my === seq) ul.innerHTML = `<li class="err-text small">Could not load values: ${esc(err.message || err)}</li>`;
      }
    };
    inp.oninput = () => { clearTimeout(h); h = setTimeout(load, 350); };
    ul.onclick = (ev) => {
      const b = ev.target.closest('.ae-opt');
      if (!b) return;
      app.aeChoice[f] = { id: b.dataset.id, name: b.dataset.n };
      ul.querySelectorAll('.ae-opt').forEach((x) => x.classList.toggle('sel', x === b));
      chosen.textContent = `New value: ${b.dataset.n}`;
      $('aeSave').disabled = false;
    };
    load();
  }
}

function bindAssignErrDialog() {
  $('aeSave').onclick = async () => {
    const { c, userId, pick } = app.aeCtx || {};
    const ch = app.aeChoice || {};
    const names = Object.keys(ch);
    if (!c || !names.length) return;
    const btn = $('aeSave');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';
    $('aeSaveErr').hidden = true;
    try {
      await data.updateCaseFields(c.Id, Object.fromEntries(names.map((n) => [n, ch[n].id])));
    } catch (err) {
      $('aeSaveErr').textContent = `OrgCS did not save the field: ${err.message || err}`;
      $('aeSaveErr').hidden = false;
      btn.disabled = false;
      btn.textContent = label;
      return;
    }
    for (const n of names) {
      const f = pick.find((x) => x.name === n) || { label: n, display: '' };
      await store.appendLog('case-field', {
        caseId: c.Id, caseNumber: c.CaseNumber, rule: 'fix',
        detail: `${f.label} (${n}): ${f.display || 'empty'} → ${ch[n].name} (${ch[n].id}) · set from the Assign error pop-up`,
        by: actor(), profile: app.profileName, geo: app.profile.geo,
      });
    }
    $('assignErrDlg').close();
    toast(`${c.CaseNumber}: ${names.map((n) => (pick.find((x) => x.name === n)?.label || n)).join(', ')} updated. Assigning again…`, 'ok');
    const stub = { disabled: false, value: '' };
    if (userId) await doAssign(c, userId, stub, { ...stub }, { noConfirm: true });
  };
}

// Header shows the OrgCS user when the browser session works, or a red "Sign In To OrgCS".
async function checkSession(loud = false) {
  const b = $('who');
  try {
    app.me = await userInfo();
    b.textContent = `✓ ${app.me.name}`;
    b.classList.remove('bad-btn');
    b.title = `Signed in to OrgCS (${app.settings.instance}). Click to check again.`;
    if (loud) toast(`OrgCS session OK: ${app.me.name}`, 'ok');
  } catch (err) {
    b.textContent = 'Sign In To OrgCS';
    b.classList.add('bad-btn');
    b.title = `${err.message || err}\nOpen ${app.settings.instance} in this Chrome profile, sign in, then click here.`;
    if (loud) toast(`OrgCS: ${err.message || err}`, 'bad');
  }
}

// ---------- new-case alert ----------
function showNewAlert(title, fresh) {
  $('naTitle').textContent = title;
  const fc = app.forecast;
  $('naList').innerHTML = fresh.slice(0, 8).map((c) => {
    const d = fc?.get(c.Id);
    return `<li><a href="${esc(recordUrl(c.Id))}" target="_blank">${esc(c.CaseNumber)}</a>
      ${c._reopen ? reopenTag(c) : kindTag(c)} <span class="na-sub">${esc(c.Subject || '')}</span>
      ${d?.userId ? `<span class="muted small">→ ${esc(byName(d.userId))}</span>` : ''}</li>`;
  }).join('') + (fresh.length > 8 ? `<li class="muted small">+${fresh.length - 8} more</li>` : '');
  $('newAlert').hidden = false;
}

// Short two-note chime made with Web Audio (no sound file). The page needs one click first (Chrome rule).
let audioCtx = null;
function chime() {
  try {
    audioCtx ||= new AudioContext();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const t = audioCtx.currentTime;
    for (const [f, at] of [[880, 0], [1318.5, 0.16]]) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + at);
      g.gain.exponentialRampToValueAtTime(0.35, t + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.45);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + at);
      o.stop(t + at + 0.5);
    }
  } catch { /* audio unavailable: the pop-up still shows */ }
}

// ---------- live sync ----------
const PULSE_MS = 20 * 1000;

async function livePulse() {
  if (!app.profileName) return;
  app.pulseN = (app.pulseN || 0) + 1;
  if (document.hidden && app.pulseN % 3) return; // background tab: every ~60 s
  try {
    const r = await store.pulse(app.profileName, actor());
    paintOnline(r.online || []);
    const claims = new Map((r.claims || []).map((x) => [x.caseId, x.name]));
    const changedClaims = [...claims].join() !== [...(app.claims || new Map())].join();
    app.claims = claims;
    if (changedClaims && app.board && !$('tab-board').hidden && !app.busy) renderBoard();
    const mine = app.profile?._meta?.version || 0;
    if (r.version && r.version !== mine && !app.busy) {
      await reloadProfile();
      if (!$('tab-board').hidden && app.board) renderBoard();
      if (r.by && app.board) $('boardMeta').textContent = `synced · ${r.by.split('@')[0]} updated ${fmtTime(r.at)}`;
    }
  } catch (err) {
    if (err?.code === 'ERROR' && /Unknown op/.test(err.message)) paintOnline(null, 'Live sync needs the new Apps Script');
  }
}

function paintOnline(list, note) {
  const el = $('onlineBadge');
  if (!list) { el.hidden = true; return; } // older Apps Script: no live sync, nothing to show
  const names = [...new Map(list.map((x) => [x.user, x.name])).values()];
  el.hidden = !names.length;
  el.textContent = `● ${names.length} Online`;
  el.title = `On this profile now:\n${names.join('\n')}`;
}

// ---------- log ----------

async function renderLog() {
  $('logTimeHead').textContent = `Time (${logTz()})`;
  $('logTimeHead').title = 'Saved in UTC. Shown in the time zone picked above; hover a time to see UTC.';
  const f = $('logFilter').value;
  const log = (await store.getLog()).filter((l) => !f || l.kind.startsWith(f)).reverse().slice(0, 1000);
  $('logRows').innerHTML = log.map((l) => `<tr>
    <td class="small nowrap" title="${esc(fmtUtc(l.at))}">${esc(fmtLogTime(l.at))}</td>
    <td>${esc(l.kind)}${l.action ? ` · ${esc(l.action)}` : ''}</td>
    <td>${l.caseId ? `<a href="${esc(recordUrl(l.caseId))}" target="_blank">${esc(l.caseNumber)}</a>` : ''}</td>
    <td>${esc(l.user || '')}</td>
    <td>${esc(l.rule || '')}</td>
    <td class="small">${esc(l.detail || '')}</td>
    <td class="small">${esc(l.by || '')}</td>
  </tr>`).join('') || '<tr><td colspan="7" class="muted">No entries.</td></tr>';
}

async function exportLog() {
  const log = await store.getLog();
  const rows = [['Time (UTC)', `Time (${logTz()})`, 'Kind', 'Action', 'Case', 'Engineer', 'Rule', 'Detail', 'By', 'Profile', 'GEO'],
    ...log.map((l) => [fmtUtc(l.at), fmtLogTime(l.at), l.kind, l.action || '', l.caseNumber || '', l.user || '', l.rule || '', l.detail || '', l.by || '', l.profile || '', l.geo || ''])];
  const blob = new Blob([toCsv(rows)], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `easy-assign-log-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---------- init ----------

async function init() {
  app.settings = await store.getSettings();
  applyTheme();
  const THEMES = { system: '◐ System', light: '☀ Light', dark: '☾ Dark' };
  const order = Object.keys(THEMES);
  const paintThemeBtn = () => { $('themeBtn').textContent = THEMES[themeChoice()]; };
  paintThemeBtn();
  $('themeBtn').onclick = async () => {
    const cur = order.indexOf(themeChoice());
    app.settings.theme = order[(cur + 1) % order.length];
    await store.saveSettings(app.settings);
    applyTheme();
    paintThemeBtn();
  };
  THEME_MQ.addEventListener('change', applyTheme);
  app.filter = app.settings.caseFilter || 'all';
  app.loadView = app.settings.loadView || 'all';
  const syncLoadUi = () => {
    document.querySelectorAll('#loadView button').forEach((btn) => btn.classList.toggle('on', btn.dataset.v === app.loadView));
    const collapsed = !!app.settings.loadCollapsed;
    document.querySelector('.split').classList.toggle('load-collapsed', collapsed);
    $('loadToggle').innerHTML = collapsed ? '<span class="chev">«</span>' : 'Collapse <span class="chev">»</span>';
    $('loadToggle').title = collapsed ? 'Expand Team Capacity' : 'Collapse Team Capacity to the side';
    $('loadToggle').setAttribute('aria-expanded', String(!collapsed));
  };
  syncLoadUi();
  $('draftGoSetup').onclick = () => showTab('setup');
  $('boardTitle').onclick = () => showTab('setup');
  $('legendToggle').onclick = () => {
    const lg = $('loadLegend');
    lg.hidden = !lg.hidden;
    $('legendToggle').setAttribute('aria-expanded', String(!lg.hidden));
    $('legendToggle').classList.toggle('on', !lg.hidden);
  };
  $('planList').onchange = () => guard(() => setPlans([...$('planList').querySelectorAll('input:checked')].map((x) => x.value)), 'Success Plan');
  $('planAll').onclick = () => guard(() => setPlans([]), 'Success Plan');
  document.addEventListener('click', (ev) => { if (!ev.target.closest('#planFilter')) $('planFilter').open = false; });
  $('loadView').onclick = async (ev) => {
    const v = ev.target.closest('button')?.dataset.v;
    if (!v || v === app.loadView) return;
    app.loadView = v;
    app.settings.loadView = v;
    await store.saveSettings(app.settings);
    syncLoadUi();
    if (app.board) renderLoad();
  };
  const panes = () => (app.settings.panes ||= { unassigned: true, today: true });
  const syncPanes = () => {
    for (const el of document.querySelectorAll('.pane')) {
      const open = panes()[el.dataset.pane] !== false;
      el.classList.toggle('collapsed', !open);
      el.querySelector('.pane-toggle').setAttribute('aria-expanded', String(open));
    }
  };
  syncPanes();
  // Setup: top (Scope + Managers) and Roster share the height 50/50; either can collapse to its header.
  const secs = () => (app.settings.setupSecs ||= { top: true, roster: true });
  const syncSecs = () => {
    const tab = $('tab-setup');
    for (const k of ['top', 'roster']) tab.classList.toggle(`sec-${k}-collapsed`, secs()[k] === false);
    for (const h of document.querySelectorAll('.sec-head')) h.querySelector('.sec-toggle').setAttribute('aria-expanded', String(secs()[h.dataset.sec] !== false));
  };
  syncSecs();
  for (const h of document.querySelectorAll('.sec-head')) {
    h.onclick = async () => {
      secs()[h.dataset.sec] = secs()[h.dataset.sec] === false;
      await store.saveSettings(app.settings);
      syncSecs();
    };
  }
  for (const el of document.querySelectorAll('.pane')) {
    el.querySelector('.pane-head').onclick = async (ev) => {
      if (ev.target.closest('a, input, select, .seg')) return;
      panes()[el.dataset.pane] = panes()[el.dataset.pane] === false;
      await store.saveSettings(app.settings);
      syncPanes();
    };
  }
  const toggleLoad = async () => {
    app.settings.loadCollapsed = !app.settings.loadCollapsed;
    await store.saveSettings(app.settings);
    syncLoadUi();
  };
  $('loadToggle').onclick = (ev) => { ev.stopPropagation(); toggleLoad(); };
  // Collapsed strip: a click anywhere on it expands the panel.
  $('loadPanel').onclick = () => { if (app.settings.loadCollapsed) toggleLoad(); };
  app.geoView = ['all', 'reopen'].includes(app.settings.geoView) ? app.settings.geoView : 'mine';
  $('confirmAssign').checked = app.settings.confirmAssign !== false;
  $('confirmAssign').onchange = async () => { app.settings.confirmAssign = $('confirmAssign').checked; await store.saveSettings(app.settings); };
  $('geoView').onclick = async (ev) => {
    const v = ev.target.closest('button')?.dataset.v;
    if (!v || v === app.geoView) return;
    app.geoView = v;
    app.settings.geoView = v;
    await store.saveSettings(app.settings);
    renderBoard();
  };
  $('caseFilter').onclick = async (ev) => {
    const f = ev.target.closest('button')?.dataset.f;
    if (!f || f === app.filter) return;
    app.filter = f;
    app.settings.caseFilter = f;
    await store.saveSettings(app.settings);
    renderBoard();
  };
  setInstance(app.settings.instance);
  let startErr = null;
  try {
    await loadProfile(app.settings.activeProfile);
  } catch (err) {
    // Shared sheet unreachable: show the error; nothing is kept locally, so nothing can drift.
    startErr = err;
    app.profileName = app.settings.activeProfile;
    app.profile = store.newProfile();
    paintStorage();
    toast(`Shared sheet: ${err.message}`, 'bad');
  }

  document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => showTab(b.dataset.tab); });
  $('profileSelect').onchange = async () => { await loadProfile($('profileSelect').value); showTab('board'); };
  bindProfileDialog();
  $('saveWeb').onclick = () => guard(saveToWeb, 'Save To Web');

  $('discardDraft').onclick = () => guard(discardDraft, 'Discard');

  bindSetup();
  $('refreshBoard').onclick = () => guard(() => refreshBoard(), 'Refresh');
  $('logFilter').onchange = renderLog;
  $('logTz').innerHTML = LOG_TZ_CHOICES.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join('');
  $('logTz').value = LOG_TZ_CHOICES.some(([v]) => v === app.settings.logTz) ? app.settings.logTz : '';
  $('logTz').onchange = async () => {
    app.settings.logTz = $('logTz').value;
    await store.saveSettings(app.settings); // this browser only; never sent to the shared sheet
    renderLog();
  };
  $('exportLog').onclick = exportLog;

  chrome.notifications?.onClicked.addListener(async (id) => {
    chrome.notifications.clear(id);
    const tab = await chrome.tabs.getCurrent();
    if (tab) { await chrome.tabs.update(tab.id, { active: true }); await chrome.windows.update(tab.windowId, { focused: true }); }
    showTab('board');
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = 'Easy Assign'; });

  // Live sync: every 20 s tell the sheet we are here, learn who else is, and pick up saves by
  // others at once (rotation, roster) without waiting for the 5-minute OrgCS refresh.
  setInterval(() => livePulse(), PULSE_MS);
  livePulse();

  // New-case alert
  app.settings.alertSound ??= true;
  $('alertSound').checked = app.settings.alertSound;
  $('alertSound').onchange = async () => { app.settings.alertSound = $('alertSound').checked; await store.saveSettings(app.settings); if (app.settings.alertSound) chime(); };
  const closeAlert = () => { $('newAlert').hidden = true; document.title = 'Easy Assign'; };
  $('naClose').onclick = closeAlert;
  $('naView').onclick = async () => {
    closeAlert();
    // Fresh cases only in the Reopened section: open it so they are visible.
    const sec = app.board ? sections(app.board) : null;
    if (sec && app.freshIds && !sec.mine.some((c) => app.freshIds.has(c.Id)) && sec.reopen.some((c) => app.freshIds.has(c.Id))) {
      app.geoView = 'reopen';
      app.settings.geoView = 'reopen';
      await store.saveSettings(app.settings);
    }
    showTab('board');
    const first = document.querySelector('#caseRows tr.fresh');
    first?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };
  // Unlock audio on the first click so the chime can play later (Chrome autoplay rule).
  document.addEventListener('pointerdown', () => { try { audioCtx ||= new AudioContext(); audioCtx.resume(); } catch { /* ignore */ } }, { once: true });

  app.timer = setInterval(() => {
    if ($('autoRefresh').checked && app.board) guard(() => refreshBoard({ quiet: true }), 'Auto-refresh');
  }, AUTO_MS);
  // The 2 h rules (new / reopened) move cases between sections between refreshes.
  setInterval(() => {
    if (!app.board || app.busy || $('tab-board').hidden) return;
    if (sectionKey(sections(app.board)) !== app.secKey) renderBoard();
  }, 60 * 1000);

  checkSession();
  showTab(!startErr && app.profile.roster.length ? 'board' : 'setup');
}

init();
