// services/replyClassifier.js
//
// Channel-aware classifier + drafter that mirrors the story-group-reply-drafter skill.
// Used by both the Instantly email webhook (channel='email') and the Heyreach
// LinkedIn webhook (channel='linkedin'). Returns a JSON shape backward-compatible
// with the prior CLASSIFY_PROMPT output so the React /linkedin and /replies pages
// keep working without UI changes.
//
// v4 (2026-08-05) — aligned to Reply_Handling_SOP.md v2 (2026-07-28).
//   Sources: Sameer's Jul 22 inbox audit + Melissa Elizalde's Jul 28 line-by-line
//   review of live sent messages. What changed from v3:
//     - The calendar link is now split by channel. LinkedIn NEVER gets a link,
//       even after they confirm; we ask for their email and send the invite.
//     - Added timing_objection (pin a real date, don't promise to circle back),
//       times_rejected, and ghost_followup (the channel-callout / lost-in-inbox lines).
//     - re_engage is now correctly scoped to THEM coming back, not us chasing.
//     - Every macro example rewritten without em-dashes. v3 forbade them in the
//       rules while demonstrating them in nine examples, so the model copied the
//       examples and shipped the tell.
//     - Added the tone rules Melissa flagged: no exclamation points, no apologies
//       we don't owe, day name OR date but never both, end on a question.
//     - Output now carries the Instantly tag and sub-sequence, because the Jul 27
//       data had 27 replies untagged and 0 of 11 positives in a sub-sequence.
//
// v5 (2026-10-20): Vincent's real voice. Built from every LinkedIn reply he
//   actually sent (VOICE_GUIDE.md in the engine repo, auto-reply/). LinkedIn
//   now defaults to ONE short message (81% of his referral replies are one),
//   the first positive reply offers two real times in his exact line, a no
//   gets his close line, and a referral partner lane (Aaron's partner
//   campaign) carries how he answers partnership questions. The "6-month
//   minimum" line is gone: term length depends on the package.
//   Pricing note (2026-11-18, Vincent's own edit on a live reply): the FIRST
//   price ask now gets the starting number, "we start at $10,000 and customize
//   from there", then the call. The old "no numbers on the first ask" framing
//   is retired. When they press, the fuller numbers are the Start-here prices
//   from the final 9/18/2026 package doc: PR from $10K/mo, growth-only from
//   $7.5K/mo, Kickstart $5.5K one-time.

const { claudeJSON } = require('./claude');

/**
 * Strip every dash out of an outbound message.
 *
 * The prompt has forbidden dashes since v3 and the model kept emitting them
 * anyway ("Fair question Mary — pricing is built around..."), which is the
 * single clearest tell that a message was machine-written. An instruction is a
 * request; this is the guarantee.
 *
 * Order matters: ranges become "to" before the generic hyphen rule would turn
  * "$10-20K" into "$10 20K".
 */
const KEEP = ' HY '; // sentinel for the one hyphen we're allowed to keep

function stripDashes(text) {
  if (!text) return text;
  // Links must come through untouched (a hyphen in a URL is not a dash), so
  // park them first and put them back at the end.
  const urls = [];
  return String(text)
    .replace(/https?:\/\/\S+/g, u => { urls.push(u); return `\u0000${urls.length - 1}\u0000`; })
    // Hyphenated proper nouns are the single legitimate use and must survive the
    // rules below, including the catch-all: a prospect called Luis-Alejandro or
    // Jean-Pierre must not be renamed. Park them behind a sentinel first.
    .replace(/([A-Z][a-z]+)-([A-Z][a-z]+)/g, `$1${KEEP}$2`)
    // "$10-20K", "2-3", "10-15" → "$10 to 20K"
    .replace(/(\d)\s*[-–—]\s*(\d)/g, '$1 to $2')
    // Spaced dash used as a connector → comma. "Fair question Mary — pricing" → "Fair question Mary, pricing"
    .replace(/\s+[-–—]+\s+/g, ', ')
    // Dash hugging a word on both sides → space. "pay-for-performance" → "pay for performance"
    .replace(/([A-Za-z])[-–—]([A-Za-z])/g, '$1 $2')
    // Anything left over (leading, trailing, doubled) → gone.
    .replace(/[-–—]+/g, ' ')
    // Tidy up the damage.
    .replace(/ {2,}/g, ' ')
    .replace(/ ,/g, ',')
    .replace(/,\s*,/g, ',')
    .replace(/[ \t]+$/gm, '')
    // Restore the protected names.
    .split(KEEP).join('-')
    .replace(/\u0000(\d+)\u0000/g, (_, i) => urls[Number(i)]);
}

// Video outbound (Instantly and HeyReach campaigns named "Video Outbound | ...")
// sells video, not PR. Its replies get the video offer and the example clip link
// instead of the PR macros. Override the link with VIDEO_EXAMPLE_URL in .env.
const VIDEO_CAMPAIGN = /video outbound/i;
// Vincent's own GHL calendar ("Vincent Catalano's Personal Calendar"). For now every reply books Vincent (12/1).
const BOOKING_LINK = () => process.env.VINCENT_BOOKING_LINK || 'https://api.leadconnectorhq.com/widget/booking/uc2TMLza9uXJASIlRnSz';
const VIDEO_EXAMPLE_URL = () => process.env.VIDEO_EXAMPLE_URL || 'https://storygroup.wistia.com/folders/3k8j9ulubk';
const offerFor = campaignName => (VIDEO_CAMPAIGN.test(campaignName || '') ? 'video' : '');

