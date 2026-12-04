// Backlog queue (Michelle's leads, 12/4): newest first, 20 a day, waits for any
// Email 1 in line, send window only; and the Story Group opener for its copy.
// Run: node scripts/test-backlog.js
const path = require('path');
function stub(rel, exports) {
  const p = require.resolve(path.join(__dirname, '..', rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
stub('services/db.js', { db: { collection: () => ({ doc: () => ({}) }) }, addLog: async () => {} });
const { pick, dayKey } = require('../services/cadenceBacklog');
const copy = require('../lib/cadenceCopy');
let fail = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const open = () => true, shut = () => false;
const leads = [
  { email: 'old@x.com', state: 'backlog', backlog_rank: 1 },
  { email: 'new@x.com', state: 'backlog', backlog_rank: 3 },
  { email: 'mid@x.com', state: 'backlog', backlog_rank: 2 },
];
const on = { enabled: true };
ok(pick({ leads, cards: [], meta: {}, inWindow: open }).why === 'off', 'off until enabled');
ok(pick({ leads, cards: [], meta: on, inWindow: open }).lead.email === 'new@x.com', 'newest first');
ok(/starts/.test(pick({ leads, cards: [], meta: { enabled: true, start_after: new Date(Date.now() + 864e5) }, inWindow: open }).why), 'waits for start_after');
ok(pick({ leads, cards: [], meta: { enabled: true, start_after: new Date(Date.now() - 6e4) }, inWindow: open }).lead, 'goes once start_after passes');
ok(/started/.test(pick({ leads, cards: [], meta: { enabled: true, days: { [dayKey()]: 20 } }, inWindow: open }).why), 'stops at 20 a day');
ok(pick({ leads, cards: [], meta: { enabled: true, days: { [dayKey()]: 19 } }, inWindow: open }).lead, '19 started: one more goes');
ok(/in line/.test(pick({ leads, cards: [{ step: 'email1', status: 'approved' }], meta: on, inWindow: open }).why), "waits while a new lead's Email 1 is in line");
ok(pick({ leads, cards: [{ step: 'email2', status: 'approved' }], meta: on, inWindow: open }).lead, 'a follow-up card does not hold it');
ok(/outside/.test(pick({ leads, cards: [], meta: on, inWindow: shut }).why), 'outside send hours: nothing');
ok(pick({ leads: [{ ...leads[1], running: true }], cards: [], meta: on, inWindow: open }).why === 'queue empty', 'a running lead is not picked');

const email1 = copy.TRACKS.intro.find(s => s.id === 'email1');
const email3 = copy.TRACKS.intro.find(s => s.id === 'email3');
const t = { day: 'Monday', am: '10:00am', pm: '2:00pm', today: null, time: '10:00am' };
const sg = { first_name: 'jane', email: 'j@x.com', opener: 'sg' };
const e1 = copy.render(email1, email1.template, sg, t);
ok(e1.includes('Thanks for reaching out to Story Group.') && !/Facebook|Instagram|form|website|ad\b/i.test(e1), 'Email 1: Story Group opener, no ad, form or website');
const e3 = copy.render(email3, email3.template, sg, t, { when: 'last week' });
ok(e3.includes('You reached out to Story Group last week') && !/Facebook|Instagram|form/.test(e3), 'Email 3: no Facebook / Instagram form line');
const plain = copy.render(email1, email1.template, { first_name: 'Bo', email: 'b@x.com' }, t);
ok(/Facebook or Instagram/.test(plain), 'other leads keep their opener');
console.log('\n--- Email 1 (backlog) ---\n' + e1 + '\n\n--- Email 3 (backlog) ---\n' + e3);
process.exit(fail ? 1 : 0);
