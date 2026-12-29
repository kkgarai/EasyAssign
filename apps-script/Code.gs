/**
 * @OnlyCurrentDoc
 */
// Easy Assign shared store. MUST be bound to the sheet (open the sheet -> Extensions -> Apps Script).
// Access is limited to that one spreadsheet: scope spreadsheets.currentonly (see appsscript.json).
// It cannot open any other file in the owner's Drive.
// Deploy -> New deployment -> Web app. Execute as: Me. Who has access: Anyone within Salesforce.
// Copy the /exec URL into Easy Assign -> Setup -> Shared Google Sheet.
//
// Tabs (created automatically):
//   Roster Id: every profile/roster gets a stable id (R-001, R-002, …) on first save. It is kept on
//              rename, and is the first column of Profiles and Roster and the last column of Log.
//   Profiles : one row per profile. Version is bumped on every save; saves with an old version are
//              rejected (CONFLICT) so two managers cannot overwrite each other.
//   Roster   : readable copy of each profile's roster (rewritten on save). Do not edit; edit in the tool.
//   Log      : append-only audit log of assignments and roster changes.
//   Live     : hidden scratch tab for short-lived claims (who is assigning which case / engineer)
//              and presence (who has the profile open). Rows expire on their own; safe to clear.

// Bound sheet only. Guard: refuse to run if bound to any other file.
// Paste the ID of YOUR sheet (the part between /d/ and /edit in its URL).
var SHEET_ID = 'PASTE_YOUR_SHEET_ID_HERE';
var DOMAIN = 'salesforce.com';
function book() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss || ss.getId() !== SHEET_ID) throw new Error('Script is not bound to the Easy Assign shared sheet.');
  return ss;
}

// Optional allowlist: if the "Access" tab has emails in column A (header in row 1), only they may call.
// Empty or missing tab = any signed-in @salesforce.com user (the web app is already domain-restricted).
function authorize(email) {
  if (!email || email.toLowerCase().split('@')[1] !== DOMAIN) {
    var e = new Error('Access denied: sign in with your @' + DOMAIN + ' Google account.');
    e.code = 'FORBIDDEN';
    throw e;
  }
  var sh = book().getSheetByName('Access');
  if (!sh || sh.getLastRow() < 2) return;
  var list = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues()
    .map(function (r) { return String(r[0]).trim().toLowerCase(); }).filter(String);
  if (list.length && list.indexOf(email.toLowerCase()) < 0) {
    var d = new Error('Access denied: ' + email + ' is not on the Easy Assign access list.');
    d.code = 'FORBIDDEN';
    throw d;
  }
}

var SHEETS = { profiles: 'Profiles', roster: 'Roster', log: 'Log', live: 'Live' };
var LIVE_HEAD = ['Type', 'Profile', 'Key', 'Google user', 'Name', 'Expires'];
var CLAIM_MS = 90 * 1000;   // a claim covers the confirm dialog + the OrgCS write
var ONLINE_MS = 75 * 1000;  // presence lasts ~3 missed pulses
var PROFILE_HEAD = ['Roster Id', 'Name', 'Version', 'Updated by', 'Updated at (UTC)', 'GEO', 'Roster size', 'Data'];
var ROSTER_HEAD = ['Roster Id', 'Profile', 'Order', 'Name', 'Email', 'Role', 'Removed reason', 'Capacity override', 'User Id'];
var LOG_HEAD = ['Time (UTC)', 'Kind', 'Action', 'Case', 'Case Id', 'Engineer', 'Engineer Id', 'Rule', 'Detail', 'By', 'Profile', 'GEO', 'Google user', 'Roster Id'];
var LOG_KEYS = ['at', 'kind', 'action', 'caseNumber', 'caseId', 'user', 'userId', 'rule', 'detail', 'by', 'profile', 'geo', 'googleUser', 'rosterId'];
var CHUNK = 45000; // a cell holds 50k chars; long profiles spill into the next columns

function doPost(e) {
  return respond(function () { return run(JSON.parse((e.postData && e.postData.contents) || '{}')); });
}

function doGet() {
  return respond(function () { return run({ op: 'ping' }); });
}

function respond(fn) {
  var body;
  try {
    body = fn();
    body.ok = true;
  } catch (err) {
    body = { ok: false, code: err.code || 'ERROR', error: String(err.message || err), latest: err.latest || null };
  }
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
}

