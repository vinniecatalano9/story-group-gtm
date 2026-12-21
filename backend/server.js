require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
// Last run, duration and errors for every cron job below (read by scripts/sg-health.js).
require('./lib/jobBeat').install(cron);

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Request logging
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

// Routes
app.use('/api/ingest', require('./routes/ingest'));
app.use('/api/enrich', require('./routes/enrich'));
app.use('/api/reply', require('./routes/replies'));
app.use('/api/scraper', require('./routes/scraper'));
app.use('/api/scrapers', require('./routes/scrapers'));
app.use('/api/cleaner', require('./routes/cleaner'));
app.use('/api/fireflies', require('./routes/fireflies'));
app.use('/api/heyreach', require('./routes/heyreach'));
app.use('/api/instantly', require('./routes/instantly'));
app.use('/api/calendar', require('./routes/calendar'));
app.use('/api/nutshell', require('./routes/nutshell'));
app.use('/api/crm', require('./routes/nutshell')); // same routes; the CRM is Nutshell or Go High Level per CRM_PROVIDER
app.use('/api/assist', require('./routes/assist'));
app.use('/api/approve', require('./routes/approve'));
app.use('/api/cadence', require('./routes/cadence'));
app.use('/api/scorecard', require('./routes/scorecard'));
app.use('/api/crosschannel', require('./routes/crosschannel')); // LinkedIn reply stops email and the reverse; off unless CROSS_CHANNEL_STOP is set
app.use('/api/subseq-enroll', require('./routes/subseqEnroll')); // reply follow-up auto-enroll; off unless SUBSEQ_AUTO_ENROLL is set

