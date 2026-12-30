// OrgCS reads/writes used by Easy Assign.
import { queryAll, patch, idList, chunk, soqlStr, soqlLike, sameId, SfError, describe, uiGet, uiPost } from './sf.js';
import { isJpUser, OUT_OF_SCOPE } from './geo.js';
import { buildLoad, addBacklog } from './engine.js';

export const SEV1 = 'Level 1 - Critical';
const USER_FIELDS = 'Id, Name, Email, ManagerId, Manager.Name, IsActive, IsManager__c, Title, Support_Region__c, Engineer_Shift__c, TimeZoneSidKey';

// Runs build() over id chunks. On QUERY_TIMEOUT the chunk is halved and retried (down to 25 ids).
async function inChunks(ids, build, size = 200) {
  const out = [];
  for (const part of chunk(ids, size)) {
    try {
      out.push(...(await queryAll(build(idList(part)))));
    } catch (err) {
      if (err?.code !== 'QUERY_TIMEOUT' || part.length <= 25) throw err;
      out.push(...(await inChunks(part, build, Math.ceil(part.length / 2))));
    }
  }
  return out;
}

// Support managers only: active managers of active, shift-assigned (non-JP) engineers.
// IsManager__c alone returns ~14k org-wide users, which truncated the list alphabetically.
export async function fetchManagers() {
  const rows = await queryAll(
    "SELECT ManagerId, Manager.Name mgrName, COUNT(Id) c FROM User WHERE IsActive = true AND UserType = 'Standard' " +
    "AND Manager.IsActive = true AND Engineer_Shift__c != null AND Engineer_Shift__c != 'JAPAN' " +
    'GROUP BY ManagerId, Manager.Name ORDER BY Manager.Name LIMIT 2000',
  );
  return rows.map((r) => ({ Id: r.ManagerId, Name: r.mgrName, teamSize: Number(r.c) || 0 }));
}

// Every active value of the two Case region picklists (live from OrgCS).
export async function fetchRegions() {
  const d = await describe('Case');
  const vals = new Set();
  for (const f of d.fields || []) {
    if (f.name !== 'Preferred_Shift__c') continue; // GHO target shifts
    for (const v of f.picklistValues || []) if (v.active !== false && v.value && !OUT_OF_SCOPE.has(v.value)) vals.add(v.value);
  }
  return [...vals].sort();
}

export function fetchTaxonomy() {
  return queryAll(
    'SELECT Id, Name, Product__c, Topic__c, Skill_Queue_Name__c FROM CaseRoutingTaxonomy__c WHERE Active__c = true ORDER BY Name LIMIT 2000',
  );
}

// All direct reports, active or not. Status is checked live via fetchUserStatus.
export async function fetchTeams(managerIds) {
  if (!managerIds.length) return [];
  const rows = await inChunks(managerIds, (ids) =>
    `SELECT ${USER_FIELDS} FROM User WHERE ManagerId IN (${ids}) AND UserType = 'Standard' ORDER BY Name`,
  );
  return rows.filter((u) => !isJpUser(u));
}

export const isSwarmLead = (title) => /swarm\s*lead/i.test(String(title || ''));

export async function fetchUserStatus(userIds) {
  const status = {};
  if (!userIds.length) return status;
  const users = await inChunks(userIds, (ids) => `SELECT Id, IsActive, IsManager__c, Title, Engineer_Shift__c, Support_Region__c FROM User WHERE Id IN (${ids})`);
  const frozen = await inChunks(userIds, (ids) => `SELECT UserId FROM UserLogin WHERE IsFrozen = true AND UserId IN (${ids})`);
  // Excluded roles: manager = flagged IsManager__c or has active direct reports;
  // swarm lead = Title contains "Swarm Lead" (Swarm Lead, Principal / Senior Principal Swarm Lead).
  const reports = await inChunks(userIds, (ids) =>
    `SELECT ManagerId, COUNT(Id) c FROM User WHERE IsActive = true AND UserType = 'Standard' AND ManagerId IN (${ids}) GROUP BY ManagerId`);
  const frozenSet = new Set(frozen.map((r) => r.UserId));
  const mgrSet = new Set(reports.map((r) => r.ManagerId));
  for (const id of userIds) status[id] = { inactive: true, frozen: false, manager: false, swarmLead: false };
  for (const u of users) {
    status[u.Id] = {
      inactive: !u.IsActive, frozen: frozenSet.has(u.Id), manager: !!u.IsManager__c || mgrSet.has(u.Id),
      swarmLead: isSwarmLead(u.Title), title: u.Title || '',
      // Kept current so shift changes in OrgCS reach the shift gate on the next refresh.
      shift: u.Engineer_Shift__c || '', region: u.Support_Region__c || '',
    };
  }
  return status;
}

