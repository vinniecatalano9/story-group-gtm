// services/declineWatch.js — a guest declines the calendar invite (Vincent, 12/7).
//
// Kathy Tarochione clicked "No" on her invite and nothing happened: a decline
// is not an email or a text, so the reply check never saw it. Now, on every
// cadence run (10 minutes):
//   1. Each upcoming prospect call on Vincent's calendar where every guest
//      declined is noted once. The lead's reminders and no-show text wait
//      (cadence.nextStep, `meeting_declined`).
//   2. If they emailed or texted around the decline, the reply path already
//      handled it (move, held draft): nothing is sent here.
//   3. After DECLINE_WAIT_MIN (10) with nothing from them, they get one short
//      check-in by EMAIL (a text only when there is no working email) with two
//      open times in their own zone, in the send window.
//      Their answer goes through the normal reply path (a named time moves
//      the call when AUTOBOOK_AUTO_MOVE=on).
// One check-in per declined call, ever. Only the cadence's own leads get one;
// anyone else is a Telegram line to Vincent.
//
// Off switch: DECLINE_WATCH=off. Dry run: node scripts/decline-watch-dry-run.js

const z = require('../lib/zoned');
const slots = require('./cadenceSlots');

const on = () => String(process.env.DECLINE_WATCH || 'on').toLowerCase() !== 'off';
const WAIT_MIN = () => Number(process.env.DECLINE_WAIT_MIN || 10);
const LOOKAHEAD_DAYS = 14;
const WROTE_SLACK_MIN = 15; // an email sent just before clicking "No" still counts as writing in
const TEAM_DOMAINS = ['storygroup.io', 'winningrepublicans.com', 'wrsmedia.com', 'fireflies.ai', 'group.calendar.google.com', 'resource.calendar.google.com'];
const INTERNAL_TITLES = /l10|leadership|standup|team meeting|sync up|one on one|1:1|internal|sameer|web team|invoicing|training|alignment/i;

const toDate = v => (v ? (v.toDate ? v.toDate() : new Date(v)) : null);
const ledger = id => require('./db').db.collection('decline_watch').doc(id);

const prospectsOf = e => e.attendees.filter(a => !a.self && !TEAM_DOMAINS.includes(a.email.split('@')[1]) && !/vincent|vinnie/.test(a.email));

/** Every prospect on the invite said no (and there is at least one). */
function allDeclined(e) {
  const p = prospectsOf(e);
  return p.length > 0 && p.every(a => a.response === 'declined');
}

/** Did they email or text around the decline? Then the reply path owns it. */
function wroteSince(lead, declinedAt) {
  const from = declinedAt.getTime() - WROTE_SLACK_MIN * 6e4;
  return (lead.timeline || []).some(t => t.kind === 'reply' && (toDate(t.reply_at) || toDate(t.at) || 0) >= from);
}

// [CLAUDE'S DRAFT, 12/7: wording is Vincent's to change]
const CHECKIN_SUBJECT = 'New time for our call';
function checkInEmail(lead, ask) {
  const copy = require('../lib/cadenceCopy');
  const hello = copy.nameInDoubt(lead) ? 'Hello,' : `Hey ${String(lead.greet_name || lead.first_name || '').trim()},`;
  return `${hello}\n\nSaw the time we had doesn't work on your end. No problem. ${ask}\n\nBest,\nVincent`;
}
function checkInSms(lead, ask) {
  const copy = require('../lib/cadenceCopy');
  const first = copy.nameInDoubt({ ...lead, greet_name: lead.sms_name || '' }) ? '' : ` ${String(lead.sms_name || lead.first_name || '').trim()}`;
  return `Hey${first}, saw the time we had doesn't work on your end. No problem. ${ask}`;
}

/**
 * Up to two open times in the lead's zone, on the first business day after the
 * day they said no to. Any time that is free and promised to no one counts
 * (the cadence's "one morning, one afternoon" rule pushed Kathy a week out
 * when every morning was held, 12/7).
 */
