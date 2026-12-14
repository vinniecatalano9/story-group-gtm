// lib/replyAgentPolicy.js: what the reply agent may do on its own (v2, Vincent's decisions 2026-11-30).
//
// Plain code, no model calls. The drafter (services/replyClassifier.js)
// classifies and drafts; this decides whether that goes out with no tap.
// Every gate must pass for an automatic action; any miss sends the reply to
// Vincent's phone as a normal Reply Bot card, with the failed gates recorded.
// Spec: story-group-gtm-engine/auto-reply/BUILD_SPEC.md.
//
// Actions:
//   SEND        send `text` now
//   BOOK        book `start` on Vincent's GHL calendar, then send the confirmation
//   ASK_EMAIL   they picked a time on LinkedIn with no email yet: ask for it
//   SNOOZE      send the maybe-later line, then park the thread until `until`
//   CLOSE       no reply, close the thread
//   PASS        leave it to the existing flow (out of office, bounce)
//   TAP         Vincent decides (a normal card)

const CLOSE_LINE = "No worries. Best of luck, and please reach out if you're ever looking for something like this in the future.";
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Classification -> what the bot does. Anything not here is a tap.
const AUTO = {
  interested:     { kind: 'times' },
  picked_time:    { kind: 'book' },
  timing_objection: { kind: 'maybe_later' },
  soft_no:        { kind: 'close_line' },
  not_interested: { kind: 'no_reply' },
  referral:       { kind: 'draft' },      // wrong person macro
  cost_question:  { kind: 'price' },
  guarantee:      { kind: 'draft' },
  send_info:      { kind: 'draft' },
  more_info:      { kind: 'draft' },
  why_reach_out:  { kind: 'draft' },
  question_other: { kind: 'repeat' },     // only when we've answered one like it before
  ooo:            { kind: 'pass' },
  bounce:         { kind: 'pass' },
};
// Referral partners (Aaron's partner campaign) have their own lines for
// partnership questions, so only these go out on their own there.
const REFERRAL_LANE_OK = new Set(['interested', 'picked_time', 'timing_objection', 'soft_no', 'not_interested', 'referral', 'ooo', 'bounce']);

// Hard blocks that don't trust the model.
const KNOWN_RELATIONSHIP = /great (to|meeting) (see|hear from|meet|connect with) you|good to (see|hear from) you|nice (meeting|to meet) you|how'?s the family|as we discussed|met you at|we met|last week at|catch up|our account|our retainer|our contract|our invoice|your team (sent|did)|working with you/i;
const MEDIA_OR_DEAL = /\b(journalist|reporter|editor|producer|podcast host|acqui\w*|investor|investment|private equity|family office|lawyer|attorney|legal|cease|lawsuit|sue)\b/i;
const TEAM = /^(vincent catalano|mckenna moonan|aaron evans|lydia fisher|michelle brown|annette fildisis|schneider jean|safaque)/i;
const DASH = /[–—]|\s-\s/;
const PLACEHOLDER = /\[[^\]]*\]|\{\{[^}]*\}\}/;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

function list(v, fallback) {
  return String(v ?? fallback).split(',').map(s => s.trim()).filter(Boolean);
}

function config(env = process.env) {
  const mode = String(env.REPLY_AGENT_MODE || 'shadow').toLowerCase();
  return {
    mode: ['off', 'shadow', 'live'].includes(mode) ? mode : 'off',
    types: list(env.REPLY_AGENT_TYPES, Object.keys(AUTO).join(',')),
    channels: list(env.REPLY_AGENT_CHANNELS, 'linkedin,email'),
    minConfidence: Number(env.REPLY_AGENT_MIN_CONFIDENCE || 0.85),
    // Closing with nothing sent ("we're ok for now", a flat no) needs less
    // certainty than sending words (Vincent, 12/13: Adam Greene sat at 0.82).
    closeMinConfidence: Number(env.REPLY_AGENT_CLOSE_MIN_CONFIDENCE || 0.75),
    repeatMinSim: Number(env.REPLY_AGENT_REPEAT_SIM || 0.55),
    dailyCap: Number(env.REPLY_AGENT_DAILY_CAP || 40),
    perLeadCap: Number(env.REPLY_AGENT_PER_LEAD_CAP || 3), // automatic actions per lead per 7 days
    maxChars: Number(env.REPLY_AGENT_MAX_CHARS || 700),
  };
}

