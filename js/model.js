// Data model: everything is stored as Google Calendar events in one dedicated calendar.
// Our own fields live in event.extendedProperties.private:
//   app=lc, kind=session|cancelled|reminder
//   session:   ctype=course, courseId, name, colorId, total, first, idx
//   cancelled: ctype=course, courseId, name, colorId   (marker on the cancelled date)
//   reminder:  untimed=1|0, done=1|0, alerts=dayhour,morning,week

import * as D from './dates.js';

// Google Calendar event colors (colorId -> hex), so colors match in every Google client.
export const COLORS = {
  '7': '#039be5', '9': '#3f51b5', '1': '#7986cb', '3': '#8e24aa', '4': '#e67c73',
  '11': '#d50000', '6': '#f4511e', '5': '#e0a800', '2': '#33b679', '10': '#0b8043', '8': '#616161',
};
export const COLOR_ORDER = ['7', '10', '6', '3', '11', '9', '2', '4', '5', '1', '8'];

export const ALERTS = {
  dayhour: { timed: 'יום לפני + שעה לפני', untimed: 'יום לפני' },
  morning: { timed: 'בבוקר ב-8:00', untimed: 'בבוקר ב-8:00' },
  week: { timed: 'שבוע לפני', untimed: 'שבוע לפני' },
};

// Untimed reminders are stored in Google as an 08:00 event, so that the
// "morning of the same day" alert can be delivered (Google can't alert after the
// start of an all-day event). The app itself shows them without a time.
const UNTIMED_AT = '08:00';

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// ---------- events -> items ----------

export function itemFromEvent(ev) {
  const p = ev.extendedProperties?.private || {};
  const date = ev.start?.date || D.ymd(new Date(ev.start.dateTime));
  const base = { id: ev.id, date, raw: ev };
  if (p.kind === 'session') {
    return {
      ...base, kind: 'session', courseId: p.courseId, name: p.name, colorId: p.colorId || ev.colorId || '7',
      idx: Number(p.idx), total: Number(p.total), first: p.first,
    };
  }
  if (p.kind === 'cancelled') {
    return { ...base, kind: 'cancelled', courseId: p.courseId, name: p.name, colorId: p.colorId || '8' };
  }
  // Reminders, and any event added to this calendar from another app.
  const untimed = p.kind === 'reminder' ? p.untimed === '1' : !ev.start?.dateTime;
  return {
    ...base, kind: 'reminder', text: ev.summary || '(ללא כותרת)',
    time: untimed || !ev.start?.dateTime ? null : D.hhmm(new Date(ev.start.dateTime)),
    done: p.done === '1',
    alerts: (p.alerts || '').split(',').filter((a) => a in ALERTS),
  };
}

const KIND_ORDER = { session: 0, cancelled: 1, reminder: 2 };
export function sortItems(items) {
  return [...items].sort((a, b) =>
    (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) ||
    ((a.time ? 1 : 0) - (b.time ? 1 : 0)) ||
    (a.time || '').localeCompare(b.time || '') ||
    (a.name || a.text || '').localeCompare(b.name || b.text || '', 'he'));
}

// ---------- reminders ----------

export function alertMinutes(alerts, time) {
  const untimed = !time;
  const t = D.toMinutes(time || UNTIMED_AT);
  const set = new Set();
  if (alerts.includes('dayhour')) { set.add(1440); if (!untimed) set.add(60); }
  if (alerts.includes('morning')) set.add(Math.max(0, t - 8 * 60));
  if (alerts.includes('week')) set.add(10080);
  return [...set].sort((a, b) => a - b).slice(0, 5);
}

export function reminderEvent({ text, date, time, alerts = [], done = false }) {
  const start = time || UNTIMED_AT;
  const end = D.fromMinutes(D.toMinutes(start) + 30);
  return {
    summary: text,
    start: { dateTime: `${date}T${start}:00`, timeZone: D.TZ },
    end: { dateTime: `${date}T${end}:00`, timeZone: D.TZ },
    reminders: { useDefault: false, overrides: alertMinutes(alerts, time).map((minutes) => ({ method: 'popup', minutes })) },
    extendedProperties: {
      private: { app: 'lc', kind: 'reminder', untimed: time ? '0' : '1', done: done ? '1' : '0', alerts: alerts.join(',') },
    },
  };
}

// ---------- courses ----------

