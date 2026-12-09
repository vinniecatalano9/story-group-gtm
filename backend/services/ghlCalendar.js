// services/ghlCalendar.js: Vincent's Go High Level calendar for the reply agent (v2, 2026-11-30).
//
// Times offered in replies come from GHL free-slots on "Vincent Catalano's
// Personal Calendar" (Google Meet, synced to vincent@storygroup.io with
// conflict checking, Mon to Fri 9 to 5 CT). Booking puts the appointment on
// that calendar for the contact, so GHL sends the invite. Same output shape
// as calendar.findMeetingSlots so the drafter and the slot holds don't care
// where the times came from.
//
// Env: GHL_API_KEY, GHL_LOCATION_ID (shared with services/ghl.js),
// GHL_REPLY_CALENDAR_ID (default Vincent's personal calendar).
// The token needs calendars.readonly, calendars/events.readonly and
// calendars/events.write (added to the "Claude import" token 11/30).

const ghl = require('./ghl');
const z = require('../lib/zoned');

const BASE = 'https://services.leadconnectorhq.com';
const CAL_ID = () => process.env.GHL_REPLY_CALENDAR_ID || 'uc2TMLza9uXJASIlRnSz';
const ET = 'America/New_York';
const MEETING_MINUTES = 30;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// Vincent's most-used times, in the order he reaches for them (same as calendar.js).
// 9am Central (10:00 ET) is a last resort (Vincent, 12/9): only 8:30 Central ranks lower.
const AM_TIMES = [[11, 0], [11, 30], [10, 30], [12, 0], [10, 0], [9, 30]]; // 9:30 to 12:30 and 1 to 4:30 ET (Vincent, 12/4)
const PM_TIMES = [[15, 0], [15, 30], [14, 0], [14, 30], [16, 0], [13, 0], [13, 30]];

