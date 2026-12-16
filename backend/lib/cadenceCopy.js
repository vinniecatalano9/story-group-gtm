// lib/cadenceCopy.js — steps and copy for the ad lead cadence.
// Source of truth: story-group-gtm-engine/outreach/AD_LEADS_CADENCE_PLAN.md.
//
// Copy rules (Vincent, 10/22, gtm-advisor reply rules): every message ends in
// one question; times are one day with a morning and an afternoon time; the
// day OR the date, never both; no booking link anywhere.
//
// Every step's copy is Vincent's, approved 10/22. A step marked
// `approved: false` would stay blocked until he approves it on the dashboard;
// his saved edits (Firestore cadence_copy/{step id}) override the copy here.
//
// Template variables: {first} {saw_line} {times_quick} {opener} {email_ref} {frustration_line} {work_phrase} {visibility_target} {today} {day} {am} {pm}
// {time} {meeting_day} {meeting_time} {times_question}. Steps whose copy uses
// a time get fresh times planned and held when they're queued.

// Vincent, 10/22 (was "Story Group: quick call?", which Albert's and
// Ethelyn's threads keep: follow-ups reply on the thread's own subject).
const SUBJECT = 'Your Story Group request';
const AD = '"Become Impossible to Ignore"';

// Email 1's opening line, and how Text 1 refers back to that email. Text 1
// always matches the Email 1 the lead actually got (Vincent, 10/22). Add a new
// pair on top when the wording changes; older pairs stay so texts to leads who
// got them still match. The platform wording (Facebook / Instagram / Meta) is
// The first pair is the live one (Vincent, 10/22).
const OPENERS = [
  { email: `Thanks for filling out our ${AD} form on Facebook or Instagram.`, text: `the ${AD} form you filled out on Facebook or Instagram` },
  { email: `Thanks for reaching out through our ${AD} ad.`, text: `the ${AD} ad you responded to` },
];

// Backlog leads (Michelle's GHL leads, 12/4): website form or social DM, any ad,
// so the copy names no ad and no form (Vincent: "reaching out to Story Group").
const SG_OPENER = { email: 'Thanks for reaching out to Story Group.', text: 'your note to Story Group' };
// Website contact form leads (Vincent, 12/6): they never saw the ad form.
const WEB_OPENER = { email: 'Thanks for reaching out through our website.', text: 'your note through our website' };

// Email 1 since 12/16 (Vincent's OK, after Michelle asked for short, casual and
// personal): what we saw, then what they said is wrong, or a plain line.
const SAW = { ad: 'Saw your form come through', dm: 'Saw your message come through', web: 'Saw you reached out on our website', sg: 'Saw you reached out to Story Group' };
// GHL labels Facebook form leads "Social DM" (all 15 since 12/9 had the LMD-V2 form
// on their contact, checked 12/16), so a challenge answer means they filled out the form.
const filledForm = lead => (lead.form_answers || []).some(a => a.label === 'Challenge' || a.label === 'Found on their own');
function sawKey(lead) {
  const k = openerKey(lead);
  if (k !== 'sg' || lead.opener) return k;
  if (filledForm(lead)) return 'ad';
  return /social dm/i.test(lead.source || '') ? 'dm' : 'sg';
}
/** Their answer to "what's your biggest challenge": the old form field, or the one read off the GHL contact. */
const challengeOf = lead => lead.frustration || ((lead.form_answers || []).find(a => a.label === 'Challenge') || {}).value || '';
function sawLine(lead) {
  const line = frustrationLine(challengeOf(lead)) || situationLine(lead.form && lead.form.situation);
  return line ? `${SAW[sawKey(lead)]}. ${line}` : `${SAW[sawKey(lead)]} and wanted to hear what you're working on.`;
}

/**
 * Which opener a lead gets (Vincent, 12/6). Backlog leads are 'sg'. Otherwise
 * the GHL source decides: "Website - Contact Form" = 'web', "Social DM" = 'sg'
 * (a DM can come from anything), a source naming both website and paid social
 * = 'sg', and only the Facebook / Instagram form ("Paid Social", New Lead
 * email) keeps the ad line. Read from the source at render time, so leads
 * already running get the right Text 1, Email 3 and later copy.
 */
