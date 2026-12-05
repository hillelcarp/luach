// Date helpers. Dates are handled as local "YYYY-MM-DD" strings everywhere.

export const HE_MONTHS = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
export const HE_DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
export const HE_DAYS_SHORT = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'];

export const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Jerusalem';

export const pad = (n) => String(n).padStart(2, '0');

export function ymd(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function parseYmd(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(s, n) {
  const d = parseYmd(s);
  d.setDate(d.getDate() + n);
  return ymd(d);
}

export function daysBetween(a, b) {
  return Math.round((parseYmd(b) - parseYmd(a)) / 86400000);
}

export const todayYmd = () => ymd(new Date());

export function hhmm(d) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function toMinutes(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

export function fromMinutes(min) {
  const m = Math.max(0, Math.min(min, 23 * 60 + 59));
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** "יום שלישי, 8 בדצמבר 2026" */
export function formatLong(s) {
  const d = parseYmd(s);
  return `יום ${HE_DAYS[d.getDay()]}, ${d.getDate()} ב${HE_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** "ג׳ 8.12" */
export function formatShort(s) {
  const d = parseYmd(s);
  return `${HE_DAYS_SHORT[d.getDay()]} ${d.getDate()}.${d.getMonth() + 1}`;
}

/** "8.12.26" */
export function formatNumeric(s) {
  const d = parseYmd(s);
  return `${d.getDate()}.${d.getMonth() + 1}.${String(d.getFullYear()).slice(2)}`;
}
