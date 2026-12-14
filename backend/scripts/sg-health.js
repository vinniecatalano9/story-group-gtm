// sg-health: one read-only health check of every Story Group sales automation.
// Run on the VPS: cd /root/story-group-gtm/backend && node scripts/sg-health.js
// (add --json for machine output). Sends nothing, changes nothing.
//
// Checks: the server process, the on/off switches, every cron job in server.js
// (from lib/jobBeat's ~/.sg-jobs.json: did it run when it should have, did it
// print errors), each outside connection (Instantly, HeyReach, GHL, RingCentral,
// Gmail, Reply Bot, Claude), the reply card queue, and the root cron jobs that
// belong to the sales side (/srv/heartbeat).
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const { execSync } = require('child_process');
const axios = require('axios');

const JSON_OUT = process.argv.includes('--json');
const NOW = Date.now();
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const out = { ok: [], warn: [], bad: [], info: [] };
const add = (lvl, area, text) => out[lvl].push({ area, text });

const LABELS = {
  'cadence.runCadence': 'Ad lead cadence (follow-ups + Gmail/text reply check)',
  'cadence.runDispatcher': 'Ad lead cadence sender',
  'cadence.runIntake': 'New lead intake',
  'reclassify.reclassifyBacklog': 'Reply draft backlog',
  'replyRetry.runRetries': 'Replies Claude couldn\'t read (retry)',
  'closeAfterCall.run': 'Close reply cards after a call',
  'queueSync.syncQueue': 'LinkedIn queue sync',
  'subseqEnroll.checkPending': 'Reply follow-up sequences',
  'replyApprovals.reviveDue': 'Snoozed replies come back',
  'fireflies-poll.pollFireflies': 'Fireflies call transcripts',
  'ringcentral-poll.pollRingCentral': 'RingCentral recorded calls',
  'noshow-watch.runNoShowWatch': 'No-show watch',
  'precall-brief.runPrecallBrief': 'Pre-call briefs (7am)',
  'precall-brief.runPrecallBrief (20,50 7-16 * * *)': 'Pre-call brief catch-up',
  'stripeLeads.run': 'Stripe payment leads',
  'autoSendCheck.run': 'Daily auto-send checker',
  'reminders.runReminders': 'GTM reminders',
  'brief.runBrief': 'Morning GTM brief',
  'insights.runInsights': 'Weekly GTM insights',
  'dashboard.runDashboard': 'Weekly dashboard',
  'daily-metrics.runDailyMetrics': 'Nightly metrics snapshot',
  'healthcheck.checkBrains': 'Claude health check',
  'cleanup.runCleanup': 'Weekly cleanup',
};
const label = n => LABELS[n] || n;
const ago = ms => (ms < MIN ? 'just now' : ms < HOUR ? `${Math.round(ms / MIN)} min ago` : ms < 2 * DAY ? `${(ms / HOUR).toFixed(1)} h ago` : `${Math.round(ms / DAY)} days ago`);

