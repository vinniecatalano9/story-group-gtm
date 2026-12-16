// The 3 day pace (12/16), the No Reply move and the call list rules.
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
    out.push([n.step.id, when, n.step.channel]);
  }
  return out;
}
const both = { email: 'pat@x.co', phone: '+15125550199', pace: 'fast', sms_consent: 'yes', form: { sms_consent: 'yes' } };
const phoneOk = cadence.canText({ ...both });
const mailOnly = { email: 'pat@x.co', email_only: true, pace: 'fast' };

const dayOf = d => z.dayKey(z.parts(d, TZ));
// [name, Email 1 at, the three working days]
for (const [name, when, days] of [
  ['Tue 10am', at(15, 10), [15, 16, 17]], ['Tue 4:30pm', at(15, 16, 30), [15, 16, 17]], ['Tue 11pm', at(15, 23), [16, 17, 18]],
  ['Wed 8:30am', at(16, 8, 30), [16, 17, 18]], ['Thu noon, over the weekend', at(17, 12), [17, 18, 21]], ['Sat noon', at(19, 12), [21, 22, 23]],
]) {
  const w = walk(both, when);
  console.log(`  ${name}: ${w.map(([id, d]) => `${id} ${show(d)}`).join(' | ')}`);
  ok(w.map(x => x[0]).join() === 'email1,text1,text2,email2,text3,goodbye', `${name}: 3 emails and 3 texts, in order`);
  for (const ch of ['email', 'sms']) { const d = w.filter(x => x[2] === ch).map(x => dayOf(x[1])); ok(new Set(d).size === d.length, `${name}: never two ${ch === 'sms' ? 'texts' : 'emails'} in one day`); }
  ok(w.slice(1).every(([, d]) => { const p = z.parts(d, TZ); return z.isWeekday(p) && p.h + p.min / 60 >= 9.5 && p.h < 18; }), `${name}: after email 1, weekdays 9:30 to 6 only`);
  const on = id => z.parts(w.find(x => x[0] === id)[1], TZ).d;
  ok(on('email2') === days[1] && on('text2') === days[1] && on('text3') === days[2] && on('goodbye') === days[2], `${name}: day 2 is 12/${days[1]}, goodbye on 12/${days[2]}`);
}
const e = walk(mailOnly, at(15, 10));
ok(e.map(x => x[0]).join() === 'email1,email2,goodbye', `email only: ${e.map(x => `${x[0]} ${show(x[1])}`).join(' | ')}`);
const lateSend = { ...mailOnly, running: true, track: 'intro', tz: TZ, email1_sent_at: at(15, 10), steps_done: { email1: { status: 'sent', at: at(15, 10) }, text1: { status: 'skipped' }, text2: { status: 'skipped' }, text_intro: { status: 'skipped' }, text3: { status: 'skipped' }, email2: { status: 'sent', at: at(17, 11) } } };
ok(dayOf(cadence.nextStep({ ...lateSend, steps_done: { ...lateSend.steps_done, email3: { status: 'skipped' }, text4: { status: 'skipped' } } }).due) === dayOf(at(18, 12)), 'Email 2 slipped to day 3: the goodbye waits for the next day');
const slow = walk({ ...both, pace: undefined }, at(15, 10));
ok(slow.map(x => x[0]).join() === 'email1,text1,text2,email2,text3,email3,text4', 'old schedule: same steps as before, no goodbye email');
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
ok(!calls.needsCall({ ...good, call_tries: [1, 2, 3, 4].map(d => ({ at: at(d, 9) })) }, at(16, 10)), 'older leads: 4 tries is the cap');
const started = { ...good, pace: 'fast', email1_sent_at: at(15, 9) }; // days are 12/15, 12/16, 12/17
const list = (tries, now) => calls.needsCall({ ...started, call_tries: tries.map(x => ({ at: x })) }, now);
const made = []; for (const d of [15, 16, 17]) for (const [h, m] of [[9, 30], [15, 0]]) if (list(made, at(d, h, m))) made.push(at(d, h, m));
ok(made.map(show).join(' | ') === 'Tue 12/15 9:30am | Tue 12/15 3:00pm | Wed 12/16 9:30am | Wed 12/16 3:00pm | Thu 12/17 9:30am', `calls: 2, 2, then 1 on the last day (${made.map(show).join(' | ')})`);
ok(list([at(15, 10), at(15, 15), at(16, 10), at(16, 15)], at(17, 15)), 'last day, morning call missed: still on the 3pm list');
const night = { ...good, pace: 'fast', email1_sent_at: at(15, 23), call_tries: [{ at: at(16, 9) }] };
ok(calls.needsCall(night, at(16, 15)) && cadence.fastDayNumber(night, at(18, 10)) === 3, 'came in overnight: day 1 is the next working day');
ok(!calls.needsCall({ ...good, running: false, state: 'replied' }, at(16, 10)) && !calls.needsCall({ ...good, state: 'opted_out' }, at(16, 10)), 'replied or opted out: no call');
const p = calls.pickList([...Array(12)].map((_, i) => ({ ...good, email: `a${i}`, track_started_at: at(1 + i, 9) })).concat({ ...good, email: 'new', pace: 'fast', track_started_at: at(2, 9) }), at(16, 10));
ok(p.due === 13 && p.leads.length === 8 && p.leads[0].email === 'new' && p.leads[1].email === 'a11', 'list: 8 at most, 3 day pace first, then newest');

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
