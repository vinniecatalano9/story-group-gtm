// A yes with no time picked gets "which one?" on its own (Vincent, 12/8,
// after Olivia Sserabira's "yes Wednesday works for me" was held for him).
// In-memory Firestore, fake Claude, mailer, texts and Telegram: nothing is sent.
// Run: node scripts/test-which-time.js
const path = require('path');
function stub(rel, exports) {
  const p = require.resolve(path.join(__dirname, '..', rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}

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
  const ref = {
    id,
    get: async () => ({ id, exists: col(name).has(id), data: () => col(name).get(id) }),
    set: async (d, o) => { col(name).set(id, o && o.merge ? { ...(col(name).get(id) || {}), ...d } : { ...d }); },
    update: async d => { if (!col(name).has(id)) throw new Error(`no doc ${name}/${id}`); applyUpdate(col(name).get(id), d); },
    delete: async () => { col(name).delete(id); },
  };
  return ref;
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

// ── Fakes for everything that would leave the machine ────────────────────────
const sent = { email: [], sms: [], drafts: [], pings: [] };
let matchAnswer = null; // what "Claude" says about the offered times
stub('services/claude.js', {
  claudeJSON: async prompt => {
    if (prompt.includes('Decide whether their reply books one of those times')) return matchAnswer;
    if (prompt.includes('Read the lead\'s reply, sort it')) return { category: 'other', draft: 'Hey Olivia,\n\nHeld draft.\n\nBest,\nVincent' };
    return { time: null };
  },
});
stub('services/mailer.js', { sendAsVincent: async m => { sent.email.push(m); return { messageId: `<m${sent.email.length}@x>` }; } });
stub('services/gmailDraft.js', { createGmailDraft: async d => { sent.drafts.push(d); return true; } });
stub('services/ringcentral.js', {
  sendSms: async (to, text) => { sent.sms.push({ to, text }); return { id: sent.sms.length, messageStatus: 'Queued' }; },
  FAILED_STATUSES: ['SendingFailed', 'DeliveryFailed'], isStop: () => false, toE164: x => x, isNumberFailure: () => false,
});
stub('services/replyApprovals.js', { tg: async (method, body) => { sent.pings.push(body.text); return {}; } });
stub('services/leadForm.js', { canTextConsent: () => true, textBlock: () => '' });

process.env.CADENCE_MODE = 'live';
delete process.env.CADENCE_REPLY_TEST_TO;
delete process.env.CADENCE_REPLY_TEST_SMS;
const slots = require('../services/cadenceSlots');
const cadence = require('../services/cadence');
const z = require('../lib/zoned');
let busy = [];
slots.calendarBusy = async () => ({ busy, unreadable: [] });
slots.planOffer = async () => null;

let fail = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const reset = () => { for (const k of Object.keys(sent)) sent[k] = []; busy = []; };

// Two times two days out, 10:30am and 1:00pm Eastern (always in the future).
const now = new Date();
const p2 = z.parts(new Date(now.getTime() + 2 * 864e5), 'America/New_York');
const am = z.instant('America/New_York', p2.y, p2.m, p2.d, 10, 30);
const pm = z.instant('America/New_York', p2.y, p2.m, p2.d, 13, 0);
const day = slots.dayLabel(am, now, 'America/New_York');

async function seedLead(extra = {}) {
  for (const k of Object.keys(store)) store[k].clear();
  const lead = { email: 'olivia@x.com', first_name: 'Olivia', running: true, state: 'running', track: 'intro', phone: '+15555550123',
    email1_sent_at: new Date(now.getTime() - 3600e3), timeline: [], steps_done: {}, thread: { first_message_id: '<e1@x>', references: ['<e1@x>'], subject: 'Your Story Group request' }, ...extra };
  col('ad_leads').set(lead.email, lead);
  col('cadence_approvals').set('a1', { email: lead.email, status: 'sent', step_label: 'Email 1', sent_at: new Date(now.getTime() - 3600e3),
    offer: { am, pm }, text: `Does ${day} at 10:30am or 1:00pm ET work?` });
  return lead;
}

(async () => {
  // 1. Olivia: "yes Wednesday works", two Wednesday times offered.
  let lead = await seedLead();
  reset();
  matchAnswer = { pick: null, which: ['A', 'B'], why: 'said the day works, no time' };
  await cadence.onReply(lead, 'email', 'Thanks for reaching out to me and yes Wednesday works for me', now, '<r1@x>');
  const want = `Hey Olivia,\n\nGreat. Which is better for you ${day}, 10:30am or 1:00pm ET?\n\nBest,\nVincent`;
  ok(sent.email.length === 1 && sent.email[0].text === want, `yes, no time: question sent on its own\n${(sent.email[0] || {}).text}`);
  ok(sent.email[0] && sent.email[0].inReplyTo === '<r1@x>' && /^Re: /.test(sent.email[0].subject || ''), 'sent as a reply in their thread');
  ok(sent.drafts.length === 0, 'no held draft');
  ok(sent.pings.length === 1 && /didn't pick a time/.test(sent.pings[0]) && /Asked which time works/.test(sent.pings[0]), 'Reply Bot card says what was sent');
  let fresh = col('ad_leads').get('olivia@x.com');
  ok(fresh.which_asked_at instanceof Date && fresh.which_times.length === 2, 'asked once: marked on the lead');
  ok([...col('slot_holds').values()].filter(h => h.reply_id === 'cadence:olivia@x.com').length === 2, 'both times held again for her');
  ok(cadence.touchesSoFar(fresh).includes('Asked which time'), 'sheet touches read "Asked which time"');

  // 2. Another yes with no pick right after: held for Vincent, not asked twice.
  reset();
  fresh = { id: 'olivia@x.com', ...col('ad_leads').get('olivia@x.com') };
  await cadence.onLaterReply(fresh, 'email', 'yes!', now, '<r2@x>');
  ok(sent.email.length === 0 && sent.drafts.length === 1, 'second yes with no pick: held draft, nothing sent');

  // 3. One of the two times is now busy: ask about the one that's left.
  lead = await seedLead();
  reset();
  busy = [{ start: am, end: new Date(am.getTime() + 30 * 6e4) }];
  await cadence.onReply(lead, 'email', 'sounds good', now, '<r3@x>');
  ok(sent.email.length === 1 && sent.email[0].text.includes(`Great. Does ${day} at 1:00pm ET work for you?`), `one time left: single question (${((sent.email[0] || {}).text || '').split('\n')[2]})`);

  // 4. Both busy: nothing to ask about, held for Vincent as before.
  lead = await seedLead();
  reset();
  busy = [{ start: am, end: new Date(pm.getTime() + 30 * 6e4) }];
  await cadence.onReply(lead, 'email', 'sounds good', now, '<r4@x>');
  ok(sent.email.length === 0 && sent.drafts.length === 1, 'both times gone: held draft, nothing sent');

  // 5. Held for another lead: not asked about.
  lead = await seedLead();
  reset();
  col('slot_holds').set('h1', { reply_id: 'cadence:someone@else.com', start: pm, end: new Date(pm.getTime() + 30 * 6e4), created_at: new Date() });
  await cadence.onReply(lead, 'email', 'yes', now, '<r5@x>');
  ok(sent.email.length === 1 && sent.email[0].text.includes('at 10:30am ET work for you?') && !sent.email[0].text.includes('1:00pm'), 'time promised to another lead is left out');

  // 6. They texted: the question goes back as a text.
  lead = await seedLead();
  reset();
  await cadence.onReply(lead, 'sms', 'Yes that works', now);
  ok(sent.sms.length === 1 && sent.sms[0].text === `Great. Which is better for you ${day}, 10:30am or 1:00pm ET?` && sent.email.length === 0, `text reply: text back (${(sent.sms[0] || {}).text})`);

  // 7. Not a yes at all: no question, held as before.
  lead = await seedLead();
  reset();
  matchAnswer = { pick: null, which: [], why: 'asks about price' };
  await cadence.onReply(lead, 'email', 'What does this cost?', now, '<r7@x>');
  ok(sent.email.length === 0 && sent.drafts.length === 1, 'a question, not a yes: held draft');

  // 8. Wording: two days, a Central lead, a name in doubt.
  const tomorrowish = new Date(am.getTime() - 864e5);
  ok(cadence.whichQuestion({}, [tomorrowish, am], now).startsWith('Which is better for you, ') && / or /.test(cadence.whichQuestion({}, [tomorrowish, am], now)), `two days: ${cadence.whichQuestion({}, [tomorrowish, am], now)}`);
  ok(cadence.whichQuestion({ tz: 'America/Chicago' }, [am, pm], now) === `Which is better for you ${day}, 9:30am or 12:00pm CT?`, 'Central lead: their zone');
  ok(cadence.whichText({ first_name: 'x' }, [am, pm], now).startsWith('Hello,'), 'name in doubt: Hello');
  const all = [cadence.whichText({ first_name: 'Olivia' }, [am, pm], now), cadence.whichSms({}, [am, pm], now)].join(' ');
  ok(!/[–—]| - |sorry|apolog|http/i.test(all), 'no dashes, apologies or links');

  // 9. JSON with second thoughts after it: the last answer wins (12/8).
  const { lastJson } = requireReal('../services/claude.js');
  ok((lastJson('{"pick": null, "which": ["A"]}\n\nWait, that is a pick.\n\n{"pick": "A", "which": []}') || {}).pick === 'A', 'model corrected itself: corrected JSON used');
  ok((lastJson('{"pick": "B", "why": "a } and \\"quote\\""}\nA note after.') || {}).pick === 'B', 'trailing note after JSON: JSON still read');
  ok(lastJson('no json here') === undefined, 'no JSON: still an error');

  console.log(fail ? `\n${fail} FAILED` : '\nall passed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

// The real claude.js (the top of this file swaps in a fake): load it fresh.
function requireReal(rel) {
  const p = require.resolve(path.join(__dirname, rel));
  const saved = require.cache[p];
  delete require.cache[p];
  const real = require(p);
  require.cache[p] = saved;
  return real;
}
