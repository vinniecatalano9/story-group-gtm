// scripts/test-early-slots.js — 9am Central is a last-resort morning time (Vincent, 12/9).
// Stubs Google Calendar and Firestore. Run: node scripts/test-early-slots.js
const assert = require('assert');
const z = require('../lib/zoned');
const CT = 'America/Chicago';
let blocks = []; // [fromHourCT, toHourCT] busy every day
const events = (timeMin, timeMax) => {
  const out = [];
  for (let t = new Date(timeMin); t < new Date(timeMax); t = new Date(t.getTime() + 864e5)) {
    const p = z.parts(t, CT);
    for (const [a, b] of blocks) {
      const at = h => z.instant(CT, p.y, p.m, p.d, Math.floor(h), Math.round((h % 1) * 60)).toISOString();
      out.push({ status: 'confirmed', start: { dateTime: at(a) }, end: { dateTime: at(b) } });
    }
  }
  return out;
};
require.cache[require.resolve('googleapis')] = { exports: { google: {
  auth: { GoogleAuth: function () {} },
  calendar: () => ({ events: { list: async ({ timeMin, timeMax }) => ({ data: { items: events(timeMin, timeMax) } }) } }),
} } };
require.cache[require.resolve('../services/db')] = { exports: { db: { collection: () => ({ where: () => ({ get: async () => ({ docs: [] }) }) }) } } };
const slots = require('../services/cadenceSlots');
const ctClock = t => z.clock(t, CT);

(async () => {
  // Evening send, so no "today" time: only the next business day's morning matters.
  const p = z.parts(new Date(), CT);
  const sendAt = z.instant(CT, p.y, p.m, p.d, 20, 0);

  blocks = [[8, 9]]; // his standing 8 to 9 block: 9:00 used to be the first pick
  let o = await slots.planOffer({ sendAt });
  assert.strictEqual(ctClock(o.am), '9:30am', `open morning should give 9:30am CT, got ${ctClock(o.am)}`);

  blocks = [[8, 9], [9.5, 11.5]]; // everything after 9:00 is taken
  o = await slots.planOffer({ sendAt });
  assert.strictEqual(ctClock(o.am), '9:00am', `full morning should fall back to 9:00am CT, got ${ctClock(o.am)}`);

  blocks = [[9.5, 11.5]]; // 8:30 and 9:00 both open: 9:00 before 8:30
  o = await slots.planOffer({ sendAt });
  assert.strictEqual(ctClock(o.am), '9:00am', `9:00 should beat 8:30, got ${ctClock(o.am)}`);

  blocks = [[8, 9], [9.5, 10]]; // 9:30 taken: next later time, not 9:00
  o = await slots.planOffer({ sendAt });
  assert.strictEqual(ctClock(o.am), '10:00am', `should skip to 10:00am CT, got ${ctClock(o.am)}`);

  // Answering a reply: a day with only its afternoon open still gets offered, two times 90 minutes apart.
  blocks = [[8, 11.5]]; // every morning full (9:00am to 12:30pm ET)
  o = await slots.planOffer({ sendAt, soonest: true });
  assert.ok(o.am && o.pm, 'soonest should give two afternoon times');
  assert.strictEqual(ctClock(o.am), '12:00pm', `first afternoon time should be 12:00pm CT, got ${ctClock(o.am)}`);
  assert.strictEqual(ctClock(o.pm), '1:30pm', `second should be 90 minutes later, got ${ctClock(o.pm)}`);

  // Answering a reply, 12/20: the second time is never an early one while a later time is open.
  // Afternoons are full and 9:30 to 10:00am CT is busy, so the morning gives 10:00 to 11:00am CT;
  // the old code paired 10:00am with 8:30am CT (90 minutes earlier).
  blocks = [[9.5, 10], [12, 15.5]];
  o = await slots.planOffer({ sendAt, soonest: true });
  assert.ok(o.am && o.pm, 'soonest with a busy 9:30 should still give two times');
  assert.ok([o.am, o.pm].every(t => !['8:30am', '9:00am'].includes(ctClock(t))), `no early time while later ones are open, got ${ctClock(o.am)} and ${ctClock(o.pm)}`);
  assert.strictEqual(ctClock(o.am), '10:00am', `first pick should be 10:00am CT, got ${ctClock(o.am)}`);
  assert.strictEqual(ctClock(o.pm), '11:00am', `second pick should be the farthest later time, got ${ctClock(o.pm)}`);

  // Nothing later open that morning and one afternoon time: the early time is allowed as the last resort.
  blocks = [[9.5, 11.5], [12, 15]]; // only 8:30 and 9:00am CT in the morning, and 3:00pm CT in the afternoon
  o = await slots.planOffer({ sendAt, soonest: true });
  assert.ok(o.am && o.pm, 'last resort should still give two times');
  assert.strictEqual(ctClock(o.pm), '3:00pm', `afternoon time should be kept, got ${ctClock(o.pm)}`);
  assert.strictEqual(ctClock(o.am), '9:00am', `9:00am CT is the last resort, got ${ctClock(o.am)}`);

  // notBefore: a lead's own time got taken, so offer the nearest open times after it, same day first.
  blocks = [];
  const d3 = z.addDays({ y: p.y, m: p.m, d: p.d }, 3);
  const wd = z.weekdayOnOrAfter(d3);
  const asked = z.instant('America/New_York', wd.y, wd.m, wd.d, 14, 0); // 2:00pm ET
  o = await slots.planOffer({ sendAt, soonest: true, notBefore: asked, lookahead: 15 });
  assert.strictEqual(z.dayKey(z.parts(o.am, 'America/New_York')), z.dayKey(wd), 'same day first');
  assert.ok(o.am >= asked && o.pm >= asked, 'nothing before the time they asked for');
  assert.strictEqual(z.clock(o.am, 'America/New_York'), '2:00pm', 'nearest open time is the asked time itself when it is free');

  console.log('ok: 8 cases');
  process.exit(0);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
