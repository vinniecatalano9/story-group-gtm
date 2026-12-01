// services/replyAgent.js: reply agent v2 (Vincent's decisions 2026-11-30, BUILD_SPEC.md in the engine repo).
//
// Runs after each LinkedIn (HeyReach) and email (Instantly) reply is
// classified. lib/replyAgentPolicy.js decides; this carries it out:
//   shadow  logs what it WOULD do (reply_agent_log) and sends nothing. The
//           normal Reply Bot card still goes to Vincent's phone.
//   live    sends the standard answers, books picked times on his GHL
//           calendar, snoozes maybe-laters, closes flat no's. Anything that
//           fails a gate, or any error, falls back to the normal card.
//   off     does nothing.
// Switch: REPLY_AGENT_MODE=off|shadow|live in .env (default shadow). Setting
// it to off or shadow stops every automatic send at once; the mode is read
// again right before each send.
//
// Every automatic action lands in the morning check (cron/autoSendCheck.js).

const axios = require('axios');
const policy = require('../lib/replyAgentPolicy');

const LOCAL = () => `http://127.0.0.1:${process.env.PORT || 3001}`;
const ET = 'America/New_York';
const etDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: ET }).format(d);
const live = () => policy.config().mode === 'live';

// ── Thread context ──────────────────────────────────────────────────────────

/** HeyReach conversation -> [{ from, text, at }] oldest first. */
function linkedinThread(convo) {
  if (!convo || !Array.isArray(convo.messages)) return null;
  return convo.messages
    .filter(m => String(m.body || '').trim())
    .map(m => ({ from: m.sender === 'ME' ? 'us' : 'them', text: String(m.body).trim(), at: m.createdAt }));
}