// ── cron matching: latest scheduled minute at or before `t` ────────────────
function fieldMatch(spec, v, lo, hi) {
  return spec.split(',').some(part => {
    let [range, step] = part.split('/');
    step = step ? +step : 1;
    let a, b;
    if (range === '*') { a = lo; b = hi; } else if (range.includes('-')) [a, b] = range.split('-').map(Number); else { a = +range; b = step > 1 ? hi : a; }
    return v >= a && v <= b && (v - a) % step === 0;
  });
}
function partsIn(t, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz || 'UTC', hourCycle: 'h23', minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short',
  }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return { min: +p.minute, hour: +p.hour, dom: +p.day, mon: +p.month, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
function prevRun(expr, tz, t) {
  const [mi, h, dom, mon, dow] = expr.trim().split(/\s+/);
  let m = Math.floor(t / MIN) * MIN;
  for (let i = 0; i < 8 * 24 * 60; i++, m -= MIN) {
    const p = partsIn(m, tz);
    const domOk = fieldMatch(dom, p.dom, 1, 31), dowOk = fieldMatch(dow.replace(/7/g, '0'), p.dow, 0, 6);
    const dayOk = dom !== '*' && dow !== '*' ? domOk || dowOk : domOk && dowOk;
    if (fieldMatch(mi, p.min, 0, 59) && fieldMatch(h, p.hour, 0, 23) && fieldMatch(mon, p.mon, 1, 12) && dayOk) return m;
  }
  return null;
}

async function check(area, fn) {
  try { await fn(); } catch (e) { add('bad', area, `check failed: ${(e.response && `${e.response.status} ${JSON.stringify(e.response.data).slice(0, 120)}`) || e.message}`); }
}

(async () => {
  // 1. Server process
  let startedAt = null;
  await check('Server', async () => {
    const list = JSON.parse(execSync('pm2 jlist', { encoding: 'utf8', maxBuffer: 32 << 20 }));
    const p = list.find(x => x.name === 'gtm-engine');
    if (!p) return add('bad', 'Server', 'gtm-engine is not in pm2');
    const env = p.pm2_env;
    startedAt = env.pm_uptime;
    const up = NOW - env.pm_uptime;
    if (env.status !== 'online') add('bad', 'Server', `gtm-engine is ${env.status}`);
    else if (up < 10 * MIN) add('warn', 'Server', `online but restarted ${ago(up)} (restarts: ${env.restart_time})`);
    else add('ok', 'Server', `online, up ${ago(up).replace(' ago', '')}`);
  });

  // 2. Switches
  const sw = k => (process.env[k] || '').toLowerCase();
  const switches = {
    'Reply agent': [sw('REPLY_AGENT_MODE') || 'off', 'live'],
    'Ad lead cadence': [sw('CADENCE_MODE') || 'approval', 'live'],
    'Reply follow-up sequences': [sw('SUBSEQ_AUTO_ENROLL') || 'off', 'live'],
    'Reply Bot cards': [sw('REPLY_PHONE') || 'off', 'on'],
    'Reply Bot chat': [sw('REPLY_BOT_CHAT') || 'on', 'on'],
    'No-show watch': [sw('NOSHOW_WATCH') || 'on', 'on'],
    'Auto-send checker': [sw('AUTOSEND_CHECK') || 'on', 'on'],
  };
  const offSw = Object.entries(switches).filter(([, [v, want]]) => v !== want);
  if (offSw.length) offSw.forEach(([k, [v, want]]) => add('warn', 'Switches', `${k} is "${v}" (normally "${want}")`));
  else add('ok', 'Switches', 'all on as normal (reply agent live, cadence live, sequences live)');

  // 3. Cron jobs
  await check('Jobs', async () => {
    const file = process.env.SG_JOBS_FILE || require('path').join(require('os').homedir(), '.sg-jobs.json');
    if (!fs.existsSync(file)) return add('warn', 'Jobs', 'no job record yet (needs the jobBeat deploy and a few minutes)');
    const { jobs } = JSON.parse(fs.readFileSync(file, 'utf8'));
    let fine = 0;
    for (const [name, j] of Object.entries(jobs)) {
      const due = prevRun(j.expr, j.tz, NOW - 3 * MIN);
      const last = j.last_start ? Date.parse(j.last_start) : 0;
      const errs = (j.issues || []).filter(i => NOW - Date.parse(i.at) < DAY);
      const lastErr = errs.length ? errs[errs.length - 1].text.replace(/\s+/g, ' ').slice(0, 140) : '';
      if (j.running && last && NOW - last > 45 * MIN) { add('bad', 'Jobs', `${label(name)}: stuck, running since ${ago(NOW - last)}`); continue; }
      if (due && due > last && (!startedAt || due > startedAt + MIN)) { add('bad', 'Jobs', `${label(name)}: missed its run (last ran ${last ? ago(NOW - last) : 'never'})`); continue; }
      if (errs.length && j.last_ok === false) add('warn', 'Jobs', `${label(name)}: last run had errors (${errs.length} in 24h). Latest: ${lastErr}`);
      else if (errs.length >= 3) add('info', 'Jobs', `${label(name)}: ran fine last time, ${errs.length} errors in 24h. Latest: ${lastErr}`);
      else fine++;
    }
    add('ok', 'Jobs', `${fine} of ${Object.keys(jobs).length} jobs running on schedule with no errors`);
  });

  // 4. Connections
  await check('Instantly', async () => {
    await axios.get('https://api.instantly.ai/api/v2/accounts?limit=1', { headers: { Authorization: `Bearer ${process.env.INSTANTLY_API_KEY}` }, timeout: 20000 });
    add('ok', 'Instantly', 'API key works');
  });
  await check('HeyReach', async () => {
    await axios.get('https://api.heyreach.io/api/public/auth/CheckApiKey', { headers: { 'X-API-KEY': process.env.HEYREACH_API_KEY }, timeout: 20000 });
    add('ok', 'HeyReach', 'API key works');
  });
  await check('GHL calendar', async () => {
    const slots = await require('../services/ghlCalendar').freeStarts(new Date(NOW + DAY), new Date(NOW + 8 * DAY));
    add(slots.length ? 'ok' : 'warn', 'GHL calendar', slots.length ? `booking works (${slots.length} open slots next 7 days)` : 'reachable but no open slots in the next 7 days');
  });
  await check('RingCentral', async () => {
    const rc = require('../services/ringcentral');
    if (!rc.isConfigured()) return add('warn', 'RingCentral', 'not configured');
    const me = await rc.whoAmI();
    add('ok', 'RingCentral', `logged in (${me.name || me.extensionNumber})`);
  });
  await check('Gmail', async () => {
    const r = await require('../services/cadence').gmailInbox({ op: 'signature' });
    add(r.ok ? 'ok' : 'bad', 'Gmail', r.ok ? 'vincent@storygroup.io inbox reachable' : `can't read the inbox: ${r.error}`);
  });
  await check('Reply Bot', async () => {
    // Straight to the Bot API: replyApprovals.tg would copy this into the chat mirror Work Bot reads.
    const r = await axios.get(`https://api.telegram.org/bot${process.env.REPLY_BOT_TOKEN}/getMe`, { timeout: 20000, validateStatus: () => true });
    add(r.data && r.data.ok ? 'ok' : 'bad', 'Reply Bot', r.data && r.data.ok ? `@${r.data.result.username} reachable` : `Telegram said: ${(r.data && r.data.description) || r.status}`);
  });
  await check('Claude', async () => {
    const d = (await require('../services/db').db.collection('system').doc('brains').get()).data() || {};
    const at = d.checked_at && d.checked_at.toDate ? d.checked_at.toDate().getTime() : 0;
    if (!d.brains_ok) add('bad', 'Claude', `last check failed (${ago(NOW - at)}): ${d.error || d.sample || 'no detail'}`);
    else if (NOW - at > 7 * HOUR) add('warn', 'Claude', `last good check ${ago(NOW - at)} (should be every 6 h)`);
    else add('ok', 'Claude', `drafting model works (checked ${ago(NOW - at)})`);
  });

  // 5. Work waiting on Vincent and what the agent did
  await check('Reply cards', async () => {
    const { db } = require('../services/db');
    const snap = await db.collection('reply_approvals').where('status', '==', 'pending').get();
    const ages = snap.docs.map(d => d.data()).map(d => (d.created_at && d.created_at.toDate ? d.created_at.toDate().getTime() : NOW));
    const old = ages.filter(t => NOW - t > DAY).length;
    add(old ? 'warn' : 'info', 'Reply cards', `${snap.size} waiting in Reply Bot${old ? `, ${old} older than a day` : ''}`);
    const logs = await db.collection('reply_agent_log').where('created_at', '>', new Date(NOW - DAY)).get();
    const by = {};
    logs.docs.forEach(d => { const a = d.data().action; by[a] = (by[a] || 0) + 1; });
    add('info', 'Reply agent', logs.size ? `last 24 h: ${Object.entries(by).map(([k, v]) => `${v} ${({ SEND: 'sent', CLOSE: 'closed', TAP: 'to you' })[k] || k}`).join(', ')}` : 'no replies in the last 24 h');
    const chk = await db.collection('autosend_checks').orderBy('at', 'desc').limit(1).get();
    if (!chk.empty) {
      const c = chk.docs[0].data();
      const n = (c.issues || []).length;
      add(n ? 'warn' : 'ok', 'Auto-send checker', n ? `${n} issue(s) at the last daily check: ${c.issues.slice(0, 2).join(' | ').slice(0, 200)}` : 'last daily check found nothing wrong');
    }
  });

  // 6. Root cron jobs on the sales side
  await check('Other jobs', async () => {
    const hb = { 'lead-ping': ['Speed-to-lead ping', 10 * MIN], 'work-autoreply-tick': ['Overnight work text auto-reply', 20 * MIN], 'gtm-digest': ['GTM feed digest (weekdays)', 4 * DAY], 'gtm-weekly': ['GTM weekly recap', 8 * DAY] };
    for (const [f, [name, maxAge]] of Object.entries(hb)) {
      const p = `/srv/heartbeat/${f}`;
      if (!fs.existsSync(p)) { add('warn', 'Other jobs', `${name}: no heartbeat file`); continue; }
      const [, end, rc] = fs.readFileSync(p, 'utf8').trim().split(/\s+/).map(Number);
      const age = NOW - end * 1000;
      if (age > maxAge) add('bad', 'Other jobs', `${name}: last ran ${ago(age)}`);
      else if (rc !== 0) add('warn', 'Other jobs', `${name}: last run exited with code ${rc} (${ago(age)})`);
      else add('ok', 'Other jobs', `${name}: ran ${ago(age)}`);
    }
    // calls-root scan rewrites state.json every run; cron.log only gets errors.
    const calls = '/srv/calls/state.json';
    if (fs.existsSync(calls)) {
      const age = NOW - fs.statSync(calls).mtimeMs;
      add(age > 30 * MIN ? 'bad' : 'ok', 'Other jobs', `Work Bot calls sync: ran ${ago(age)}`);
    }
  });

  if (JSON_OUT) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }
  const line = (sym, r) => console.log(`${sym} ${r.area}: ${r.text}`);
  console.log(`Story Group automation health, ${new Date(NOW).toLocaleString('en-US', { timeZone: 'America/Chicago' })} CT`);
  console.log(`${out.bad.length} broken, ${out.warn.length} to look at, ${out.ok.length} fine\n`);
  out.bad.forEach(r => line('❌', r));
  out.warn.forEach(r => line('⚠️', r));
  out.info.forEach(r => line('ℹ️', r));
  out.ok.forEach(r => line('✅', r));
  process.exit(0);
})().catch(e => { console.error('sg-health crashed:', e.message); process.exit(1); });