export async function findUsers({ emails = [], names = [] }) {
  const out = [];
  for (const part of chunk(emails, 100)) {
    if (!part.length) continue;
    out.push(...(await queryAll(`SELECT ${USER_FIELDS} FROM User WHERE UserType = 'Standard' AND Email IN (${part.map(soqlStr).join(',')})`)));
  }
  for (const part of chunk(names, 100)) {
    if (!part.length) continue;
    out.push(...(await queryAll(`SELECT ${USER_FIELDS} FROM User WHERE UserType = 'Standard' AND Name IN (${part.map(soqlStr).join(',')})`)));
  }
  return out;
}

const CASE_FIELDS = 'Id, CaseNumber, Subject, Account.Name, Status, CreatedDate, LastModifiedDate, GHO__c, GHO_Type__c, Preferred_Shift__c, Support_Region__c, ' +
  'CaseRoutingTaxonomy__c, CaseRoutingTaxonomy_Name__c, Case_Support_level__c, Reopen_count__c, OwnerId, Owner.Name, Owner.Type';

export function fetchQueueCases(taxonomyIds) {
  if (!taxonomyIds.length) return Promise.resolve([]);
  return inChunks(taxonomyIds, (ids) =>
    `SELECT ${CASE_FIELDS} FROM Case ` +
    `WHERE IsClosed = false AND Severity_Level__c = ${soqlStr(SEV1)} AND Owner.Type = 'Queue' AND CaseRoutingTaxonomy__c IN (${ids}) ` +
    'ORDER BY CreatedDate LIMIT 1000',
  );
}

// Latest Case Routing Log per case that set a shift (any Transfer Reason). Agents often hand a case
// over without ticking GHO__c, so the routing log is the reliable record of where it was sent. A later
// entry that leaves the shift blank (e.g. a Topic Change) does not hide an earlier shift change.
export async function fetchLatestRouting(caseIds) {
  const byCase = {};
  if (!caseIds.length) return byCase;
  const rows = await inChunks(caseIds, (ids) =>
    'SELECT Case__c, Transfer_Reason__c, Back_To_Queue__c, Preferred_Shift_Old_Value__c, Preferred_Shift_New_Value__c, CreatedDate, CreatedBy.Name ' +
    `FROM Case_Routing_Log__c WHERE Case__c IN (${ids}) AND Preferred_Shift_New_Value__c != null ORDER BY CreatedDate DESC`,
  );
  for (const r of rows) byCase[r.Case__c] ||= r;
  return byCase;
}

// Current owner of each case: { [caseId]: { id, name } }.
export async function fetchOwners(caseIds) {
  const out = {};
  if (!caseIds.length) return out;
  const rows = await inChunks(caseIds, (ids) => `SELECT Id, OwnerId, Owner.Name FROM Case WHERE Id IN (${ids})`);
  for (const r of rows) out[r.Id] = { id: r.OwnerId, name: r.Owner?.Name || '' };
  return out;
}

export async function fetchOwnerHistory(caseIds) {
  const byCase = {};
  if (!caseIds.length) return byCase;
  const rows = await inChunks(caseIds, (ids) =>
    `SELECT CaseId, OldValue, NewValue, CreatedDate FROM CaseHistory WHERE Field = 'Owner' AND CaseId IN (${ids}) ORDER BY CreatedDate`,
  );
  for (const r of rows) (byCase[r.CaseId] ||= []).push(r);
  return byCase;
}

