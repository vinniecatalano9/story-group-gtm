// Offline test of the reply agent v2 rules (lib/replyAgentPolicy.js). Pure: no
// network, no Firestore, sends nothing. Run: node scripts/test-reply-agent.js
const assert = require('assert');
const p = require('../lib/replyAgentPolicy');

const cfg = { ...p.config({ REPLY_AGENT_MODE: 'live' }) };
const now = new Date('2026-12-01T15:00:00Z'); // Tue Dec 1, 10 AM ET
const slots = { day: 'Thursday, December 3', time1: '11 AM', time2: '3 PM', starts: ['2026-12-03T16:00:00.000Z', '2026-12-03T20:00:00.000Z'] };
const facts = { lastFromThem: true };
const base = { channel: 'linkedin', facts, slots, cfg, now, counts: { today: 0, toLead: 0 } };
const reply = (text, extra = {}) => ({ reply_text: text, full_name: 'Dana Smith', first_name: 'Dana', company_name: 'Acme', ...extra });
const cls = (classification, extra = {}) => ({ classification, confidence: 0.95, known_relationship: false, draft_response: '', ...extra });

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok', name); };

t('interested on LinkedIn sends his times line with real GHL times', () => {
  const d = p.decide({ ...base, cls: cls('interested'), reply: reply('Sure, tell me more') });
  assert.equal(d.action, 'SEND', d.failed.join());
  assert.equal(d.text, 'Great. Are you free Thursday, December 3 at 11 AM or 3 PM EST?');
});
t('a yes to the clip sends the clip and real times', () => {
  const draft = 'Message 1: Here you go Dana, the 30 second clip from a recent shoot:\nhttps://storygroup.wistia.com/folders/3k8j9ulubk\n\nMessage 2: Would like to walk you through how video could bring in new business for Acme. Free Thursday, December 3 at 11 AM or 3 PM EST?';
  const d = p.decide({ ...base, cls: cls('interested', { suggested_macro: 'SEND_VIDEO', draft_response: draft }), reply: reply('Sure') });
  assert.equal(d.action, 'SEND', d.failed.join());
  assert(d.text.includes('wistia') && d.text.includes('Thursday, December 3'));
});
t('they named other days: tap', () => {
  assert(p.decide({ ...base, cls: cls('interested'), reply: reply("I'm free next week Monday or Tuesday") }).failed.includes('fits_their_days'));
  assert.equal(p.decide({ ...base, cls: cls('interested'), reply: reply('Sure, Thursday is good') }).action, 'SEND');
});
t('moving an existing meeting goes to Vincent', () => {
  const d = p.decide({ ...base, thread: [{ from: 'us', text: 'See you Thursday, December 3' }], cls: cls('picked_time', { picked_time_et: '2026-12-03T14:00' }), reply: reply('My schedule changed, could we do Thursday at 1 CST instead? dana@acme.com') });
  assert(d.failed.includes('not_reschedule'));
});
t('email with an unreadable thread is a tap', () => {
  assert(p.decide({ ...base, channel: 'email', facts: null, thread: null, cls: cls('interested', { draft_response: 'Are you free Thursday, December 3 at 11 AM or 3 PM EST?' }), reply: reply('Sure', { email: 'd@a.com' }) }).failed.includes('thread_read'));
});
t('no open times means a tap', () => {
  const d = p.decide({ ...base, slots: null, cls: cls('interested'), reply: reply('Sure') });
  assert.equal(d.action, 'TAP');
  assert(d.failed.includes('real_times'));
});
t('picked time on LinkedIn with no email asks for it', () => {
  const d = p.decide({ ...base, cls: cls('picked_time', { picked_time_et: '2026-12-03T11:00' }), reply: reply('Thursday at 11 works') });
  assert.equal(d.action, 'ASK_EMAIL', d.failed.join());
  assert.equal(d.text, "Great. What's the best email for the invite?");
});
t('picked time with email books and confirms with day, date and time', () => {
  const thread = [{ from: 'us', text: 'Great. Are you free Thursday, December 3 at 11 AM or 3 PM EST?' }];
  const d = p.decide({ ...base, thread, cls: cls('picked_time', { picked_time_et: '2026-12-03T11:00' }), reply: reply('11 works, dana@acme.com') });
  assert.equal(d.action, 'BOOK', d.failed.join());
  assert.equal(d.email, 'dana@acme.com');
  assert.equal(d.text, 'Great, just sent you an invite for Thursday, December 3 at 11 AM EST.');
  assert.equal(d.start, '2026-12-03T16:00:00.000Z');
});
t('email channel uses the lead email for the invite', () => {
  const d = p.decide({ ...base, channel: 'email', facts: null, thread: [], cls: cls('picked_time', { picked_time_et: '2026-12-03T15:00' }), reply: reply('Thursday at 3 works', { email: 'dana@acme.com' }) });
  assert.equal(d.action, 'BOOK', d.failed.join());
  assert.equal(d.email, 'dana@acme.com');
});
t('a time in the past is a tap', () => {
  const d = p.decide({ ...base, cls: cls('picked_time', { picked_time_et: '2026-11-30T11:00' }), reply: reply('11 works dana@acme.com') });
  assert.equal(d.action, 'TAP');
});
t('maybe later names the month and snoozes', () => {
  const d = p.decide({ ...base, cls: cls('timing_objection', { follow_up_month: 'March 2027' }), reply: reply('Not now, try me in March') });
  assert.equal(d.action, 'SNOOZE', d.failed.join());
  assert.equal(d.text, "No worries Dana, I'll reach back out in March.");
  assert.equal(d.until.slice(0, 10), '2027-03-01');
});
t('maybe later with no month defaults to three months out', () => {
  const d = p.decide({ ...base, cls: cls('timing_objection'), reply: reply('Not right now') });
  assert.equal(d.text, "No worries Dana, I'll reach back out in March.");
});
t('"in January" said in December is next January', () => {
  assert.equal(p.followUpDate('January', new Date('2026-12-10T00:00:00Z')).date.toISOString().slice(0, 10), '2027-01-01');
});
t('keep me in mind closes with no reply (12/13)', () => {
  const d = p.decide({ ...base, cls: cls('soft_no'), reply: reply('Keep me in mind') });
  assert.equal(d.action, 'CLOSE');
  assert.equal(d.text, null);
});
t("we're ok for now at 0.82 closes with no reply (Adam Greene, 12/13)", () => {
  const d = p.decide({ ...base, cls: cls('soft_no', { confidence: 0.82 }), reply: reply("Hi Lydia, appreciate you reaching out but we are ok for now. Have a great holiday!") });
  assert.equal(d.action, 'CLOSE');
});
t('"is this AI?" never auto-sends, even a perfect answer (12/13)', () => {
  const adam = "im sorry not sure if this is your auto ai delivery. But i do not know 100% of what your asking me.\nOn Mon, Dec 7, 2026 at 12:00 PM McKenna Moonan wrote:\n> Hello Adam";
  for (const text of [adam, 'Are you a real person?', 'Is this a bot', 'Was this AI generated?', 'Am I talking to a human here?']) {
    const d = p.decide({ ...base, cls: cls('interested'), reply: reply(text) });
    assert.equal(d.action, 'TAP', text);
    assert.ok(d.failed.includes('not_asking_if_bot'), text);
  }
});
t('AI in normal business talk, or in our quoted email, is not the question', () => {
  for (const text of ['We use AI a lot in our marketing, sounds interesting', 'Sure, Tuesday works', 'Sounds good\nOn Tue, Dec 8, 2026 at 9:00 AM McKenna wrote:\n> is this a real person question']) {
    assert.ok(!p.asksIfBot(text), text);
  }
});
t('a soft no below the close bar goes to a card', () => {
  assert.equal(p.decide({ ...base, cls: cls('soft_no', { confidence: 0.7 }), reply: reply('ok for now') }).action, 'TAP');
});
t('the lower bar is only for closing: a yes at 0.82 still goes to a card', () => {
  assert.equal(p.decide({ ...base, cls: cls('interested', { confidence: 0.82 }), reply: reply('Sure') }).action, 'TAP');
});
t('flat no closes with no reply', () => {
  const d = p.decide({ ...base, cls: cls('not_interested'), reply: reply('No thanks, we have an agency') });
  assert.equal(d.action, 'CLOSE');
  assert.equal(d.text, null);
});
t('first price ask sends the $10,000 + $5,500 line', () => {
  const draft = "Message 1: Fair question Dana, we start at $10,000 and customize from there based on your needs, sometimes it's a one time fee instead of monthly.\n\nMessage 2: The first call is where we figure out where you'd fit and what it'd run. Free for 15 minutes this week?";
  const d = p.decide({ ...base, cls: cls('cost_question', { draft_response: draft }), reply: reply('Cost?') });
  assert.equal(d.action, 'SEND', d.failed.join());
  assert(!/Message 1/.test(d.text));
});
t('price always goes out in his exact words, whatever the model drafted', () => {
  const d = p.decide({ ...base, cls: cls('cost_question', { draft_response: 'We start at $10,000, growth from $7,500. Are you free Thursday at 11?' }), reply: reply('Cost?') });
  assert.equal(d.action, 'SEND', d.failed.join());
  assert(d.text.includes('$5,500') && d.text.endsWith('Does Thursday, December 3 at 11 AM or 3 PM EST work?') && !d.text.includes('7,500'));
});
t('a flat no the model called soft gets no reply', () => {
  assert.equal(p.decide({ ...base, cls: cls('soft_no'), reply: reply('Not a fit.') }).action, 'CLOSE');
});
t('wrong person gets his exact line', () => {
  const d = p.decide({ ...base, cls: cls('referral', { draft_response: 'what is your CMO name?' }), reply: reply("I'm not the right person, our CMO handles it") });
  assert.equal(d.text, "Appreciate you saying so. Who's the right person to talk to about Acme's press and visibility? Happy to go straight to them.");
});
t('wrong person who names a contact goes to Vincent', () => {
  const d = p.decide({ ...base, cls: cls('referral'), reply: reply('Please reach out to Alex at alex@acme.com') });
  assert(d.failed.includes('no_named_contact'));
});
t('a picked time with no day on the table is a tap', () => {
  const d = p.decide({ ...base, cls: cls('picked_time', { picked_time_et: '2026-12-02T14:00' }), reply: reply('I am free at 2pm, sydney@x.com') });
  assert(d.failed.includes('day_named'));
});
t('someone who knows us is a tap', () => {
  const d = p.decide({ ...base, cls: cls('interested'), reply: reply('Great to hear from you! Sure, let us talk') });
  assert.equal(d.action, 'TAP');
  assert(d.failed.includes('not_known'));
});
t('model flag for a known person is a tap', () => {
  const d = p.decide({ ...base, cls: cls('interested', { known_relationship: true }), reply: reply('Sure') });
  assert(d.failed.includes('not_known'));
});
t('blocklisted (client) is a tap', () => {
  const d = p.decide({ ...base, blocklisted: true, cls: cls('interested'), reply: reply('Sure') });
  assert(d.failed.includes('not_known'));
});
t('low confidence is a tap', () => {
  const d = p.decide({ ...base, cls: cls('interested', { confidence: 0.6 }), reply: reply('Sure') });
  assert(d.failed.includes('confidence'));
});
t('failed classification is a tap', () => {
  const d = p.decide({ ...base, cls: { failed: true, classification: 'other' }, reply: reply('Sure') });
  assert.equal(d.action, 'TAP');
});
t('stale LinkedIn thread (we answered already) is a tap', () => {
  const d = p.decide({ ...base, facts: { lastFromThem: false }, cls: cls('interested'), reply: reply('Sure') });
  assert(d.failed.includes('thread_read'));
});
t('unreadable LinkedIn thread is a tap', () => {
  const d = p.decide({ ...base, facts: null, cls: cls('interested'), reply: reply('Sure') });
  assert(d.failed.includes('thread_read'));
});
t('referral partner asking how it works is a tap', () => {
  const d = p.decide({ ...base, cls: cls('more_info', { draft_response: 'Happy to. Short version...' }), reply: reply('How does the partnership work?', { lane: 'referral' }) });
  assert(d.failed.includes('lane'));
});
t('journalist is a tap', () => {
  const d = p.decide({ ...base, cls: cls('interested'), reply: reply("I'm a reporter at the Journal, sure") });
  assert(d.failed.includes('no_media_or_deal'));
});
t('placeholders, dashes and links block a send', () => {
  const a = p.decide({ ...base, cls: cls('guarantee', { draft_response: 'Does [day] at [time] work?' }), reply: reply('Is this paid?') });
  assert(a.failed.includes('no_placeholder'));
  const b = p.decide({ ...base, cls: cls('guarantee', { draft_response: 'Right instinct Dana — we earn it. Worth 15 minutes?' }), reply: reply('Is this paid?') });
  assert(b.failed.includes('no_dash'));
  const c = p.decide({ ...base, cls: cls('send_info', { draft_response: 'Here: https://calendly.com/x' }), reply: reply('Send info') });
  assert(c.failed.includes('no_link'));
});
t('a made-up time in a draft is a tap; the real ones pass', () => {
  const bad = p.decide({ ...base, cls: cls('send_info', { draft_response: 'Short version: we pitch. Does Friday, December 4 at 2 PM work?' }), reply: reply('Send a deck') });
  assert(bad.failed.includes('times_are_real'));
  const good = p.decide({ ...base, cls: cls('send_info', { draft_response: 'Short version: we pitch. Does Thursday, December 3 at 11 AM work?' }), reply: reply('Send a deck') });
  assert.equal(good.action, 'SEND', good.failed.join());
});
t('unlisted question auto-sends only when we have answered one like it', () => {
  const lo = p.decide({ ...base, cls: cls('question_other', { draft_response: 'Yes, we work nationally. Worth a quick call?', example_match: { sim: 0.2 } }), reply: reply('Do you work outside Texas?') });
  assert(lo.failed.includes('answered_like_before'));
  const hi = p.decide({ ...base, cls: cls('question_other', { draft_response: 'Yes, we work nationally. Worth a quick call?', example_match: { sim: 0.7 } }), reply: reply('Do you work outside Texas?') });
  assert.equal(hi.action, 'SEND', hi.failed.join());
});
t('competence test (not on the list) is a tap', () => {
  const d = p.decide({ ...base, cls: cls('competence_test', { draft_response: 'x?' }), reply: reply('Send me angles first') });
  assert(d.failed.includes('type_auto'));
});
t('caps stop it', () => {
  assert(p.decide({ ...base, counts: { today: 40, toLead: 0 }, cls: cls('interested'), reply: reply('Sure') }).failed.includes('daily_cap'));
  assert(p.decide({ ...base, counts: { today: 0, toLead: 3 }, cls: cls('interested'), reply: reply('Sure') }).failed.includes('per_lead_cap'));
});
t('mode off stops everything', () => {
  const d = p.decide({ ...base, cfg: p.config({ REPLY_AGENT_MODE: 'off' }), cls: cls('interested'), reply: reply('Sure') });
  assert(d.failed.includes('mode'));
});
t('an unknown mode value fails closed to off', () => {
  assert.equal(p.config({ REPLY_AGENT_MODE: 'yes please' }).mode, 'off');
});
t('out of office passes to the existing snooze', () => {
  assert.equal(p.decide({ ...base, cls: cls('ooo'), reply: reply('I am out until 12/8') }).action, 'PASS');
});

