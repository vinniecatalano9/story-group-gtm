// cron/reclassify.js — re-run the current classifier over unhandled replies.
//
// Gives a draft to any unhandled reply that doesn't have one, and upgrades
// drafts written under superseded macros. Clearing a doc's reclassified_at is
// how you queue it for a redraft. Bounded per run; each update persists
// immediately, so a partial run still makes progress.

const { db } = require('../services/db');
const { classifyReply } = require('../services/replyClassifier');
const { isMediaOutreach } = require('../lib/mediaFilter');

// Firestore cost (Vincent, 12/1): the 10-minute cron used to read the newest
// 1,500 replies every run to find the handful with no draft: 216K reads a day,
// most of the November bill. Now a full scan runs at most every FULL_SCAN_MS;
// the runs in between read only what can have changed: replies created since
// the last scan, replies queued for a redraft (reclassified_at set to null, as
// the HeyReach webhook and the backfill script do), and the candidates the
// last scan left over. A restart starts with a full scan.
const SCAN_WINDOW = 1500;
const FULL_SCAN_MS = 6 * 60 * 60 * 1000;
const _state = { lastFullAt: 0, newestSeen: null, pending: new Set() };

function isCandidate(d) {
  if (!d || d.handled === true) return false;
  if (isMediaOutreach({ email: d.email, company: d.company_name })) return false;
  if ((d.reply_text || '').trim().length < 4) return false; // nothing to classify (empty webhook capture)
  if (d.reclassified_at) return false; // already upgraded to v3, let batches advance
  if (d.agent_retry) return false; // parked for services/replyRetry.js, which runs the full path
  return true;
}

function newest(docs, cur) {
  for (const doc of docs) {
    const t = doc.get('created_at');
    const at = t && (t.toDate ? t.toDate() : new Date(t));
    if (at && !isNaN(at) && (!cur || at > cur)) cur = at;
  }
  return cur;
}

async function findCandidates({ incremental }) {
  const col = db.collection('replies');
  const full = !incremental || !_state.newestSeen || Date.now() - _state.lastFullAt > FULL_SCAN_MS;
  const byId = new Map();
  if (full) {
    // Scan wider than the queue is deep. At 400 the oldest unhandled replies sat
    // outside the window and could never be picked up.
    const snap = await col.orderBy('created_at', 'desc').limit(SCAN_WINDOW).get();
    snap.forEach(doc => byId.set(doc.id, doc));
    _state.lastFullAt = Date.now();
    _state.newestSeen = newest(snap.docs, null);
  } else {
    const [fresh, redraft, left] = await Promise.all([
      col.where('created_at', '>', _state.newestSeen).get(),
      col.where('reclassified_at', '==', null).get(),
      _state.pending.size ? db.getAll(...[..._state.pending].map(id => col.doc(id))) : [],
    ]);
    for (const doc of [...fresh.docs, ...redraft.docs, ...left]) if (doc.exists) byId.set(doc.id, doc);
    _state.newestSeen = newest(fresh.docs, _state.newestSeen);
  }
  // Newest first, like the old single scan.
  const ms = doc => { const t = doc.get('created_at'); return t ? (t.toDate ? t.toDate() : new Date(t)).getTime() || 0 : 0; };
  const candidates = [...byId.values()].sort((a, b) => ms(b) - ms(a))
    .map(doc => ({ id: doc.id, d: doc.data() })).filter(c => isCandidate(c.d));
  return { candidates, full, read: byId.size };
}

async function reclassifyBacklog({ limit = 25, incremental = false } = {}) {
  const { candidates, full, read } = await findCandidates({ incremental });
  _state.pending = new Set(candidates.map(c => c.id));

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
      _state.pending.delete(id);
      updated++;
    } catch (e) {
      failed++;
      console.error('[reclassify] fail', id, e.message);
    }
  }
  if (batch.length) console.log(`[reclassify] updated ${updated}, failed ${failed}, of ${candidates.length} candidates (${full ? 'full scan' : 'incremental'}, ${read} docs read)`);
  return { updated, failed, candidates: candidates.length, processed: batch.length, scan: full ? 'full' : 'incremental', read };
}

module.exports = { reclassifyBacklog };
