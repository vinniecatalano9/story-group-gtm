// Reply Bot: only messages that need Vincent buzz and open with the red
// NEEDS YOU line; everything else is silent FYI; newsletters get no card
// (Vincent, 2026-12-10: "I can't tell if they need me or not").
// Fake Telegram: nothing is sent. Run: node scripts/test-replybot-labels.js
const path = require('path');
const sent = [];
const rp = require.resolve(path.join(__dirname, '..', 'services/replyApprovals'));
const real = require(rp);
require.cache[rp].exports = { ...real, tg: async (method, body) => { sent.push({ method, ...body }); return { message_id: sent.length }; } };
const cadence = require('../services/cadence');
const { notAReply, buildCard } = real;

let fails = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) fails++; };

(async () => {
  // FYI vs NEEDS YOU
  await cadence.ping('🆕 New ad lead <b>Test</b>');
  check('FYI ping is silent', sent[0].disable_notification === true);
  check('FYI ping has no red line', !/NEEDS YOU/.test(sent[0].text));
  await cadence.needsYou('add Dr. Brown to the invite', '📅 <b>Test</b> booked');
  check('needsYou buzzes', sent[1].disable_notification === false);
  check('needsYou opens with the red line and the to-do', sent[1].text.startsWith('🔴 <b>NEEDS YOU:</b> add Dr. Brown to the invite'));

  // What an ad lead reply asks of him
  const t = cadence.replyTodo;
  check('held draft needs him', t({ after: '✍️ <b>Held for you</b> (other). Nothing was sent.' }) === 'answer them (draft below)');
  check('draft failed needs him', /yourself/.test(t({ after: '✍️ Draft failed (x). Answer this one yourself.' })));
  check('Book button needs him', t({ booking: { line: 'Picked Wednesday 1pm?', button: { text: 'Book' } } }) === 'tap Book to confirm the time');
  check('Claude failure needs him', /error/.test(t({ booking: { line: "📅 Couldn't check whether they picked a time: Claude CLI failed" } })));
  check('confirm failed needs him', t({ booking: { booked: true, line: '📅 Booked' }, after: '⚠️ Booked, but the confirm email failed (x). Send them a quick note.' }) !== '');
  check('booked and confirmed is FYI', t({ booking: { booked: true, line: '📅 Booked Wednesday at 10:00am ET.' }, after: '✉️ Confirm sent in their email thread.' }) === '');
  check('which-time ask sent is FYI', t({ booking: { line: '' }, after: '💬 Asked which time works.' }) === '');

  // Reply cards
  const reply = { full_name: 'Amy Lamphere', company_name: 'Storyline Collection', eaccount: 'x@y.com', reply_text: 'Yes, show me' };
  check('reply card with a draft opens with the red line', buildCard({ id: '1', reply, kind: 'draft', draft: 'Here you go', channel: 'email' }).text.startsWith('🔴 <b>NEEDS YOU:</b> tap Review'));
  check('reply card with no draft says so', /NEEDS YOU:<\/b> no draft/.test(buildCard({ id: '1', reply, kind: 'draft', draft: '', channel: 'email' }).text));

  // Newsletters and our own mail get no card; real replies always do
  const nl = { classification: 'other', reply_subject: 'What If This Could Be Your 2027 Story?', reply_text: 'Hey Fixx Fam! Scholarship... Unsubscribe here', email: 'ariel@fixxedstudios.com' };
  check('newsletter: no card', notAReply(nl) === 'newsletter');
  check('our own inbox: no card', notAReply({ email: 'vincent@storygroup.io', classification: 'other', reply_subject: 'Invitation: CRM Team Training' }) === 'our own inbox');
  check('Michelle\'s "YES" (Outlook quote) gets a card', notAReply({ classification: 'other', reply_subject: 'RE: phone video for X', reply_text: 'YES From: McKenna Moonan <m@x.com> Sent: Tuesday', email: 'michelle@x.com' }) === '');
  check('Amy\'s yes gets a card', notAReply({ classification: 'cost_question', reply_subject: 'Re: phone video for Storyline Collection', reply_text: 'Yes, show me a 30-second example', email: 'amy@storylinecollection.com' }) === '');
  check('fresh-subject note with no unsubscribe link gets a card', notAReply({ classification: 'other', reply_subject: 'video', reply_text: 'Saw your note, can we talk?', email: 'a@b.com' }) === '');
  check('interested reply is never filtered, even with a footer link', notAReply({ classification: 'interested', reply_subject: 'Hello', reply_text: 'Yes please. Unsubscribe', email: 'a@b.com' }) === '');

  console.log(fails ? `\n${fails} FAILED` : '\nAll passed');
  process.exit(fails ? 1 : 0);
})();
