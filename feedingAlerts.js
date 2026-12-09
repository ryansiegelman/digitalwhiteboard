// Down Dog Lodge - Feeding alerts
// Emails Ryan when an overnight boarding dog has back-to-back 0% meals.
// Runs at 9am (AM), 2pm (LUNCH) and 8pm (PM) Los Angeles time.
//
// Env vars (set on Railway):
//   GINGR_SUBDOMAIN        e.g. ddl (already set for the whiteboard)
//   GINGR_BOT_USER         Gingr login (email/username) for the bot staff user
//   GINGR_BOT_PASSWORD     that user's password
//   RESEND_API_KEY         API key from resend.com
//   FEEDING_ALERT_TO       default rsiegelman@downdoglodge.com
//   FEEDING_ALERT_FROM     default "DDL Feeding Alerts <onboarding@resend.dev>"
//   FEEDING_CHECK_TOKEN    secret for the manual test endpoint (optional)

const axios = require('axios');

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

// ---------- Core check ----------
async function findConsecutiveZeros(date, meal) {
  const mk = SCHED[meal];
  const days = [shiftDate(date, -3), shiftDate(date, -2), shiftDate(date, -1), date];
  const dogs = {};
  for (const d of days) {
    const q = await getReport(d);
    for (const row of q.rows) {
      const id = row.animal_id;
      if (!dogs[id]) {
        dogs[id] = {
          name: String(row.animal_name || '').trim() + ' ' + String(row.owner_last_name || '').trim(),
          breed: String(row.breed || '').trim(),
          meals: {},
          all: {},
          board: false
        };
      }
      if (d === date && /board/i.test(row.reservation_type || '')) dogs[id].board = true;
      const a = row.administrationData || {};
      for (const k of ['1', '2', '3']) {
        const st = a[k] && a[k].report_status;
        dogs[id].all[d + '|' + k] = st && st !== 'N/A' ? st : 'N/A';
        if (st && st !== 'N/A') dogs[id].meals[d + '|' + k] = st; // blank / N/A skipped, does not break a streak
      }
    }
  }
  const zeros = [];
  for (const id in dogs) {
    const dog = dogs[id];
    if (!dog.board) continue;
    const m = dog.meals;
    if (m[date + '|' + mk] !== '0%') continue;
    const keys = Object.keys(m).sort();
    const i = keys.indexOf(date + '|' + mk);
    let j = i;
    while (j > 0 && m[keys[j - 1]] === '0%') j--;
    if (i - j >= 1) {
      zeros.push({
        dog: dog.name,
        breed: dog.breed,
        run: keys.slice(j, i + 1).map(k => { const [d, s] = k.split('|'); return niceDate(d, true) + ': ' + LABEL[s]; }),
        days: [...new Set(keys.slice(j, i + 1).map(k => k.split('|')[0]))].map(d => ({
          day: niceDate(d, true),
          meals: ['1', '2', '3'].map(s => LABEL[s] + ': ' + (dog.all[d + '|' + s] || 'N/A'))
        }))
      });
    }
  }
  return zeros;
}

function buildEmail(date, zeros) {
  const blocks = zeros.map(z =>
    z.dog + '\n' + z.breed + '\n\n' + z.days.map(d => d.day + ':\n' + d.meals.join('\n')).join('\n\n')
  );
  const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.4">' + zeros.map(z =>
    '<p>' + esc(z.dog) + '<br>' + esc(z.breed) + '</p>' +
    z.days.map(d => '<p><b>' + esc(d.day) + ':</b><br>' + d.meals.map(esc).join('<br>') + '</p>').join('')
  ).join('<br>') + '</div>';
  return { subject: 'Feeding Alert: ' + niceDate(date, false), text: blocks.join('\n\n\n'), html };
}

async function sendEmail(subject, text, html) {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error('RESEND_API_KEY not set');
  await axios.post('https://api.resend.com/emails', Object.assign({ from: FROM, to: [TO], subject, text }, html ? { html } : {}), {
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }
  });
}

async function runCheck(date, meal, send = true) {
  const zeros = await findConsecutiveZeros(date, meal);
  const email = buildEmail(date, zeros);
  if (send && zeros.length) await sendEmail(email.subject, email.text, email.html);
  console.log('[feeding] ' + date + ' ' + meal + ': ' + zeros.length + ' dog(s) flagged' + (send && zeros.length ? ', email sent' : ''));
  return { date, meal, zeros, email: zeros.length ? email : null };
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
  console.log('[feeding] alerts scheduled for 9am, 2pm, 8pm ' + TZ);
}

// Manual test: /feeding-check?token=XXX&date=2026-12-04&meal=AM&send=0
function registerFeedingRoutes(app) {
  app.get('/feeding-check', async (req, res) => {
    const token = process.env.FEEDING_CHECK_TOKEN;
    if (!token || req.query.token !== token) return res.status(403).json({ error: 'forbidden' });
    const date = req.query.date || laParts().date;
    const meal = String(req.query.meal || 'AM').toUpperCase();
    if (!SCHED[meal]) return res.status(400).json({ error: 'meal must be AM, LUNCH or PM' });
    try {
      res.json(await runCheck(date, meal, req.query.send === '1'));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

module.exports = { startFeedingAlerts, registerFeedingRoutes, findConsecutiveZeros, buildEmail };