function openerKey(lead) {
  if (!lead) return 'ad';
  if (lead.opener) return lead.opener;
  const s = String(lead.source || '');
  const web = /website/i.test(s);
  const paid = /paid social|facebook|instagram|meta/i.test(s);
  if (web && paid) return 'sg';
  if (web) return 'web';
  if (/social dm/i.test(s)) return 'sg';
  return 'ad';
}
const isSg = lead => openerKey(lead) !== 'ad';
const OPENER_FOR = { sg: SG_OPENER, web: WEB_OPENER };

/** The opener pair this lead's Email 1 used (the live one if it hasn't gone yet). */
function openerFor(lead) {
  const sent = String(lead.email1_text || '');
  // Text 1 matches the Email 1 they actually got, even if it was the wrong line.
  if (sent) {
    const hit = [WEB_OPENER, SG_OPENER, ...OPENERS].find(o => sent.includes(o.email));
    if (hit) return hit;
    if (sent.includes(SAW.ad)) return OPENERS[0];
    if (sent.includes(SAW.web)) return WEB_OPENER;
    if (sent.includes(SAW.dm) || sent.includes(SAW.sg)) return SG_OPENER;
  }
  if (isSg(lead)) return OPENER_FOR[openerKey(lead)] || SG_OPENER;
  if (!sent) return OPENERS[0];
  // Sent before we stored the text: those all used the original "ad" line.
  return OPENERS[OPENERS.length - 1];
}

