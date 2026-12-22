// services/noShow.js — Vincent says "no-show", the backend does the rest.
//
// 12/22/2026: he answered a call card with "she didn't show" and nothing
// happened, because Reply Bot could only move send times. Now a card about a
// booked call carries a No-show button, and saying it in the chat works too
// (services/replyBotChat.js handles both). Either one does what
// cron/noshow-watch.js does by itself when it's sure:
//   - GHL appointment to noshow, which fires GHL's own rebook email and call task
//   - or, for a call the bot booked from a reply (no GHL appointment), our rebook email
//   - the deal to No Show
// One card per meeting: the transcript reader (cadenceCalls.js) and the watch
// both ask about the same call, so the second one stays quiet.

const crypto = require('crypto');
const { db } = require('./db');
const { tg } = require('./replyApprovals');
const { noteForWorkBot } = require('./telegram');

const CHAT_ID = () => process.env.FEED_TELEGRAM_CHAT || '1027800577';
const PREFIX = 'ns:';
const cards = () => db.collection('noshow_cards');
const toDate = v => (v ? (v.toDate ? v.toDate() : new Date(v)) : null);
const iso = v => toDate(v).toISOString();
const cardId = (email, start) => crypto.createHash('sha1').update(`${String(email).toLowerCase()}|${iso(start)}`).digest('hex').slice(0, 24);
const markup = id => ({ inline_keyboard: [[{ text: 'No-show: mark it and send the rebook email', callback_data: PREFIX + id }]] });

/** Save what the button needs. False when this meeting already has a card. */
async function saveCard({ email, start, name = '', phone = null, eventId = null }) {
  const id = cardId(email, start);
  try {
    await cards().doc(id).create({ email: String(email).toLowerCase(), start: iso(start), name, phone, event_id: eventId, status: 'open', created_at: new Date() });
    return { id, isNew: true };
  } catch (e) {
    if (e.code !== 6 && !/already exists/i.test(e.message)) throw e;
    return { id, isNew: false };
  }
}

/** Ask once per meeting, with the button. Returns 'sent', 'already' or 'failed'. */
async function askOnce(call, text) {
  const { id, isNew } = await saveCard(call);
  if (!isNew) return 'already';
  const msg = await require('./cadence').needsYou('say if they showed', text, { reply_markup: markup(id) });
  if (!msg) {
    await cards().doc(id).delete().catch(() => {});
    return 'failed';
  }
  await cards().doc(id).update({ message_id: msg.message_id });
  return 'sent';
}

/** The meeting is settled: its card is done, and an old button goes away. */
async function closeCard(email, start, { keepMessage = false } = {}) {
  const ref = cards().doc(cardId(email, start));
  const doc = await ref.get();
  if (!doc.exists || doc.data().status === 'done') return;
  await ref.update({ status: 'done', done_at: new Date() });
  const message_id = doc.data().message_id;
  if (message_id && !keepMessage) await tg('editMessageReplyMarkup', { chat_id: CHAT_ID(), message_id }).catch(() => {});
}

