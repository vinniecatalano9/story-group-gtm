// services/cadenceSlots.js — the call times the ad lead cadence offers.
//
// Rules (outreach/AD_LEADS_CADENCE_PLAN.md sections 6 and 7, same calendar
// rules as the New Lead Auto-Draft Apps Script):
// - Busy = events on vincent@storygroup.io (Vincent doesn't use the
//   wrsmedia.com calendar, 10/22; add it via CADENCE_CALENDARS). Declined
//   events are free, and so are his own events every guest declined (12/7); all-day events only block when they say OOO, out of
//   office, vacation, PTO, or holiday.
// - Today (only for sends before 2:30pm CT): first open 30 min at least 1 hour
//   after the send, ending by 5pm ET.
// - Otherwise one business day (from tomorrow): first open 30 min 9:30am to
//   12:30pm ET and first open 30 min 1pm to 4:30pm ET, both on that day.
// - 9am Central is a last resort (12/9): morning times before 9:30am Central
//   are offered only when nothing later in the window is open.
// - Every offered time is held in slot_holds so no other lead (or LinkedIn
//   reply offer) gets it. A window that's full or held rolls to the next
//   business day. A held time is offered again only once every open slot in
//   the next 5 business days is held, oldest hold first. Holds lapse 24 hours
//   after the offer (REPLY_HOLD_HOURS, 12/1); 12 hours since 12/4 (was 24).

const { google } = require('googleapis');
const z = require('../lib/zoned');

const ET = 'America/New_York';
const SLOT_MIN = 30;
const LOOKAHEAD_DAYS = 5;
const TODAY_CUTOFF_CT_HOUR = 14.5; // 2:30pm Central (Vincent, 12/4; was 3pm)
// Offer windows, ET wall-clock hours (Vincent, 12/4: 9:30 to 12:30 and 1 to 4:30; was 10 to 12 and 2 to 5).
const AM_WIN = [9.5, 12.5];
const PM_WIN = [13, 16.5];
// 9am Central is a last resort (Vincent, 12/9): a time that starts before
// 9:30am Central (10:30am ET) is offered only when nothing later is open in
// that window, 9:00 before 8:30. A lead who asks for 9am still gets it (autoBook).
const EARLY_BEFORE_ET = 10.5;
const isEarly = t => (p => p.h + p.min / 60)(z.parts(t, ET)) < EARLY_BEFORE_ET;
const lateFirst = list => [...list.filter(t => !isEarly(t)), ...list.filter(isEarly).reverse()];
const CALENDARS = () => (process.env.CADENCE_CALENDARS || 'vincent@storygroup.io').split(',').map(s => s.trim()).filter(Boolean);
const OOO = /\b(OOO|out of (the )?office|vacation|PTO|holiday)\b/i;

