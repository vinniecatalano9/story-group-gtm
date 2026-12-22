// No-show watch (Vincent, 2026-11-30): "if someone doesn't join a call, I want you to be able to tell and then
// automatically send them an email ... after like 30 minutes, because maybe they don't show up on the calendar
// [Meet], but maybe it's on RingCentral."
//
// Every 10 minutes: each prospect meeting on Vincent's calendar that started 30 to 150 minutes ago is checked
// once for signs the call happened:
//   - Fireflies: a recording of that meeting 10+ minutes long, or one with a second speaker (phone recordings don't count)
//   - RingCentral: a connected call with the lead's number, 90+ seconds, from 30 min before the start until now
//     (a shorter connected call means ask Vincent on Telegram, never mark a no-show)
// If something is still going on (Fireflies is live in a meeting, a RingCentral call is in progress, a short
// recording is still processing), it waits for the next tick (up to 150 minutes after the start).
// No sign of a call → the GHL appointment is set to "noshow". That fires GHL's own published workflow
// "SG | Appointment No-Show → Rebook Email + Rep Task", which emails the lead and makes the call-back task.
// We never send our own email on top (GHL owns the no-show email, WHO_SENDS_WHAT 11/18). The open deal moves to
// No Show. Vincent gets one Telegram line per no-show.
//
// Off switch: NOSHOW_WATCH=off in .env. Dry run: node scripts/noshow-watch-dry-run.js
const { db } = require('../services/db');
const calendar = require('../services/calendar');
const fireflies = require('../services/fireflies');
const rc = require('../services/ringcentral');
const ghl = require('../services/ghl');
const { sendTelegram } = require('../services/telegram');

const TEAM_DOMAINS = ['storygroup.io', 'winningrepublicans.com', 'wrsmedia.com', 'fireflies.ai', 'group.calendar.google.com', 'resource.calendar.google.com'];
const INTERNAL_TITLES = /l10|leadership|standup|team meeting|sync up|one on one|1:1|internal|sameer|web team|invoicing|training|alignment/i;
const WAIT_MIN = 30;          // first check 30 min after the start
const GIVE_UP_MIN = 150;      // stop waiting on "still going on" signals
const MEET_MIN_MINUTES = 10;  // empty Meet recordings ran 4 to 8 min (Tom Mayer, Jamie Skidmore 11/12 to 11/18)
const PHONE_MIN_SECONDS = 90; // Michael Campbell's real call was 115s; voicemails run under ~70s

const ledger = id => db.collection('noshow_checks').doc(id);
const enabled = () => String(process.env.NOSHOW_WATCH || 'on').toLowerCase() !== 'off';

function prospectsOf(e) {
  return e.attendees.filter(a => !a.self && !TEAM_DOMAINS.includes(a.email.split('@')[1]) && !/vincent|vinnie/.test(a.email));
}

/** Phone from a GHL booking description ("Phone:- (404) 713-5870"), as E.164. */
function phoneFromDescription(d) {
  const m = String(d || '').match(/phone\s*:?-?\s*([+()\d][\d\s().+-]{8,20}\d)/i);
  if (!m) return null;
  const digits = m[1].replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits[0] === '1') return '+' + digits;
  return digits.length >= 11 ? '+' + digits : null;
}

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Is this recording the meeting? Same time, and the prospect's email or the same title. */
function isRecordingOf(t, event, prospectEmails) {
  const start = new Date(event.start).getTime();
  const at = Number(t.date) || 0;
  if (at < start - 20 * 60e3 || at > start + 90 * 60e3) return false;
  const parts = (t.participants || []).map(p => String(p).toLowerCase());
  return prospectEmails.some(e => parts.includes(e)) || (!!norm(t.title) && norm(t.title) === norm(event.title));
}

