// Replies Claude couldn't read get retried, not carded blank; waiting cards
// close after a call (Vincent, 2026-12-13). Fake Firestore and stubbed
// services: nothing real is touched, nothing is sent.
// Run: node scripts/test-reply-retry.js
const path = require('path');
const assert = require('assert');
function stub(rel, exports) {
  const p = require.resolve(rel.startsWith('.') || /^(services|lib|routes)\//.test(rel) ? path.join(__dirname, '..', rel) : rel);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}

// ── Fake Firestore ──────────────────────────────────────────────────────────
const store = {};
const FV = { delete: () => ({ __op: 'del' }) };
const getPath = (o, f) => f.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
const val = v => (v instanceof Date ? v.getTime() : v);
function apply(obj, patch) {
  for (const [k, v] of Object.entries(patch)) {
    const parts = k.split('.');
    let o = obj;
    for (const p of parts.slice(0, -1)) o = o[p] = o[p] || {};
    const last = parts[parts.length - 1];
    if (v && v.__op === 'del') delete o[last]; else o[last] = v;
  }
}
function coll(name) {
  const c = (store[name] = store[name] || {});
  const ref = id => ({
    id,
    get: async () => ({ exists: id in c, id, data: () => (id in c ? structuredClone(c[id]) : undefined) }),
    update: async patch => { if (!(id in c)) throw new Error(`no doc ${name}/${id}`); apply(c[id], patch); },
    set: async data => { c[id] = { ...data }; },
  });
  const test = (doc, [f, op, v]) => {
    const a = val(getPath(doc, f)); const b = val(v);
    if (a === undefined) return false;
    return op === '==' ? a === b : op === '<=' ? a <= b : op === '>=' ? a >= b : true;
  };
  const query = filters => ({
    where: (f, op, v) => query([...filters, [f, op, v]]),
    limit: () => query(filters),
    get: async () => {
      const docs = Object.keys(c).filter(id => filters.every(q => test(c[id], q)))
        .map(id => ({ id, ref: ref(id), data: () => structuredClone(c[id]) }));
      return { docs, size: docs.length, empty: !docs.length };
    },
  });
  return { doc: id => ref(id), ...query([]) };
}
const db = { collection: coll };
const put = (col, id, data) => { coll(col); store[col][id] = data; };
const doc = (col, id) => store[col][id];
const reset = () => { for (const k of Object.keys(store)) delete store[k]; };

// ── Stubs ───────────────────────────────────────────────────────────────────
const calls = [];
const log = (what, x) => calls.push({ what, ...x });
const did = what => calls.filter(c => c.what === what);
let classifyResult = { failed: true };
let agentHandled = false;
let thread = [{ from: 'us', text: 'hi', at: '2026-12-09T00:00:00Z' }, { from: 'them', text: 'reply', at: '2026-12-09T00:10:00Z' }];
let lastFromThem = true;

stub('services/db.js', { db, getLeadByEmail: async () => ({ id: 'lead1' }), updateLead: async (id, x) => log('updateLead', x) });
stub('firebase-admin', { firestore: { FieldValue: FV } });
stub('services/replyClassifier.js', {
  classifyReply: async a => { log('classify', { channel: a.channel }); return structuredClone(classifyResult); },
  offerFor: () => 'pr', videoSendDraft: () => '',
});
stub('services/replyAgent.js', {
  findReplySlots: async () => ({ day: 'Tuesday, December 15', time1: '11 AM', time2: '2 PM' }),
  toDraftSlots: o => o, emailThread: async () => structuredClone(thread),
  linkedinThread: () => [], leadKey: () => 'k',
  run: async a => { log('agent', { channel: a.channel, failed: !!(a.cls && a.cls.failed) }); return { handled: agentHandled }; },
});
stub('services/instantly.js', { setLeadInterestStatus: async (e, s) => log('instantlyLabel', { s }) });
stub('services/crossChannel.js', { onEmailReply: async e => log('crossChannel', { cls: e.classification }), onLinkedInReply: async () => {} });
stub('services/subseqEnroll.js', { notePending: async e => log('notePending', { cls: e.classification }) });
stub('services/calendar.js', { releaseHolds: async id => log('release', { id }), holdSlots: async () => {}, draftOffersSlots: () => false, findMeetingSlots: async () => null, peopleFromNote: () => [] });
stub('services/autoReply.js', { fetchConversation: async () => ({ messages: [] }), evaluateReply: async () => null, markSeen: async () => {} });
stub('lib/autoReplyPolicy.js', { threadFacts: () => ({ lane: '', lastFromThem }), config: () => ({ mode: 'off' }) });
stub('services/replyApprovals.js', {
  offerEmailReply: async ({ ref }) => log('card', { channel: 'email', id: ref.id }),
  offerReply: async ({ ref }) => log('card', { channel: 'linkedin', id: ref.id }),
  paidMisread: () => false, markCard: async (c, label) => log('markCard', { label }),
});

const retry = require('../services/replyRetry');
const heyreach = require('../routes/heyreach');
const closer = require('../services/closeAfterCall');

let n = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const HOUR = 3600e3;
const ago = h => new Date(Date.now() - h * HOUR);

// ── Parking ─────────────────────────────────────────────────────────────────
t('a failed reply is parked for 15 minutes', async () => {
  put('replies', 'r1', { email: 'a@x.com' });
  await retry.markForRetry(db.collection('replies').doc('r1'), 'email');
  const r = doc('replies', 'r1').agent_retry;
  assert.equal(r.channel, 'email');
  assert.equal(r.tries, 0);
  assert.ok(Math.abs(r.next_at - Date.now() - 15 * 60e3) < 5000);
});
t('parking again keeps the first failure time', async () => {
  const first = ago(3);
  put('replies', 'r1', { agent_retry: { channel: 'email', tries: 4, first_failed_at: first, next_at: ago(0) } });
  await retry.markForRetry(db.collection('replies').doc('r1'), 'email');
  assert.equal(doc('replies', 'r1').agent_retry.first_failed_at.getTime(), first.getTime());
  assert.equal(doc('replies', 'r1').agent_retry.tries, 4);
});

// ── The retry cron ──────────────────────────────────────────────────────────
t('Claude answers: the reply runs the normal path and leaves the queue', async () => {
  put('replies', 'r1', { full_name: 'Kyle Doran', agent_retry: { channel: 'email', tries: 2, first_failed_at: ago(1), next_at: ago(0.1) } });
  const seen = [];
  const out = await retry.runRetries({ db, email: async (ref, d, o) => { seen.push(o.giveUp); return { carded: true }; } });
  assert.equal(out.done, 1);
  assert.deepEqual(seen, [false]);
  assert.equal(doc('replies', 'r1').agent_retry, undefined);
  assert.equal(doc('replies', 'r1').agent_retry_done.tries, 3);
});
t('Claude still down: try again in 15 minutes and stop this run', async () => {
  put('replies', 'r1', { agent_retry: { channel: 'email', tries: 0, first_failed_at: ago(2), next_at: ago(0.1) } });
  put('replies', 'r2', { agent_retry: { channel: 'linkedin', tries: 0, first_failed_at: ago(1), next_at: ago(0.1) } });
  let tried = 0;
  const h = async () => { tried++; return { failed: true }; };
  const out = await retry.runRetries({ db, email: h, linkedin: h });
  assert.equal(tried, 1, 'oldest first, then stop');
  assert.equal(out.still_failing, 1);
  assert.equal(doc('replies', 'r1').agent_retry.tries, 1);
  assert.ok(doc('replies', 'r1').agent_retry.next_at.getTime() > Date.now() + 14 * 60e3);
  assert.equal(doc('replies', 'r2').agent_retry.tries, 0);
});
t('a reply not due yet is left alone', async () => {
  put('replies', 'r1', { agent_retry: { channel: 'email', tries: 1, first_failed_at: ago(1), next_at: new Date(Date.now() + 10 * 60e3) } });
  let tried = 0;
  await retry.runRetries({ db, email: async () => { tried++; return {}; } });
  assert.equal(tried, 0);
});
t('answered meanwhile: dropped from the queue, never retried', async () => {
  put('replies', 'r1', { handled: true, agent_retry: { channel: 'email', tries: 1, first_failed_at: ago(1), next_at: ago(0.1) } });
  let tried = 0;
  const out = await retry.runRetries({ db, email: async () => { tried++; return {}; } });
  assert.equal(tried, 0);
  assert.equal(out.already_handled, 1);
  assert.equal(doc('replies', 'r1').agent_retry, undefined);
});
t('after 12 hours it gives up and cards it as is', async () => {
  put('replies', 'r1', { agent_retry: { channel: 'email', tries: 48, first_failed_at: ago(13), next_at: ago(0.1) } });
  const seen = [];
  const out = await retry.runRetries({ db, email: async (ref, d, o) => { seen.push(o.giveUp); return { carded: true }; } });
  assert.deepEqual(seen, [true]);
  assert.equal(out.gave_up, 1);
  assert.equal(doc('replies', 'r1').agent_retry, undefined);
});
t('a handler that throws counts as still failing', async () => {
  put('replies', 'r1', { agent_retry: { channel: 'email', tries: 0, first_failed_at: ago(1), next_at: ago(0.1) } });
  const out = await retry.runRetries({ db, email: async () => { throw new Error('boom'); } });
  assert.equal(out.still_failing, 1);
  assert.equal(doc('replies', 'r1').agent_retry.last_error, 'boom');
});

// ── Email path ──────────────────────────────────────────────────────────────
const emailDoc = () => ({ email: 'kyle@thenetvr.com', full_name: 'Kyle Doran', reply_text: 'We are pre revenue', campaign_id: 'c1', message_date: '2026-12-09T00:10:00Z' });
t('email: still unreadable returns failed, nothing sent or carded', async () => {
  put('replies', 'e1', emailDoc());
  classifyResult = { failed: true, classification: 'other' };
  const r = await retry.emailRetry(db.collection('replies').doc('e1'), doc('replies', 'e1'), { giveUp: false });
  assert.deepEqual(r, { failed: true });
  assert.equal(did('agent').length + did('card').length, 0);
});
t('email: read now, a no closes through the agent and gets the Instantly label', async () => {
  put('replies', 'e1', { ...emailDoc(), failed: true });
  classifyResult = { classification: 'not_interested', confidence: 0.9, draft_response: '' };
  agentHandled = true;
  const r = await retry.emailRetry(db.collection('replies').doc('e1'), doc('replies', 'e1'), { giveUp: false });
  assert.deepEqual(r, { handled: true });
  assert.equal(doc('replies', 'e1').classification, 'not_interested');
  assert.equal(doc('replies', 'e1').failed, false);
  assert.ok(doc('replies', 'e1').reclassified_at);
  assert.equal(did('instantlyLabel')[0].s, -1);
  assert.equal(did('updateLead')[0].status, 'dead');
  assert.equal(did('crossChannel')[0].cls, 'not_interested');
  assert.equal(did('card').length, 0);
});
t('email: read now, something the agent leaves gets a card with a draft', async () => {
  put('replies', 'e1', emailDoc());
  classifyResult = { classification: 'question_other', confidence: 0.6, draft_response: 'Here is the answer' };
  agentHandled = false;
  const r = await retry.emailRetry(db.collection('replies').doc('e1'), doc('replies', 'e1'), { giveUp: false });
  assert.deepEqual(r, { carded: true });
  assert.equal(did('card').length, 1);
  assert.equal(doc('replies', 'e1').draft_response, 'Here is the answer');
});
t('email: answered by hand while waiting closes it, no Claude call', async () => {
  put('replies', 'e1', emailDoc());
  thread = [...thread, { from: 'us', text: 'answered by hand', at: '2026-12-09T03:00:00Z' }];
  const r = await retry.emailRetry(db.collection('replies').doc('e1'), doc('replies', 'e1'), { giveUp: false });
  thread = thread.slice(0, 2);
  assert.deepEqual(r, { closed: true });
  assert.equal(doc('replies', 'e1').handled, true);
  assert.equal(did('classify').length, 0);
});
t('email: giving up still cards it (the old blank card)', async () => {
  put('replies', 'e1', emailDoc());
  classifyResult = { failed: true, classification: 'other' };
  agentHandled = false;
  const r = await retry.emailRetry(db.collection('replies').doc('e1'), doc('replies', 'e1'), { giveUp: true });
  assert.deepEqual(r, { carded: true });
  assert.equal(did('agent')[0].failed, true);
  assert.equal(did('card').length, 1);
});

// ── LinkedIn path (the real webhook function) ───────────────────────────────
const liDoc = () => ({ full_name: 'Aaron Allen', first_name: 'Aaron', reply_text: 'Remarkable timing', heyreach_conversation_id: 'cv1', heyreach_account_id: 7, heyreach_campaign_name: 'Video', handled: false });
t('linkedin: Claude down parks it, no card', async () => {
  put('replies', 'l1', liDoc());
  classifyResult = { failed: true, classification: 'other' };
  const r = await heyreach.processLinkedInReply({ ref: db.collection('replies').doc('l1'), replyDoc: doc('replies', 'l1') });
  assert.deepEqual(r, { failed: true });
  assert.equal(doc('replies', 'l1').agent_retry.channel, 'linkedin');
  assert.equal(did('card').length + did('agent').length, 0);
});
t('linkedin: on retry, Claude answers and the agent runs', async () => {
  put('replies', 'l1', liDoc());
  classifyResult = { classification: 'interested', confidence: 0.9, draft_response: 'Great. Are you free Tuesday?' };
  agentHandled = true;
  const r = await heyreach.processLinkedInReply({ ref: db.collection('replies').doc('l1'), replyDoc: doc('replies', 'l1'), retry: true });
  assert.deepEqual(r, { handled: true });
  assert.equal(did('agent').length, 1);
  assert.equal(doc('replies', 'l1').classification, 'interested');
});
t('linkedin: answered by hand while waiting closes it', async () => {
  put('replies', 'l1', liDoc());
  lastFromThem = false;
  const r = await heyreach.processLinkedInReply({ ref: db.collection('replies').doc('l1'), replyDoc: doc('replies', 'l1'), retry: true });
  lastFromThem = true;
  assert.deepEqual(r, { closed: true });
  assert.equal(doc('replies', 'l1').handled_reason, 'answered_while_retrying');
  assert.equal(did('classify').length, 0);
});
t('linkedin: a first-time webhook with someone answered by hand still runs (only retries close)', async () => {
  put('replies', 'l1', liDoc());
  lastFromThem = false;
  classifyResult = { classification: 'question_other', confidence: 0.6, draft_response: 'x' };
  agentHandled = false;
  const r = await heyreach.processLinkedInReply({ ref: db.collection('replies').doc('l1'), replyDoc: doc('replies', 'l1') });
  lastFromThem = true;
  assert.deepEqual(r, { carded: true });
});

// ── Close cards after a call ────────────────────────────────────────────────
const card = (extra = {}) => ({ full_name: 'Michelle Giamberdino', email: 'skincare@facefitnessltd.com', created_at: new Date('2026-12-08T19:42:00Z'), ...extra });
const call = (extra = {}) => ({ title: 'Story Group intro call: Michelle Giamberdino (Face Fitness)', date: '2026-12-08T19:45:00.000Z', duration: 16, participants: ['skincare@facefitnessltd.com'], ...extra });
t('a call with them after the card closes it (email match)', async () => {
  assert.ok(closer.callFor(card(), [call({ title: 'Other title' })]));
});
t('a call with them after the card closes it (name in the title)', async () => {
  assert.ok(closer.callFor(card({ email: '' }), [call({ participants: [] })]));
});
t('a call that ended before the card came in does not', async () => {
  assert.equal(closer.callFor(card(), [call({ date: '2026-12-08T19:30:00.000Z', duration: 8 })]), null);
});
t('a 2 minute no-show recording does not', async () => {
  assert.equal(closer.callFor(card(), [call({ duration: 2 })]), null);
});
t('a first name alone never matches by name', async () => {
  assert.equal(closer.callFor(card({ full_name: 'Michelle', email: '' }), [call({ participants: [] })]), null);
});
t('the cron closes only the covered card, nothing sent', async () => {
  put('replies', 'rm', { email: 'skincare@facefitnessltd.com' });
  put('replies', 'rk', { email: 'kyle@thenetvr.com' });
  put('reply_approvals', 'rm', { status: 'pending', reply_id: 'rm', full_name: 'Michelle Giamberdino', created_at: new Date('2026-12-08T19:42:00Z') });
  put('reply_approvals', 'rk', { status: 'pending', reply_id: 'rk', full_name: 'Kyle Doran', created_at: new Date('2026-12-09T00:17:00Z') });
  put('transcripts', 't1', call());
  const out = await closer.run({ db, markCard: async (c, label) => log('markCard', { label }), releaseHolds: async id => log('release', { id }) });
  assert.deepEqual(out.closed, ['Michelle Giamberdino']);
  assert.equal(doc('reply_approvals', 'rm').status, 'skipped');
  assert.equal(doc('replies', 'rm').handled_reason, 'call_happened');
  assert.equal(doc('reply_approvals', 'rk').status, 'pending');
  assert.equal(did('release')[0].id, 'rm');
  assert.ok(/had a call with them/.test(did('markCard')[0].label));
});

(async () => {
  for (const [name, fn] of tests) {
    reset(); calls.length = 0; agentHandled = false; lastFromThem = true;
    await fn();
    n++;
    console.log('ok', name);
  }
  console.log(`\n${n} checks passed`);
  process.exit(0);
})().catch(e => { console.error('FAIL', e.message); console.error(e.stack.split('\n').slice(1, 4).join('\n')); process.exit(1); });