async function call(method, path, body) {
  if (!process.env.GHL_API_KEY) throw new Error('GHL_API_KEY is not set');
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${process.env.GHL_API_KEY}`, Version: '2021-04-15', Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 200) }; }
  if (!res.ok) {
    const err = new Error(`GHL calendar ${method} ${path.split('?')[0]} HTTP ${res.status}: ${String(data.message || text).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** Every free start time (Date) in [from, to), from GHL. */
async function freeStarts(from, to) {
  const d = await call('GET', `/calendars/${CAL_ID()}/free-slots?startDate=${from.getTime()}&endDate=${to.getTime()}&timezone=${encodeURIComponent(ET)}`);
  const out = [];
  for (const [k, v] of Object.entries(d || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue; // skip traceId and friends
    for (const s of (v && v.slots) || []) out.push(new Date(s));
  }
  return out.sort((a, b) => a - b);
}

const HOLD_HOURS = () => Number(process.env.REPLY_HOLD_HOURS || 12);
const START_IN_DAYS = () => Number(process.env.REPLY_START_IN_DAYS || 1);

async function activeHolds(exceptReplyId) {
  try {
    const { db } = require('./db');
    const snap = await db.collection('slot_holds').where('end', '>', new Date()).get();
    return snap.docs.map(x => x.data())
      .filter(h => !exceptReplyId || h.reply_id !== exceptReplyId)
      // Every hold lapses a day after the offer (Vincent, 2026-12-01): unsent
      // drafts and unanswered cadence offers were pushing every offer a week
      // out. Same rule in cadenceSlots.js. Booking still checks the real calendar.
      .filter(h => !h.created_at || (Date.now() - (h.created_at.toDate ? h.created_at.toDate() : new Date(h.created_at)).getTime()) < HOLD_HOURS() * 36e5)
      .map(h => ({ start: h.start.toDate ? h.start.toDate() : new Date(h.start), end: h.end.toDate ? h.end.toDate() : new Date(h.end) }));
  } catch (e) {
    console.warn('[ghlCalendar] slot holds unreadable:', e.message);
    return [];
  }
}

function fmtTime(h, min) {
  const hh = h > 12 ? h - 12 : h;
  return `${hh}${min ? `:${String(min).padStart(2, '0')}` : ''} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** "Thursday, December 3 at 11 AM" for an instant, Eastern. */
function label(t) {
  const p = z.parts(t, ET);
  return `${z.DOW[p.dow]}, ${MONTHS[p.m - 1]} ${p.d} at ${fmtTime(p.h, p.min)}`;
}

/**
 * One day, a morning and an afternoon time, both free on GHL and not held for
 * another prospect. Starts the next business day (Vincent, 2026-12-01: never a
 * week out; REPLY_START_IN_DAYS). If no day has both, two open times at least
 * 2 hours apart on the earliest day beat a later day. Holidays skipped.
 * @returns {{day, time1, time2, starts, people, unreadable, source}} day null when nothing fits.
 */
// Same day only for morning replies (Vincent, 12/4): a reply before 11am
// Central on a weekday can get today's times, at least 1 hour out.
const SAME_DAY_BEFORE_CT_HOUR = 11;
const SAME_DAY_MIN_LEAD_MIN = 60;
function morningReply(now) {
  const ct = z.parts(now, 'America/Chicago');
  return ct.dow >= 1 && ct.dow <= 5 && ct.h < SAME_DAY_BEFORE_CT_HOUR;
}

async function findSlots({ startInDays = null, searchDays = 6, now = new Date(), forReplyId = null } = {}) {
  if (startInDays == null) startInDays = morningReply(now) ? 0 : START_IN_DAYS();
  const t = z.parts(now, ET);
  const earliest = new Date(now.getTime() + SAME_DAY_MIN_LEAD_MIN * 60000);
  const days = [];
  for (let i = startInDays; days.length < searchDays && i < startInDays + 14; i++) {
    const day = z.addDays(t, i);
    if (day.dow === 0 || day.dow === 6 || z.isHoliday(day)) continue;
    days.push(day);
  }
  if (!days.length) return { day: null, time1: null, time2: null, people: [], unreadable: [], source: 'ghl' };
  const from = z.instant(ET, days[0].y, days[0].m, days[0].d, 0, 0);
  const last = days[days.length - 1];
  const to = z.instant(ET, last.y, last.m, last.d, 23, 59);
  let free;
  try {
    free = await freeStarts(from, to);
  } catch (e) {
    return { day: null, time1: null, time2: null, people: [], unreadable: [{ person: 'vincent', reason: e.message }], source: 'ghl' };
  }
  const freeSet = new Set(free.map(d => d.getTime()));
  const holds = await activeHolds(forReplyId);
  const ok = start => {
    if (start < earliest || !freeSet.has(start.getTime())) return false;
    const end = new Date(start.getTime() + MEETING_MINUTES * 60000);
    return !holds.some(h => start < h.end && end > h.start);
  };
  for (const day of days) {
    const am = AM_TIMES.find(([h, m]) => ok(z.instant(ET, day.y, day.m, day.d, h, m)));
    const pm = PM_TIMES.find(([h, m]) => ok(z.instant(ET, day.y, day.m, day.d, h, m)));
    let pair = am && pm ? [am, pm] : null;
    if (!pair) {
      const open = [...AM_TIMES, ...PM_TIMES].filter(([h, m]) => ok(z.instant(ET, day.y, day.m, day.d, h, m)))
        .sort((a, b) => (a[0] * 60 + a[1]) - (b[0] * 60 + b[1]));
      for (let i = 0; i < open.length && !pair; i++) {
        const later = open.find(o => (o[0] * 60 + o[1]) - (open[i][0] * 60 + open[i][1]) >= 120);
        if (later) pair = [open[i], later];
      }
    }
    if (pair) {
      const [a, b] = pair;
      return {
        day: `${z.DOW[day.dow]}, ${MONTHS[day.m - 1]} ${day.d}`,
        time1: fmtTime(...a), time2: fmtTime(...b),
        starts: [z.instant(ET, day.y, day.m, day.d, ...a).toISOString(), z.instant(ET, day.y, day.m, day.d, ...b).toISOString()],
        people: ['vincent'], unreadable: [], source: 'ghl',
      };
    }
  }
  return { day: null, time1: null, time2: null, people: ['vincent'], unreadable: [], source: 'ghl' };
}

/** Is this exact start still open on GHL (and not held for someone else)? */
async function isFree(start, { forReplyId = null } = {}) {
  const s = new Date(start);
  if (isNaN(s)) return false;
  const p = z.parts(s, ET);
  const dayStart = z.instant(ET, p.y, p.m, p.d, 0, 0);
  const free = await freeStarts(dayStart, new Date(dayStart.getTime() + 864e5));
  if (!free.some(d => d.getTime() === s.getTime())) return false;
  const end = new Date(s.getTime() + MEETING_MINUTES * 60000);
  return !(await activeHolds(forReplyId)).some(h => s < h.end && end > h.start);
}

/**
 * Book a 30 minute call on Vincent's calendar. GHL creates the Google Meet
 * and sends the invite. Callers must have checked isFree and the mode first.
 * @returns {{ appointmentId, contactId, start }}
 */
async function book({ name, email, company = '', start, title = '' }) {
  if (!email) throw new Error('No email to send the invite to');
  const s = new Date(start);
  const c = await ghl.findOrCreateContact({ name, email, company, source: 'Reply agent' });
  if (!c || !c.id) throw new Error('Could not find or create the GHL contact');
  const appt = await call('POST', '/calendars/events/appointments', {
    calendarId: CAL_ID(),
    locationId: process.env.GHL_LOCATION_ID,
    contactId: c.id,
    startTime: s.toISOString(),
    endTime: new Date(s.getTime() + MEETING_MINUTES * 60000).toISOString(),
    title: title || `Story Group intro call: ${name || email}${company ? ` (${company})` : ''}`,
    appointmentStatus: 'confirmed',
    assignedUserId: ghl.USERS['vincent@storygroup.io'],
    ignoreFreeSlotValidation: false,
    toNotify: true,
  });
  return { appointmentId: appt.id || (appt.appointment && appt.appointment.id) || null, contactId: c.id, start: s.toISOString() };
}

module.exports = { findSlots, isFree, book, label, freeStarts, CAL_ID };
