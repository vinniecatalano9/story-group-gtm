// services/callList.js — tap to call for Vincent's ad leads (Vincent, 12/15,
// from Michelle's holiday plan: call first, then text, then email).
//
// - A new lead lands: Reply Bot buzzes with a "Call" button (services/leadIntake.js).
// - 9:30am and 3pm Central on weekdays: one message with who still needs a call.
// - In after 5:30pm, before 8:30am or on a weekend: a GHL call task plus a morning reminder.
// - The button opens a page with the lead's details and a Call button. Tapping it
//   uses RingCentral RingOut: Vincent's cell rings, he presses 1, and it dials the
//   lead from his RingCentral number. Ringing the RingCentral line itself failed
//   ("IP Phone Offline", 12/15), so the cell is saved in cadence_meta/calls.ring_to. Nothing dials on its own, and
//   opening the page never places a call (link previews open links).
// - Calls nobody picked up are written on the lead and in GHL. Answered calls
//   keep going through the recording and services/cadenceCalls.js.
//
// Link ids are random and stand in for the lead, so no email or phone is in a URL.

const crypto = require('crypto');
const z = require('../lib/zoned');
const cadence = require('./cadence');
const rc = require('./ringcentral');

const db = () => require('./db').db;
const linksCol = () => db().collection('call_links');
const settings = () => db().collection('cadence_meta').doc('calls');
const { toDate, esc, fullName } = cadence;
const CT = 'America/Chicago';

// New leads: 2 calls on day 1, 2 on day 2, 1 on the last day (Vincent, 12/16; Michelle said twice a day). Older leads: 4 in all.
const maxTries = lead => (lead.pace === 'fast' ? 5 : 4);
const doneForToday = (lead, now) => {
  if (lead.pace !== 'fast') return false;
  const day = t => z.dayKey(z.parts(t, lead.tz || 'America/New_York'));
  const today = (lead.call_tries || []).filter(t => day(toDate(t.at)) === day(now)).length;
  return today >= (cadence.fastDayNumber(lead, now) >= 3 ? 1 : 2);
};
const LIST_MAX = 8;
const hold = () => require('./callHold');
const ghl = () => require('./ghl');
const LINK_DAYS = 14;
const TRY_GAP_HOURS = 3;
const TALK_SECONDS = () => Number(process.env.RINGCENTRAL_MIN_SECONDS || 60); // shorter than this isn't a conversation (cron/ringcentral-poll.js)

/** 8am to 8pm where the lead is, and where Vincent is. */
function callHours(lead, now = new Date()) {
  if (lead.test) return true; // Vincent's own test card
  const ok = tz => { const p = z.parts(now, tz); return p.h >= 8 && p.h < 20; };
  return ok(lead.tz || 'America/New_York') && ok(CT);
}

const tries = lead => (lead.call_tries || []).slice().sort((a, b) => toDate(b.at) - toDate(a.at));
const callable = lead => !!rc.toE164(lead.phone) && !['opted_out', 'stopped', 'dead', 'not_interested', 'not_qualified', 'booked_other'].includes(lead.state);

/** Still being worked, nobody has talked to them, and a call is due. */
function needsCall(lead, now = new Date()) {
  if (!callable(lead) || !lead.running || lead.track !== 'intro' || !callHours(lead, now)) return false;
  if (hold().openTalk(lead)) return false; // talked, the outcome is on its way
  const t = tries(lead);
  return t.length < maxTries(lead) && !doneForToday(lead, now) && !(t[0] && now - toDate(t[0].at) < TRY_GAP_HOURS * 36e5);
}

/** Who to call now: the newest lead first, the ones on the 3 day pace ahead of older ones. */
function pickList(leads, now = new Date()) {
  const due = leads.filter(l => needsCall(l, now));
  const started = l => +(toDate(l.track_started_at || l.tagged_at) || 0);
  due.sort((a, b) => (b.pace === 'fast') - (a.pace === 'fast') || started(b) - started(a));
  return { due: due.length, leads: due.slice(0, LIST_MAX) };
}

