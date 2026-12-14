// services/replyRetry.js: a reply Claude couldn't read is retried, not carded blank.
//
// The reply agent shares Vincent's one Claude Max plan with every other job on
// the VPS, the phone bot, the Voyica blog and his own Claude sessions. When the
// plan hits its 5-hour limit the CLI answers "You've hit your session limit",
// the classifier fails, and (before 12/13) the reply went to Vincent as a card
// with no draft that nothing ever tried again: Kyle Doran, Aaron Allen and
// Fiona Frie on 12/9. Now both webhooks park it here (agent_retry on the reply
// doc), a cron tries again every 15 minutes, and once Claude answers the reply
// takes the normal path: the agent sends it, closes it, or cards it with a
// draft. After REPLY_RETRY_MAX_HOURS (default 12) it goes to a card anyway, so
// nothing is lost. cron/reclassify.js skips parked replies so the two never
// race for the same doc.

const STEP_MS = 15 * 60 * 1000;
const MAX_HOURS = () => Number(process.env.REPLY_RETRY_MAX_HOURS || 12);
const PER_RUN = 5;

const ms = t => (t && t.toMillis ? t.toMillis() : t ? new Date(t).getTime() : 0);
const defined = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const del = () => require('firebase-admin').firestore.FieldValue.delete();

/** Park a reply for a retry. Keeps the first failure time if it was parked already. */
async function markForRetry(ref, channel) {
  const now = new Date();
  const prev = ((await ref.get()).data() || {}).agent_retry || null;
  await ref.update({
    agent_retry: {
      channel,
      tries: prev ? prev.tries || 0 : 0,
      first_failed_at: prev && prev.first_failed_at ? prev.first_failed_at : now,
      next_at: new Date(now.getTime() + STEP_MS),
    },
  });
  console.log(`[replyRetry] ${ref.id} parked: Claude couldn't read it, trying again every 15 min`);
}

/** Email: the same steps the Instantly webhook runs after classifying. */
async function emailRetry(ref, d, { giveUp }) {
  const replyAgent = require('./replyAgent');
  const { classifyReply } = require('./replyClassifier');
  let open = null;
  try { open = await replyAgent.findReplySlots(); } catch (e) {
    console.warn('[replyRetry] calendar fetch failed:', e.message);
  }
  const slots = replyAgent.toDraftSlots(open);
  const thread = await replyAgent.emailThread(d.email);
  // Answered by hand while we waited: our message is the newest in the thread.
  const last = Array.isArray(thread) && thread.length ? thread[thread.length - 1] : null;
  if (last && last.from === 'us' && ms(last.at) > ms(d.message_date || d.created_at)) {
    await ref.update({ handled: true, handled_reason: 'answered_while_retrying', handled_at: new Date() });
    return { closed: true };
  }
  const cls = await classifyReply({
    channel: 'email',
    email: d.email,
    company: d.company_name || '',
    replyText: d.reply_text || '',
    firstName: d.first_name || '',
    slots,
    eaccount: d.eaccount || '',
    campaignName: d.campaign_name || '',
    thread,
    location: d.lead_location || '',
  });
  if (cls.failed && !giveUp) return { failed: true };

  if (!cls.failed) {
    await ref.update(defined({ ...cls, failed: false, reclassified_at: new Date() }));
    const label = cls.classification;
    // The webhook routed it as "other" the first time; redo the parts that depend on the class.
    if (label === 'not_interested' && d.campaign_id) {
      await require('./instantly').setLeadInterestStatus(d.email, -1, d.campaign_id)
        .catch(e => console.warn('[replyRetry] Not Interested label failed:', e.message));
    }
    const { getLeadByEmail, updateLead } = require('./db');
    const lead = await getLeadByEmail(d.email).catch(() => null);
    if (lead && (label === 'not_interested' || label === 'bounce')) {
      await updateLead(lead.id, { status: 'dead', last_reply: label }).catch(() => {});
    } else if (lead && label) {
      await updateLead(lead.id, { last_reply: label }).catch(() => {});
    }
    // Cross-channel stop and reply follow-ups skipped this reply as unreadable; give them the real class.
    const evt = { email: d.email, classification: label, classifierFailed: false, replyId: ref.id };
    Promise.resolve(require('./crossChannel').onEmailReply({ ...evt, instantlyCampaignId: d.campaign_id }))
      .catch(e => console.warn('[replyRetry] cross-channel stop failed:', e.message));
    Promise.resolve(require('./subseqEnroll').notePending({
      ...evt,
      classifierSubsequence: cls.subsequence,
      campaignId: d.campaign_id,
      campaignName: d.campaign_name || '',
      emailUuid: d.email_uuid,
      replyAt: d.message_date,
    })).catch(e => console.warn('[replyRetry] reply follow-ups failed:', e.message));
  }

  const saved = (await ref.get()).data();
  const agent = await replyAgent.run({ ref, reply: { ...saved, id: ref.id }, channel: 'email', cls, thread, slots: open });
  if (agent.handled) return { handled: true };
  await require('./replyApprovals').offerEmailReply({ ref, reply: (await ref.get()).data() });
  return { carded: true };
}

