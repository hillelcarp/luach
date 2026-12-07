import { CONFIG } from './config.js';
import { LocalStore, GoogleStore, Auth, AuthError } from './store.js';
import * as D from './dates.js';
import * as M from './model.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isTouch = matchMedia('(pointer: coarse)').matches;

const now = new Date();
const state = {
  store: null,
  year: now.getFullYear(),
  month: now.getMonth(),
  byDate: new Map(),     // 'YYYY-MM-DD' -> items
  holidays: new Map(),   // 'YYYY-MM-DD' -> [titles]
  loadSeq: 0,
  openDate: null,
  editId: null,
  timeMode: 'day',
  alerts: new Set(JSON.parse(localStorage.getItem('lc-last-alerts') || '[]')),
  editCourse: null,
  courseColor: '7',
};

const dlg = {
  day: $('#day-dlg'), course: $('#course-dlg'), courses: $('#courses-dlg'), menu: $('#menu-dlg'),
};
const anyDialogOpen = () => Object.values(dlg).some((d) => d.open);

// ---------- feedback ----------

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function setSync(s) {
  const el = $('#sync');
  el.className = 'sync' + (s === 'error' ? ' error' : '');
  el.textContent = { loading: 'טוען…', saving: 'שומר…', ok: '', error: navigator.onLine ? 'שגיאת סנכרון' : 'לא מקוון' }[s] ?? '';
}

function handleError(e) {
  if (e instanceof AuthError) {
    toast('החיבור ל-Google פג, מתחבר מחדש…');
    setTimeout(() => Auth.login(true), 900);
    return;
  }
  console.error(e);
  setSync('error');
  toast(navigator.onLine ? `שגיאה: ${String(e.message || e).slice(0, 140)}` : 'אין חיבור לאינטרנט', 4000);
}

/** Runs a change, shows progress, reloads the month afterwards. */
async function busy(fn, doneMsg) {
  setSync('saving');
  try {
    await fn();
    if (doneMsg) toast(doneMsg);
    await loadMonth();
    return true;
  } catch (e) {
    handleError(e);
    return false;
  }
}

// ---------- month view ----------

function gridRange() {
  const first = new Date(state.year, state.month, 1);
  const days = new Date(state.year, state.month + 1, 0).getDate();
  const rows = Math.ceil((first.getDay() + days) / 7);
  const start = new Date(state.year, state.month, 1 - first.getDay());
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + rows * 7);
  return { start, end, rows };
}

function pillHtml(it) {
  if (it.kind === 'session') {
    const past = it.date < D.todayYmd();
    return `<span class="pill course${past ? ' past' : ''}" style="--c:${M.COLORS[it.colorId] || M.COLORS['7']}"><span class="n">${it.idx}/${it.total}</span> ${esc(it.name)}</span>`;
  }
  if (it.kind === 'cancelled') return `<span class="pill cancelled">${esc(it.name)}</span>`;
  return `<span class="pill rem${it.done ? ' done' : ''}">${it.time ? `<b>${it.time}</b> ` : ''}${esc(it.text)}</span>`;
}

function renderMonth() {
  const { start, rows } = gridRange();
  $('#month-title').textContent = `${D.HE_MONTHS[state.month]} ${state.year}`;
  const grid = $('#grid');
  grid.style.setProperty('--rows', rows);
  const today = D.todayYmd();
  const maxPills = 3;
  let html = '';
  for (let i = 0; i < rows * 7; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const key = D.ymd(d);
    const items = M.sortItems(state.byDate.get(key) || []);
    const hol = state.holidays.get(key) || [];
    const cls = ['cell'];
    if (d.getMonth() !== state.month) cls.push('out');
    if (key === today) cls.push('today');
    if (d.getDay() === 6) cls.push('sat');
    if (hol.length) cls.push('has-hol');
    const shown = items.length > maxPills ? items.slice(0, maxPills - 1) : items;
    const more = items.length - shown.length;
    html += `<button type="button" class="${cls.join(' ')}" data-date="${key}" aria-label="${esc(D.formatLong(key))}">
      <span class="cell-head"><span class="num">${d.getDate()}</span>${hol.length ? `<span class="hol">${esc(hol.join(' · '))}</span>` : ''}</span>
      <span class="items">${shown.map(pillHtml).join('')}${more ? `<span class="more">+${more} נוספים</span>` : ''}</span>
    </button>`;
  }
  grid.innerHTML = html;
}