// `day` counts from the lead's day 1 (the day Email 1 went out, or the day the
// outcome was set), in the lead's time zone, weekdays only.
//
// `fast` is the new lead pace (Vincent, 12/16, from what Michelle said on the
// 12/16 sales call): 3 working days, at most one email and one text a day, a
// goodbye email on day 3, then No Reply. [working day, hour, minute] in the
// lead's time zone. Steps without it are left out of that pace. Leads on the
// old schedule keep `day`. Timing: services/cadence.js nextStep, fastDue.
const TRACKS = {
  intro: [
    {
      id: 'email1', fast: [1], channel: 'email', day: 1, label: 'Email 1', approved: true, subject: SUBJECT,
      template: 'Hey {first},\n\n{saw_line}\n\n{times_quick}\n\nVincent',
    },
    // First touch for a lead with no working email (no valid email, or Email 1
    // bounced before Text 1). [CLAUDE'S DRAFT, adapted from Email 1: off until Vincent approves]
    {
      id: 'text_intro', fast: [1], channel: 'sms', day: 1, immediate: true, label: 'Text intro (no email)', approved: false, onlyWithoutEmail: true,
      template: "Hi {first}, it's Vincent with Story Group. {opener} {times_question_text}",
    },
    {
      id: 'text1', fast: [1], channel: 'sms', day: 1, afterMinutes: 60, fastAfterMinutes: 10, label: 'Text 1', approved: true, reuseOffer: 'email1', after: 'email1', skipWithoutEmail: true,
      template: `Hi {first}, it's Vincent with Story Group. Just sent you an email about {email_ref}. {times_question_text}`,
    },
    { id: 'text2', fast: [2, 9, 45], channel: 'sms', day: 2, label: 'Text 2', approved: true,
      template: 'Hey {first}, not sure if text or email is better for you. {day} at {time} ET is open for a quick call. Does that work?' },
    { id: 'email2', fast: [2, 14, 30], channel: 'email', day: 4, label: 'Email 2', approved: true,
      template: 'Hey {first},\n\nAny thoughts on my last note? Happy to find 15 to 30 minutes that works for you. What does your week look like?\n\nBest,\nVincent',
      // New leads he called that day and missed (Vincent's wording and OK, 12/15).
      missedCallTemplate: 'Hey {first},\n\nI gave you a call earlier but missed you. Happy to find 15 to 30 minutes that works for you. What does your week look like?\n\nBest,\nVincent' },
    { id: 'text3', fast: [3, 9, 45], channel: 'sms', day: 6, label: 'Text 3', approved: true,
      template: "Hey {first}, I'm sure this got buried. Does {day} at {time} ET work for a quick call?" },
    { id: 'email3', channel: 'email', day: 9, label: 'Email 3', approved: true,
      template: "Hey {first},\n\nI'm sure this got lost in your inbox. You filled out our form on Facebook or Instagram {when}. Does {day} at {am} or {pm} ET work?\n\nBest,\nVincent" },
    { id: 'text4', channel: 'sms', day: 14, label: 'Text 4 (breakup)', approved: true,
      template: 'Hey {first}, looks like now might not be the right time. Should I close this out, or is getting more visibility still on your list?' },
  ],
  // OFF (Vincent, 10/22): the automation only reaches leads who haven't been
  // in contact yet. The after-contact tracks below are stored but never run;
  // setting Hit once or Talked yes sends nothing (Next Touch: Manual (Vincent)).
  //
  // Hit once: talked, no meeting yet. 3 touches, 7 days apart.
  nurture: [
    { id: 'nurture1', channel: 'email', day: 8, label: 'Nurture 1 (day 7 email)', approved: true,
      template: 'Hey {first},\n\nGood talking last week. Is getting more visibility still on your list for this quarter?\n\nBest,\nVincent' },
    { id: 'nurture2', channel: 'sms', day: 15, label: 'Nurture 2 (day 14 text)', approved: true,
      template: "Hey {first}, it's Vincent from Story Group. Any questions come up since we talked?" },
    { id: 'nurture3', channel: 'email', day: 22, label: 'Nurture 3 (day 21 email)', approved: true,
      template: "Hey {first},\n\nI'll keep this short. Should I check back in a couple of months, or is now a better time to pick this back up?\n\nBest,\nVincent" },
  ],
  // Talked yes: email right after the outcome, text if no reply in 24h.
  booking: [
    { id: 'booking1', channel: 'email', immediate: true, label: 'Booking follow-up (email)', approved: true,
      template: 'Hey {first},\n\nGood talking with you. Does {day} at {am} or {pm} ET work for a proper call?\n\nBest,\nVincent' },
    { id: 'booking2', channel: 'sms', afterMinutes: 24 * 60, label: 'Booking follow-up (text, 24h)', approved: true,
      template: 'Hey {first}, just making sure you saw my email. Does {day} at {time} ET work?' },
  ],
  // Meeting yes: booked.
  meeting: [
    // The confirm text right after booking was dropped (Vincent, 12/2): the invite is enough.
    // The follow-up question text 2 to 3 minutes later was dropped (Vincent, 10/22).
    // Reminders (approved 10/22).
    { id: 'remind24_email', ghlCalendarCovers: true, channel: 'email', beforeMeetingMinutes: 24 * 60, label: '24h reminder (email)', approved: true,
      subject: 'Tomorrow at {meeting_time} ET',
      template: 'Hey {first},\n\nLooking forward to our call tomorrow at {meeting_time} ET. Still good for you?\n\nBest,\nVincent' },
    // 24h reminder text dropped (Vincent, 12/4): email at 24h, email + text at 1h.
    { id: 'remind1_email', ghlCalendarCovers: true, channel: 'email', beforeMeetingMinutes: 60, label: '1h reminder (email)', approved: true,
      template: 'Hey {first}, talking at {meeting_time} ET. Still good?\n\nBest,\nVincent' },
    { id: 'remind1_text', ghlCalendarCovers: true, channel: 'sms', beforeMeetingMinutes: 55, label: '1h reminder (text)', approved: true,
      // Reworded (Vincent, 12/4): a plain reminder, not the same words as the 1h email.
      template: 'Hey {first}, just a reminder of our call in an hour at {meeting_time} ET. Talk soon!' },
    // No call 15 minutes after the start (or Vincent marks a no-show). Always a
    // Telegram card, even in live mode, until Vincent says how calls happen.
    // No call 15 minutes after the start (or Vincent marks a no-show).
    { id: 'noshow', channel: 'sms', afterMeetingMinutes: 15, label: 'No-show text', approved: true, alwaysApprove: true,
      template: "Looks like we missed each other, happens. I've got {noshow_times}. Which works?" },
  ],
};

// The day 3 goodbye on the new lead pace, after the last call. Built from what
// Michelle said to send on the 12/16 call ("I tried to reach out ... whenever
// you're ready ... best of luck"). [CLAUDE'S DRAFT: blocked until Vincent OKs
// the words; then set approved to true]. First one is due Fri 12/18, 4:30pm.
const GOODBYE = {
  id: 'goodbye', fast: [3, 16, 30], channel: 'email', day: 14, label: 'Goodbye email', approved: false, fastOnly: true,
  template: "Hey {first},\n\nI tried you a few times and didn't hear back, so I'll leave it here. Whenever you're ready to get more visibility, just reply and we'll pick it back up.\n\nBest of luck until then,\nVincent",
};
TRACKS.intro.push(GOODBYE);