// Thread helpers
const ra = require('../services/replyAgent');
t('email quoted history is dropped', () => {
  assert.equal(ra.stripQuoted('Sure, Thursday works.\n\nOn Tue, Dec 1, 2026 at 9:00 AM Vincent <v@x.io> wrote:\n> Are you free'), 'Sure, Thursday works.');
});
t('LinkedIn thread maps senders', () => {
  const th = ra.linkedinThread({ messages: [{ sender: 'ME', body: 'Want the clip?' }, { sender: 'CORRESPONDENT', body: 'Sure' }] });
  assert.deepEqual(th.map(x => x.from), ['us', 'them']);
});

// Video price and sign-off (Vincent, 2026-12-01)
t('video price ask gets the video line with two real times', () => {
  const d = p.decide({ ...base, channel: 'email', thread: [{ from: 'us', text: 'Want the clip?' }, { from: 'them', text: 'what do you charge?' }], cls: cls('cost_question', { offer: 'video' }), reply: reply('what do you charge for that?', { email: 'd@a.com' }) });
  assert.equal(d.action, 'SEND', d.failed.join());
  assert(d.text.includes('$5,500 a month for clips made from footage you film') && d.text.includes('one time $10,000') && d.text.includes('Does Thursday, December 3 at 11 AM or 3 PM EST work?'));
});
t('PR price ask still gets the PR line', () => {
  const d = p.decide({ ...base, cls: cls('cost_question'), reply: reply('Cost?') });
  assert(d.text.includes('start at $10,000 a month') && !d.text.includes('video'));
});
const { signerFor, applySignoff } = require('../lib/signer');
t('sign-off follows the sending inbox', () => {
  assert.equal(signerFor('aaron@storygroup.io'), 'Aaron');
  assert.equal(signerFor('lydia@storygroupbookings.com', 'video'), 'Lydia');
  assert.equal(signerFor('mckennamoonan@executivecommslab.com'), 'McKenna');
  assert.equal(signerFor('vincentcatalano@storygroupsignals.com', 'video'), 'Vincent');
  assert.equal(signerFor('', 'video'), 'McKenna');
  assert.equal(applySignoff('Hi there?\n\nMcKenna', 'Lydia'), 'Hi there?\n\nLydia');
});