function applyEvents(events, holidays) {
  state.byDate = new Map();
  for (const ev of events) {
    if (ev.status === 'cancelled') continue;
    const it = M.itemFromEvent(ev);
    if (!state.byDate.has(it.date)) state.byDate.set(it.date, []);
    state.byDate.get(it.date).push(it);
  }
  state.holidays = new Map();
  for (const h of holidays) {
    if (!state.holidays.has(h.date)) state.holidays.set(h.date, []);
    const list = state.holidays.get(h.date);
    if (!list.includes(h.title)) list.push(h.title);
  }
}

function cacheKey() {
  return `lc-cache-${state.store.kind}-${state.year}-${state.month}`;
}

async function loadMonth() {
  const seq = ++state.loadSeq;
  const { start, end } = gridRange();
  setSync('loading');
  try {
    const [events, holidays] = await Promise.all([
      state.store.list({ timeMin: start.toISOString(), timeMax: end.toISOString() }),
      state.store.holidays(start.toISOString(), end.toISOString()).catch(() => []),
    ]);
    if (seq !== state.loadSeq) return;
    applyEvents(events, holidays);
    try { localStorage.setItem(cacheKey(), JSON.stringify({ events, holidays })); } catch { /* storage full */ }
    renderMonth();
    if (dlg.day.open) renderDayItems();
    setSync('ok');
  } catch (e) {
    if (seq === state.loadSeq) handleError(e);
  }
}

function goMonth(delta) {
  const d = new Date(state.year, state.month + delta, 1);
  state.year = d.getFullYear();
  state.month = d.getMonth();
  // Show what we had last time immediately, then refresh.
  const cached = state.store && localStorage.getItem(cacheKey());
  if (cached) { const c = JSON.parse(cached); applyEvents(c.events, c.holidays); } else applyEvents([], []);
  renderMonth();
  if (state.store) loadMonth();
}

function goToday() {
  const t = new Date();
  goMonth((t.getFullYear() - state.year) * 12 + (t.getMonth() - state.month));
}

// ---------- day sheet ----------

function itemsOfOpenDay() {
  return M.sortItems(state.byDate.get(state.openDate) || []);
}

function findItem(id) {
  for (const list of state.byDate.values()) {
    const it = list.find((x) => x.id === id);
    if (it) return it;
  }
  return null;
}

function openDay(date) {
  state.openDate = date;
  resetReminderForm();
  $('#day-title').textContent = D.formatLong(date);
  $('#day-holidays').textContent = (state.holidays.get(date) || []).join(' · ');
  renderDayItems();
  dlg.day.showModal();
  if (!isTouch) $('#rem-text').focus();
  else $('#rem-text').blur();
}

function renderDayItems() {
  const html = itemsOfOpenDay().map((it) => {
    if (it.kind === 'session') {
      return `<li class="di" style="--c:${M.COLORS[it.colorId]}">
        <span class="bar"></span>
        <div class="main"><div class="t">${esc(it.name)}</div><div class="s">מפגש ${it.idx} מתוך ${it.total}</div></div>
        <div class="acts">
          <button class="btn" type="button" data-act="cancel" data-id="${it.id}">ביטול מפגש</button>
          <button class="icon-btn" type="button" data-act="course" data-id="${it.id}" title="עריכת הקורס" aria-label="עריכת הקורס"><svg class="ic" viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z M13 7l4 4"/></svg></button>
        </div></li>`;
    }
    if (it.kind === 'cancelled') {
      return `<li class="di cancelled" style="--c:${M.COLORS[it.colorId]}">
        <span class="bar"></span>
        <div class="main"><div class="t">${esc(it.name)}</div><div class="s">המפגש בוטל, המפגשים הבאים הוזזו שבוע</div></div>
        <div class="acts"><button class="btn" type="button" data-act="restore" data-id="${it.id}">החזרת המפגש</button></div></li>`;
    }
    const alertNames = it.alerts.map((a) => M.ALERTS[a][it.time ? 'timed' : 'untimed']).join(' · ');
    return `<li class="di${it.done ? ' done' : ''}">
      <button class="check${it.done ? ' on' : ''}" type="button" data-act="done" data-id="${it.id}" aria-label="${it.done ? 'סימון כלא בוצע' : 'סימון כבוצע'}"></button>
      <div class="main"><div class="t">${it.time ? `${it.time} · ` : ''}${esc(it.text)}</div>${alertNames ? `<div class="s">התראה: ${esc(alertNames)}</div>` : ''}</div>
      <div class="acts">
        <button class="icon-btn" type="button" data-act="edit" data-id="${it.id}" title="עריכה" aria-label="עריכה"><svg class="ic" viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z M13 7l4 4"/></svg></button>
        <button class="icon-btn" type="button" data-act="delete" data-id="${it.id}" title="מחיקה" aria-label="מחיקה"><svg class="ic" viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v6M14 11v6"/></svg></button>
      </div></li>`;
  }).join('');
  $('#day-items').innerHTML = html;
}

