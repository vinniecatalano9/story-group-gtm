// A lead whose emails are held (Clearout catch-all) and who can't be texted
// must wait for Vincent's OK, not finish with nothing sent (Gary Wright, 11/24/2026).
// Run: node scripts/test-held-email.js
const path = require('path');
function stub(rel, exports) {
  const p = require.resolve(path.join(__dirname, '..', rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
stub('services/db.js', { db: () => ({ collection: () => ({ doc: () => ({}) }) }), addLog: async () => {} });
const { nextStep } = require('../services/cadence');
const copy = require('../lib/cadenceCopy');
let fail = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const smsSkipped = Object.fromEntries(copy.TRACKS.intro.filter(s => s.channel === 'sms').map(s => [s.id, { status: 'skipped', at: null }]));
const base = { running: true, track: 'intro', tz: 'America/Chicago', email: 'gary@example.com', phone: '+15555550100', steps_done: smsSkipped,
  email_check: { status: 'catch_all' } };

let n = nextStep({ ...base, email_hold: true });
ok(n && n.held === true && n.step.id === 'email1' && !n.due, 'held emails + no texts: waits on email1, no due time');

n = nextStep({ ...base, email_hold: true, email_override: 'send' });
ok(n && !n.held && n.step.id === 'email1' && n.due instanceof Date, '"Send anyway": email1 gets a due time');

n = nextStep({ ...base, email_hold: false, email_check: { status: 'valid' } });
ok(n && !n.held && n.step.id === 'email1', 'valid email: email1 as before');

const allDone = Object.fromEntries(copy.TRACKS.intro.map(s => [s.id, { status: 'sent', at: new Date() }]));
n = nextStep({ ...base, email_hold: true, steps_done: allDone });
ok(n === null, 'every step done: track finishes as before');

process.exit(fail ? 1 : 0);