function run(p) {
  var user = Session.getActiveUser().getEmail();
  authorize(user);
  ensureSchema();
  switch (p.op) {
    case 'ping': return { user: user, sheet: book().getName() };
    case 'list': return { profiles: profileRows().rows.map(function (r) { return { id: r.id, name: r.name, version: r.version, by: r.by, at: iso(r.at) }; }) };
    case 'get': return getProfile(p.name);
    case 'save': return locked(function () { return saveProfile(p, user); });
    case 'delete': return locked(function () { return deleteProfile(p, user); });
    case 'rename': return locked(function () { return renameProfile(p, user); });
    case 'log': return locked(function () { return appendLog(p.entries || [], user); });
    case 'getLog': return { entries: readLog(Number(p.limit) || 1000) };
    case 'pulse': return locked(function () { return pulse(p, user); });
    case 'claim': return locked(function () { return claim(p, user); });
    case 'release': return locked(function () { return release(p, user); });
    default: throw new Error('Unknown op: ' + p.op);
  }
}

function locked(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function sheet(name, head) {
  var ss = book();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(head);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, head.length).setFontWeight('bold');
  }
  return sh;
}

// One-time upgrade of sheets made before Roster Id existed: insert the id column, extend the Log
// header, and give every existing profile an id. Double-checked under the lock so it runs once.
function headOk(ss) {
  var pr = ss.getSheetByName(SHEETS.profiles);
  var lg = ss.getSheetByName(SHEETS.log);
  return (!pr || String(pr.getRange(1, 1).getValue()) === 'Roster Id') &&
    (!lg || String(lg.getRange(1, LOG_HEAD.length).getValue()) === LOG_HEAD[LOG_HEAD.length - 1]);
}

function ensureSchema() {
  var ss = book();
  if (headOk(ss)) return;
  locked(function () {
    if (headOk(ss)) return;
    [SHEETS.profiles, SHEETS.roster].forEach(function (n) {
      var sh = ss.getSheetByName(n);
      if (sh && String(sh.getRange(1, 1).getValue()) !== 'Roster Id') {
        sh.insertColumnBefore(1);
        sh.getRange(1, 1).setValue('Roster Id').setFontWeight('bold');
      }
    });
    var lg = ss.getSheetByName(SHEETS.log);
    if (lg) lg.getRange(1, 1, 1, LOG_HEAD.length).setValues([LOG_HEAD]).setFontWeight('bold');
    backfillIds();
  });
}

function nextId(rows) {
  var max = 0;
  rows.forEach(function (r) { var m = /^R-(\d+)$/.exec(r.id); if (m) max = Math.max(max, Number(m[1])); });
  return 'R-' + ('00' + (max + 1)).slice(-3);
}

// Gives every profile without an id the next free one (and rewrites its Roster tab rows).
function backfillIds() {
  var pr = profileRows();
  pr.rows.forEach(function (r) {
    if (r.id) return;
    r.id = nextId(pr.rows);
    pr.sh.getRange(r.row, 1).setValue(r.id);
    writeRoster(r.id, r.name, (JSON.parse(r.json || '{}').roster) || []);
  });
}

function iso(v) { return v instanceof Date ? v.toISOString() : String(v || ''); }

