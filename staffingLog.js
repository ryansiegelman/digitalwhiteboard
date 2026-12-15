// Down Dog Lodge - Nightly staffing log
// Every night at 6:47pm Los Angeles time:
//   1. Gingr occupancy by hour (today .. today+14), peak and average dogs 7am to 6pm
//   2. Homebase scheduled hours and shift count for the same 15 days (read only API key)
//   3. Appends one row per date to the "DDL Staffing Log" Google Sheet (append only)
//   4. On failure: writes a "run failed: reason" row and emails "staffing log failed"
// Read only in Gingr and Homebase. Never changes anything there.
//
// Env vars (set on Railway):
//   GINGR_BOT_USER / GINGR_BOT_PASSWORD   already set for feeding alerts
//   RESEND_API_KEY                        already set for feeding alerts
//   STAFFING_SHEET_URL                    Apps Script web app URL for the sheet
//   STAFFING_SHEET_SECRET                 shared secret, same value as in the Apps Script
//   HOMEBASE_API_KEY                      read only Homebase API key
//   HOMEBASE_LOCATION_ID                  optional, Homebase location uuid (auto detected if only one)
//   GINGR_LOCATION_ID                     optional, defaults to 1 (Down Dog Lodge - El Segundo)
//   FEEDING_CHECK_TOKEN                   reused to protect the /staffing-check test endpoint

const axios = require('axios');