let _cal = null;
function cal() {
  if (!_cal) _cal = google.calendar({ version: 'v3', auth: new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/calendar.readonly'] }) });
  return _cal;
}

/** Busy intervals across both calendars, plus which calendars couldn't be read. */
async function calendarBusy(timeMin, timeMax) {
  const busy = [];
  const unreadable = [];
  for (const id of CALENDARS()) {
    try {
      let pageToken;
      do {
        const r = await cal().events.list({
          calendarId: id, timeMin: timeMin.toISOString(), timeMax: timeMax.toISOString(),
          singleEvents: true, maxResults: 250, pageToken,
        });
        for (const e of r.data.items || []) {
          if (e.status === 'cancelled') continue;
          const me = (e.attendees || []).find(a => a.self);
          if (me && me.responseStatus === 'declined') continue;
          // His own meeting where every guest said no is open time (Kathy
          // Tarochione's declined call blocked Keith's move, 12/7).
          const guests = (e.attendees || []).filter(a => !a.self && !a.resource);
          if (guests.length && (!e.organizer || e.organizer.self) && guests.every(a => a.responseStatus === 'declined')) continue;
          if (e.start && e.start.date) {
            if (!OOO.test(e.summary || '')) continue;
            const [sy, sm, sd] = e.start.date.split('-').map(Number);
            const [ey, em, ed] = e.end.date.split('-').map(Number);
            busy.push({ start: z.instant(ET, sy, sm, sd), end: z.instant(ET, ey, em, ed) });
            continue;
          }
          busy.push({ start: new Date(e.start.dateTime), end: new Date(e.end.dateTime) });
        }
        pageToken = r.data.nextPageToken;
      } while (pageToken);
    } catch (e) {
      unreadable.push({ id, reason: e.message });
      console.warn(`[cadenceSlots] Couldn't read calendar ${id}: ${e.message}`);
    }
  }
  return { busy, unreadable };
}

const toDate = v => (v && v.toDate ? v.toDate() : new Date(v));

// A held time frees up a day after it was offered (Vincent, 2026-12-01): week-old
// offers to leads who never answered were pushing every new lead's times a week
// out (Kenneth got 12/8 on 12/1). Same rule as the reply bot (ghlCalendar.js).
// A late yes to a lapsed time still books if the calendar is free.
const HOLD_HOURS = () => Number(process.env.REPLY_HOLD_HOURS || 12);
const freshHold = h => !h.created_at || Date.now() - toDate(h.created_at).getTime() < HOLD_HOURS() * 36e5;

/** Every hold that hasn't passed or lapsed: { start, end, key, created_at }. */
async function activeHolds() {
  const { db } = require('./db');
  const snap = await db.collection('slot_holds').where('end', '>', new Date()).get();
  return snap.docs.map(d => d.data()).filter(freshHold).map(h => ({
    start: toDate(h.start), end: toDate(h.end), key: h.reply_id || '', created_at: toDate(h.created_at || 0), soft: !!h.soft,
  }));
}

const overlaps = (s, list) => list.filter(b => s < b.end && new Date(s.getTime() + SLOT_MIN * 6e4) > b.start);

/** 30-minute starts on an ET day between two wall-clock hours. */
function candidates(day, fromHour, toHour, notBefore) {
  const out = [];
  const at = h => z.instant(ET, day.y, day.m, day.d, Math.floor(h), Math.round((h % 1) * 60));
  const end = at(toHour);
  for (let t = at(fromHour); t.getTime() + SLOT_MIN * 6e4 <= end.getTime(); t = new Date(t.getTime() + SLOT_MIN * 6e4)) {
    if (!notBefore || t >= notBefore) out.push(t);
  }
  return out;
}

/**
 * Plan the times one lead is offered. Read-only: call holdOffer() to keep them.
 * Vincent's format (10/22): a call today if there's room, else ONE business
 * day with a morning time (9:30 to 12:30 ET) and an afternoon time (1 to 4:30 ET).
 * @param sendAt  when the message goes out
 * @param key     this lead's hold key; its own holds don't block it
 * @param soonest true when answering a reply: the first day with any open time, not only a day with both halves open
 * @returns { today, day, am, pm } (Dates or null), and calendar notes
 */
// overSoft (Vincent, 12/15): a new lead gets the soonest open times even when an
// older lead's follow up offered the same one. Booking rechecks the calendar, so
// two yeses can't double book: the second is told it's taken and gets new times.
// notBefore (12/20): only times at or after this instant, and the first day looked at is
// that day (a lead's own time got taken: offer the nearest open times after it, not
// tomorrow's first). lookahead: business days to look through (replies use more, so
// the Dec 24 to Jan 8 closure still finds open days instead of nothing).
async function planOffer({ sendAt = new Date(), key = '', soonest = false, overSoft = false, notBefore = null, lookahead = LOOKAHEAD_DAYS } = {}) {
  // The day is Vincent's (Central): 11pm to midnight CT is already tomorrow in ET,
  // so a lead at 11:03pm Tuesday was never offered Wednesday (Karina Loyo, 12/15).
  const sendCt = z.parts(sendAt, 'America/Chicago');
  const today = { y: sendCt.y, m: sendCt.m, d: sendCt.d, dow: sendCt.dow };
  const nb = notBefore ? toDate(notBefore) : null;
  const nbCt = nb && nb > sendAt ? z.parts(nb, 'America/Chicago') : null;
  const startDay = nbCt ? { y: nbCt.y, m: nbCt.m, d: nbCt.d, dow: nbCt.dow } : z.addDays(today, 1);
  const cand = (day, a, b) => candidates(day, a, b, nbCt ? nb : undefined);
  const bizDays = [];
  for (let x = startDay; bizDays.length < lookahead; x = z.addDays(x, 1)) if (z.isWeekday(x)) bizDays.push(x);
  const last = bizDays[bizDays.length - 1];

  const { busy, unreadable } = await calendarBusy(z.instant(ET, today.y, today.m, today.d), z.instant(ET, last.y, last.m, last.d, 23, 59));
  const holds = (await activeHolds().catch(e => { console.warn('[cadenceSlots] holds unreadable:', e.message); return []; }))
    .filter(h => h.key !== key && !(overSoft && h.soft));
  const now = new Date();
  const open = t => t > now && !overlaps(t, busy).length;
  const unheld = t => open(t) && !overlaps(t, holds).length;
  const holdAge = t => Math.min(...overlaps(t, holds).map(h => h.created_at.getTime()));

  // Today: only when the send is before 2:30pm Central (Vincent, 12/4; was 3pm);
  // then from 1 hour after the send (on the half hour), ending by 5pm ET.
  let todaySlot = null;
  if (!nbCt && z.isWeekday(today) && (ct => ct.h + ct.min / 60)(z.parts(sendAt, 'America/Chicago')) < TODAY_CUTOFF_CT_HOUR) {
    const earliest = new Date(Math.ceil((sendAt.getTime() + 60 * 6e4) / (SLOT_MIN * 6e4)) * SLOT_MIN * 6e4);
    todaySlot = lateFirst(candidates(today, 9, 17, earliest)).find(unheld) || null;
  }

  // First business day with an unheld morning and afternoon time. Only when
  // every one of the next 5 business days is fully held does a held time get
  // offered again, the oldest hold first.
  let pick = null;
  for (const day of bizDays) {
    const am = lateFirst(cand(day, ...AM_WIN)).find(unheld);
    const pm = cand(day, ...PM_WIN).find(unheld);
    if (am && pm) { pick = { day, am, pm }; break; }
  }
  // Answering a reply (a reschedule, "any day this week"): the soonest day with
  // anything open wins, even with only a morning or only an afternoon free.
  // Sheri Johnson asked for this week and got Monday because Thursday's
  // morning was full (12/9). Two times from the open half, 90 minutes apart.
  if (soonest) {
    for (const day of bizDays) {
      if (pick && z.dayKey(pick.day) === z.dayKey(day)) break;
      const am = lateFirst(cand(day, ...AM_WIN)).filter(unheld);
      const pm = cand(day, ...PM_WIN).filter(unheld);
      // Never a time before 9:30am Central while another later time is open that day
      // (Vincent, 12/9): an early time is the second pick only when it is all that's left.
      const later = [...am.filter(t => !isEarly(t)), ...pm];
      const early = am.filter(isEarly);
      const pool = later.length ? later : early;
      if (!pool.length) continue;
      const first = pool[0];
      const others = (later.length > 1 ? later : [...later, ...early]).filter(t => t !== first);
      const second = others.find(t => Math.abs(t - first) >= 90 * 6e4) || others.slice().sort((a, b) => Math.abs(b - first) - Math.abs(a - first))[0] || null;
      const two = [first, second].filter(Boolean).sort((x, y) => x - y);
      pick = { day, am: two[0], pm: two[1] || null };
      break;
    }
  }
  if (!pick) {
    const oldest = list => list.filter(open).sort((x, y) => (isEarly(x) - isEarly(y)) || holdAge(x) - holdAge(y))[0] || null;
    const options = bizDays.map(day => ({ day, am: oldest(cand(day, ...AM_WIN)), pm: oldest(cand(day, ...PM_WIN)) }));
    pick = options.find(o => o.am && o.pm) || options.find(o => o.am || o.pm) || null;
  }
  return {
    today: todaySlot,
    day: pick ? z.instant(ET, pick.day.y, pick.day.m, pick.day.d, 12) : null,
    am: pick ? pick.am : null, pm: pick ? pick.pm : null,
    unreadable, planned_at: now,
  };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * The day OR the date, never both (Vincent, 10/22): "Friday" within the next
 * 7 days ("next Wednesday" when that weekday already passed this week), "October 30" beyond that, "today" for today.
 */
function dayLabel(t, ref = new Date(), tz = ET) {
  if (!t) return null;
  const p = z.parts(t, tz);
  const r = z.parts(ref, tz);
  const diff = Math.round((Date.UTC(p.y, p.m - 1, p.d) - Date.UTC(r.y, r.m - 1, r.d)) / 864e5);
  if (diff === 0) return 'today';
  if (diff > 0 && diff < 7) {
    // A Tuesday to Friday that already passed this week reads as the past day
    // ("Wednesday" sent on a Thursday), so say "next Wednesday" (Vincent, 12/4).
    // Monday stays plain: "Monday" on a Thursday or Friday reads as the coming one.
    return p.dow >= 2 && p.dow < r.dow && r.dow <= 5 ? `next ${z.DOW[p.dow]}` : z.DOW[p.dow];
  }
  return `${MONTHS[p.m - 1]} ${p.d}`;
}

/** "Friday at 10:00am" / "October 30 at 2:00pm" (meeting labels and such). */
function slotLabel(t, ref = new Date()) {
  if (!t) return null;
  return `${dayLabel(t, ref)} at ${z.clock(t, ET)}`;
}

/** Labels for the copy: { today, day, am, pm, time, zone } (strings or null), read in `tz` (the lead's zone for lead copy). */
function labels(offer, ref = new Date(), tz = ET) {
  const asDate = v => (v ? toDate(v) : null);
  const t = asDate(offer && offer.today);
  const am = asDate(offer && offer.am);
  const pm = asDate(offer && offer.pm);
  return {
    today: t ? z.clock(t, tz) : null,
    day: dayLabel(asDate(offer && offer.day) || am || pm, ref, tz),
    am: am ? z.clock(am, tz) : null,
    pm: pm ? z.clock(pm, tz) : null,
    time: am ? z.clock(am, tz) : pm ? z.clock(pm, tz) : null,
    zone: z.zoneName(tz),
  };
}

/** Hold these offered times for this lead. Adds to its holds; each lapses once passed. */
async function holdOffer(offer, { key, name = '', only = null, soft = false } = {}) {
  const { db } = require('./db');
  const times = (only || [offer.today, offer.am, offer.pm]).filter(Boolean).map(toDate);
  await Promise.all(times.map(t => db.collection('slot_holds').add({
    reply_id: key, source: 'cadence', name, label: slotLabel(t),
    start: t, end: new Date(t.getTime() + SLOT_MIN * 6e4), created_at: new Date(), ...(soft ? { soft: true } : {}),
  })));
  return times.length;
}

async function releaseHolds(key) {
  if (!key) return 0;
  const { db } = require('./db');
  const snap = await db.collection('slot_holds').where('reply_id', '==', key).get();
  await Promise.all(snap.docs.map(d => d.ref.delete()));
  return snap.size;
}

/**
 * A follow-up with new times went out: free this lead's older held times and
 * keep only the ones it just offered (Vincent, 10/22). A late yes to an old
 * time still books if the calendar is free (autoBook rechecks it).
 */
async function releaseHoldsExcept(key, keep = []) {
  if (!key) return 0;
  const { db } = require('./db');
  const keepMs = new Set(keep.filter(Boolean).map(t => toDate(t).getTime()));
  const snap = await db.collection('slot_holds').where('reply_id', '==', key).get();
  const stale = snap.docs.filter(d => !keepMs.has(toDate(d.data().start).getTime()));
  await Promise.all(stale.map(d => d.ref.delete()));
  return stale.length;
}

/**
 * Vincent's own view (10/22): every 30 min in the cadence's windows (9:30 to 12:30
 * and 1 to 4:30 ET) from today through the next `days` business days, split into
 * open (free on the calendar, offered to no one) and promised (held for a
 * lead or a LinkedIn reply). Times and lead names only, never event titles:
 * the dashboard and the cadence API have no login yet.
 */
async function openTimes({ days = LOOKAHEAD_DAYS } = {}) {
  const now = new Date();
  const nowEt = z.parts(now, ET);
  const today = { y: nowEt.y, m: nowEt.m, d: nowEt.d, dow: nowEt.dow };
  const list = z.isWeekday(today) ? [today] : [];
  for (let x = z.addDays(today, 1), n = 0; n < days; x = z.addDays(x, 1)) if (z.isWeekday(x)) { list.push(x); n++; }
  const last = list[list.length - 1];

  const { busy, unreadable } = await calendarBusy(z.instant(ET, today.y, today.m, today.d), z.instant(ET, last.y, last.m, last.d, 23, 59));
  const { db } = require('./db');
  // Whose lead each hold is (sheet Assigned Rep). LinkedIn reply offers are Vincent's own.
  const repOf = {};
  for (const l of await require('./cadence').listLeads().catch(() => [])) repOf[`cadence:${l.email}`] = l.rep || '';
  const holds = (await db.collection('slot_holds').where('end', '>', now).get()).docs.map(d => d.data()).filter(freshHold).map(h => {
    const source = h.source || (h.reply_id ? 'linkedin' : '');
    const rep = source === 'cadence' ? (repOf[h.reply_id] || '') : 'Vincent';
    return { start: toDate(h.start), end: toDate(h.end), name: h.name || 'unnamed', source, rep, mine: /^vincent/i.test(rep) };
  });

  const out = { days: [], promised: [], unreadable: unreadable.map(u => u.id), as_of: now };
  for (const day of list) {
    const slots = [...candidates(day, ...AM_WIN), ...candidates(day, ...PM_WIN)].filter(t => t > now);
    const open = [];
    for (const t of slots) {
      const held = overlaps(t, holds);
      const onCalendar = overlaps(t, busy).length > 0;
      if (held.length) {
        const names = [...new Set(held.map(h => h.name))];
        const who = names.map(n => { const h = held.find(x => x.name === n); return { name: n, rep: h.rep, mine: h.mine, source: h.source }; });
        out.promised.push({ start: t, names, who, source: [...new Set(held.map(h => h.source).filter(Boolean))], on_calendar: onCalendar });
      } else if (!onCalendar) open.push(t);
    }
    out.days.push({ date: z.dayKey(day), label: `${z.DOW[day.dow]} ${MONTHS[day.m - 1]} ${day.d}`, open });
  }
  return out;
}

module.exports = { planOffer, holdOffer, releaseHolds, releaseHoldsExcept, activeHolds, labels, slotLabel, dayLabel, calendarBusy, openTimes, CALENDARS };
