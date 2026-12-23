// Down Dog Lodge - Feeding alerts
// Emails Ryan when an overnight boarding dog has back-to-back 0% meals.
// Runs at 9am (AM), 2pm (LUNCH) and 8pm (PM) Los Angeles time.
//
// Env vars (set on Railway):
//   GINGR_SUBDOMAIN        e.g. ddl (already set for the whiteboard)
//   GINGR_API_KEY          already set for the whiteboard (used for checked-in status)
//   GINGR_BOT_USER         Gingr login (email/username) for the bot staff user
//   GINGR_BOT_PASSWORD     that user's password
//   RESEND_API_KEY         API key from resend.com
//   FEEDING_ALERT_TO       default rsiegelman@downdoglodge.com
//   FEEDING_ALERT_FROM     default "DDL Feeding Alerts <onboarding@resend.dev>"
//   FEEDING_CHECK_TOKEN    secret for the manual test endpoint (optional)

const axios = require('axios');
const fs = require('fs');
const path = require('path');

const TZ = 'America/Los_Angeles';
const SUB = process.env.GINGR_SUBDOMAIN || 'ddl';
const BASE = 'https://' + SUB + '.gingrapp.com';
Object.assign(axios.defaults.headers.common, {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: BASE + '/auth/login',
  Origin: BASE
});
const TO = process.env.FEEDING_ALERT_TO || 'rsiegelman@downdoglodge.com';
const FROM = process.env.FEEDING_ALERT_FROM || 'DDL Feeding Alerts <onboarding@resend.dev>';

const RUNS = { '9:00': 'AM', '14:00': 'LUNCH', '20:00': 'PM' };
const SCHED = { AM: '1', LUNCH: '2', PM: '3' };
const LABEL = { '1': 'AM', '2': 'LUNCH', '3': 'PM' };

// ---------- Date helpers ----------
function laParts(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: 'numeric', minute: '2-digit', hour12: false
  });
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  const hour = Number(p.hour) % 24;
  return { date: p.year + '-' + p.month + '-' + p.day, hour, minute: Number(p.minute) };
}
function shiftDate(d, n) {
  const x = new Date(d + 'T12:00:00Z');
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
function niceDate(d, upper) {
  const x = new Date(d + 'T12:00:00Z');
  const wd = x.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  const s = (upper ? wd.toUpperCase() : wd) + ', ' + (x.getUTCMonth() + 1) + '/' + x.getUTCDate() + '/' + String(x.getUTCFullYear()).slice(2);
  return s;
}

// ---------- Gingr web session ----------
let cookieJar = {};
function storeCookies(res) {
  const set = res.headers['set-cookie'] || [];
  for (const c of set) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    cookieJar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
}
function cookieHeader() {
  return Object.entries(cookieJar).map(([k, v]) => k + '=' + v).join('; ');
}

async function login() {
  const user = process.env.GINGR_BOT_USER;
  const pass = process.env.GINGR_BOT_PASSWORD;
  if (!user || !pass) throw new Error('GINGR_BOT_USER / GINGR_BOT_PASSWORD not set');
  cookieJar = {};
  const page = await axios.get(BASE + '/auth/login', { validateStatus: () => true });
  storeCookies(page);
  const m = String(page.data).match(/name="gingr_csrf_token"\s+value="([^"]+)"/) ||
            String(page.data).match(/value="([^"]+)"\s+name="gingr_csrf_token"/);
  const csrf = m ? m[1] : (cookieJar.gingr_csrf_cookie || '');
  const body = new URLSearchParams({ gingr_csrf_token: csrf, identity: user, password: pass, remember: '1' });
  const res = await axios.post(BASE + '/auth/login', body.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader() },
    maxRedirects: 0,
    validateStatus: () => true
  });
  storeCookies(res);
  if (res.status >= 400) throw new Error('Gingr login failed with status ' + res.status + ' (login page ' + page.status + ', csrf ' + (csrf ? 'found' : 'missing') + ', cookies ' + Object.keys(cookieJar).join('/') + '): ' + String(res.data).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200));
}