// Every stored time is UTC text like 2026-12-29T10:15:00Z, so Sheets never shifts it to the
// spreadsheet's own time zone. Bad or missing input = now.
function utc(v) {
  var d = v instanceof Date ? v : new Date(v || Date.now());
  if (isNaN(d.getTime())) d = new Date();
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Marks a time column as plain text and fixes its header (also upgrades old sheets).
function utcColumn(sh, col, head) {
  if (String(sh.getRange(1, col).getValue()) !== head) sh.getRange(1, col).setValue(head).setFontWeight('bold');
  sh.getRange(1, col, sh.getMaxRows(), 1).setNumberFormat('@');
}

// Text that starts with = + - @ would become a formula.
function safe(v) {
  if (v === null || v === undefined) return '';
  var s = typeof v === 'string' ? v : (typeof v === 'object' ? JSON.stringify(v) : v);
  return typeof s === 'string' && /^[=+\-@]/.test(s) ? "'" + s : s;
}

function profileRows() {
  var sh = sheet(SHEETS.profiles, PROFILE_HEAD);
  var vals = sh.getDataRange().getValues().slice(1);
  var rows = vals.map(function (r, i) {
    // Data chunks are stored with a leading "~" so Sheets never reinterprets them.
    var json = r.slice(7).filter(function (x) { return x !== ''; }).map(function (x) { return String(x).replace(/^~/, ''); }).join('');
    return { row: i + 2, id: String(r[0] || ''), name: String(r[1]), version: Number(r[2]) || 0, by: String(r[3] || ''), at: r[4], json: json };
  }).filter(function (r) { return r.name; });
  return { sh: sh, rows: rows };
}

function find(rows, name) {
  for (var i = 0; i < rows.length; i++) if (rows[i].name === name) return rows[i];
  return null;
}

function snapshot(cur) {
  if (!cur) return null;
  var prof = JSON.parse(cur.json || '{}');
  if (cur.id) prof.rosterId = cur.id;
  return { profile: prof, version: cur.version, by: cur.by, at: iso(cur.at), rosterId: cur.id };
}

function getProfile(name) {
  var cur = find(profileRows().rows, name);
  var s = snapshot(cur);
  return s || { profile: null, version: 0 };
}

function saveProfile(p, user) {
  var pr = profileRows();
  var cur = find(pr.rows, p.name);
  var curV = cur ? cur.version : 0;
  if (!p.force && Number(p.base || 0) !== curV) {
    var e = new Error(cur
      ? 'Profile "' + p.name + '" was changed by ' + cur.by + ' at ' + iso(cur.at) + '.'
      : 'Profile "' + p.name + '" was deleted by someone else.');
    e.code = 'CONFLICT';
    e.latest = snapshot(cur);
    throw e;
  }
  // Keep the row's id. A new row reuses the sent id only if no other profile has it (so Duplicate /
  // Save As always get a fresh one); otherwise the next free id.
  var prof = p.profile || {};
  var id = cur && cur.id;
  if (!id) {
    var taken = pr.rows.some(function (x) { return x.id && x.id === prof.rosterId && x.name !== p.name; });
    id = prof.rosterId && !taken ? prof.rosterId : nextId(pr.rows);
  }
  prof.rosterId = id;
  var json = JSON.stringify(prof);
  var parts = [];
  for (var i = 0; i < json.length; i += CHUNK) parts.push('~' + json.slice(i, i + CHUNK));
  var now = utc();
  utcColumn(pr.sh, 5, PROFILE_HEAD[4]);
  if (String(pr.sh.getRange(1, 6).getValue()) !== 'GEO') pr.sh.getRange(1, 6).setValue('GEO').setFontWeight('bold');
  var roster = prof.roster || [];
  var row = [id, p.name, curV + 1, user, now, prof.geo || '', roster.length].concat(parts);
  var r = cur ? cur.row : pr.sh.getLastRow() + 1;
  var width = Math.max(pr.sh.getLastColumn(), row.length);
  pr.sh.getRange(r, 1, 1, width).clearContent();
  pr.sh.getRange(r, 1, 1, row.length).setValues([row]);
  writeRoster(id, p.name, roster);
  return { version: curV + 1, by: user, at: now, rosterId: id };
}

// Atomic rename: the row, its Roster tab rows and the Roster Id stay; only the name changes.
function renameProfile(p, user) {
  var from = String(p.from || ''), to = String(p.to || '').trim();
  if (!to) throw new Error('New name is empty.');
  var pr = profileRows();
  var cur = find(pr.rows, from);
  if (!cur) throw new Error('Profile "' + from + '" no longer exists.');
  if (find(pr.rows, to)) { var e = new Error('A profile named "' + to + '" already exists.'); e.code = 'EXISTS'; throw e; }
  var now = utc();
  utcColumn(pr.sh, 5, PROFILE_HEAD[4]);
  if (String(pr.sh.getRange(1, 6).getValue()) !== 'GEO') pr.sh.getRange(1, 6).setValue('GEO').setFontWeight('bold');
  pr.sh.getRange(cur.row, 2, 1, 4).setValues([[safe(to), cur.version + 1, user, now]]);
  var rs = sheet(SHEETS.roster, ROSTER_HEAD);
  if (rs.getLastRow() > 1) {
    var col = rs.getRange(2, 2, rs.getLastRow() - 1, 1).getValues();
    var hit = false;
    col.forEach(function (c) { if (String(c[0]) === from) { c[0] = safe(to); hit = true; } });
    if (hit) rs.getRange(2, 2, col.length, 1).setValues(col);
  }
  return { version: cur.version + 1, by: user, at: now, rosterId: cur.id };
}

function deleteProfile(p) {
  var pr = profileRows();
  var cur = find(pr.rows, p.name);
  if (cur) pr.sh.deleteRow(cur.row);
  writeRoster(cur ? cur.id : '', p.name, []);
  return {};
}

function writeRoster(id, name, roster) {
  var sh = sheet(SHEETS.roster, ROSTER_HEAD);
  var keep = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), ROSTER_HEAD.length).getValues().slice(1)
    .filter(function (r) { return r[1] !== '' && String(r[1]) !== name; });
  var mine = roster.map(function (e, i) {
    return [id, safe(name), i + 1, safe(e.name), safe(e.email || ''), e.role === 'backup' ? 'Backup' : 'Primary',
      safe(e.removed ? (e.removed.reason || 'removed') : ''), e.capOverride || '', e.id];
  });
  // Grouped by Roster Id, then order, so each roster reads top to bottom.
  var rows = keep.concat(mine).sort(function (a, b) {
    return String(a[0]).localeCompare(String(b[0])) || (Number(a[2]) || 0) - (Number(b[2]) || 0);
  });
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, ROSTER_HEAD.length).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, ROSTER_HEAD.length).setValues(rows);
}