function linkedinRetry(ref, d, { giveUp }) {
  return require('../routes/heyreach').processLinkedInReply({ ref, replyDoc: d, retry: true, giveUp });
}

let busy = false;

/**
 * Cron, every 15 minutes: retry parked replies, oldest first. Stops at the
 * first one that still fails (Claude is still at its limit, so the rest would
 * fail too). Live sends wait 2 to 3 minutes each, so a run can be slow; the
 * busy flag keeps two runs from overlapping.
 */
async function runRetries(deps = {}) {
  if (busy) return { skipped: 'already running' };
  busy = true;
  const out = { due: 0, tried: 0, done: 0, still_failing: 0, gave_up: 0, already_handled: 0 };
  try {
    const db = deps.db || require('./db').db;
    const handlers = { email: deps.email || emailRetry, linkedin: deps.linkedin || linkedinRetry };
    const snap = await db.collection('replies').where('agent_retry.next_at', '<=', new Date()).limit(50).get();
    const due = snap.docs.sort((a, b) => ms(a.data().agent_retry.first_failed_at) - ms(b.data().agent_retry.first_failed_at));
    out.due = due.length;
    for (const doc of due.slice(0, PER_RUN)) {
      const ref = doc.ref;
      const d = doc.data();
      const r = d.agent_retry || {};
      if (d.handled) {
        await ref.update({ agent_retry: del() });
        out.already_handled++;
        continue;
      }
      const giveUp = Date.now() - ms(r.first_failed_at) > MAX_HOURS() * 3600e3;
      const tries = (r.tries || 0) + 1;
      out.tried++;
      let res;
      try {
        res = await (handlers[r.channel] || handlers.email)(ref, d, { giveUp });
      } catch (e) {
        res = { failed: true, error: e.message };
      }
      if (res && res.failed && !giveUp) {
        await ref.update({
          'agent_retry.tries': tries,
          'agent_retry.next_at': new Date(Date.now() + STEP_MS),
          'agent_retry.last_error': res.error || 'Claude still unavailable',
        });
        out.still_failing++;
        break;
      }
      await ref.update({ agent_retry: del(), agent_retry_done: { at: new Date(), tries, gave_up: giveUp, result: res ? Object.keys(res)[0] || null : null } });
      if (giveUp) out.gave_up++; else out.done++;
      console.log(`[replyRetry] ${d.full_name || d.email || ref.id}: ${giveUp ? `gave up after ${MAX_HOURS()}h, carded as is` : `read on try ${tries}`} (${res ? Object.keys(res).join(',') : 'no result'})`);
    }
  } finally {
    busy = false;
  }
  if (out.due) console.log('[replyRetry]', JSON.stringify(out));
  return out;
}

module.exports = { markForRetry, runRetries, emailRetry, STEP_MS };