const first = s => String(s || '').trim().split(/\s+/)[0] || '';

// Vincent's exact lines (12/1 price, 11/30 wrong person). Code writes them so the model can't drift.
const ASK_TIMES = slots => (slots && slots.day ? `Does ${slots.day} at ${slots.time1} or ${slots.time2} EST work?` : 'What day this week works for a quick call?');
// PR price, first ask (Vincent, 2026-12-01): the real starting number plus the smaller way in, then two times.
// A second push is not on this list: it comes to Vincent.
// The words live in config/approved_pricing.json (one approved source, Vincent 12/6).
const pricing = require('./approvedPricing');
const PRICE_LINES = (name, slots) => [
  pricing.prLine(name),
  `${pricing.prFollow} ${ASK_TIMES(slots)}`,
];
// Video price (Vincent, 2026-12-04, Content Kickstart): $5,500 a month for clips cut from
// footage they film, and the fly-out as a one time $10,000. Then two real times. Never ad
// spend or other packages; the only job is the call.
const VIDEO_PRICE_LINES = (name, slots) => [
  pricing.videoLine(name),
  `${pricing.videoFollow} ${ASK_TIMES(slots)}`,
];
const isVideoThread = (cls, reply) => (cls && cls.offer === 'video') || /video outbound/i.test((reply && reply.campaign_name) || '');
function wrongPersonLine(company) {
  let co = String(company || '').trim();
  try { co = require('./normalize').cleanCompanyName(co) || co; } catch (e) { /* keep raw */ }
  const whose = co ? `${co}'s` : 'your';
  return `Appreciate you saying so. Who's the right person to talk to about ${whose} press and visibility? Happy to go straight to them.`;
}
// "Is this AI?" (Vincent, 12/13): never answered by the bot, it comes to
// him flagged. Only their own words are checked, not our quoted email below.
const ASKS_IF_BOT = /\b(are you|is this|is that|this is|that'?s|you'?re|it'?s|sounds like|was this|is it|am i talking to|talking to)\b[^.?!\n]{0,40}?\b(an? )?(ai|a\.i\.|bot|robot|chat ?gpt|automated|auto[- ]?(reply|response|message|email)|real person|human)\b|\bai[- ](generated|written|delivery|message|email|bot)\b|\b(real|actual|live) (person|human)\b/i;
const ownWords = t => String(t || '').split(/\n\s*>|\bOn (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,[^\n]*?wrote:|\bFrom: |_{8,}/)[0];
const asksIfBot = t => ASKS_IF_BOT.test(ownWords(t));
// They pointed us at someone by name or email: Vincent takes it from there.
const NAMES_CONTACT = /@|reach out to|contact (him|her|them|our)|talk to|speak (with|to)|connect with|cc'?d|copied/i;
// Moving a meeting that already exists is Vincent's.
const RESCHEDULE = /\bre-?schedul|schedule (has )?changed|move (our|the) (call|meeting)|push (our|the) (call|meeting)|instead\b|cancel/i;
const DOWS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** "March 2027" (or "March") -> the 1st of that month at noon UTC, always in the future. Default 3 months out. */
function followUpDate(followUpMonth, now = new Date()) {
  const m = String(followUpMonth || '').match(/([A-Za-z]+)(?:\s+(\d{4}))?/);
  const idx = m ? MONTHS.findIndex(x => x.toLowerCase().startsWith(m[1].toLowerCase().slice(0, 3))) : -1;
  if (idx < 0) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 3, 1, 15));
    return { date: d, month: MONTHS[d.getUTCMonth()], defaulted: true };
  }
  let y = m[2] ? Number(m[2]) : now.getUTCFullYear();
  let d = new Date(Date.UTC(y, idx, 1, 15));
  // "In January" said in December means next January. The 1st of this month counts as past.
  while (d <= now) d = new Date(Date.UTC(++y, idx, 1, 15));
  return { date: d, month: MONTHS[idx], defaulted: false };
}

