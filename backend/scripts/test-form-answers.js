// What a lead filled out shows in Reply Bot and on the call page (Vincent, 12/16).
// No Firestore, no network. Run: node scripts/test-form-answers.js
process.env.GHL_LOCATION_ID = 'loc';
const path = require('path');
const stub = (rel, exports) => { const p = require.resolve(path.join(__dirname, '..', rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
stub('services/db.js', { db: { collection: () => ({ doc: () => ({ set: async () => {}, get: async () => ({ exists: false, data: () => ({}) }) }) }) }, addLog: async () => {}, transcripts: {} });
const ghl = require('../services/ghl'); const cadence = require('../services/cadence');
const saved = []; const said = []; cadence.saveLead = async (e, u) => saved.push([e, u]); cadence.needsYou = async (t, h) => said.push(h);
let reads = 0; ghl.getContact = async () => { reads++; return {}; };
ghl.formAnswers = async () => [{ label: 'Role', value: 'Founder / CEO' }, { label: 'Challenge', value: 'Strong work, but not enough visibility' }, { label: 'Found on their own', value: 'Pretty often' }];
const K = require('../services/callList');
let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const lead = x => ({ email: 'v@x.co', first_name: 'Val', last_name: 'Lee', phone: '+15124441234', tz: 'America/Chicago', running: true, track: 'intro', state: 'active', ghl_contact_id: 'c', ...x });
const page = l => K.pageHtml({ link: { emails: ['v@x.co'] }, n: 0, total: 1, lead: l, ring_to: '+15125550000' }, 'id');
(async () => {
  const l = await K.loadAnswers(lead()); const t = K.filledOut(l).map(x => x.join(': ')).join(' | ');
  ok(t === 'Role: Founder / CEO | Challenge: Strong work, but not enough visibility | Found on their own: Pretty often', t);
  ok(saved.length === 1 && Object.keys(saved[0][1]).join() === 'form_answers', 'saved for reading only: the email wording fields are not touched');
  await K.loadAnswers(l); ok(reads === 1, 'read from Go High Level once, then kept');
  ok(/Challenge:<\/b> Strong work, but not enough visibility/.test(page(l)), 'call page shows it');
  ok(/Situation:<\/b> Too busy/.test(page(lead({ frustration: 'Too busy' }))), 'older leads still show what was on file');
  ok(!/undefined|null/.test(page(lead())), 'a lead with nothing filled out: no junk on the page');
  ok(/&lt;b&gt;/.test(page(lead({ form_answers: [{ label: 'Challenge', value: '<b>hi' .concat('>') }] })).replace('&lt;b&gt;hi&gt;', '&lt;b&gt;')) , 'their text is escaped');
  const full = ghl.formAnswers; let looks = 0; ghl.formAnswers = async () => (++looks < 3 ? [{ label: 'Role', value: 'Founder / CEO' }] : full());
  const late = await K.loadAnswers(lead(), { tries: 3, waitMs: 1 }); ok(looks === 3 && late.form_answers.length === 3, 'answer lands late: looked 3 times, got it'); ghl.formAnswers = full;
  ghl.getContact = async () => { throw new Error('down'); }; ok((await K.loadAnswers(lead())).email === 'v@x.co', 'Go High Level down: the message still goes out');
  console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