/** Drop the quoted history under an email reply. */
function stripQuoted(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (const l of lines) {
    if (/^\s*>/.test(l)) break;
    if (/^\s*On .{5,200}wrote:\s*$/i.test(l)) break;
    if (/^\s*-{2,}\s*Original Message/i.test(l)) break;
    if (/^\s*From:\s.+/i.test(l) && out.length) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

/** Instantly emails for one lead -> [{ from, text, at }] oldest first, or null. 20 requests a minute: one try. */
async function emailThread(email) {
  if (!email) return null;
  try {
    const items = await require('./instantly').listLeadEmails(email, 20);
    return items
      .map(e => ({
        from: Number(e.ue_type) === 2 ? 'them' : 'us',
        text: stripQuoted((e.body && (e.body.text || '')) || String((e.body && e.body.html) || '').replace(/<[^>]+>/g, ' ')),
        at: e.timestamp_email || e.timestamp_created,
      }))
      .filter(t => t.text)
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  } catch (e) {
    console.warn('[replyAgent] email thread unreadable:', e.message);
    return null;
  }
}

// ── Times ───────────────────────────────────────────────────────────────────

/** Open times from Vincent's GHL calendar; Google free/busy if GHL can't answer. */
async function findReplySlots({ forReplyId = null } = {}) {
  if (String(process.env.REPLY_SLOTS_SOURCE || 'ghl').toLowerCase() === 'ghl') {
    try {
      const s = await require('./ghlCalendar').findSlots({ forReplyId });
      if (s && s.day) return s;
      console.warn('[replyAgent] GHL had no open times', s && s.unreadable && s.unreadable.length ? JSON.stringify(s.unreadable) : '');
    } catch (e) {
      console.warn('[replyAgent] GHL slots failed:', e.message);
    }
  }
  return require('./calendar').findMeetingSlots({ forReplyId }).catch(e => ({ day: null, error: e.message }));
}

/** findReplySlots() -> the {amSlot, pmSlot, day, time1, time2} shape the drafter reads. */
function toDraftSlots(open) {
  if (!open || !open.day) return null;
  return { amSlot: `${open.day} at ${open.time1} EST`, pmSlot: `${open.day} at ${open.time2} EST`, day: open.day, time1: open.time1, time2: open.time2, starts: open.starts || [] };
}

// ── Counts and lists ────────────────────────────────────────────────────────

const leadKey = (channel, reply) => channel === 'email'
  ? `email:${String(reply.email || '').toLowerCase()}`
  : `li:${String(reply.profile_url || reply.heyreach_conversation_id || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '')}`;

const ACTED = new Set(['SEND', 'BOOK', 'ASK_EMAIL', 'SNOOZE', 'CLOSE']);

async function counts(db, key, mode) {
  const out = { today: 0, toLead: 0 };
  try {
    const [day, lead] = await Promise.all([
      db.collection('reply_agent_log').where('day', '==', etDay()).limit(500).get(),
      db.collection('reply_agent_log').where('lead_key', '==', key).limit(50).get(),
    ]);
    const since = Date.now() - 7 * 864e5;
    out.today = day.docs.map(d => d.data()).filter(x => x.mode === mode && ACTED.has(x.action) && x.action !== 'CLOSE').length;
    out.toLead = lead.docs.map(d => d.data()).filter(x => {
      const at = x.created_at && x.created_at.toMillis ? x.created_at.toMillis() : 0;
      return x.mode === mode && ACTED.has(x.action) && at >= since;
    }).length;
  } catch (e) {
    console.warn('[replyAgent] counts unreadable:', e.message);
    out.today = Infinity; // can't count, so the caps fail closed
  }
  return out;
}

/** Clients and people Vincent or Aaron know: auto_reply_blocklist (profile url hash, email, or company). */
async function blocklisted(db, channel, reply) {
  try {
    const col = db.collection('auto_reply_blocklist');
    if (channel === 'linkedin' && reply.profile_url) {
      const { blockKey } = require('./autoReply');
      if ((await col.doc(blockKey(reply.profile_url)).get()).exists) return true;
    }
    if (reply.email) {
      const s = await col.where('email_lc', '==', String(reply.email).toLowerCase()).limit(1).get();
      if (!s.empty) return true;
    }
    if (reply.company_name) {
      const s = await col.where('company_lc', '==', String(reply.company_name).toLowerCase()).limit(1).get();
      if (!s.empty) return true;
    }
    return false;
  } catch (e) {
    console.warn('[replyAgent] blocklist unreadable:', e.message);
    return true; // fail closed
  }
}

// ── Doing it (live only) ────────────────────────────────────────────────────

function withSignoff(text, reply) {
  const { signerFor, applySignoff } = require('../lib/signer');
  const video = /video outbound/i.test(reply.campaign_name || '');
  return applySignoff(text, signerFor(reply.eaccount, video ? 'video' : ''));
}

async function send(channel, ref, reply, text) {
  if (!live()) throw new Error('mode changed before send');
  if (channel === 'linkedin') {
    const out = await axios.post(`${LOCAL()}/api/heyreach/reply`, { reply_id: ref.id, message: text }, { timeout: 60000, validateStatus: () => true });
    if (out.status !== 200 || !out.data || !out.data.ok) throw new Error((out.data && out.data.error) || `LinkedIn send failed (${out.status})`);
  } else {
    if (!reply.email_uuid || !reply.eaccount) throw new Error('no Instantly email id or inbox to reply from');
    const subj = String(reply.reply_subject || '').trim();
    await require('./instantly').replyToEmail(reply.email_uuid, reply.eaccount, withSignoff(text, reply), /^re:/i.test(subj) ? subj : `Re: ${subj || 'your note'}`);
  }
  await ref.update({ handled: true, handled_reason: 'reply_agent', handled_at: new Date(), sent_at: new Date(), sent_text: text, sent_via: `reply_agent_${channel}` }).catch(() => {});
}

async function execute(d, { channel, ref, reply, slots }) {
  const { db } = require('./db');
  switch (d.action) {
    case 'SEND':
    case 'ASK_EMAIL':
      await send(channel, ref, reply, d.text);
      if (d.kind === 'times' && slots && slots.starts) await require('./calendar').holdSlots(slots, { replyId: ref.id, name: reply.full_name || '' });
      return { sent: true };
    case 'BOOK': {
      const cal = require('./ghlCalendar');
      if (!(await cal.isFree(d.start, { forReplyId: ref.id }))) throw Object.assign(new Error('picked time is no longer open'), { toCard: true });
      if (!live()) throw new Error('mode changed before booking');
      const b = await cal.book({ name: reply.full_name || '', email: d.email, company: reply.company_name || '', start: d.start });
      await require('./calendar').releaseHolds(ref.id);
      await db.collection('replies').doc(ref.id).update({ tag: 'Meeting Booked', ghl_appointment_id: b.appointmentId, booked_start: new Date(d.start) }).catch(() => {});
      try {
        await send(channel, ref, reply, d.text);
      } catch (e) {
        // Booked but the confirmation didn't go: Vincent must know today.
        throw Object.assign(new Error(`BOOKED ${d.start} but the confirmation did not send: ${e.message}`), { booked: b });
      }
      return { sent: true, booked: b };
    }
    case 'SNOOZE':
      await send(channel, ref, reply, d.text);
      await require('./replyApprovals').snoozeReply({
        replyId: ref.id,
        until: new Date(d.until),
        note: `They said not now and we told them we'd reach back out in ${d.month}. It is ${d.month} now: write a short check-in that picks the thread back up and offers two times.`,
      });
      return { sent: true, snoozed_until: d.until };
    case 'CLOSE':
      await ref.update({ handled: true, handled_reason: 'reply_agent_closed', handled_at: new Date(), tag: 'Not Interested', subsequence: '' }).catch(() => {});
      if (channel === 'linkedin') await require('./autoReply').markSeen({ conversationId: reply.heyreach_conversation_id, accountId: reply.heyreach_account_id });
      return { closed: true };
    default:
      return {};
  }
}

// ── Entry point ─────────────────────────────────────────────────────────────

const PENDING = new Set(); // lead keys with a live send waiting out the delay
const DELAY_MS = () => {
  const lo = Number(process.env.REPLY_AGENT_DELAY_MIN_SEC ?? 120);
  const hi = Math.max(lo, Number(process.env.REPLY_AGENT_DELAY_MAX_SEC ?? 180));
  return Math.round((lo + Math.random() * (hi - lo)) * 1000);
};

/** Wait, then return a reason to hand this to a card instead of sending, or null. */
async function settle(db, key, ref, channel, reply) {
  if (PENDING.has(key)) return 'send_already_pending';
  PENDING.add(key);
  try {
    await new Promise(r => setTimeout(r, DELAY_MS()));
    if (!live()) return 'mode_changed';
    const now = (await ref.get()).data() || {};
    if (now.handled) return 'answered_meanwhile';
    const field = channel === 'linkedin' ? 'heyreach_conversation_id' : 'email';
    const val = channel === 'linkedin' ? reply.heyreach_conversation_id : reply.email;
    if (val) {
      const mine = now.created_at && now.created_at.toMillis ? now.created_at.toMillis() : 0;
      const snap = await db.collection('replies').where(field, '==', val).limit(50).get();
      const newer = snap.docs.some(x => {
        if (x.id === ref.id) return false;
        const c = x.data().created_at;
        return c && c.toMillis && c.toMillis() > mine;
      });
      if (newer) return 'newer_message';
    }
    return null;
  } catch (e) {
    console.warn('[replyAgent] settle check failed:', e.message);
    return 'settle_unreadable';
  } finally {
    PENDING.delete(key);
  }
}

/**
 * Decide (and in live mode, act on) one classified reply. Never throws.
 * @returns {{ handled: boolean, decision }} handled=true means no card is needed.
 */
async function run({ ref, reply, channel, cls, thread = null, facts = null, slots = null }) {
  const cfg = policy.config();
  if (cfg.mode === 'off') return { handled: false, decision: null };
  const { db } = require('./db');
  let d = null;
  let result = {};
  let error = null;
  try {
    const key = leadKey(channel, reply);
    const [c, blocked] = await Promise.all([counts(db, key, cfg.mode), blocklisted(db, channel, reply)]);
    d = policy.decide({ cls, channel, reply, thread, facts, slots, counts: c, blocklisted: blocked, cfg });
    // Their local time after our EST times when we know where they are (Vincent, 12/1).
    if (d && d.text) d.text = require('../lib/localTime').addLocalTimes(d.text, slots, require('../lib/localTime').locationOf(reply));
    // Shadow checks the picked time too (read only), so the log shows whether it would have booked.
    if (d.action === 'BOOK' && cfg.mode === 'shadow') {
      const free = await require('./ghlCalendar').isFree(d.start, { forReplyId: ref.id }).catch(() => false);
      if (!free) { d.action = 'TAP'; d.failed.push('time_not_open'); }
    }
    if (cfg.mode === 'live' && d.action !== 'TAP' && d.action !== 'PASS') {
      // Wait 2 to 3 minutes so it reads like a person (Vincent, 12/1), then
      // make sure nothing changed: answered by hand, a newer message from
      // them, or another send to this lead already waiting. Any of those = card.
      const why = await settle(db, key, ref, channel, reply);
      if (why) { d.failed.push(why); d.action = 'TAP'; }
    }
    if (cfg.mode === 'live' && d.action !== 'TAP' && d.action !== 'PASS') {
      try {
        result = await execute(d, { channel, ref, reply, slots });
      } catch (e) {
        error = e.message;
        d.failed.push(e.toCard ? 'time_not_open' : 'execute_failed');
        d.action = 'TAP';
        result = e.booked ? { booked: e.booked } : {};
      }
    }
    await db.collection('reply_agent_log').add({
      mode: cfg.mode,
      action: d.action,
      kind: d.kind,
      type: d.type,
      text: d.text || null,
      start: d.start || null,
      until: d.until || null,
      email_for_invite: d.email || null,
      failed_gates: d.failed,
      gates: d.gates,
      confidence: cls ? cls.confidence ?? null : null,
      example_sim: cls && cls.example_match ? cls.example_match.sim : null,
      channel,
      reply_id: ref.id,
      lead_key: key,
      full_name: reply.full_name || '',
      company_name: reply.company_name || '',
      reply_text: String(reply.reply_text || '').slice(0, 1000),
      account: channel === 'email' ? (reply.eaccount || '') : (reply.heyreach_account_name || ''),
      thread_turns: thread ? thread.length : null,
      result,
      error,
      day: etDay(),
      created_at: new Date(),
    });
    await ref.update({
      reply_agent: { mode: cfg.mode, action: d.action, kind: d.kind, text: d.text || null, failed_gates: d.failed.slice(0, 6), error, at: new Date() },
    }).catch(() => {});
    console.log(`[replyAgent] ${cfg.mode} ${d.action} for ${reply.full_name || reply.email || ref.id} (${d.type}${d.failed.length ? `; failed ${d.failed.join(',')}` : ''})${error ? ` ERROR ${error}` : ''}`);
  } catch (e) {
    console.warn('[replyAgent] run failed:', e.message);
    return { handled: false, decision: d };
  }
  const handled = cfg.mode === 'live' && !!d && ['SEND', 'BOOK', 'ASK_EMAIL', 'SNOOZE', 'CLOSE'].includes(d.action);
  return { handled, decision: d, error };
}

module.exports = { withSignoff, run, linkedinThread, emailThread, stripQuoted, findReplySlots, toDraftSlots, leadKey };
