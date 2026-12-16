// services/callHold.js — no follow up while Vincent is on the phone with a lead,
// or after they've talked (Vincent, 12/15: "they don't want a text if we're calling").
//
// The transcript sets a call's outcome, but that takes 20 to 35 minutes, and a
// new lead's first text goes 10 minutes after the first email. So right before
// any intro text or email after Email 1 goes out, look at the RingCentral line:
//   - any call live right now, or the Call button tapped in the last 10 minutes: wait
//   - a live call seen in the last 5 minutes: wait (the call log lags a little)
//   - a call of a minute or more with this lead, in or out: wait until there's an
//     outcome. A voicemail clears itself once it's read (cadenceCalls.js), or
//     Vincent taps "No answer, keep going" on the call page.
// A shorter call (no answer, quick voicemail) doesn't hold: call, then text.
// Only the number on the lead is matched; "We talked" on the page covers the rest.

const z = require('../lib/zoned');
const rc = require('./ringcentral');

const toDate = v => (v ? (v.toDate ? v.toDate() : new Date(v)) : null);
const ms = v => +(toDate(v) || 0);
const CT = 'America/Chicago';
const TALK_SECONDS = 60;
const TAP_MIN = 10;
const ENDED_MIN = 5;
const LOOKBACK_HOURS = 24 * 5; // a Friday call still holds Monday's round, holidays included
const ASK_AFTER_MIN = 120;
const CHECK_DOWN_MIN = 60; // RingCentral unreadable this long: stop waiting on it

/** When they last talked with no outcome yet, or null. Pure. */
function openTalk(lead, log = []) {
  const num = rc.toE164(lead.phone);
  const after = Math.max(ms(lead.talk_cleared_to), ms(lead.track_started_at));
  const at = [
    ms(lead.talk_marked_at),
    ...(lead.call_tries || []).filter(t => (t.seconds || 0) >= TALK_SECONDS).map(t => ms(t.at)),
    ...log.filter(c => num && c.other === num && c.duration >= TALK_SECONDS).map(c => ms(c.at)),
  ].filter(t => t > after);
  return at.length ? new Date(Math.max(...at)) : null;
}

/** Why this lead's follow up waits, or null. `line` is { live, log }. Pure. */
function decide(lead, line, now = new Date()) {
  if (line.live.length) return { why: "you're on a call right now", live: true };
  if (now - ms(lead.call_placed_at) < TAP_MIN * 6e4) return { why: 'you just called them' };
  if (now - ms(lead.call_live_at) < ENDED_MIN * 6e4) return { why: 'a call just ended' };
  const talk = openTalk(lead, line.log);
  if (talk) return { why: `you talked ${z.parts(talk, CT).m}/${z.parts(talk, CT).d} at ${z.clock(talk, CT)} CT, no outcome yet`, talk };
  return null;
}

// One look at the line serves every lead due in the same minute (RingCentral
// allows about 10 of these reads a minute).
let _line = { at: 0, p: null };
function readLine() {
  if (_line.p && Date.now() - _line.at < 40 * 1000) return _line.p;
  const p = (async () => ({
    live: await rc.liveCalls(),
    log: await rc.voiceCalls(new Date(Date.now() - LOOKBACK_HOURS * 36e5).toISOString()),
  }))();
  _line = { at: Date.now(), p };
  p.catch(() => { if (_line.p === p) _line = { at: 0, p: null }; });
  return p;
}

/** The live check before a send. `waitingSince` is when the message was queued. */
async function check(lead, { waitingSince = null } = {}) {
  const cadence = require('./cadence');
  if (!rc.isConfigured()) return null;
  const now = new Date();
  let line;
  try {
    line = await readLine();
  } catch (e) {
    console.warn('[callHold] RingCentral check failed:', e.message);
    const known = decide(lead, { live: [], log: [] }, now);
    if (known) return known;
    return waitingSince && now - toDate(waitingSince) > CHECK_DOWN_MIN * 6e4 ? null : { why: "couldn't check your phone line, trying again" };
  }
  const hold = decide(lead, line, now);
  if (!hold) return null;
  const num = rc.toE164(lead.phone);
  if (hold.live && line.live.some(c => c.other === num || now - ms(lead.call_placed_at) < 90 * 6e4)) await cadence.saveLead(lead.email, { call_live_at: now });
  // Nobody has said how it went: ask once per call.
  if (hold.talk && now - hold.talk > ASK_AFTER_MIN * 6e4 && ms(lead.talk_asked_at) < +hold.talk) {
    await cadence.saveLead(lead.email, { talk_asked_at: now });
    const url = await require('./callList').makeLink([lead.email]);
    await cadence.needsYou('say how the call went', `📞 You were on the phone with <b>${cadence.esc(cadence.fullName(lead))}</b> (${z.clock(hold.talk, CT)} CT) and there's no outcome yet. Their follow ups are paused until you pick one.`, { reply_markup: { inline_keyboard: [[{ text: 'Say how it went', url }]] } });
  }
  return hold;
}

const forget = () => { _line = { at: 0, p: null }; }; // tests

module.exports = { check, decide, openTalk, forget, TALK_SECONDS };
