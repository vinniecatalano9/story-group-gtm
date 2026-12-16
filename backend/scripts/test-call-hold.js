// No follow up during a call or after they've talked (12/15). No Firestore, no network.
// Run: node scripts/test-call-hold.js
const path = require('path');
const stub = (rel, exports) => { const p = require.resolve(path.join(__dirname, '..', rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
// A tiny Firestore: one lead, one approved Text 1 card.
const now = Date.now(); const ago = min => new Date(now - min * 6e4);
let lead, card, sends = [], asked = [];
const apply = (o, u) => Object.entries(u).forEach(([k, v]) => { const p = k.split('.'); let x = o; while (p.length > 1) { const q = p.shift(); x = x[q] = x[q] || {}; } x[p[0]] = v; });
const doc = (get, set) => ({ id: 'x', get: async () => ({ exists: !!get(), id: 'x', data: () => get() }), update: async u => apply(get(), u), set });
let settingsDoc = { sms_read_ok: true };
const col = name => ({ doc: () => (name === 'ad_leads' ? doc(() => lead) : name === 'cadence_approvals' ? doc(() => card) : doc(() => settingsDoc, async () => {})), add: async () => {}, where: () => ({ get: async () => ({ docs: [], size: 0 }) }) });
stub('services/db.js', { db: { collection: col }, addLog: async () => {}, transcripts: {} });
let live = [], log = [], down = false;
const real = require('../services/ringcentral');
stub('services/ringcentral.js', { ...real, isConfigured: () => true, liveCalls: async () => { if (down) throw new Error('down'); return live; }, voiceCalls: async () => log, sendSms: async (to, t) => { sends.push(t); return { id: 1, messageStatus: 'Queued' }; } });
const H = require('../services/callHold');
let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const P = '+15124441234';
const L = (x = {}) => ({ email: 'pat@x.co', phone: P, running: true, track: 'intro', state: 'active', track_started_at: ago(60 * 24), ...x });
const why = (l, line = {}) => { const d = H.decide(l, { live: [], log: [], ...line }); return d && d.why; };

ok(!why(L()), 'no calls: the text goes');
ok(/on a call/.test(why(L(), { live: [{ other: P }] })), 'on the phone with them: waits');
ok(/on a call/.test(why(L(), { live: [{ other: null }] })), 'on the phone, number not on file: waits too');
ok(/just called/.test(why(L({ call_placed_at: ago(3) }))), 'Call tapped 3 min ago: waits');
ok(/just ended/.test(why(L({ call_live_at: ago(2) }))), 'call ended 2 min ago: waits');
ok(/talked/.test(why(L(), { log: [{ other: P, at: ago(20), duration: 213 }] })), 'a 3 minute call 20 min ago: waits for the outcome');
ok(/talked/.test(why(L({ call_tries: [{ at: ago(60 * 20), seconds: 300 }] }))), 'talked yesterday, still no outcome: waits');
ok(!why(L(), { log: [{ other: P, at: ago(20), duration: 24 }] }), 'a 24 second call: the text goes (call, then text)');
ok(!why(L(), { log: [{ other: '+15125550000', at: ago(20), duration: 300 }] }), "someone else's call doesn't hold this lead");
ok(!why(L(), { log: [{ other: P, at: ago(60 * 30), duration: 300 }] }), 'a call from before they were a lead does not count');
ok(!why(L({ talk_cleared_to: ago(5) }), { log: [{ other: P, at: ago(20), duration: 90 }] }), 'voicemail, or he tapped No answer: goes again');
ok(/talked/.test(why(L({ talk_marked_at: ago(1), talk_cleared_to: ago(5) }))), 'he tapped We talked: waits');

// A call from the Call button, shaped like RingCentral's real 12/15 record: no number, 0 seconds.
const tapAt = ago(20); const btn = (legs, x = {}) => ({ id: 'b', startTime: new Date(+tapAt + 13e3).toISOString(), direction: 'Outbound', duration: 0, result: 'Accepted', legs, ...x });
const my = (d, result = 'Call connected') => ({ legType: 'RingOutClientToSubscriber', action: 'RingOut PC', result, duration: d, to: { phoneNumber: '+15125559999' } });
const acc = { legType: 'Accept', action: 'Phone Call', result: 'Accepted', duration: 0 };
const led = (d, result = 'Call connected') => ({ legType: 'PstnToSip', action: 'VoIP Call', result, duration: d });
const fix = r => real.fixButtonCalls([r], [{ to: '+15125550000', at: ago(200) }, { to: P, at: tapAt }]);
const seen = r => fix(r).map(x => ({ other: x.to.phoneNumber, at: x.startTime, duration: x.duration }));
ok(seen(btn([my(200), acc, led(180)]))[0].other === P && seen(btn([my(200), acc, led(180)]))[0].duration === 180, 'Call button: finds the lead and the 3 minutes with them');
ok(/talked/.test(why(L(), { log: seen(btn([my(200), acc, led(180)])) })), 'Call button, 3 minute talk: waits for the outcome');
ok(!why(L(), { log: seen(btn([my(75), acc, led(0, 'No Answer')])) }), 'Call button, no answer: ringing his own cell does not count as a talk');
ok(/talked/.test(why(L(), { log: seen(btn([my(300), acc])) })), "Call button, RingCentral lists no lead leg: waits, to be safe");
ok(fix(btn([my(0, 'IP Phone Offline')])).length === 0, 'Call button, his phone never rang: not counted as a call');
ok(fix({ id: 'n', startTime: new Date().toISOString(), duration: 90, to: { phoneNumber: P }, legs: [{ legType: 'SipToPstnUnmetered', duration: 90 }] })[0].duration === 90, 'a call dialed from the app is left as it is');

(async () => {
  const cadence = require('../services/cadence');
  // Through the real send step, with the same stubs.
  const base = L({ tz: 'America/Chicago', first_name: 'Pat', send_at: { text1: ago(1) }, steps_done: {} });
  const run = async () => { H.forget(); lead = { ...base }; card = { email: 'pat@x.co', step: 'text1', channel: 'sms', status: 'approved', text: 'hi', to: P, created_at: ago(1), offered: [] }; return cadence.dispatch('x'); };
  live = [{ other: P }];
  let r = await run(); ok(/on a call/.test(r.status) && !sends.length, `send step: ${r.status}`);
  live = []; log = [{ other: P, at: ago(12), duration: 240 }];
  r = await run(); ok(/talked/.test(r.status) && !sends.length, `send step: ${r.status}`);
  down = true; log = [];
  r = await run(); ok(/couldn't check/.test(r.status) && !sends.length, `RingCentral down: ${r.status}`);
  down = false; r = await run(); ok(r.status === 'sent' && sends.length === 1, `no call at all: ${r.status}`);
  // Email 2 says "I gave you a call earlier" only when he did, and missed them.
  const at2 = new Date('2026-12-16T20:55:00Z'); const t = (h, seconds, result = 'Call connected', x = {}) => ({ at: new Date(`2026-12-${h}:00Z`), seconds, result, talked: false, ...x });
  const e2 = require('../lib/cadenceCopy').stepById('email2');
  const says = async x => { const m = await cadence.buildMessage({ ...base, pace: 'fast', ...x }, e2, { sendAt: at2, dryRun: true }); return /gave you a call/.test(m.text) ? 'called' : /last note/.test(m.text) ? 'normal' : `?? ${JSON.stringify(m)}`; };
  const wants = async (x, want, m) => { const got = await says(x); ok(got === want, `Email 2, ${m}: ${got}`); };
  await wants({ call_tries: [t('16T16:05', 35)] }, 'called', 'called this morning, voicemail');
  await wants({ call_tries: [t('16T16:05', 0, 'No Answer')] }, 'called', 'called this morning, no answer');
  await wants({}, 'normal', 'never called');
  await wants({ call_tries: [t('15T16:05', 35)] }, 'normal', 'only called yesterday');
  await wants({ call_tries: [t('16T16:05', 0, 'IP Phone Offline')] }, 'normal', 'the call never rang');
  await wants({ call_tries: [t('16T16:05', 300, 'Call connected', { talked: true })] }, 'normal', 'they talked');
  await wants({ call_tries: [t('16T16:05', 35)], talk_marked_at: new Date('2026-12-16T16:07:00Z') }, 'normal', 'quick chat, he tapped We talked');
  await wants({ call_tries: [t('16T16:05', 75, 'Call connected', { talked: true })], talk_cleared_to: new Date('2026-12-16T16:20:00Z') }, 'called', 'long voicemail, read as no answer');
  await wants({ call_tries: [t('16T16:05', 35)], pace: undefined }, 'normal', 'older lead on the slow schedule');
  console.log((await cadence.buildMessage({ ...base, pace: 'fast', call_tries: [t('16T16:05', 35)] }, e2, { sendAt: at2, dryRun: true })).text.replace(/^/gm, '    | '));

  const w = (a, b) => cadence.whenLabel(new Date(a), new Date(b), 'America/Chicago');
  ok(w('2026-12-16T16:00Z', '2026-12-17T16:00Z') === 'yesterday' && w('2026-12-13T16:00Z', '2026-12-14T16:00Z') === 'yesterday', 'Email 3 the next day says yesterday');
  ok(w('2026-12-10T16:00Z', '2026-12-16T16:00Z') === 'last week' && w('2026-12-14T16:00Z', '2026-12-16T16:00Z') === 'on December 14', 'older ones still say last week, or the date');

  // The 10 minute logger must not write "no answer" from a call still going on.
  const calls = require('../services/callList'); const RC = require('../services/ringcentral');
  settingsDoc = { checked_to: ago(15) }; cadence.listLeads = async () => [L()];
  RC.outboundCalls = async () => [{ id: 'old', to: P, at: ago(9), duration: 20, result: 'Call connected', recorded: true }, { id: 'half', to: P, at: ago(2), duration: 0, result: 'IP Phone Offline' }];
  live = [{ other: null, at: ago(2).toISOString() }];
  const n1 = (await calls.logTries({ dryRun: true })).logged.length; live = []; const n2 = (await calls.logTries({ dryRun: true })).logged.length;
  ok(n1 === 1 && n2 === 2, `logger: skips the call you're still on (${n1}), logs it after you hang up (${n2})`);
  console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
})();
