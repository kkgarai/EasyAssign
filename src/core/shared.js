// Shared store backed by a Google Sheet through an Apps Script web app (apps-script/Code.gs).
// The extension posts JSON; Google cookies of the signed-in Chrome profile authenticate the call.

export class SharedError extends Error {
  constructor(code, message, latest = null) {
    super(message);
    this.code = code;
    this.latest = latest;
  }
}

import { SHARED_URL } from '../config.js';

const url = String(SHARED_URL || '').trim();

export async function call(op, payload = {}) {
  if (!url) throw new SharedError('NOT_CONFIGURED', 'The shared sheet is not configured in this build (src/config.js SHARED_URL is empty). Ask the Easy Assign owner for an updated copy.');
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ op, ...payload }),
    });
  } catch (err) {
    throw new SharedError('NETWORK', `Shared sheet unreachable: ${err.message}`);
  }
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    const login = /accounts\.google\.com|ServiceLogin|<html/i.test(text);
    throw new SharedError(login ? 'GOOGLE_LOGIN' : 'BAD_RESPONSE', login
      ? 'Not signed in to Google (or no access to the shared sheet script). Sign in to your Salesforce Google account in this Chrome profile, then retry.'
      : `Unexpected response from shared sheet (HTTP ${res.status}).`);
  }
  if (!body.ok) throw new SharedError(body.code || 'ERROR', body.error || 'Shared sheet error', body.latest);
  return body;
}