/** Weekly dates from `first`, skipping cancelled dates, until `total` sessions. */
export function schedule(first, total, cancelled = new Set()) {
  const dates = [];
  let d = first;
  for (let guard = 0; dates.length < total && guard < total + 500; guard++) {
    if (!cancelled.has(d)) dates.push(d);
    d = D.addDays(d, 7);
  }
  return dates;
}

function allDay(date) {
  return { start: { date }, end: { date: D.addDays(date, 1) } };
}

export function sessionEvent(meta, idx, date) {
  return {
    summary: `${meta.name} ${idx}/${meta.total}`,
    ...allDay(date),
    colorId: meta.colorId,
    transparency: 'transparent',
    reminders: { useDefault: false, overrides: [] },
    extendedProperties: {
      private: {
        app: 'lc', kind: 'session', ctype: 'course', courseId: meta.id, name: meta.name,
        colorId: meta.colorId, total: String(meta.total), first: meta.first, idx: String(idx),
      },
    },
  };
}

export function cancelledEvent(meta, date) {
  return {
    summary: `${meta.name} – מפגש בוטל`,
    ...allDay(date),
    colorId: '8',
    transparency: 'transparent',
    reminders: { useDefault: false, overrides: [] },
    extendedProperties: {
      private: { app: 'lc', kind: 'cancelled', ctype: 'course', courseId: meta.id, name: meta.name, colorId: meta.colorId },
    },
  };
}

/** All courses, built from their session events and cancellation markers. */
export async function loadCourses(store) {
  const events = await store.list({ props: ['ctype=course'] });
  const map = new Map();
  for (const ev of events) {
    const it = itemFromEvent(ev);
    if (!it.courseId) continue;
    if (!map.has(it.courseId)) map.set(it.courseId, { id: it.courseId, sessions: [], cancelled: [] });
    const c = map.get(it.courseId);
    if (it.kind === 'session') c.sessions.push(it);
    else if (it.kind === 'cancelled') c.cancelled.push(it);
  }
  const courses = [];
  for (const c of map.values()) {
    if (!c.sessions.length) continue;
    c.sessions.sort((a, b) => a.idx - b.idx || a.date.localeCompare(b.date));
    const s = c.sessions[0];
    Object.assign(c, { name: s.name, colorId: s.colorId, total: s.total, first: s.first });
    c.cancelled.sort((a, b) => a.date.localeCompare(b.date));
    courses.push(c);
  }
  return courses;
}

export async function runLimited(tasks, limit = 3) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

/**
 * Bring a course's events in line with its definition:
 * creates missing sessions, moves sessions whose date changed, deletes extras.
 */
export async function syncCourse(store, meta, sessions = [], markers = []) {
  const validMarkers = [];
  const tasks = [];
  for (const m of markers) {
    const diff = D.daysBetween(meta.first, m.date);
    if (diff < 0 || diff % 7 !== 0) { tasks.push(() => store.remove(m.id)); continue; }
    validMarkers.push(m);
    if (m.name !== meta.name || m.colorId !== meta.colorId) {
      tasks.push(() => store.patch(m.id, cancelledEvent(meta, m.date)));
    }
  }
  const dates = schedule(meta.first, meta.total, new Set(validMarkers.map((m) => m.date)));

  const byIdx = new Map();
  for (const s of sessions) {
    if (byIdx.has(s.idx) || s.idx < 1 || s.idx > meta.total) tasks.push(() => store.remove(s.id));
    else byIdx.set(s.idx, s);
  }
  for (let i = 1; i <= meta.total; i++) {
    const want = sessionEvent(meta, i, dates[i - 1]);
    const ex = byIdx.get(i);
    if (!ex) tasks.push(() => store.insert(want));
    else if (ex.date !== dates[i - 1] || ex.name !== meta.name || ex.colorId !== meta.colorId ||
      ex.total !== meta.total || ex.first !== meta.first) tasks.push(() => store.patch(ex.id, want));
  }
  await runLimited(tasks, 3);
}

export async function cancelSession(store, course, date) {
  const ev = await store.insert(cancelledEvent(course, date));
  await syncCourse(store, course, course.sessions, [...course.cancelled, itemFromEvent(ev)]);
}

export async function restoreSession(store, course, markerId) {
  await store.remove(markerId);
  await syncCourse(store, course, course.sessions, course.cancelled.filter((m) => m.id !== markerId));
}

export async function deleteCourse(store, course) {
  await runLimited([...course.sessions, ...course.cancelled].map((it) => () => store.remove(it.id)), 3);
}