t('their local time after EST only when we know where they are', () => {
  const { addLocalTimes, locationOf } = require('../lib/localTime');
  const slots = { day: 'Wednesday, December 2', time1: '12 PM', time2: '4 PM', starts: ['2026-12-02T17:00:00.000Z', '2026-12-02T21:00:00.000Z'] };
  const msg = 'Does Wednesday, December 2 at 12 PM or 4 PM EST work?';
  assert.equal(addLocalTimes(msg, slots, 'Carlsbad, California, United States'), 'Does Wednesday, December 2 at 12 PM or 4 PM EST (9 AM or 1 PM PST) work?');
  assert.equal(addLocalTimes(msg, slots, 'TX'), 'Does Wednesday, December 2 at 12 PM or 4 PM EST (11 AM or 3 PM CST) work?');
  for (const loc of ['MA', 'New York City Metropolitan Area', 'United States', 'N/A', '', 'Toronto, Ontario, Canada']) assert.equal(addLocalTimes(msg, slots, loc), msg);
  assert.equal(addLocalTimes(addLocalTimes(msg, slots, 'CA'), slots, 'CA'), addLocalTimes(msg, slots, 'CA'));
  assert.equal(addLocalTimes(msg, null, 'CA'), msg);
  assert.equal(locationOf({ raw_payload: { lead: { location: 'Seattle, Washington' } } }), 'Seattle, Washington');
  assert.equal(locationOf({}, { state: 'N/A' }), '');
  assert.equal(locationOf({}, { state: 'NV' }), 'NV');
});

// Golden examples retrieval (needs data/golden_examples.json; skipped when absent)
const ge = require('../lib/goldenExamples');
const ex = ge.nearest({ text: 'How much does this cost?', channel: 'linkedin' });
if (ex.length) {
  t('retrieval returns 4 examples with similarity', () => {
    assert.equal(ex.length, 4);
    assert(typeof ex[0].sim === 'number');
    assert(ge.formatForPrompt(ex).includes('rules above ALWAYS win'));
  });
} else console.log('skip retrieval (no data/golden_examples.json)');

console.log(`\n${n} checks passed`);
