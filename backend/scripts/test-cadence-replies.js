// Ad lead replies and openers (Vincent, 12/6): opener by GHL source, held
// drafts with prices only from config, follow-up dates, their own time inside
// 9 to 5 Central, and the booking confirm. No network, no Firestore, no sends.
// Run: node scripts/test-cadence-replies.js
const path = require('path');
function stub(rel, exports) {
  const p = require.resolve(path.join(__dirname, '..', rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
stub('services/db.js', { db: { collection: () => ({ doc: () => ({}) }) }, addLog: async () => {} });
const copy = require('../lib/cadenceCopy');
const triage = require('../services/cadenceTriage');
const autoBook = require('../services/autoBook');
const cadence = require('../services/cadence');
const pricing = require('../lib/approvedPricing');

let fail = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const email1 = copy.TRACKS.intro.find(s => s.id === 'email1');
const text1 = copy.TRACKS.intro.find(s => s.id === 'text1');
const email3 = copy.TRACKS.intro.find(s => s.id === 'email3');
const t = { day: 'Tuesday', am: '11:00am', pm: '3:30pm', today: null, time: '11:00am' };
const src = s => `Go High Level opportunity assigned to you (${s})`;

// Openers
const web = { first_name: 'Kamesha', email: 'k@x.com', source: src('Website - Contact Form') };
const dm = { first_name: 'Amber', email: 'a@x.com', source: src('Social DM') };
const ad = { first_name: 'Pat', email: 'p@x.com', source: src('Paid Social; details from its note') };
const mixed = { first_name: 'Lee', email: 'l@x.com', source: src('Website Contact Form, Paid Social') };
const intake = { first_name: 'Sam', email: 's@x.com', source: 'New Lead email' };
const backlog = { first_name: 'Jo', email: 'j@x.com', opener: 'sg', source: src('Website - Contact Form') };
const e1 = l => copy.render(email1, email1.template, l, t);
// Email 1 since 12/16: short, opens with what they said.
const AD_WORDS = /Facebook|Instagram|Impossible/;
const ask1 = 'Do you have time for a quick call Tuesday at 11:00am or 3:30pm ET?';
ok(e1(web) === `Hey Kamesha,\n\nSaw you reached out on our website and wanted to hear what you're working on.\n\n${ask1}\n\nVincent`, 'website lead, no answer: whole email');
ok(e1(dm).includes("Saw your message come through and wanted to hear what you're working on."), 'Social DM lead');
ok(e1(mixed).includes('Saw you reached out to Story Group and') && e1(backlog).includes('Saw you reached out to Story Group and'), 'website + paid social, and older leads: neutral opener');
ok(e1(ad).includes('Saw your form come through and') && e1(intake).includes('Saw your form come through and'), 'Facebook form leads');
ok([web, dm, mixed, ad, intake, backlog].every(l => !AD_WORDS.test(e1(l))), 'no ad name in any Email 1');
const said = v => ({ ...ad, form_answers: [{ label: 'Role', value: 'Founder / CEO' }, { label: 'Challenge', value: v }] });
ok(e1(said('Strong work, but not enough visibility')).includes("Saw your form come through. You mentioned the work is strong but not enough people see it. That's the most common thing we fix.\n\n"), 'challenge read off GHL: visibility');
ok(e1(said('Getting attention but not authority')).includes("come through. You mentioned you're getting attention but not authority."), 'challenge read off GHL: authority');
ok(e1(said('Not sure where the gap is')).includes("come through. You mentioned you're not sure where the gap is."), 'challenge read off GHL: gap');
const dmForm = { ...dm, form_answers: [{ label: 'Challenge', value: 'Not sure where the gap is' }] };
ok(e1(dmForm).includes("Saw your form come through. You mentioned you're not sure"), 'labeled Social DM but filled out the Facebook form: says form');
ok(copy.render(text1, text1.template, { ...dmForm, email1_text: e1(dmForm) }, t).includes('form you filled out on Facebook or Instagram'), 'and Text 1 says form too');
ok(e1(said('Something new')).includes('come through and wanted to hear'), 'an answer we have no line for: plain opener');
ok(e1({ ...ad, frustration: 'Not sure where the gap is' }).includes('not sure where the gap is'), 'older field still works');
const q = x => copy.render(email1, email1.template, ad, { ...t, ...x });
ok(q({ today: '2:00pm', zone: 'CT', day: 'Thursday', am: '9:30am' }).includes('Do you have time for a quick call today at 2:00pm CT, or is Thursday at 9:30am better?'), 'today or one other time');
ok(q({ day: 'December 28' }).includes('a quick call on December 28 at'), 'a date reads right');
ok(q({ day: null, am: null, pm: null, today: '2:00pm' }).includes('today at 2:00pm ET?') && q({ day: null, am: null, pm: null }).includes('What does your week look like'), 'only today, or a full calendar');
ok(copy.usesTimes(email1.template), 'Email 1 still plans and holds times');
ok(!/[–—]|undefined|null|\{/.test([web, dm, mixed, ad, said('Not sure where the gap is')].map(e1).join()), 'no dashes or leftovers');
const t1 = l => copy.render(text1, text1.template, l, t);
ok(t1({ ...web, email1_text: e1(web) }).includes('your note through our website'), 'Text 1 matches the website Email 1');
ok(t1({ ...ad, email1_text: e1(ad) }).includes('form you filled out on Facebook'), 'Text 1 after the new Email 1 names the form');
ok(t1({ ...dm, email1_text: e1(dm) }).includes('your note to Story Group'), 'Text 1 after the new Email 1, DM lead');
ok(t1({ ...web, email1_text: 'Thanks for filling out our "Become Impossible to Ignore" form on Facebook or Instagram.' }).includes('form you filled out on Facebook'), 'Text 1 matches an Email 1 already sent with the old line');
const e3 = copy.render(email3, email3.template, { ...web, email1_sent_at: new Date() }, t, { when: 'last week' });
ok(e3.includes('You reached out through our website') && !/Facebook/.test(e3), 'Email 3: website wording');

// Pricing: one source, code-written, stray figures rejected
const ask = 'Does Tuesday at 11:00am or 3:30pm ET work?';
const lead = { first_name: 'Amber', email: 'a@x.com' };
let d = triage.finishDraft(lead, { category: 'pricing', draft: 'Hey Amber,\n\nGreat question.\n\n[PRICE]\n\n' + ask + '\n\nBest,\nVincent' }, ask);
ok(d.draft.includes('$10,000 a month') && d.draft.includes('$5,500') && d.draft.endsWith('Best,\nVincent'), 'pricing draft: [PRICE] filled from config');
d = triage.finishDraft(lead, { category: 'question', draft: 'Hey Amber,\n\nKickstart is $5,500 or two payments of $2,750.\n\nBest,\nVincent' }, ask);
ok(!d.draft.includes('$2,750') && d.notes.some(n => /unapproved/.test(n)), 'unapproved figure: draft thrown out');
d = triage.finishDraft(lead, { category: 'defer', draft: 'Hey Amber — sounds good, talk in March.\n\nBest,\nVincent' }, ask);
ok(!/[–—]/.test(d.draft), 'dashes removed');
ok(pricing.strayAmounts('$10,000 and $5,500').length === 0, 'approved amounts pass');

// Follow-up dates
const now = new Date('2026-12-06T18:00:00Z');
// Texts read like texts: no greeting, no sign-off (review 12/6).
d = triage.finishDraft(lead, { category: 'question', draft: 'Hey Amber,\n\nHappy to walk you through it on a call. ' + ask + '\n\nBest,\nVincent' }, ask, { channel: 'sms' });
ok(!/Best,|Vincent$/.test(d.draft) && d.draft.includes(ask), 'sms draft: sign-off stripped, ask kept');
d = triage.finishDraft(lead, { category: 'pricing', draft: 'It is $7,000.' }, ask, { channel: 'sms' });
ok(!/\$7,000|Best,|Hey Amber/.test(d.draft) && /\$10,000/.test(d.draft), 'sms pricing fallback: approved price, no greeting or sign-off');
// A lead with a call booked is not offered new times.
const booked = { ...lead, state: 'meeting', meeting_at: new Date(Date.now() + 3 * 864e5) };
const ml = triage.meetingLabel(booked);
ok(/^[A-Z][a-z]+ \d{1,2}\/\d{1,2} at \d{1,2}:\d{2}[ap]m ET$/.test(ml || ''), `meeting label: ${ml}`);
ok(triage.meetingLabel({ ...lead, state: 'meeting', meeting_at: new Date(Date.now() - 864e5) }) === null, 'past meeting: no label');
ok(triage.meetingLabel({ ...lead, state: 'replied', meeting_at: new Date(Date.now() + 864e5) }) === null, 'not in meeting state: no label');
d = triage.finishDraft(booked, { category: 'pricing', draft: 'Sure, it is $7,000 a month.' }, ask, { meeting: ml });
ok(!d.draft.includes(ask) && /\$10,000/.test(d.draft) && /Best,\nVincent$/.test(d.draft), 'booked lead pricing fallback: no times offered');
d = triage.finishDraft(lead, { category: 'pricing', draft: 'Sure, $7,000.' }, ask, { moveTo: 'Wednesday 12/9 at 2:00pm ET' });
ok(!d.draft.includes(ask) && /\$10,000/.test(d.draft), 'move request fallback: no other times offered');
ok(/Booking confirm/.test(cadence.touchesSoFar({ timeline: [{ kind: 'sent', step: 'confirm', channel: 'email', at: new Date() }] })), 'sheet touches: confirm reads "Booking confirm"');
// A reminder never lands within an hour of the booking confirm (12/6).
const mk = hoursOut => ({ email: 'a@x.com', running: true, track: 'meeting', steps_done: {}, meeting_source: 'auto-booked from their reply',
  meeting_at: new Date(Date.now() + hoursOut * 36e5), booking: { booked_at: new Date() } });
let ns = cadence.nextStep(mk(24.3));
ok(ns.step.id === 'remind24_email' && /less than an hour/.test(ns.skip || ''), 'booked 24.3h out: 24h reminder skipped (would land 18 min after the confirm)');
ns = cadence.nextStep(mk(30));
ok(ns.step.id === 'remind24_email' && ns.due && !ns.skip, 'booked 30h out: 24h reminder still goes');
ns = cadence.nextStep({ ...mk(1.5), steps_done: { remind24_email: { status: 'skipped' } } });
ok(ns.step.id === 'remind1_email' && /less than an hour/.test(ns.skip || ''), 'booked 90 min out: 1h reminder skipped');
ns = cadence.nextStep({ ...mk(5), steps_done: { remind24_email: { status: 'skipped' } } });
ok(ns.step.id === 'remind1_email' && ns.due && !ns.skip, 'booked 5h out: 1h reminder still goes');
ns = cadence.nextStep({ ...mk(30), meeting_source: 'GHL calendar' });
ok(/GHL calendar sends this/.test(ns.skip || ''), 'GHL calendar booking: our reminders stay off');
ok(!triage.followUpDate('2027-03-01', now).guessed, 'March: dated task on 2027-03-01');
ok(triage.followUpDate(null, now).guessed && triage.followUpDate(null, now).at > now, 'no date: 2 weeks out');
ok(triage.followUpDate('2025-01-01', now).guessed, 'a past date is not trusted');

// Long replies
ok(triage.isLong('Hi Vincent, one. Two. Three. Four. Five sentences here.'), '5 sentences = long');
ok(!triage.isLong('3:30 P.M. E.T. Thank you!\n\nOn Wed, Dec 2, 2026 at 4:17 PM Vincent Catalano <v@x> wrote:\n> lots of quoted text. a. b. c. d. e. f.'), 'quoted thread not counted');

// Their own time: 9 to 5 Central weekdays
const sun = new Date('2026-12-06T18:00:00Z');
ok(autoBook.ownTimeBlocker(new Date('2026-12-09T23:00:00Z'), sun) === 'outside 9am to 5pm Central', "Azaa's Wed 6pm ET: outside hours, held");
ok(autoBook.ownTimeBlocker(new Date('2026-12-09T22:00:00Z'), sun) === null, 'Wed 4pm Central: bookable');
ok(autoBook.ownTimeBlocker(new Date('2026-12-09T15:00:00Z'), sun) === null, 'Wed 9am Central: bookable');
ok(autoBook.ownTimeBlocker(new Date('2026-12-12T17:00:00Z'), sun) === 'not a business day', 'Saturday: held');

// The lead's own time zone (Keith Coleman, 12/7: offered "10:30am ET", meant 10:30 Central).
{
  const slots = require('../services/cadenceSlots');
  const zoned = require('../lib/zoned');
  const ctLead = { first_name: 'Keith', email: 'k2@x.com', tz: 'America/Chicago', source: src('Social DM') };
  const offer = { day: new Date('2026-12-08T17:00:00Z'), am: new Date('2026-12-08T15:30:00Z'), pm: new Date('2026-12-08T18:00:00Z'), today: null };
  const ref = new Date('2026-12-07T05:00:00Z');
  const lct = slots.labels(offer, ref, zoned.leadTz(ctLead));
  ok(lct.am === '9:30am' && lct.pm === '12:00pm' && lct.zone === 'CT' && lct.day === 'Tuesday', `Central lead: times in Central (${lct.day} ${lct.am} / ${lct.pm} ${lct.zone})`);
  const let_ = slots.labels(offer, ref);
  ok(let_.am === '10:30am' && let_.zone === 'ET', 'no zone given: Eastern, as before');
  ok(zoned.leadTz({ tz: 'Europe/Paris' }) === 'America/New_York' && zoned.leadTz({}) === 'America/New_York', 'unknown zone: Eastern');
  const e1ct = copy.render(email1, email1.template, ctLead, lct);
  ok(/quick call Tuesday at 9:30am or 12:00pm CT\?/.test(e1ct) && !/\bET\b/.test(e1ct), 'Email 1 to a Central lead asks in CT');
  const saved = copy.render(text1, 'Hey {first}, does {day} at {time} ET work?', ctLead, lct);
  ok(saved === 'Hey Keith, does Tuesday at 9:30am CT work?', `saved copy with a literal ET follows the lead's zone: ${saved}`);
  const rem = copy.TRACKS.meeting.find(x => x.id === 'remind1_email');
  const remText = copy.render(rem, rem.template, ctLead, {}, { day: 'Tuesday', time: '10:30am', zone: 'CT' });
  ok(/talking at 10:30am CT\./.test(remText), `1h reminder in the lead's zone: ${remText.split('\n')[0]}`);
  const cct = cadence.confirmText(ctLead, new Date('2026-12-08T16:30:00Z'), 'k2@x.com');
  ok(cct.includes('Tuesday, December 8 at 10:30am CT.') && !/\bET\b/.test(cct), 'confirm email to a Central lead says CT');
  const mv = cadence.movedText(ctLead, new Date('2026-12-08T16:30:00Z'), 'k2@x.com');
  ok(mv.startsWith('Hey Keith,') && mv.includes('I moved us to Tuesday, December 8 at 10:30am CT.') && mv.endsWith('Best,\nVincent') && !/sorry|[–—]/i.test(mv), 'moved note: new time in their zone, no apology');
  ok(/10:30am CT/.test(cadence.movedSms(ctLead, new Date('2026-12-08T16:30:00Z'), 'k2@x.com')), 'moved text: their zone');
  ok(triage.timesAsk(lct) === 'Does Tuesday at 9:30am or 12:00pm CT work?', 'held draft ask in the lead\'s zone');
  const mlct = triage.meetingLabel({ ...ctLead, state: 'meeting', meeting_at: new Date(Date.now() + 3 * 864e5) });
  ok(/ CT$/.test(mlct || ''), `booked Central lead: ${mlct}`);
  // No apologies in a held draft.
  let a = triage.finishDraft(ctLead, { category: 'reschedule', draft: 'Hey Keith,\n\nGot it, sorry for the mix up there, that was 10:30am Eastern. Does Tuesday at 9:30am CT work?\n\nBest,\nVincent' }, ask);
  ok(!/sorry/i.test(a.draft) && a.draft.includes('Does Tuesday at 9:30am CT work?') && a.draft.startsWith('Hey Keith,') && a.notes.some(n => /apology/.test(n)), 'apology cut from a draft, the rest kept');
  a = triage.finishDraft(ctLead, { category: 'other', draft: 'Hey Keith,\n\nSorry to hear about the injury. Happy to talk when you are back.\n\nBest,\nVincent' }, ask);
  ok(/Sorry to hear/.test(a.draft) && !a.notes.some(n => /apology/.test(n)), 'sympathy is not an apology');
}

// Declined invites (Kathy Tarochione, 12/7): one check-in, reminders wait.
{
  const dw = require('../services/declineWatch');
  const ev = (resp, extra = []) => ({ id: 'e1', title: 'Kathy T', start: '2026-12-08T16:30:00Z', organizerIsMe: true, attendees: [{ email: 'vincent@storygroup.io', self: true, response: 'accepted' }, { email: 'kathy@x.com', name: 'Kathy', response: resp }, ...extra] });
  ok(dw.allDeclined(ev('declined')), 'guest declined: seen');
  ok(!dw.allDeclined(ev('accepted')) && !dw.allDeclined(ev('needsAction')), 'accepted or no answer: left alone');
  ok(!dw.allDeclined(ev('declined', [{ email: 'cfo@x.com', response: 'accepted' }])), 'one of two guests declined: the call is still on');
  ok(dw.allDeclined(ev('declined', [{ email: 'michelle@storygroup.io', response: 'accepted' }])), 'teammates on the invite do not count as guests');
  const kl = { first_name: 'Kathy', email: 'kathy@x.com', tz: 'America/Chicago', state: 'meeting', meeting_at: new Date('2026-12-08T16:30:00Z'), running: true, track: 'meeting', meeting_source: 'GHL calendar' };
  ok(dw.sameMeeting(kl, ev('declined')) && !dw.sameMeeting({ ...kl, meeting_at: new Date('2026-12-09T16:30:00Z') }, ev('declined')) && !dw.sameMeeting({ ...kl, state: 'replied' }, ev('declined')), 'only the call the lead record still has');
  const dec = new Date('2026-12-07T21:43:00Z');
  ok(dw.wroteSince({ timeline: [{ kind: 'reply', reply_at: new Date('2026-12-07T21:45:00Z') }] }, dec), 'emailed right after declining: reply path owns it');
  ok(dw.wroteSince({ timeline: [{ kind: 'reply', reply_at: new Date('2026-12-07T21:35:00Z') }] }, dec), 'emailed just before clicking No: still counts');
  ok(!dw.wroteSince({ timeline: [{ kind: 'reply', reply_at: new Date('2026-12-07T15:00:00Z') }, { kind: 'sent', at: new Date('2026-12-07T21:50:00Z') }] }, dec), 'an old reply or our own email is not writing in');
  const ask2 = 'Does Wednesday at 10:00am or 1:30pm CT work?';
  const ce = dw.checkInEmail(kl, ask2);
  ok(ce.startsWith('Hey Kathy,') && ce.includes(ask2) && ce.endsWith('Best,\nVincent') && !/sorry|apolog|[–—]| - /i.test(ce), 'check-in email: their times, no apology, no dashes');
  const cs2 = dw.checkInSms(kl, ask2);
  ok(cs2.startsWith('Hey Kathy,') && cs2.includes(ask2) && !/Best,|Vincent/.test(cs2), 'check-in text: no sign-off');
  const future = { ...kl, meeting_at: new Date(Date.now() + 20 * 36e5), meeting_source: 'auto-booked from their reply', steps_done: { remind24_email: { status: 'skipped' } } };
  let ns = cadence.nextStep({ ...future, meeting_declined: true });
  ok(ns && ns.held && ns.declined && !ns.due && !ns.skip, 'declined call: reminders wait, nothing is skipped or due');
  ns = cadence.nextStep(future);
  ok(ns && ns.step.id === 'remind1_email' && ns.due && !ns.held, 'not declined: 1h reminder as before');
}

// Booking confirm
const c = cadence.confirmText({ first_name: 'Ana' }, new Date('2026-12-08T20:30:00Z'), 'ana@x.com');
ok(c.startsWith('Hey Ana,') && c.includes('Tuesday, December 8 at 3:30pm ET') && c.includes('Google Meet') && c.endsWith('Best,\nVincent') && !/[–—]/.test(c), 'confirm email names the day, time, invite; signed Vincent');
ok(cadence.confirmText({ first_name: 'x' }, new Date('2026-12-08T20:30:00Z'), null).startsWith('Hello,'), 'confirm: name in doubt gets Hello');
const cs = cadence.confirmSms({ first_name: 'Ana' }, new Date('2026-12-08T20:30:00Z'), 'ana@x.com');
console.log('  sms confirm:', cs);
ok(cs.includes('Tuesday, December 8 at 3:30pm ET') && cs.startsWith('Perfect Ana,') && !/[—–]| - /.test(cs), 'sms confirm: day, time, name, no dashes');
ok(cadence.confirmSms({ first_name: 'x' }, new Date('2026-12-08T20:30:00Z'), null).startsWith("Perfect, you're"), 'sms confirm: name in doubt drops the name');

// A finished lead (no reply to the full cadence) is still read for 14 days (12/11).
const nowT = new Date('2026-12-11T18:00:00Z');
ok(cadence.doneWatch({ state: 'done', last_touch_at: new Date('2026-12-11T17:30:00Z') }, nowT), 'finished lead: reply 7 minutes after the last email is still read');
ok(cadence.doneWatch({ state: 'done', last_touch_at: new Date('2026-11-30T17:30:00Z') }, nowT), 'finished lead: still read 11 days later');
ok(!cadence.doneWatch({ state: 'done', last_touch_at: new Date('2026-11-20T17:30:00Z') }, nowT), 'finished lead: dropped after 14 days');
ok(!cadence.doneWatch({ state: 'not_interested', last_touch_at: new Date('2026-12-11T17:30:00Z') }, nowT) && !cadence.doneWatch({ state: 'done' }, nowT), 'only finished leads with a last touch are watched');

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