function renderAlertChips() {
  const timed = state.timeMode === 'time';
  $('#rem-alerts').innerHTML = Object.entries(M.ALERTS).map(([key, label]) =>
    `<button type="button" class="chip${state.alerts.has(key) ? ' on' : ''}" data-alert="${key}" aria-pressed="${state.alerts.has(key)}">${label[timed ? 'timed' : 'untimed']}</button>`).join('');
}

function setTimeMode(mode) {
  state.timeMode = mode;
  for (const b of document.querySelectorAll('.seg button')) b.classList.toggle('on', b.dataset.mode === mode);
  $('#rem-time').hidden = mode !== 'time';
  renderAlertChips();
}

function resetReminderForm() {
  state.editId = null;
  $('#rem-text').value = '';
  $('#rem-time').value = '09:00';
  $('#rem-date').hidden = true;
  $('#rem-form-label').textContent = 'תזכורת חדשה';
  $('#rem-submit').textContent = 'הוספה';
  $('#rem-cancel-edit').hidden = true;
  state.alerts = new Set(JSON.parse(localStorage.getItem('lc-last-alerts') || '[]'));
  setTimeMode('day');
}

function startEditReminder(it) {
  state.editId = it.id;
  $('#rem-text').value = it.text;
  $('#rem-time').value = it.time || '09:00';
  $('#rem-date').value = it.date;
  $('#rem-date').hidden = false;
  $('#rem-form-label').textContent = 'עריכת תזכורת';
  $('#rem-submit').textContent = 'שמירה';
  $('#rem-cancel-edit').hidden = false;
  state.alerts = new Set(it.alerts);
  setTimeMode(it.time ? 'time' : 'day');
  $('#rem-text').focus();
}

async function submitReminder(e) {
  e.preventDefault();
  const text = $('#rem-text').value.trim();
  if (!text) { $('#rem-text').focus(); return; }
  const time = state.timeMode === 'time' ? $('#rem-time').value : null;
  if (state.timeMode === 'time' && !time) { $('#rem-time').focus(); return; }
  const alerts = Object.keys(M.ALERTS).filter((a) => state.alerts.has(a));
  const editing = state.editId ? findItem(state.editId) : null;
  const date = editing ? ($('#rem-date').value || editing.date) : state.openDate;
  const ev = M.reminderEvent({ text, date, time, alerts, done: editing?.done });
  localStorage.setItem('lc-last-alerts', JSON.stringify(alerts));

  const btn = $('#rem-submit');
  btn.disabled = true;
  setSync('saving');
  try {
    if (editing) {
      await state.store.patch(editing.id, ev);
      toast('התזכורת עודכנה');
    } else {
      const created = await state.store.insert(ev);
      // Show it right away; the reload below confirms it.
      const it = M.itemFromEvent(created);
      if (!state.byDate.has(it.date)) state.byDate.set(it.date, []);
      state.byDate.get(it.date).push(it);
      renderMonth();
      toast('התזכורת נוספה');
    }
    resetReminderForm();
    renderDayItems();
    loadMonth();
  } catch (err) {
    handleError(err);
  } finally {
    btn.disabled = false;
  }
}