async function planAsk(lead, event) {
  const ET = 'America/New_York';
  const declinedDay = z.dayKey(z.parts(new Date(event.start), ET));
  const open = await slots.openTimes({ days: 6 }).catch(() => null);
  const day = open && open.days.find(d => d.date > declinedDay && d.open.length);
  let times = [];
  if (day) {
    const first = day.open[0];
    // A second option at least an hour later when there is one, else the next open time.
    const second = day.open.find(t => t - first >= 60 * 6e4) || day.open[1] || null;
    times = [first, second].filter(Boolean);
  }
  const offer = times.length ? { day: times[0], am: times[0], pm: times[1] || null, today: null } : null;
  const labels = offer ? slots.labels(offer, new Date(), z.leadTz(lead)) : null;
  return { ask: require('./cadenceTriage').timesAsk(labels), offer, times };
}

/**
 * One pass. Returns { checked, results: [{ name, email, start, status, ... }] }.
 * dryRun: reads everything, writes and sends nothing, and says what it would do.
 */
async function run({ dryRun = false, now = new Date() } = {}) {
  if (!on() && !dryRun) return { skipped: 'DECLINE_WATCH=off' };
  const cadence = require('./cadence');
  const calendar = require('./calendar');
  const events = (await calendar.getEventsStartedBetween(now, new Date(now.getTime() + LOOKAHEAD_DAYS * 864e5), { maxResults: 250 }))
    .filter(e => e.organizerIsMe && !INTERNAL_TITLES.test(e.title) && allDeclined(e));
  const results = [];
  for (const e of events) {
    for (const p of prospectsOf(e)) {
      const base = { name: p.name || e.title, email: p.email, start: e.start };
      try {
        results.push({ ...base, ...(await checkOne(e, p, { dryRun, now, cadence })) });
      } catch (err) {
        console.warn(`[declineWatch] ${p.email}: ${err.message}`);
        results.push({ ...base, status: 'error', error: err.message });
      }
    }
  }
  return { checked: events.length, results };
}

