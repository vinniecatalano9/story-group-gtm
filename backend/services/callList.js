// services/callList.js — tap to call for Vincent's ad leads (Vincent, 12/15,
// from Michelle's holiday plan: call first, then text, then email).
//
// - A new lead lands: Reply Bot buzzes with a "Call" button (services/leadIntake.js).
// - 9:30am and 3pm Central on weekdays: one message with who still needs a call.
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

const MAX_TRIES = 4; // one per round
const LIST_MAX = 8;
const hold = () => require('./callHold');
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
  return t.length < MAX_TRIES && !(t[0] && now - toDate(t[0].at) < TRY_GAP_HOURS * 36e5);
}

/** Who to call now: the newest lead first, the ones on the 2 day pace ahead of older ones. */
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

/** The new-lead message: buzzes with a Call button when it's a decent hour, else a silent FYI (the next list picks them up). */
async function announce(lead, html) {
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
  await cadence.needsYou(`${p.leads.length} call${p.leads.length === 1 ? '' : 's'} to make`, `${p.leads.map((l, i) => `${i + 1}. <b>${esc(fullName(l))}</b>${company(l) ? `, ${esc(company(l))}` : ''}${tries(l).length ? ` (tried ${tries(l).length}x)` : ''}`).join('\n')}${p.due > p.leads.length ? `\n\n${p.due - p.leads.length} more after these.` : ''}`, button('Start calling', url));
  return { due: p.due, names };
}

const company = lead => (lead.form && lead.form.company) || lead.company || '';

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
  const lead = await cadence.getLead(link.emails[n]);
  if (!lead) return null;
  return { link, n, total: link.emails.length, lead, ring_to: await ringTo() };
}

const when = (at, tz = CT) => { const p = z.parts(toDate(at), tz); return `${p.m}/${p.d} ${z.clock(toDate(at), tz)}`; };

function pageHtml({ link, n, total, lead, ring_to }, id, { note = '', error = '' } = {}) {
  const h = s => esc(s).replace(/"/g, '&quot;');
  const v = require('./leadForm').view(lead);
  const rows = [['Company', v.company], ['Team', v.team], ['Situation', v.situation || lead.frustration], ['Timeline', v.timeline], ['Budget', v.budget], ['Good fit', v.fits], ['They wrote', v.message]].filter(([, x]) => x);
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

module.exports = { announce, sendList, pickList, needsCall, callHours, placeCall, mark, logTries, pageData, pageHtml, loadLink, makeLink };