async function onDayAction(e) {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const it = findItem(b.dataset.id);
  if (!it) return;
  const act = b.dataset.act;

  if (act === 'done') {
    const ev = M.reminderEvent({ text: it.text, date: it.date, time: it.time, alerts: it.alerts, done: !it.done });
    it.done = !it.done;
    renderDayItems(); renderMonth();
    busy(() => state.store.patch(it.id, { extendedProperties: ev.extendedProperties }));
  } else if (act === 'edit') {
    startEditReminder(it);
  } else if (act === 'delete') {
    if (!confirm(`למחוק את התזכורת "${it.text}"?`)) return;
    if (state.editId === it.id) resetReminderForm();
    busy(() => state.store.remove(it.id), 'התזכורת נמחקה');
  } else if (act === 'cancel') {
    if (!confirm(`לבטל את מפגש ${it.idx} של "${it.name}" (${D.formatShort(it.date)})?\n\nהמפגש הזה וכל המפגשים שאחריו יזוזו שבוע קדימה.`)) return;
    busy(async () => {
      const c = await getCourse(it.courseId);
      await M.cancelSession(state.store, c, it.date);
      const last = (await getCourse(it.courseId)).sessions.at(-1);
      toast(`המפגש בוטל. המפגש האחרון יהיה ב-${D.formatShort(last.date)}`, 4000);
    });
  } else if (act === 'restore') {
    if (!confirm(`להחזיר את המפגש של "${it.name}" ב-${D.formatShort(it.date)}?\n\nהמפגשים הבאים יחזרו שבוע אחורה.`)) return;
    busy(async () => {
      const c = await getCourse(it.courseId);
      await M.restoreSession(state.store, c, it.id);
    }, 'המפגש הוחזר');
  } else if (act === 'course') {
    try {
      const c = await getCourse(it.courseId);
      dlg.day.close();
      openCourse(c);
    } catch (err) { handleError(err); }
  }
}

async function getCourse(id) {
  const c = (await M.loadCourses(state.store)).find((x) => x.id === id);
  if (!c) throw new Error('הקורס לא נמצא');
  return c;
}

// ---------- course editor ----------

function renderSwatches() {
  $('#c-colors').innerHTML = M.COLOR_ORDER.map((id) =>
    `<button type="button" class="swatch${id === state.courseColor ? ' on' : ''}" data-color="${id}" style="--c:${M.COLORS[id]}" aria-label="צבע"></button>`).join('');
}

function updateCoursePreview() {
  const first = $('#c-first').value;
  const total = Number($('#c-total').value);
  const el = $('#c-preview');
  if (!first || !(total >= 1 && total <= 200)) { el.textContent = ''; return; }
  const c = state.editCourse;
  const cancelled = new Set(c && c.first === first ? c.cancelled.map((m) => m.date) : []);
  const dates = M.schedule(first, total, cancelled);
  el.textContent = `כל יום ${D.HE_DAYS[D.parseYmd(first).getDay()]}. המפגש האחרון: ${D.formatLong(dates.at(-1))}` +
    (cancelled.size ? ` (כולל ${cancelled.size} מפגשים שבוטלו)` : '');
}

async function openCourse(course, defaultDate) {
  state.editCourse = course || null;
  $('#course-title').textContent = course ? 'עריכת קורס' : 'קורס חדש';
  $('#c-name').value = course?.name || '';
  $('#c-first').value = course?.first || defaultDate || D.todayYmd();
  $('#c-total').value = course?.total || 10;
  $('#c-delete').hidden = !course;
  if (course) state.courseColor = course.colorId;
  else {
    let used = [];
    try { used = (await M.loadCourses(state.store)).map((c) => c.colorId); } catch { /* offline */ }
    state.courseColor = M.COLOR_ORDER.find((id) => !used.includes(id)) || M.COLOR_ORDER[0];
  }
  renderSwatches();
  updateCoursePreview();
  dlg.course.showModal();
  if (!course && !isTouch) $('#c-name').focus();
}

async function submitCourse(e) {
  e.preventDefault();
  const name = $('#c-name').value.trim();
  const first = $('#c-first').value;
  const total = Math.round(Number($('#c-total').value));
  if (!name || !first || !(total >= 1 && total <= 200)) return;
  const old = state.editCourse;
  const meta = { id: old?.id || M.uid(), name, first, total, colorId: state.courseColor };
  dlg.course.close();
  toast(old ? 'מעדכן את המפגשים…' : 'יוצר את המפגשים…', 10000);
  const ok = await busy(async () => {
    const fresh = old ? await getCourse(old.id) : null;
    await M.syncCourse(state.store, meta, fresh?.sessions || [], fresh?.cancelled || []);
  }, old ? 'הקורס עודכן' : `נוצרו ${total} מפגשים`);
  if (ok && !old) {
    // Jump to the month where the course starts.
    const d = D.parseYmd(first);
    if (d.getFullYear() !== state.year || d.getMonth() !== state.month) goMonth((d.getFullYear() - state.year) * 12 + d.getMonth() - state.month);
  }
}