/** "2026-12-03T11:00" Eastern wall time -> Date, or null. */
function parseET(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return null;
  const z = require('./zoned');
  return z.instant('America/New_York', +m[1], +m[2], +m[3], +m[4], +m[5]);
}

/** Their email: the model's read, then anything in their message or their turns of the thread. */
function theirEmail({ cls, reply, thread }) {
  if (reply && reply.email) return reply.email;
  const fromModel = String((cls && cls.their_email) || '').trim();
  if (EMAIL_RE.test(fromModel)) return fromModel.match(EMAIL_RE)[0];
  const theirs = [String((reply && reply.reply_text) || ''), ...(thread || []).filter(t => t.from === 'them').map(t => t.text)];
  for (const t of theirs.reverse()) {
    const m = String(t || '').match(EMAIL_RE);
    if (m && !/storygroup\.io$/i.test(m[0])) return m[0];
  }
  return '';
}

/** Draft text as it would go out: "Message N:" labels off, blocks split by blank lines. */
function clean(draft) {
  return String(draft || '').split(/\n{2,}/).map(b => b.replace(/^Message\s*\d+\s*:\s*/i, '').trim()).filter(Boolean).join('\n\n');
}

/**
 * Decide one reply. Pure: everything it needs is passed in.
 *
 * @param cls      classifyReply() result
 * @param channel  'linkedin' | 'email'
 * @param reply    the replies doc (full_name, first_name, reply_text, email, company_name, lane)
 * @param thread   [{ from: 'us'|'them', text }] oldest first, or null when unreadable
 * @param facts    { lastFromThem } for LinkedIn (null when the thread couldn't be read)
 * @param slots    GHL slots { day, time1, time2, starts } or null
 * @param counts   { today, toLead } automatic actions already taken
 * @param blocklisted  on auto_reply_blocklist (clients, people we know)
 * @returns { action, kind, text, start, until, gates, failed }
 */