async function makeLink(emails) {
  const id = crypto.randomBytes(18).toString('base64url');
  await linksCol().doc(id).set({ emails, created_at: new Date() });
  return `${cadence.PUBLIC_URL()}/api/cadence/call/${id}`;
}

async function loadLink(id) {
  if (!/^[\w-]{20,40}$/.test(String(id || ''))) return null;
  const doc = await linksCol().doc(id).get();
  if (!doc.exists || Date.now() - toDate(doc.data().created_at) > LINK_DAYS * 864e5) return null;
  return doc.data();
}

const button = (text, url) => ({ reply_markup: { inline_keyboard: [[{ text, url }]] } });

// ── Leads who come in after hours (Vincent, 12/15) ───────────────────────────
// "After 5:30pm until 8:30am they have to be a task, and you have to remind me."
// Over half of his ad leads land then. Each gets a call task in GHL for the next
// workday, 8:30am CT or 8am their time if that's later, a buzz with a Call button
// at that time, and the task closes itself once he has called.
const DAY = { from: 8.5, to: 17.5 };
const TASK_CLOSED = ['meeting', 'hit_once', 'talked_yes', 'opted_out', 'stopped', 'dead', 'not_interested', 'not_qualified', 'booked_other', 'done'];

/** When to call a lead who came in at `at`, or null when he can call right away. */
function callTaskDue(lead, at = new Date()) {
  const p = z.parts(at, CT);
  const h = p.h + p.min / 60;
  const early = z.isWeekday(p) && h < DAY.from;
  if (z.isWeekday(p) && !early && h < DAY.to && callHours(lead, at)) return null;
  const due = d => new Date(Math.max(z.instant(CT, d.y, d.m, d.d, 8, 30), z.instant(lead.tz || 'America/New_York', d.y, d.m, d.d, 8)));
  if (z.isWeekday(p) && h < DAY.to && due(p) > at) return due(p);
  return due(z.weekdayOnOrAfter(z.addDays(p, 1)));
}
const dueLabel = (due, now = new Date()) => {
  const a = z.parts(due, CT), same = z.dayKey(a) === z.dayKey(z.parts(now, CT));
  return `${same ? 'today' : `${z.DOW[a.dow]} ${a.m}/${a.d}`} at ${z.clock(due, CT)} CT`;
};

const openTaskLeads = async () => (await db().collection('ad_leads').where('call_task_open', '==', true).get()).docs.map(d => ({ email: d.id, ...d.data() }));
const calledSince = (lead, t) => tries(lead).some(c => toDate(c.at) > t && !/offline|fail|error|invalid|not allowed/i.test(c.result || ''));

/** Every 10 minutes: make each after hours lead's GHL task, and close it once he called or they're settled. */
async function syncTasks(now = new Date()) {
  const out = { made: 0, reused: 0, closed: 0 };
  for (const lead of await openTaskLeads()) {
    const set = toDate(lead.call_task_set_at) || now;
    try {
      if (calledSince(lead, set) || TASK_CLOSED.includes(lead.state)) {
        if (lead.call_task_id) await ghl().completeTask(lead.ghl_contact_id, lead.call_task_id);
        await cadence.saveLead(lead.email, { call_task_open: false, call_task_closed_at: now });
        out.closed++;
      } else if (!lead.call_task_id && lead.ghl_contact_id && now - set > 3 * 6e4) {
        // GHL's own workflow makes "Call new FB lead: ..." for some leads: use that one, never a second.
        const theirs = (await ghl().openTasks(lead.ghl_contact_id)).find(t => /^call new/i.test(t.title) && (!t.assignedTo || t.assignedTo === ghl().ME()));
        let id = theirs && theirs.id;
        if (theirs) { await ghl().moveTask(lead.ghl_contact_id, theirs, toDate(lead.call_task_due)); out.reused++; } else {
          id = await ghl().addTask(lead.ghl_contact_id, { title: `Call new lead: ${fullName(lead)}`, body: `Came in ${dueLabel(set, new Date(0))}. Phone: ${pretty(lead.phone)}`, dueDate: toDate(lead.call_task_due) });
          out.made++;
        }
        await cadence.saveLead(lead.email, { call_task_id: id });
      }
    } catch (e) { console.warn(`[calls] task for ${lead.email}:`, e.message); }
  }
  return out;
}