async function getReport(date, retried) {
  const res = await axios.get(BASE + '/reports/get_report_data', {
    params: { date, report_type: 'feeding' },
    headers: { Cookie: cookieHeader(), 'X-Requested-With': 'XMLHttpRequest' },
    maxRedirects: 0,
    validateStatus: () => true
  });
  storeCookies(res);
  const ok = res.status === 200 && res.data && Array.isArray(res.data.rows);
  if (ok) return res.data;
  if (retried) throw new Error('Gingr feeding report unavailable after login (status ' + res.status + ')');
  await login();
  return getReport(date, true);
}

// ---------- Reservations (API key) ----------
function fmtStamp(sec) {
  const d = new Date(sec * 1000);
  const day = d.toLocaleDateString('en-US', { timeZone: TZ, weekday: 'short', month: 'numeric', day: 'numeric', year: '2-digit' });
  const time = d.toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).replace(' ', '').toLowerCase();
  return day + ' @ ' + time;
}
// Gingr date strings like "2026-12-14 17:30:00" are LA local time
function laStringToSec(str) {
  const m = String(str).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const asLA = new Date(new Date(guess).toLocaleString('en-US', { timeZone: TZ }));
  const asUTC = new Date(new Date(guess).toLocaleString('en-US', { timeZone: 'UTC' }));
  return Math.round((guess + (asUTC - asLA)) / 1000);
}
function toSec(v) {
  if (v === null || v === undefined || v === '') return null;
  if (/^\d+$/.test(String(v))) return Number(v);
  return laStringToSec(v);
}

// Animals currently checked in, with their scheduled end
async function getCheckedIn() {
  const key = process.env.GINGR_API_KEY;
  if (!key) throw new Error('GINGR_API_KEY not set');
  const body = new URLSearchParams({ key, checked_in: 'true' }).toString();
  const r = await axios.post(BASE + '/api/v1/reservations', body, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000
  });
  if (r.data && r.data.error) throw new Error('Gingr reservations error: ' + JSON.stringify(r.data));
  const list = r.data && r.data.data ? (Array.isArray(r.data.data) ? r.data.data : Object.values(r.data.data)) : [];
  const byAnimal = {};
  for (const res of list) {
    const aid = String(res.animal_id || (res.animal && res.animal.id) || '');
    if (aid) byAnimal[aid] = toSec(res.end_date || res.end_stamp || res.check_out_date);
  }
  return byAnimal;
}

// ---------- Snapshots: first value seen for each dog/day/meal (to spot amended entries) ----------
// Gingr only keeps the latest value, so we remember what we saw first and flag later changes.
const SNAP_FILE = process.env.FEEDING_SNAPSHOT_FILE || (fs.existsSync('/data') ? '/data/feeding-snapshots.json' : path.join(__dirname, 'feeding-snapshots.json'));
let snaps = {};
try { snaps = JSON.parse(fs.readFileSync(SNAP_FILE, 'utf8')); } catch (e) { snaps = {}; }
let snapsDirty = false;
function recordRow(d, row) {
  const a = row.administrationData || {};
  for (const k of ['1', '2', '3']) {
    const st = a[k] && a[k].report_status;
    if (!st || st === 'N/A') continue;
    const key = d + '|' + row.animal_id + '|' + k;
    if (!(key in snaps)) { snaps[key] = st; snapsDirty = true; }
  }
}
function firstSeen(d, animalId, k) { return snaps[d + '|' + animalId + '|' + k]; }
function saveSnaps() {
  if (!snapsDirty) return;
  const cutoff = shiftDate(laParts().date, -10);
  for (const key of Object.keys(snaps)) if (key.slice(0, 10) < cutoff) delete snaps[key];
  try { fs.writeFileSync(SNAP_FILE, JSON.stringify(snaps)); snapsDirty = false; } catch (e) { console.error('[feeding] could not save snapshots:', e.message); }
}
// Railway stops the old copy on each deploy (SIGTERM). Save and exit cleanly so it isn't reported as a crash.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { try { snapsDirty = true; saveSnaps(); } catch (e) {} process.exit(0); });
}
async function snapshotNow() {
  const today = laParts().date;
  for (const d of [shiftDate(today, -1), today]) {
    const q = await getReport(d);
    for (const row of q.rows || []) recordRow(d, row);
  }
  saveSnaps();
}

