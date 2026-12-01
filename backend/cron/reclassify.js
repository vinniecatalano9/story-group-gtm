// cron/reclassify.js — re-run the current classifier over unhandled replies.
//
// Gives a draft to any unhandled reply that doesn't have one, and upgrades
// drafts written under superseded macros. Clearing a doc's reclassified_at is
// how you queue it for a redraft. Bounded per run; each update persists
// immediately, so a partial run still makes progress.

const { db } = require('../services/db');
const { classifyReply } = require('../services/replyClassifier');
const { isMediaOutreach } = require('../lib/mediaFilter');

async function reclassifyBacklog({ limit = 25 } = {}) {
  // Scan wider than the queue is deep. At 400 the oldest unhandled replies sat
  // outside the window and could never be picked up.
  const snap = await db.collection('replies').orderBy('created_at', 'desc').limit(1500).get();
  const candidates = [];
  snap.forEach(doc => {
    const d = doc.data();
    if (d.handled === true) return;
    if (isMediaOutreach({ email: d.email, company: d.company_name })) return;
    const reply = (d.reply_text || '').trim();
    if (reply.length < 4) return; // nothing to classify (empty webhook capture)
    if (d.reclassified_at) return; // already upgraded to v3 — let batches advance
    candidates.push({ id: doc.id, d });
  });

  const batch = candidates.slice(0, limit);
  let updated = 0, failed = 0;
  for (const { id, d } of batch) {
    try {
      const cls = await classifyReply({
        channel: d.source === 'heyreach' ? 'linkedin' : 'email',
        email: d.email || null,
        company: d.company_name || '',
        replyText: d.reply_text || '',
        firstName: d.first_name || (d.full_name || '').split(' ')[0] || '',
        slots: null,
        campaignName: d.campaign_name || d.heyreach_campaign_name || '',
        eaccount: d.eaccount || '',
      });
      // A fallback result is not a classification. Leave reclassified_at unset so
      // the next run picks the row up again instead of stranding it.
      if (cls.failed) {
        failed++;
        console.error('[reclassify] classifier fallback for', id, '— leaving unstamped for retry');
        continue;
      }
      await db.collection('replies').doc(id).update({
        classification: cls.classification || d.classification || 'other',
        sentiment: cls.sentiment || d.sentiment || 'neutral',
        summary: cls.summary || d.summary || '',
        suggested_macro: cls.suggested_macro || '',
        suggested_action: cls.suggested_action || '',
        draft_response: cls.draft_response || '',
        tag: cls.tag || '',
        subsequence: cls.subsequence || '',
        followups_recommended: Number(cls.followups_recommended) || 0,
        reclassified_at: new Date(),
      });
      updated++;
    } catch (e) {
      failed++;
      console.error('[reclassify] fail', id, e.message);
    }
  }
  console.log(`[reclassify] updated ${updated}, failed ${failed}, of ${candidates.length} candidates`);
  return { updated, failed, candidates: candidates.length, processed: batch.length };
}

module.exports = { reclassifyBacklog };