// Owner changes made today (since sinceIso) on Sev 1s in the selected Product & Topics.
// Two steps: CaseHistory filtered through Case.CaseRoutingTaxonomy__c times out on wide scopes,
// so first find the Sev 1s touched today (Case index), then read their owner history by CaseId.
// NewValue cannot be filtered in SOQL, so roster matching happens in the caller.
// Sev 1s now owned by any of userIds and touched since sinceIso (any Product & Topic, Success Plan or GEO),
// with their Owner changes since then.
export async function fetchTodayOwnerChanges(userIds, sinceIso) {
  if (!userIds.length) return [];
  const cases = await inChunks(userIds, (ids) =>
    'SELECT Id, CaseNumber, Subject, Account.Name, CreatedDate, CaseRoutingTaxonomy_Name__c, Case_Support_level__c, GHO__c, Preferred_Shift__c, Support_Region__c, Reopen_count__c, OwnerId, Owner.Type FROM Case ' +
    `WHERE Severity_Level__c = ${soqlStr(SEV1)} AND OwnerId IN (${ids}) AND LastModifiedDate >= ${sinceIso} LIMIT 2000`,
  );
  if (!cases.length) return [];
  const byId = new Map(cases.map((c) => [c.Id, c]));
  const rows = await inChunks(cases.map((c) => c.Id), (ids) =>
    'SELECT CaseId, OldValue, NewValue, CreatedDate, CreatedBy.Name FROM CaseHistory ' +
    `WHERE Field = 'Owner' AND CreatedDate >= ${sinceIso} AND CaseId IN (${ids}) ORDER BY CreatedDate DESC`,
  );
  return rows
    .map((r) => ({ ...r, Case: byId.get(r.CaseId) }))
    .sort((a, b) => String(b.CreatedDate).localeCompare(String(a.CreatedDate)));
}

// Closed status values (CaseStatus.IsClosed), read once per session.
let closedStatuses = null;
async function fetchClosedStatuses() {
  closedStatuses ||= new Set((await queryAll('SELECT ApiName FROM CaseStatus WHERE IsClosed = true LIMIT 200')).map((r) => r.ApiName));
  return closedStatuses;
}

// Open Sev 1s in the Product & Topics reopened since sinceIso (any owner). Reopen_count__c > 0 narrows
// the read; the reopen time is the latest CaseHistory Status change out of a closed status.
// Returns cases with _reopenAt set.
export async function fetchReopened(taxonomyIds, sinceIso) {
  if (!taxonomyIds.length) return [];
  const cases = await inChunks(taxonomyIds, (ids) =>
    `SELECT ${CASE_FIELDS} FROM Case WHERE IsClosed = false AND Severity_Level__c = ${soqlStr(SEV1)} AND Reopen_count__c > 0 ` +
    `AND CaseRoutingTaxonomy__c IN (${ids}) AND LastModifiedDate >= ${sinceIso} LIMIT 500`,
  );
  if (!cases.length) return [];
  const at = await fetchReopenTimes(cases.map((c) => c.Id), sinceIso);
  return cases.filter((c) => at[c.Id]).map((c) => ({ ...c, _reopenAt: at[c.Id] }));
}

// Latest reopen (Status change out of a closed status) since sinceIso: { [caseId]: ISO }.
export async function fetchReopenTimes(caseIds, sinceIso) {
  const at = {};
  if (!caseIds.length) return at;
  const closed = await fetchClosedStatuses();
  const rows = await inChunks(caseIds, (ids) =>
    `SELECT CaseId, OldValue, NewValue, CreatedDate FROM CaseHistory WHERE Field = 'Status' AND CreatedDate >= ${sinceIso} AND CaseId IN (${ids}) ORDER BY CreatedDate DESC`,
  );
  for (const r of rows) if (!at[r.CaseId] && closed.has(String(r.OldValue)) && !closed.has(String(r.NewValue))) at[r.CaseId] = r.CreatedDate;
  return at;
}

export async function fetchLoad(userIds) {
  if (!userIds.length) return {};
  const rows = await inChunks(userIds, (ids) =>
    `SELECT OwnerId, Status, COUNT(Id) c FROM Case WHERE IsClosed = false AND Severity_Level__c = ${soqlStr(SEV1)} AND OwnerId IN (${ids}) GROUP BY OwnerId, Status`,
  );
  return addBacklog(buildLoad(rows, userIds), await fetchBacklogRows(userIds), userIds);
}

// Every open case each user owns, any severity, by Status.
function fetchBacklogRows(userIds) {
  return inChunks(userIds, (ids) =>
    `SELECT OwnerId, Status, COUNT(Id) c FROM Case WHERE IsClosed = false AND OwnerId IN (${ids}) GROUP BY OwnerId, Status`,
  );
}

export async function fetchBacklog(userIds) {
  if (!userIds.length) return {};
  const load = addBacklog({}, await fetchBacklogRows(userIds), userIds);
  return Object.fromEntries(Object.entries(load).map(([id, l]) => [id, l.backlog]));
}

async function readCase(caseId) {
  const [c] = await queryAll(`SELECT Id, CaseNumber, OwnerId, Owner.Type, Owner.Name, IsClosed FROM Case WHERE Id IN (${idList([caseId])})`);
  if (!c) throw new SfError('NOT_FOUND', 'Case not found.');
  return c;
}

