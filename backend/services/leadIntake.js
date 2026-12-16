// services/leadIntake.js — "New Lead" emails start the ad lead cadence on their own (Vincent, 10/22).
//
// Runs every minute on its own cron (cadence.runIntake, under the cadence's
// lock). Every "New Lead" email from the form (lc.becomeimpossibletoignore.com)
// in vincent@storygroup.io whose Nutshell lead is Vincent's (round robin,
// 10/23; see "Nutshell owner") becomes a row in the ad leads sheet
// (Channel ad/form, Lead Status complete, Assigned Rep Vincent; Notes never
// written), then is imported, Clearout-checked and tagged, and its Email 1
// card (or the intro text for a texts-only lead) is queued right then.
//
// Each email is handled once: lead_intake/{sha1 of Message-ID} is claimed
// before anything is written. A lead already in the sheet (any rep's row) or
// in the cadence, by email or phone, isn't added again. Emails from before
// the first run (cadence_meta/lead_intake.since) are never processed.
// No email and no textable phone: a Telegram ping, nothing added.

const crypto = require('crypto');

const INTAKE_LOOKBACK_MS = 30 * 6e4; // first run also takes the last 30 minutes
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const TEST_EMAIL = /@(storygroup\.io|example\.(com|net|org))$|\.(test|invalid|example)$/i;

function db() { return require('./db').db; }
// Message-IDs this process already handled: IMAP skips their bodies, Firestore isn't asked again.
const handled = new Set();
const intakeCol = () => db().collection('lead_intake');
const metaDoc = () => db().collection('cadence_meta').doc('lead_intake');
const idFor = mid => crypto.createHash('sha1').update(String(mid)).digest('hex');
const toDate = v => (v ? (v.toDate ? v.toDate() : new Date(v)) : null);

// ── Parsing ──────────────────────────────────────────────────────────────────

