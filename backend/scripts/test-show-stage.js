// A booked call moves the card: talked = Show, only a voicemail = No Show (12/15).
// No Firestore, no network. Run: node scripts/test-show-stage.js
const path = require('path');
const stub = (rel, exports) => { const p = require.resolve(path.join(__dirname, '..', rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
Object.assign(process.env, { GHL_API_KEY: 'x', GHL_LOCATION_ID: 'loc', CRM_PROVIDER: 'ghl', GHL_PIPELINE: 'LMD_Ads', GHL_STAGES: '' });
const STAGES = ['Inbound Lead', 'Lead Assigned', 'Contact #1', 'Booked Meeting', 'Show', 'No Show', '2nd Call Scheduled', 'Qualified', 'Closed Lost', 'Unqualified', 'No Reply'];
const ME = '1sYe8kXrHXBXYGZYGJmI';
let opp;
global.fetch = async (url, o = {}) => {
  const u = String(url); let d = {};
  if (u.includes('/opportunities/pipelines')) d = { pipelines: [{ id: 'p', name: 'LMD_Ads', stages: STAGES.map((name, i) => ({ id: `s${i}`, name, position: i })) }] };
  else if (o.method === 'PUT') opp.pipelineStageId = JSON.parse(o.body).pipelineStageId;
  else if (u.includes('/opportunities/')) d = { opportunity: opp };
  return { ok: true, status: 200, text: async () => JSON.stringify(d) };
};
const at = new Date('2026-12-08T16:30:00Z'); const mins = n => new Date(+at + n * 6e4);
let lead, trans, outcome, set = [];
const ref = { update: async () => {} };
stub('services/db.js', { db: { collection: () => ({ doc: () => ref }) }, transcripts: { where: () => ({ get: async () => ({ docs: [{ id: 't', data: () => trans }] }) }) }, addLog: async () => {}, leads: {} });
stub('services/claude.js', { claudeJSON: async () => ({ outcome, reason: 'r', meeting_at: '2026-12-20T15:00:00Z' }) });
stub('services/followupDrafter.js', { transcriptText: () => 'x'.repeat(300) });
stub('services/fireflies.js', { getTranscript: async () => ({}) });
stub('services/adLeadsSheet.js', { appendNote: async () => true });
stub('services/cadence.js', { listLeads: async () => [lead], realEmail: l => l.email, fullName: l => `${l.first_name} ${l.last_name}`, esc: s => s, setOutcome: async (e, o) => { set.push(o); lead.meeting_at = null; }, logToNutshell: async () => {}, addTimeline: async () => {}, timelineEntry: (k, x) => ({ kind: k, ...x }), needsYou: async () => {}, ping: async () => {}, DASHBOARD_URL: () => '' });
const C = require('../services/cadenceCalls');
let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const run = async (stage, result, { start = 2, owner = ME, meeting = at } = {}) => {
  opp = { id: 'o', pipelineId: 'p', status: 'open', assignedTo: owner, pipelineStageId: `s${STAGES.indexOf(stage)}` };
  lead = { email: 'pat@x.co', first_name: 'Pat', last_name: 'Lee', tagged_at: mins(-9999), meeting_at: meeting, ghl_opp_id: 'o', state: 'meeting' };
  trans = { date: mins(start).toISOString(), title: 'RingCentral call: Pat Lee', participants: ['pat@x.co'] }; outcome = result;
  await C.checkCalls(); return STAGES[Number(opp.pipelineStageId.slice(1))];
};
(async () => {
  let s;
  s = await run('Booked Meeting', 'hit_once'); ok(s === 'Show', `talked on the booked call: ${s}`);
  s = await run('Booked Meeting', 'meeting'); ok(s === 'Show', `talked and booked the next one: ${s}`);
  s = await run('Booked Meeting', 'no_answer'); ok(s === 'No Show', `only a voicemail at the booked time: ${s}`);
  s = await run('No Show', 'talked_yes'); ok(s === 'Show', `marked No Show, then they talked: ${s}`);
  s = await run('Show', 'no_answer'); ok(s === 'Show', `already Show, a later voicemail changes nothing: ${s}`);
  s = await run('Qualified', 'hit_once'); ok(s === 'Qualified', `further along stays put: ${s}`);
  s = await run('Booked Meeting', 'unclear'); ok(s === 'Booked Meeting', `can't tell: ${s}`);
  s = await run('Contact #1', 'hit_once', { meeting: null }); ok(s === 'Contact #1', `a cold call that got answered is not a Show: ${s}`);
  s = await run('Booked Meeting', 'no_answer', { start: -60 * 24 }); ok(s === 'Booked Meeting', `a voicemail the day before the meeting: ${s}`);
  s = await run('Booked Meeting', 'hit_once', { owner: 'someone' }); ok(s === 'Booked Meeting', `another rep's card is left alone: ${s}`);
  console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
})();