// ---------- Core check ----------
// Rough meal times, used to tell "dog was here but no entry" (N/A) from
// "dog not here yet / already gone / meal hasn't happened" (---)
const MEAL_TIME = { '1': '08:00', '2': '12:00', '3': '16:00' };
// N/A = no feeding scheduled for that meal, or here but nothing entered
function wasHereFor(dog, d, k) {
  if (dog.sched && !dog.sched.includes(k)) return true;
  const t = laStringToSec(d + ' ' + MEAL_TIME[k]);
  if (t === null || t > Date.now() / 1000) return false;
  if (dog.checkIn && dog.checkIn > t) return false;
  if (dog.checkOut && dog.checkOut < t) return false;
  return true;
}
async function findConsecutiveZeros(date, meal) {
  const mk = SCHED[meal];
  const days = [shiftDate(date, -3), shiftDate(date, -2), shiftDate(date, -1), date];
  const dogs = {};
  for (const d of days) {
    const q = await getReport(d);
    for (const row of q.rows) {
      recordRow(d, row);
      const id = row.animal_id;
      if (!dogs[id]) dogs[id] = { meals: {}, board: false };
      const dog = dogs[id];
      dog.name = String(row.animal_name || '').trim() + ' ' + String(row.owner_last_name || '').trim();
      dog.breed = String(row.breed || '').trim();
      if (/board/i.test(row.reservation_type || '')) {
        dog.checkIn = toSec(row.check_in_stamp);
        dog.checkOut = toSec(row.check_out_stamp);
        dog.sched = Object.keys(((row.feedingScheduleData || {}).feedingSchedules) || {});
        if (d === date) dog.board = true;
      }
      const a = row.administrationData || {};
      for (const k of ['1', '2', '3']) {
        const st = a[k] && a[k].report_status;
        if (st && st !== 'N/A') dog.meals[d + '|' + k] = st; // blank / N/A skipped, does not break a streak
      }
    }
  }
  const flagged = [];
  for (const id in dogs) {
    const dog = dogs[id];
    if (!dog.board) continue;
    const m = dog.meals;
    if (m[date + '|' + mk] !== '0%') continue;
    const keys = Object.keys(m).sort();
    const i = keys.indexOf(date + '|' + mk);
    let j = i;
    while (j > 0 && m[keys[j - 1]] === '0%') j--;
    if (i - j < 1) continue;
    const streak = new Set(keys.slice(j, i + 1));
    const yday = shiftDate(date, -1);
    let firstDay = keys[j].split('|')[0];
    // Always show the previous day too, when the dog was here for any of it
    if (firstDay > yday && ['1', '2', '3'].some(k => m[yday + '|' + k] || wasHereFor(dog, yday, k))) firstDay = yday;
    const dayList = [];
    for (let d = firstDay; d <= date; d = shiftDate(d, 1)) dayList.push(d);
    flagged.push({
      animalId: String(id), dog: dog.name, breed: dog.breed, checkIn: dog.checkIn, checkOut: dog.checkOut,
      days: dayList.map(d => ({
        date: d,
        meals: ['1', '2', '3'].map(k => {
          const cur = m[d + '|' + k];
          const first = firstSeen(d, id, k);
          return { label: LABEL[k], value: cur || (wasHereFor(dog, d, k) ? 'N/A' : '---'), red: streak.has(d + '|' + k), amendedFrom: cur && first && first !== cur ? first : null };
        })
      }))
    });
  }
  if (flagged.length) {
    let here = {};
    let hereOk = true;
    try { here = await getCheckedIn(); } catch (e) { hereOk = false; console.error('[feeding] checked-in lookup failed:', e.message); }
    for (const f of flagged) {
      if (!hereOk) { f.status = 'UNKNOWN'; f.end = f.checkOut; continue; }
      f.status = f.animalId in here ? 'DDL' : 'HOME';
      f.end = f.status === 'DDL' ? here[f.animalId] : f.checkOut;
    }
  }
  saveSnaps();
  return flagged;
}


