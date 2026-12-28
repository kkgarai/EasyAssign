// Geo views. JP is intentionally out of scope.
// A case's geo comes from Preferred_Shift__c when it is a GHO case (the shift it was sent to),
// otherwise from Support_Region__c.

export const GEOS = ['AMER', 'EMEA', 'APAC'];

export const GEO_MAP = {
  AMER: ['AMER', 'AMER-PST', 'AMER-EST', 'LATAM', 'LACA'],
  EMEA: ['EMEA'],
  APAC: ['APAC', 'IST'],
};

const EXCLUDED_CASE_VALUES = new Set(['JP']);

export function caseGeoSource(c) {
  if (c.GHO__c && c.Preferred_Shift__c) return { field: 'Preferred_Shift__c', value: c.Preferred_Shift__c };
  return { field: 'Support_Region__c', value: c.Support_Region__c || null };
}

export function caseGeo(c) {
  const { value } = caseGeoSource(c);
  if (!value) return 'UNMAPPED';
  if (EXCLUDED_CASE_VALUES.has(value)) return 'EXCLUDED';
  for (const [geo, values] of Object.entries(GEO_MAP)) {
    if (values.includes(value)) return geo;
  }
  return 'UNMAPPED';
}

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

// Region value used to route this case ('' when blank).
export const caseRegion = (c) => caseGeoSource(c).value || '';

export const regionIn = (regions, value) => !OUT_OF_SCOPE.has(value) && regions.includes(value || BLANK);

// Geo whose working day drives "today" and the Returning window: the most common geo among the
// picked values (ties: AMER, EMEA, APAC). Blank alone = AMER.
export function homeGeo(regions) {
  const n = {};
  for (const r of regions) if (GEO_OF[r]) n[GEO_OF[r]] = (n[GEO_OF[r]] || 0) + 1;
  return ['AMER', 'EMEA', 'APAC'].reduce((best, g) => ((n[g] || 0) > (n[best] || 0) ? g : best), 'AMER');
}

export const regionLabel = (regions) => (regions.length <= 2 ? regions.join(', ') : `${regions.slice(0, 2).join(', ')} +${regions.length - 2}`);

// Board rule:
//  - GHO case (GHO__c = true) with Preferred_Shift__c set: shown only if that shift is in the picked Geo.
//  - Every other case (not GHO, or GHO with a blank Preferred Shift): shown to every geo, whatever
//    its Support_Region__c, including blank. Newly created work is picked up by whoever is on shift.
//  - JP is out of scope everywhere.
// Routing Log reasons that send a case to a specific shift.
export const GEO_ROUTE_REASONS = new Set(['GHO', 'GEO Locate', 'Timezone']);

// Shift a case was handed to ('' = open to every GEO).
//  1. Latest Case Routing Log (c._route) with reason GHO / GEO Locate / Timezone: its new Preferred Shift.
//  2. Otherwise GHO__c = true: Case.Preferred_Shift__c.
export function routedShift(c) {
  const r = c._route;
  if (r && GEO_ROUTE_REASONS.has(r.Transfer_Reason__c)) return r.Preferred_Shift_New_Value__c || c.Preferred_Shift__c || '';
  return c.GHO__c ? c.Preferred_Shift__c || '' : '';
}

export function caseInScope(c, regions) {
  const shift = routedShift(c);
  if (shift) return !OUT_OF_SCOPE.has(shift) && regions.includes(shift);
  return !OUT_OF_SCOPE.has(c.Support_Region__c || '');
}

// GEO shown on every case: the shift it was handed to, else its Support Region, else "Blank".
export const caseGeoLabel = (c) => routedShift(c) || c.Support_Region__c || 'Blank';

// Why a case is on the Board (shown as a hint).
export function scopeWhy(c) {
  const shift = routedShift(c);
  if (!shift) return 'Open To All GEOs';
  const r = c._route;
  return r && GEO_ROUTE_REASONS.has(r.Transfer_Reason__c) ? `${r.Transfer_Reason__c} To ${shift} (Routing Log)` : `GHO To ${shift}`;
}
