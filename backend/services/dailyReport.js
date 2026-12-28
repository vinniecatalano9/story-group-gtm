// services/dailyReport.js — Vincent's end of day sales numbers, in the format of
// Michelle's holiday plan (12/15, section 9), sent to Reply Bot on weekdays at
// 5:15pm Central so he can copy it into Slack.
//
// "People called" (Vincent, 12/16) isn't one of Michelle's lines: the different
// leads he dialed, each counted once. Teammates, family and incoming calls never count.
//
// Vincent's leads only: an email, text or call counts when the other person is
// one of his ad leads or a GHL contact assigned to him. A number that couldn't
// be read says so; nothing is estimated.

const z = require('../lib/zoned');
const cadence = require('./cadence');
const ghl = require('./ghl');
const rc = require('./ringcentral');

const db = () => require('./db').db;
const { toDate, esc } = cadence;
const CT = 'America/Chicago';
const HOUSE = /@(storygroup\.io|wrsmedia\.com|winningrepublicans\.com|winningrepublicanstrategies\.com)$/i;
const PROPOSAL = /proposal|agreement|contract|statement of work|\bsow\b|\bmsa\b/i;
const INVITE = /^(invitation|updated invitation|canceled event|accepted|declined|tentative)\b/i;
const lower = v => String(v || '').toLowerCase().trim();

/** Is this person Vincent's? Ad leads first, then the owner on the GHL contact. Looked up once each. */
function ownerCheck(leads) {
  const emails = new Set(leads.flatMap(l => [l.email, cadence.realEmail(l)]).filter(Boolean).map(lower));
  const phones = new Set(leads.map(l => rc.toE164(l.phone)).filter(Boolean));
  const seen = new Map();
  return async ({ email, phone }) => {
    const num = phone ? rc.toE164(phone) : null;
    const key = email ? lower(email) : num;
    if (!key || (email && HOUSE.test(key))) return false;
    if (email ? emails.has(key) : phones.has(key)) return true;
    if (!seen.has(key)) {
      const c = await ghl.findContact(email ? { email: key } : { phone: num });
      // A teammate saved as a contact isn't a lead.
      seen.set(key, !!(c && c.assignedTo === ghl.ME() && !HOUSE.test(c.email || '')));
    }
    return seen.get(key);
  };
}

async function keep(list, test) {
  const out = [];
  for (const x of list) if (await test(x)) out.push(x);
  return out;
}