// ---------- Supervisors from Homebase (read only) ----------
function hbRole(s) {
  const parts = [s.role, s.role_name, s.job_name, s.position, s.department, s.department_name,
    s.job && (s.job.name || s.job.role), s.role && s.role.name, s.department && s.department.name];
  return parts.filter(x => typeof x === 'string').join(' ');
}
function hbFirst(s, people) {
  const u = s.user || s.employee || {};
  return s.first_name || u.first_name || (people[s.user_id] || '') || '';
}
function laHour(iso) {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date(iso))) % 24;
}
async function hbPeople(hb, loc) {
  const map = {};
  try {
    const emps = await hb.hbGetAll('/locations/' + loc + '/employees', {});
    for (const e of emps) {
      const id = e.id || e.user_id;
      const first = e.first_name || (e.user && e.user.first_name);
      if (id && first) map[id] = first;
    }
  } catch (e) { console.error('[feeding] homebase employees:', e.message); }
  return map;
}
async function hbShifts(from, to) {
  const hb = require('./staffingLog');
  const loc = await hb.hbLocationId();
  const shifts = await hb.hbGetAll('/locations/' + loc + '/shifts', {
    start_date: hb.laMidnightIso(from), end_date: hb.laMidnightIso(hb.addDays(to, 1)), open: false, with_note: false, date_filter: 'start_at'
  });
  return { hb, loc, shifts };
}
// Returns { 'YYYY-MM-DD': { am: 'Name', pm: 'Name' } } using shifts whose role mentions "sup"
async function getSups(dates) {
  const out = {};
  for (const d of dates) out[d] = { am: '---', pm: '---' };
  if (!process.env.HOMEBASE_API_KEY || !dates.length) return out;
  try {
    const sorted = [...dates].sort();
    const { hb, loc, shifts } = await hbShifts(sorted[0], sorted[sorted.length - 1]);
    const people = await hbPeople(hb, loc);
    const am = {}, pm = {};
    for (const s of shifts) {
      if (!s.start_at || s.open === true || !/sup/i.test(hbRole(s))) continue;
      const d = hb.laDateOf(s.start_at);
      if (!out[d]) continue;
      const name = hbFirst(s, people) || 'Unknown';
      const bucket = laHour(s.start_at) < 12 ? am : pm;
      (bucket[d] = bucket[d] || []).includes(name) || bucket[d].push(name);
    }
    for (const d of dates) {
      if (am[d]) out[d].am = am[d].join(' & ');
      if (pm[d]) out[d].pm = pm[d].join(' & ');
    }
  } catch (e) { console.error('[feeding] homebase sups:', e.message); }
  return out;
}

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

const SUBJECT_MEAL = { AM: 'AM', LUNCH: 'Lunch', PM: 'PM' };
function buildEmail(date, flagged, meal, sups) {
  sups = sups || {};
  const subject = 'Feeding Alert: ' + niceDate(date, false) + (meal ? ' (' + SUBJECT_MEAL[meal] + ')' : '');
  const htmlBlocks = [], textBlocks = [];
  for (const f of flagged) {
    const start = f.checkIn ? fmtStamp(f.checkIn) : 'Unknown';
    const end = f.end ? fmtStamp(f.end) : 'Unknown';
    const label = (k, v) => '<b>' + k + ':</b><br>' + esc(v);
    let h = '<p style="margin:0 0 14px 0"><b style="font-size:18px">' + esc(f.dog) + '</b><br>' + esc(f.breed) + '</p>' +
      '<p style="margin:0 0 14px 0">' + label('Boarding Start', start) + '</p>' +
      '<p style="margin:0 0 14px 0">' + label('Boarding End', end) + '</p>' +
      '<p style="margin:0 0 14px 0"><b>Status:</b><br>' + (f.status === 'DDL' ? '<span style="color:#00a000;font-weight:bold">DDL</span>' : f.status === 'HOME' ? '<span style="color:#ff0000;font-weight:bold">HOME</span>' : esc(f.status)) + '</p>';
    let t = f.dog + '\n' + f.breed + '\n\nBoarding Start:\n' + start + '\n\nBoarding End:\n' + end + '\n\nStatus:\n' + f.status;
    for (const d of f.days) {
      const sp = sups[d.date] || { am: '---', pm: '---' };
      const supParts = [];
      if (sp.am && sp.am !== '---') supParts.push(sp.am + ' AM');
      if (sp.pm && sp.pm !== '---') supParts.push(sp.pm + ' PM');
      const supLine = supParts.join(' + ');
      h += '<p style="margin:0 0 14px 0"><b>' + niceDate(d.date, true) + ':' + (supLine ? ' ' : '') + '</b>' + esc(supLine) + '<br>' +
        d.meals.map(x => x.amendedFrom
          ? x.label + ': ' + esc(x.amendedFrom) + ' \u2192 <span style="color:#00a000;font-weight:bold">' + esc(x.value) + '</span>'
          : x.red
            ? '<span style="color:#ff0000">' + x.label + ': ' + esc(x.value) + '</span>'
            : x.label + ': ' + esc(x.value)).join('<br>') + '</p>';
      t += '\n\n' + niceDate(d.date, true) + ':' + (supLine ? ' ' + supLine : '') + '\n' + d.meals.map(x => x.label + ': ' + (x.amendedFrom ? x.amendedFrom + ' \u2192 ' + x.value + ' (amended)' : x.value)).join('\n');
    }
    htmlBlocks.push(h);
    textBlocks.push(t);
  }
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.4">' +
    htmlBlocks.join('<hr style="border:none;border-top:4px solid #333;margin:28px 0">') + '</div>';
  return { subject, html, text: textBlocks.join('\n\n\n') };
}