async function removeCourse() {
  const c = state.editCourse;
  if (!c || !confirm(`למחוק את הקורס "${c.name}" ואת כל ${c.total} המפגשים שלו?\nאי אפשר לבטל את הפעולה.`)) return;
  dlg.course.close();
  toast('מוחק…', 10000);
  await busy(async () => M.deleteCourse(state.store, await getCourse(c.id)), 'הקורס נמחק');
}

// ---------- course list ----------

async function openCourses() {
  $('#courses-list').innerHTML = '<div class="muted">טוען…</div>';
  dlg.courses.showModal();
  try {
    const courses = await M.loadCourses(state.store);
    renderCourses(courses);
  } catch (e) {
    $('#courses-list').innerHTML = '';
    handleError(e);
  }
}

function renderCourses(courses) {
  const today = D.todayYmd();
  const info = courses.map((c) => {
    const done = c.sessions.filter((s) => s.date < today).length;
    const next = c.sessions.find((s) => s.date >= today);
    return { c, done, next, last: c.sessions.at(-1) };
  });
  const active = info.filter((x) => x.next).sort((a, b) => a.next.date.localeCompare(b.next.date));
  const finished = info.filter((x) => !x.next).sort((a, b) => b.last.date.localeCompare(a.last.date));
  const card = ({ c, done, next, last }) => `
    <button type="button" class="course-card${next ? '' : ' finished'}" data-course="${esc(c.id)}" style="--c:${M.COLORS[c.colorId]}">
      <span class="bar"></span>
      <span class="main">
        <div class="name">${esc(c.name)}</div>
        <div class="meta">${next
          ? `${next.date === today ? 'היום' : `הבא: ${D.formatShort(next.date)}`} · מפגש ${next.idx} מתוך ${c.total} · מסתיים ${D.formatNumeric(last.date)}`
          : `הסתיים ${D.formatNumeric(last.date)} · ${c.total} מפגשים`}${c.cancelled.length ? ` · ${c.cancelled.length} בוטלו` : ''}</div>
        <div class="progress"><span style="width:${Math.round((done / c.total) * 100)}%"></span></div>
      </span>
    </button>`;
  $('#courses-list').innerHTML = !courses.length
    ? '<div class="muted">עדיין אין קורסים.</div>'
    : active.map(card).join('') + (finished.length ? `<div class="section-title">הסתיימו</div>${finished.map(card).join('')}` : '');
  $('#courses-list').onclick = (e) => {
    const b = e.target.closest('[data-course]');
    if (!b) return;
    dlg.courses.close();
    openCourse(courses.find((c) => c.id === b.dataset.course));
  };
}

// ---------- menu ----------

function openMenu() {
  const google = state.store.kind === 'google';
  $('#menu-status').textContent = google
    ? `מחובר ל-Google. הנתונים נשמרים ביומן "${CONFIG.CALENDAR_NAME}".`
    : 'מצב הדגמה: הנתונים נשמרים רק במכשיר הזה. כדי לסנכרן עם הפלאפון צריך לחבר את Google (ראה SETUP.md).';
  $('#logout-btn').hidden = !google;
  $('#clear-demo-btn').hidden = google;
  dlg.menu.showModal();
}

// ---------- wiring ----------

