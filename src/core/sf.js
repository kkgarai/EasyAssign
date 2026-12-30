// Salesforce REST access through the user's existing OrgCS browser session (sid cookie).

const API = 'v62.0';
let instance = 'https://orgcs.my.salesforce.com';

export class SfError extends Error {
  constructor(code, message, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function setInstance(url) {
  instance = String(url || '').trim().replace(/\/+$/, '') || instance;
}

export function getInstance() {
  return instance;
}

export function recordUrl(id) {
  const lightning = instance.replace('.my.salesforce.com', '.lightning.force.com');
  return `${lightning}/lightning/r/${id}/view`;
}

async function sessionId() {
  const cookie = await chrome.cookies.get({ url: instance, name: 'sid' });
  if (!cookie?.value) {
    throw new SfError('NO_SESSION', `No OrgCS session found for ${instance}. Log in to OrgCS in this browser, then retry.`);
  }
  return cookie.value;
}

async function call(path, opts = {}) {
  const token = await sessionId();
  const res = await fetch(instance + path, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const msg = Array.isArray(body)
      ? body.map((e) => `${e.errorCode}: ${e.message}${e.fields?.length ? ` (field: ${e.fields.join(', ')})` : ''}${e.errorCode === 'FIELD_FILTER_VALIDATION_EXCEPTION' ? ` OrgCS blocked the owner change: ${e.fields?.length ? e.fields.join(', ') : 'a lookup field'} on this case fails its lookup filter. Easy Assign changes only the owner, so correct that field on the case in OrgCS (or ask your admin), then click Assign again.` : ''}`).join('; ')
      : String(body || res.statusText).slice(0, 400);
    const code = res.status === 401 ? 'SESSION_EXPIRED'
      : (Array.isArray(body) && body.find((e) => e.errorCode === 'QUERY_TIMEOUT')) ? 'QUERY_TIMEOUT' : 'API';
    throw new SfError(code, code === 'SESSION_EXPIRED' ? `OrgCS session expired or not API-enabled (${msg}). Open OrgCS, log in, and retry.` : msg, res.status);
  }
  return body;
}

export async function queryAll(soql) {
  let r = await call(`/services/data/${API}/query?q=${encodeURIComponent(soql)}`);
  const out = [...(r.records || [])];
  while (r && !r.done && r.nextRecordsUrl) {
    r = await call(r.nextRecordsUrl);
    out.push(...(r.records || []));
  }
  return out;
}

export async function patch(sobject, id, body) {
  assertId(id);
  return call(`/services/data/${API}/sobjects/${sobject}/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
}

export function post(path, body) {
  return call(`/services/data/${API}${path}`, { method: 'POST', body: JSON.stringify(body) });
}

export function describe(sobject) {
  return call(`/services/data/${API}/sobjects/${sobject}/describe`);
}

export async function userInfo() {
  return call('/services/oauth2/userinfo');
}

export function soqlStr(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export function soqlLike(value) {
  return soqlStr(`%${String(value).replace(/[%_]/g, (c) => `\\${c}`)}%`);
}

function assertId(id) {
  if (!/^[a-zA-Z0-9]{15,18}$/.test(String(id))) throw new SfError('BAD_ID', `Invalid record id: ${id}`);
}

export function idList(ids) {
  return ids.map((id) => {
    assertId(id);
    return `'${id}'`;
  }).join(',');
}

export function chunk(arr, size = 200) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export const sameId = (a, b) => !!a && !!b && String(a).slice(0, 15) === String(b).slice(0, 15);
