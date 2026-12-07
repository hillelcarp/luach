// Storage backends with one interface:
//   init(), list({timeMin, timeMax, props}), insert(ev), patch(id, ev), remove(id), holidays(min, max)
// LocalStore keeps events on this device only (demo mode).
// GoogleStore keeps them in a dedicated calendar in the user's Google account.

import { CONFIG } from './config.js';
import { TZ } from './dates.js';

export class AuthError extends Error {
  constructor() { super('auth'); this.name = 'AuthError'; }
}

// ---------- demo store ----------

const DEMO_KEY = 'lc-demo-events';

function eventRange(ev) {
  const s = ev.start.date ? new Date(`${ev.start.date}T00:00:00`) : new Date(ev.start.dateTime);
  const e = ev.end.date ? new Date(`${ev.end.date}T00:00:00`) : new Date(ev.end.dateTime);
  return [s, e];
}

function hasProps(ev, props) {
  const p = ev.extendedProperties?.private || {};
  return props.every((kv) => { const [k, v] = kv.split('='); return p[k] === v; });
}

export class LocalStore {
  kind = 'demo';
  load() { return JSON.parse(localStorage.getItem(DEMO_KEY) || '[]'); }
  save(all) { localStorage.setItem(DEMO_KEY, JSON.stringify(all)); }
  async init() {}
  async list({ timeMin, timeMax, props = [] } = {}) {
    let all = this.load();
    if (timeMin) {
      const min = new Date(timeMin); const max = new Date(timeMax);
      all = all.filter((ev) => { const [s, e] = eventRange(ev); return e > min && s < max; });
    }
    return props.length ? all.filter((ev) => hasProps(ev, props)) : all;
  }
  async insert(ev) {
    const all = this.load();
    const created = { ...structuredClone(ev), id: 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7) };
    all.push(created);
    this.save(all);
    return created;
  }
  async patch(id, body) {
    const all = this.load();
    const i = all.findIndex((e) => e.id === id);
    if (i < 0) throw new Error('האירוע לא נמצא');
    all[i] = { ...all[i], ...structuredClone(body) };
    this.save(all);
    return all[i];
  }
  async remove(id) { this.save(this.load().filter((e) => e.id !== id)); }
  holidays(timeMin, timeMax) { return hebcalHolidays(timeMin, timeMax); }
  clear() { localStorage.removeItem(DEMO_KEY); }
}

// ---------- Google sign-in (OAuth implicit flow with a full-page redirect) ----------
// A redirect (not a popup) works reliably inside an installed app on phones.

const TOKEN_KEY = 'lc-token';
const SCOPE = 'https://www.googleapis.com/auth/calendar';