function appendLog(entries, user) {
  if (!entries.length) return { added: 0 };
  var sh = sheet(SHEETS.log, LOG_HEAD);
  var ids = {};
  profileRows().rows.forEach(function (r) { ids[r.name] = r.id; });
  utcColumn(sh, 1, LOG_HEAD[0]);
  if (String(sh.getRange(1, 12).getValue()) !== 'GEO') sh.getRange(1, 12).setValue('GEO').setFontWeight('bold');
  var rows = entries.map(function (en) {
    en.at = utc(en.at);
    en.googleUser = user;
    if (!en.rosterId && en.profile) en.rosterId = ids[en.profile] || '';
    return LOG_KEYS.map(function (k) { return safe(en[k]); });
  });
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, LOG_KEYS.length).setValues(rows);
  return { added: rows.length };
}

function readLog(limit) {
  var sh = sheet(SHEETS.log, LOG_HEAD);
  var last = sh.getLastRow();
  if (last < 2) return [];
  var n = Math.min(limit, last - 1);
  return sh.getRange(last - n + 1, 1, n, LOG_KEYS.length).getValues().map(function (r) {
    var o = {};
    LOG_KEYS.forEach(function (k, i) { o[k] = k === 'at' ? iso(r[i]) : (r[i] === '' ? undefined : r[i]); });
    return o;
  });
}

// ---------- Live: claims + presence (hidden tab in this same sheet) ----------
function liveSheet() {
  var sh = sheet(SHEETS.live, LIVE_HEAD);
  if (!sh.isSheetHidden()) sh.hideSheet();
  return sh;
}

// Reads live rows, drops expired ones, and returns the kept rows. Caller holds the lock.
function liveRows(sh) {
  var now = Date.now();
  var all = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, LIVE_HEAD.length).getValues() : [];
  var keep = all.filter(function (r) { return Number(r[5]) > now; });
  if (keep.length !== all.length) {
    if (all.length) sh.getRange(2, 1, all.length, LIVE_HEAD.length).clearContent();
    if (keep.length) sh.getRange(2, 1, keep.length, LIVE_HEAD.length).setValues(keep);
  }
  return keep;
}

function writeLive(sh, rows) {
  var last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, LIVE_HEAD.length).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, LIVE_HEAD.length).setValues(rows);
}

// Heartbeat: marks the caller online for this profile and returns the profile version plus who
// else is online, so clients can resync as soon as someone saves.
function pulse(p, user) {
  var sh = liveSheet();
  var rows = liveRows(sh).filter(function (r) { return !(r[0] === 'online' && r[1] === p.profile && r[3] === user); });
  rows.push(['online', safe(p.profile), '', user, safe(p.name || user), Date.now() + ONLINE_MS]);
  writeLive(sh, rows);
  var cur = find(profileRows().rows, p.profile);
  var online = rows.filter(function (r) { return r[0] === 'online' && r[1] === p.profile; })
    .map(function (r) { return { user: r[3], name: r[4] }; });
  // Cases someone else is assigning right now (shown on their row).
  var claims = rows.filter(function (r) { return r[0] === 'claim' && r[1] === p.profile && r[3] !== user && String(r[2]).indexOf('case:') === 0; })
    .map(function (r) { return { caseId: String(r[2]).slice(5), name: r[4] }; });
  return { version: cur ? cur.version : 0, by: cur ? cur.by : '', at: cur ? iso(cur.at) : '', online: online, claims: claims };
}

// Claims a case and an engineer for this caller. Fails with CLAIMED if another user holds either.
function claim(p, user) {
  var sh = liveSheet();
  var rows = liveRows(sh);
  var keys = ['case:' + p.caseId, 'eng:' + p.userId];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (r[0] === 'claim' && r[1] === p.profile && keys.indexOf(r[2]) >= 0 && r[3] !== user) {
      var e = new Error(r[4] + ' is assigning ' + (r[2].indexOf('case:') === 0 ? 'this case' : 'to this engineer') + ' right now. Wait a moment and refresh.');
      e.code = 'CLAIMED';
      throw e;
    }
  }
  rows = rows.filter(function (r) { return !(r[0] === 'claim' && r[1] === p.profile && keys.indexOf(r[2]) >= 0); });
  keys.forEach(function (k) { rows.push(['claim', safe(p.profile), k, user, safe(p.name || user), Date.now() + CLAIM_MS]); });
  writeLive(sh, rows);
  return { until: Date.now() + CLAIM_MS };
}

function release(p, user) {
  var sh = liveSheet();
  var keys = ['case:' + p.caseId, 'eng:' + p.userId];
  writeLive(sh, liveRows(sh).filter(function (r) { return !(r[0] === 'claim' && r[1] === p.profile && keys.indexOf(r[2]) >= 0 && r[3] === user); }));
  return {};
}