/** Weekday mornings, every half hour: buzz once for the after hours leads it's now OK to call. */
async function remindTasks({ now = new Date(), dryRun = false } = {}) {
  if (!z.isWeekday(z.parts(now, CT))) return { skipped: 'not a working day' };
  const leads = (await openTaskLeads()).filter(l => !l.call_task_reminded && toDate(l.call_task_due) <= now && needsCall(l, now))
    .sort((a, b) => toDate(b.call_task_set_at) - toDate(a.call_task_set_at));
  if (dryRun || !leads.length) return { due: leads.map(fullName) };
  const url = await makeLink(leads.map(l => l.email));
  for (let i = 0; i < leads.length; i++) leads[i] = await loadAnswers(leads[i]);
  const lines = leads.map((l, i) => `${i + 1}. <b>${esc(fullName(l))}</b>${company(l) ? `, ${esc(company(l))}` : ''} (came in ${dueLabel(toDate(l.call_task_set_at), now).replace(' CT', '')})${underName(l)}`);
  await cadence.needsYou(`call ${leads.length === 1 ? fullName(leads[0]) : `${leads.length} leads`} from after hours`, lines.join('\n'), button(leads.length === 1 ? `Call ${leads[0].first_name || 'them'}` : 'Start calling', url));
  for (const l of leads) await cadence.saveLead(l.email, { call_task_reminded: now });
  return { due: leads.map(fullName) };
}

/** The new-lead message: buzzes with a Call button when it's a decent hour, else a silent FYI. After hours it also sets the call task. */
async function announce(lead, html) {
  const due = callable(lead) && lead.running && !lead.test ? callTaskDue(lead) : null;
  if (due) {
    await cadence.saveLead(lead.email, { call_task_open: true, call_task_due: due, call_task_set_at: new Date(), call_task_id: null, call_task_reminded: null });
    html += `\n\n📌 Call task set for <b>${dueLabel(due)}</b>. I'll remind you then.`;
  }
  if (!callable(lead) || !callHours(lead)) return cadence.ping(html);
  let url;
  try { url = await makeLink([lead.email]); } catch (e) { console.warn('[calls] link failed:', e.message); return cadence.ping(html); }
  return cadence.needsYou(`call ${esc(fullName(lead))} now`, html, button(`Call ${lead.first_name || 'them'}`, url));
}

/** The morning and afternoon list. `dryRun` only says who would be on it. */
async function sendList({ dryRun = false, now = new Date() } = {}) {
  if (!z.isWeekday(z.parts(now, CT))) return { skipped: 'not a working day' };
  const p = pickList(await cadence.listLeads(), now);
  const names = p.leads.map(l => `${fullName(l)}${company(l) ? ` (${company(l)})` : ''}`);
  if (dryRun || !p.leads.length) return { due: p.due, names };
  const url = await makeLink(p.leads.map(l => l.email));
  for (let i = 0; i < p.leads.length; i++) p.leads[i] = await loadAnswers(p.leads[i]);
  await cadence.needsYou(`${p.leads.length} call${p.leads.length === 1 ? '' : 's'} to make`, `${p.leads.map((l, i) => `${i + 1}. <b>${esc(fullName(l))}</b>${company(l) ? `, ${esc(company(l))}` : ''}${tries(l).length ? ` (tried ${tries(l).length}x)` : ''}${underName(l)}`).join('\n')}${p.due > p.leads.length ? `\n\n${p.due - p.leads.length} more after these.` : ''}`, button('Start calling', url));
  return { due: p.due, names };
}

const company = lead => (lead.form && lead.form.company) || lead.company || '';