/** Fireflies evidence for one meeting: 'show' | 'wait' | 'absent' (no recording of it at all) | null (recorded, nobody but Vincent). */
async function firefliesSignal(event, prospectEmails, recent, active) {
  const matches = t => isRecordingOf(t, event, prospectEmails);
  if ((active || []).some(m => (event.meetLink && m.meeting_link && norm(m.meeting_link) === norm(event.meetLink)) || norm(m.title) === norm(event.title))) return 'wait';
  // Phone recordings carry the lead's email too, and a voicemail has two voices (their greeting, then Vincent):
  // one counted as a show on 12/22. RingCentral's own call length decides those, in phoneSignal.
  const found = recent.filter(t => matches(t) && !/^ringcentral call/i.test(t.title || ''));
  if (!found.length) return 'absent';
  for (const t of found) {
    if ((t.duration || 0) >= MEET_MIN_MINUTES) return 'show';
    const full = await fireflies.getTranscript(t.id).catch(() => null);
    const sentences = (full && full.sentences) || [];
    const speakers = new Set(sentences.map(s => s.speaker_name).filter(Boolean));
    if (speakers.size >= 2) return 'show';
    const endedAgo = Date.now() - ((Number(t.date) || 0) + (t.duration || 0) * 60e3);
    if (!(t.summary && t.summary.overview) && !sentences.length && endedAgo < 20 * 60e3) return 'wait'; // still processing; an empty recording never gets text
  }
  return null;
}

/** RingCentral evidence: 'show' | 'wait' | 'short' (connected but under 90s) | null. Throws when RingCentral can't be read. */
async function phoneSignal(phone, event) {
  if (!phone || !rc.isConfigured()) return null;
  const since = new Date(new Date(event.start).getTime() - 30 * 60e3).toISOString();
  const log = await rc.api('/restapi/v1.0/account/~/extension/~/call-log', { phoneNumber: phone.replace('+', ''), dateFrom: since, perPage: '20' });
  if ((log.records || []).some(r => (r.duration || 0) >= PHONE_MIN_SECONDS)) return 'show';
  // A connected call too short to count (a quick "call me back", or a voicemail) can't be judged: ask, don't email.
  // Percy Adams 12/1: real 49s call, empty Meet, would have been marked a no-show.
  if ((log.records || []).some(r => (r.duration || 0) > 0 && /connected|accepted/i.test(r.result || ''))) return 'short';
  const live = await rc.api('/restapi/v1.0/account/~/extension/~/active-calls', { perPage: '20' }).catch(() => ({ records: [] }));
  if ((live.records || []).some(r => [r.from && r.from.phoneNumber, r.to && r.to.phoneNumber].includes(phone))) return 'wait';
  return null;
}

async function activeFirefliesMeetings() {
  try {
    const d = await fireflies.graphql('query { active_meetings { id title meeting_link organizer_email } }');
    return d.active_meetings || [];
  } catch (e) {
    return null; // unknown: fall back to recordings and RingCentral only
  }
}

/** GHL appointment for this meeting: same contact, start within 3 hours. */
async function findAppointment(contactId, event) {
  const d = await ghl.api('GET', `/contacts/${contactId}/appointments`);
  const start = new Date(event.start).getTime();
  let best = null;
  for (const a of d.events || []) {
    // GHL returns location-local naive time ("2026-11-30 16:00:00"); compare as Eastern and Central.
    const naive = String(a.startTime || '').slice(0, 19).replace(' ', 'T');
    if (!naive) continue;
    for (const off of ['-05:00', '-06:00', '-04:00']) {
      const diff = Math.abs(new Date(naive + off).getTime() - start);
      if (diff <= 3 * 3600e3 && (!best || diff < best.diff)) best = { diff, appt: a };
    }
  }
  return best && best.appt;
}

/** Move Vincent's own open deals for this contact to No Show, or to Show. */
async function moveDeal(contactId, to, alsoFrom = []) {
  const pipes = await ghl.pipelines();
  const from = { LMD_Ads: ['Inbound Lead', 'Lead Assigned', 'Contact #1', 'Booked Meeting'], Sales: ['Booked Closing Call'] };
  if (to === 'Show') for (const k of Object.keys(from)) from[k].push('No Show');
  for (const k of Object.keys(from)) from[k].push(...alsoFrom);
  const out = [];
  for (const o of await ghl.oppsFor(contactId)) {
    const p = pipes.find(x => x.id === o.pipelineId);
    if (!p || o.status !== 'open' || !from[p.name] || (o.assignedTo && o.assignedTo !== ghl.ME())) continue;
    const cur = p.stages.find(s => s.id === o.pipelineStageId);
    const target = p.stages.find(s => s.name === to);
    if (!cur || !target || !from[p.name].includes(cur.name)) continue;
    await ghl.api('PUT', `/opportunities/${o.id}`, { pipelineId: p.id, pipelineStageId: target.id });
    out.push(`${p.name} ${cur.name} → ${to}`);
  }
  return out;
}