// Re-checks the case and engineer, writes OwnerId, then re-reads to confirm.
// expectOwner: a reopened case owned by a person off the roster may be reassigned, but only while that
// person still owns it (as shown at the last refresh).
export async function assignCase({ caseId, userId, cap, backlog = null, expectOwner = null }) {
  const before = await readCase(caseId);
  if (before.IsClosed) throw new SfError('STALE', `Case ${before.CaseNumber} is closed.`);
  if (before.Owner?.Type !== 'Queue' && !(expectOwner && sameId(before.OwnerId, expectOwner))) {
    throw new SfError('STALE', expectOwner
      ? `Owner changed to ${before.Owner?.Name || before.OwnerId} since the last refresh.`
      : `Case ${before.CaseNumber} was already taken by ${before.Owner?.Name || before.OwnerId}.`);
  }

  const st = (await fetchUserStatus([userId]))[userId];
  if (st.inactive) throw new SfError('INELIGIBLE', 'Engineer is inactive.');
  if (st.frozen) throw new SfError('INELIGIBLE', 'Engineer is frozen.');
  const load = (await fetchLoad([userId]))[userId];
  if (cap != null && load.active >= cap) throw new SfError('AT_CAPACITY', `Engineer is at Sev-1 capacity (${load.active}/${cap}).`);
  if (backlog != null && load.backlog.total > backlog) throw new SfError('HIGH_BACKLOG', `Engineer has a high backlog (${load.backlog.total}/${backlog}).`);

  await patch('Case', caseId, { OwnerId: userId });
  const after = await readCase(caseId);
  if (!sameId(after.OwnerId, userId)) {
    throw new SfError('NOT_APPLIED', `Owner did not change (now ${after.Owner?.Name || after.OwnerId}). A trigger, flow or Omni may have overridden it.`);
  }
  return { case: after, fromQueue: before.Owner?.Name };
}

// Values a Case lookup field may take, from OrgCS. Uses the UI API lookups resource with the case as the
// source record (plus the filter's controlling fields), so OrgCS applies the field's lookup filter.
// Falls back to a plain name search on the target object (filter not applied) if the UI API fails.
// Returns { items: [{ id, name }], filtered }.
let caseInfo = null;
export async function lookupOptions(caseId, field, target, q = '') {
  const term = String(q || '').trim();
  try {
    caseInfo ||= await uiGet('/object-info/Case');
    const fi = caseInfo.fields?.[field] || {};
    const ctl = (fi.filteredLookupInfo?.controllingFields || []).filter((n) => n !== 'Id');
    const src = { Id: caseId };
    if (ctl.length) {
      const [r] = await queryAll(`SELECT ${ctl.join(', ')} FROM Case WHERE Id IN (${idList([caseId])})`);
      for (const n of ctl) src[n] = r?.[n] ?? null;
    }
    const qs = new URLSearchParams({ pageSize: '25', searchType: term.length >= 2 ? 'Search' : 'Recent' });
    if (term.length >= 2) qs.set('q', term);
    const t = target || fi.referenceToInfos?.[0]?.apiName;
    if (t) qs.set('targetApiName', t);
    const body = await uiPost(`/lookups/Case/${field}?${qs}`, { sourceRecord: { fields: src } });
    const recs = Array.isArray(body?.records) ? body.records : Object.values(body?.lookupResults || {}).flatMap((x) => x?.records || []);
    const nameOf = (r) => r.fields?.Name?.displayValue || r.fields?.Name?.value
      || Object.values(r.fields || {}).map((v) => v?.displayValue || (typeof v?.value === 'string' ? v.value : '')).find(Boolean) || r.id;
    return { items: recs.map((r) => ({ id: r.id, name: nameOf(r) })), filtered: true };
  } catch (err) {
    if (!target || err?.code === 'SESSION_EXPIRED' || err?.code === 'NO_SESSION') throw err;
    const where = term.length >= 2 ? ` WHERE Name LIKE ${soqlLike(term)}` : '';
    const rows = await queryAll(`SELECT Id, Name FROM ${target}${where} ORDER BY Name LIMIT 25`);
    return { items: rows.map((r) => ({ id: r.Id, name: r.Name })), filtered: false };
  }
}

// Sets lookup values the user picked on the case (only the fields given).
export const updateCaseFields = (caseId, values) => patch('Case', caseId, values);