// ── What they filled out (Vincent, 12/16: "Reply Bot to tell me this info so I don't have to ask") ──
/** [label, value] lines for Reply Bot and the call page. */
function filledOut(lead) {
  const v = require('./leadForm').view(lead);
  const a = lead.form_answers || [];
  const has = l => a.some(x => x.label === l);
  return [
    ...(has('Role') || !lead.role ? [] : [['Role', lead.role]]),
    ...a.map(x => [x.label, x.value]),
    ['Company', v.company], ['Team', v.team], ['Situation', v.situation || (has('Challenge') ? '' : lead.frustration)], ['They wrote', String(v.message || '').slice(0, 500)],
  ].filter(([, x]) => x);
}
/**
 * Read the answers off the GHL contact once and keep them on the lead. Never throws.
 * `tries`: a brand new Facebook form lead whose challenge isn't on the contact yet
 * is read again, 10 seconds apart, because Email 1 opens with it (12/16).
 */
async function loadAnswers(lead, { tries: n = 1, waitMs = 10000 } = {}) {
  if (lead.form_answers || !lead.ghl_contact_id) return lead;
  try {
    let form_answers = null;
    for (let i = 0; i < n; i++) {
      if (i) await new Promise(r => setTimeout(r, waitMs));
      const contact = await ghl().getContact(lead.ghl_contact_id);
      if (contact) form_answers = await ghl().formAnswers(contact);
      if ((form_answers || []).some(a => a.label === 'Challenge')) break;
    }
    if (!form_answers) return lead;
    await cadence.saveLead(lead.email, { form_answers });
    return { ...lead, form_answers };
  } catch (e) { console.warn(`[calls] form answers for ${lead.email}:`, e.message); return lead; }
}
/** One short line under a name in a list: role and challenge. */
const shortAnswers = lead => filledOut(lead).filter(([k]) => ['Role', 'Challenge', 'Situation', 'Wants help with'].includes(k)).slice(0, 2).map(([, x]) => esc(x.slice(0, 90))).join(' · ');
const underName = lead => { const s = shortAnswers(lead); return s ? `\n     ${s}` : ''; };

// ── Placing the call ─────────────────────────────────────────────────────────

// The phone that rings first. The lead always sees the RingCentral number.
async function ringTo() { return ((await settings().get()).data() || {}).ring_to || (await rc.smsFromNumber()); }

/** Ring Vincent's phone, then the lead. Throws with a plain reason when it can't. */
async function placeCall(lead, phone) {
  const mine = rc.toE164(phone) || (await ringTo());
  if (!mine) throw new Error('No phone to ring');
  const to = rc.toE164(lead.phone);
  if (!to) throw new Error('No working phone number for this lead');
  if (!callable(lead)) throw new Error('This lead asked to stop or is closed');
  if (!callHours(lead)) throw new Error(`It's ${z.clock(new Date(), lead.tz || 'America/New_York')} where they are. Calls run 8am to 8pm their time`);
  if (mine === to) throw new Error("That's the lead's own number. Type your phone number");
  const last = toDate(lead.call_placed_at);
  if (last && Date.now() - last < 45 * 1000) throw new Error('Just placed this call. Give it a minute');
  await cadence.saveLead(lead.email, { call_placed_at: new Date() });
  // RingCentral's log leaves the lead off a button call, so remember who it was (ringcentral.fixButtonCalls).
  const placed = (((await settings().get()).data() || {}).placed || []).filter(p => Date.now() - toDate(p.at) < 8 * 864e5);
  await settings().set({ placed: [...placed, { to, at: new Date() }] }, { merge: true });
  try { await rc.ringOut({ from: mine, to }).then(r => rc.ringFailed(r && r.id)).then(why => { if (why) throw new Error(`your phone didn't ring (${why})`); }); } catch (e) { await cadence.saveLead(lead.email, { call_placed_at: null }); throw e; }
  if (mine !== (await ringTo())) await settings().set({ ring_to: mine }, { merge: true });
  return { ringing: mine };
}

