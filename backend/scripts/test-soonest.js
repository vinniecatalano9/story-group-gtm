// New leads get the soonest open times, even ones an older lead's follow up offered (12/15).
// No Firestore, no network. Run: node scripts/test-soonest.js
const path = require('path');
const stub = (id, exports) => { const p = require.resolve(id); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
let events = [], holds = [], added = [];
stub('googleapis', { google: { auth: { GoogleAuth: class {} }, calendar: () => ({ events: { list: async () => ({ data: { items: events } }) } }) } });
stub(path.join(__dirname, '../services/db.js'), { db: { collection: () => ({ where: () => ({ get: async () => ({ docs: holds.map(h => ({ data: () => h })) }) }), add: async d => { added.push(d); } }) }, addLog: async () => {}, transcripts: {} });
const S = require('../services/cadenceSlots'); const z = require('../lib/zoned');
let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const ET = 'America/New_York';
(async () => {
  const sendAt = new Date(); const biz = []; for (let d = z.addDays(z.parts(sendAt, ET), 1); biz.length < 3; d = z.addDays(d, 1)) if (z.isWeekday(d)) biz.push(d);
  const key = d => (d ? z.dayKey(z.parts(d, ET)) : 'none'); const fill = (d, x) => { for (let h = 9; h < 17; h++) for (const m of [0, 30]) { const s = z.instant(ET, d.y, d.m, d.d, h, m); holds.push({ start: s, end: new Date(+s + 18e5), reply_id: 'cadence:old@x.co', created_at: new Date(), ...x }); } };
  const plan = async o => key((await S.planOffer({ sendAt, key: 'cadence:new@x.co', ...o })).am);
  fill(biz[0], { soft: true }); fill(biz[1], { soft: true });
  ok(await plan({}) === z.dayKey(biz[2]), 'older lead: skips the two held days, as before');
  ok(await plan({ overSoft: true }) === z.dayKey(biz[0]), 'new lead: gets the next workday');
  holds = []; fill(biz[0], {});
  ok(await plan({ overSoft: true }) === z.dayKey(biz[1]), "new lead: still skips times promised to another new lead or a reply");
  holds = []; events = [{ start: { dateTime: z.instant(ET, biz[0].y, biz[0].m, biz[0].d, 8).toISOString() }, end: { dateTime: z.instant(ET, biz[0].y, biz[0].m, biz[0].d, 18).toISOString() } }];
  ok(await plan({ overSoft: true }) === z.dayKey(biz[1]), 'new lead: never offers a time your calendar is busy');
  await S.holdOffer(null, { key: 'a', only: [new Date()], soft: true }); await S.holdOffer(null, { key: 'b', only: [new Date()] });
  ok(added[0].soft === true && !('soft' in added[1]), 'only older leads\' follow ups are marked as shareable');
  console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