async function checkOne(event, ctx, { dryRun }) {
  const prospects = prospectsOf(event);
  const emails = prospects.map(p => p.email);
  const name = prospects[0].name || event.title;
  const contact = await ghl.findContact({ email: emails[0], phone: phoneFromDescription(event.description) }).catch(() => null);
  const phone = phoneFromDescription(event.description) || (contact && contact.phone) || null;

  const ff = await firefliesSignal(event, emails, ctx.recent, ctx.active);
  const ph = ff === 'show' ? null : await phoneSignal(phone, event).catch(e => { console.warn('[noshow-watch] RingCentral:', e.message); return 'error'; });
  const ageMin = (Date.now() - new Date(event.start).getTime()) / 60e3;
  const base = { event: event.title, start: event.start, email: emails[0], phone, fireflies: ff, ringcentral: ph };

  if (ff === 'show' || ph === 'show') {
    // A 10+ minute recording is a real talk, so the card goes to Show. Shorter calls
    // wait for the transcript read (cadenceCalls.js): a long voicemail looks the same here.
    const long = ctx.recent.some(t => (t.duration || 0) >= MEET_MIN_MINUTES && isRecordingOf(t, event, emails));
    const deal = long && contact && !dryRun ? await moveDeal(contact.id, 'Show').catch(e => [`deal not moved (${e.message})`]) : [];
    return { ...base, verdict: 'show', ...(deal.length ? { action: deal.join(', ') } : {}) };
  }
  // Never call it a no-show without reading RingCentral: wait, and after the give-up time ask Vincent instead.
  if (ph === 'error') return ageMin < GIVE_UP_MIN ? { ...base, verdict: 'wait' } : { ...base, verdict: 'unsure', action: "No Meet recording with them and I couldn't read RingCentral, so nothing was marked or sent. Check if you called them" };
  if ((ff === 'wait' || ph === 'wait' || ctx.active === null && ageMin < 60) && ageMin < GIVE_UP_MIN) return { ...base, verdict: 'wait' };
  if (ph === 'short') return { ...base, verdict: 'unsure', action: 'There was a short connected RingCentral call with them (under 90s, could be a real chat or a voicemail). Nothing was marked or sent' };
  // Safeguard (Vincent, 12/1): a Meet booking Fireflies never joined or recorded can't be judged (they may be
  // talking on that Meet right now), so ask instead of emailing them. Real Meet no-shows leave a short recording.
  // Phone bookings (no Meet link) are decided by RingCentral alone.
  if (event.meetLink && ff === 'absent') {
    if (ageMin < 45) return { ...base, verdict: 'wait' };
    return { ...base, verdict: 'unsure', action: 'Fireflies never joined the Meet, so I can\'t tell if you talked. Nothing was marked or sent' };
  }
  // A call the bot booked from a reply has no GHL appointment, so GHL's rebook
  // email can't fire: the cadence sends its own (12/9).
  const ownRebook = async () => require('../services/cadence').noShowRebook(emails[0], { dryRun }).catch(e => `rebook email failed (${e.message})`);
  if (!contact) return { ...base, verdict: 'noshow', action: (await ownRebook()) || 'no GHL contact: nothing sent' };

  const appt = await findAppointment(contact.id, event).catch(() => null);
  if (!appt) {
    const rb = await ownRebook();
    const deal = !dryRun ? await moveDeal(contact.id, 'No Show').catch(e => [`deal not moved (${e.message})`]) : [];
    return { ...base, verdict: 'noshow', contactId: contact.id, action: rb ? `booked by the bot, not in GHL: ${rb}${deal.length ? '; ' + deal.join(', ') : ''}` : `no GHL appointment (booked outside GHL): no email went out${deal.length ? '; ' + deal.join(', ') : ''}` };
  }
  if (appt.assignedUserId && appt.assignedUserId !== ghl.ME()) return { ...base, verdict: 'noshow', contactId: contact.id, action: `appointment belongs to ${ghl.userName(appt.assignedUserId)}: left alone` };
  if (['noshow', 'showed', 'cancelled', 'invalid'].includes(appt.appointmentStatus)) return { ...base, verdict: 'noshow', contactId: contact.id, action: `appointment already ${appt.appointmentStatus}` };
  if (dryRun) return { ...base, verdict: 'noshow', contactId: contact.id, action: `WOULD mark appointment ${appt.id} noshow (GHL rebook email + task) and move the deal` };

  await ghl.api('PUT', `/calendars/events/appointments/${appt.id}`, { appointmentStatus: 'noshow' });
  const deal = await moveDeal(contact.id, 'No Show').catch(e => [`deal not moved (${e.message})`]);
  return { ...base, verdict: 'noshow', contactId: contact.id, action: `appointment marked noshow; GHL sends the rebook email and makes the call task${deal.length ? '; ' + deal.join(', ') : ''}` };
}