const DISABLED_TRACKS = ['nurture', 'booking'];
for (const t of DISABLED_TRACKS) for (const step of TRACKS[t]) step.disabled = true;

const ALL_STEPS = Object.values(TRACKS).flat();
const stepById = id => ALL_STEPS.find(s => s.id === id);
const usesTimes = tpl => /\{(today|day|am|pm|time|times_question|times_question_text|times_quick|noshow_times)\}/.test(tpl);

// Email 1 lines from the form's "biggest frustration" answer. [CLAUDE'S IDEA, approved with Email 1]
function frustrationLine(answer) {
  const a = String(answer || '').toLowerCase();
  if (/not sure where the gap/.test(a)) return "You mentioned you're not sure where the gap is. That's exactly what the first call is for.";
  if (/not enough (people|visibility)|strong work|enough people see/.test(a)) return 'You mentioned the work is strong but not enough people see it. That\'s the most common thing we fix.';
  if (/attention but not authority|not authority/.test(a)) return "You mentioned you're getting attention but not authority. That gap is usually about where you show up, not how much.";
  return '';
}

// Email 1 lines from the storygroup.io form's "Situation" answer (Nutshell
// form note, 10/23). Used when the old form's frustration answer is blank.
// [CLAUDE'S IDEA, not yet approved by Vincent; he sees each Email 1 before it sends]
function situationLine(answer) {
  const a = String(answer || '').toLowerCase();
  if (/grow visibility|authority/.test(a)) return 'You mentioned you want to grow your visibility and authority, which is exactly what we do.';
  if (/launch|raise|reposition/.test(a)) return "You mentioned a launch, raise or repositioning. Timing matters a lot there, so I'd like to hear where things stand.";
  if (/media and pr|pr strategy/.test(a)) return "You mentioned you're looking at media and PR strategy, which is exactly what we do.";
  if (/video|creative/.test(a)) return "You mentioned a video or creative campaign, so I'm curious what you have in mind.";
  if (/reputation|crisis/.test(a)) return "You mentioned a reputation issue. I know those can't wait.";
  return '';
}

const amPm = t => [t.am, t.pm].filter(Boolean).join(' or ');

// Email 1's question. Approved: with and without a today slot. [CLAUDE'S IDEA] calendar-full fallback.
function timesQuestion(t) {
  const ET = t.zone || 'ET'; // the lead's zone (cadenceSlots.labels)
  if (t.today && t.day) return `Could I give you a call today at ${t.today} ${ET}, or does ${t.day} at ${amPm(t)} ${ET} work better?`;
  // The email body already says "hop on a quick call" (Vincent, 10/22).
  if (t.day) return `Does ${t.day} at ${amPm(t)} ${ET} work?`;
  if (t.today) return `Could I give you a call today at ${t.today} ${ET}?`;
  return 'What does your week look like for a quick call?';
}

// Email 1's question since 12/16: today, or one other time (Vincent's OK).
function timesQuick(t) {
  const ET = t.zone || 'ET';
  if (t.today && t.day) return `Do you have time for a quick call today at ${t.today} ${ET}, or is ${t.day} at ${t.am || t.pm} better?`;
  if (t.day) return `Do you have time for a quick call ${/\d/.test(t.day) ? 'on ' : ''}${t.day} at ${amPm(t)} ${ET}?`;
  if (t.today) return `Do you have time for a quick call today at ${t.today} ${ET}?`;
  return 'What does your week look like for a quick call?';
}

// Text 1's question. Approved with a today slot; [CLAUDE'S IDEA] the others, in the same words.
function timesQuestionText(t) {
  const ET = t.zone || 'ET';
  if (t.today && t.day) return `Could I call you today at ${t.today} ${ET}, or does ${t.day} at ${amPm(t)} ${ET} work better?`;
  if (t.day) return `Does ${t.day} at ${amPm(t)} ${ET} work for a quick call?`;
  if (t.today) return `Could I call you today at ${t.today} ${ET}?`;
  return 'What does your week look like for a quick call?';
}