// Managers by day of the alert date (LA): weekdays Dany + Patty, weekends Alex. Ryan always.
const WEEKDAY_TO = (process.env.FEEDING_ALERT_WEEKDAY || 'dvelasquez@downdoglodge.com,pchiguila@downdoglodge.com').split(',').map(x => x.trim()).filter(Boolean);
const WEEKEND_TO = (process.env.FEEDING_ALERT_WEEKEND || 'alexmholz@gmail.com').split(',').map(x => x.trim()).filter(Boolean);
// Sunday PM also goes to Dany (heads up before the week starts)
const SUNDAY_PM_TO = (process.env.FEEDING_ALERT_SUNDAY_PM || 'dvelasquez@downdoglodge.com').split(',').map(x => x.trim()).filter(Boolean);
function recipientsFor(date, meal) {
  const dow = new Date(date + 'T12:00:00Z').getUTCDay(); // 0 Sun .. 6 Sat
  const list = [TO].concat(dow === 0 || dow === 6 ? WEEKEND_TO : WEEKDAY_TO);
  if (dow === 0 && meal === 'PM') for (const e of SUNDAY_PM_TO) if (!list.includes(e)) list.push(e);
  return list;
}

async function sendEmail(subject, text, html, to) {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error('RESEND_API_KEY not set');
  const list = to && to.length ? to : [TO];
  const post = (recips) => axios.post('https://api.resend.com/emails', Object.assign({ from: FROM, to: recips, reply_to: TO, subject, text }, html ? { html } : {}), {
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }
  });
  try {
    await post(list);
  } catch (e) {
    // If Resend refuses the managers (e.g. sender domain not verified yet), still get it to Ryan
    if (list.length > 1 && e.response && e.response.status >= 400 && e.response.status < 500) {
      console.error('[feeding] send to managers refused (' + e.response.status + '): ' + JSON.stringify(e.response.data) + '; sending to Ryan only');
      await post([TO]);
      return { managers: false, error: e.response.data };
    }
    throw e;
  }
  return { managers: list.length > 1 };
}

async function runCheck(date, meal, send = true, updated = false) {
  const zeros = await findConsecutiveZeros(date, meal);
  const days = [...new Set(zeros.flatMap(z => z.days.map(d => d.date)))];
  const sups = zeros.length ? await getSups(days) : {};
  const email = buildEmail(date, zeros, meal, sups);
  // A resend gets its own subject so Gmail starts a new thread instead of hiding repeated text
  if (updated) email.subject = email.subject.replace(/\)$/, ', Updated)');
  let sent = null;
  if (send && zeros.length) sent = await sendEmail(email.subject, email.text, email.html, recipientsFor(date, meal));
  console.log('[feeding] ' + date + ' ' + meal + ': ' + zeros.length + ' dog(s) flagged' + (send && zeros.length ? ', email sent' : ''));
  return { date, meal, zeros, to: recipientsFor(date, meal), sent, email: zeros.length ? email : null };
}

