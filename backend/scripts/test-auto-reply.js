// Ad lead replies that go out on their own (Vincent, 12/20): a request for a time,
// "what are you about?", and a time of their own that got taken, plus everything
// that must still be held for him, and the daily held-draft alert.
// In-memory Firestore, fake Gmail (child_process), fake calendar (googleapis),
// fake Claude, mailer, texts, Clearout and Telegram: nothing leaves this machine.
// The three real cases use the reply texts from the Ad Leads timelines.
// Run: node scripts/test-auto-reply.js
const path = require('path');
const fs = require('fs');
const cp = require('child_process');
const root = p => require.resolve(path.join(__dirname, '..', p));
function stub(rel, exports) { const p = root(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; }

// ── In-memory Firestore ──────────────────────────────────────────────────────
const store = {};
const col = name => (store[name] = store[name] || new Map());
let autoId = 0;
function applyUpdate(obj, data) {
  for (const [k, v] of Object.entries(data)) {
    if (v && Array.isArray(v.elements)) obj[k] = [...(obj[k] || []), ...v.elements]; // arrayUnion
    else obj[k] = v;
  }
}
function docRef(name, id) {
  return {
    id,
    get: async () => ({ id, exists: col(name).has(id), data: () => col(name).get(id) }),
    set: async (d, o) => { col(name).set(id, o && o.merge ? { ...(col(name).get(id) || {}), ...d } : { ...d }); },
    update: async d => { if (!col(name).has(id)) throw new Error(`no doc ${name}/${id}`); applyUpdate(col(name).get(id), d); },
    delete: async () => { col(name).delete(id); },
  };
}
function query(name, filters) {
  const val = v => (v && v.toDate ? v.toDate() : v);
  return {
    where: (f, op, v) => query(name, [...filters, [f, op, v]]),
    get: async () => {
      const docs = [...col(name).entries()].filter(([, d]) => filters.every(([f, op, v]) => {
        const x = val(d[f]);
        return op === '==' ? x === v : op === '>' ? x > v : true;
      })).map(([id, d]) => ({ id, data: () => d, ref: docRef(name, id) }));
      return { docs, size: docs.length, empty: !docs.length };
    },
  };
}
const db = {
  collection: name => ({
    doc: id => docRef(name, id || `auto${++autoId}`),
    add: async d => { const id = `auto${++autoId}`; col(name).set(id, { ...d }); return docRef(name, id); },
    where: (f, op, v) => query(name, [[f, op, v]]),
    get: () => query(name, []).get(),
  }),
};
stub('services/db.js', { db, addLog: async () => {} });

// ── Fake Gmail: cadence.js shells out to gmail_inbox.py through child_process ─
let inbox = [];      // replies the next checkReplies() will find
let sentMail = [];   // Gmail Sent Mail (hand-sent answers)
let sentFail = false; // Sent Mail can't be read
cp.execFile = (cmd, args, opts, cb) => ({
  stdin: {
    end: s => {
      const req = JSON.parse(s);
      const out = req.op === 'replies' ? { ok: true, messages: inbox } : req.op === 'bounces' ? { ok: true, bounces: [] }
        : req.op === 'sent' ? (sentFail ? { ok: false, error: 'imap down' } : { ok: true, messages: sentMail })
        : req.op === 'last_sent' ? (sentFail ? { ok: false, error: 'imap down' } : { ok: true, message: sentMail.filter(m => m.body && (m.to || []).includes(req.to)).sort((a, b) => new Date(b.date) - new Date(a.date))[0] || null }) : req.op === 'signature' ? { ok: true, html: '' } : { ok: false, error: `op ${req.op}` };
      setImmediate(() => cb(null, JSON.stringify(out)));
    },
  },
});

// ── Fake calendar: the real calendarBusy and planOffer run on these events ───
let events = [];          // { start: Date, end: Date }
let calendarDown = false;
require.cache[require.resolve('googleapis')] = { exports: { google: {
  auth: { GoogleAuth: function () {} },
  calendar: () => ({ events: { list: async ({ timeMin, timeMax }) => {
    if (calendarDown) throw new Error('calendar is down');
    const lo = new Date(timeMin), hi = new Date(timeMax);
    return { data: { items: events.filter(e => e.start < hi && e.end > lo).map(e => ({ status: 'confirmed', start: { dateTime: e.start.toISOString() }, end: { dateTime: e.end.toISOString() } })) } };
  } } }),
} } };

// ── Fakes for everything else that would leave the machine ───────────────────
const sent = { email: [], sms: [], drafts: [], pings: [], clearout: [] };
const calls = { label: 0, own: 0, triage: 0 };
let labelAnswers = {};    // reply text fragment -> label
let ownAnswers = {};      // reply text fragment -> ISO time of their own
let triageCategory = 'other';
let mailFail = false;
stub('services/claude.js', {
  claudeJSON: async prompt => {
    const reply = (/<<<REPLY\n([\s\S]*?)\nREPLY>>>/.exec(prompt) || [])[1] || ''; // match on their words, not the instructions
    const find = m => Object.keys(m).find(k => reply.includes(k));
    if (prompt.includes('so code can decide whether a plain answer')) {
      calls.label++;
      const k = find(labelAnswers);
      return k ? labelAnswers[k] : { kind: 'hold', only_ask: false, emotional: false, sure: true, why: 'no canned label in the test' };
    }
    if (prompt.includes('Did they name ONE specific day and time')) {
      calls.own++;
      const k = find(ownAnswers);
      return { time: k ? ownAnswers[k] : null };
    }
    if (prompt.includes('Decide whether their reply books one of those times')) return { pick: null, which: [], why: '' };
    if (prompt.includes("Read the lead's reply, sort it")) { calls.triage++; return { category: triageCategory, defer_until: null, emotional: false, why: 'test', draft: 'Hey there,\n\nHeld draft.\n\nBest,\nVincent' }; }
    return null;
  },
});
stub('services/mailer.js', { sendAsVincent: async m => { if (mailFail) throw new Error('SMTP is down'); sent.email.push(m); return { messageId: `<m${sent.email.length}@x>` }; } });
stub('services/gmailDraft.js', { createGmailDraft: async d => { sent.drafts.push(d); return true; } });
stub('services/ringcentral.js', {
  sendSms: async (to, text) => { sent.sms.push({ to, text }); return { id: sent.sms.length, messageStatus: 'Queued' }; },
  FAILED_STATUSES: ['SendingFailed', 'DeliveryFailed'], isStop: () => false, toE164: x => x, isNumberFailure: () => false, isConfigured: () => false,
});
stub('services/replyApprovals.js', { tg: async (method, body) => { sent.pings.push(body.text); return {}; } });
stub('services/leadForm.js', { canTextConsent: () => true, textBlock: () => '' });
stub('services/clearout.js', { verifyEmail: async e => { sent.clearout.push(e); return { status: 'valid', desc: 'Success', at: new Date() }; }, checkUsageAlert: async () => {} });

process.env.CADENCE_MODE = 'live';
process.env.CADENCE_SIGNATURE_HTML = '<i>sig</i>';
process.env.AUTOBOOK_SCRIPT_URL = 'http://stub.local/script';
process.env.AUTOBOOK_SECRET = 'stub';
for (const k of ['CADENCE_REPLY_TEST_TO', 'CADENCE_REPLY_TEST_SMS', 'CADENCE_AUTO_REPLY', 'AUTOBOOK_MODE', 'CADENCE_TRIAGE', 'HELD_DRAFT_ALERT', 'HELD_DRAFT_ALERT_HOURS']) delete process.env[k];
let scriptAnswer = { ok: true, event_id: 'ev1', meet_link: 'https://meet.example/x' };
global.fetch = async () => ({ status: 200, text: async () => JSON.stringify(scriptAnswer) });

const slots = require('../services/cadenceSlots');
const cadence = require('../services/cadence');
const auto = require('../services/cadenceAutoReply');
const alertJob = require('../cron/heldDraftAlert');
const { ELEVATOR_PITCH } = require('../lib/elevatorPitch');
const z = require('../lib/zoned');

let fail = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const ET = 'America/New_York', CT = 'America/Chicago';
const now = new Date();
const reset = () => { for (const k of Object.keys(sent)) sent[k] = []; for (const k of Object.keys(calls)) calls[k] = 0; mailFail = false; };
const wipe = () => { for (const k of Object.keys(store)) store[k].clear(); events = []; inbox = []; sentMail = []; sentFail = false; calendarDown = false; labelAnswers = {}; ownAnswers = {}; triageCategory = 'other'; };
const SEND_TIMES = { kind: 'send_times', only_ask: true, emotional: false, sure: true, why: 'wants a call, asks for times' };
const dash = /[–—]| - /;

function addLead(email, first, extra = {}) {
  const lead = { email, first_name: first, state: 'replied', running: false, track: 'intro', tz: ET, phone: '+15555550123',
    email1_sent_at: new Date(now - 10 * 864e5), replied_at: new Date(now - 864e5), timeline: [], steps_done: {},
    email_check: { status: 'valid', at: new Date(now - 864e5) },
    thread: { first_message_id: `<e1-${first}@x>`, references: [`<e1-${first}@x>`], subject: 'Your Story Group request' }, ...extra };
  col('ad_leads').set(email, lead);
  return lead;
}
const msg = (from, text, id) => ({ from, subject: 'Re: Your Story Group request', date: new Date(Date.now() - 60e3).toISOString(), message_id: id, snippet: text, auto: false });
const heldDrafts = () => sent.drafts.length;
const day2 = z.weekdayOnOrAfter(z.addDays((p => ({ y: p.y, m: p.m, d: p.d }))(z.parts(now, CT)), 2)); // a business day, 2+ days out
const requested = z.instant(ET, day2.y, day2.m, day2.d, 12, 0); // noon ET = 11am CT
const clock = (t, tz) => z.clock(t, tz);
const holdsOf = email => [...col('slot_holds').values()].filter(h => h.reply_id === `cadence:${email}`).map(h => h.start.getTime()).sort();
const isEarlyCT = t => { const p = z.parts(new Date(t), CT); return p.h * 60 + p.min < 9 * 60 + 30; };

// The reply texts, as they sit on the timelines (Jeffrey's and Judy's keep their real quoted tails).
const JEFFREY = `I apologize for the lack of communication. It was due to my Internet
service being down at the same time as my phone being broken. I had no
ability to contact anyone and everything is piled up. I would like to have
a call. That sounds pretty cool. Once I again I apologize for the delay. I
will try to keep up with my emails and such, please return with a time that
works for you.
Thank you, Jeffrey S. Felt

On Tue, Dec 15, 2026, 9:50 AM Vincent Catalano <vincent@storygroup.io>
wrote:`;
const JUDY = 'What are you about ?\n\nGet Outlook for iOS<https://aka.ms/o0ukef>\n________________________________';
const SHANNON = 'I can do Monday at 12 noon';

(async () => {
  // ═══ 1. The three real cases, through checkReplies() ═══════════════════════
  console.log('\n── The three real cases, read from a fake Gmail inbox ──');
  wipe(); reset();
  addLead('sirfejery@gmail.com', 'Jeffrey', { tz: 'America/Los_Angeles' });
  addLead('learn@pathwaytowealth.org', 'Judy', { tz: CT });
  addLead('shannonhouck78@gmail.com', 'Shannon', { tz: ET });
  events = [{ start: requested, end: new Date(requested.getTime() + 30 * 6e4) }]; // another lead booked her noon
  labelAnswers = { 'please return with a time': SEND_TIMES, 'What are you about': { kind: 'who_are_you', only_ask: true, emotional: false, sure: true, why: 'asks what we do' },
    'Monday at 12 noon': { kind: 'own_time_only', only_ask: true, emotional: false, sure: true, why: 'named a time' } };
  ownAnswers = { 'Monday at 12 noon': requested.toISOString() };
  inbox = [msg('sirfejery@gmail.com', JEFFREY, '<j1@x>'), msg('learn@pathwaytowealth.org', JUDY, '<d1@x>'), msg('shannonhouck78@gmail.com', SHANNON, '<s1@x>')];
  const r = await cadence.checkReplies();
  ok(r.email === 3, `checkReplies read 3 replies (${r.email})`);
  if (process.env.DEBUG_TEST) console.log(JSON.stringify({ pings: sent.pings, drafts: sent.drafts.map(d => d.body), emails: sent.email.map(m => m.text) }, null, 1));
  const to = e => sent.email.find(m => m.to === e);
  const jeffrey = to('sirfejery@gmail.com'), judy = to('learn@pathwaytowealth.org'), shannon = to('shannonhouck78@gmail.com');
  ok(sent.email.length === 3 && jeffrey && judy && shannon, 'all three were answered by email');
  ok(heldDrafts() === 0, 'no held draft for any of them');
  ok([jeffrey, judy, shannon].every(m => /^Re: Your Story Group request$/.test(m.subject)), 'sent as a reply in their thread');
  ok(jeffrey.inReplyTo === '<j1@x>' && judy.inReplyTo === '<d1@x>' && shannon.inReplyTo === '<s1@x>', 'each answers its own message');

  ok(/^Hey Jeffrey,\n\nHappy to find a time\. Does [A-Za-z]+( \d+)? at \d{1,2}:\d\d[ap]m or \d{1,2}:\d\d[ap]m PT work\?\n\nBest,\nVincent$/.test(jeffrey.text), 'Jeffrey: two open times in his own zone (PT)');
  ok(judy.text.startsWith(`Hey Judy,\n\n${ELEVATOR_PITCH}\n\nHappy to walk you through it on a call. Does `) && /CT work\?\n\nBest,\nVincent$/.test(judy.text), 'Judy: the elevator pitch word for word, then two open times (CT)');
  const sTimes = holdsOf('shannonhouck78@gmail.com');
  ok(sTimes.length === 2 && sTimes.every(t => t >= requested.getTime() && t !== requested.getTime()), 'Shannon: two times, both after the one that got taken');
  const reqDay = slots.dayLabel(requested, now, ET);
  ok(shannon.text.startsWith(`Hey Shannon,\n\n${reqDay} at 12:00pm ET got booked. I've got `) && /Which works\?\n\nBest,\nVincent$/.test(shannon.text), `Shannon: says plainly it got booked, then offers the nearest open times\n${shannon.text}`);

  const all = [...holdsOf('sirfejery@gmail.com'), ...holdsOf('learn@pathwaytowealth.org'), ...sTimes];
  ok(all.length === 6 && new Set(all).size === 6, 'six times held, no slot offered to two leads');
  ok(all.every(t => !isEarlyCT(t)), 'nothing before 9:30am Central while later times are open');
  ok(!all.includes(requested.getTime()), "Shannon's taken slot was not offered to anyone");
  const f = await cadence.getLead('shannonhouck78@gmail.com');
  ok(f.auto_reply_at instanceof Date && f.timeline.some(e => e.kind === 'sent' && e.step === 'reply'), 'the answer is on her timeline');
  ok(cadence.touchesSoFar(f).includes('Reply sent'), 'sheet touches read "Reply sent"');
  ok(sent.pings.length === 3 && sent.pings.every(p => /Answered/.test(p) && !/NEEDS YOU/.test(p)), 'Reply Bot gets three quiet FYI cards, none asks him to do anything');
  ok(sent.pings.some(p => /busy then/.test(p)) && !sent.pings.some(p => /The draft offers/.test(p)), "Shannon's card says what happened without promising a draft");
  const crm = [...col('nutshell_queue').values()].map(q => q.text || '').join('\n');
  ok(!/\b(auto|bot|cadence|queue|automated)\b/i.test(crm + sent.email.map(m => m.text).join('\n')), 'nothing the team or the lead sees says it is automated');
  console.log('\nSAMPLE (Jeffrey, 12/17 reply):\n' + jeffrey.text + '\n\nSAMPLE (Judy, 12/9 reply):\n' + judy.text + '\n\nSAMPLE (Shannon, 12/20 reply):\n' + shannon.text + '\n');

  // ═══ 2. Same replies, one at a time: more rules ════════════════════════════
  console.log('── Rules on the answers ──');
  // A second ask within a day is Vincent's.
  reset();
  labelAnswers = { 'send me times again': SEND_TIMES };
  await cadence.onLaterReply(await cadence.getLead('sirfejery@gmail.com'), 'email', 'send me times again', new Date(), '<j2@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1 && calls.label === 0, 'a second ask inside 24 hours: held, and the model is not even asked');
  ok(sent.pings.some(p => /already answered this lead in the last 24 hours/.test(p)), 'the card says why it was held');

  // Clearout runs before a send when the lead has no check yet, and a not-valid address is never emailed.
  wipe(); reset();
  addLead('newperson@x.com', 'Dana', { email_check: undefined });
  labelAnswers = { 'send me a time': SEND_TIMES };
  await cadence.onLaterReply(await cadence.getLead('newperson@x.com'), 'email', 'send me a time', new Date(), '<n1@x>');
  ok(sent.clearout.length === 1 && sent.email.length === 1, 'no Clearout check on file: it runs first, then the answer goes');
  wipe(); reset();
  addLead('risky@x.com', 'Rae', { email_check: { status: 'unknown', at: new Date() } });
  labelAnswers = { 'send me a time': SEND_TIMES };
  await cadence.onLaterReply(await cadence.getLead('risky@x.com'), 'email', 'send me a time', new Date(), '<n2@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1 && sent.pings.some(p => /email not cleared/.test(p)), 'Clearout says unknown: nothing sent, held for him');
  wipe(); reset();
  addLead('bad@x.com', 'Bo', { email_check: { status: 'invalid', at: new Date() }, email_bad: true });
  labelAnswers = { 'send me a time': SEND_TIMES };
  await cadence.onLaterReply(await cadence.getLead('bad@x.com'), 'email', 'send me a time', new Date(), '<n3@x>');
  ok(sent.email.length === 0, 'Clearout invalid: no email');

  // Not on its own: other modes and switches.
  wipe(); reset();
  addLead('a@x.com', 'Ann');
  labelAnswers = { 'send me a time': SEND_TIMES };
  process.env.CADENCE_AUTO_REPLY = 'off';
  await cadence.onLaterReply(await cadence.getLead('a@x.com'), 'email', 'send me a time', new Date(), '<a1@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1, 'CADENCE_AUTO_REPLY=off: held as before');
  delete process.env.CADENCE_AUTO_REPLY;
  reset();
  process.env.CADENCE_MODE = 'approval';
  await cadence.onLaterReply(await cadence.getLead('a@x.com'), 'email', 'send me a time', new Date(), '<a2@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1, 'approval mode: nothing goes without his OK');
  process.env.CADENCE_MODE = 'live';

  // No open time, calendar unreadable, a slot promised to someone else.
  reset();
  calendarDown = true;
  await cadence.onLaterReply(await cadence.getLead('a@x.com'), 'email', 'send me a time', new Date(), '<a3@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1, 'calendar unreadable: held, no guessing');
  calendarDown = false; reset();
  const everyDay = z.instant(ET, day2.y, day2.m, day2.d, 0), farOut = new Date(everyDay.getTime() + 40 * 864e5);
  events = [{ start: new Date(now.getTime() - 864e5), end: farOut }]; // booked solid for weeks
  await cadence.onLaterReply(await cadence.getLead('a@x.com'), 'email', 'send me a time', new Date(), '<a4@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1 && sent.pings.some(p => /no open time/.test(p)), 'nothing open for weeks: held');
  events = []; reset();
  const realPlan = slots.planOffer;
  const promised = z.instant(ET, day2.y, day2.m, day2.d, 15, 0);
  col('slot_holds').set('someone', { reply_id: 'cadence:other@x.com', start: promised, end: new Date(promised.getTime() + 30 * 6e4), created_at: new Date() });
  slots.planOffer = async () => ({ day: promised, am: promised, pm: null, unreadable: [] }); // the planner fell back to a held time
  await cadence.onLaterReply(await cadence.getLead('a@x.com'), 'email', 'send me a time', new Date(), '<a5@x>');
  slots.planOffer = realPlan;
  ok(sent.email.length === 0 && heldDrafts() === 1, 'the only time left is promised to another lead: held');

  // The send itself fails: a draft is made instead and the times are not kept.
  reset(); col('slot_holds').clear();
  mailFail = true;
  await cadence.onLaterReply(await cadence.getLead('a@x.com'), 'email', 'send me a time', new Date(), '<a6@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1 && sent.pings.some(p => /didn't go out/.test(p)), 'send failed: draft held and the card says so');
  ok(holdsOf('a@x.com').length === 0 && !(await cadence.getLead('a@x.com')).auto_reply_at, 'send failed: no times kept, no 24 hour lock');
  reset();

  // Texts get a text back, short, no greeting.
  reset();
  await cadence.onLaterReply(await cadence.getLead('a@x.com'), 'sms', 'send me a time', new Date());
  ok(sent.sms.length === 1 && sent.email.length === 0 && /^Happy to find a time\. Does .* work\?$/.test(sent.sms[0].text) && !/Best|Hey/.test(sent.sms[0].text), `text reply: a text back (${(sent.sms[0] || {}).text})`);

  // A call already booked is never answered this way.
  wipe(); reset();
  addLead('b@x.com', 'Bea', { state: 'meeting', track: 'meeting', meeting_at: new Date(now.getTime() + 2 * 864e5), meeting_label: 'a call' });
  labelAnswers = { 'send me a time': SEND_TIMES };
  await cadence.onLaterReply(await cadence.getLead('b@x.com'), 'email', 'send me a time', new Date(), '<b1@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1, 'call already booked: held (the invite needs a person)');

  // ═══ 2b. A bare yes (Judy's "Ok", 12/20) ══════════════════════════════════
  console.log('\n── A bare yes: ask which time ──');
  const JE = 'learn@pathwaytowealth.org';
  const d1 = day2, d2 = z.weekdayOnOrAfter(z.addDays(day2, 1));
  const tue = z.instant(CT, d1.y, d1.m, d1.d, 10, 0), wed = z.instant(CT, d2.y, d2.m, d2.d, 14, 0);
  const dowName = t => z.DOW[z.parts(t, CT).dow];
  const hand = (body, ageH = 5) => ({ to: [JE], subject: 'Re: Your Story Group request', date: new Date(now - ageH * 36e5).toISOString(), body });
  const OFFER = `Hey Judy,\n\nGood question. Story Group helps business owners grow.\n\nA quick 15 minute call is the easiest way to see if any of that fits. Does ${dowName(tue)} at 10:00am or ${dowName(wed)} at 2:00pm CT work?\n\nBest,\nVincent`;
  const OK = 'Ok\n\nGet Outlook for iOS<https://aka.ms/o0ukef>\n________________________________';
  const judyReply = async text => cadence.onLaterReply(await cadence.getLead(JE), 'email', text, new Date(), '<d2@x>');
  const heldFor = re => sent.email.length === 0 && heldDrafts() === 1 && sent.pings.some(p => re.test(p));

  // The real case: his hand-written note (not on any timeline) offered two times; she said Ok.
  wipe(); reset();
  addLead(JE, 'Judy', { tz: CT }); sentMail = [hand(OFFER)];
  await judyReply(OK);
  const clar = sent.email[0];
  ok(sent.email.length === 1 && heldDrafts() === 0 && calls.label === 0, 'Judy "Ok": answered, no held draft, and no model was asked (code decided)');
  ok(clar && /^Hey Judy,\n\nGreat\. Which is better for you, [A-Za-z ]+ at 10:00am or [A-Za-z ]+ at 2:00pm CT\?\n\nBest,\nVincent$/.test(clar.text), `asks which of the two times HE offered\n${clar && clar.text}`);
  ok(JSON.stringify(holdsOf(JE)) === JSON.stringify([tue.getTime(), wed.getTime()]), 'those two times are held for her');
  const jl = await cadence.getLead(JE);
  ok(jl.auto_reply_kind === 'clarify' && jl.timeline.some(e => e.kind === 'note' && /said yes with no time/.test(e.text)), 'logged as "said yes with no time"');
  ok(clar && !dash.test(clar.text) && !/sorry|apolog|bot|automat/i.test(clar.text), 'no dashes, no apology, nothing that says automated');
  console.log('\nSAMPLE (Judy, 12/20 "Ok" to his hand-written note):\n' + (clar && clar.text) + '\n');
  reset();
  await judyReply('Yes');
  ok(sent.email.length === 0 && heldDrafts() === 1, 'a second yes straight after: held (24 hour lock)');

  // One of the two times got booked meanwhile: ask with fresh times instead.
  wipe(); reset();
  addLead(JE, 'Judy', { tz: CT }); sentMail = [hand(OFFER)];
  events = [{ start: wed, end: new Date(wed.getTime() + 30 * 6e4) }];
  await judyReply('Sounds good, thanks!');
  const fh = holdsOf(JE);
  ok(sent.email.length === 1 && /Which is better for you/.test(sent.email[0].text) && fh.length === 2 && !fh.includes(wed.getTime()) && fh.every(t => !isEarlyCT(t)), 'one of his times is taken: asks with two fresh open times');

  // His times already passed (Judy on 12/9: the Thursday times, 11 days on): fresh times too.
  wipe(); reset();
  addLead(JE, 'Judy', { tz: CT });
  sentMail = [hand("Hey Judy,\n\nLooks like we missed each other this morning, happens. I've got Thursday at 1:30pm or 3:00pm CT. Which works?\n\nBest,\nVincent", 11 * 24)];
  await judyReply('Ok');
  ok(sent.email.length === 1 && /Great\. Which is better for you, .* CT\?/.test(sent.email[0].text) && holdsOf(JE).length === 2 && holdsOf(JE).every(t => t > Date.now()), 'his times already passed: fresh open times, all in the future');

  // Already asked which time inside 7 days: a second yes is his.
  wipe(); reset();
  addLead(JE, 'Judy', { tz: CT, auto_reply_kind: 'clarify', auto_reply_at: new Date(now - 3 * 864e5) }); sentMail = [hand(OFFER)];
  await judyReply('Sounds good');
  ok(heldFor(/already asked which time/), 'already asked which time 3 days ago: held, the card says why');

  // Things that must stay his.
  const stays = async (label, body, reply, re) => {
    wipe(); reset();
    addLead(JE, 'Judy', { tz: CT }); sentMail = body === null ? [] : [hand(body.text || body, body.age || 5)];
    if (body && body.fail) sentFail = true;
    await judyReply(reply);
    ok(heldFor(re), label);
  };
  await stays('Gmail Sent Mail unreadable: held, no guessing', { text: OFFER, fail: true }, 'Yeap', /could not read the last note/);
  await stays('no note from us on file: held', null, 'Ok', /no note from us/);
  await stays('he wrote to her after her reply: held', { text: OFFER, age: -5 }, 'Ok', /wrote to them after this reply/);
  await stays('a yes to a reminder ("Still good?"): held', 'Hey Judy, talking at 9:00am CT. Still good?\n\nBest,\nVincent', 'Yeap', /reminder/);
  await stays('a yes to a confirm: held', "Hey Judy,\n\nPerfect, you're all set for Wednesday, December 9 at 9:00am CT. The calendar invite is in your inbox.\n\nBest,\nVincent", 'Ok', /reminder or a confirm/);
  await stays('a yes to a note with one time: held (that is a booking, his call)', 'Hey Judy,\n\nDoes Tuesday at 10:00am CT work?\n\nBest,\nVincent', 'Ok', /did not offer two times/);
  await stays('a yes to a note with no times: held', "Hey Judy,\n\nGot it, Friday's out. I'll reach back out next week to find a time that works.\n\nBest,\nVincent", 'Ok', /did not offer two times/);
  await stays('a yes to "today or tomorrow" times: held (cannot be read for sure)', 'Hey Judy,\n\nDoes tomorrow at 10:00am or 2:00pm CT work?\n\nBest,\nVincent', 'Ok', /did not offer two times/);

  wipe(); reset();
  addLead(JE, 'Judy', { tz: CT }); sentMail = [hand(OFFER)];
  await judyReply('Ok but Thursday does not work for me');
  ok(sent.email.length === 0 && heldDrafts() === 1 && calls.label === 1, 'a yes with a but is not a bare yes: normal label path, held');
  reset();
  await judyReply('Ok, what does it cost?');
  ok(sent.email.length === 0, 'a yes with a price question: never answered on its own');
  wipe(); reset();
  addLead(JE, 'Judy', { tz: CT }); sentMail = [hand(OFFER)];
  await cadence.onLaterReply(await cadence.getLead(JE), 'sms', 'Ok', new Date());
  ok(sent.sms.length === 0 && sent.email.length === 0 && sent.pings.some(p => /Held for you/.test(p)), 'a bare yes by text: held (a text he sent by hand cannot be seen)');
  wipe(); reset();
  addLead(JE, 'Judy', { tz: CT, state: 'meeting', track: 'meeting', meeting_at: new Date(now.getTime() + 2 * 864e5), meeting_label: 'a call' }); sentMail = [hand(OFFER)];
  await judyReply('Ok');
  ok(sent.email.length === 0, 'a yes with a call already booked: not answered this way');

  // The readers.
  ok(['Ok', 'Yeap', 'yes', 'Yes please', 'Sounds good, thanks!', 'that works for me', 'Perfect.', 'sure'].every(auto.isBareAgree), 'bare yes words are recognised');
  ok(['Thanks', 'thank you', 'Ok but not Thursday', 'Sure, what does it cost', 'Ok Monday works', 'maybe', 'Not ok', 'What are you about?', '', 'ok '.repeat(9)].every(t => !auto.isBareAgree(t)), 'anything else is not a bare yes');
  const at = (tz, y, m, d, h, min = 0) => z.instant(tz, y, m, d, h, min).getTime();
  const po = (b, sentISO, tz = CT) => (auto.parseOffered(b, new Date(sentISO), tz) || []).map(t => t.getTime());
  ok(JSON.stringify(po('Hey Judy,\n\nA quick call helps. Does Tuesday at 10:00am or Wednesday at 2:00pm CT work?\n\nBest,\nVincent', '2026-12-20T20:49:37Z')) === JSON.stringify([at(CT, 2026, 12, 22, 10), at(CT, 2026, 12, 23, 14)]), 'reads "Tuesday at 10:00am or Wednesday at 2:00pm CT" sent on a Sunday');
  ok(JSON.stringify(po('Does Friday at 9:00am or 11:30am PT work?', '2026-12-14T17:50:00Z')) === JSON.stringify([at('America/Los_Angeles', 2026, 12, 18, 9), at('America/Los_Angeles', 2026, 12, 18, 11, 30)]), 'a day covers the clocks after it, and PT is read as Pacific');
  ok(JSON.stringify(po("I've got Thursday at 1:30pm or 3:00pm CT. Which works?", '2026-12-09T18:47:00Z')) === JSON.stringify([at(CT, 2026, 12, 10, 13, 30), at(CT, 2026, 12, 10, 15)]), 'reads "Thursday at 1:30pm or 3:00pm CT. Which works?"');
  ok(po('Does Tuesday at 10:00am or 2:00pm CT work?', '2026-12-22T14:00:00Z')[0] === at(CT, 2026, 12, 22, 10) && po('Does Tuesday at 10:00am or 2:00pm CT work?', '2026-12-22T21:00:00Z')[0] === at(CT, 2026, 12, 29, 10), 'same weekday: today if the clock is still ahead of the send, else next week');
  ok(['Does tomorrow at 2:00pm or 3:00pm CT work?', 'Does 10:00am or 2:00pm CT work?', 'Does Tuesday at 10:00am CT work?', 'Tuesday at 9am or 10am or 11am or 1pm?', 'Talking Tuesday at 10:00am or 2:00pm CT.', 'Does Tuesday at 13:00pm or 2:00pm work?'].every(b => po(b, '2026-12-20T20:49:37Z').length === 0), 'anything it cannot read for certain gives nothing (tomorrow, no day, one time, four times, no question)');

  // ═══ 3. Their own time ════════════════════════════════════════════════════
  console.log('\n── A time of their own ──');
  wipe(); reset();
  addLead('shannonhouck78@gmail.com', 'Shannon', { tz: ET });
  ownAnswers = { 'Monday at 12 noon': requested.toISOString() };
  labelAnswers = { 'Monday at 12 noon': { kind: 'own_time_only', only_ask: true, emotional: false, sure: true, why: 'named a time' } };
  await cadence.onLaterReply(await cadence.getLead('shannonhouck78@gmail.com'), 'email', SHANNON, new Date(), '<s2@x>');
  const booked = await cadence.getLead('shannonhouck78@gmail.com');
  ok(booked.state === 'meeting' && toMs(booked.meeting_at) === requested.getTime(), 'their time is open: booked');
  ok(sent.email.length === 1 && /you're all set for/.test(sent.email[0].text) && !/got booked/.test(sent.email[0].text), 'and the confirm goes out, not a counter-offer');
  function toMs(v) { return (v && v.toDate ? v.toDate() : new Date(v)).getTime(); }

  wipe(); reset();
  addLead('shannonhouck78@gmail.com', 'Shannon', { tz: ET });
  ownAnswers = { 'Monday at 8 tonight': z.instant(ET, day2.y, day2.m, day2.d, 20, 0).toISOString() };
  labelAnswers = { 'Monday at 8 tonight': { kind: 'own_time_only', only_ask: true, emotional: false, sure: true, why: 'named a time' } };
  await cadence.onLaterReply(await cadence.getLead('shannonhouck78@gmail.com'), 'email', 'I can do Monday at 8 tonight', new Date(), '<s3@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1, 'their time is after 5pm Central: still held for him (he may take it)');

  wipe(); reset();
  addLead('shannonhouck78@gmail.com', 'Shannon', { tz: ET });
  events = [{ start: requested, end: new Date(requested.getTime() + 30 * 6e4) }];
  ownAnswers = { 'Monday at 12 noon. What does it cost': requested.toISOString() };
  labelAnswers = {};
  await cadence.onLaterReply(await cadence.getLead('shannonhouck78@gmail.com'), 'email', 'Monday at 12 noon. What does it cost?', new Date(), '<s4@x>');
  ok(sent.email.length === 0 && heldDrafts() === 1, 'their time is taken but they also ask a price: held');

  // ═══ 4. What must still be held ═══════════════════════════════════════════
  console.log('\n── Still held for Vincent ──');
  const HOLD = (name, text, why, { label = null, category = 'other' } = {}) => ({ name, text, why, label, category });
  const cases = [
    HOLD('pricing', 'Sure, send me a time. How much does this cost?', /price or terms/),
    HOLD('pricing, plain', 'What are your rates?', /price or terms/),
    HOLD('objection', 'Not interested, please take me off your list.', /an opt-out or a no/),
    HOLD('opt-out', 'Stop emailing me.', /an opt-out or a no/),
    HOLD('complaint', 'How did you get my email? This feels like a scam.', /a complaint or a doubt/),
    HOLD('personal', "My husband passed away last week. Can we talk when I'm back?", /something personal or legal/),
    HOLD('later date', 'Can we talk in March? Send me a time then.', /a later date/),
    HOLD('link', "Here's my portfolio https://example.com please send me a time", /a link/),
    HOLD('long', `Please send me a time. ${'I run a company with many moving parts and a lot going on. '.repeat(16)}`, /long reply/),
    HOLD('upset (model says so)', "I'm really overwhelmed with everything this month, could you send me a time", null, { label: { ...SEND_TIMES, emotional: true } }),
    HOLD('second question (model says so)', 'Send me a time. Also do you work with nonprofits?', null, { label: { ...SEND_TIMES, only_ask: false } }),
    HOLD('unclear (model says so)', 'ok', null, { label: { kind: 'hold', only_ask: false, emotional: false, sure: true, why: 'just ok' } }),
    HOLD('model not sure', 'maybe, send something over', null, { label: { ...SEND_TIMES, sure: false } }),
    HOLD('process question', 'What results have you gotten for clients like me?', null, { label: { kind: 'hold', only_ask: true, emotional: false, sure: true, why: 'asks about results' } }),
  ];
  for (const c of cases) {
    wipe(); reset();
    addLead('h@x.com', 'Hal');
    if (c.label) labelAnswers = { [c.text.slice(0, 20)]: c.label };
    triageCategory = c.category;
    await cadence.onLaterReply(await cadence.getLead('h@x.com'), 'email', c.text, new Date(), '<h1@x>');
    ok(sent.email.length === 0 && sent.sms.length === 0 && heldDrafts() === 1, `held, nothing sent: ${c.name}`);
    if (c.why) ok(sent.pings.some(p => c.why.test(p)) && calls.label === 0, `   blocked by code before the model: ${c.name}`);
  }

  // ═══ 5. The words that go out ═════════════════════════════════════════════
  console.log('\n── Wording ──');
  const L = { first_name: 'Dana', tz: ET };
  const t1 = z.instant(ET, day2.y, day2.m, day2.d, 11, 0), t2 = z.instant(ET, day2.y, day2.m, day2.d, 15, 30);
  const bodies = [auto.composeTimes(L, [t1, t2]), auto.composeWho(L, [t1, t2]), auto.composeTaken(L, requested, [t1, t2]), auto.composeTaken(L, requested, [t1]),
    auto.composeTimes({ first_name: 'x' }, [t1]), auto.composeTimes(L, [t1, t2], 'sms')];
  ok(bodies.every(b => !dash.test(b) && !/sorry|apolog|http|\bbot\b|auto|cadence/i.test(b)), 'no dashes, apologies, links or automation words');
  ok(auto.composeTimes({ first_name: 'x' }, [t1]).startsWith('Hello,'), 'a name in doubt gets "Hello,"');
  const nextDay = z.instant(ET, day2.y, day2.m, day2.d + 1, 9, 30);
  ok(/ or .* at .* ET$/.test(auto.whenPhrase([t1, new Date(nextDay.getTime() + 864e5)], L).replace(/ work\?$/, '')), 'two days read as "Day at time or Day at time"');
  const claudeMd = path.join(__dirname, '..', '..', '..', 'CLAUDE.md');
  if (fs.existsSync(claudeMd)) ok(fs.readFileSync(claudeMd, 'utf8').includes(`"${ELEVATOR_PITCH}"`), 'the pitch matches the Elevator pitch line in the OFFERING CLAUDE.md, word for word');
  else console.log('SKIP pitch comparison: OFFERING CLAUDE.md is not on this machine');

  // ═══ 6. Daily alert ═══════════════════════════════════════════════════════
  console.log('\n── Held draft alert ──');
  const H = 36e5;
  const held = (hoursAgo, flags = 'reschedule, long, emotional', extra = []) => [
    { at: new Date(now - (hoursAgo + 1) * H), kind: 'reply', channel: 'email', text: 'I would like to have a call, please return with a time that works for you.\n\nOn Tue, Dec 15, 2026, 9:50 AM Vincent <v@x> wrote:' },
    { at: new Date(now - hoursAgo * H), kind: 'note', text: `Draft held for Vincent (${flags}), in Gmail drafts` }, ...extra];
  const leads = [
    { email: 'jeff@x.com', first_name: 'Jeffrey', last_name: 'Felt', state: 'replied', timeline: held(72) },
    { email: 'judy@x.com', first_name: 'Judy', state: 'replied', timeline: held(250, 'question') },
    { email: 'fresh@x.com', first_name: 'Fresh', state: 'replied', timeline: held(5, 'pricing') },
    { email: 'sent@x.com', first_name: 'Sent', state: 'replied', timeline: held(40, 'question', [{ at: new Date(now - 10 * H), kind: 'sent', step: 'reply', text: 'hi' }]) },
    { email: 'outcome@x.com', first_name: 'Outcome', state: 'meeting', timeline: held(40, 'question', [{ at: new Date(now - 10 * H), kind: 'outcome', outcome: 'meeting' }]) },
    { email: 'hand@x.com', first_name: 'Hand', state: 'replied', timeline: held(30, 'other') },
    { email: 'stop@x.com', first_name: 'Stopped', state: 'opted_out', timeline: held(30, 'other') },
    { email: 'old@x.com', first_name: 'Old', state: 'replied', timeline: held(24 * 40, 'other') },
    { email: 'none@x.com', first_name: 'None', state: 'replied', timeline: [] },
  ];
  ok(alertJob.findHeld(leads[0]) && !alertJob.findHeld(leads[3]) && !alertJob.findHeld(leads[4]) && !alertJob.findHeld(leads[6]) && !alertJob.findHeld(leads[8]), 'a hold counts until something is sent, an outcome is set, or they opt out');
  wipe(); reset();
  const mailSent = [{ to: ['hand@x.com'], subject: 'Re: x', date: new Date(now - 2 * H).toISOString() }];
  const res = await alertJob.run({ dryRun: true, leads, sent: mailSent, now: now.getTime() });
  ok(res.waiting === 2, `lists the two live drafts over ${alertJob.hours()}h, skips the fresh one, the answered ones and the one he sent by hand (${res.waiting})`);
  ok(/NEEDS YOU: send these drafts \(held 12h or more\)/.test(res.text) && /Jeffrey Felt<\/b>, waiting 3d/.test(res.text) && /Judy<\/b>/.test(res.text), 'names, ages and a NEEDS YOU line');
  ok(/please return with a time that works for you/.test(res.text) && !/wrote:/.test(res.text), 'shows what they wrote, without the quoted thread');
  ok(!/Fresh|Sent<|Outcome|Hand<|Stopped/.test(res.text.replace(/Sent mail/g, '')), 'leaves out the fresh, answered, hand-sent and opted-out ones');
  ok(/\(\d+ more (is|are) over 21 days old/.test(res.text), 'a 40 day old draft is counted as "clear it out", not listed');
  ok(/mail\.google\.com\/mail\/\?authuser=vincent@storygroup\.io#drafts/.test(res.text), 'links to his Gmail drafts');
  reset();
  const live = await alertJob.run({ leads, sent: mailSent, now: now.getTime() });
  ok(sent.pings.length === 1 && /NEEDS YOU/.test(sent.pings[0]) && live.waiting === 2, 'run() posts one Reply Bot message');
  reset();
  const quiet = await alertJob.run({ leads: [leads[2], leads[3]], sent: [], now: now.getTime() });
  ok(sent.pings.length === 0 && quiet.waiting === 0, 'nothing waiting past the limit: no message at all');
  process.env.HELD_DRAFT_ALERT_HOURS = '2';
  ok((await alertJob.run({ dryRun: true, leads: [leads[2]], sent: [], now: now.getTime() })).waiting === 1, 'HELD_DRAFT_ALERT_HOURS changes the limit');
  delete process.env.HELD_DRAFT_ALERT_HOURS;
  process.env.HELD_DRAFT_ALERT = 'off';
  ok((await alertJob.run({ leads, sent: [] })).skipped, 'HELD_DRAFT_ALERT=off');
  delete process.env.HELD_DRAFT_ALERT;
  // The held note this alert reads is the one cadenceTriage writes today.
  wipe(); reset();
  addLead('written@x.com', 'Wren');
  triageCategory = 'question';
  await cadence.onLaterReply(await cadence.getLead('written@x.com'), 'email', 'Do you work with nonprofits?', new Date(), '<w1@x>');
  const written = alertJob.findHeld(await cadence.getLead('written@x.com'));
  ok(written && /question/.test(written.flags) && written.gmail && /nonprofits/.test(written.reply), 'what triage writes on the timeline is what the alert reads');

  console.log(fail ? `\n${fail} FAILED` : '\nall passed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