export const Auth = {
  redirectUri() {
    return location.origin + location.pathname.replace(/index\.html$/, '');
  },
  token() {
    const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
    return t && t.exp > Date.now() + 30_000 ? t.access : null;
  },
  expiresIn() {
    const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
    return t ? t.exp - Date.now() : 0;
  },
  wasLoggedIn() { return localStorage.getItem('lc-logged') === '1'; },
  clearToken() { localStorage.removeItem(TOKEN_KEY); },
  logout() {
    const t = this.token();
    this.clearToken();
    localStorage.removeItem('lc-logged');
    localStorage.removeItem('lc-cal-id');
    if (t) fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(t)}`, { method: 'POST' }).catch(() => {});
  },
  /** Reads the token Google put in the URL after sign-in. Returns null, {ok}, or {error, silent}. */
  consumeRedirect() {
    if (!location.hash.includes('access_token=') && !location.hash.includes('error=')) return null;
    const p = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, '', location.pathname + location.search);
    const expected = sessionStorage.getItem('lc-oauth-state');
    const silent = sessionStorage.getItem('lc-oauth-silent') === '1';
    sessionStorage.removeItem('lc-oauth-state');
    if (!expected || p.get('state') !== expected) return { error: 'state_mismatch', silent };
    if (p.get('error')) return { error: p.get('error'), silent };
    localStorage.setItem(TOKEN_KEY, JSON.stringify({
      access: p.get('access_token'),
      exp: Date.now() + Number(p.get('expires_in') || 3600) * 1000,
    }));
    localStorage.setItem('lc-logged', '1');
    return { ok: true };
  },
  /** Goes to Google's sign-in page. silent=true returns straight back if already approved. */
  login(silent = false) {
    const state = crypto.randomUUID();
    sessionStorage.setItem('lc-oauth-state', state);
    sessionStorage.setItem('lc-oauth-silent', silent ? '1' : '0');
    const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    u.searchParams.set('client_id', CONFIG.GOOGLE_CLIENT_ID);
    u.searchParams.set('redirect_uri', this.redirectUri());
    u.searchParams.set('response_type', 'token');
    u.searchParams.set('scope', SCOPE);
    u.searchParams.set('include_granted_scopes', 'true');
    u.searchParams.set('state', state);
    if (silent) u.searchParams.set('prompt', 'none');
    location.assign(u.toString());
  },
};

// ---------- Google Calendar store ----------

const API = 'https://www.googleapis.com/calendar/v3';
// Jewish and Israeli holidays in Hebrew, from Hebcal (free, no key, nothing personal is sent).
// Google's holiday calendar names them in the account's language, often English.
export async function hebcalHolidays(timeMin, timeMax) {
  const u = new URL('https://www.hebcal.com/hebcal');
  const q = { v: 1, cfg: 'json', i: 'on', lg: 'he', maj: 'on', min: 'on', mf: 'on', mod: 'on', nx: 'on', ss: 'on',
    start: timeMin.slice(0, 10), end: timeMax.slice(0, 10) };
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  const res = await fetch(u);
  if (!res.ok) throw new Error(`Hebcal: ${res.status}`);
  const { items = [] } = await res.json();
  return items.map((it) => ({ date: it.date.slice(0, 10), title: it.hebrew || it.title }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class GoogleStore {
  kind = 'google';
  calId = null;

  async req(path, { method = 'GET', query, body } = {}, attempt = 0) {
    const token = Auth.token();
    if (!token) throw new AuthError();
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v == null) continue;
      if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
      else url.searchParams.set(k, v);
    }
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) { Auth.clearToken(); throw new AuthError(); }
    if ((res.status === 429 || res.status === 403 || res.status >= 500) && attempt < 4) {
      const text = await res.clone().text();
      if (res.status !== 403 || /rate|quota/i.test(text)) {
        await sleep(800 * 2 ** attempt);
        return this.req(path, { method, query, body }, attempt + 1);
      }
    }
    if (!res.ok) {
      let msg = `${res.status}`;
      try { msg += ' ' + ((await res.json()).error?.message || ''); } catch {}
      const err = new Error(`Google: ${msg}`);
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }

  async init() {
    let id = localStorage.getItem('lc-cal-id');
    if (id) {
      try { await this.req(`/calendars/${encodeURIComponent(id)}`); this.calId = id; return; }
      catch (e) { if (e instanceof AuthError) throw e; }
    }
    const list = await this.req('/users/me/calendarList', { query: { maxResults: 250 } });
    const found = (list.items || []).find((c) => c.summary === CONFIG.CALENDAR_NAME && c.accessRole === 'owner');
    if (found) id = found.id;
    else {
      const created = await this.req('/calendars', { method: 'POST', body: { summary: CONFIG.CALENDAR_NAME, timeZone: TZ } });
      id = created.id;
    }
    localStorage.setItem('lc-cal-id', id);
    this.calId = id;
  }

  events(calId) { return `/calendars/${encodeURIComponent(calId)}/events`; }

  async listAll(calId, query) {
    const items = [];
    let pageToken;
    do {
      const r = await this.req(this.events(calId), { query: { ...query, pageToken, maxResults: 2500 } });
      items.push(...(r.items || []));
      pageToken = r.nextPageToken;
    } while (pageToken);
    return items;
  }

  list({ timeMin, timeMax, props = [] } = {}) {
    return this.listAll(this.calId, {
      timeMin, timeMax, singleEvents: true, privateExtendedProperty: props.length ? props : undefined,
    });
  }

  insert(ev) { return this.req(this.events(this.calId), { method: 'POST', body: ev }); }
  patch(id, ev) { return this.req(`${this.events(this.calId)}/${encodeURIComponent(id)}`, { method: 'PATCH', body: ev }); }

  async remove(id) {
    try { await this.req(`${this.events(this.calId)}/${encodeURIComponent(id)}`, { method: 'DELETE' }); }
    catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
  }

  holidays(timeMin, timeMax) { return hebcalHolidays(timeMin, timeMax); }
}