// No-show: two options, "today at 3:00pm or Friday at 10:00am".
function noshowTimes(t) {
  const opts = [];
  if (t.today) opts.push(`today at ${t.today}`);
  if (t.day && t.am) opts.push(`${t.day} at ${t.am}`);
  if (t.day && t.pm && opts.length < 2) opts.push(`${t.day} at ${t.pm}`);
  return opts.length ? `${opts.slice(0, 2).join(' or ')} ${t.zone || 'ET'}` : null;
}

/**
 * Fill a template. `times` comes from cadenceSlots.labels(); `meeting` is
 * { day, time } for the meeting track. Returns null when the copy needs a time
 * and there's none to offer (the step blocks rather than send a broken line).
 */
// Name in doubt (Vincent, 10/22): the email is someone else's (sheet note),
// or the name is blank, one letter, or not a name. Then "Hello," with no name.
// name_odd: the intake's name check said it isn't a first name ("Eyes Right", 10/25).
function nameInDoubt(lead) {
  if (lead.greet_name) return false;
  if (lead.name_doubt || lead.name_odd) return true;
  const n = String(lead.first_name || '').trim();
  return n.length < 2 || !/^[A-Za-z][A-Za-z'.-]*$/.test(n) || /^(test|asdf|na|n\/a|none|null|unknown)$/i.test(n);
}

const capFirst = n => (n && n === n.toLowerCase() ? n.charAt(0).toUpperCase() + n.slice(1) : n);

function render(template, lead, times = {}, meeting = {}) {
  const t = times || {};
  if (nameInDoubt(lead)) template = String(template).replace(/^(Hey|Hi) \{first\},/, 'Hello,');
  // "{time} ET" in the copy (saved edits too) names the lead's zone, since the clock times are in it (12/7).
  template = String(template).replace(/\{(today|am|pm|time|meeting_time)\} ET\b/g, '{$1} {tz}');
  const vars = {
    tz: t.zone || meeting.zone || 'ET',
    first: capFirst(String(lead.greet_name || lead.first_name || '').trim()),
    frustration_line: frustrationLine(lead.frustration) || situationLine(lead.form && lead.form.situation),
    opener: isSg(lead) ? (OPENER_FOR[openerKey(lead)] || SG_OPENER).email : OPENERS[0].email,
    email_ref: openerFor(lead).text,
    // Role wording (plan section 4): marketing leaders get team / company.
    work_phrase: /marketing/i.test(lead.role || '') ? 'you and your team are working' : "you're working",
    visibility_target: /marketing/i.test(lead.role || '') ? 'the company' : 'you',
    today: t.today, day: t.day, am: t.am, pm: t.pm, time: t.time,
    saw_line: sawLine(lead),
    times_quick: timesQuick(t),
    times_question: timesQuestion(t),
    times_question_text: timesQuestionText(t),
    noshow_times: (t.today || t.day) ? noshowTimes(t) : null,
    meeting_day: meeting.day, meeting_time: meeting.time,
    when: meeting.when, // "last week" / "on October 22", from Email 1's send date
  };
  let missing = false;
  const out = String(template).replace(/\{(\w+)\}/g, (m, k) => {
    if (!(k in vars)) return m;
    if (vars[k] == null || vars[k] === '') { if (k !== 'frustration_line') missing = true; return ''; }
    return vars[k];
  });
  if (missing) return null;
  let text = out;
  // Email 3 (and any saved edit of it) names the Facebook / Instagram form: not for backlog leads.
  if (isSg(lead)) text = text.replace(/You filled out our (?:"[^"]*" )?form on Facebook or Instagram/g, openerKey(lead) === 'web' ? 'You reached out through our website' : 'You reached out to Story Group');
  return text.replace(/ {2,}/g, ' ').replace(/ \./g, '.').trim();
}

// Texts go to the lead's phone; the greeting name override is for email only.
const renderFor = (step, template, lead, times, meeting) =>
  render(template, step.channel === 'sms' ? { ...lead, greet_name: lead.sms_name || '' } : lead, times, meeting);

module.exports = { GOODBYE, SG_OPENER, WEB_OPENER, openerKey, SUBJECT, TRACKS, DISABLED_TRACKS, ALL_STEPS, stepById, usesTimes, render: renderFor, frustrationLine, situationLine, nameInDoubt };
