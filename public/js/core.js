// API client, HTML escaping, formatting and small UI helpers.
import { t, getLang } from './i18n.js';

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message || `HTTP ${status}`);
    this.status = status; this.code = body?.error?.code; this.body = body;
  }
}

export async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin'
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) {
    const err = new ApiError(res.status, json);
    if (res.status === 401 && !url.endsWith('/login')) window.dispatchEvent(new CustomEvent('unauthenticated'));
    if (err.code === 'PASSWORD_CHANGE_REQUIRED') window.dispatchEvent(new CustomEvent('pwchange'));
    throw err;
  }
  return json;
}
export const get = (u) => api('GET', u);
export const post = (u, b) => api('POST', u, b ?? {});
export const patch = (u, b) => api('PATCH', u, b ?? {});
export const put = (u, b) => api('PUT', u, b ?? {});

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

/** Tagged template that escapes interpolations (use raw() to opt out). */
export function html(strings, ...vals) {
  let out = '';
  strings.forEach((s, i) => {
    out += s;
    if (i < vals.length) {
      const v = vals[i];
      if (v && v.__raw) out += v.html;
      else if (Array.isArray(v)) out += v.map((x) => (x && x.__raw ? x.html : esc(x))).join('');
      else out += esc(v);
    }
  });
  return { __raw: true, html: out, toString() { return out; } };
}
export const raw = (s) => ({ __raw: true, html: String(s), toString() { return String(s); } });

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let currency = 'ETB';
export const setCurrency = (c) => { currency = c || 'ETB'; };
const locale = () => (getLang() === 'om' ? 'en-US' : 'en-US');
export const fmtNum = (n, d = 0) => (n == null || Number.isNaN(n) ? '—' : Number(n).toLocaleString(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }));
export const fmtMoney = (n) => (n == null ? '—' : `${fmtNum(n, 2)} ${currency}`);
export const fmtMoneyShort = (n) => {
  if (n == null) return '—';
  const a = Math.abs(n);
  if (a >= 1e6) return `${fmtNum(n / 1e6, 1)}M`;
  if (a >= 1e4) return `${fmtNum(n / 1e3, 1)}k`;
  return fmtNum(n, 0);
};
export const fmtPct = (n, d = 0) => (n == null ? '—' : `${fmtNum(n * 100, d)}%`);
export const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { timeZone: window.__tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
export const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { timeZone: window.__tz || undefined, hour: '2-digit', minute: '2-digit' }) : '—');
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: window.__tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
export const addDays = (ymd, n) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

export const badge = (text, kind = 'neutral') => html`<span class="badge badge-${kind}">${text}</span>`;
export const vstatus = (s) => badge(t(`vstatus_${s}`), s === 'active' ? 'good' : s === 'suspended' ? 'warn' : 'neutral');
export const txstatus = (s) => badge(t(`txs_${s}`), s === 'completed' ? 'good' : s === 'voided' ? 'bad' : 'warn');
export const reqstate = (s) => badge(t(s), s === 'approved' ? 'good' : s === 'rejected' ? 'bad' : 'warn');
export const sevBadge = (s) => badge(`${s === 'high' ? '▲' : s === 'medium' ? '●' : '○'} ${t(`sev_${s}`)}`, s === 'high' ? 'bad' : s === 'medium' ? 'warn' : 'neutral');

// ----------------------------------------------------------- toasts
export function toast(msg, kind = 'info', ms = 4000) {
  let box = $('#toasts');
  if (!box) { box = document.createElement('div'); box.id = 'toasts'; box.setAttribute('role', 'status'); box.setAttribute('aria-live', 'polite'); document.body.append(box); }
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.textContent = msg;
  box.append(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, ms);
}
export const errMsg = (e) => (e instanceof ApiError ? e.message : (e?.message || String(e)));

// ----------------------------------------------------------- modal
export function modal(title, bodyHtml, { wide = false } = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `<div class="modal ${wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head"><h2>${esc(title)}</h2><button class="icon-btn" data-close aria-label="${esc(t('close'))}">✕</button></div>
      <div class="modal-body">${bodyHtml}</div></div>`;
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-close]')) close(); });
  document.addEventListener('keydown', onKey);
  document.body.append(wrap);
  const first = wrap.querySelector('input,select,textarea,button:not([data-close])');
  first?.focus();
  return { el: wrap, close };
}

export function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; }
    else if (el.value !== '') out[el.name] = el.value;
  }
  return out;
}

export function tableHtml(cols, rows, { empty = t('none'), rowAttr } = {}) {
  if (!rows.length) return html`<div class="empty">${empty}</div>`;
  return html`<div class="table-wrap"><table class="tbl"><thead><tr>${cols.map((c) => html`<th class="${c.num ? 'num' : ''}">${c.label}</th>`)}</tr></thead>
    <tbody>${rows.map((r) => html`<tr ${raw(rowAttr ? rowAttr(r) : '')}>${cols.map((c) => html`<td class="${c.num ? 'num' : c.wrap ? 'wrap' : ''}" data-label="${c.label}">${c.render ? c.render(r) : r[c.key]}</td>`)}</tr>`)}</tbody></table></div>`;
}

export function debounce(fn, ms = 250) {
  let id;
  return (...a) => { clearTimeout(id); id = setTimeout(() => fn(...a), ms); };
}

/** Resize an image file client-side and return a JPEG data URL. */
export function compressImage(file, max = 1280, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = reject;
    img.src = url;
  });
}