// Dashboard passcode (12/20): the dashboard shares its web address with the client-facing /onboarding/ page,
// so the React app asks for a code before it shows anything. The code lives in .env only (this repo is public).
// DASHBOARD_PASSCODE unset = no gate. This hides the screens; it does not lock the data routes themselves.
const gateTries = new Map();
app.get('/api/gate', (req, res) => res.json({ required: !!process.env.DASHBOARD_PASSCODE }));
app.post('/api/gate', (req, res) => {
  const want = process.env.DASHBOARD_PASSCODE;
  if (!want) return res.json({ ok: true });
  const ip = String(req.get('x-forwarded-for') || req.ip || '').split(',')[0].trim(), now = Date.now();
  const list = (gateTries.get(ip) || []).filter(t => now - t < 10 * 6e4);
  if (list.length >= 10) return res.status(429).json({ ok: false, error: 'Too many tries. Wait a few minutes.' });
  const ok = String((req.body || {}).code || '').trim().toLowerCase() === String(want).trim().toLowerCase();  // case doesn't matter
  if (!ok) { list.push(now); gateTries.set(ip, list); }
  res.status(ok ? 200 : 401).json({ ok });
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// Dashboard data endpoint (for frontend)
app.get('/api/dashboard', async (req, res) => {
  try {
    const { getLeadStats } = require('./services/db');
    const stats = await getLeadStats();
    res.json({ success: true, stats });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Email funnel endpoint — Instantly analytics + reply breakdown
app.get('/api/dashboard/funnel', async (req, res) => {
  try {
    const { getCampaignAnalytics, getCampaigns } = require('./services/instantly');
    const { replies, leads } = require('./services/db');

    // 1. Instantly campaign analytics
    let campaigns = [];
    let totalSent = 0, totalOpened = 0, totalReplied = 0, totalBounced = 0;
    try {
      const analyticsData = await getCampaignAnalytics();
      campaigns = Array.isArray(analyticsData) ? analyticsData : (analyticsData?.data || []);
      for (const c of campaigns) {
        totalSent += c.emails_sent_count || c.emails_sent || c.sent || 0;
        totalOpened += c.open_count || c.emails_opened || c.opened || 0;
        totalReplied += c.reply_count || c.emails_replied || c.replied || 0;
        totalBounced += c.bounced_count || c.emails_bounced || c.bounced || 0;
      }
    } catch (e) {
      console.warn('[funnel] Instantly analytics failed:', e.message);
    }

    // 2. Reply classification breakdown from Firestore
    const replySnap = await replies.get();
    const classificationCounts = {};
    const dailyPositive = {};
    let positiveTotal = 0;
    replySnap.forEach(doc => {
      const d = doc.data();
      const cls = d.classification || 'other';
      classificationCounts[cls] = (classificationCounts[cls] || 0) + 1;
      // Count positive (interested, referral, more_info, cost_question)
      if (['interested', 'referral', 'more_info', 'cost_question'].includes(cls)) {
        positiveTotal++;
        const day = d.created_at?.toDate?.()
          ? d.created_at.toDate().toISOString().slice(0, 10)
          : (d.created_at ? new Date(d.created_at).toISOString().slice(0, 10) : 'unknown');
        dailyPositive[day] = (dailyPositive[day] || 0) + 1;
      }
    });

    // 3. Booked + closed counts
    const bookedSnap = await leads.where('status', '==', 'booked').count().get();
    const booked = bookedSnap.data().count;
    const closedSnap = await leads.where('status', '==', 'closed').count().get();
    const closedDeals = closedSnap.data().count;

    // 3b. Meetings held + second calls booked (from replies collection)
    let meetingsHeld = 0;
    let secondCallsBooked = 0;
    replySnap.forEach(doc => {
      const d = doc.data();
      if (d.had_meeting) meetingsHeld++;
      if (d.second_call_booked) secondCallsBooked++;
    });

    // 4. Per-campaign breakdown
    const campaignBreakdown = campaigns.map(c => ({
      name: c.name || c.campaign_name || 'Unknown',
      id: c.id || c.campaign_id,
      sent: c.emails_sent_count || c.emails_sent || c.sent || 0,
      opened: c.open_count || c.emails_opened || c.opened || 0,
      replied: c.reply_count || c.emails_replied || c.replied || 0,
      bounced: c.bounced_count || c.emails_bounced || c.bounced || 0,
    }));

    res.json({
      success: true,
      funnel: {
        sent: totalSent,
        opened: totalOpened,
        replied: totalReplied,
        bounced: totalBounced,
        positive: positiveTotal,
        booked,
        meetings_held: meetingsHeld,
        second_calls_booked: secondCallsBooked,
        closed_deals: closedDeals,
        classificationCounts,
        dailyPositive,
        campaignBreakdown,
      }
    });
  } catch (e) {
    console.error('[funnel] Error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Leads list endpoint (for frontend)
app.get('/api/leads', async (req, res) => {
  try {
    const { getLeadsPage } = require('./services/db');
    const { status, tier, limit } = req.query;
    const leads = await getLeadsPage({
      status: status || undefined,
      tier: tier || undefined,
      limit: parseInt(limit) || 50,
    });
    res.json({ success: true, leads });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Replies list endpoint (for frontend)
const HIDDEN_CLASSIFICATIONS = ['bounce', 'ooo'];
app.get('/api/replies', async (req, res) => {
  try {
    const { getRepliesPage } = require('./services/db');
    const { classification, limit, show_handled, source, ulinc_status } = req.query;
    const want = parseInt(limit) || 100;
    // Every filter below runs in JS, AFTER Firestore has already applied the
    // limit — so fetching only `want` rows silently truncates the queue: the
    // newest N replies are mostly handled or the wrong source, and genuinely
    // pending older ones fall off the end and can never be seen or worked.
    // Over-fetch so the filters have the full set to work with, then slice.
    const filtering = source || ulinc_status || show_handled !== 'true';
    let replies = await getRepliesPage({
      classification: classification || undefined,
      limit: filtering ? Math.min(Math.max(want * 8, 800), 3000) : want,
    });
    // Filter by source. Recognize: ulinc, heyreach, linkedin (= ulinc+heyreach), email (= instantly).
    if (source === 'ulinc') {
      replies = replies.filter(r => r.source === 'ulinc');
    } else if (source === 'heyreach') {
      replies = replies.filter(r => r.source === 'heyreach');
    } else if (source === 'linkedin') {
      replies = replies.filter(r => r.source === 'ulinc' || r.source === 'heyreach');
    } else if (source === 'email' || source === 'instantly') {
      replies = replies.filter(r => r.source === 'instantly');
    }
    // Filter by Ulinc status
    if (ulinc_status) {
      replies = replies.filter(r => r.ulinc_status === ulinc_status);
    }
    // Filter out noise classifications unless explicitly requested or show_handled is on
    if (!classification && show_handled !== 'true') {
      replies = replies.filter(r => !HIDDEN_CLASSIFICATIONS.includes(r.classification));
    }
    // Default to unhandled only unless show_handled=true
    if (show_handled !== 'true') {
      replies = replies.filter(r => !r.handled);
    }
    // Sort by message_date (actual Ulinc timestamp) falling back to created_at, newest first
    replies.sort((a, b) => {
      const da = a.message_date?._seconds ? a.message_date._seconds * 1000 : (a.message_date ? new Date(a.message_date).getTime() : 0);
      const db = b.message_date?._seconds ? b.message_date._seconds * 1000 : (b.message_date ? new Date(b.message_date).getTime() : 0);
      const ca = a.created_at?._seconds ? a.created_at._seconds * 1000 : (a.created_at ? new Date(a.created_at).getTime() : 0);
      const cb = b.created_at?._seconds ? b.created_at._seconds * 1000 : (b.created_at ? new Date(b.created_at).getTime() : 0);
      return (db || cb) - (da || ca);
    });
    // ICP verdict is computed per request rather than stored, so tightening a
    // rule takes effect immediately instead of needing every card re-backfilled.
    const { icpCheck } = require('./lib/icpCheck');
    const page = replies.slice(0, parseInt(limit) || 50).map(r => ({
      ...r,
      icp: icpCheck({ headline: r.headline, company: r.company_name }),
    }));
    res.json({ success: true, replies: page });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get conversation history for a Ulinc contact (pulls from Ulinc API, falls back to Firestore)
app.get('/api/ulinc/conversation/:contactId', async (req, res) => {
  try {
    const { getConversation } = require('./services/ulinc');
    const contactId = parseInt(req.params.contactId) || req.params.contactId;

    // Try Ulinc's Complete Conversation API first
    const ulincData = await getConversation(contactId);
    if (ulincData) {
      // Ulinc returns messages with: message, created_at, method, is_incoming, attachments
      const messages = Array.isArray(ulincData) ? ulincData : (ulincData.messages || ulincData.data || []);
      return res.json({
        success: true,
        source: 'ulinc',
        messages: messages.map(m => ({
          message: m.message || m.text || '',
          created_at: m.created_at || m.time || null,
          is_incoming: m.is_incoming ?? true,
          method: m.method || 'linkedin',
        })),
      });
    }

    // Fallback: pull from our Firestore
    const { replies } = require('./services/db');
    const snap = await replies
      .where('ulinc_contact_id', '==', contactId)
      .orderBy('created_at', 'asc')
      .limit(20)
      .get();
    const messages = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    res.json({ success: true, source: 'firestore', messages });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Ulinc "Send to webhook" receiver — processes contact data pushed from Ulinc
app.post('/api/ulinc/webhook', async (req, res) => {
  try {
    const data = req.body;
    console.log('[ulinc-webhook] Received push:', JSON.stringify(data).substring(0, 500));

    const { claudeJSON } = require('./services/claude');
    const { replies, addReply, addLog, getLeadByEmail, updateLead } = require('./services/db');
    const { syncLead } = require('./services/hubspot');
    const { notifyNewReply } = require('./services/slack');
    const { getAvailableSlots } = require('./services/calendar');

    // Ulinc can send single contact or array
    const contacts = Array.isArray(data) ? data : [data];
    let processed = 0;

    for (const contact of contacts) {
      const contactName = [contact.first_name, contact.last_name].filter(Boolean).join(' ') || 'Unknown';
      const email = contact.email || contact.li_email || null;
      const company = contact.company || contact.company_name || null;
      const firstName = contact.first_name || null;
      const contactId = contact.id || contact.contact_id || null;

      // Get the latest message from conversations array (Ulinc "Send to webhook" format)
      let messageText = '';
      let messageTime = null;
      const convos = contact.conversations || contact.conversation;
      if (convos && Array.isArray(convos)) {
        // Find the latest incoming message
        const incoming = convos.filter(m => m.type === 'incoming' || m.is_incoming || m.direction === 'incoming');
        if (incoming.length > 0) {
          const latest = incoming[incoming.length - 1];
          // Ulinc sends message text as base64 in text_base64 field
          if (latest.text_base64) {
            messageText = Buffer.from(latest.text_base64, 'base64').toString('utf-8').trim();
          } else {
            messageText = latest.text || latest.message || latest.body || '';
          }
          // Capture the actual message timestamp
          // Ulinc timestamps are 1 year behind — fix by adding 1 year
          if (latest.time) {
            messageTime = new Date(latest.time);
            messageTime.setFullYear(messageTime.getFullYear() + 1);
          }
        }
      }
      // Fallback to message field
      if (!messageText) {
        messageText = contact.message || contact.last_message || contact.reply_text || '';
      }

      if (!messageText.trim()) {
        // Skip contacts with no actual message — only process real replies
        continue;
      }

      console.log(`[ulinc-webhook] Processing ${contactName}: ${messageText.substring(0, 80)}...`);

      // Dedup: skip if we already have a reply with the same contact_id + same message text
      if (contactId) {
        const dupCheck = await replies.where('ulinc_contact_id', '==', String(contactId)).get();
        const existing = dupCheck.docs.find(d => d.data().reply_text === messageText);
        if (existing) {
          console.log(`[ulinc-webhook] Skipping duplicate for ${contactName} (contact ${contactId})`);
          continue;
        }
      }

      const lead = email ? await getLeadByEmail(email) : null;
      let slots = null;
      try { slots = await getAvailableSlots(); } catch (e) {}

      // Classify with the shared SOP v2 classifier — the same brain the HeyReach
      // webhook and the Instantly email webhook use. Previously this pulled
      // cron/ulinc-poll's own copy of the prompt, which still ran the retired
      // March playbook (LinkedIn calendar link, flat follow-up sequence).
      const { classifyReply } = require('./services/replyClassifier');
      const classification = await classifyReply({
        channel: 'linkedin',
        email,
        company,
        replyText: messageText,
        firstName,
        slots,
      });

      const replyId = await addReply({
        lead_id: lead?.id || null,
        email: email || `linkedin:${contactId}`,
        reply_text: messageText, source: 'ulinc',
        ulinc_contact_id: contactId, contact_name: contactName,
        linkedin_url: contact.li_url || contact.linkedin || null,
        message_date: messageTime || new Date(),
        ...classification, handled: false,
      });

      const cls = classification.classification;
      if (lead) {
        if (cls === 'not_interested') await updateLead(lead.id, { status: 'dead', last_reply: cls });
        else if (cls !== 'ooo') await updateLead(lead.id, { status: 'replied', last_reply: cls });
        try { await syncLead({ ...lead, last_reply: cls }); } catch (e) {}
      }

      if (cls !== 'ooo' && cls !== 'not_interested') {
        await notifyNewReply({
          email: `${contactName} (LinkedIn${email ? ` / ${email}` : ''})`,
          company: company || lead?.company_name,
          classification: cls, sentiment: classification.sentiment,
          summary: `[LinkedIn] ${classification.summary}`,
          draftResponse: classification.draft_response, pastReplies: [],
        });
      }

      await addLog('ulinc_webhook', { contact_id: contactId, name: contactName, classification: cls });
      console.log(`[ulinc-webhook] ${contactName} → ${cls} (${classification.sentiment})`);
      processed++;
    }

    res.json({ success: true, processed });
  } catch (e) {
    console.error('[ulinc-webhook] Error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Send an email reply via Instantly
app.post('/api/instantly/send', async (req, res) => {
  try {
    const { replyToEmail } = require('./services/instantly');
    const { addLog } = require('./services/db');
    const { email_uuid, eaccount, message, reply_id } = req.body;
    if (!email_uuid || !eaccount || !message) {
      return res.status(400).json({ error: 'email_uuid, eaccount, and message required' });
    }

    const result = await replyToEmail(email_uuid, eaccount, message);

    // Mark the reply as handled
    if (reply_id) {
      const { replies } = require('./services/db');
      await replies.doc(reply_id).update({ handled: true, handled_at: new Date(), sent_response: message });
    }

    await addLog('instantly_send', { email_uuid, message_length: message.length });
    console.log(`[instantly] Sent reply to thread ${email_uuid}`);
    res.json({ success: true, result });
  } catch (e) {
    console.error('[instantly] Send failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Send a LinkedIn reply via Ulinc
app.post('/api/ulinc/send', async (req, res) => {
  try {
    const { sendMessage } = require('./services/ulinc');
    const { addLog } = require('./services/db');
    const { contact_id, message, reply_id } = req.body;
    if (!contact_id || !message) return res.status(400).json({ error: 'contact_id and message required' });

    const result = await sendMessage(contact_id, message);

    // Store what was sent but do NOT auto-mark as handled — let user click Done
    if (reply_id) {
      const { replies } = require('./services/db');
      await replies.doc(reply_id).update({ sent_response: message, sent_at: new Date() });
    }

    await addLog('ulinc_send', { contact_id, message_length: message.length });
    console.log(`[ulinc] Sent reply to contact ${contact_id}`);
    res.json({ success: true, result });
  } catch (e) {
    console.error('[ulinc] Send failed:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Mark a reply as handled
app.patch('/api/replies/:id/handled', async (req, res) => {
  try {
    const { replies } = require('./services/db');
    await replies.doc(req.params.id).update({ handled: true, handled_at: new Date() });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Set Ulinc status on a reply (talking, replied, no_interest, later, old_connect)
app.patch('/api/replies/:id/ulinc-status', async (req, res) => {
  try {
    const { replies } = require('./services/db');
    const { ulinc_status } = req.body;
    const valid = ['talking', 'replied', 'meeting_booked', 'no_interest', 'later', 'old_connect'];
    if (!valid.includes(ulinc_status)) return res.status(400).json({ error: `Invalid status. Must be one of: ${valid.join(', ')}` });
    await replies.doc(req.params.id).update({ ulinc_status, ulinc_status_at: new Date() });
    res.json({ success: true, ulinc_status });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Update reply tracking fields (had_meeting, sent_proposal, follow_up_date, notes)
app.patch('/api/replies/:id', async (req, res) => {
  try {
    const { replies } = require('./services/db');
    const allowed = ['had_meeting', 'sent_proposal', 'second_call_booked', 'closed_deal', 'follow_up_date', 'notes', 'meeting_date', 'proposal_date', 'second_call_date', 'closed_date'];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    updates.updated_at = new Date();
    await replies.doc(req.params.id).update(updates);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get conversation thread for a specific email address
app.get('/api/replies/thread/:email', async (req, res) => {
  try {
    const { replies } = require('./services/db');
    const email = req.params.email.toLowerCase();
    // Try lowercase match first, fall back to original case
    let snap = await replies.where('email', '==', email).get();
    if (snap.empty) {
      snap = await replies.where('email', '==', req.params.email).get();
    }
    const thread = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    // Sort client-side to avoid needing composite index
    thread.sort((a, b) => {
      const tA = a.created_at?._seconds || (a.created_at ? new Date(a.created_at).getTime() / 1000 : 0);
      const tB = b.created_at?._seconds || (b.created_at ? new Date(b.created_at).getTime() / 1000 : 0);
      return tA - tB;
    });
    res.json({ success: true, thread });
  } catch (e) {
    console.error('[thread] Error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Instantly replied leads + subsequence data
app.get('/api/instantly/leads', async (req, res) => {
  try {
    const { getAllRepliedLeads, getCampaigns, getSubsequences, getSubsequenceEntries } = require('./services/instantly');

    // Get all replied leads
    const repliedLeads = await getAllRepliedLeads();

    // Get all campaigns + subsequences with enrolled leads
    const campaignsRes = await getCampaigns();
    const campList = campaignsRes?.items || [];
    const subsequenceData = [];
    for (const c of campList) {
      const subs = await getSubsequences(c.id);
      for (const sub of subs) {
        const entries = await getSubsequenceEntries(sub.id);
        if (entries.length > 0) {
          subsequenceData.push({
            campaign_name: c.name,
            campaign_id: c.id,
            subsequence_name: sub.name,
            subsequence_id: sub.id,
            leads: entries,
          });
        }
      }
    }

    res.json({ success: true, repliedLeads, subsequenceData });
  } catch (e) {
    console.error('[instantly/leads] Error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Get subsequences for a campaign
app.get('/api/instantly/subsequences', async (req, res) => {
  try {
    const { getSubsequences, getCampaigns } = require('./services/instantly');
    const { campaign_id } = req.query;
    if (campaign_id) {
      const subs = await getSubsequences(campaign_id);
      return res.json({ success: true, subsequences: subs });
    }
    // Get subsequences for all campaigns
    const campaigns = await getCampaigns();
    const campList = campaigns?.items || campaigns?.campaigns || (Array.isArray(campaigns) ? campaigns : []);
    const allSubs = {};
    for (const c of campList) {
      const id = c.id || c.campaign_id;
      const subs = await getSubsequences(id);
      if (subs.length > 0) allSubs[c.name || id] = { campaign_id: id, subsequences: subs };
    }
    res.json({ success: true, campaigns: allSubs });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Add lead to a subsequence
app.post('/api/instantly/subsequence/add', async (req, res) => {
  try {
    const { addLeadToSubsequence } = require('./services/instantly');
    const { email, subsequence_id, campaign_id } = req.body;
    if (!email || !subsequence_id) return res.status(400).json({ error: 'email and subsequence_id required' });
    const result = await addLeadToSubsequence(email, subsequence_id, campaign_id);
    res.json({ success: true, result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Manual trigger endpoints
app.post('/api/trigger/cleanup', async (req, res) => {
  try {
    const { runCleanup } = require('./cron/cleanup');
    await runCleanup();
    res.json({ success: true, message: 'Cleanup complete' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/trigger/dashboard', async (req, res) => {
  try {
    const { runDashboard } = require('./cron/dashboard');
    const report = await runDashboard();
    res.json({ success: true, report });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/trigger/daily-metrics', async (req, res) => {
  try {
    const { runDailyMetrics } = require('./cron/daily-metrics');
    const snapshot = await runDailyMetrics();
    res.json({ success: true, snapshot });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GTM reminders on demand — nudges due + interested-not-booked (?send=false to preview)
app.post('/api/trigger/reminders', async (req, res) => {
  try {
    const { runReminders } = require('./cron/reminders');
    const r = await runReminders({ send: req.query.send !== 'false' });
    res.json({ success: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Pre-call briefs on demand — ?send=false to preview without emailing
app.post('/api/trigger/precall-brief', async (req, res) => {
  try {
    const { runPrecallBrief } = require('./cron/precall-brief');
    const r = await runPrecallBrief({ send: req.query.send !== 'false' });
    res.json({ success: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Fireflies poll on demand — pull new transcripts + auto-draft follow-ups
app.post('/api/trigger/fireflies-poll', async (req, res) => {
  try {
    const { pollFireflies } = require('./cron/fireflies-poll');
    const r = await pollFireflies();
    res.json({ success: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// RingCentral poll on demand — send new recorded calls to Fireflies
app.post('/api/trigger/ringcentral-poll', async (req, res) => {
  try {
    const { pollRingCentral } = require('./cron/ringcentral-poll');
    const r = await pollRingCentral();
    res.json({ success: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// RingCentral setup check — proves the JWT works and shows recent recorded calls
app.get('/api/ringcentral/status', async (req, res) => {
  try {
    const rc = require('./services/ringcentral');
    if (!rc.isConfigured()) return res.json({ configured: false, missing: ['RINGCENTRAL_CLIENT_ID', 'RINGCENTRAL_CLIENT_SECRET', 'RINGCENTRAL_JWT'].filter(k => !process.env[k]) });
    const me = await rc.whoAmI();
    const calls = await rc.getRecordedCalls(new Date(Date.now() - 7 * 864e5).toISOString());
    res.json({
      configured: true,
      extension: me,
      recorded_calls_last_7_days: calls.length,
      latest: calls.slice(0, 5).map(c => ({ start: c.startTime, direction: c.direction, duration: c.duration, from: c.from?.phoneNumber, to: c.to?.phoneNumber })),
    });
  } catch (e) {
    res.status(500).json({ configured: true, error: e.message });
  }
});

// Morning GTM Brief — fire to Slack on demand
app.post('/api/trigger/brief', async (req, res) => {
  try {
    const { runBrief } = require('./cron/brief');
    const r = await runBrief({ send: true });
    res.json({ success: true, boardCount: r.boardCount });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Preview the brief WITHOUT sending to Slack (safe to spam while testing)
app.get('/api/trigger/brief/preview', async (req, res) => {
  try {
    const { runBrief } = require('./cron/brief');
    const r = await runBrief({ send: false });
    res.json({ success: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Command dashboard data — structured board + funnel for the frontend
app.get('/api/command', async (req, res) => {
  try {
    const { gatherData } = require('./cron/brief');
    res.json(await gatherData());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Weekly Insights — LLM "what I'm noticing" + self-updating ICP (manual trigger)
app.post('/api/trigger/insights', async (req, res) => {
  try {
    const { runInsights } = require('./cron/insights');
    const r = await runInsights({ send: true });
    res.json({ success: true, date: r.date, noticing: r.noticing, icp: r.icp });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Latest insights for the Command tab
app.get('/api/insights', async (req, res) => {
  try {
    const { db } = require('./services/db');
    const snap = await db.collection('insights').orderBy('created_at', 'desc').limit(1).get();
    res.json({ success: true, insights: snap.empty ? null : snap.docs[0].data() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Brains (Claude auth) status for the Command status dot
app.get('/api/brains', async (req, res) => {
  try {
    const { db } = require('./services/db');
    const doc = await db.collection('system').doc('brains').get();
    res.json({ success: true, status: doc.exists ? doc.data() : null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/trigger/healthcheck', async (req, res) => {
  try {
    const { checkBrains } = require('./cron/healthcheck');
    const status = await checkBrains();
    res.json({ success: true, status });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Sync the LinkedIn queue against live HeyReach chatrooms (clear answered, refresh stale)
app.post('/api/trigger/queue-sync', async (req, res) => {
  try {
    const { syncQueue } = require('./cron/queueSync');
    const limit = parseInt(req.query.limit) || 60;
    const r = await syncQueue({ limit });
    res.json({ success: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Re-run the v3 classifier over unhandled replies (upgrade old drafts / fix 'other' backlog)
app.post('/api/trigger/reclassify', async (req, res) => {
  try {
    const { reclassifyBacklog } = require('./cron/reclassify');
    const limit = parseInt(req.query.limit) || 25;
    const r = await reclassifyBacklog({ limit });
    res.json({ success: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Daily metrics history (last N days)
app.get('/api/dashboard/daily-metrics', async (req, res) => {
  try {
    const { dailyMetrics } = require('./cron/daily-metrics');
    const days = parseInt(req.query.days) || 30;
    const snap = await dailyMetrics.orderBy('date', 'desc').limit(days).get();
    const metrics = snap.docs.map(d => d.data());
    res.json({ success: true, metrics });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Ulinc LinkedIn message poller (every 60 seconds)
if (process.env.ULINC_NEW_MESSAGE_URL) {
  const { processUlincMessages } = require('./cron/ulinc-poll');
  setInterval(async () => {
    try { await processUlincMessages(); } catch (e) {
      console.error('[ulinc-poll] Error:', e.message);
    }
  }, 60000);
  // Run once on startup after a short delay
  setTimeout(() => processUlincMessages().catch(e => console.error('[ulinc-poll] Startup error:', e.message)), 5000);
  console.log('   Ulinc: Polling every 60s');
}

// Cron Jobs
// Every schedule sets recoverMissedExecutions. node-cron 3 checks the clock with a
// 1s timer, and when other work delays that check past the due second the run is
// dropped with no log and no error (the 7am pre-call brief on 8/17 and 10/21, when
// the 6am CT brains check fired in the same second). With the flag it runs late instead.
// Weekly cleanup: Sunday 11pm EST
cron.schedule('0 23 * * 0', async () => {
  console.log('[cron] Running weekly cleanup...');
  const { runCleanup } = require('./cron/cleanup');
  await runCleanup();
}, { timezone: 'America/New_York', recoverMissedExecutions: true });

// Weekly dashboard: Monday 8am EST
cron.schedule('0 8 * * 1', async () => {
  console.log('[cron] Running weekly dashboard...');
  const { runDashboard } = require('./cron/dashboard');
  await runDashboard();
}, { timezone: 'America/New_York', recoverMissedExecutions: true });

// Daily metrics snapshot: Every day 11:59pm EST
cron.schedule('59 23 * * *', async () => {
  console.log('[cron] Running daily metrics snapshot...');
  const { runDailyMetrics } = require('./cron/daily-metrics');
  await runDailyMetrics();
}, { timezone: 'America/New_York', recoverMissedExecutions: true });

// Morning GTM Brief: every day 7am CT
cron.schedule('0 7 * * *', async () => {
  console.log('[cron] Running morning brief...');
  const { runBrief } = require('./cron/brief');
  await runBrief({ send: true });
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// Weekly GTM Insights: Monday 7:30am CT
cron.schedule('30 7 * * 1', async () => {
  console.log('[cron] Running weekly insights...');
  const { runInsights } = require('./cron/insights');
  await runInsights({ send: true });
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// Brains health check: every 6 hours
cron.schedule('0 */6 * * *', async () => {
  console.log('[cron] Brains health check...');
  const { checkBrains } = require('./cron/healthcheck');
  await checkBrains();
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// Pre-call briefs: every morning 7am ET — research today's booked prospects
// (site scrape + news + ICP fit + objections + case study) and email the
// brief to Vincent + McKenna.
cron.schedule('0 7 * * *', async () => {
  console.log('[cron] Running pre-call briefs...');
  try {
    const { runPrecallBrief } = require('./cron/precall-brief');
    await runPrecallBrief({ send: true });
  } catch (e) {
    console.error('[cron] Pre-call brief error:', e.message);
  }
}, { timezone: 'America/New_York', recoverMissedExecutions: true });

// Pre-call brief catch-up: every 30 min, 7:20am–5pm ET. Two jobs in one —
// (1) on 2026-08-17 the 7am tick above never fired (no log line, no error) and
// four prospect calls went unbriefed, so a single daily tick can't be trusted
// on its own; (2) calls booked after 7am now get a brief on the next pass.
// The Firestore ledger in precall-brief.js makes re-runs cheap: already-briefed
// events are skipped, so a pass with nothing new does one calendar read.
cron.schedule('20,50 7-16 * * *', async () => {
  try {
    const { runPrecallBrief } = require('./cron/precall-brief');
    const r = await runPrecallBrief({ send: true });
    if (r.calls) console.log(`[cron] Pre-call catch-up briefed ${r.calls} call(s)`);
  } catch (e) {
    console.error('[cron] Pre-call catch-up error:', e.message);
  }
}, { timezone: 'America/New_York', recoverMissedExecutions: true });

// GTM reminders: every morning 8am ET — follow-ups gone quiet (with
// suggested nudge text) + interested repliers who never booked.
cron.schedule('0 8 * * *', async () => {
  console.log('[cron] Running GTM reminders...');
  try {
    const { runReminders } = require('./cron/reminders');
    // REMINDERS_EMAIL=off: the Telegram digest (cron/feed.js) carries these instead.
    if (process.env.REMINDERS_EMAIL === 'off') console.log('[reminders] Email off; Telegram digest covers it');
    else await runReminders({ send: true });
  } catch (e) {
    console.error('[cron] Reminders error:', e.message);
  }
}, { timezone: 'America/New_York', recoverMissedExecutions: true });

// Snoozed LinkedIn replies: 8am ET daily, any that are due come back to Reply
// Bot as fresh cards with a new draft (services/replyApprovals.js).
cron.schedule('0 8 * * *', async () => {
  try {
    await require('./services/replyApprovals').reviveDue();
  } catch (e) {
    console.error('[cron] Reply snooze error:', e.message);
  }
}, { timezone: 'America/New_York', recoverMissedExecutions: true });

// Fireflies poll: every 15 min — webhook safety net. Stores new call
// transcripts, matches contacts, auto-drafts follow-up emails.
cron.schedule('*/15 * * * *', async () => {
  try {
    const { pollFireflies } = require('./cron/fireflies-poll');
    await pollFireflies();
  } catch (e) {
    console.error('[cron] Fireflies poll error:', e.message);
  }
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// RingCentral poll: every 10 min — new recorded phone calls go to Fireflies
// for transcription, then flow through the Fireflies poll above.
cron.schedule('*/10 * * * *', async () => {
  try {
    const { pollRingCentral } = require('./cron/ringcentral-poll');
    await pollRingCentral();
  } catch (e) {
    console.error('[cron] RingCentral poll error:', e.message);
  }
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// No-show watch (Vincent, 11/30): 30+ min after a booked prospect call, no Meet recording with them and no
// RingCentral call → GHL appointment set to noshow, which fires GHL's rebook email + call task. NOSHOW_WATCH=off stops it.
cron.schedule('5,15,25,35,45,55 * * * *', async () => {
  try {
    const { runNoShowWatch } = require('./cron/noshow-watch');
    const r = await runNoShowWatch();
    const n = (r.results || []).filter(x => x.verdict === 'noshow').length;
    if (n) console.log(`[cron] no-show watch: ${n} no-show(s)`);
  } catch (e) {
    console.error('[cron] no-show watch error:', e.message);
  }
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// Ad lead cadence: every 10 min — replies (IMAP + RingCentral texts), due
// steps (Telegram approval cards unless CADENCE_MODE=live), sheet write-back.
cron.schedule('*/10 * * * *', async () => {
  try {
    const { runCadence } = require('./cron/cadence');
    await runCadence();
  } catch (e) {
    console.error('[cron] cadence error:', e.message);
  }
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// Daily auto-send checker (Vincent, 11/23): looks back 24h at the live cadence
// and pending replies; messages Vincent in Reply Bot only when something's off.
cron.schedule('0 8 * * *', async () => {
  try {
    const r = await require('./cron/autoSendCheck').run();
    console.log('[cron] auto-send check:', JSON.stringify({ sent: r.sent, issues: (r.issues || []).length, skipped: r.skipped }));
  } catch (e) {
    console.error('[cron] auto-send check error:', e.message);
  }
}, { timezone: 'America/Chicago' });

// Held draft alert (Vincent, 12/20): every day 8:05am, weekends and the Dec 24 to Jan 1 closure
// too, Reply Bot lists drafts held for him that have sat unsent 12+ hours.
cron.schedule('5 8 * * *', async () => {
  try {
    const r = await require('./cron/heldDraftAlert').run();
    console.log('[cron] held draft alert:', JSON.stringify({ held: r.held, waiting: r.waiting, skipped: r.skipped }));
  } catch (e) {
    console.error('[cron] held draft alert error:', e.message);
  }
}, { timezone: 'America/Chicago' });

// Reply follow-up auto-enroll: every 5 min, look for our sent answer to each
// replied lead and decide its Instantly subsequence. Does nothing unless
// SUBSEQ_AUTO_ENROLL is shadow or live (services/subseqEnroll.js).
cron.schedule('2-59/5 * * * *', async () => {
  try {
    const { checkPending } = require('./services/subseqEnroll');
    const r = await checkPending();
    if (r.checked) console.log('[cron] subseq auto-enroll:', JSON.stringify({ mode: r.mode, results: r.results.map(x => `${x.email}:${x.outcome}`) }));
  } catch (e) {
    console.error('[cron] subseq auto-enroll error:', e.message);
  }
}, { timezone: 'America/Chicago' });

// Ad lead cadence dispatcher: every minute, approved cards only, so Email 1's
// random 2 to 4 minute gaps land on time.
cron.schedule('* * * * *', async () => {
  try {
    const { runDispatcher } = require('./cron/cadence');
    await runDispatcher();
  } catch (e) {
    console.error('[cron] cadence dispatcher error:', e.message);
  }
}, { timezone: 'America/Chicago' });

// New Lead intake: every minute, "New Lead" emails become sheet rows and tagged
// ad leads with their first card queued (services/leadIntake.js).
cron.schedule('* * * * *', async () => {
  try {
    const { runIntake } = require('./cron/cadence');
    await runIntake();
  } catch (e) {
    console.error('[cron] New Lead intake error:', e.message);
  }
}, { timezone: 'America/Chicago' });

// Tap to call (services/callList.js): who still needs a call, weekdays 9:30am and 3pm CT.
for (const at of ['30 9 * * 1-5', '0 15 * * 1-5']) {
  cron.schedule(at, async () => {
    try {
      const r = await require('./services/callList').sendList();
      console.log('[cron] call list:', JSON.stringify({ due: r.due, listed: (r.names || []).length, skipped: r.skipped }));
    } catch (e) {
      console.error('[cron] call list error:', e.message);
    }
  }, { timezone: 'America/Chicago' });
}

// After hours leads: the call reminder, as soon as it's OK to call each one (12/15).
cron.schedule('0,30 8-12 * * 1-5', async () => {
  try {
    const r = await require('./services/callList').remindTasks();
    if ((r.due || []).length) console.log('[cron] after hours call reminder:', r.due.length);
  } catch (e) {
    console.error('[cron] after hours call reminder error:', e.message);
  }
}, { timezone: 'America/Chicago' });

// Calls nobody answered go on the lead and in GHL, every 10 minutes.
cron.schedule('8,18,28,38,48,58 * * * *', async () => {
  try {
    const r = await require('./services/callList').logTries();
    if (r.logged && r.logged.length) console.log('[cron] calls logged:', r.logged.join(', '));
  } catch (e) {
    console.error('[cron] call log error:', e.message);
  }
  // After the calls are logged: make and close the after hours call tasks.
  await require('./services/callList').syncTasks()
    .then(r => { if (r.made || r.reused || r.closed) console.log('[cron] call tasks:', JSON.stringify(r)); })
    .catch(e => console.error('[cron] call task error:', e.message));
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// Daily sales report to Reply Bot, weekdays 5:15pm CT (services/dailyReport.js).
cron.schedule('15 17 * * 1-5', async () => {
  try {
    const r = await require('./services/dailyReport').run();
    console.log('[cron] daily report:', r.skipped || `sent${r.down.length ? `, couldn't read ${r.down.join(', ')}` : ''}`);
  } catch (e) {
    console.error('[cron] daily report error:', e.message);
  }
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// Stripe payment leads: every 10 min (offset from the :00 jobs), known texting
// codes get assigned to Vincent, renamed and closed Won; unknown codes get one
// Telegram ping (services/stripeLeads.js).
cron.schedule('5-59/10 * * * *', async () => {
  try {
    const r = await require('./services/stripeLeads').run();
    if (r.cleaned?.length || r.pinged?.length || r.errors?.length) console.log('[stripe-leads]', JSON.stringify(r));
  } catch (e) {
    console.error('[cron] Stripe leads error:', e.message);
  }
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// LinkedIn queue sync: every 30 min — clear replies already answered in
// HeyReach, refresh stale reply text, sync Interested auto-tags.
cron.schedule('*/30 * * * *', async () => {
  console.log('[cron] LinkedIn queue sync...');
  const { syncQueue } = require('./cron/queueSync');
  await syncQueue();
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// Replies Claude couldn't read (shared Max plan at its 5-hour limit): try
// again every 15 min, then the normal path runs (Vincent, 12/13).
cron.schedule('7,22,37,52 * * * *', async () => {
  try {
    await require('./services/replyRetry').runRetries();
  } catch (e) {
    console.error('[cron] reply retry error:', e.message);
  }
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// A waiting reply card closes once Vincent has had a call with that person
// (Fireflies recorded it): the call covered it (Vincent, 12/13).
cron.schedule('12,42 * * * *', async () => {
  try {
    await require('./services/closeAfterCall').run();
  } catch (e) {
    console.error('[cron] close cards after calls error:', e.message);
  }
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

// Draft backlog: every 10 min, work through replies that have no draft yet.
// Previously reclassify only ran as a tail step inside queueSync, and only when
// that run created or refreshed something — so once the queue was in sync, a
// card sitting there with no draft would never get one. Each classification is
// a ~2 min Claude call, so this grinds through in small batches rather than
// blocking anything.
cron.schedule('*/10 * * * *', async () => {
  try {
    const { reclassifyBacklog } = require('./cron/reclassify');
    const r = await reclassifyBacklog({ limit: 4, incremental: true });
    // Log every run, even an empty one: jobs-check reads this line to tell quiet from stopped.
    console.log('[cron] draft backlog:', JSON.stringify(r));
  } catch (e) {
    console.error('[cron] draft backlog error:', e.message);
  }
}, { timezone: 'America/Chicago', recoverMissedExecutions: true });

/**
 * POST /api/heyreach/queue-sync
 * Run the LinkedIn queue sync on demand instead of waiting for the half-hourly
 * cron. Exists mainly for the backfill case: the routine run only creates cards
 * for threads newer than CREATE_WINDOW_DAYS, so anything missed for longer than
 * that needs an explicit wider pass.
 *   { dry_run: true }              — report what would change, write nothing
 *   { create_window_days: 365 }    — widen the backfill for this run only
 */
app.post('/api/heyreach/queue-sync', async (req, res) => {
  try {
    const { syncQueue } = require('./cron/queueSync');
    const result = await syncQueue({
      createWindowDays: req.body?.create_window_days,
      dryRun: req.body?.dry_run === true,
    });
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[queue-sync] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Auto-deploy: pull + rebuild backend + rebuild frontend + firebase deploy
// Triggered by GitHub webhook or manual POST
app.post('/api/deploy', async (req, res) => {
  console.log('[deploy] Triggered — running full deploy...');
  res.json({ success: true, message: 'Deploy started' });
  const { exec } = require('child_process');
  exec('/root/story-group-gtm/deploy.sh 2>&1', { timeout: 300000 }, (err, stdout, stderr) => {
    if (err) console.error('[deploy] Failed:', err.message);
    else console.log('[deploy] Complete:\n' + stdout.slice(-500));
  });
});

// Start
app.listen(PORT, () => {
  console.log(`\n🚀 Story Group GTM Engine running on port ${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/api/health`);
  console.log(`   Ingest: POST http://localhost:${PORT}/api/ingest`);
  console.log(`   Enrich: POST http://localhost:${PORT}/api/enrich`);
  console.log(`   Reply:  POST http://localhost:${PORT}/api/reply`);
  console.log(`   Scraper: POST http://localhost:${PORT}/api/scraper`);
  console.log(`   Scrapers: http://localhost:${PORT}/api/scrapers`);
  console.log(`   Ulinc: ${process.env.ULINC_NEW_MESSAGE_URL ? 'Active (polling)' : 'Not configured'}`);
  console.log(`\n   Cron: Cleanup Sun 11pm EST, Dashboard Mon 8am EST\n`);
  // Reply Bot answers what Vincent types in its chat.
  require('./services/replyBotChat').start();
});
