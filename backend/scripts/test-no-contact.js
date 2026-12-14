// No valid email or phone (Vincent, 2026-12-13): the lead closes in GHL as
// Unqualified on its own (abandoned, in the Unqualified column), not a dead
// cadence with an open deal and a NEEDS YOU card. Fake Firestore, fake
// Telegram, fake GHL HTTP: nothing real is touched.
// Run: node scripts/test-no-contact.js
const path = require('path');
function stub(rel, exports) {
  const p = require.resolve(rel.startsWith('.') || rel.startsWith('services') ? path.join(__dirname, '..', rel) : rel);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}

// ── Fake Firestore ───────────────────────────────────────────────────────────
const store = {};
const FV = { arrayUnion: (...v) => ({ __op: 'union', v }), delete: () => ({ __op: 'del' }) };
function apply(obj, patch) {
  for (const [k, v] of Object.entries(patch)) {
    const parts = k.split('.');
    let o = obj;
    for (const p of parts.slice(0, -1)) o = o[p] = o[p] || {};
    const last = parts[parts.length - 1];
    if (v && v.__op === 'del') delete o[last];
    else if (v && v.__op === 'union') o[last] = [...(o[last] || []), ...v.v];
    else o[last] = v;
  }
}
let autoId = 0;
function coll(name) {
  const c = (store[name] = store[name] || {});
  const ref = id => ({
    id,
    get: async () => ({ exists: id in c, id, ref: ref(id), data: () => (id in c ? structuredClone(c[id]) : undefined) }),
    set: async (data, opt = {}) => { c[id] = opt.merge ? { ...(c[id] || {}), ...data } : { ...data }; },
    update: async patch => { if (!(id in c)) throw new Error(`no doc ${name}/${id}`); apply(c[id], patch); },
    create: async data => { if (id in c) throw new Error('exists'); c[id] = { ...data }; },
    delete: async () => { delete c[id]; },
  });
  const query = filters => ({
    where: (f, op, v) => query([...filters, [f, op, v]]),
    orderBy: () => query(filters), limit: () => query(filters),
    get: async () => {
      const docs = Object.keys(c).filter(id => filters.every(([f, op, v]) => (op === '==' ? c[id][f] === v : op === 'in' ? v.includes(c[id][f]) : true)))
        .map(id => ({ id, ref: ref(id), exists: true, data: () => structuredClone(c[id]) }));
      return { docs, empty: !docs.length, size: docs.length, forEach: fn => docs.forEach(fn) };
    },
  });
  return { doc: id => ref(id || `auto${++autoId}`), add: async data => { const id = `auto${++autoId}`; c[id] = { ...data }; return ref(id); }, ...query([]) };
}
const fakeDb = { collection: coll };
stub('services/db.js', { db: fakeDb, addLog: async () => {} });
stub('firebase-admin', { firestore: { FieldValue: FV } });

// ── Fake Telegram ────────────────────────────────────────────────────────────
const sent = [];
const rp = require.resolve(path.join(__dirname, '..', 'services/replyApprovals'));
const realRA = require(rp);
require.cache[rp].exports = { ...realRA, tg: async (method, body) => { sent.push({ method, ...body }); return { message_id: sent.length }; } };

// ── Fake GHL over HTTP (the real services/ghl.js runs against it) ────────────
Object.assign(process.env, { GHL_API_KEY: 'test', GHL_LOCATION_ID: 'loc', GHL_USER_ID: 'me', CRM_PROVIDER_CADENCE: 'ghl', CRM_PROVIDER_INTAKE: 'ghl', SMS_CONSENT_RULE: 'on' });
let stages = ['Inbound Lead', 'Lead Assigned', 'Contact #1', 'Booked Meeting', 'Qualified', 'Unqualified', 'Closed Lost'];
const opps = {};
const calls = [];
global.fetch = async (url, { method = 'GET', body } = {}) => {
  const u = new URL(url);
  const b = body ? JSON.parse(body) : null;
  calls.push({ method, path: u.pathname, body: b });
  const json = d => ({ ok: true, status: 200, text: async () => JSON.stringify(d) });
  if (u.pathname === '/opportunities/pipelines') return json({ pipelines: [{ id: 'P1', name: 'LMD_Ads', stages: stages.map((n, i) => ({ id: `S${i}`, name: n, position: i })) }] });
  if (u.pathname === '/opportunities/lost-reason') return json({ lostReasons: [] });
  let m = u.pathname.match(/^\/opportunities\/([^/]+)\/status$/);
  if (m && method === 'PUT') { opps[m[1]].status = b.status; return json({}); }
  m = u.pathname.match(/^\/opportunities\/([^/]+)$/);
  if (m && method === 'GET') return json({ opportunity: opps[m[1]] || null });
  if (m && method === 'PUT') { Object.assign(opps[m[1]], b); return json({}); }
  if (/^\/contacts\/[^/]+\/notes$/.test(u.pathname)) return json({ note: { id: 'n1' } });
  return json({});
};

