// services/cadenceBacklog.js — older leads started a few a day, newest first (Vincent, 12/4).
//
// Michelle handed Vincent her unworked GHL leads on 12/4. Starting all of them
// at once would put ~45 first emails on the domain in one day and push his own
// new leads to the back of the Email 1 line. So they sit in ad_leads with
// state 'backlog' (running false: the tick and dispatcher never touch them),
// and every tick this starts at most one, only when:
//   - the queue is switched on (cadence_meta/backlog.enabled, set by hand) and
//     start_after (optional) has passed,
//   - fewer than per_day (default 20) have started today (Central date),
//   - no Email 1 card is waiting (a new lead of Vincent's always goes first),
//   - it's inside that lead's send window (weekdays from 9:30am their time).
// Newest lead first (backlog_rank = when the lead came in, in ms).
// Loader: scripts/michelle-backlog-load.js. Test: node scripts/test-backlog.js

const db = () => require('./db').db;
const z = require('../lib/zoned');

const metaRef = () => db().collection('cadence_meta').doc('backlog');
const leadsCol = () => db().collection('ad_leads');
const approvalsCol = () => db().collection('cadence_approvals');
const PER_DAY = 20;
const CT = 'America/Chicago';

const dayKey = (t = new Date()) => { const p = z.parts(t, CT); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };

/**
 * Which backlog lead to start now, or why none. Pure: no reads, no writes.
 * leads: backlog leads; cards: open cadence cards; meta: cadence_meta/backlog.
 */
function pick({ leads, cards, meta, now = new Date(), inWindow }) {
  if (!meta || meta.enabled !== true) return { why: 'off' };
  const from = meta.start_after && new Date(meta.start_after.toDate ? meta.start_after.toDate() : meta.start_after);
  if (from && now < from) return { why: `starts ${from.toISOString()}` };
  const cap = Number(meta.per_day) || PER_DAY;
  const done = (meta.days || {})[dayKey(now)] || 0;
  if (done >= cap) return { why: `today's ${cap} started` };
  if (cards.some(c => c.step === 'email1' && (c.status === 'approved' || c.status === 'pending'))) return { why: 'an Email 1 is already in line' };
  const queue = leads.filter(l => l.state === 'backlog' && !l.running).sort((a, b) => (b.backlog_rank || 0) - (a.backlog_rank || 0));
  if (!queue.length) return { why: 'queue empty' };
  const lead = queue.find(l => inWindow(now, l.tz || CT));
  if (!lead) return { why: 'outside send hours' };
  return { lead, done, cap, left: queue.length - 1 };
}

/** Called by the tick (it holds the cadence guard). Starts one lead, or says why not. */
async function releaseNext({ startLead, queueDue, out }) {
  const meta = (await metaRef().get()).data();
  if (!meta || meta.enabled !== true) return { why: 'off' };
  const cadence = require('./cadence');
  const [leadSnap, cardSnap] = await Promise.all([
    leadsCol().where('state', '==', 'backlog').get(),
    approvalsCol().where('status', 'in', ['pending', 'approved']).get(),
  ]);
  const p = pick({
    leads: leadSnap.docs.map(d => ({ id: d.id, ...d.data() })),
    cards: cardSnap.docs.map(d => d.data()),
    meta, inWindow: cadence.inWindow,
  });
  if (!p.lead) return { why: p.why };
  const lead = p.lead;
  // A sheet row like the intake's, so the team sees it (the loader leaves it off until start).
  let row = lead.sheet_row || null;
  if (!row) {
    const cells = require('./leadIntake').rowCells({
      full_name: [lead.first_name, lead.last_name].filter(Boolean).join(' '),
      phone: lead.phone, phone_raw: lead.phone_raw, email: lead.email, role: lead.role, frustration: lead.frustration,
    });
    row = await require('./adLeadsSheet').appendLead(cells).catch(e => { console.warn('[backlog] sheet row:', e.message); return null; });
  }
  await leadsCol().doc(lead.email).update({ state: 'imported', sheet_row: row, backlog_started_at: new Date(), updated_at: new Date() });
  await metaRef().set({ days: { [dayKey()]: p.done + 1 }, last_started: lead.email, last_started_at: new Date() }, { merge: true });
  try {
    await startLead(lead.email);
    await queueDue(lead.email, out);
  } catch (e) {
    await leadsCol().doc(lead.email).update({ state: 'backlog_failed', backlog_error: e.message });
    await cadence.ping(`⚠️ Backlog: couldn't start <b>${cadence.esc(cadence.fullName(lead))}</b>: ${cadence.esc(e.message)}`).catch(() => {});
    return { why: 'start failed', email: lead.email, error: e.message };
  }
  // No ping per backlog start: 43 a week of pure noise (Vincent, 2026-12-10).
  console.log(`[backlog] started ${cadence.fullName(lead)} (${p.done + 1} of ${p.cap} today, ${p.left} left)`);
  return { started: lead.email, today: p.done + 1, left: p.left };
}

/** Switch the queue on or off; per_day optional. */
async function setEnabled(enabled, perDay, startAfter) {
  await metaRef().set({ enabled: !!enabled, ...(perDay ? { per_day: Number(perDay) } : {}), ...(startAfter ? { start_after: new Date(startAfter) } : {}), changed_at: new Date() }, { merge: true });
}

module.exports = { pick, releaseNext, setEnabled, dayKey, PER_DAY };
