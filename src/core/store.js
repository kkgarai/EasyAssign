// Storage. Profiles (roster, rotation, credits, daily counts) and the log live only in the shared
// Google Sheet (web), so every manager sees the same state. Settings (theme, filters, OrgCS URL),
// the 7-day lookup cache and unsaved Setup drafts are per user in chrome.storage.local.
// A draft is only a working copy: nothing in it is used for assignment until Save To Web.
import * as shared from './shared.js';

const DEFAULT_PROFILE = () => ({
  managerIds: [],
  roster: [],
  taxonomyIds: [],
  geo: 'AMER',
  capDefault: 3,
  backlogDefault: 15,
  state: { rotation: { primary: null, all: null }, credits: {}, daily: { date: '', counts: {}, got: {} }, track: {} },
});

export const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const PENDING_MAX = 5000;

async function get(key, fallback) {
  const r = await chrome.storage.local.get(key);
  return r[key] ?? fallback;
}

const set = (key, value) => chrome.storage.local.set({ [key]: value });

// Version of each profile as last read; sent with saves to detect concurrent edits.
const versions = {};
export const versionOf = (name) => versions[name] || 0;

export async function getSettings() {
  return { instance: 'https://orgcs.my.salesforce.com', activeProfile: 'Default', ...(await get('settings', {})) };
}

export const saveSettings = (s) => set('settings', s);

export async function getProfiles() {
  const r = await shared.call('list');
  const out = {};
  for (const p of r.profiles) {
    out[p.name] = { id: p.id || '', by: p.by, at: p.at };
    versions[p.name] = p.version;
  }
  if (!Object.keys(out).length) out.Default = {};
  return out;
}

export async function getProfile(name) {
  const r = await shared.call('get', { name });
  versions[name] = r.version || 0;
  return { ...DEFAULT_PROFILE(), ...(r.profile || {}), _meta: { version: r.version || 0, by: r.by || '', at: r.at || '', rosterId: r.rosterId || '' } };
}

// Throws SharedError code CONFLICT (with .latest) if someone saved in between.
export async function saveProfile(name, profile, { force = false } = {}) {
  const clean = { ...profile };
  delete clean._meta;
  const r = await shared.call('save', { name, profile: clean, base: versionOf(name), force });
  versions[name] = r.version;
  return { version: r.version, by: r.by, at: r.at, rosterId: r.rosterId || '' };
}

// Atomic rename on the server: same row, same Roster Id, new name.
export async function renameProfile(from, to) {
  const r = await shared.call('rename', { from, to });
  versions[to] = r.version;
  delete versions[from];
  const d = await getDraft(from);
  if (d) { await saveDraft(to, d); await clearDraft(from); }
  return r;
}

// ---- local Setup drafts (one per profile) ----
export async function getDraft(name) {
  return (await get('drafts', {}))[name] || null;
}

export async function saveDraft(name, draft) {
  const all = await get('drafts', {});
  all[name] = draft;
  await set('drafts', all);
}

export async function clearDraft(name) {
  const all = await get('drafts', {});
  if (!(name in all)) return;
  delete all[name];
  await set('drafts', all);
}

export async function deleteProfile(name) {
  await shared.call('delete', { name });
  delete versions[name];
  await clearDraft(name);
}

export const newProfile = DEFAULT_PROFILE;

export async function cached(key, loader, { force = false } = {}) {
  const cache = await get('cache', {});
  const hit = cache[key];
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return { data: hit.data, at: hit.at, fromCache: true };
  const data = await loader();
  cache[key] = { at: Date.now(), data };
  await set('cache', cache);
  return { data, at: cache[key].at, fromCache: false };
}

// Entries that fail to send are queued locally and sent with the next entry.
export const appendLog = (kind, entry) => appendLogs([{ kind, ...entry }]);

// Several entries in one call (e.g. the queued Setup changes sent on Save To Web).
export async function appendLogs(entries) {
  if (!entries.length) return;
  // Always UTC ISO (…Z); the Apps Script stores it as plain text.
  const now = new Date().toISOString();
  const toUtc = (v) => { const d = new Date(v || now); return Number.isNaN(d.getTime()) ? now : d.toISOString(); };
  const rows = entries.map((e) => ({ ...e, at: toUtc(e.at) }));
  const pending = [...(await get('pendingLog', [])), ...rows];
  try {
    await shared.call('log', { entries: pending });
    await set('pendingLog', []);
  } catch (err) {
    await set('pendingLog', pending.slice(-PENDING_MAX));
    console.warn('Log not sent to the shared sheet; queued locally', err);
  }
}

export const pendingLogCount = async () => (await get('pendingLog', [])).length;

// Assignments written to OrgCS whose shared-sheet save failed: { [profile]: [{ caseId, userId, decision, at }] }.
// Replayed into the profile state on the next refresh, then cleared.
export async function getPendingCommits(name) { return (await get('pendingCommits', {}))[name] || []; }
export async function setPendingCommits(name, list) {
  const all = await get('pendingCommits', {});
  if (list.length) all[name] = list; else delete all[name];
  await set('pendingCommits', all);
}

export async function getLog() {
  return (await shared.call('getLog', { limit: 1000 })).entries;
}

// ---- live sync (Live tab): presence, version check, assign claims ----
export const pulse = (name, me) => shared.call('pulse', { profile: name, name: me });
// An older Apps Script without claims answers "Unknown op": assign still works, just without the lock.
export const claim = (name, caseId, userId, me) => shared.call('claim', { profile: name, caseId, userId, name: me })
  .catch((err) => { if (/Unknown op/.test(err?.message || '')) return { unsupported: true }; throw err; });
export const release = (name, caseId, userId) => shared.call('release', { profile: name, caseId, userId }).catch(() => {});