/** "We talked" pauses their follow ups until there's an outcome; "No answer" lets them keep going. */
async function mark(lead, what) {
  const at = new Date();
  if (what === 'talked') await cadence.saveLead(lead.email, { talk_marked_at: at, talk_asked_at: null });
  else await cadence.saveLead(lead.email, { talk_cleared_to: at, call_placed_at: null, call_live_at: null });
  await cadence.addTimeline(lead.email, cadence.timelineEntry('note', { text: what === 'talked' ? 'Vincent: we talked, follow ups paused' : 'Vincent: no answer, follow ups keep going' }));
}

// ── Writing down the calls nobody answered ───────────────────────────────────

// A connected call under a minute could be a voicemail or a quick word: say how long, don't guess.
const RESULT = c => (/busy/i.test(c.result) ? 'busy' : /voicemail/i.test(c.result) ? 'left a voicemail' : /connected|accepted/i.test(c.result) ? `${c.duration} sec` : 'no answer');

/**
 * Outbound calls on Vincent's line since the last look, however he dialed
 * (button or the RingCentral app). Under a minute, or no recording: a try,
 * written on the lead and in GHL. Longer ones have a recording, which
 * cadenceCalls.js reads and logs.
 */
async function logTries({ dryRun = false } = {}) {
  if (!rc.isConfigured()) return { skipped: 'RingCentral not set up' };
  const meta = (await settings().get()).data() || {};
  // First run starts now: older calls were never logged this way and stay as they are.
  if (!meta.checked_to) { if (!dryRun) await settings().set({ checked_to: new Date() }, { merge: true }); return { started: true }; }
  const now = new Date();
  const from = new Date(toDate(meta.checked_to).getTime() - 20 * 6e4); // the log lags a call by a minute or two
  const calls = await rc.outboundCalls(from.toISOString());
  // During a call the log holds a half-finished record (0 seconds, 12/15) that would
  // read as "no answer". Leave anything from the live call on for a later run.
  const live = (await rc.liveCalls()).map(c => +new Date(c.at)).filter(Boolean);
  const upTo = live.length ? Math.min(now, Math.min(...live) - 6e4) : +now;
  const out = { seen: calls.length, logged: [] };
  if (calls.length) {
    const byPhone = new Map((await cadence.listLeads()).filter(l => rc.toE164(l.phone)).map(l => [rc.toE164(l.phone), l]));
    for (const c of calls) {
      const lead = byPhone.get(rc.toE164(c.to));
      if (!lead || +new Date(c.at) >= upTo || new Date(c.at) < toDate(meta.checked_to) - 20 * 6e4 || (lead.call_tries || []).some(t => t.id === c.id)) continue;
      const talked = c.duration >= TALK_SECONDS() && c.recorded;
      const what = talked ? 'talked' : RESULT(c);
      out.logged.push(`${lead.email}: ${what}`);
      if (dryRun) continue;
      const { FieldValue } = require('firebase-admin').firestore;
      const at = new Date(c.at);
      const label = `${z.parts(at, lead.tz || CT).m}/${z.parts(at, lead.tz || CT).d} Called, ${what}`;
      const entry = { id: c.id, at, result: c.result || null, seconds: c.duration, talked };
      await cadence.saveLead(lead.email, {
        call_tries: FieldValue.arrayUnion(entry),
        ...(talked ? {} : { last_touch_at: at, last_touch_label: label, sheet_dirty: true, timeline: FieldValue.arrayUnion({ at, kind: 'note', call_try: true, text: label }) }),
        ...(lead.first_touch_at ? {} : { first_touch_at: at }),
      });
      lead.call_tries = [...(lead.call_tries || []), entry];
      if (!talked) await cadence.logToNutshell(lead, `${label} (${z.clock(at, CT)} CT)`, { contacted: !lead.closed_no_response });
    }
  }
  if (!dryRun) await settings().set({ checked_to: new Date(Math.max(upTo, +toDate(meta.checked_to))) }, { merge: true });
  return out;
}

// ── The page ─────────────────────────────────────────────────────────────────

const pretty = n => String(rc.toE164(n) || n || '').replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');

