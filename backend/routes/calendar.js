const express = require('express');
const axios = require('axios');
const { google } = require('googleapis');
const router = express.Router();

const SCOPES = ['https://www.googleapis.com/auth/calendar.readonly'];

// Meeting classification lives in lib/meetings.js so the nightly metrics
// snapshot and this route can never disagree about what counts as a meeting.
const {
  classifyEvent, pickProspectFromAttendees, summarizeMeetings,
  INTERNAL_DOMAINS, GENERIC_LOCAL_PARTS,
} = require('../lib/meetings');

let _calendarClient = null;
function getCalendar() {
  if (_calendarClient) return _calendarClient;
  const auth = new google.auth.GoogleAuth({ scopes: SCOPES });
  _calendarClient = google.calendar({ version: 'v3', auth });
  return _calendarClient;
}


/**
 * Cross-reference a batch of prospect emails against Instantly leads in one call.
 * `contacts` in Instantly v2 takes an array of exact-match emails (search only
 * matches names/companies). Returns Map<lowercase-email, {campaignId}>.
 * Errors swallowed — attribution is best-effort.
 */
async function batchLookupInstantlyLeads(emails) {
  const out = new Map();
  const list = (emails || []).filter(Boolean);
  if (!list.length || !process.env.INSTANTLY_API_KEY) return out;
  try {
    const r = await axios.post('https://api.instantly.ai/api/v2/leads/list', {
      contacts: list,
      limit: Math.max(list.length * 2, 100)
    }, {
      headers: {
        'Authorization': `Bearer ${process.env.INSTANTLY_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 8000
    });
    const items = r.data?.items || (Array.isArray(r.data) ? r.data : []);
    for (const lead of items) {
      if (!lead.email) continue;
      out.set(lead.email.toLowerCase(), {
        campaignId: lead.campaign || lead.campaign_id || null
      });
    }
  } catch (e) { /* swallow */ }
  return out;
}

/**
 * Everyone who has replied to a HeyReach campaign and has an email on file.
 * Map<lowercase-email, {campaignName, accountName, at}>.
 * A full scan is 100+ calls (HeyReach caps a page at 100 leads), so it runs a few
 * campaigns at a time and is kept for an hour. Replies only: being on a LinkedIn
 * list is not proof the meeting came from LinkedIn.
 */
const HR_REPLIERS_TTL = 60 * 60 * 1000;
let _hrRepliers = null;   // { at, map }
let _hrLoading = null;
function heyreachRepliers() {
  if (_hrRepliers && Date.now() - _hrRepliers.at < HR_REPLIERS_TTL) return Promise.resolve(_hrRepliers.map);
  if (!_hrLoading) _hrLoading = loadHeyreachRepliers().finally(() => { _hrLoading = null; });
  return _hrLoading;
}
async function loadHeyreachRepliers() {
  const HR = 'https://api.heyreach.io/api/public';
  const opts = { headers: { 'X-API-KEY': process.env.HEYREACH_API_KEY, 'Content-Type': 'application/json' }, timeout: 15000 };
  const post = async (path, body) => {
    try { return (await axios.post(HR + path, body, opts)).data; }
    catch (e) { await new Promise(r => setTimeout(r, 2000)); return (await axios.post(HR + path, body, opts)).data; }
  };
  const map = new Map();
  const queue = [...((await post('/campaign/GetAll', { offset: 0, limit: 100 })).items || [])];
  let failed = 0;
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      try {
        for (let offset = 0; offset < 20000; offset += 100) {
          const items = (await post('/campaign/GetLeadsFromCampaign', { campaignId: c.id, offset, limit: 100 })).items || [];
          for (const l of items) {
            if (l.leadMessageStatus !== 'MessageReply') continue;
            const p = l.linkedInUserProfile || {};
            const at = l.lastActionTime || '';
            for (const raw of [p.emailAddress, p.enrichedEmailAddress, p.customEmailAddress]) {
              const email = (raw || '').trim().toLowerCase();
              if (!email || (map.has(email) && map.get(email).at >= at)) continue;
              map.set(email, { campaignName: c.name || ('Campaign ' + c.id), accountName: l.linkedInSenderFullName || '', at });
            }
          }
          if (items.length < 100) break;
        }
      } catch (e) {
        failed++;
        console.warn('[calendar] HeyReach lead lookup failed for campaign', c.id, '-', e.message);
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  if (!failed) _hrRepliers = { at: Date.now(), map };   // a partial scan is used once, never kept
  return map;
}

/**
 * Cross-reference a batch of prospect emails against people who replied on LinkedIn.
 * Only leads with an email in HeyReach can match. Best-effort: a failure is logged
 * and the meeting just has no LinkedIn source.
 */
async function batchLookupHeyreachLeads(emails) {
  const out = new Map();
  const lookup = new Set((emails || []).map(e => (e || '').toLowerCase()).filter(Boolean));
  if (!lookup.size || !process.env.HEYREACH_API_KEY) return out;
  try {
    const repliers = await heyreachRepliers();
    for (const email of lookup) if (repliers.has(email)) out.set(email, repliers.get(email));
  } catch (e) {
    console.warn('[calendar] HeyReach lookup failed:', e.message);
  }
  return out;
}

/**
 * Memoize campaign name lookups so we only hit Instantly once per campaign per request.
 */
let _campaignNameCache = null;
async function getInstantlyCampaignName(campaignId) {
  if (!campaignId || !process.env.INSTANTLY_API_KEY) return null;
  if (_campaignNameCache && _campaignNameCache.has(campaignId)) return _campaignNameCache.get(campaignId);
  if (!_campaignNameCache) _campaignNameCache = new Map();
  try {
    const r = await axios.get(`https://api.instantly.ai/api/v2/campaigns/${campaignId}`, {
      headers: { 'Authorization': `Bearer ${process.env.INSTANTLY_API_KEY}` },
      timeout: 4000
    });
    const name = r.data?.name || r.data?.campaign_name || null;
    _campaignNameCache.set(campaignId, name);
    return name;
  } catch (e) {
    _campaignNameCache.set(campaignId, null);
    return null;
  }
}


/**
 * GET /api/calendar/sync-meetings
 *   ?from=YYYY-MM-DD   defaults to 7 days ago
 *   ?to=YYYY-MM-DD     defaults to today
 *   ?calendarId=...    defaults to GOOGLE_CALENDAR_ID or 'primary'
 *
 * Returns array of meeting objects shaped for the Sales Funnel tab.
 * Each row carries a stable `eventId` so the frontend can dedupe.
 */
router.get('/sync-meetings', async (req, res) => {
  try {
    const calendarId = req.query.calendarId || process.env.GOOGLE_CALENDAR_ID || 'primary';

    const from = req.query.from
      ? new Date(req.query.from + 'T00:00:00Z')
      : (() => { const d = new Date(); d.setDate(d.getDate() - 7); return d; })();
    const to = req.query.to
      ? new Date(req.query.to + 'T23:59:59Z')
      : new Date();

    const cal = getCalendar();
    const events = [];
    let pageToken;
    do {
      const r = await cal.events.list({
        calendarId,
        timeMin: from.toISOString(),
        timeMax: to.toISOString(),
        singleEvents: true,
        orderBy: 'startTime',
        maxResults: 250,
        pageToken
      });
      events.push(...(r.data.items || []));
      pageToken = r.data.nextPageToken;
    } while (pageToken);

    const meetings = [];
    for (const ev of events) {
      if (ev.status === 'cancelled') continue;
      const cls = classifyEvent(ev.summary || '');
      if (!cls) continue;
      const { prospect, email } = pickProspectFromAttendees(ev.attendees || [], cls.company);
      const startISO = (ev.start?.dateTime || ev.start?.date || '').slice(0, 10);
      if (!startISO) continue;

      const isPast = new Date(ev.end?.dateTime || ev.end?.date || ev.start?.dateTime) < new Date();

      meetings.push({
        eventId: ev.id,
        dateBooked: startISO,
        prospect: prospect || cls.company,
        company: cls.company,
        sourceChannel: '',
        sourceAccount: '',
        callType: cls.callType,
        showed: isPast,
        qualified: false,
        secondCall: cls.callType === 'second',
        closed: false,
        retainer: 0,
        prospectEmail: email,
        title: ev.summary,
        htmlLink: ev.htmlLink,
        attendeesCount: (ev.attendees || []).length,
        source: 'calendar-auto'
      });
    }

    // Attribute each meeting to its outbound source by cross-referencing
    // prospect emails against Instantly + Heyreach in parallel.
    _campaignNameCache = new Map();
    const emails = meetings.map(m => (m.prospectEmail || '').toLowerCase()).filter(Boolean);
    const [instMap, hrMap] = await Promise.all([
      batchLookupInstantlyLeads(emails),
      batchLookupHeyreachLeads(emails)
    ]);

    // Resolve Instantly campaign names
    const uniqueInstCampaigns = [...new Set([...instMap.values()].map(v => v.campaignId).filter(Boolean))];
    await Promise.all(uniqueInstCampaigns.map(id => getInstantlyCampaignName(id)));

    for (const m of meetings) {
      if (!m.prospectEmail) continue;
      const key = m.prospectEmail.toLowerCase();
      // Heyreach (LinkedIn) takes precedence over Instantly (Cold Email)
      // — LinkedIn convo typically gets the meeting; Instantly may have
      // touched them earlier but the booking source is the latest channel.
      const hr = hrMap.get(key);
      if (hr) {
        m.sourceChannel = 'LinkedIn';
        m.sourceAccount = 'Heyreach — ' + (hr.campaignName || '') + (hr.accountName ? ' / ' + hr.accountName : '');
        continue;
      }
      const inst = instMap.get(key);
      if (inst) {
        const name = _campaignNameCache.get(inst.campaignId);
        m.sourceChannel = 'Cold Email';
        m.sourceAccount = 'Instantly — ' + (name || ('Campaign ' + (inst.campaignId || '?').slice(0, 8)));
      }
    }

    res.json({
      from: from.toISOString().slice(0, 10),
      to: to.toISOString().slice(0, 10),
      calendarId,
      eventsScanned: events.length,
      meetingsMatched: meetings.length,
      attributed: meetings.filter(m => m.sourceChannel).length,
      items: meetings
    });
  } catch (e) {
    res.status(500).json({ error: e.message, status: e.response?.status, body: e.response?.data });
  }
});

module.exports = router;
