// Minimal RFC 4180 CSV parse/format plus Google Sheet link handling.

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

// Returns [{ email, name, role, order }] from a sheet with headers Email/Name/Role/Order (case-insensitive).
export function rosterRowsFromCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names) => header.findIndex((h) => names.includes(h));
  const iEmail = col('email', 'e-mail', 'email address');
  const iName = col('name', 'engineer', 'engineer name', 'full name');
  const iRole = col('role', 'type', 'primary/backup');
  const iOrder = col('order', '#', 'position', 'seq');
  if (iEmail < 0 && iName < 0) throw new Error('Sheet needs an "Email" or "Name" column.');
  return rows.slice(1).map((r, n) => {
    const role = String(r[iRole] ?? '').trim().toLowerCase();
    const order = Number(String(r[iOrder] ?? '').trim());
    return {
      email: iEmail >= 0 ? String(r[iEmail] ?? '').trim().toLowerCase() : '',
      name: iName >= 0 ? String(r[iName] ?? '').trim() : '',
      role: role.startsWith('b') ? 'backup' : 'primary',
      order: Number.isFinite(order) && order > 0 ? order : 100000 + n,
    };
  }).filter((r) => r.email || r.name)
    .sort((a, b) => a.order - b.order);
}

export function googleSheetCsvUrl(link) {
  const m = String(link).match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (!m) return null;
  const gid = String(link).match(/[#&?]gid=(\d+)/)?.[1] || '0';
  return `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv&gid=${gid}`;
}

export function toCsv(rows) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(esc).join(',')).join('\r\n');
}