function decide({ cls, channel, reply = {}, thread = null, facts = null, slots = null, counts = {}, blocklisted = false, cfg = config(), now = new Date() }) {
  const gates = [];
  const gate = (name, pass, why) => gates.push({ gate: name, pass: !!pass, why });
  const type = (cls && cls.classification) || 'unknown';
  // A yes to the video clip sends the clip (videoSendDraft), not times alone.
  const isVideo = !!cls && cls.suggested_macro === 'SEND_VIDEO';
  const rule = isVideo ? { kind: 'video' } : AUTO[type];
  const kind = rule ? rule.kind : 'tap';
  const text = String(reply.reply_text || '');
  const lane = reply.lane || '';
  const name = first(reply.first_name || reply.full_name);
  const out = { action: 'TAP', kind, type, text: null, start: null, until: null, month: null, email: '' };

  gate('mode', cfg.mode !== 'off', `mode is ${cfg.mode}`);
  gate('channel', cfg.channels.includes(channel), `channel ${channel}`);
  gate('classified', !!cls && !cls.failed, cls && cls.failed ? 'classification failed' : 'ok');
  gate('type_auto', !!rule, `classified ${type}`);
  gate('type_enabled', !!rule && cfg.types.includes(type), `enabled: ${cfg.types.join(',')}`);

  // Out of office and bounces keep today's handling (snooze to their return date).
  if (rule && rule.kind === 'pass') {
    const failed = gates.filter(g => !g.pass).map(g => g.gate);
    return { ...out, action: failed.length ? 'TAP' : 'PASS', gates, failed };
  }

  const closing = kind === 'close_line' || kind === 'no_reply';
  const bar = closing ? cfg.closeMinConfidence : cfg.minConfidence;
  gate('confidence', Number(cls && cls.confidence) >= bar, `confidence ${cls && cls.confidence}, needs ${bar}`);
  gate('not_known', !(cls && cls.known_relationship) && !KNOWN_RELATIONSHIP.test(text) && !blocklisted && !TEAM.test(reply.full_name || ''),
    'client, someone we know, or on the do-not-auto list');
  gate('no_media_or_deal', !MEDIA_OR_DEAL.test(text), 'media, investor, acquisition or legal words');
  gate('not_asking_if_bot', !asksIfBot(text), 'they asked if this is AI or automated: Vincent answers');
  gate('lane', lane !== 'referral' || REFERRAL_LANE_OK.has(type), `lane ${lane || 'client'}`);
  // On LinkedIn the thread must show their message last; otherwise it is stale
  // or someone already answered in HeyReach.
  // Email: Instantly's thread lookup is rate limited (20 a minute); unread means a tap, never a blind send.
  gate('thread_read', channel === 'linkedin' ? (!!facts && facts.lastFromThem) : Array.isArray(thread), channel === 'linkedin' ? (facts ? `last from them ${facts.lastFromThem}` : 'thread not read') : (Array.isArray(thread) ? 'ok' : 'email thread not read'));
  gate('not_repeat', !(cls && cls.answered_before) || ['picked_time', 'not_interested', 'soft_no', 'timing_objection'].includes(type), 'we already answered this in the thread');
  gate('daily_cap', (counts.today || 0) < cfg.dailyCap, `${counts.today || 0} today, cap ${cfg.dailyCap}`);
  gate('per_lead_cap', (counts.toLead || 0) < cfg.perLeadCap, `${counts.toLead || 0} to this lead in 7 days, cap ${cfg.perLeadCap}`);

  // What would go out.
  const draft = clean(cls && cls.draft_response);
  let action = 'SEND';
  let msg = '';
  switch (kind) {
    case 'times': {
      // They named when they're free ("next week Monday or Tuesday"): the offered day has to be one of theirs.
      const theirDays = DOWS.filter(d => new RegExp(`\\b${d}`, 'i').test(text));
      const vague = /\b(next|this) week|later (this|next)|after the|week of\b/i.test(text);
      gate('fits_their_days', (!theirDays.length || (slots && slots.day && theirDays.includes(String(slots.day).split(',')[0].toLowerCase()))) && !vague, theirDays.length || vague ? `they named ${theirDays.join('/') || 'a week'}` : 'ok');
      gate('real_times', !!(slots && slots.day), slots && slots.day ? `${slots.day} ${slots.time1}/${slots.time2}` : 'no open GHL times');
      if (channel === 'linkedin') {
        msg = slots && slots.day ? `Great. Are you free ${slots.day} at ${slots.time1} or ${slots.time2} EST?` : '';
      } else {
        msg = draft;
        gate('draft_has_times', !!(slots && slots.day && draft.includes(slots.day) && draft.includes(slots.time1) && draft.includes(slots.time2)), 'email draft must carry both real times');
      }
      break;
    }
    case 'book': {
      action = 'BOOK';
      const start = parseET(cls && cls.picked_time_et);
      gate('picked_time', !!start, `picked ${cls && cls.picked_time_et}`);
      gate('not_reschedule', !RESCHEDULE.test(text), 'moving an existing meeting');
      // The picked day must be named somewhere we can see: their message or our offer in the thread.
      // "I'm free at 2" with no day on the table is a guess.
      if (start) {
        const pz = require('./zoned').parts(start, 'America/New_York');
        const said = [text, ...(thread || []).slice(-4).map(t => t.text)].join('\n').toLowerCase();
        const named = said.includes(DOWS[pz.dow]) || said.includes(`${MONTHS[pz.m - 1].toLowerCase()} ${pz.d}`) || said.includes(`${pz.m}/${pz.d}`) || /\b(today|tomorrow)\b/.test(said);
        gate('day_named', named, `${DOWS[pz.dow]} ${pz.m}/${pz.d} not named in the thread`);
      }
      gate('time_ahead', !!start && start.getTime() - now.getTime() >= 2 * 3600e3 && start.getTime() - now.getTime() <= 30 * 864e5, 'at least 2 hours and at most 30 days out');
      out.start = start ? start.toISOString() : null;
      out.email = theirEmail({ cls, reply, thread });
      if (!out.email) {
        // LinkedIn with no email yet: ask, book when it arrives (the next reply
        // reads the thread, so the picked time is still there).
        action = channel === 'linkedin' ? 'ASK_EMAIL' : 'BOOK';
        msg = "Great. What's the best email for the invite?";
        gate('has_email', channel === 'linkedin', 'no email for the invite');
      } else {
        msg = start ? `Great, just sent you an invite for ${require('../services/ghlCalendar').label(start)} EST.` : '';
      }
      break;
    }
    case 'maybe_later': {
      action = 'SNOOZE';
      const f = followUpDate(cls && cls.follow_up_month, now);
      out.until = f.date.toISOString();
      out.month = f.month;
      msg = `No worries${name ? ` ${name}` : ''}, I'll reach back out in ${f.month}.`;
      break;
    }
    case 'video': {
      msg = draft;
      const video = process.env.VIDEO_EXAMPLE_URL || 'https://storygroup.wistia.com/folders/3k8j9ulubk';
      gate('has_clip', draft.includes(video), 'video yes without the clip link');
      gate('real_times', !!(slots && slots.day && draft.includes(slots.day) && draft.includes(slots.time1) && draft.includes(slots.time2)), 'clip message must carry both real times');
      break;
    }
    case 'close_line':
      // "We're ok for now" and every other soft no: no reply, just close it
      // (Vincent, 12/13: "There's no reason for us to respond"). The close
      // line it used to send for a door-open no is retired.
      action = 'CLOSE';
      break;
    case 'no_reply':
      action = 'CLOSE';
      break;
    case 'price':
      {
        const lines = isVideoThread(cls, reply) ? VIDEO_PRICE_LINES(name, slots) : PRICE_LINES(name, slots);
        msg = channel === 'linkedin' ? lines.join('\n\n') : lines.join(' ');
      }
      break;
    case 'repeat':
      msg = draft;
      gate('answered_like_before', !!(cls && cls.example_match && cls.example_match.sim >= cfg.repeatMinSim), `closest past reply similarity ${cls && cls.example_match ? cls.example_match.sim : 'none'}`);
      break;
    case 'draft':
      if (type === 'referral') {
        gate('no_named_contact', !NAMES_CONTACT.test(text), 'they named someone to contact');
        msg = wrongPersonLine(reply.company_name);
      } else msg = draft;
      break;
    default:
      msg = draft;
  }

  if (action !== 'CLOSE') {
    gate('has_text', !!msg.trim(), 'nothing to send');
    gate('no_placeholder', !PLACEHOLDER.test(msg), 'unfilled [placeholder] or {{field}}');
    gate('no_dash', !DASH.test(msg), 'has a dash');
    gate('length', msg.length <= cfg.maxChars, `${msg.length} chars`);
    const urls = msg.match(/https?:\/\/\S+/g) || [];
    const video = (process.env.VIDEO_EXAMPLE_URL || 'https://storygroup.wistia.com/folders/3k8j9ulubk');
    gate('no_link', urls.every(u => u.startsWith(video)), 'a link other than the video clip');
    // Any time the draft offers must be a real open time (a stray "Thursday at 2" is a guess).
    // Skip their local times in parentheses, e.g. "(11 AM or 1 PM MST)": the
    // classifier adds them after the EST times, and they're never EST slots.
    const offered = msg.replace(/\([^()]*\b(?:AM|PM)\b[^()]*\)/gi, '').match(/\b\d{1,2}(?::\d{2})?\s?(?:AM|PM)\b/gi) || [];
    if (kind !== 'times' && kind !== 'book' && offered.length) {
      const real = slots && slots.day ? [slots.time1, slots.time2].map(t => t.replace(/\s/g, '').toUpperCase()) : [];
      gate('times_are_real', !!(slots && slots.day && msg.includes(slots.day) && offered.every(t => real.includes(t.replace(/\s/g, '').toUpperCase()))), 'offers times that are not the real open times');
    }
  }

  const failed = gates.filter(g => !g.pass).map(g => g.gate);
  return { ...out, action: failed.length ? 'TAP' : action, kind, text: action === 'CLOSE' ? null : msg, gates, failed };
}

module.exports = { config, decide, followUpDate, parseET, theirEmail, clean, AUTO, CLOSE_LINE, asksIfBot };