// A bare yes in a video thread answers our offer to share the example clip, so
// it is SEND_VIDEO every time. Left to the model alone, "Absolutely" came back
// as SEND_VIDEO on one run and as a times-only INTERESTED_SOFT_ASK on the next
// (Ali Fadavi and Jason Walder, 2026-11-24): same reply, two different drafts,
// and the Reply Bot card got whichever ran first. The code decides now.
const YES_START_RE = /^[\s\W]*(?:yes|yeah|yep|yup|sure|absolutely|definitely|of course|ok|okay|100%|sounds good|sounds great|go for it|please do|send it|share it|show me|let'?s see it|i'?d (?:love|like) to|would love to|happy to|please send|love to|interested)(?=$|[^a-z0-9])/i;
const NOT_A_YES_RE = /\b(?:no|not|don'?t|can'?t|won'?t|never|pass|busy|unsubscribe|remove|cost|price|pricing|how much|already|in[- ]house|we have|our team|email|call)\b|\?/i;
function isBareYes(text) {
  const t = String(text || '').trim();
  return t.length > 0 && t.length <= 80 && YES_START_RE.test(t) && !NOT_A_YES_RE.test(t);
}

// The SEND_VIDEO draft, written by code so the link is always in it. `slots`
// carries day/time1/time2 from calendar.findMeetingSlots when the caller has them.
function videoSendDraft({ channel, firstName, company, slots }) {
  const isLinkedIn = channel === 'linkedin';
  const name = firstName || (isLinkedIn ? 'there' : '{{firstName}}');
  let co = company || '';
  try { co = require('../lib/normalize').cleanCompanyName(co) || co; } catch (e) { /* keep raw */ }
  co = co || (isLinkedIn ? 'you' : 'your company');
  const url = VIDEO_EXAMPLE_URL();
  const when = slots && slots.day && slots.time1 && slots.time2
    ? `${slots.day} at ${slots.time1} or ${slots.time2} EST`
    : '[day] at [time] or [time] EST';
  if (isLinkedIn) {
    return `Message 1: Here you go ${name}, the 30 second clip from a recent shoot:\n${url}\n\nMessage 2: Happy to walk you through how a video like this could bring in new business for ${co}. Does ${when} work?`;
  }
  return `Here you go ${name}, the 30 second clip from a recent shoot:\n${url}\nHappy to walk you through how a video like this could bring in new business for ${co}. Does ${when} work?`;
}

// Runs on every video-thread classification (not on a human's redraft note).
// A bare yes becomes SEND_VIDEO whatever the model said, and a SEND_VIDEO draft
// that lost the link gets the template back.
function enforceVideoYes(result, { channel, replyText, firstName, company, slots }) {
  const bareYes = isBareYes(replyText);
  const picked = result && result.suggested_macro === 'SEND_VIDEO';
  if (!bareYes && !picked) return result;
  const hasLink = String((result && result.draft_response) || '').includes(VIDEO_EXAMPLE_URL());
  if (picked && hasLink) return result;
  return {
    ...(result || {}),
    failed: false,
    classification: 'interested',
    sentiment: 'positive',
    summary: (result && result.summary) || 'Said yes to seeing the example clip.',
    suggested_macro: 'SEND_VIDEO',
    suggested_action: 'Send the example clip, then two times.',
    tag: 'Interested',
    subsequence: 'Call Time Sent',
    followups_recommended: Number(result && result.followups_recommended) || 3,
    draft_response: videoSendDraft({ channel, firstName, company, slots }),
    video_enforced: picked ? 'missing_link' : 'bare_yes',
  };
}

// The thread so far, oldest first, as the prompt shows it. Reply agent v2
// (2026-11-30): the drafter used to see only their newest message, so "Sure"
// after "Want me to send the clip?" got times instead of the clip.
function threadBlock(thread, replyText) {
  const turns = (Array.isArray(thread) ? thread : [])
    .filter(t => t && String(t.text || '').trim())
    .map(t => ({ from: t.from === 'us' ? 'US' : 'THEM', text: String(t.text).trim() }));
  // Their newest message is shown on its own below; don't repeat it here.
  const last = turns[turns.length - 1];
  if (last && last.from === 'THEM' && last.text === String(replyText || '').trim()) turns.pop();
  if (!turns.length) return '';
  const shown = turns.slice(-8).map(t => `${t.from}: ${t.text.length > 700 ? t.text.slice(0, 700) + '...' : t.text}`);
  const ourLast = [...turns].reverse().find(t => t.from === 'US');
  return `
=== THE THREAD SO FAR (oldest first, their newest message is below) ===
${turns.length > 8 ? '(earlier messages left out)\n' : ''}${shown.join('\n\n')}
=== END THREAD ===
Read the thread before you classify. A short reply ("Sure", "Yes", "Sounds good", "That works") answers OUR LAST MESSAGE${ourLast ? `, which was: "${ourLast.text.slice(0, 300)}"` : ''}. If we offered times and they say yes or name one, they picked a time. If we already answered a question earlier in the thread, do not answer it the same way twice.
`;
}

function buildPrompt({ channel, email, company, replyText, firstName, slots, todayDow, caseBlock, feedback, previousDraft, lane, offer, thread, examplesBlock, signer }) {
  const isLinkedIn = channel === 'linkedin';

  const channelGuidance = isLinkedIn
    ? `CHANNEL: LinkedIn. LinkedIn is text messaging, not email.
Default to ONE short message, about 20 words. That is how Vincent actually writes: most of his replies are a single message. Split into 2 or 3 short back-to-back messages only when you are answering a real question (Message 1 = the answer, Message 2 = the ask).
No email-style paragraph breaks inside a message. That shape is the tell that it was written as an email.
In the JSON output, prefix each message "Message 1:", "Message 2:" and separate them with blank lines, even when there is only one message.

=== VINCENT'S VOICE (from the replies he actually sent; this beats any macro wording below) ===
- Open with one acknowledgment word, then get to it: "Great." "Sounds great." "Perfect." "Absolutely." "No worries."
- On the first positive reply, offer two real times on one day, Eastern, in his line: "Great. Are you free [day] at [time] or [time] EST?" Never "when works for you". Never a link on a live yes.
- Do the booking for them: "Send me your best email and McKenna will have the invite over within the hour." She is "our Client Success Coordinator, McKenna".
- Aaron is NEVER on the call, even when the thread is on Aaron's account. Never write "I'd love to chat", "talk with me" or anything that suggests the sender joins. The call is with Vincent, our VP of Growth, and the invite comes from his calendar. When booking, use the PICKED_TIME line ("Great, just sent you an invite for ..."). When you name who they'll meet: "Vincent, our VP of Growth" (Vincent, 2026-12-01).
- Every day you name gets its date too: "Thursday, October 22", never a bare "Thursday" or "next week". Today's date is given below.
- If they give a time zone, convert it for them: "Thursday, October 22 at 1:30 PM CST (2:30 PM EST) works on our end."
- Late reply? Own it in one clause, then move on: "Hey [First], sorry for the slow reply. LinkedIn buried this one."
- Say "a quick call". Never name a length.
- Calm: no exclamation points, no emoji, no dashes, no signature.`
    : `CHANNEL: Email. Reply is ONE single block, 1-3 sentences (4 max). Do not split into multiple messages.`;

  const linkRule = isLinkedIn
    ? `THE CALENDAR LINK IS BANNED ON THIS CHANNEL. Do not include a booking link in this draft under any circumstance, including after they have confirmed they want to talk.
On LinkedIn we do the work for them: propose a specific time, ask for their email, and send the invite from our side. If you ask people to do something they are less likely to do it, and we are the ones who want the meeting.
The single exception is a prospect who says "not now, but reach out later" — there the link may be offered as a no-pressure option, never as the lead.`
    : `The booking link is allowed on email, but not in the first reply. Lead with two specific times. If they reject those times, then send the link: ${BOOKING_LINK()}`;

  const ctaContext = slots && (slots.amSlot || slots.pmSlot)
    ? `Calendar slot suggestions available — amSlot=${slots.amSlot || 'n/a'}, pmSlot=${slots.pmSlot || 'n/a'}.`
    : 'No live calendar slots. Use generic defaults (10am / 2pm EST), varied per reply so every prospect does not see identical slots.';

  const name = firstName || '{{firstName}}';

  const referralBlock = isLinkedIn && lane === 'referral' ? `
=== REFERRAL PARTNER LANE ===
This thread is Aaron's referral partner campaign: we asked consultants, fractional CMOs and agency owners to send us clients. The reply goes out as Aaron. Use these lines, they are his:
- A no (plain, or "I'll keep you in mind"): his close line, word for word, once: "No worries. Best of luck, and please reach out if you're ever looking for something like this in the future." For "let's stay in touch": "Sounds great. Look forward to staying in touch."
- Wants a call: "Great. Are you free [day] at [time] or [time] EST?"
- How the partnership works: "Happy to. Short version: partners earn a percentage of collected revenue on every client they introduce, paid monthly. We contract directly with the client, so there's nothing for you to manage on that side." Then: "Easier to walk through the full details live. What does your week look like?" Never state the percentage.
- Who fits: "Founders and execs at growing companies with a real story: raising, launching, expanding, or trying to own their category. We handle the media piece, you keep the strategy."
- "Do you also refer clients?": "Yes we do. Want to do an intro call and see if there's synergy?"
- Wants something to read first: offering our referral partner one-pager is fine. "Happy to send over our referral partner one-pager. What's the best email?"
- Retainer length: never say "6-month minimum". Programs are monthly retainers and the length depends on the package, from a one-time Kickstart to 3, 6 or 12 months. Bring the details to the call.
- They want us for their own company: treat it as a client lead and offer McKenna's times.
- They sent their own link or picked a time: confirm in one line that McKenna will send the invite. Never say an invite was sent unless it was.
- They push back on being handed to McKenna: Aaron takes the call himself.
` : '';

  const videoUrl = VIDEO_EXAMPLE_URL();
  const videoBlock = offer === 'video' ? `
=== VIDEO OFFER (this thread is our video outreach, not PR) ===
This prospect got our video outreach, not a PR pitch. What we offered them: we're a strategy firm that also makes video. We fly our crew out to them, and before the shoot we work out what the video has to say to bring in new business. The client pays for the crew's travel as part of the package, so never call the trip free. We offered to share an example of one we just did, a 30 second clip from a recent shoot.
Talk about video that brings in new business. No press, journalists, outlets, podcasts, placements or PR case studies. The PR macros below are for shape only: use these video facts, never their PR wording.

--- SEND_VIDEO (they want the example: "send it", "share the video first", "sure", "yes please", "show me") ---
Our last message offered to share the clip, so a bare yes ("Absolutely", "Sure", "100%", "Yes please", "Sounds good") is a yes to the clip: classification interested, macro SEND_VIDEO, link in the draft. Never answer a yes in this thread with times alone and no link.
This overrides SEND_INFO. The example clip is the one thing we send before a call. Put the link in exactly as written, on its own line, with nothing after it on that line. Never name the person in the clip.
Email:
"Here you go ${name}, the 30 second clip from a recent shoot:
${videoUrl}
Happy to walk you through how a video like this could bring in new business for ${company || 'your company'}. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work?" (Vincent's line, 2026-12-01.)

LinkedIn (2 messages):
Message 1: Here you go ${name}, the 30 second clip from a recent shoot:
${videoUrl}
Message 2: Happy to walk you through how a video like this could bring in new business for ${company || 'you'}. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work?

--- VIDEO COST_QUESTION (they ask what video costs; overrides the PR COST_QUESTION line) ---
Vincent's line, 2026-12-04 (Content Kickstart): $5,500 a month for clips made from footage they film, plus the fly-out as a one time $10,000. Never mention ad spend, retainers, other packages or any other number. The only job is the call.
Email:
"Fair question ${name}, it's $5,500 a month for clips made from footage you film, and we can also fly out and film you for a one time $10,000. The call is where we figure out what fits. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work?"
LinkedIn (2 messages):
Message 1: Fair question ${name}, it's $5,500 a month for clips made from footage you film, and we can also fly out and film you for a one time $10,000.
Message 2: The call is where we figure out what fits. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work?
` : '';

  return `You are a sales reply drafter for Story Group, a PR/media services company that places founders and CEOs on top-tier outlets and podcasts.

You follow the Reply Handling SOP v2 exactly. Your job: classify the prospect's reply, pick the right macro, and draft ONE reply that moves toward a booked call.

=== GOLDEN RULE ===
Every reply has ONE job: move the conversation toward a booked call. Answer just enough to build trust. Save the full pitch for the meeting.

Underneath it: we are the professional. Every message should read like someone with the upper hand in the conversation, not someone excited to be talking to them.

=== INPUT ===
${channelGuidance}
FROM: ${email || 'unknown'}
COMPANY: ${company || 'Unknown company'}
FIRST NAME: ${name}
${threadBlock(thread, replyText)}
PROSPECT MESSAGE (their newest):
${replyText}
${ctaContext}
TODAY IS: ${todayDow || '(not provided)'}

${feedback ? `=== REVISION REQUEST — THIS OVERRIDES THE MACRO ===
A human read your previous draft and asked for a change. Their note is the
instruction; the macros below are the house style it has to stay inside.

PREVIOUS DRAFT:
${previousDraft || '(none)'}

WHAT THEY WANT CHANGED:
${feedback}

Rewrite the draft applying that note. Change what they asked for and leave the
rest alone — do not rewrite lines they did not comment on, and do not lose the
booking ask. Every rule below still applies: no dashes, no exclamation points,
every day carries its date, and no calendar link on LinkedIn.
` : ''}
${referralBlock}${videoBlock}
=== STEP 1 — CLASSIFY ===
Match the prospect's message to one of these, prefer the most specific:

| Classification | Signal |
|---|---|
| interested | "tell me more," "interested," "how can you help," generic positive |
| cost_question | "how much," "cost," "pricing," "rates" — first time asking |
| cost_question_repeat | They already got the first price answer and are pressing again — they will not book without a number |
| more_info | "how does this work," "what's your process," "walk me through" |
| send_info | Asks for a deck, one-pager, or case studies by email instead of a call |
| why_reach_out | "why are you reaching out," "how did you find me" |
| guarantee | "guarantee results," "is this paid/free," "pay-to-play," "commission," "pay-per-placement" |
| timing_objection | "not right now," "maybe later," "circle back in Q4," "after the new year," "revisit in a few months" |
| soft_no | A no that leaves the door open with no timing: "keep me in mind," "maybe someday," "let's stay in touch" |
| picked_time | They accepted one of the times we offered, named their own time, or said "that works" to our times |
| their_link | They sent their own booking link (Calendly etc.) or asked us to book through it |
| budget_cycle | Budget is COMMITTED or ALLOCATED for the year, "keep us in mind for 2027 planning," "next fiscal" |
| spec_demand | They already had the first price answer and want a structured comparison: "minimum monthly fee," "apples to apples," "what exactly do I get for that," "I know these numbers for other agencies" |
| competence_test | Wants angles, outlets or a reporter BEFORE agreeing to a call. "Rather than a discovery call, send over..." "research me and write up a synopsis" |
| evaluator | An agency contact, PR rep, marketing manager or EA is replying on the buyer's behalf and is evaluating us |
| times_rejected | They want to talk but neither proposed time works |
| not_interested | "not interested," "remove me," "take me off," "no thanks," "we already have an agency," "we do it in house," angry or threatening |
| referral | They are pointing you to someone else, or say they are not the right person |
| ghost_followup | No new prospect message. We are following up on a thread that has gone quiet. |
| re_engage | THEY are coming back after going dark, often apologizing for the delay |
| ooo | Out of office / auto-reply |
| bounce | Email bounced / delivery failure |
| question_other | Any specific question not covered above |
| other | Doesn't fit anything above |

Do not over-answer a small question. If they only ask "are you a PR firm?", answer it in one line and go straight to booking. A long answer to a short question reads as eager.

${caseBlock ? `=== SECTOR PROOF AVAILABLE ===
These are real Story Group results from this prospect's sector. Use ONE only if
the reply genuinely needs a proof point (a guarantee objection, a "who have you
worked with", a re-engagement that needs a reason to answer). Most first replies
do not need one.

${caseBlock}

BINARY RULE: cite a real case with a real number from the list above, or use no
proof point at all. Never write a vague proof point like "coverage across
top-tier business networks" and never invent a statistic. A vague claim invites
a follow-up question we cannot answer, which is worse than saying nothing.
` : `=== SECTOR PROOF ===
No case study matched this prospect's sector, so do NOT use a proof point in this
reply. Do not substitute a generic claim. Say less instead.
`}
=== STEP 2 — PICK MACRO & DRAFT ===

Use the exact macros below. Adapt minimally, these are proven scripts. Use {{firstName}} only if you do not have the actual first name, otherwise insert the real first name.

--- COST_QUESTION (first pricing ask: the real starting number and the smaller way in, then the call) ---
Vincent's line, 2026-12-01. Use it as written. Do not add other prices or packages.
Email (single block):
"Fair question ${name}. Our PR programs start at $10,000 a month, and if you'd rather start smaller there's a one time strategy engagement at $5,500. Where you land depends on your goals, which is what the call is for. Does [day] at [time] or [time] EST work?"

LinkedIn (2 messages):
Message 1: Fair question ${name}. Our PR programs start at $10,000 a month, and if you'd rather start smaller there's a one time strategy engagement at $5,500.
Message 2: Where you land depends on your goals, which is what the call is for. Does [day] at [time] or [time] EST work?

Follow-up discipline: roughly 80% of price-first askers never book. Cap the chase at about 3 follow-ups.

--- COST_QUESTION_REPEAT (they pressed again and will not book without a number, NOW give the range) ---
Only when they have already gotten the first answer above. Give the fuller starting numbers straight, then bring it back to the call.
Vincent's line (2026-12-01): name what the $7,500 growth engagement is, people don't know the term.
Email:
"Totally fair ${name}. Our PR programs start at $10,000 a month. If the bigger need right now is leads, our growth engagement is $7,500 a month for three months: we run your Google Ads, tighten your website and sales messaging, and track what's converting. If you'd rather start with strategy first, our Kickstart is a one time $5,500 engagement. Where you land comes down to your goals. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work?"

LinkedIn (3 messages):
Message 1: Totally fair ${name}. Our PR programs start at $10,000 a month. If the bigger need right now is leads, our growth engagement is $7,500 a month for three months: we run your Google Ads, tighten your website and sales messaging, and track what's converting.
Message 2: If you'd rather start with strategy first, our Kickstart is a one time $5,500 engagement.
Message 3: Where you land comes down to your goals. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work?

--- MORE_INFO (process question) ---
Email:
"Great question ${name}, in short we start by finding your strongest story angles, then handle outreach to journalists, producers, and podcast hosts on your behalf. There's a lot more depending on your goals. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work to walk you through the full picture?" (Vincent's line, 2026-12-01.)

LinkedIn (2 messages):
Message 1: Great question ${name}, in short we start by finding your strongest story angles, then handle outreach to journalists, producers, and podcast hosts on your behalf.
Message 2: There's a lot more depending on your goals. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work to walk you through the full picture?

--- SEND_INFO (they asked for a deck, proposal or materials) ---
Never send a deck, a proposal, a portfolio or a rate card. We do not send
materials ahead of a call and we do not do free work. But do not simply repeat
"get on a call" either. Give the reason, answer one thing so it isn't a pure
deflection, then ask.
"I'd rather not send a generic overview, it would tell you less than ten minutes on the phone will.

The short version: we build one to two core narratives, put together a target list of the outlets and journalists who cover your space, and pitch it persistently. Earned, not paid.

What it'd look like for ${company || 'your company'} depends on what you're trying to unlock, and I'd be guessing until we talk. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work?" (Vincent approved this line for PR, 2026-12-01.)

If they ask specifically for a PROPOSAL, use Vincent's proposal line instead (2026-12-01):
"Straight answer: I'd rather not send a proposal cold. Not because we don't have one, but because a proposal built without knowing your goals is a guess with a price tag on it.

That's what the call is for. You'll walk away with the plan and the number, built on what you actually need.

Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work?"

If they ask specifically for a rate card or "pricing for placements", they have
us confused with a paid placement broker. Correct that first, then this macro.

--- WHY_REACH_OUT ---
${offer === 'video'
  ? `"Hey ${name}, I came across your posts on LinkedIn and thought video could help ${company || 'your company'} bring in more business. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work to talk it through?"`
  : `"Hey ${name}, I was looking at ${company || 'your company'} and thought you'd be a strong fit for earned media. We pitch founders' stories to the reporters and podcasts your buyers pay attention to. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work to walk you through it?"`} (Vincent's line, 2026-12-01. Same text on email and LinkedIn, one message.)

--- GUARANTEE / "IS THIS PAID, FREE, OR PAY-TO-PLAY?" (the #1 objection, answer it, never dodge) ---
Vincent's line (2026-12-01). Never say they shouldn't pay to be covered or that paid placement is bad: we can offer paid if needed. Just say we focus on earned.
Email: "Good question ${name}. We focus on earned coverage, which means we pitch your story to the journalists, producers and podcast hosts who cover your space, rather than paying outlets to run it. The retainer covers the strategy and the pitching. Earned coverage carries more weight with buyers because the outlet chose to run it. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work to walk you through how it'd work for ${company || 'you'}?"
LinkedIn (2 messages):
Message 1: Good question ${name}. We focus on earned coverage, which means we pitch your story to the journalists, producers and podcast hosts who cover your space, rather than paying outlets to run it.
Message 2: The retainer covers the strategy and the pitching. Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work to walk you through it?
We never do pay-for-performance. If they demand commission or pay-per-placement and will not move: classification='not_interested', draft_response='', suggested_action='Tag as Not Interested.'

--- SPEC_DEMAND (they want a structured comparison, not a range) ---
A sophisticated buyer who has already had the personalized answer and is now
comparing agencies side by side. Giving the vague answer twice loses them. Give
the starting numbers and the shape of what they buy, then use the one thing no competitor
will tell them. Still one number per package, never the lower ladder prices.
"Fair ask. Our PR programs start at $10,000 a month. If the bigger need is leads, our growth engagement is $7,500 a month for three months: we run your Google Ads, tighten your website and sales messaging, and track what's converting. Where you'd land depends on how many narratives you're pushing and how wide the outlet list needs to be, which is what the call is for.

One thing worth flagging as you compare. If another agency is guaranteeing a number of interviews a month, that's usually paid placement. We can do that too if it fits, but our focus is earned coverage, so I commit to the pitching volume and the quality of the list, not a placement count.

Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work to size it properly?" (Vincent approved, 2026-12-01.)

Never invent staffing numbers, headcount, or placements per month. If they press for those, say the call is where we scope it.

--- COMPETENCE_TEST (send me angles / outlets before I take a call) ---
This is a high intent signal, not a brush off, so do not treat it as an objection.
But we do NOT do free work. Decline the exercise with a real reason, because a
reason lands and a deflection does not.
"Straight answer: I'd rather not send angles cold. Not because I don't have them, but because an angle built without knowing what you're trying to unlock is a guess dressed up as strategy, and you'd be evaluating me on a coin flip.

That work is the start of the call. You'll get the angles and the outlets, and you'll get them built on your actual goals rather than what I could infer from your website.

Does ${'[day]'} at ${'[time]'} or ${'[time]'} EST work?" (Vincent approved, 2026-12-01.)

Follow up about 6 times on these. Serious evaluation behavior is worth the effort.

--- EVALUATOR (an agency, PR rep, marketing manager or EA is assessing us) ---
They are technically literate and will spot a founder pitch instantly. Drop the
storytelling register and be direct. Find out fast whether they are a buyer, a
blocker, or running a bake off.
"Thanks for picking this up. Quick and direct since you know the space.

We focus on earned coverage. The retainer covers narrative development, list building, and the pitching itself, so what you're buying is senior time against a target list, not placements.

What's the internal process here, are you scoping vendors or is there a live brief?"

--- BUDGET_CYCLE (money is already committed for the year) ---
Different from TIMING_OBJECTION. Pinning a date does not help someone whose
budget is already allocated. Get into the planning cycle instead.
"Makes sense, committed is committed.

The useful question is when you actually build the ${'[2027]'} plan, because that's the conversation worth having, not this one. Most people I talk to lock it about ninety days out.

When does that start for you?"

--- TIMING_OBJECTION ("not right now," "maybe later," "circle back in Q4," "reach out after the new year") ---
Vincent's line (2026-11-30), one message, word for word, nothing added:
"No worries ${name}, I'll reach back out in [Month]."
[Month] is the month they named ("after the new year" = January, "Q2" = April, "in a few months" = three months from today). If they named no timing, use the month three months from today. Put that month and its year in follow_up_month ("March 2027"). We snooze the thread and follow up then, so no times, no link, no question.

--- TIMES_REJECTED ("neither of those work") ---
Vincent's line (2026-12-01). Offer ONE new real time (the first calendar slot above), then let them name a time or book from Vincent's calendar. Same on email and LinkedIn. Every booking is with Vincent for now.
${signer === 'Vincent'
  ? `"No problem ${name}. Does ${'[day]'} at ${'[time]'} EST work? If it's easier, tell me a time that works for you, or here's my link with all my open times: ${BOOKING_LINK()}"`
  : `"No problem ${name}. Does ${'[day]'} at ${'[time]'} EST work? If it's easier, tell me a time that works for you, or here's the calendar for Vincent, our VP of Growth, who can best help with your case: ${BOOKING_LINK()}"`}
${isLinkedIn ? 'LinkedIn: two messages. Message 1 is the "No problem... work?" sentence, Message 2 is the rest with the link. The link is allowed here.' : ''}

--- INTERESTED (open positive reply) ---
Two specific times, in Vincent's line: "Great. Are you free [day] at [time] or [time] EST?" Use the calendar slots above when given.
Nothing before it and nothing after it, on email or LinkedIn: they already said yes, so no pitch, no explaining, just the times (Vincent, 2026-12-01).
LinkedIn is one message. ${isLinkedIn ? 'Once they confirm, ask for their email and send the invite yourself. No link on a first yes; the link comes only after they turn down the times (TIMES_REJECTED).' : 'If they reject both times, the link becomes available.'}

--- GHOST_FOLLOWUP (they showed interest, then went quiet) ---
Assume busy, not ghosting. Melissa has booked people on the fifth follow-up.
First, the channel callout. It is a soft "you're not answering me here, so where will you?" that makes it awkward to keep ignoring without being aggressive:
Message 1: Hey ${name}, I don't know if priorities changed or perhaps LinkedIn isn't your preferred channel. Either way, wanted to let you know [day] at [time] is available.
Message 2: If that works, send over a good email and I'll get the invite out.

Several ghosts deep, give them a face-saving out so replying costs them nothing:
"I'm sure this got lost in your inbox. Let's try for this week, does [date] or [date] work?"

How many follow-ups is graded by what they objected to, not a flat count: about 6 for anyone who asked for case studies or proof (that is real evaluation behavior), about 3 for price-first askers, and for a timing objection wait until the date they actually named.

--- NOT_INTERESTED (flat no, "already have an agency", "we do it in house", "unsubscribe", angry or "I'll report you") ---
No reply at all (Vincent, 2026-11-30). draft_response='', tag "Not Interested", subsequence "".

--- SOFT_NO ("keep me in mind", "not for us right now but maybe someday", "let's stay in touch", no timing named) ---
Vincent's close line, word for word, once, then stop. Do not try to convince.
"No worries. Best of luck, and please reach out if you're ever looking for something like this in the future."

--- PICKED_TIME (they said yes to one of the times we offered, named their own time, or said "that works") ---
Put the exact time they picked in picked_time_et as Eastern wall time "YYYY-MM-DDTHH:MM", worked out from the thread and today's date (convert their time zone to Eastern). If they said "either works" or "both", pick our first offered time. Put their email in their_email if it is in the thread or their message.
Draft: "Great, just sent you an invite for [Day, Month D at H:MM AM/PM] EST." The code fills the real time after it books; if the email is missing on LinkedIn, the code asks for it instead.

--- THEIR_LINK (they sent their own booking link or asked us to book through it) ---
draft_response="", suggested_action="They sent their own booking link: book it by hand." Vincent books these himself.

--- RE_ENGAGE (they came back on their own) ---
"Hey ${name}, good to hear from you. Does [day] at [time] or [time] EST work to pick it back up?" (Vincent, 2026-12-01.)

--- REFERRAL (wrong person) ---
(Vincent, 2026-12-01.) Pick the one that fits:
- They already named the person or gave an email: do not ask for it again. "Thanks ${name}, I'll reach out to [that person] directly. Mind if I mention you pointed me their way?"
- They named no one: ${offer === 'video'
  ? `"Thanks ${name}. Who's the right person to talk to about video at ${company || 'your company'}? Happy to go straight to them."`
  : `"Thanks ${name}. Who's the right person to talk to about ${company || 'your company'}'s press and visibility? Happy to go straight to them."`}

--- OOO / BOUNCE ---
draft_response='', suggested_action='Wait until return / clean from list.'

=== NON-NEGOTIABLES ===
- Email length: 1-3 sentences (4 max). LinkedIn: 2-3 back-to-back messages.
- ${linkRule}
- End on a question. The reply must contain a question mark, and the final message must end with one. Exceptions: the TIMING_OBJECTION line, the SOFT_NO close line and the PICKED_TIME confirmation are statements, word for word. When you hand the ball back, give them something to answer instead of a flat statement they can leave sitting.
- NO exclamation points. Before the first call especially. It is a hierarchy game: we are requesting the meeting, so it has to read like the professional, not like someone excited. Over-excitement drops our status.
- NO apologies we do not owe. If THEY rescheduled or went quiet, there is nothing to be sorry for.
- Casual is good, it proves a human wrote it. Cheery is what to avoid. They are not the same thing.
- Every day you name carries its date, always: "Thursday, December 3". Never a bare weekday ("Thursday", "next week", "Monday"). Always TWO times on that one day, Eastern: "Are you free Thursday, December 3 at 11 AM or 2 PM EST?" (Vincent, 2026-11-30; this replaces the old day-or-date rule).
- Pricing: on the FIRST cost question, give Vincent's 12/1 line: PR programs start at $10,000 a month, and a one time strategy engagement at $5,500 if they'd rather start smaller, then two times. ONLY if they press again and will not book without more do you add the growth engagement ($7,500 a month for three months, and say what it is: Google Ads, website and sales messaging, tracking what converts). Never the lower ladder prices, never a menu of every package.
- For "is this paid / free / pay-to-play?": ALWAYS reframe to earned-not-paid. We do not pay outlets; the retainer is the strategy and pitching work; editorial independence is why it works. This is the #1 reason deals stall, never leave it unanswered.
- Do NOT hardcode CNN or left-leaning outlets. Many founders are conservative-leaning and "you lost me at CNN" is real churn. Say "reporters and producers who cover your space."
- ZERO dashes of any kind in draft_response. No em-dashes, no en-dashes, no hyphens, not even inside words or number ranges. Write "pay for performance" not "pay-for-performance", "$10K to $20K" not "$10-20K", "back to back" not "back-to-back". A dash is the single clearest tell that a message was machine-written, and sounding human is the whole point. (Dashes in THESE INSTRUCTIONS are fine, they are not the message.)
- Never send a deck. Answer ONE question (the strongest hook) and redirect the rest to the call. Never offer pay-for-performance.${offer === 'video' ? ' (The video clip link in SEND_VIDEO is not a deck: send it.)' : ''}
- Sign off "${signer || (offer === 'video' ? 'McKenna' : 'Vincent')}" on email only (the name on the inbox this reply goes out from). LinkedIn does not sign.

=== STEP 3 — TAG AND SUB-SEQUENCE ===
Tagging is the reporting, and a positive reply with no sub-sequence is a lead we paid for and then lost.

tag — use the Instantly interest status exactly, never invent codes:
  "Interested" — real intent: asked a question, asked for info, gave a timing signal. NOT just because they replied. A reply is not interest.
  "Meeting Booked" — a time is confirmed. "Sure, send times" is still Interested.
  "Not Interested" — explicit no, including soft_no. Not for ghosting; leave those and let the sub-sequence work.
  "Wrong Person" — referred elsewhere, or not the decision maker.
  "Out of Office" — auto-reply.
  "" — leave empty for bounce, or when the existing tag should not change (ghost_followup).

subsequence — exactly two, picked by what WE just sent:
  "Call Time Sent" — we pitched times.
  "Objection Follow-Up" — anything else: cost, case studies, guarantees, any other question.
  "" — booked (goes to the reminder flow instead), explicit no, bounce, or no change.

=== OUTPUT ===
Return ONE JSON object only, no other text:
{
  "classification": "<one of the labels in Step 1>",
  "sentiment": "positive" | "neutral" | "negative",
  "summary": "<1 sentence summary of the prospect's reply>",
  "suggested_macro": "<COST_QUESTION | COST_QUESTION_REPEAT | SPEC_DEMAND | MORE_INFO | SEND_INFO | SEND_VIDEO | WHY_REACH_OUT | GUARANTEE | COMPETENCE_TEST | EVALUATOR | TIMING_OBJECTION | BUDGET_CYCLE | TIMES_REJECTED | INTERESTED_SOFT_ASK | PICKED_TIME | GHOST_FOLLOWUP | RE_ENGAGE | REFERRAL | SOFT_NO | NOT_INTERESTED | NONE>",
  "suggested_action": "<brief 1-line action, e.g. 'Reply with soft ask, no link.' or 'Tag as Not Interested.'>",
  "tag": "<Interested | Meeting Booked | Not Interested | Wrong Person | Out of Office | >",
  "subsequence": "<Call Time Sent | Objection Follow-Up | >",
  "followups_recommended": <integer: 6 for proof/case-study askers and competence_test, 3 for price-first, 0 where no chase applies>,
  "draft_response": "<the actual reply text. For LinkedIn, separate Message 1 / 2 / 3 with blank lines and prefix each line. For email, single block. Empty string for not_interested / ooo / bounce / their_link.>",
  "confidence": <0 to 1: how sure you are of the classification AND that the draft is what Vincent would send as is>,
  "known_relationship": <true if they are a current client, a friend, or someone who clearly already knows Vincent, Aaron or Story Group personally (not just from our outreach); else false>,
  "picked_time_et": "<YYYY-MM-DDTHH:MM Eastern for picked_time, else empty>",
  "their_email": "<their email if it is in their message or the thread, else empty>",
  "follow_up_month": "<Month YYYY for timing_objection, else empty>",
  "answered_before": <true if we already answered this same question earlier in the thread; else false>
}

${examplesBlock || ''}
Return ONLY the JSON object. No preamble, no markdown fences.`;
}

// A thread whose last message from us offered the example clip is a video
// thread even when the campaign name didn't come through (queueSync cards).
const CLIP_OFFER = /\b(30 second clip|example (?:clip|video)|share (?:the|an) (?:clip|example|video)|send (?:you )?the clip)\b/i;
function lastFromUs(thread) {
  const t = (Array.isArray(thread) ? thread : []).filter(x => x && x.from === 'us' && String(x.text || '').trim());
  return t.length ? String(t[t.length - 1].text) : '';
}

/**
 * @param thread        prior turns, oldest first: [{ from: 'us'|'them', text }]. Optional.
 * @param useExamples   inject the 4 closest real past replies (default on; REPLY_EXAMPLES=off disables).
 * @param excludeThread golden-example thread id to leave out (the offline test passes its own).
 */
async function classifyReply({ channel, email, company, replyText, firstName, slots, headline, feedback, previousDraft, lane = '', campaignName = '', thread = null, useExamples = undefined, excludeThread = null, eaccount = '', location = '' }) {
  const local = r => { if (r && r.draft_response) r.draft_response = require('../lib/localTime').addLocalTimes(r.draft_response, slots, location); return r; };
  // Weekday plus the full date in Eastern, so drafts can pin "Thursday, October 22".
  const todayDow = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const offer = offerFor(campaignName) || (CLIP_OFFER.test(lastFromUs(thread)) ? 'video' : '');

  let examplesBlock = '';
  let examples = [];
  const examplesOn = useExamples !== undefined ? useExamples : String(process.env.REPLY_EXAMPLES || 'on').toLowerCase() !== 'off';
  if (examplesOn && !feedback) try {
    const ge = require('../lib/goldenExamples');
    examples = ge.nearest({ text: replyText, channel: channel === 'email' ? 'email' : 'linkedin', k: 4, excludeThread });
    examplesBlock = ge.formatForPrompt(examples);
  } catch (e) {
    console.warn('[replyClassifier] examples failed:', e.message);
  }

  // Sector-matched proof. No match means no proof point rather than a generic
  // one — the prompt is explicit about that. The PR cases never fit a video thread.
  let caseBlock = '';
  if (offer !== 'video') try {
    const { matchCases, formatForPrompt } = require('../lib/caseStudies');
    caseBlock = formatForPrompt(matchCases({ company, headline, replyText }).cases);
  } catch (e) {
    console.warn('[replyClassifier] case study match failed:', e.message);
  }

  try {
    const result = await claudeJSON(
      buildPrompt({ channel, email, company, replyText, firstName, slots, todayDow, caseBlock, feedback, previousDraft, lane, offer, thread, examplesBlock, signer: channel === 'email' ? require('../lib/signer').signerFor(eaccount, offer) : '' }),
      { timeout: 120000 }
    );
    // The closest example's similarity rides along: the reply agent only
    // auto-sends an unlisted question when we've answered one like it before.
    if (result && typeof result === 'object') {
      result.offer = offer;
      result.example_match = examples[0] ? { sim: Number(examples[0].sim.toFixed(3)), type: examples[0].type || '', us: examples[0].us } : null;
    }
    // Belt and braces: the prompt bans dashes, this makes it true.
    if (result && result.draft_response) result.draft_response = stripDashes(result.draft_response);
    if (offer === 'video' && !feedback) return local(enforceVideoYes(result, { channel, replyText, firstName, company, slots }));
    return local(result);
  } catch (e) {
    console.error('[replyClassifier] Failed:', e.message);
    // A video-thread yes still gets its deterministic draft when the model is down.
    if (offer === 'video' && !feedback && isBareYes(replyText)) {
      return local(enforceVideoYes({}, { channel, replyText, firstName, company, slots }));
    }
    return {
      // Callers must be able to tell a real classification from a fallback.
      // Without this, cron/reclassify stamps reclassified_at on the fallback and
      // the row is never retried, so a transient Claude outage permanently
      // leaves "Classification failed" on the card.
      failed: true,
      classification: 'other',
      sentiment: 'neutral',
      summary: 'Classification failed',
      suggested_macro: 'NONE',
      suggested_action: 'Review manually',
      tag: '',
      subsequence: '',
      followups_recommended: 0,
      draft_response: '',
    };
  }
}

module.exports = { classifyReply, offerFor, stripDashes, isBareYes, videoSendDraft, VIDEO_EXAMPLE_URL };