/** Mark one booked call a no-show. Returns { ok, line } for the chat; throws when nothing was done. */
async function markNoShow({ email, start, name = '', phone = null, eventId = null }, { keepMessage = false } = {}) {
  const ghl = require('./ghl');
  const cadence = require('./cadence');
  const watch = require('../cron/noshow-watch');
  email = String(email || '').toLowerCase();
  const at = toDate(start);
  if (!email || !at || isNaN(at)) throw new Error("I don't know which call that is");
  if (at > new Date()) throw new Error("that call hasn't started yet");
  const who = name || email;

  const contact = await ghl.findContact({ email, phone });
  const appt = contact ? await watch.findAppointment(contact.id, { start: at }) : null;
  let line;
  if (appt) {
    if (appt.assignedUserId && appt.assignedUserId !== ghl.ME()) return { ok: false, line: `${who}'s appointment belongs to ${ghl.userName(appt.assignedUserId)}, so I left it alone.` };
    if (['cancelled', 'invalid'].includes(appt.appointmentStatus)) return { ok: false, line: `${who}'s appointment is already ${appt.appointmentStatus} in GHL. Nothing was marked or sent.` };
    if (appt.appointmentStatus === 'noshow') line = `${who} was already marked a no-show in GHL.`;
    else {
      await ghl.api('PUT', `/calendars/events/appointments/${appt.id}`, { appointmentStatus: 'noshow' });
      line = `${who} is marked a no-show. GHL sends the rebook email and makes the call task.`;
    }
  } else {
    // Never throws from here: the email may already be out, and a second tap would send it twice.
    const rb = await cadence.noShowRebook(email).catch(e => `the rebook email hit an error (${e.message}), check their thread before you write them`);
    line = rb ? `${who} is a no-show: ${rb}.` : `${who} has no GHL appointment for that call, so no rebook email went out.`;
  }

  // He said so himself, so a deal sitting in Show or No Reply moves too.
  const deal = contact ? await watch.moveDeal(contact.id, 'No Show', ['Show', 'No Reply']).catch(e => [`the deal didn't move (${e.message})`]) : [];
  if (deal.length) line += ` Deal: ${deal.join(', ')}.`;

  // Everything below is bookkeeping: a failure here must not look like "nothing happened".
  const quiet = label => e => console.warn(`[noShow] ${label} for ${email}:`, e.message);
  if (!eventId) eventId = await watch.startedCalls(new Date(+at - 6e4), new Date(+at + 6e4)).then(es => (es.find(e => e.attendees.some(a => a.email === email)) || {}).id).catch(() => null);
  if (eventId) await watch.ledger(eventId).set({ verdict: 'noshow', by: 'vincent', email, start: at.toISOString(), action: line, checked_at: new Date().toISOString() }, { merge: true }).catch(quiet('ledger'));
  const lead = await cadence.getLead(email).catch(() => null);
  if (lead) {
    await cadence.saveLead(lead.email, { talk_cleared_to: new Date(), sheet_dirty: true }).catch(quiet('lead'));
    await cadence.addTimeline(lead.email, cadence.timelineEntry('note', { text: 'Vincent marked a no-show' })).catch(quiet('timeline'));
  }
  await closeCard(email, at, { keepMessage }).catch(quiet('card'));
  noteForWorkBot(`Reply Bot chat: Vincent marked ${who} a no-show. ${line}`);
  console.log(`[noShow] ${line}`);
  return { ok: true, line };
}

/** The No-show button. The card itself becomes the receipt; on an error the button stays. */
async function onTap(q) {
  await tg('answerCallbackQuery', { callback_query_id: q.id, text: 'Marking the no-show' }).catch(() => {});
  const chat_id = CHAT_ID(), message_id = q.message && q.message.message_id;
  try {
    const doc = await cards().doc(String(q.data).slice(PREFIX.length)).get();
    if (!doc.exists) throw new Error('this card is too old');
    const c = doc.data();
    const r = await markNoShow({ email: c.email, start: c.start, name: c.name, phone: c.phone, eventId: c.event_id }, { keepMessage: true });
    const was = String((q.message && q.message.text) || '').replace(/^🔴 NEEDS YOU:[^\n]*\n+/, '');
    const text = `${was}\n\n${r.ok ? '✅' : 'ℹ️'} ${r.line}`.trim();
    await tg('editMessageText', { chat_id, message_id, text, disable_web_page_preview: true })
      .catch(() => tg('sendMessage', { chat_id, text: `${r.ok ? '✅' : 'ℹ️'} ${r.line}` }));
  } catch (e) {
    console.warn('[noShow] tap failed:', e.message);
    await tg('sendMessage', { chat_id, text: `❌ Couldn't mark it: ${e.message}. Tap again, or say it here.` }).catch(() => {});
  }
}

/** Booked prospect calls that started in the last 2 days, newest first. */
async function recentCalls(hours = 48) {
  const watch = require('../cron/noshow-watch');
  const now = Date.now();
  const events = await watch.startedCalls(new Date(now - hours * 3600e3), new Date(now));
  const seen = await Promise.all(events.map(e => watch.ledger(e.id).get().catch(() => null)));
  return events.map((e, i) => {
    const p = watch.prospectsOf(e)[0];
    return { email: p.email, name: p.name || e.title, start: e.start, eventId: e.id, phone: watch.phoneFromDescription(e.description), verdict: (seen[i] && seen[i].exists && seen[i].data().verdict) || 'not checked yet' };
  }).sort((a, b) => new Date(b.start) - new Date(a.start));
}

module.exports = { askOnce, saveCard, markup, closeCard, markNoShow, onTap, recentCalls, cardId, PREFIX };