/** Can't tell: a Reply Bot card with a No-show button (12/22), once per meeting. Plain Work Bot line if that fails. */
async function askVincent(e, r) {
  const plain = `❓ Did they show? ${e.title} (${r.email || ''}): ${r.action}.`;
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const p = prospectsOf(e)[0];
  const sent = await require('../services/noShow').askOnce({ email: p.email, start: e.start, name: p.name || e.title, phone: r.phone, eventId: e.id }, esc(plain))
    .catch(err => { console.warn('[noshow-watch] card:', err.message); return 'failed'; });
  if (sent === 'failed') await sendTelegram(plain).catch(() => {});
}

/** Prospect calls Vincent booked that started in this window, minus declined and internal ones. */
async function startedCalls(from, to) {
  return (await calendar.getEventsStartedBetween(from, to))
    .filter(e => e.organizerIsMe && !INTERNAL_TITLES.test(e.title) && prospectsOf(e).length && !e.attendees.some(a => a.self && a.response === 'declined')
      // Every guest declined the invite: not a no-show (the decline watch checks in with them, 12/7).
      && !prospectsOf(e).every(a => a.response === 'declined'));
}

async function runNoShowWatch({ dryRun = false, now = new Date(), windowMin = GIVE_UP_MIN } = {}) {
  if (!enabled() && !dryRun) return { skipped: 'NOSHOW_WATCH=off' };
  if (!ghl.isConfigured()) return { skipped: 'GHL not configured' };
  const events = await startedCalls(new Date(now - windowMin * 60e3), new Date(now - WAIT_MIN * 60e3));
  if (!events.length) return { checked: 0, results: [] };

  const ctx = { recent: await fireflies.getRecentTranscripts(30).catch(() => []), active: await activeFirefliesMeetings() };
  const results = [];
  for (const e of events) {
    const ref = ledger(e.id);
    if (!dryRun) {
      const seen = await ref.get();
      if (seen.exists && seen.data().verdict !== 'wait') continue;
    }
    if (results.length) await new Promise(res => setTimeout(res, 7000)); // RingCentral call-log is rate limited
    let r;
    try {
      r = await checkOne(e, ctx, { dryRun });
    } catch (err) {
      console.warn('[noshow-watch]', e.title, err.message);
      r = { event: e.title, start: e.start, verdict: 'wait', error: err.message };
    }
    results.push(r);
    if (dryRun) continue;
    await ref.set({ ...r, checked_at: new Date().toISOString() }, { merge: true });
    if (r.verdict === 'unsure') await askVincent(e, r);
    if (r.verdict === 'noshow') {
      await require('../services/noShow').closeCard(r.email, e.start).catch(() => {});
      const who = r.email || r.event;
      await sendTelegram(`🚫 No-show: ${e.title} (${who}). No Meet recording with them and no RingCentral call. ${r.action}.`).catch(() => {});
      console.log(`[noshow-watch] no-show ${e.title}: ${r.action}`);
    }
  }
  return { checked: results.length, results };
}

module.exports = { runNoShowWatch, phoneFromDescription, startedCalls, prospectsOf, findAppointment, moveDeal, ledger, firefliesSignal };