/** Everything the page shows for lead number `i` of a link, or null when the link is no good. */
async function pageData(id, i = 0) {
  const link = await loadLink(id);
  if (!link) return null;
  const n = Math.min(Math.max(parseInt(i, 10) || 0, 0), link.emails.length - 1);
  const found = await cadence.getLead(link.emails[n]);
  if (!found) return null;
  const lead = await loadAnswers(found);
  return { link, n, total: link.emails.length, lead, ring_to: await ringTo() };
}

const when = (at, tz = CT) => { const p = z.parts(toDate(at), tz); return `${p.m}/${p.d} ${z.clock(toDate(at), tz)}`; };

function pageHtml({ link, n, total, lead, ring_to }, id, { note = '', error = '' } = {}) {
  const h = s => esc(s).replace(/"/g, '&quot;');
  const v = require('./leadForm').view(lead);
  const rows = [...filledOut(lead), ['Timeline', v.timeline], ['Budget', v.budget], ['Good fit', v.fits]].filter(([, x]) => x);
  const log = (lead.timeline || []).filter(t => ['sent', 'reply', 'call'].includes(t.kind) || t.call_try).sort((a, b) => toDate(b.at) - toDate(a.at)).slice(0, 8)
    .map(t => `<div class="row"><span class="muted">${when(t.at)} CT</span> ${h(t.kind === 'sent' ? `You ${t.channel === 'sms' ? 'texted' : 'emailed'}` : t.kind === 'reply' ? `They replied: ${String(t.text || '').slice(0, 200)}` : t.text || 'Call')}</div>`).join('');
  const local = z.clock(new Date(), lead.tz || 'America/New_York');
  const open = callHours(lead) && callable(lead);
  return `
${total > 1 ? `<div class="muted">${n + 1} of ${total}</div>` : ''}
<h1>${h(fullName(lead))}</h1>
<div class="muted">${h(pretty(lead.phone) || 'No phone number')} · ${h(local)} ${h(z.zoneName(lead.tz))} there${lead.state === 'replied' ? ' · they replied' : lead.state === 'meeting' ? ' · call booked' : ''}</div>
${note ? `<div class="box ok">${h(note)}</div>` : ''}${error ? `<div class="box bad">${h(error)}</div>` : ''}
<form method="post">
<input type="hidden" name="i" value="${n}">
<button class="send big"${open ? '' : ' disabled'}>Call ${h(lead.first_name || 'them')}</button>
</form>
${lead.running && lead.track === 'intro' ? `<form method="post"><input type="hidden" name="i" value="${n}"><button class="skip" name="action" value="talked">We talked, pause follow ups</button><button class="skip" name="action" value="noanswer">No answer, keep going</button></form>` : ''}
${hold().openTalk(lead) ? `<div class="box">Follow ups are paused. <a style="color:#8fb4ff" href="${h(cadence.DASHBOARD_URL())}">Set the outcome on the Ad Leads page</a>.</div>` : ''}
<p class="muted">${open ? `Your cell rings first, ${pretty(ring_to)}. Pick up, press 1, and it dials them. They see your RingCentral number.` : 'Calls run 8am to 8pm their time, and only to leads who are still open.'}</p>
${rows.length ? `<div class="box">${rows.map(([k, x]) => `<div class="row"><b>${h(k)}:</b> ${h(x)}</div>`).join('')}</div>` : ''}
${log ? `<div class="box">${log}</div>` : '<div class="box muted">Nothing sent to them yet.</div>'}
${lead.ghl_contact_id ? `<a class="btn skip" href="${h(require('./ghl').contactUrl(lead.ghl_contact_id))}">Open in Go High Level</a>` : ''}
${n + 1 < link.emails.length ? `<a class="btn skip" href="?i=${n + 1}">Next lead</a>` : ''}`;
}

module.exports = { announce, filledOut, loadAnswers, callTaskDue, syncTasks, remindTasks, sendList, pickList, needsCall, callHours, placeCall, mark, logTries, pageData, pageHtml, loadLink, makeLink };