/** Who got a call on Vincent's calendar today (booked today, whenever the call is). */
async function calendarToday(start, now, isMine) {
  const { google } = require('googleapis');
  const cal = google.calendar({ version: 'v3', auth: new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/calendar.readonly'] }) });
  const r = await cal.events.list({ calendarId: 'vincent@storygroup.io', timeMin: start.toISOString(), timeMax: new Date(now.getTime() + 60 * 864e5).toISOString(), singleEvents: true, maxResults: 500 });
  const booked = new Set();
  for (const e of r.data.items || []) {
    if (e.status === 'cancelled' || !e.start || !e.start.dateTime || e.recurringEventId || new Date(e.created) < start || new Date(e.created) > now) continue;
    const guests = (e.attendees || []).filter(a => !a.self && !a.resource && !HOUSE.test(a.email || ''));
    if (guests.length > 3) continue;
    // Booked off a LinkedIn or cold email reply: the GHL contact may have no owner yet, the title says what it is.
    const ours = /story group|intro call|discovery|kickstart/i.test(e.summary || '');
    for (const g of guests) if (ours || await isMine({ email: g.email })) { booked.add(lower(g.email)); break; }
  }
  return booked;
}

/**
 * New leads run from the last report to this one (5:15pm to 5:15pm, over the
 * weekend and holidays too). Counted by calendar day, a lead from 11pm was on
 * neither report (Karina Loyo, 12/15).
 */
function leadWindow(now) {
  const day = z.parts(now, CT);
  let prev = z.addDays(day, -1);
  while (!z.isWeekday(prev)) prev = z.addDays(prev, -1);
  const at = d => z.instant(CT, d.y, d.m, d.d, 17, 15);
  return { from: at(prev), to: new Date(Math.min(now, at(day))) };
}

/**
 * The day's numbers. Each value is a number, or null when its source failed.
 * `now` is the moment the report is for (a past evening works too).
 */
async function facts({ now = new Date() } = {}) {
  const day = z.parts(now, CT);
  const start = z.instant(CT, day.y, day.m, day.d);
  const inDay = at => { const t = toDate(at); return !!t && t >= start && t <= now; };
  const win = leadWindow(now);
  const down = [];
  const get = async (label, fn) => { try { return await fn(); } catch (e) { down.push(label); console.warn(`[report] ${label}:`, e.message); return null; } };

  const leads = await cadence.listLeads();
  const isMine = ownerCheck(leads);
  const pipes = await get('Go High Level pipelines', () => ghl.intakePipelineIds());

  const added = pipes && await get('new leads', async () => (await ghl.oppsSince(win.from, { assignedTo: ghl.ME(), pipelineIds: pipes, limit: 100 })).filter(o => new Date(o.createdAt) <= win.to));
  const calls = await get('calls', async () => keep((await rc.outboundCalls(start.toISOString())).filter(c => inDay(c.at)), c => isMine({ phone: c.to })));
  const texts = await get('texts', async () => keep((await rc.outboundSms(start.toISOString())).filter(t => inDay(t.at)), t => isMine({ phone: t.to })));
  const emails = await get('emails', async () => {
    const r = await cadence.gmailInbox({ op: 'sent', since: z.dayKey(day) });
    if (!r.ok) throw new Error(r.error);
    const list = r.messages.filter(m => inDay(m.date) && !INVITE.test(m.subject || ''));
    return keep(list, async m => { for (const email of m.to) if (await isMine({ email })) return true; return false; });
  });

  // First contact = the earliest message or call to a lead.
  const firstTouch = l => {
    const at = [toDate(l.first_touch_at), ...(l.timeline || []).filter(t => t.kind === 'sent' || t.call_try || t.kind === 'call').map(t => toDate(t.at)), ...(l.call_tries || []).map(t => toDate(t.at))].filter(Boolean);
    return at.length ? new Date(Math.min(...at)) : null;
  };
  const fast = added && added.filter(o => {
    const l = leads.find(x => x.ghl_opp_id === o.id || (x.ghl_contact_id && x.ghl_contact_id === o.contactId));
    const t = l && firstTouch(l);
    return t && t - new Date(o.createdAt) <= 30 * 6e4;
  });
  const firsts = leads.filter(l => inDay(firstTouch(l))).length;
  const touches = calls && texts && emails ? calls.length + texts.length + emails.length : null;

  const social = await get('LinkedIn conversations', async () => {
    const s = await db().collection('replies').where('created_at', '>=', start).get();
    return new Set(s.docs.map(d => d.data()).filter(r => r.source === 'heyreach' && inDay(r.created_at)).map(r => r.lead_id || r.email || r.full_name)).size;
  });
  const booked = await get('calls booked', async () => {
    const set = await calendarToday(start, now, isMine);
    for (const l of leads) if ((l.timeline || []).some(t => t.kind === 'outcome' && t.outcome === 'meeting' && inDay(t.at))) set.add(lower(cadence.realEmail(l) || l.email));
    return set.size;
  });
  const held = await get('calls held', async () => {
    const met = (await require('../cron/feed').callsBetween(start, now)).filter(c => c.external_count >= 1 && c.external_count <= 3 && (c.minutes || 0) >= 3);
    return (await keep(met, async c => { for (const email of c.external) if (await isMine({ email })) return true; return false; })).length;
  });

  const mineOpps = params => ghl.searchOpps({ assigned_to: ghl.ME(), ...params });
  const won = await get('deals closed', async () => (await mineOpps({ status: 'won' })).filter(o => inDay(o.lastStatusChangeAt)));
  const noReply = await get('No Reply', async () => {
    const stage = await ghl.stageFor('no_reply');
    if (!stage) throw new Error('no No Reply stage');
    return (await mineOpps({ pipeline_stage_id: stage.id })).filter(o => inDay(o.lastStageChangeAt)).length;
  });
  // A proposal counts once: emailed as a file today, or a GHL document that went out today.
  const proposals = emails && await get('proposals', async () => {
    const people = new Set(emails.filter(m => (m.files || []).some(f => PROPOSAL.test(f))).map(m => lower(m.to[0])));
    for (const d of await ghl.documents()) {
      if (/draft|deleted/i.test(d.status || '') || !inDay(d.createdAt)) continue;
      for (const p of d.recipients || []) if (p.email && await isMine({ email: p.email })) { people.add(lower(p.email)); break; }
    }
    return people.size;
  });

  const n = list => (list ? list.length : null);
  return {
    day, down,
    rows: [
      ['New leads received', n(added)],
      ['New leads contacted within 30 minutes', n(fast)],
      ['Outbound calls completed', n(calls)],
      ['People called', calls && new Set(calls.map(c => rc.toE164(c.to))).size],
      ['Text messages sent', n(texts)],
      ['Emails sent', n(emails)],
      ['Social media conversations', social],
      ['Follow-ups completed', touches === null ? null : Math.max(0, touches - firsts)],
      ['Calls booked', booked],
      ['Calls held', held],
      ['Proposals sent', proposals],
      ['Deals closed', n(won)],
      ['Revenue generated', won ? `$${won.reduce((s, o) => s + (Number(o.monetaryValue) || 0), 0).toLocaleString('en-US')}` : null],
      ['Leads moved to No Reply', noReply],
    ],
  };
}

const text = f => [`Daily Sales Report, ${z.DOW[f.day.dow]} ${f.day.m}/${f.day.d}`, 'Vincent Catalano', '', ...f.rows.map(([k, v]) => `${k}: ${v === null ? '[couldn\'t read]' : v}`)].join('\n');

// DAILY_REPORT_PAUSED_UNTIL=YYYY-MM-DD in .env: no prompt before that day (Central);
// it starts again on its own that day. Vincent, 12/28, over the holidays.
function pausedUntil(now = new Date()) {
  const until = String(process.env.DAILY_REPORT_PAUSED_UNTIL || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(until) && z.dayKey(z.parts(now, CT)) < until ? until : null;
}

async function run({ send = true, now = new Date() } = {}) {
  if (!z.isWeekday(z.parts(now, CT))) return { skipped: 'not a working day' };
  const paused = send && pausedUntil(now);
  if (paused) return { skipped: `paused until ${paused}` };
  const f = await facts({ now });
  const t = text(f);
  if (send) {
    await cadence.needsYou('post your daily report', `Tap the block to copy it, then paste it in Slack.\n\n<pre>${esc(t)}</pre>${f.down.length ? `\n\nCouldn't read: ${esc(f.down.join(', '))}. Fill those in by hand.` : ''}`);
  }
  return { text: t, down: f.down };
}

module.exports = { run, facts, text, ownerCheck, leadWindow, pausedUntil };