// ---------- Scheduler ----------
let lastRunKey = null;
function startFeedingAlerts() {
  setInterval(async () => {
    const { date, hour, minute } = laParts();
    const meal = RUNS[hour + ':' + String(minute).padStart(2, '0')];
    if (!meal) return;
    const key = date + '|' + meal;
    if (key === lastRunKey) return;
    lastRunKey = key;
    try {
      await runCheck(date, meal, true);
    } catch (err) {
      console.error('[feeding] check failed:', err.message);
      try { await sendEmail('Feeding Alert: check failed ' + niceDate(date, false), 'The ' + meal + ' feeding check could not run: ' + err.message); } catch (e) { console.error('[feeding] could not send failure email:', e.message); }
    }
  }, 20 * 1000);
  const snap = () => snapshotNow().catch(e => console.error('[feeding] snapshot failed:', e.message));
  setTimeout(snap, 30 * 1000);
  setInterval(snap, 15 * 60 * 1000);
  console.log('[feeding] alerts scheduled for 9am, 2pm, 8pm ' + TZ + '; snapshots every 15 min to ' + SNAP_FILE);
}

// Manual test: /feeding-check?token=XXX&date=2026-12-04&meal=AM&send=0
function registerFeedingRoutes(app) {
  app.get('/feeding-check', async (req, res) => {
    const token = process.env.FEEDING_CHECK_TOKEN;
    if (!token || req.query.token !== token) return res.status(403).json({ error: 'forbidden' });
    // Load known original values (e.g. from a supervisor recap): seed=2026-12-22|5916|1|0%,...
    if (req.query.seed) {
      const set = {};
      for (const part of String(req.query.seed).split(',')) {
        const [d, id, k, v] = part.split('|');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '') || !/^\d+$/.test(id || '') || !['1', '2', '3'].includes(k) || !/^\d+%$/.test(v || '')) continue;
        snaps[d + '|' + id + '|' + k] = v; set[d + '|' + id + '|' + k] = v; snapsDirty = true;
      }
      saveSnaps();
      return res.json({ ok: true, set });
    }
    if (req.query.rawdog) {
      try {
        const q = await getReport(req.query.date || laParts().date);
        const name = String(req.query.rawdog).toLowerCase();
        return res.json((q.rows || []).filter(r => String(r.animal_name || '').toLowerCase().includes(name)));
      } catch (err) { return res.status(500).json({ error: err.message }); }
    }
    if (req.query.test === '1') {
      try {
        const today = laParts().date, yday = shiftDate(today, -1);
        const sups = await getSups([yday, today]);
        const sample = [{ dog: 'Cheddar Siegelman', breed: 'Vizsla', checkIn: null, end: null, status: 'DDL', days: [
          { date: yday, meals: [{ label: 'AM', value: '75%', amendedFrom: '0%' }, { label: 'LUNCH', value: 'N/A' }, { label: 'PM', value: '0%', red: true }] },
          { date: today, meals: [{ label: 'AM', value: '0%', red: true }, { label: 'LUNCH', value: '---' }, { label: 'PM', value: '---' }] }
        ] }, { dog: 'Timothy Siegelman', breed: 'Mixed Breed', checkIn: null, end: null, status: 'HOME', days: [
          { date: yday, meals: [{ label: 'AM', value: '100%' }, { label: 'LUNCH', value: 'N/A' }, { label: 'PM', value: '0%', red: true }] },
          { date: today, meals: [{ label: 'AM', value: '0%', red: true }, { label: 'LUNCH', value: '---' }, { label: 'PM', value: '---' }] }
        ] }];
        const email = buildEmail(today, sample, 'AM', sups);
        const sent = await sendEmail('TEST ' + email.subject, email.text, email.html, [TO]);
        return res.json({ ok: true, from: FROM, to: [TO], sent, sups });
      } catch (err) { return res.status(500).json({ error: err.message, detail: err.response && err.response.data }); }
    }
    if (req.query.sups) {
      try {
        const d = req.query.sups;
        if (req.query.raw === '1') {
          const { shifts } = await hbShifts(d, d);
          return res.json(shifts.map(s => ({ role: hbRole(s), start_at: s.start_at, end_at: s.end_at, user_id: s.user_id, first_name: s.first_name, keys: Object.keys(s) })));
        }
        return res.json(await getSups([d]));
      } catch (err) { return res.status(500).json({ error: err.message }); }
    }
    const date = req.query.date || laParts().date;
    const meal = String(req.query.meal || 'AM').toUpperCase();
    if (!SCHED[meal]) return res.status(400).json({ error: 'meal must be AM, LUNCH or PM' });
    try {
      res.json(await runCheck(date, meal, req.query.send === '1', req.query.updated === '1'));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

module.exports = { startFeedingAlerts, registerFeedingRoutes, findConsecutiveZeros, buildEmail, getSups, recipientsFor };
