// services/closeAfterCall.js: a waiting reply card closes once there's been a call.
//
// Vincent (12/13): "If I ever have a call and you see that, we don't need to
// keep it like missing." Michelle Giamberdino's "YES" came in while the call
// the bot booked was starting, so her card sat as unanswered for 5 days after
// a 16 minute call. Cron, every 30 minutes: for each pending card, look for a
// Fireflies call (the transcripts collection) with that person that ended
// after the card came in and ran at least MIN_MINUTES. Match on their email
// among the call's participants, or their full name in the call title. A hit
// closes the card with nothing sent, the same as Skip on the phone.

const MIN_MINUTES = 3;

const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const ms = t => (t && t.toMillis ? t.toMillis() : t ? new Date(t).getTime() : 0);

/** The call that covers this card, or null. Pure, so it can be tested. */
function callFor(card, calls) {
  const email = String(card.email || '').toLowerCase().trim();
  const name = norm(card.full_name);
  const nameOk = name.split(' ').filter(w => w.length > 1).length >= 2;
  const since = ms(card.created_at);
  for (const c of calls) {
    const minutes = Number(c.duration) || 0;
    if (minutes < MIN_MINUTES) continue;
    const ended = ms(c.date) + minutes * 60e3;
    if (!since || ended <= since) continue;
    const parts = (c.participants || []).map(p => String(p).toLowerCase().trim());
    if (email && parts.includes(email)) return c;
    if (nameOk && ` ${norm(c.title)} `.includes(` ${name} `)) return c;
  }
  return null;
}

const dayLabel = d => new Date(d).toLocaleDateString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric' });

async function run(deps = {}) {
  const db = deps.db || require('./db').db;
  const out = { pending: 0, closed: [] };
  const snap = await db.collection('reply_approvals').where('status', '==', 'pending').get();
  out.pending = snap.size;
  if (!snap.size) return out;
  const cards = snap.docs.map(d => ({ ref: d.ref, ...d.data() }));
  const oldest = Math.min(...cards.map(c => ms(c.created_at) || Date.now()));
  const tx = await db.collection('transcripts').where('date', '>=', new Date(oldest - 2 * 3600e3).toISOString()).get();
  const calls = tx.docs.map(d => d.data());
  if (!calls.length) return out;

  for (const card of cards) {
    let email = card.email_to || '';
    if (!email && card.reply_id) {
      email = (((await db.collection('replies').doc(card.reply_id).get()).data()) || {}).email || '';
    }
    const call = callFor({ ...card, email }, calls);
    if (!call) continue;
    const when = dayLabel(call.date);
    await card.ref.update({ status: 'skipped', skipped_at: new Date(), skip_note: `Call happened ${when} (${call.title || 'Fireflies'})` });
    if (card.reply_id) {
      await db.collection('replies').doc(card.reply_id)
        .update({ handled: true, handled_reason: 'call_happened', handled_at: new Date() }).catch(() => {});
      await (deps.releaseHolds || require('./calendar').releaseHolds)(card.reply_id).catch(() => {});
    }
    await (deps.markCard || require('./replyApprovals').markCard)(card, `✅ Closed: you had a call with them ${when}. Nothing sent.`).catch(() => {});
    out.closed.push(card.full_name || card.reply_id);
    console.log(`[closeAfterCall] ${card.full_name || card.reply_id}: call on ${when}, card closed`);
  }
  return out;
}

module.exports = { run, callFor, MIN_MINUTES };