async function checkOne(e, p, { dryRun, now, cadence }) {
  // Keyed by the call time too: a moved call that gets declined again is a new decline.
  const ref = ledger(`${e.id}_${new Date(e.start).getTime()}_${p.email}`.replace(/[\/\s]/g, '_'));
  const snap = dryRun ? await ref.get().catch(() => null) : await ref.get();
  let rec = snap && snap.exists ? snap.data() : null;
  if (rec && rec.status !== 'waiting') return { status: `already ${rec.status}` };

  let lead = await cadence.getLead(p.email).catch(() => null);
  const who = `<b>${cadence.esc(p.name || (lead && cadence.fullName(lead)) || p.email)}</b>`;
  const when = `${slots.slotLabel(new Date(e.start))} ET`;

  if (!rec) {
    // Google stamps the event when a guest answers, so that is the latest the decline can be.
    const updated = e.updated ? new Date(e.updated) : now;
    rec = { event_id: e.id, email: p.email, name: p.name || '', start: new Date(e.start), declined_at: updated < now ? updated : now, first_seen_at: now, status: 'waiting' };
    if (!lead) {
      if (!dryRun) {
        await ref.set({ ...rec, status: 'no_lead' });
        await cadence.needsYou('reach out to them yourself', `🚫 ${who} declined the invite for ${cadence.esc(when)}. They aren't one of the bot's leads, so nothing was sent. Reach out yourself.`);
      }
      return { status: 'no_lead', action: `${dryRun ? 'WOULD tell' : 'told'} Vincent (not a cadence lead)` };
    }
    if (!dryRun) {
      await ref.set(rec);
      if (sameMeeting(lead, e)) {
        await cadence.saveLead(lead.email, { meeting_declined: true, sheet_dirty: true });
        await cadence.addTimeline(lead.email, cadence.timelineEntry('note', { text: `Declined the calendar invite for ${when}. Reminders are waiting.` }));
        await cadence.refreshNext(lead.email);
        lead = await cadence.getLead(lead.email);
      }
    }
  }

  const declinedAt = toDate(rec.declined_at);
  const done = async (status, extra = {}) => { if (!dryRun) await ref.set({ ...rec, status, done_at: now, ...extra }, { merge: true }); };

  if (!lead) { await done('no_lead'); return { status: 'no_lead' }; }
  if (!sameMeeting(lead, e)) { await done('changed'); return { status: 'changed', action: 'their call was moved or the outcome changed: nothing sent' }; }
  if (wroteSince(lead, declinedAt)) { await done('they_wrote'); return { status: 'they_wrote', action: 'they wrote in around the decline: the reply path has it, nothing sent' }; }
  const waited = (now - declinedAt) / 6e4;
  if (waited < WAIT_MIN()) return { status: 'waiting', action: `${Math.ceil(WAIT_MIN() - waited)} more minutes before the check-in` };
  if (lead.state === 'opted_out') { await done('opted_out'); return { status: 'opted_out' }; }
  if (!cadence.inWindow(now, lead.tz || 'America/New_York')) return { status: 'waiting', action: 'outside their send window: the check-in goes when it opens' };

  // Always email, never a text first (Vincent, 12/7). The decline came from
  // that mailbox, which proves it works, so a Clearout catch-all or unknown
  // doesn't hold this one (Kathy's catch-all address got a text instead).
  // A text only when the address bounced, is invalid, or there is none.
  let channel = cadence.realEmail(lead) && !lead.email_bounced && !lead.email_bad ? 'email' : null;
  if (!channel && lead.phone && !lead.email_only && !lead.sms_failed && require('./leadForm').canTextConsent(lead)) channel = 'sms';

  const plan = await planAsk(lead, e);
  const text = channel === 'sms' ? checkInSms(lead, plan.ask) : checkInEmail(lead, plan.ask);
  const live = cadence.MODE() === 'live';

  if (dryRun) return { status: 'would_ask', channel: channel || 'none', live, text };
  if (!channel || !live) {
    await done(channel ? 'drafted' : 'no_channel');
    await cadence.needsYou('send them a check-in (draft below)', `🚫 ${who} declined the invite for ${cadence.esc(when)} and hasn't written in. ${channel ? 'The cadence is not in live mode, so nothing was sent.' : 'No working email or text for them, so nothing was sent.'} A check-in you could send:\n<pre>${cadence.esc(text)}</pre>`);
    return { status: channel ? 'drafted' : 'no_channel', text };
  }

  // No thread yet (a GHL-booked lead who never got Email 1): a plain subject, not a "Re:".
  if (channel === 'email') await cadence.sendThreadEmail(lead, { text, step: 'decline_checkin', subject: lead.thread ? null : CHECKIN_SUBJECT });
  else await cadence.sendThreadText(lead, { text, step: 'decline_checkin' });
  if (plan.times.length) await slots.holdOffer(plan.offer, { key: `cadence:${lead.email}`, name: cadence.fullName(lead), only: plan.times }).catch(err => console.warn('[declineWatch] hold failed:', err.message));
  // Email replies are only read for leads the bot has emailed: this counts.
  await cadence.saveLead(lead.email, { checkin_sent_at: now, sheet_dirty: true });
  await done('asked', { channel, text });
  await cadence.ping(`🚫 ${who} declined the invite for ${cadence.esc(when)} and didn't write in, so I checked in by ${channel === 'sms' ? 'text' : 'email'}:\n<pre>${cadence.esc(text)}</pre>\nReminders for that call are stopped. If they name a time, the bot moves it.`);
  return { status: 'asked', channel, text };
}

/** The declined event is still the call the lead record has. */
function sameMeeting(lead, e) {
  const at = lead && lead.state === 'meeting' ? toDate(lead.meeting_at) : null;
  return !!at && Math.abs(at.getTime() - new Date(e.start).getTime()) < 5 * 6e4;
}

module.exports = { run, allDeclined, wroteSince, checkInEmail, checkInSms, sameMeeting, prospectsOf };