/** "Key: value" lines, keys lowercased; the first non-empty value wins. */
function formFields(body) {
  const out = {};
  for (const line of String(body || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z][\w '’?/()-]{0,80}?)\s*:[ \t]*(.*?)\s*$/);
    if (!m) continue;
    const k = m[1].toLowerCase();
    if (!out[k]) out[k] = m[2].replace(/[<>"]/g, '').trim();
  }
  return out;
}

function get(f, ...res) {
  for (const re of res) {
    const k = Object.keys(f).find(key => re.test(key) && f[key]);
    if (k) return f[k];
  }
  return '';
}

/** One New Lead email -> the lead's fields. Same email/name rules as the old Apps Script. */
function parseLeadEmail(msg) {
  const { toE164 } = require('./ringcentral');
  const body = String(msg.body || '');
  const f = formFields(body);
  const email = ((body.match(/E-?mail(?: Address)?:[^\n@]*?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/i) || [])[1] || '').toLowerCase();
  const first = get(f, /^first name$/, /^first$/);
  const last = get(f, /^last name$/, /^last$/);
  const full = get(f, /^full name$/) || [first, last].filter(Boolean).join(' ') || get(f, /^name$/);
  const phoneRaw = get(f, /phone/, /mobile/, /\bcell\b/);
  return {
    full_name: full,
    first_name: first || full.split(/\s+/)[0] || '',
    last_name: last || full.split(/\s+/).slice(1).join(' '),
    email: EMAIL_RE.test(email) ? email : '',
    phone_raw: phoneRaw,
    phone: toE164(phoneRaw),
    role: get(f, /role/, /describes/, /^title$/, /position/),
    frustration: get(f, /frustrat/, /challenge/, /struggl/),
    company: get(f, /company/, /business/, /organi[sz]ation/),
    ad: /becomeimpossibletoignore/i.test(msg.from || ''),
  };
}

// A public form: never let a value become a sheet formula.
const cell = v => (/^[=+\-@]/.test(String(v || '')) ? `'${v}` : String(v || ''));

/** The A:H cells for the new row. `rep` goes in Assigned Rep (H). */
function rowCells(p, rep = process.env.AD_LEADS_REP || 'Vincent') {
  return [
    cell(p.full_name),
    p.phone ? p.phone.replace(/^\+/, '') : cell(p.phone_raw), // digits, like the rows already there
    p.email,
    cell(p.role), cell(p.frustration),
    'ad/form', 'complete', rep,
  ];
}

// "Dr. Michelle  Brown" -> "Michelle": the sheet's Assigned Rep holds first names (Vincent, McKenna).
const repName = owner => String(owner || '').replace(/^\s*(dr|mr|mrs|ms|miss)\.?\s+/i, '').trim().split(/\s+/)[0] || 'Other rep';
const isMine = rep => String(rep || '').toLowerCase().includes(String(process.env.AD_LEADS_REP || 'Vincent').toLowerCase());

// ── Deciding ─────────────────────────────────────────────────────────────────

/** Everything already in the sheet (every rep's rows) and the cadence, for dedupe. */
async function known() {
  const { toE164 } = require('./ringcentral');
  const { rows, header } = await require('./adLeadsSheet').readRows();
  const repCol = header.findIndex(h => /assigned|rep\b/i.test(String(h)));
  const sheet = rows.map(r => ({ where: `sheet row ${r.row}${repCol >= 0 && r.raw[repCol] ? ` (${r.raw[repCol]})` : ''}`, rep: repCol >= 0 ? String(r.raw[repCol] || '').trim() : '', email: String(r.raw[2] || '').trim().toLowerCase(), phone: toE164(r.raw[1]) }));
  const leads = (await require('./cadence').listLeads()).map(l => ({ where: `the cadence (${l.state})`, rep: l.rep || '', email: EMAIL_RE.test(l.email) ? l.email : '', phone: l.phone || null }));
  return [...sheet, ...leads];
}

/**
 * What to do with one parsed email: { action: 'add' | 'skip' | 'no_channel' | 'duplicate', why }.
 * Email OR phone matching a known lead counts as the same person: a resubmit
 * with a new email must not start a second cadence on the same phone, and a
 * teammate's lead is never touched.
 */
function decide(p, seen) {
  if (p.email && TEST_EMAIL.test(p.email)) return { action: 'skip', why: 'Story Group or test address' };
  if (/^test\b/i.test(p.full_name)) return { action: 'skip', why: 'test submission (name starts with TEST)' };
  if (!p.email && !p.phone) return { action: 'no_channel', why: 'no email and no textable phone' };
  const hit = seen.find(k => (p.email && k.email === p.email) || (p.phone && k.phone === p.phone));
  if (hit) return { action: 'duplicate', why: `already in ${hit.where}${p.email && hit.email === p.email ? '' : ' (same phone)'}`, other_rep: !!hit.rep && !isMine(hit.rep) };
  return { action: 'add', cells: rowCells(p) };
}

async function fetchEmails(since, { skipHandled = true } = {}) {
  const day = new Date(since.getTime() - 864e5).toISOString().slice(0, 10); // IMAP SINCE is a date
  // The dry run reads every email: with the skip it would miss the ones this process already handled.
  const r = await require('./cadence').gmailInbox({ op: 'new_leads', since: day, skip: skipHandled ? [...handled] : [] });
  if (!r.ok) throw new Error(`IMAP: ${r.error}`);
  return r.messages.filter(m => m.message_id).sort((a, b) => new Date(a.date) - new Date(b.date));
}

// ── Nutshell owner ───────────────────────────────────────────────────────────
// Nutshell round-robins new leads to the Sales Team (10/23). The form makes
// the Nutshell lead seconds before its New Lead email lands, so the intake
// looks that lead up and only works Vincent's: someone else's gets a sheet
// row with their name in Assigned Rep and nothing else (no Telegram, 10/23). With no owner yet it checks again every minute; after
// OWNER_WAIT_MS it falls back to the old rule (Vincent's), and says so.

const OWNER_WAIT_MS = 15 * 6e4;
const FORM_WAIT_MS = 4 * 6e4; // Annette's form note, seconds after the lead
const ME = () => Number(process.env.NUTSHELL_USER_ID || 3); // Vincent
const KICKSTART_STAGESET = 5; // Kickstart / Diagnostic Pipeline
// Only the form's own emails are leads. Nutshell's "New Lead–1199" notices
// (a Stripe invoice deal, 10/23) and anything else with the subject aren't.
const isFormEmail = m => new RegExp(process.env.AD_FORM_SENDER || 'becomeimpossibletoignore\\.com', 'i').test(m.from || '');
const norm = v => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const firstName = n => String(n || '').trim().split(/\s+/)[0];

/** { status: 'mine' | 'theirs' | 'unassigned' | 'unknown', lead_id, owner } for a form lead. */
// CRM_PROVIDER_INTAKE=ghl (11/9): the owner comes from the person's Go High
// Level contact and opportunities, found by email or phone (no name matching).
// lead_id is then the GHL opportunity id (a string), stored as ghl_opp_id.
const onGhl = () => require('./ghl').on('intake');
const crmName = () => (onGhl() ? 'Go High Level' : 'Nutshell');
/** The id fields to store for an owner lookup's lead: ghl_* on GHL, nutshell_lead_id on Nutshell. */
const crmIds = owner => (!owner || !owner.lead_id ? {} : typeof owner.lead_id === 'string'
  ? { ghl_opp_id: owner.lead_id, ...(owner.contact_id ? { ghl_contact_id: owner.contact_id } : {}) }
  : { nutshell_lead_id: owner.lead_id });

/**
 * A form lead with no email and no phone at all never becomes a cadence lead,
 * so its GHL opportunity (Vincent's only) closes as Unqualified here (Vincent,
 * 12/13). Returns a line for the Telegram message, or '' when nothing was done.
 */
async function closeNoContactOpp(owner) {
  if (!onGhl() || !owner || owner.status !== 'mine' || typeof owner.lead_id !== 'string') return '';
  const ghl = require('./ghl');
  const { NO_CONTACT } = require('./cadence');
  try {
    const r = await ghl.closeOpp(owner.lead_id, 'abandoned', { role: 'unqualified', reason: NO_CONTACT });
    if (!r.changed) return `Go High Level: already ${r.status}, left as is.`;
    if (owner.contact_id) await ghl.addNote(owner.contact_id, `Unqualified: ${NO_CONTACT} (no email and no phone on the form).`, ghl.ME()).catch(e => console.warn('[intake] GHL note:', e.message));
    return `Closed as Unqualified in Go High Level (${NO_CONTACT}).`;
  } catch (e) {
    console.warn('[intake] GHL unqualified close failed:', e.message);
    return `Couldn't close it in Go High Level (${e.message}): ${ghl.oppUrl(owner.lead_id)}`;
  }
}

async function nutshellOwner(p, at) {
  if (onGhl()) return require('./ghl').ownerOf({ email: p.email, phone: p.phone });
  const nutshell = require('./nutshell');
  if (!nutshell.isConfigured()) return { status: 'unknown', why: 'Nutshell not set up' };
  const t = new Date(at || Date.now()).getTime();
  const recent = (await nutshell.call('findLeads', { query: { status: 0 }, orderBy: 'createdTime', orderDirection: 'DESC', limit: 40, stubResponses: false }) || [])
    .filter(l => Math.abs(new Date(l.createdTime) - t) < OWNER_WAIT_MS);
  const name = norm(p.full_name);
  let hits = name ? recent.filter(l => norm(l.description).includes(name) || (l.contacts || []).some(c => norm(c.name) === name)) : [];
  // No name match: check the contacts' email and phone on leads made within 3 minutes.
  if (!hits.length) {
    for (const l of recent.filter(x => Math.abs(new Date(x.createdTime) - t) < 3 * 6e4)) {
      for (const c of (l.contacts || []).slice(0, 2)) {
        const k = await contactKeys(c.id).catch(() => ({}));
        if ((p.email && k.email === p.email) || (p.phone && k.phone === p.phone)) { hits.push(l); break; }
      }
    }
  }
  if (hits.length !== 1) return { status: 'unknown', why: hits.length ? `${hits.length} Nutshell leads match` : 'no Nutshell lead found' };
  const l = hits[0], a = l.assignee;
  if (!a || a.entityType !== 'Users') return { status: 'unassigned', lead_id: l.id, why: 'not assigned yet' };
  return { status: a.id === ME() ? 'mine' : 'theirs', lead_id: l.id, owner: a.name };
}

/** A Nutshell contact's primary email and E.164 phone. */
async function contactKeys(contactId) {
  const c = await require('./nutshell').call('getContact', { contactId });
  const email = String((c.email && (c.email['--primary'] || Object.values(c.email)[0])) || '').toLowerCase();
  const ph = c.phone && (c.phone['--primary'] || Object.values(c.phone)[0]);
  return { name: c.name || '', email: EMAIL_RE.test(email) ? email : '', phone: (ph && ph.E164) || null, phone_raw: (ph && ph.numberFormatted) || '' };
}

// ── The run ──────────────────────────────────────────────────────────────────

async function run() {
  const cadence = require('./cadence');
  const { esc, ping } = cadence;
  const meta = await metaDoc().get();
  let since = meta.exists ? toDate(meta.data().since) : null;
  if (!since) {
    since = new Date(Date.now() - INTAKE_LOOKBACK_MS);
    await metaDoc().set({ since, started_at: new Date() });
  }
  // IMAP looks back one day past the newer of the cutoff and yesterday: cheap every minute.
  const msgs = (await fetchEmails(new Date(Math.max(since, Date.now() - 864e5)))).filter(m => !m.date || new Date(m.date) >= since);
  const out = { checked: msgs.length, added: [], skipped: [] };
  let seen = null;
  for (const m of msgs) {
    if (handled.has(m.message_id)) continue;
    if (!isFormEmail(m)) { handled.add(m.message_id); continue; }
    const p = parseLeadEmail(m);
    seen = seen || (await known());
    const d = decide(p, seen);
    let owner = null, form = null;
    if (d.action === 'add') {
      owner = await nutshellOwner(p, m.date).catch(e => ({ status: 'unknown', why: `${crmName()}: ${e.message}` }));
      // No owner yet: leave it unclaimed and look again next minute.
      if ((owner.status === 'unknown' || owner.status === 'unassigned') && Date.now() - new Date(m.date || 0) < OWNER_WAIT_MS) continue;
      // The form note (budget, consent, ad) lands seconds after the lead: wait for it a few minutes.
      if (owner.lead_id) {
        form = await require('./leadForm').fromNutshell(owner.lead_id).catch(e => ({ found: false, error: e.message }));
        if (!form.has_note && Date.now() - new Date(m.date || 0) < FORM_WAIT_MS) continue;
      }
    }
    const ref = intakeCol().doc(idFor(m.message_id));
    // Claim it first so a crash after the sheet write can never add the row twice.
    try { await ref.create({ message_id: m.message_id, date: m.date, status: 'claimed', at: new Date() }); } catch { handled.add(m.message_id); continue; }
    handled.add(m.message_id);
    const who = esc(p.full_name || p.email || p.phone_raw || '(no name)');
    if (owner && owner.status === 'theirs') {
      const r = await addOtherRow(p, d, ref, { out, seen, owner, form });
      if (r === 'retry') { handled.delete(m.message_id); break; }
      continue;
    }
    const r = await addLead(p, d, ref, { out, seen, who, owner, form, source: 'New Lead email', at: m.date });
    if (r === 'retry') { handled.delete(m.message_id); break; }
  }
  await nutshellAssigned(out).catch(e => { out.nutshell_error = e.message; });
  return out;
}

// ── Odd names (Vincent, 10/25) ───────────────────────────────────────────────
// A form name like "Eyes Right" isn't a first name to greet. One quick model
// call per new lead (haiku: a yes/no, no need for a bigger model) sets
// name_odd, and every greeting becomes "Hello," (cadenceCopy.nameInDoubt).
// The dashboard's greeting name still wins. If the check fails, the name stays.

async function oddName(p) {
  const clean = s => String(s || '').replace(/[^\p{L}\p{N} .,'&@+-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  const first = clean(p.first_name);
  if (!first) return null;
  const prompt = `A sales lead typed this into a web form's name field: "${clean(p.full_name) || first}" (email: "${clean(p.email)}").
We would greet them "Hey ${first},". Is "${first}" plausibly a real person's first name? Any language or culture counts, and so do nicknames.
Answer false for a business or brand name, an ordinary word, a placeholder, or junk.
Reply with JSON only: {"first_name_ok": true or false, "why": "under 10 words"}`;
  try {
    const r = await require('./claude').claudeJSON(prompt, { model: 'haiku', maxTokens: 100, timeout: 60000 });
    return r && r.first_name_ok === false ? String(r.why || 'not a first name').slice(0, 120) : null;
  } catch (e) {
    console.warn(`[intake] name check failed, keeping "${first}": ${e.message}`);
    return null;
  }
}

/**
 * Another rep's lead (Nutshell owner isn't Vincent; 10/23): a sheet row with
 * their first name in Assigned Rep, the form answers, and the email's Clearout
 * result in Notes (every lead email gets verified, theirs too), and nothing else.
 * No Telegram, no cadence, no Nutshell notes, and the row is never written
 * again (writeBack, fillBlank and appendNote only touch Vincent's rows).
 * decide() already dropped anyone on the sheet or in the cadence.
 */
async function addOtherRow(p, d, ref, { out, seen, owner, form }) {
  const leadForm = require('./leadForm');
  const patch = leadForm.leadPatch(form);
  if (patch.form) {
    const cells = leadForm.sheetCells(patch);
    p = { ...p, company: p.company || patch.form.company, role: p.role || cells.role, frustration: p.frustration || cells.frustration };
  }
  const rep = repName(owner.owner);
  let notes = '';
  if (p.email) {
    const day = new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'numeric', day: 'numeric' });
    const c = await require('./clearout').verifyEmail(p.email).catch(e => ({ error: e.message }));
    // Plain words for the rep: they don't know what Clearout is (Vincent, 10/24).
    const word = { valid: 'valid', invalid: 'invalid', catch_all: 'may not be real (catch-all)', unknown: 'could not be confirmed' };
    notes = cell(c.error ? `Email not checked (${day})` : `Email ${word[c.status] || c.status.replace(/_/g, ' ')}${c.desc && c.status !== 'valid' ? `: ${c.desc.toLowerCase()}` : ''} (checked ${day})`);
    if (c.error) console.warn(`[intake] Clearout for ${p.email}: ${c.error}`);
  }
  let row;
  try {
    row = await require('./adLeadsSheet').appendLead(rowCells(p, rep), { notes });
  } catch (e) {
    await ref.delete().catch(() => {});
    out.error = `sheet append failed, retrying next run: ${e.message}`;
    return 'retry';
  }
  seen.push({ where: `sheet row ${row} (${rep})`, rep, email: p.email, phone: p.phone });
  await ref.update({ status: 'other_rep_row', owner: owner.owner, nutshell_lead_id: null, ...crmIds(owner), sheet_row: row, parsed: p, notes });
  out.skipped.push(`${p.email || p.phone}: ${rep}'s lead, sheet row ${row} only`);
  return 'added';
}

/**
 * Sheet row, import, tag and first card for one lead that's Vincent's.
 * `d` is decide()'s answer; skips and duplicates get their ping here too.
 * Returns 'retry' when the sheet was down (the claim is released).
 */
/** True when the person's GHL contact carries an assessment tag (GHL's nurture is on them). */
const ASSESSMENT_TAG = /^(assessment:|nurture:assessment|src-website-assessment)/i;
async function isGhlAssessment(p, owner) {
  try {
    const ghl = require('./ghl');
    const id = (owner && owner.contact_id) || ((await ghl.findContact({ email: p.email, phone: p.phone })) || {}).id;
    const c = id ? await ghl.getContact(id) : null;
    return !!(c && (c.tags || []).some(t => ASSESSMENT_TAG.test(t)));
  } catch (e) {
    console.warn('[intake] assessment tag check failed:', e.message);
    return false;
  }
}

async function addLead(p, d, ref, { out, seen, who, owner, form, source, at }) {
  const cadence = require('./cadence');
  const { esc, ping } = cadence;
  const leadForm = require('./leadForm');
  // Nutshell's form answers fill what the New Lead email lacks (sheet D/E, company).
  const patch = leadForm.leadPatch(form);
  if (patch.form) {
    const cells = leadForm.sheetCells(patch);
    p = { ...p, company: p.company || patch.form.company, role: p.role || cells.role, frustration: p.frustration || cells.frustration };
    if (d.action === 'add') d = { ...d, cells: rowCells(p) };
  }
  // GHL's own assessment nurture (3 emails + a text over 7 days) already works
  // assessment leads, so the cadence stays off them (Vincent, 11/18: no double sends).
  // The source names it too: at a minute old, the tag may not be on yet (12/15).
  if (d.action === 'add' && onGhl() && (/assessment/i.test(source) || await isGhlAssessment(p, owner))) {
    d = { action: 'assessment', why: "assessment lead: GHL's 7-day assessment nurture handles it" };
    await ping(`📝 Assessment lead <b>${who}</b> (${esc(source)}). GHL's assessment nurture is emailing them, so no cadence and no cards. Call them if you want a personal touch.\n${[p.email, p.phone].filter(Boolean).map(esc).join(' · ')}`);
  }
  if (d.action !== 'add') {
    await ref.update({ status: d.action, why: d.why, parsed: p });
    out.skipped.push(`${p.email || p.phone || p.full_name}: ${d.why}`);
    if (d.action === 'no_channel') {
      const found = Object.entries({ name: p.full_name, email: p.email, phone: p.phone_raw, role: p.role, frustration: p.frustration }).filter(([, v]) => v).map(([k, v]) => `${k}: ${esc(v)}`).join('\n') || '(nothing)';
      const closed = await closeNoContactOpp(owner);
      await ping(`⚠️ ${esc(source)} (${esc(at ? new Date(at).toLocaleString('en-US', { timeZone: 'America/Chicago' }) : '')} CT) has no email and no textable phone, so nothing was added.${closed ? `\n${esc(closed)}` : ''}\n\n${found}`);
    } else if (d.action === 'duplicate' && !d.other_rep) { // another rep's lead resubmitted: no Telegram (10/23)
      await ping(`🔁 ${esc(source)} for <b>${who}</b>: ${esc(d.why)}. Nothing added, no new cadence.`);
    }
    return 'skipped';
  }
  let row;
  try {
    row = await require('./adLeadsSheet').appendLead(d.cells);
  } catch (e) {
    // Sheet down: release the claim and try again next run.
    await ref.delete().catch(() => {});
    out.error = `sheet append failed, retrying next run: ${e.message}`; // cron/cadence.js logs it
    return 'retry';
  }
  seen.push({ where: `sheet row ${row} (Vincent)`, email: p.email, phone: p.phone });
  await ref.update({ status: 'appended', sheet_row: row, parsed: p, nutshell_lead_id: null, ...crmIds(owner) });
  try {
    await cadence.importLeads([{ sheet_row: row, email: p.email, first_name: cap(p.first_name), last_name: p.last_name, phone: p.phone || p.phone_raw, role: p.role, frustration: p.frustration, company: p.company, source, rep: process.env.AD_LEADS_REP || 'Vincent', notes: '', ...crmIds(owner) }]);
    const key = p.email || `phone:${p.phone}`;
    if (patch.form) await cadence.saveLead(key, patch);
    // What they filled out. Email 1 opens with their challenge, so a form lead gets three looks (12/16).
    await require('./callList').loadAnswers({ email: key, ghl_contact_id: owner && owner.contact_id }, { tries: require('../lib/cadenceCopy').openerKey({ source }) === 'web' ? 1 : 3 });
    const odd = await oddName(p);
    if (odd) await cadence.saveLead(key, { name_odd: true, name_odd_why: odd });
    await cadence.startLead(key);
    const lead = await cadence.getLead(key);
    const c = lead.email_check;
    out.added.push(key);
    const whose = !owner ? '' : owner.status === 'mine' ? `\n${crmName()}: assigned to you.` : `\n${crmName()}: ${esc(owner.why || 'no owner')} after 15 min, so I treated it as yours. Skip the card if it isn't.`;
    const v = leadForm.view(lead);
    const details = patch.form ? `\n${[v.timeline && `Timeline: ${v.timeline}`, `Budget: ${v.budget || 'not given'}`, lead.phone && `SMS consent: ${v.consent}`].filter(Boolean).map(esc).join(' · ')}` : '';
    const filled = require('./callList').filledOut(lead);
    const told = filled.length ? `\n\n<b>What they filled out</b>\n${filled.map(([a, b]) => `${esc(a)}: ${esc(b)}`).join('\n')}\n` : `\nNo form details in ${crmName()}.`;
    await require('./callList').announce(lead, `🆕 New ad lead <b>${who}</b> (${esc(source)}) is in sheet row ${row} and the cadence started.${told}\n${[p.email, p.phone].filter(Boolean).map(esc).join(' · ')}${details}${c ? `\nClearout: ${esc(c.status)}` : ''}${whose}${odd ? `\nGreeting: "Hello," (name check: ${esc(odd)})` : ''}\nNext: ${esc(lead.next_touch_label || 'see the Ad Leads page')}`);
    // First card now, not on the next tick (speed to lead).
    const q = await cadence.queueDue(key);
    const lag = at ? Math.round((Date.now() - new Date(at)) / 1000) : null;
    await ref.update({ status: 'started', lead: key, queued: q.queued, blocked: q.blocked, card_at: new Date(), seconds_from_email: lag });
    if (q.queued.length) console.log(`[intake] ${key}: ${q.queued.join(', ')} queued ${lag}s after the ${source}`);
  } catch (e) {
    await ref.update({ status: 'start_failed', error: e.message });
    out.skipped.push(`${p.email || p.phone}: start failed (${e.message})`);
    if (e.code === 'NO_CHANNEL') {
      // No valid email or phone (Vincent, 12/13): closed as Unqualified on its own, so FYI, not NEEDS YOU.
      const contact = [p.email, p.phone || p.phone_raw].filter(Boolean).map(esc).join(' · ');
      await ping(`❌ New ad lead <b>${who}</b> (sheet row ${row}) has no valid email or phone${e.why ? ` (${esc(e.why)})` : ''}, so no cadence.${e.why ? ` Closing it as Unqualified in ${crmName()}.` : ''}${contact ? `\n${contact}` : ''}`);
    } else {
      await cadence.needsYou('start this lead by hand, or ask Claude why it failed', `⚠️ New ad lead <b>${who}</b> is in sheet row ${row}, but the cadence didn't start: ${esc(e.message)}`);
    }
  }
  return 'added';
}

// ── Leads Nutshell assigns to Vincent ────────────────────────────────────────
// Some round-robin leads never send Vincent a New Lead email (the assessment
// form's go to Annette). Every few minutes: open Kickstart pipeline leads
// assigned to Vincent, made after the first check, that no cadence lead is
// linked to. Each one gets NUTSHELL_WAIT_MS for its form email to arrive and
// claim it; after that its Nutshell contact's email and phone go through the
// same steps (dedupe, sheet row, cadence, first card). Once per Nutshell lead.
// An assessment lead has no contact: its email, phone and answers come from
// its note (leadForm.assessmentFrom, 10/25).

const NUTSHELL_WAIT_MS = 20 * 6e4;
const NOTE_GIVE_UP_MS = 6 * 36e5; // no contact and no form note after 6 hours: claim it and flag it
const NUTSHELL_EVERY_MS = 3 * 6e4;
// GHL (Vincent, 12/15: "can we hurry up that 22 minutes"): the 20 minute wait
// was for Nutshell's form email. In GHL the contact already has the email, so a
// lead goes out about a minute after it lands. Only a lead with no email yet
// (a social DM still being answered) gets the full wait, unclaimed, so it isn't
// closed as Unqualified before they've sent it.
const GHL_WAIT_MS = 6e4;
const GHL_NO_EMAIL_WAIT_MS = 20 * 6e4;
const GHL_EVERY_MS = 50 * 1000; // every run of the 1-minute cron
const tooSoon = (createdAt, keys, now = Date.now()) =>
  now - new Date(createdAt) < ((keys && keys.email) ? GHL_WAIT_MS : GHL_NO_EMAIL_WAIT_MS);
let _lastNutshell = 0;
const nutshellMeta = () => db().collection('cadence_meta').doc('nutshell_intake');

/**
 * The Go High Level version of the check below: open opportunities assigned to
 * Vincent in the intake pipelines (GHL_INTAKE_PIPELINES), made after the first
 * check, that no cadence lead is linked to. The contact carries the email and
 * phone (GHL has no contactless leads), so there is no note to wait for.
 */
const ghlMeta = () => db().collection('cadence_meta').doc('ghl_intake');
async function ghlAssigned(out) {
  const ghl = require('./ghl');
  if (Date.now() - _lastNutshell < GHL_EVERY_MS) return;
  _lastNutshell = Date.now();
  const cadence = require('./cadence');
  const { toE164 } = require('./ringcentral');
  const meta = await ghlMeta().get();
  let since = meta.exists ? toDate(meta.data().since) : null;
  if (!since) {
    since = new Date();
    await ghlMeta().set({ since, started_at: new Date() });
  }
  const opps = (await ghl.oppsSince(since, { assignedTo: ghl.ME(), pipelineIds: await ghl.intakePipelineIds() }))
    .filter(o => o.status === 'open' && Date.now() - new Date(o.createdAt) >= GHL_WAIT_MS);
  if (!opps.length) return;
  const all = await cadence.listLeads();
  const linked = new Set(all.map(l => l.ghl_opp_id).filter(Boolean));
  let seen = null;
  for (const o of opps) {
    if (linked.has(o.id)) continue;
    const ref = db().collection('lead_intake').doc(`ghl_${o.id}`);
    if ((await ref.get()).exists) continue;
    const contactId = o.contactId || (o.contact && o.contact.id);
    const contact = contactId ? await ghl.getContact(contactId).catch(() => o.contact) : o.contact;
    const k = ghl.contactKeys(contact);
    if (tooSoon(o.createdAt, k)) continue; // looked at again next minute
    try { await ref.create({ ghl_opp_id: o.id, status: 'claimed', at: new Date() }); } catch { continue; }
    const full = k.name || o.name || '';
    const p = {
      full_name: full, first_name: firstName(full), last_name: full.split(/\s+/).slice(1).join(' '),
      email: k.email, phone_raw: k.phone_raw, phone: toE164(k.phone_raw), role: '', frustration: '', company: (o.contact && o.contact.companyName) || '',
    };
    seen = seen || (await known());
    const d = decide(p, seen);
    const who = cadence.esc(full || `GHL opportunity ${o.id}`);
    const owner = { status: 'mine', lead_id: o.id, contact_id: contactId };
    // Already in the cadence by email or phone: link it so stages land on this opportunity.
    if (d.action === 'duplicate') {
      const hit = all.find(x => (p.email && x.email === p.email) || (p.phone && x.phone === p.phone));
      if (hit && !hit.ghl_opp_id) await cadence.saveLead(hit.email, crmIds(owner));
    }
    const form = await require('./leadForm').fromNutshell(o.id).catch(() => null);
    const r = await addLead(p, d, ref, { out, seen, who, owner, form, source: `Go High Level opportunity assigned to you (${o.source || 'no source'})`, at: o.createdAt });
    if (r === 'retry') { _lastNutshell = 0; break; }
  }
}

async function nutshellAssigned(out) {
  if (onGhl()) return ghlAssigned(out);
  const nutshell = require('./nutshell');
  if (!nutshell.isConfigured() || Date.now() - _lastNutshell < NUTSHELL_EVERY_MS) return;
  _lastNutshell = Date.now();
  const cadence = require('./cadence');
  const leadForm = require('./leadForm');
  const { toE164 } = require('./ringcentral');
  const meta = await nutshellMeta().get();
  let since = meta.exists ? toDate(meta.data().since) : null;
  if (!since) {
    since = new Date();
    await nutshellMeta().set({ since, started_at: new Date() });
  }
  const leads = (await nutshell.call('findLeads', { query: { status: 0, stagesetId: KICKSTART_STAGESET, assignee: [{ entityType: 'Users', id: ME() }] }, orderBy: 'createdTime', orderDirection: 'DESC', limit: 20, stubResponses: false }) || [])
    .filter(l => new Date(l.createdTime) >= since && Date.now() - new Date(l.createdTime) >= NUTSHELL_WAIT_MS);
  if (!leads.length) return;
  const linked = new Set((await cadence.listLeads()).map(l => l.nutshell_lead_id).filter(Boolean));
  let seen = null;
  for (const l of leads) {
    if (linked.has(l.id)) continue;
    const ref = db().collection('lead_intake').doc(`nutshell_${l.id}`);
    if ((await ref.get()).exists) continue;
    const c = (l.contacts || [])[0];
    const k = c ? await contactKeys(c.id) : {};
    // No email or phone on a contact: assessment leads have no contact, just a note (10/25).
    const a = !k.email && !k.phone ? leadForm.assessmentFrom((await nutshell.call('getLead', { leadId: l.id })).notes) : null;
    // The note is the whole lead (11/3): with no contact and no note yet, don't claim it.
    // Look again next run; after NOTE_GIVE_UP_MS claim it anyway so it surfaces as no_channel.
    if (!k.email && !k.phone && !a && Date.now() - new Date(l.createdTime) < NOTE_GIVE_UP_MS) continue;
    try { await ref.create({ nutshell_lead_id: l.id, status: 'claimed', at: new Date() }); } catch { continue; }
    const full = (c && c.name) || (a && a.full_name) || '';
    const p = {
      full_name: full, first_name: firstName(full), last_name: full.split(/\s+/).slice(1).join(' '),
      email: k.email || (a && EMAIL_RE.test(a.email) ? a.email : ''), phone_raw: k.phone_raw || (a && a.phone_raw) || '',
      phone: k.phone || (a ? toE164(a.phone_raw) : null), role: (a && a.role) || '', frustration: (a && a.frustration) || '', company: '',
    };
    seen = seen || (await known());
    const d = decide(p, seen);
    const who = cadence.esc(full || l.description || `Nutshell lead ${l.id}`);
    const source = `Nutshell lead assigned to you (${(l.sources || []).map(s => s.name).join(', ') || 'no source'}${a ? '; details from its note' : ''})`;
    // Already in the cadence by email or phone: link it so stages land on this lead.
    if (d.action === 'duplicate') {
      const hit = (await cadence.listLeads()).find(x => (p.email && x.email === p.email) || (p.phone && x.phone === p.phone));
      if (hit && !hit.nutshell_lead_id) await cadence.saveLead(hit.email, { nutshell_lead_id: l.id });
    }
    const form = await require('./leadForm').fromNutshell(l.id).catch(() => null);
    const r = await addLead(p, d, ref, { out, seen, who, owner: { status: 'mine', lead_id: l.id }, form, source, at: l.createdTime });
    if (r === 'retry') { _lastNutshell = 0; break; }
  }
}

const cap = n => (n && n === n.toLowerCase() ? n.charAt(0).toUpperCase() + n.slice(1) : n);

/**
 * What run() would do with the last `last` New Lead emails, ignoring the
 * go-live cutoff and the processed marks. Writes nothing, sends nothing.
 */
async function dryRun({ last = 8, days = 14, details = true } = {}) {
  const msgs = (await fetchEmails(new Date(Date.now() - days * 864e5), { skipHandled: false })).slice(-last);
  const seen = await known();
  const meta = await metaDoc().get();
  const out = [];
  for (const m of msgs) {
    if (!isFormEmail(m)) { out.push({ date: m.date, from: m.from, action: 'ignore', why: 'not from the form' }); continue; }
    const p = parseLeadEmail(m);
    const d = decide(p, seen);
    const done = await intakeCol().doc(idFor(m.message_id)).get();
    if (d.action === 'add') seen.push({ where: 'an earlier email in this dry run', email: p.email, phone: p.phone });
    let nutshell;
    if (details && d.action === 'add') {
      const leadForm = require('./leadForm');
      const owner = await nutshellOwner(p, m.date).catch(e => ({ status: 'unknown', why: e.message }));
      const form = owner.lead_id ? await leadForm.fromNutshell(owner.lead_id).catch(e => ({ found: false, error: e.message })) : null;
      const patch = leadForm.leadPatch(form);
      const lead = { phone: p.phone, ...patch };
      const view = leadForm.view(lead);
      nutshell = { owner, form: form ? (form.has_note ? 'form note' : form.found ? 'custom fields only' : 'nothing') : 'no Nutshell lead', view,
        texts_with_rule_on: !p.phone ? 'no phone' : leadForm.textBlock(lead, true) ? `off: ${leadForm.textBlock(lead, true)}` : 'on',
        would: owner.status === 'theirs' ? `sheet row only, Assigned Rep ${repName(owner.owner)}, Clearout result in Notes; no Telegram, no cadence` : 'sheet row (Vincent), cadence, Email 1 card',
        sheet_cells: rowCells(patch.form ? { ...p, company: p.company || patch.form.company, ...Object.fromEntries(Object.entries(leadForm.sheetCells(patch)).map(([k, v]) => [k, p[k] || v])) } : p, owner.status === 'theirs' ? repName(owner.owner) : undefined) };
    }
    out.push({ date: m.date, from: m.from, ...d, parsed: p, nutshell, already_processed: done.exists ? done.data().status : null });
  }
  return { since: meta.exists ? toDate(meta.data().since) : 'not started (first run takes the last 30 minutes)', emails: out };
}

module.exports = { run, dryRun, parseLeadEmail, decide, rowCells, formFields, oddName, tooSoon };