const cadence = require('../services/cadence');
require('../services/cadenceSlots').releaseHolds = async () => {};
const ghl = require('../services/ghl');

let fails = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) fails++; };
const leads = () => store.ad_leads;
const queue = () => Object.values(store.nutshell_queue || {});
const reset = () => { sent.length = 0; calls.length = 0; store.nutshell_queue = {}; };
const base = (email, extra) => ({
  email, first_name: 'Test', last_name: email.split('@')[0], phone: '+15125550100', tz: 'America/Chicago', rep: 'Vincent',
  steps_done: {}, timeline: [], ghl_contact_id: `C_${email}`, ghl_opp_id: `O_${email}`, ...extra,
});
const addOpp = email => { opps[`O_${email}`] = { id: `O_${email}`, pipelineId: 'P1', pipelineStageId: 'S2', status: 'open', assignedTo: 'me' }; };

(async () => {
  // 1. In the intro cadence; email bounces; phone has no SMS consent on record.
  reset();
  let e = 'bounce@example.org';
  coll('ad_leads').doc(e).set(base(e, { running: true, state: 'active', track: 'intro', email_check: { status: 'valid', at: new Date() } }));
  addOpp(e);
  await cadence.markChannelDead(e, 'email', 'Recipient inbox full');
  let l = leads()[e];
  check('1 bounced, no consent: cadence ends', l.state === 'dead' && l.running === false);
  check('1 marked unqualified once, with the reason', !!l.unreachable_closed_at && l.unreachable_why === 'email bounced, no SMS consent on record');
  check('1 queued a no_contact job for the CRM', queue().some(j => j.outcome === 'no_contact'));
  check('1 Telegram says it closes as Unqualified, silently', sent.some(s => /Closing it as Unqualified in Go High Level/.test(s.text) && s.disable_notification === true));
  check('1 no NEEDS YOU', !sent.some(s => /NEEDS YOU/.test(s.text)));
  await cadence.drainNutshell();
  check('1 GHL: moved to the Unqualified column', opps[`O_${e}`].pipelineStageId === 'S5');
  check('1 GHL: closed as abandoned, not lost', opps[`O_${e}`].status === 'abandoned');
  check('1 timeline says so', leads()[e].timeline.some(t => /moved to Unqualified and closed as Abandoned/.test(t.text || '')));
  check('1 a second call does nothing', (await cadence.closeUnreachable(e)) === null);

  // 2. New form lead: Clearout invalid on import, no consent. Quiet at import, closed at start.
  reset();
  e = 'akedah@example.org';
  coll('ad_leads').doc(e).set(base(e, { running: false, state: 'imported', track: null, email_check: { status: 'invalid', desc: 'Mailbox not found', at: new Date() } }));
  addOpp(e);
  await cadence.markChannelDead(e, 'email', 'Clearout: invalid (Mailbox not found)', { invalid: true });
  check('2 import: no Telegram before the cadence starts', sent.length === 0);
  check('2 import: nothing closed yet', !leads()[e].unreachable_closed_at && queue().length === 0);
  let err = null;
  try { await cadence.startLead(e); } catch (x) { err = x; }
  check('2 start throws NO_CHANNEL with the reason', err && err.code === 'NO_CHANNEL' && err.why === 'email invalid (Mailbox not found), no SMS consent on record');
  await cadence.drainNutshell();
  check('2 GHL: Unqualified, abandoned', opps[`O_${e}`].pipelineStageId === 'S5' && opps[`O_${e}`].status === 'abandoned');
  const note = calls.find(c => /\/notes$/.test(c.path));
  check('2 GHL note carries the reason', note && /Unqualified: No valid email or phone \(email invalid \(Mailbox not found\), no SMS consent on record\)/.test(note.body.body));

  // 3. Same, but the form says SMS consent yes (BRO MIKE): the cadence starts, nothing closes.
  reset();
  e = 'mike@example.org';
  coll('ad_leads').doc(e).set(base(e, { running: false, state: 'imported', track: null, email_check: { status: 'invalid', desc: 'Mailbox not found', at: new Date() } }));
  addOpp(e);
  await cadence.markChannelDead(e, 'email', 'Clearout: invalid (Mailbox not found)', { invalid: true });
  await coll('ad_leads').doc(e).update({ sms_consent: 'yes' });
  err = null;
  try { await cadence.startLead(e); } catch (x) { err = x; }
  check('3 consent yes: the cadence starts', !err && leads()[e].running === true);
  check('3 consent yes: nothing closed, no false "cadence ended"', !leads()[e].unreachable_closed_at && opps[`O_${e}`].status === 'open' && !sent.some(s => /Cadence ended/.test(s.text)));

  // 4. They already talked to Vincent (booking track): the outcome he set stands.
  reset();
  e = 'talked@example.org';
  coll('ad_leads').doc(e).set(base(e, { running: true, state: 'talked_yes', track: 'booking', email_check: { status: 'valid', at: new Date() } }));
  addOpp(e);
  await cadence.markChannelDead(e, 'email', 'Mailbox full');
  check('4 talked lead: cadence ends but nothing closes', leads()[e].state === 'dead' && !leads()[e].unreachable_closed_at && !queue().some(j => j.outcome === 'no_contact'));
  check('4 Telegram has no Unqualified line', !sent.some(s => /Unqualified/.test(s.text)));

  // 5. Someone already closed the deal by hand: left as is.
  reset();
  e = 'closed@example.org';
  coll('ad_leads').doc(e).set(base(e, { running: true, state: 'active', track: 'intro', email_check: { status: 'valid', at: new Date() } }));
  addOpp(e);
  opps[`O_${e}`].status = 'lost';
  await cadence.markChannelDead(e, 'email', 'bounced');
  await cadence.drainNutshell();
  check('5 already lost in GHL: left as is', opps[`O_${e}`].status === 'lost' && leads()[e].timeline.some(t => /already lost, left as is/.test(t.text || '')));

  // 6. No Unqualified column in the pipeline: falls back to Closed Lost (still abandoned).
  stages = stages.filter(s => s !== 'Unqualified');
  await ghl.pipelines({ fresh: true });
  opps.X = { id: 'X', pipelineId: 'P1', pipelineStageId: 'S2', status: 'open' };
  const r = await ghl.closeOpp('X', 'abandoned', { role: 'unqualified' });
  check('6 no Unqualified column: Closed Lost column, abandoned', r.column === 'Closed Lost' && opps.X.status === 'abandoned');

  // 7. Not a strategic fit also goes to Unqualified now, not Lost.
  stages = ['Inbound Lead', 'Lead Assigned', 'Contact #1', 'Booked Meeting', 'Qualified', 'Unqualified', 'Closed Lost'];
  await ghl.pipelines({ fresh: true });
  reset();
  e = 'notfit@example.org';
  coll('ad_leads').doc(e).set(base(e, { running: true, state: 'active', track: 'intro', email_check: { status: 'valid', at: new Date() }, sms_consent: 'yes' }));
  addOpp(e);
  await coll('nutshell_queue').add({ email: e, text: 'x', outcome: 'not_qualified', status: 'pending', attempts: 0, created_at: new Date() });
  await cadence.drainNutshell();
  check('7 not a fit: Unqualified column, abandoned', opps[`O_${e}`].pipelineStageId === 'S5' && opps[`O_${e}`].status === 'abandoned');

  // 8. Said no still closes as Lost in Closed Lost.
  reset();
  e = 'saidno@example.org';
  coll('ad_leads').doc(e).set(base(e, { running: true, state: 'active', track: 'intro', email_check: { status: 'valid', at: new Date() }, sms_consent: 'yes' }));
  addOpp(e);
  await coll('nutshell_queue').add({ email: e, text: 'x', outcome: 'not_interested', status: 'pending', attempts: 0, created_at: new Date() });
  await cadence.drainNutshell();
  check('8 said no: Closed Lost, lost', opps[`O_${e}`].pipelineStageId === 'S6' && opps[`O_${e}`].status === 'lost');

  // 9. Booked a call next week, then the email bounces and they can't be texted (Vincent, 12/13).
  reset();
  e = 'booked@example.org';
  coll('ad_leads').doc(e).set(base(e, { running: true, state: 'meeting', track: 'meeting', meeting_at: new Date(Date.now() + 7 * 864e5), meeting_label: 'December 23 at 10:30am ET', email_check: { status: 'valid', at: new Date() } }));
  addOpp(e);
  opps[`O_${e}`].pipelineStageId = 'S3';
  await cadence.markChannelDead(e, 'email', 'Mailbox not found');
  check('9 booked, unreachable: closed as Unqualified', !!leads()[e].unreachable_closed_at);
  check('9 booked, unreachable: NEEDS YOU to cancel the call', sent.some(s => /NEEDS YOU:<\/b> cancel their call/.test(s.text) && /December 23/.test(s.text) && s.disable_notification === false));
  await cadence.drainNutshell();
  check('9 GHL: Booked Meeting deal moved to Unqualified, abandoned', opps[`O_${e}`].pipelineStageId === 'S5' && opps[`O_${e}`].status === 'abandoned');

  // 10. The call already happened (meeting in the past): they talked, so nothing closes.
  reset();
  e = 'met@example.org';
  coll('ad_leads').doc(e).set(base(e, { running: true, state: 'meeting', track: 'meeting', meeting_at: new Date(Date.now() - 864e5), email_check: { status: 'valid', at: new Date() } }));
  addOpp(e);
  await cadence.markChannelDead(e, 'email', 'Mailbox not found');
  check('10 past meeting: nothing closes', !leads()[e].unreachable_closed_at && !sent.some(s => /Unqualified|NEEDS YOU/.test(s.text)));

  console.log(fails ? `\n${fails} failed` : '\nall passed');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