// ---------- Gingr web session (own cookie jar, same bot login as feeding alerts) ----------
const GINGR_BASE = 'https://' + (process.env.GINGR_SUBDOMAIN || 'ddl') + '.gingrapp.com';
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: GINGR_BASE + '/auth/login',
  Origin: GINGR_BASE
};
let jar = {};
function keepCookies(res) {
  for (const c of res.headers['set-cookie'] || []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
}
function cookies() { return Object.entries(jar).map(([k, v]) => k + '=' + v).join('; '); }
async function gingrLogin() {
  const user = process.env.GINGR_BOT_USER;
  const pass = process.env.GINGR_BOT_PASSWORD;
  if (!user || !pass) throw new Error('GINGR_BOT_USER / GINGR_BOT_PASSWORD not set');
  jar = {};
  const page = await axios.get(GINGR_BASE + '/auth/login', { headers: BROWSER_HEADERS, validateStatus: () => true, timeout: 30000 });
  keepCookies(page);
  const m = String(page.data).match(/name="gingr_csrf_token"\s+value="([^"]+)"/) || String(page.data).match(/value="([^"]+)"\s+name="gingr_csrf_token"/);
  const csrf = m ? m[1] : (jar.gingr_csrf_cookie || '');
  const body = new URLSearchParams({ gingr_csrf_token: csrf, identity: user, password: pass, remember: '1' }).toString();
  const res = await axios.post(GINGR_BASE + '/auth/login', body, {
    headers: Object.assign({}, BROWSER_HEADERS, { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookies() }),
    maxRedirects: 0, validateStatus: () => true, timeout: 30000
  });
  keepCookies(res);
  if (res.status >= 400) throw new Error('Gingr login failed with status ' + res.status);
}
async function gingrPost(path, form, retried) {
  const res = await axios.post(GINGR_BASE + path, form, {
    headers: Object.assign({}, BROWSER_HEADERS, { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookies() }),
    maxRedirects: 0, validateStatus: () => true, timeout: 60000
  });
  keepCookies(res);
  const body = String(res.data || '');
  if (res.status === 200 && body.includes('id="resultsTable"')) return body;
  if (retried) throw new Error('Gingr report unavailable after login (status ' + res.status + ')');
  await gingrLogin();
  return gingrPost(path, form, true);
}

// ---------- Email (Resend, same key as feeding alerts) ----------
async function sendEmail(subject, text) {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error('RESEND_API_KEY not set');
  await axios.post('https://api.resend.com/emails', {
    from: process.env.FEEDING_ALERT_FROM || 'DDL Alerts <onboarding@resend.dev>',
    to: [process.env.STAFFING_ALERT_TO || 'rsiegelman@downdoglodge.com'], subject, text
  }, { headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, timeout: 30000 });
}

const TZ = 'America/Los_Angeles';
const RUN_AT = '18:47';
const DAYS_AHEAD = 14; // how many days past today to log
const HEADER = ['logged_at', 'target_date', 'weekday', 'days_out', 'booked_peak_dogs', 'booked_avg_dogs_7a_7p',
  'actual_peak_dogs', 'actual_avg_dogs_7a_7p', 'scheduled_hb_hours', 'scheduled_hb_shifts', 'notes'];

// ---------- Dates ----------
function laNow(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  });
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  const hour = String(Number(p.hour) % 24).padStart(2, '0');
  return { date: p.year + '-' + p.month + '-' + p.day, hm: hour + ':' + p.minute, stamp: p.year + '-' + p.month + '-' + p.day + ' ' + hour + ':' + p.minute };
}
function addDays(d, n) {
  const x = new Date(d + 'T12:00:00Z');
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
function weekday(d) {
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
}
function mdy(d) {
  const [y, m, dd] = d.split('-');
  return m + '/' + dd + '/' + y;
}

// ---------- Gingr: occupancy by hour ----------
function stripTags(s) { return String(s).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim(); }

// Parses the Totals block of #resultsTable into { 'YYYY-MM-DD': [24 hourly totals] }
function parseOccupancy(html) {
  const start = html.indexOf('id="resultsTable"');
  if (start < 0) throw new Error('Gingr occupancy report: results table not found');
  const table = html.slice(start, html.indexOf('</table>', start));
  const thead = table.slice(table.indexOf('<thead'), table.indexOf('</thead>'));
  const heads = [...thead.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map(m => stripTags(m[1]));
  const dates = heads.slice(1).filter(h => /^\d{4}-\d{2}-\d{2}$/.test(h));
  const bodies = [...table.matchAll(/<tbody[^>]*>([\s\S]*?)<\/tbody>/g)].map(m => m[1]);
  // bodies[0] is the "Totals" label row, bodies[1] holds the 24 total rows
  const rows = [...(bodies[1] || '').matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
    .map(m => [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(c => stripTags(c[1])))
    .slice(0, 24);
  if (rows.length !== 24) throw new Error('Gingr occupancy report: expected 24 hourly rows, got ' + rows.length);
  if (!/^12:00 am$/i.test(rows[0][0]) || !/^7:00 am$/i.test(rows[7][0]) || !/^6:00 pm$/i.test(rows[18][0])) {
    throw new Error('Gingr occupancy report: unexpected hour labels');
  }
  const out = {};
  dates.forEach((d, i) => { out[d] = rows.map(r => Number(r[i + 1])); });
  return out;
}

// Peak and average of the 12 hourly totals 7:00 am .. 6:00 pm
function summarize(hourly) {
  const vals = hourly.slice(7, 19);
  if (vals.length !== 12 || vals.some(v => !Number.isFinite(v))) throw new Error('Gingr occupancy report: bad hourly values');
  const peak = Math.max(...vals);
  const avg = Math.round((vals.reduce((a, b) => a + b, 0) / 12) * 10) / 10;
  return { peak, avg: avg.toFixed(1) };
}

async function gingrOccupancy(from, to) {
  const form = new URLSearchParams();
  form.append('date_from', mdy(from));
  form.append('date_to', mdy(to));
  form.append('location_id', process.env.GINGR_LOCATION_ID || '1');
  ['1', '2', '3', '4', '5', '6', '7'].forEach(v => form.append('days_of_week[]', v));
  form.append('csv', 'false');
  const html = await gingrPost('/reports/occupancy_by_hour', form.toString());
  const hourly = parseOccupancy(html);
  const out = {};
  for (const d of Object.keys(hourly)) out[d] = summarize(hourly[d]);
  return out;
}

// ---------- Homebase: scheduled hours (read only API) ----------
const HB_BASE = process.env.HOMEBASE_API_BASE || 'https://app.joinhomebase.com/api/public';
function hbHeaders() {
  return { Authorization: 'Bearer ' + process.env.HOMEBASE_API_KEY, Accept: 'application/vnd.homebase-v1+json' };
}
async function hbGetAll(path, params) {
  const all = [];
  for (let page = 1; page <= 50; page++) {
    const r = await axios.get(HB_BASE + path, { headers: hbHeaders(), params: Object.assign({ page, per_page: 100 }, params), timeout: 30000 });
    const data = Array.isArray(r.data) ? r.data : (r.data && (r.data.data || r.data.shifts || r.data.locations)) || [];
    all.push(...data);
    const total = Number(r.headers['total'] || r.headers['x-total'] || 0);
    if (data.length < 100 || (total && all.length >= total)) break;
  }
  return all;
}
async function hbLocationId() {
  if (process.env.HOMEBASE_LOCATION_ID) return process.env.HOMEBASE_LOCATION_ID;
  const locs = await hbGetAll('/locations', {});
  if (locs.length === 1) return locs[0].uuid || locs[0].id;
  const match = locs.find(l => /segundo|down dog/i.test(l.name || ''));
  if (match) return match.uuid || match.id;
  throw new Error('Homebase: could not pick a location (' + locs.map(l => l.name).join(', ') + '); set HOMEBASE_LOCATION_ID');
}
// LA midnight for a YYYY-MM-DD date, as ISO 8601 with offset (handles PST/PDT)
function laMidnightIso(d) {
  const probe = new Date(d + 'T12:00:00Z');
  const asLA = new Date(probe.toLocaleString('en-US', { timeZone: TZ }));
  const asUTC = new Date(probe.toLocaleString('en-US', { timeZone: 'UTC' }));
  const offH = Math.round((asUTC - asLA) / 36e5);
  return d + 'T00:00:00-' + String(offH).padStart(2, '0') + ':00';
}
function laDateOf(iso) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}
function shiftHours(s) {
  const labor = s.labor || {};
  if (labor.scheduled_hours != null) return Number(labor.scheduled_hours);
  let h = (new Date(s.end_at) - new Date(s.start_at)) / 36e5;
  if (labor.unpaid_break_hours != null) h -= Number(labor.unpaid_break_hours);
  else if (labor.scheduled_unpaid_breaks_hours != null) h -= Number(labor.scheduled_unpaid_breaks_hours);
  return h;
}
// Returns { 'YYYY-MM-DD': { hours: '87.25', shifts: 16 } } for assigned shifts on each LA calendar day
async function homebaseSchedule(from, to) {
  const loc = await hbLocationId();
  const shifts = await hbGetAll('/locations/' + loc + '/shifts', {
    start_date: laMidnightIso(from), end_date: laMidnightIso(addDays(to, 1)), open: false, with_note: false, date_filter: 'start_at'
  });
  const out = {};
  for (let d = from; d <= to; d = addDays(d, 1)) out[d] = { hours: 0, shifts: 0 };
  for (const s of shifts) {
    if (!s.start_at || !s.end_at) continue;
    if (s.open === true || (!s.user_id && !s.user)) continue; // skip open (unassigned) shifts
    if (s.scheduled === false) continue; // skip unscheduled clock-ins, only count the schedule
    const d = laDateOf(s.start_at);
    if (!out[d]) continue;
    out[d].hours += shiftHours(s);
    out[d].shifts += 1;
  }
  for (const d in out) out[d].hours = out[d].hours.toFixed(2);
  return out;
}

// ---------- Google Sheet (append only, via Apps Script web app) ----------
async function appendRows(rows) {
  const url = process.env.STAFFING_SHEET_URL;
  if (!url) throw new Error('STAFFING_SHEET_URL not set');
  const r = await axios.post(url, { secret: process.env.STAFFING_SHEET_SECRET || '', rows }, {
    headers: { 'Content-Type': 'application/json' }, timeout: 30000, maxRedirects: 5
  });
  if (!r.data || r.data.ok !== true) throw new Error('Sheet append failed: ' + JSON.stringify(r.data).slice(0, 200));
}

// ---------- One run ----------
async function buildRows(now = laNow()) {
  const today = now.date;
  const dates = Array.from({ length: DAYS_AHEAD + 1 }, (_, n) => addDays(today, n));
  const rows = [];
  const problems = [];

  let occ = null;
  try { occ = await gingrOccupancy(dates[0], dates[DAYS_AHEAD]); } catch (e) { problems.push('gingr: ' + e.message); }

  let hb = null;
  let hbNote = '';
  if (!process.env.HOMEBASE_API_KEY) hbNote = 'homebase not connected yet';
  else {
    try { hb = await homebaseSchedule(dates[0], dates[DAYS_AHEAD]); } catch (e) {
      const status = e.response ? ' (HTTP ' + e.response.status + ')' : '';
      problems.push('homebase: ' + e.message + status);
    }
  }

  if (!occ) {
    // Gingr is the core of the log; without it, write one failure row for today
    rows.push([now.stamp, today, weekday(today), '0', '', '', '', '', hb ? hb[today].hours : '', hb ? String(hb[today].shifts) : '',
      'run failed: ' + problems.join('; ')]);
    return { rows, problems };
  }

  dates.forEach((d, i) => {
    const o = occ[d];
    const h = hb && hb[d];
    const notes = [];
    if (!o) notes.push('no Gingr data for this date');
    if (problems.length) notes.push('run failed: ' + problems.join('; '));
    else if (hbNote) notes.push(hbNote);
    rows.push([
      now.stamp, d, weekday(d), String(i),
      i > 0 && o ? String(o.peak) : '', i > 0 && o ? o.avg : '',
      i === 0 && o ? String(o.peak) : '', i === 0 && o ? o.avg : '',
      h ? h.hours : '', h ? String(h.shifts) : '',
      notes.join('; ')
    ]);
  });
  return { rows, problems };
}

async function runStaffingLog(write = true) {
  const now = laNow();
  const { rows, problems } = await buildRows(now);
  if (!write) return { rows, problems, written: false };
  let sheetError = null;
  try { await appendRows(rows); } catch (e) { sheetError = e.message; problems.push('sheet: ' + e.message); }
  if (problems.length) {
    const text = 'The ' + now.date + ' staffing log run had a problem:\n\n' + problems.join('\n') +
      (sheetError ? '\n\nThe rows could not be saved, so here they are:\n\n' + HEADER.join(',') + '\n' + rows.map(r => r.join(',')).join('\n') : '');
    try { await sendEmail('staffing log failed', text); } catch (e) { console.error('[staffing] could not send failure email:', e.message); }
  }
  console.log('[staffing] ' + now.stamp + ': ' + rows.length + ' row(s)' + (problems.length ? ', problems: ' + problems.join('; ') : ''));
  return { rows, problems, written: !sheetError };
}

// ---------- Scheduler ----------
let lastRunDate = null;
function startStaffingLog() {
  setInterval(async () => {
    const now = laNow();
    if (now.hm !== RUN_AT || lastRunDate === now.date) return;
    lastRunDate = now.date;
    try { await runStaffingLog(true); } catch (e) {
      console.error('[staffing] run crashed:', e.message);
      try { await sendEmail('staffing log failed', 'The ' + now.date + ' staffing log run crashed: ' + e.message); } catch (_) {}
    }
  }, 20 * 1000);
  console.log('[staffing] nightly log scheduled for ' + RUN_AT + ' ' + TZ);
}

// Manual test: /staffing-check?token=XXX&ping=1     checks the sheet endpoint, writes nothing
//              /staffing-check?token=XXX            dry run, shows the rows, writes nothing
//              /staffing-check?token=XXX&write=1    appends to the sheet (same as the nightly run)
//              /staffing-check?token=XXX&homebase=1 shows raw Homebase day totals for the next 4 days
function registerStaffingRoutes(app) {
  app.get('/staffing-check', async (req, res) => {
    const token = process.env.FEEDING_CHECK_TOKEN;
    if (!token || req.query.token !== token) return res.status(403).json({ error: 'forbidden' });
    try {
      if (req.query.ping === '1') {
        await appendRows([]);
        return res.json({ ok: true, sheet: 'reachable, nothing written' });
      }
      if (req.query.homebase === '1') {
        const t = laNow().date;
        const from = req.query.from || t;
        const to = req.query.to || addDays(from, 3);
        return res.json(await homebaseSchedule(from, to));
      }
      res.json(Object.assign({ header: HEADER }, await runStaffingLog(req.query.write === '1')));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

module.exports = { startStaffingLog, registerStaffingRoutes, parseOccupancy, summarize, buildRows, hbGetAll, hbLocationId, laMidnightIso, laDateOf, addDays };
