// The 4 rounds in 2 days pace, the No Reply move and the call list rules (12/15).
// No Firestore, no network. Run: node scripts/test-fast-pace.js
const path = require('path');
const stub = (rel, exports) => { const p = require.resolve(path.join(__dirname, '..', rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
stub('services/db.js', { db: { collection: () => ({ doc: () => ({}) }) }, addLog: async () => {} });
process.env.SMS_CONSENT_RULE = 'on';
process.env.GHL_API_KEY = 'x'; process.env.GHL_LOCATION_ID = 'loc';
const z = require('../lib/zoned');
const cadence = require('../services/cadence');
const calls = require('../services/callList');
let fail = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const TZ = 'America/Chicago';
const at = (d, h, m = 0) => z.instant(TZ, 2026, 12, d, h, m);
const show = d => { const p = z.parts(d, TZ); return `${z.DOW[p.dow].slice(0, 3)} ${p.m}/${p.d} ${z.clock(d, TZ)}`; };

/** Walk the intro as if every step went out on time. Returns [[id, Date]]. */
function walk(lead, email1At) {
  const sim = { running: true, track: 'intro', tz: TZ, first_name: 'Pat', steps_done: {}, ...lead };
  const out = [];
  for (let i = 0; i < 15; i++) {
    const n = cadence.nextStep(sim);
    if (!n || n.held) break;
    if (n.skip) { sim.steps_done[n.step.id] = { status: 'skipped', at: null }; continue; }
    const when = n.step.id === 'email1' ? email1At : n.due;
    if (n.step.id === 'email1') { sim.email1_sent_at = when; sim.day1 = z.dayKey(z.parts(when, TZ)); }
    sim.steps_done[n.step.id] = { status: 'sent', at: when };
    out.push([n.step.id, when, n.step.round]);
  }
  return out;
}
const both = { email: 'pat@x.co', phone: '+15125550199', pace: 'fast', sms_consent: 'yes', form: { sms_consent: 'yes' } };
const phoneOk = cadence.canText({ ...both });
const mailOnly = { email: 'pat@x.co', email_only: true, pace: 'fast' };

for (const [name, when, last] of [['Tue 10am', at(15, 10), 16], ['Tue 1pm', at(15, 13), 16], ['Tue 8pm', at(15, 20), 17], ['Sat noon', at(19, 12), 22], ['Wed before Christmas Eve', at(23, 15), 29]]) {
  const w = walk(both, when);
  console.log(`  ${name}: ${w.map(([id, d]) => `${id} ${show(d)}`).join(' | ')}`);
  ok(w.length === (phoneOk ? 7 : 3), `${name}: every step goes once`);
  const byRound = r => w.filter(x => x[2] === r).map(x => x[1]);
  ok([2, 3, 4].filter(r => byRound(r).length).every(r => byRound(r)[0] - Math.max(...byRound(r - 1)) >= 3 * 36e5), `${name}: rounds at least 3 hours apart`);
  ok(w.slice(1).every(([, d]) => { const p = z.parts(d, TZ); return z.isWeekday(p) && p.h + p.min / 60 >= 9.5 && p.h < 18; }), `${name}: after email 1, weekdays 9:30 to 6 only`);
  if (phoneOk) ok(z.parts(w[w.length - 1][1], TZ).d <= last, `${name}: done by 12/${last}`);
}
const e = walk(mailOnly, at(15, 10));
ok(e.map(x => x[0]).join() === 'email1,email2,email3', `email only, Email 4 not approved yet: ${e.map(x => `${x[0]} ${show(x[1])}`).join(' | ')}`);
const slow = walk({ ...both, pace: undefined }, at(15, 10));
ok(z.parts(slow[slow.length - 1][1], TZ).d === 28, `leads already running keep the 14 day schedule (ends ${show(slow[slow.length - 1][1])})`);

ok(!cadence.noResponseDue({ pace: 'fast', tz: TZ, last_touch_at: at(16, 14, 30) }, at(17, 14)), 'fast: not No Reply inside a working day');
ok(cadence.noResponseDue({ pace: 'fast', tz: TZ, last_touch_at: at(16, 14, 30) }, at(17, 15)), 'fast: No Reply a working day after the last touch');
ok(!cadence.noResponseDue({ pace: 'fast', tz: TZ, last_touch_at: at(18, 14, 30) }, at(20, 15)), 'fast: the weekend does not count');
ok(!cadence.noResponseDue({ tz: TZ, last_touch_at: at(15, 10) }, at(17, 10)), 'old schedule still waits 3 days');

// Who gets a call.
const L = { running: true, track: 'intro', state: 'active', tz: TZ, phone: '+15125550123' };
const good = { ...L, phone: '+15124441234' };
ok(calls.needsCall(good, at(16, 10)), 'a running lead with a phone is due a call');
ok(!calls.needsCall({ ...good, tz: 'America/Los_Angeles' }, at(16, 9, 30)), '9:30am Central is 7:30am in LA: not yet');
ok(!calls.needsCall({ ...good, call_tries: [{ at: at(16, 9) }] }, at(16, 10)), 'called an hour ago: not again');
ok(!calls.needsCall({ ...good, call_tries: [1, 2, 3, 4].map(d => ({ at: at(d, 9) })) }, at(16, 10)), '4 tries is the cap');
ok(!calls.needsCall({ ...good, running: false, state: 'replied' }, at(16, 10)) && !calls.needsCall({ ...good, state: 'opted_out' }, at(16, 10)), 'replied or opted out: no call');
const p = calls.pickList([...Array(12)].map((_, i) => ({ ...good, email: `a${i}`, track_started_at: at(1 + i, 9) })).concat({ ...good, email: 'new', pace: 'fast', track_started_at: at(2, 9) }), at(16, 10));
ok(p.due === 13 && p.leads.length === 8 && p.leads[0].email === 'new' && p.leads[1].email === 'a11', 'list: 8 at most, 2 day pace first, then newest');

// Stage moves against a pretend GHL.
(async () => {
  const names = ['Inbound Lead', 'Lead Assigned', 'Contact #1', 'Booked Meeting', 'Show', 'No Show', '2nd Call Scheduled', 'Qualified', 'Closed Lost', 'Unqualified', 'No Reply'];
  let cur = null; let status = 'open'; let moved = null;
  global.fetch = async (url, o = {}) => {
    let body = {};
    if (/\/pipelines\?/.test(url)) body = { pipelines: [{ id: 'p', name: 'LMD_Ads', stages: names.map((n, i) => ({ id: n, name: n, position: i })) }] };
    else if (o.method === 'PUT') { moved = JSON.parse(o.body).pipelineStageId; } else body = { opportunity: { id: 'o', pipelineId: 'p', pipelineStageId: cur, status } };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const ghl = require('../services/ghl');
  const go = async (from, role, st = 'open') => { cur = from; status = st; moved = null; await ghl.moveStage('o', role); return moved; };
  ok(await go('Contact #1', 'no_reply') === 'No Reply', 'Contact #1 moves to No Reply');
  ok(await go('Inbound Lead', 'no_reply') === 'No Reply', 'Inbound Lead moves to No Reply');
  ok(await go('Booked Meeting', 'no_reply') === null, 'a booked lead never drops to No Reply');
  ok(await go('Unqualified', 'no_reply', 'abandoned') === null, 'a closed lead is left alone');
  ok(await go('No Reply', 'contacted') === 'Contact #1', 'a late reply takes them back to Contact #1');
  ok(await go('No Reply', 'meeting') === 'Booked Meeting', 'a late booking goes to Booked Meeting');
  ok(await go('Booked Meeting', 'contacted') === null, 'still never moves backward otherwise');
  console.log(fail ? `${fail} FAILED` : 'all passed');
  process.exit(fail ? 1 : 0);
})();
