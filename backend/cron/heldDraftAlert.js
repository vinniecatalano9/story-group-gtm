// cron/heldDraftAlert.js: a daily nudge for drafts held for Vincent and never sent (2026-12-20).
//
// The reply handler (services/cadenceTriage.js) holds a draft in Gmail for every
// reply it doesn't answer on its own, and writes "Draft held for Vincent" on the
// lead's timeline. Three of those sat for days (Jeffrey 12/17, Judy 12/9,
// Shannon 12/20), so every day at 8:05am Central (weekends and the Dec 24 to Jan 1
// closure too) this lists the ones still unsent after HELD_DRAFT_ALERT_HOURS
// (default 12) in Reply Bot, red NEEDS YOU line included. No held draft waiting,
// no message.
//
// "Unsent" means nothing went to the lead after the draft was held: no message
// from the bot, no outcome set, and no mail to them in Gmail Sent (a draft he sent
// by hand from Gmail leaves no mark on the lead, so Sent Mail is read once).
//
// HELD_DRAFT_ALERT=off turns it off. Run by hand without sending:
//   node -e "require('dotenv').config();require('./cron/heldDraftAlert').run({ dryRun: true }).then(r=>console.log(r.text||r))"

const HOUR = 36e5;
const DAY = 864e5;
const hours = () => Number(process.env.HELD_DRAFT_ALERT_HOURS || 12);
const MAX_AGE_DAYS = 21; // older than this is a dead thread: counted, not listed
const toDate = v => (v ? (v.toDate ? v.toDate() : new Date(v)) : null);
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const HELD = /^Draft held for Vincent \(([^)]*)\)(, in Gmail drafts)?/;
const GMAIL_DRAFTS = 'https://mail.google.com/mail/?authuser=vincent@storygroup.io#drafts';

/** Their message the held draft answers: the last reply before the hold, own words, one line. */
function theirWords(text) {
  const t = String(text || '')
    .split(/\n?On (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,[\s\S]{0,200}?wrote:/)[0]
    .split(/\n_{5,}/)[0]
    .replace(/Get Outlook for (iOS|Android)\s*<[^>]*>/gi, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
  return t.length > 110 ? `${t.slice(0, 107)}...` : t;
}

/**
 * The draft still waiting on this lead, or null: { at, flags, gmail, reply }.
 * Only the newest hold counts. Anything sent to the lead or any outcome set
 * after it means someone answered.
 */
function findHeld(lead) {
  if (!lead || lead.state === 'opted_out' || lead.state === 'dead') return null;
  const tl = [...(lead.timeline || [])].map(e => ({ ...e, _at: toDate(e.at) })).filter(e => e._at).sort((a, b) => a._at - b._at);
  let i = -1;
  for (let k = tl.length - 1; k >= 0; k--) if (tl[k].kind === 'note' && HELD.test(tl[k].text || '')) { i = k; break; }
  if (i < 0) return null;
  if (tl.slice(i + 1).some(e => e.kind === 'sent' || e.kind === 'outcome')) return null;
  const m = HELD.exec(tl[i].text);
  const reply = [...tl.slice(0, i)].reverse().find(e => e.kind === 'reply');
  return { at: tl[i]._at, flags: m[1], gmail: !!m[2], channel: reply ? reply.channel : 'email', reply: reply ? theirWords(reply.text) : '' };
}

const ago = ms => (ms < 48 * HOUR ? `${Math.max(1, Math.round(ms / HOUR))}h` : `${Math.round(ms / DAY)}d`);

/** { todo, body } for the leads whose held draft is older than the limit, or null. */
function build(items, now = Date.now()) {
  const waiting = items.filter(x => now - x.held.at >= hours() * HOUR).sort((a, b) => a.held.at - b.held.at);
  if (!waiting.length) return null;
  const live = waiting.filter(x => now - x.held.at <= MAX_AGE_DAYS * DAY);
  const dead = waiting.length - live.length;
  const n = live.length;
  const lines = live.slice(0, 20).map(x => `• <b>${esc(x.name)}</b>, waiting ${ago(now - x.held.at)}: ${esc(x.held.flags)}${x.held.channel === 'sms' ? ' (text)' : ''}${x.held.reply ? `\n   "${esc(x.held.reply)}"` : ''}`);
  const old = dead ? `(${dead} more ${dead === 1 ? 'is' : 'are'} over ${MAX_AGE_DAYS} days old: clear ${dead === 1 ? 'it' : 'them'} out)` : '';
  if (!n) return { todo: 'clear out the old held drafts', body: `${old}\n\nGmail drafts: ${GMAIL_DRAFTS}`, n: 0 };
  return {
    todo: `send ${n === 1 ? 'this draft' : 'these drafts'} (held ${hours()}h or more)`,
    body: [`✍️ <b>${n} draft${n === 1 ? '' : 's'} held for you, still not sent</b>`, ...lines, ...(n > 20 ? [`...and ${n - 20} more`] : []), ...(old ? [old] : []), '', `Gmail drafts: ${GMAIL_DRAFTS}`].join('\n'),
    n,
  };
}

/**
 * opts.leads / opts.sent / opts.now are for tests; the real run reads Firestore and Gmail Sent Mail.
 * Returns { held, waiting, text }.
 */
async function run({ dryRun = false, leads = null, sent = null, now = Date.now() } = {}) {
  if (String(process.env.HELD_DRAFT_ALERT || 'on').toLowerCase() === 'off') return { skipped: 'HELD_DRAFT_ALERT=off' };
  const cadence = require('../services/cadence');
  const all = leads || await cadence.listLeads();
  const items = all.map(l => ({ lead: l, name: cadence.fullName(l), held: findHeld(l) })).filter(x => x.held);
  const old = items.filter(x => now - x.held.at >= hours() * HOUR);

  // A draft he sent by hand from Gmail leaves nothing on the lead: look in Sent Mail once.
  let mail = sent;
  const wantsMail = old.some(x => x.held.channel !== 'sms');
  if (!mail && wantsMail) {
    const since = new Date(Math.min(...old.map(x => x.held.at.getTime())) - DAY).toISOString().slice(0, 10);
    const r = await cadence.gmailInbox({ op: 'sent', since }).catch(e => ({ ok: false, error: e.message }));
    if (r.ok) mail = r.messages;
    else console.warn('[heldDraftAlert] Gmail Sent Mail unreadable:', r.error);
  }
  const answeredByHand = x => (mail || []).some(m => (m.to || []).includes(String(x.lead.email).toLowerCase()) && new Date(m.date) > x.held.at);
  const waiting = items.filter(x => !answeredByHand(x));

  const alert = build(waiting, now);
  const result = { held: items.length, waiting: alert ? alert.n : 0, text: alert ? `🔴 NEEDS YOU: ${alert.todo}\n\n${alert.body}` : null };
  if (!alert || dryRun) return result;
  await cadence.needsYou(alert.todo, alert.body);
  return result;
}

module.exports = { run, findHeld, build, hours };