function wire() {
  const weekdays = D.HE_DAYS.map((d, i) => `<div><span class="wd-long">${d}</span><span class="wd-short">${D.HE_DAYS_SHORT[i]}</span></div>`).join('');
  $('#weekdays').innerHTML = weekdays;

  $('#prev').onclick = () => goMonth(-1);
  $('#next').onclick = () => goMonth(1);
  $('#today-btn').onclick = goToday;
  $('#courses-btn').onclick = openCourses;
  $('#menu-btn').onclick = openMenu;
  $('#grid').onclick = (e) => { const c = e.target.closest('.cell'); if (c) openDay(c.dataset.date); };

  // Close buttons and click on backdrop.
  for (const d of Object.values(dlg)) {
    d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
  }

  // Day sheet
  $('#day-items').onclick = onDayAction;
  $('#rem-form').onsubmit = submitReminder;
  $('.seg').onclick = (e) => { const b = e.target.closest('button'); if (b) { setTimeMode(b.dataset.mode); if (b.dataset.mode === 'time') $('#rem-time').focus(); } };
  $('#rem-alerts').onclick = (e) => {
    const b = e.target.closest('[data-alert]');
    if (!b) return;
    const k = b.dataset.alert;
    if (state.alerts.has(k)) state.alerts.delete(k); else state.alerts.add(k);
    renderAlertChips();
  };
  $('#rem-cancel-edit').onclick = resetReminderForm;
  $('#add-course-here').onclick = () => { const date = state.openDate; dlg.day.close(); openCourse(null, date); };

  // Course editor
  $('#course-form').onsubmit = submitCourse;
  $('#c-first').oninput = updateCoursePreview;
  $('#c-total').oninput = updateCoursePreview;
  $('#c-colors').onclick = (e) => { const b = e.target.closest('[data-color]'); if (b) { state.courseColor = b.dataset.color; renderSwatches(); } };
  $('#c-delete').onclick = removeCourse;
  $('#new-course-btn').onclick = () => { dlg.courses.close(); openCourse(null); };

  // Menu
  $('#refresh-btn').onclick = () => { dlg.menu.close(); loadMonth(); };
  $('#logout-btn').onclick = () => {
    if (!confirm('להתנתק מ-Google במכשיר הזה?')) return;
    Auth.logout();
    for (const k of Object.keys(localStorage)) if (k.startsWith('lc-cache-')) localStorage.removeItem(k);
    location.reload();
  };
  $('#clear-demo-btn').onclick = () => {
    if (!confirm('למחוק את כל נתוני ההדגמה מהמכשיר הזה?')) return;
    state.store.clear();
    dlg.menu.close();
    loadMonth();
  };

  // Keyboard: arrows move months (RTL: right = previous).
  document.addEventListener('keydown', (e) => {
    if (anyDialogOpen() || e.target.matches('input, textarea')) return;
    if (e.key === 'ArrowRight') goMonth(-1);
    else if (e.key === 'ArrowLeft') goMonth(1);
    else if (e.key === 't' || e.key === 'א') goToday();
  });

  // Swipe on phone: swipe right -> next month (RTL), swipe left -> previous.
  let sx = 0; let sy = 0;
  $('#grid').addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  $('#grid').addEventListener('touchend', (e) => {
    const dx = e.changedTouches[0].clientX - sx; const dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 60 && Math.abs(dy) < 50) goMonth(dx > 0 ? 1 : -1);
  }, { passive: true });

  // Pick up changes made on the other device.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !state.store) return;
    if (maybeRefreshToken()) return;
    loadMonth();
  });
  setInterval(() => {
    if (document.visibilityState !== 'visible' || !state.store) return;
    if (maybeRefreshToken()) return;
    if (!anyDialogOpen()) loadMonth();
  }, 120_000);
  window.addEventListener('online', () => state.store && loadMonth());
}

/** Renews the Google token before it expires, when nothing is being edited. */
function maybeRefreshToken() {
  if (state.store?.kind !== 'google' || anyDialogOpen()) return false;
  if (Auth.expiresIn() > 5 * 60_000) return false;
  sessionStorage.setItem('lc-view', JSON.stringify({ y: state.year, m: state.month }));
  Auth.login(true);
  return true;
}

// ---------- start ----------

async function startApp(store) {
  state.store = store;
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#demo-banner').hidden = store.kind !== 'demo';
  const view = JSON.parse(sessionStorage.getItem('lc-view') || 'null');
  sessionStorage.removeItem('lc-view');
  if (view) { state.year = view.y; state.month = view.m; }
  const cached = localStorage.getItem(cacheKey());
  if (cached) { const c = JSON.parse(cached); applyEvents(c.events, c.holidays); }
  renderMonth();
  try {
    await store.init();
    await loadMonth();
  } catch (e) {
    handleError(e);
  }
}

function showLogin() {
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#login-btn').onclick = () => Auth.login(false);
}

async function boot() {
  wire();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  if (!CONFIG.GOOGLE_CLIENT_ID) return startApp(new LocalStore());

  const r = Auth.consumeRedirect();
  if (r?.error) {
    sessionStorage.setItem('lc-silent-failed', '1');
    if (!r.silent && r.error !== 'access_denied') toast(`ההתחברות נכשלה: ${r.error}`, 5000);
  }
  if (Auth.token()) {
    sessionStorage.removeItem('lc-silent-failed');
    return startApp(new GoogleStore());
  }
  if (Auth.wasLoggedIn() && !sessionStorage.getItem('lc-silent-failed')) {
    Auth.login(true); // returns right away with a fresh token
    return;
  }
  showLogin();
}

boot();
