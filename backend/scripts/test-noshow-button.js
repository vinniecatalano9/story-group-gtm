// The No-show button and "she didn't show" in the Reply Bot chat (12/22).
// No Firestore, no network, no Telegram. Run: node scripts/test-noshow-button.js
const path = require('path');
const stub = (rel, exports) => { const p = require.resolve(path.join(__dirname, '..', rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
Object.assign(process.env, { REPLYBOT_LOG: '/dev/null', FEED_TELEGRAM_CHAT: '1' });
const ME = 'me', start = new Date(Date.now() - 40 * 6e4).toISOString();
const STAGES = ['Booked Meeting', 'Show', 'No Show', 'No Reply', 'Qualified'];
let store, sent, puts, appt, opp, rebook, events, recordings, sentences, log, lead, claude, failSend, contact;
const reset = () => {
  store = {}; sent = []; puts = []; rebook = null; recordings = []; sentences = {}; log = []; failSend = false; claude = {};
  appt = { id: 'a1', startTime: '', appointmentStatus: 'confirmed', assignedUserId: ME }; contact = { id: 'c1' };
  opp = { id: 'o1', pipelineId: 'p', pipelineStageId: 'Booked Meeting', status: 'open', assignedTo: ME };
  events = [{ id: 'ev1', title: 'Pat Lee', start, description: 'Phone:- (757) 555-0100', organizerIsMe: true, meetLink: 'https://meet.google.com/abc', attendees: [{ email: 'pat@x.co', name: 'Pat Lee' }] }];
  lead = { email: 'pat@x.co', first_name: 'Pat', last_name: 'Lee', phone: '+17575550100', tagged_at: new Date(0), meeting_at: new Date(start), state: 'meeting', calls_read: [] };
};
const doc = k => ({
  get: async () => ({ exists: k in store, data: () => store[k] }),
  create: async d => { if (k in store) throw Object.assign(new Error('already exists'), { code: 6 }); store[k] = d; },
  set: async (d, o) => { store[k] = { ...(o ? store[k] : {}), ...d }; }, update: async d => { store[k] = { ...store[k], ...d }; }, delete: async () => { delete store[k]; },
});
const none = { get: async () => ({ docs: [] }) };
stub('services/db.js', { db: { collection: c => ({ doc: id => doc(`${c}/${id}`), where: () => none }) }, transcripts: { where: () => ({ get: async () => ({ docs: recordings.map(t => ({ id: t.id, data: () => t })) }) }) }, addLog: async () => {}, leads: {} });
stub('services/replyApprovals.js', { tg: async (method, body) => { sent.push({ method, ...body }); return { message_id: 900 + sent.length }; } });
stub('services/telegram.js', { noteForWorkBot: () => {}, sendTelegram: async t => { sent.push({ method: 'workbot', text: t }); } });
stub('services/calendar.js', { getEventsStartedBetween: async (a, b) => events.filter(e => new Date(e.start) >= a && new Date(e.start) <= b) });
stub('services/fireflies.js', { getRecentTranscripts: async () => recordings, graphql: async () => ({ active_meetings: [] }), getTranscript: async id => ({ sentences: sentences[id] || [] }) });
stub('services/followupDrafter.js', { transcriptText: t => (t.sentences || []).map(s => s.text).join(' ') });
stub('services/ringcentral.js', { isConfigured: () => true, api: async p => ({ records: /call-log/.test(p) ? log : [] }) });
stub('services/claude.js', { claudeJSON: async () => claude });
stub('services/adLeadsSheet.js', { appendNote: async () => true });
stub('services/ghl.js', {
  isConfigured: () => true, on: () => false, ME: () => ME, userName: () => 'McKenna', findContact: async () => contact,
  pipelines: async () => [{ id: 'p', name: 'LMD_Ads', stages: STAGES.map(name => ({ id: name, name })) }], oppsFor: async () => [opp],
  api: async (m, p, b) => {
    if (m === 'GET') return { events: appt ? [{ ...appt, startTime: new Date(new Date(start) - 5 * 36e5).toISOString().slice(0, 19).replace('T', ' ') }] : [] };
    puts.push([p, b]);
    if (/appointments/.test(p)) appt.appointmentStatus = b.appointmentStatus; else opp.pipelineStageId = b.pipelineStageId;
  },
});
stub('services/cadence.js', {
  MODE: () => 'live', needsYou: async (todo, text, extra = {}) => { if (failSend) return null; sent.push({ method: 'needsYou', todo, text, ...extra }); return { message_id: 900 + sent.length }; },
  ping: async () => {}, esc: s => s, fullName: l => `${l.first_name} ${l.last_name}`, DASHBOARD_URL: () => 'PAGE', getLead: async e => (e === lead.email ? lead : null), listLeads: async () => [lead], pendingCards: async () => [],
  saveLead: async (e, d) => Object.assign(lead, d), addTimeline: async () => {}, timelineEntry: (kind, x) => ({ kind, ...x }), noShowRebook: async () => { if (rebook instanceof Error) throw rebook; return rebook; },
});
const N = require('../services/noShow'), W = require('../cron/noshow-watch'), C = require('../services/cadenceCalls'), B = require('../services/replyBotChat');
let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const apptPuts = () => puts.filter(p => /appointments/.test(p[0])).length;
const empty = id => ({ id, title: 'Pat Lee', date: +new Date(start), duration: 2, participants: ['pat@x.co'] });
const voicemail = { id: 'rc', title: 'RingCentral call Pat Lee · Outbound', date: +new Date(start) + 12e4, duration: 0.4, participants: ['pat@x.co'] };
const tap = c => N.onTap({ id: 'q', data: c.reply_markup.inline_keyboard[0][0].callback_data, message: { message_id: 901, text: '🔴 NEEDS YOU: say if they showed\n\nCall with Pat Lee' } });
const last = m => sent.filter(s => s.method === m).pop();
const say = (text, actions) => { claude = { answer: 'On it.', actions }; return B.answer([{ message_id: 5, date: 1, text }]); };
(async () => {
  // The 12/22 miss: two empty Meet recordings and a voicemail with her greeting on it.
  reset(); recordings = [empty('m1'), empty('m2'), voicemail]; sentences.rc = [{ speaker_name: 'Speaker 1', text: 'Leave a message' }, { speaker_name: 'Speaker 2', text: 'Hey Pat' }];
  log = [{ duration: 59, result: 'Call connected' }];
  let r = await W.runNoShowWatch(); ok(r.results[0].verdict === 'unsure', `a voicemail is not a show: ${r.results[0].verdict}`);
  let card = last('needsYou'); ok(card && card.reply_markup.inline_keyboard[0][0].callback_data.length <= 64, 'the watch asks in Reply Bot with a button Telegram accepts');
  ok(apptPuts() === 0, 'asking marks nothing');
  await tap(card); ok(appt.appointmentStatus === 'noshow' && opp.pipelineStageId === 'No Show', 'tap marks the appointment and moves the deal');
  let e = last('editMessageText'); ok(e && /✅ Pat Lee is marked/.test(e.text) && !/NEEDS YOU/.test(e.text) && !e.reply_markup, 'the card becomes the receipt, no button left');
  ok(store['noshow_checks/ev1'].verdict === 'noshow', 'the watch will not re-check it');
  await tap(card); ok(apptPuts() === 1, 'a second tap does not fire the rebook email again');

  reset(); recordings = [empty('m1'), empty('m2')]; await C.checkCalls(); ok(sent.filter(s => s.method === 'needsYou').length === 1, 'two empty recordings, one card');
  log = [{ duration: 59, result: 'Call connected' }]; await W.runNoShowWatch(); ok(sent.filter(s => s.method === 'needsYou').length === 1, 'the watch does not ask a second time');

  reset(); recordings = [empty('m1')]; await C.checkCalls(); await W.runNoShowWatch(); ok(apptPuts() === 1 && last('editMessageReplyMarkup'), 'a sure no-show is still marked by itself, and the open button goes away');

  reset(); recordings = [{ ...empty('m1'), duration: 25 }]; r = await W.runNoShowWatch(); ok(r.results[0].verdict === 'show' && opp.pipelineStageId === 'Show', 'a 25 minute Meet is still a show');
  reset(); recordings = [empty('m1')]; sentences.m1 = [{ speaker_name: 'V', text: 'a' }, { speaker_name: 'P', text: 'b' }]; r = await W.runNoShowWatch(); ok(r.results[0].verdict === 'show', 'two voices on the Meet is still a show');
  reset(); recordings = [empty('m1'), voicemail]; log = [{ duration: 300, result: 'Call connected' }]; r = await W.runNoShowWatch(); ok(r.results[0].verdict === 'show', 'a real 5 minute phone call is still a show');

  reset(); await say('she didnt show', [{ type: 'no_show', email: 'pat@x.co' }]); ok(appt.appointmentStatus === 'noshow' && /✅ Pat Lee is marked/.test(last('sendMessage').text), 'saying it in the chat marks it');
  reset(); await say('she didnt show', [{ type: 'no_show', email: 'ana@x.co' }]); ok(!puts.length && /no booked call with ana/.test(last('sendMessage').text), 'someone without a recent call: nothing marked');
  reset(); await say('did pat show?', []); ok(!puts.length, 'a question marks nothing');
  reset(); events[0].start = new Date(Date.now() + 36e5).toISOString(); await say('pat no show', [{ type: 'no_show', email: 'pat@x.co' }]); ok(!puts.length, "a call that hasn't started: nothing marked");

  reset(); appt.assignedUserId = 'mck'; r = await N.markNoShow({ email: 'pat@x.co', start }); ok(!r.ok && !puts.length, "another rep's appointment is left alone");
  reset(); appt.appointmentStatus = 'cancelled'; r = await N.markNoShow({ email: 'pat@x.co', start }); ok(!r.ok && !puts.length, 'a cancelled appointment is left alone');
  reset(); appt = null; rebook = 'rebook email sent in their thread'; r = await N.markNoShow({ email: 'pat@x.co', start, name: 'Pat Lee' }); ok(/rebook email sent/.test(r.line) && opp.pipelineStageId === 'No Show', 'a bot booked call gets our rebook email');
  reset(); appt = null; rebook = new Error('boom'); r = await N.markNoShow({ email: 'pat@x.co', start }); ok(r.ok && /check their thread/.test(r.line), 'rebook email error is reported, not retried');
  reset(); opp.pipelineStageId = 'No Reply'; await N.markNoShow({ email: 'pat@x.co', start }); ok(opp.pipelineStageId === 'No Show', 'a deal in No Reply moves');
  reset(); opp.pipelineStageId = 'Qualified'; await N.markNoShow({ email: 'pat@x.co', start }); ok(opp.pipelineStageId === 'Qualified', 'a deal further along stays put');
  reset(); recordings = [empty('m1')]; log = [{ duration: 59, result: 'Call connected' }]; failSend = true; await W.runNoShowWatch(); ok(last('workbot') && !Object.keys(store).some(k => k.startsWith('noshow_cards')), 'Reply Bot down: the plain Work Bot line still goes');
  console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
