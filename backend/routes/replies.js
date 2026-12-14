const { Router } = require('express');
const { claudeJSON } = require('../services/claude');
const { classifyReply } = require('../services/replyClassifier');
const { getLeadByEmail, updateLead, addReply, getRepliesByEmail, addLog } = require('../services/db');
const { setLeadInterestStatus } = require('../services/instantly');
const { syncLead } = require('../services/hubspot');
const { syncReply: syncCoterie } = require('../services/coteriehq');
const { notifyNewReply } = require('../services/slack');
const replyAgent = require('../services/replyAgent');
const { onEmailReply } = require('../services/crossChannel');
const { offerEmailReply } = require('../services/replyApprovals');
const { notePending } = require('../services/subseqEnroll');

const router = Router();

// The inline CLASSIFY_PROMPT that lived here was dead code (never called — this
// route uses the shared classifyReply below) and still carried the retired March
// playbook. Removed 2026-08-05. Source of truth: services/replyClassifier.js.

/**
 * POST /api/reply
 * Instantly reply webhook — classify and route.
 */
router.post('/', async (req, res) => {
  try {
    // Instantly webhook v2 fields: lead_email, reply_text, campaign_id, email_id, email_account
    const raw = req.body;
    const email = raw.email || raw.lead_email;
    const reply_text = raw.reply_text;
    const campaign_id = raw.campaign_id;
    const first_name = raw.first_name || raw.firstName;
    const last_name = raw.last_name || raw.lastName;
    const company_name = raw.company_name || raw.companyName;
    const email_uuid = raw.email_uuid || raw.email_id || raw.id || null;
    const eaccount = raw.eaccount || raw.email_account || null;

    console.log(`[reply] Webhook fields: email_id=${raw.email_id}, email_account=${raw.email_account}, lead_email=${raw.lead_email}, keys=${Object.keys(raw).join(',')}`);

    if (!email || !reply_text) {
      return res.status(400).json({ error: 'email and reply_text required' });
    }

    console.log(`[reply] New reply from ${email}: ${reply_text.substring(0, 80)}...`);

    // Find the lead
    const lead = await getLeadByEmail(email);

    // Reply agent v2: real times from Vincent's GHL calendar, and the email
    // thread so far (Instantly), so a short "sure" is read against what we asked.
    let open = null;
    try { open = await replyAgent.findReplySlots(); } catch (e) {
      console.warn('[reply] Calendar fetch failed:', e.message);
    }
    const slots = replyAgent.toDraftSlots(open);
    const thread = await replyAgent.emailThread(email);
    // Their state from the Instantly lead, for local times after EST (Vincent, 12/1).
    const leadLocation = require('../lib/localTime').locationOf({}, await require('../services/instantly').getLeadPayload(email).catch(() => null));

    // Classify + draft with Claude using the unified Reply & Follow-Up Playbook
    const classification = await classifyReply({
      channel: 'email',
      email,
      company: company_name || raw.companyName || lead?.company_name,
      replyText: reply_text,
      firstName: first_name || lead?.first_name,
      slots,
      eaccount: eaccount || '',
      campaignName: raw.campaign_name || '',
      thread,
      location: leadLocation,
    });

    // Store reply (include Instantly email UUID + sending account for reply-back)
    const replyId = await addReply({
      lead_id: lead?.id || null,
      email,
      reply_text,
      campaign_id,
      email_uuid: email_uuid || null,
      eaccount: eaccount || null,
      reply_subject: raw.reply_subject || '',
      first_name: first_name || raw.firstName || lead?.first_name || '',
      full_name: [first_name || raw.firstName || lead?.first_name, last_name || raw.lastName || lead?.last_name].filter(Boolean).join(' '),
      company_name: company_name || raw.companyName || lead?.company_name || '',
      campaign_name: raw.campaign_name || '',
      unibox_url: raw.unibox_url || '',
      lead_location: leadLocation || '',
      message_date: raw.timestamp || new Date().toISOString(),
      source: 'instantly',
      ...classification,
      handled: false,
    });

    // Route based on classification
    const cls = classification.classification;

    if (cls === 'interested' || cls === 'referral') {
      // High value — notify immediately
      if (lead) await updateLead(lead.id, { status: 'replied', last_reply: cls });
    }
    else if (cls === 'not_interested') {
      // Label the lead Not Interested (-1) in its campaign. Never delete it: the
      // campaigns already stop on reply, and a deleted lead drops out of the
      // Instantly dedupe that keeps the next list build from emailing them again.
      // (The old delete sent `delete_list`, which API v2 rejected every time.)
      if (campaign_id) {
        try { await setLeadInterestStatus(email, -1, campaign_id); } catch (e) {
          console.warn('[reply] Failed to label Not Interested in Instantly:', e.message);
        }
      }
      if (lead) await updateLead(lead.id, { status: 'dead', last_reply: cls });
    }
    else if (cls === 'bounce') {
      // Instantly marks a bounced lead and stops sending on its own. Nothing to delete.
      if (lead) await updateLead(lead.id, { status: 'dead', last_reply: 'bounce' });
    }
    else if (cls === 'ooo') {
      // Keep in campaign, just log
      if (lead) await updateLead(lead.id, { last_reply: 'ooo' });
    }
    else {
      // All others (why_reach_out, more_info, cost_question, etc.)
      if (lead) await updateLead(lead.id, { status: 'replied', last_reply: cls });
    }

    // Cross-channel stop: a real person replied by email, so stop their
    // LinkedIn sequence in the paired HeyReach campaign (never for ooo or a
    // bounce). Off unless CROSS_CHANNEL_STOP is shadow or live, limited to the
    // CROSS_CHANNEL_PAIRS allowlist, and not awaited: it can never fail or
    // slow this webhook.
    try {
      Promise.resolve(onEmailReply({
        email,
        classification: cls,
        classifierFailed: classification.failed === true,
        instantlyCampaignId: campaign_id,
        replyId,
      })).catch(e => console.warn('[reply] Cross-channel stop failed:', e.message));
    } catch (e) {
      console.warn('[reply] Cross-channel stop failed:', e.message);
    }

    // Reply follow-up auto-enroll: save which Instantly subsequence this lead
    // belongs in. Nothing is enrolled here. A cron acts only after it sees OUR
    // answer go out in the thread. Off unless SUBSEQ_AUTO_ENROLL is shadow or
    // live, and not awaited: it can never fail or slow this webhook.
    try {
      Promise.resolve(notePending({
        email,
        classification: cls,
        classifierFailed: classification.failed === true,
        classifierSubsequence: classification.subsequence,
        campaignId: campaign_id,
        campaignName: raw.campaign_name || '',
        replyId,
        emailUuid: email_uuid,
        replyAt: raw.timestamp,
      })).catch(e => console.warn('[reply] Subsequence auto-enroll failed:', e.message));
    } catch (e) {
      console.warn('[reply] Subsequence auto-enroll failed:', e.message);
    }

    // Reply Bot card (Send / Edit / Skip on Vincent's phone), any sending inbox.
    // Not awaited past a failure: a card problem never fails the webhook.
    try {
      const { db } = require('../services/db');
      const ref = db.collection('replies').doc(replyId);
      // Reply agent first: shadow logs only; live answers the standard ones itself (then no card).
      Promise.resolve((async () => {
        // Claude couldn't read it (usually the shared Max plan at its 5-hour
        // limit, Vincent 12/13): park it and try again every 15 minutes
        // (services/replyRetry.js) instead of a blank card.
        if (classification.failed) return require('../services/replyRetry').markForRetry(ref, 'email');
        const saved = (await ref.get()).data();
        const agent = await replyAgent.run({ ref, reply: { ...saved, id: replyId }, channel: 'email', cls: classification, thread, slots: open });
        if (agent.handled) return;
        await offerEmailReply({ ref, reply: (await ref.get()).data() });
      })()).catch(e => console.warn('[reply] Reply Bot card failed:', e.message));
    } catch (e) {
      console.warn('[reply] Reply Bot card failed:', e.message);
    }

    // Sync to HubSpot
    if (lead) {
      try {
        await syncLead({ ...lead, status: lead.status, last_reply: cls });
      } catch (e) {
        console.warn('[reply] HubSpot sync failed:', e.message);
      }
    }

    // Sync to CoterieHQ CRM
    try {
      await syncCoterie({ ...lead, email, status: lead?.status, had_meeting: lead?.had_meeting });
    } catch (e) {
      console.warn('[reply] CoterieHQ sync failed:', e.message);
    }

    // Notify Slack — skip ooo, bounce, and not_interested
    if (cls !== 'ooo' && cls !== 'bounce' && cls !== 'not_interested') {
      // Fetch previous replies for conversation context (skip the one we just stored)
      let pastReplies = [];
      try {
        pastReplies = (await getRepliesByEmail(email, 6))
          .filter(r => r.id !== replyId)
          .slice(0, 5);
      } catch (e) {
        console.warn('[reply] Past replies fetch failed:', e.message);
      }

      await notifyNewReply({
        email,
        company: company_name || lead?.company_name,
        classification: cls,
        sentiment: classification.sentiment,
        summary: classification.summary,
        draftResponse: classification.draft_response,
        pastReplies,
      });
    }

    await addLog('reply', { email, classification: cls, sentiment: classification.sentiment });

    console.log(`[reply] ${email} → ${cls} (${classification.sentiment})`);

    res.json({ success: true, reply_id: replyId, classification });
  } catch (e) {
    console.error('[reply] Error:', e);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
