import { fmtMins } from './shifts.js';
// Geo views. JP is intentionally out of scope.

export const GEO_MAP = {
  AMER: ['AMER', 'AMER-PST', 'AMER-EST', 'LATAM', 'LACA'],
  EMEA: ['EMEA'],
  APAC: ['APAC', 'IST'],
};

export function isJpUser(u) {
  return ['JP', 'Japan'].includes(u.Support_Region__c) || u.Engineer_Shift__c === 'JAPAN';
}

// ---------- multi-select regions (Setup "Geo") ----------
// A profile picks raw OrgCS region values (Support_Region__c / Preferred_Shift__c picklists) plus
// BLANK for cases with no region. Old profiles with only `geo` use that geo's values.
export const BLANK = '(Blank)';
const GEO_OF = Object.fromEntries(Object.entries(GEO_MAP).flatMap(([g, vs]) => vs.map((v) => [v, g])));

// JP is out of scope: never offered, never kept, JP cases never shown.
export const OUT_OF_SCOPE = new Set(['JP', 'Japan', 'JAPAN']);

export function regionsOf(p) {
  const picked = Array.isArray(p?.regions) ? p.regions.filter((v) => !OUT_OF_SCOPE.has(v)) : [];
  return picked.length ? picked : [...(GEO_MAP[p?.geo] || GEO_MAP.AMER)];
}

// Most common geo among the picked values (ties: AMER, EMEA, APAC). Blank alone = AMER. Kept on the
// profile as `geo` for the Log and as the time zone fallback when no roster shift is known.
export function homeGeo(regions) {
  const n = {};
  for (const r of regions) if (GEO_OF[r]) n[GEO_OF[r]] = (n[GEO_OF[r]] || 0) + 1;
  return ['AMER', 'EMEA', 'APAC'].reduce((best, g) => ((n[g] || 0) > (n[best] || 0) ? g : best), 'AMER');
}

export const regionLabel = (regions) => (regions.length <= 2 ? regions.join(', ') : `${regions.slice(0, 2).join(', ')} +${regions.length - 2}`);

// Board rule, checked in this order:
//  1. JP: never shown.
//  2. Reopened less than 2 h ago: every GEO (shown in the Reopened section).
//  3. A Case Routing Log entry set a shift (any Transfer Reason): that shift decides.
//  4. Created less than 2 h ago: every GEO (a Sev 1 is picked up by whoever is on shift).
//  5. Case.Preferred_Shift__c (whatever GHO__c says): that shift decides.
//  6. No shift: every GEO.
// c._route = latest Routing Log entry that has a new Preferred Shift (data.fetchLatestRouting).
export const FRESH_MS = 2 * 60 * 60 * 1000;
const since = (iso, now) => now - Date.parse(iso);
const within = (iso, now) => { const d = since(iso, now); return d >= 0 && d < FRESH_MS; };
export const isFresh = (c, now = Date.now()) => !!c.CreatedDate && within(c.CreatedDate, now);
export const isReopenFresh = (c, now = Date.now()) => !!c._reopenAt && within(c._reopenAt, now);
const left = (iso, now) => fmtMins(Math.max(1, Math.ceil((FRESH_MS - since(iso, now)) / 60000)));

// Shift the case was sent to, ignoring the 2 h rules: Routing Log shift, else Preferred Shift.
export const routedShift = (c) => c._route?.Preferred_Shift_New_Value__c || c.Preferred_Shift__c || '';

export function isJpCase(c) {
  const s = routedShift(c);
  return s ? OUT_OF_SCOPE.has(s) : OUT_OF_SCOPE.has(c.Support_Region__c || '');
}

// Shift that decides the Board now ('' = every GEO).
export function intendedShift(c, now = Date.now()) {
  if (isReopenFresh(c, now)) return '';
  if (c._route?.Preferred_Shift_New_Value__c) return c._route.Preferred_Shift_New_Value__c;
  if (isFresh(c, now)) return '';
  return c.Preferred_Shift__c || '';
}

export function caseInScope(c, regions, now = Date.now()) {
  if (isJpCase(c)) return false;
  const s = intendedShift(c, now);
  return !s || regions.includes(s);
}

// GEO shown on every case: the shift it was sent to, else its Support Region, else "Blank".
export const caseGeoLabel = (c) => routedShift(c) || c.Support_Region__c || 'Blank';

// Why a case is on the Board (shown as a hint).
export function scopeWhy(c, now = Date.now()) {
  if (isReopenFresh(c, now)) return `Reopened · Open To All (${left(c._reopenAt, now)} left)`;
  const r = c._route;
  if (r?.Preferred_Shift_New_Value__c) return `${r.Transfer_Reason__c || 'Routed'} → ${r.Preferred_Shift_New_Value__c} (Routing Log)`;
  if (isFresh(c, now)) return `New Sev 1 · Open To All (${left(c.CreatedDate, now)} left)`;
  if (c.Preferred_Shift__c) return `Preferred Shift: ${c.Preferred_Shift__c}`;
  return 'No Shift · Open To All GEOs';
}
