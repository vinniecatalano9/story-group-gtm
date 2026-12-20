// Scorecard → Nutshell. Nutshell can take minutes across several calls, so the
// scorecard starts a job and polls it instead of holding one request open.
// Also the Business Audit and Pre-Onboarding Checklist notes (GHL only, 12/20). Mounted at /api/crm.
// CRM_DRY_RUN=1: those two look the contact up, write nothing, and return the note they would write.
const express = require('express');
const crypto = require('crypto');
const nutshell = require('../services/nutshell');
const ghl = require('../services/ghl');
// CRM_PROVIDER_SCORECARD (or CRM_PROVIDER) = ghl sends to Go High Level instead; same job shape either way.
const crm = () => (ghl.on('scorecard') ? ghl : nutshell);
const crmName = () => (ghl.on('scorecard') ? 'Go High Level' : 'Nutshell');

const router = express.Router();
const jobs = new Map();  // id -> { status, step, result, error, at }
const JOB_TTL_MS = 60 * 60 * 1000;

// The scorecard is a public page; only accept writes from where it's hosted.
const ALLOWED = /^(https:\/\/story-group-gtm\.(web\.app|firebaseapp\.com)|http:\/\/localhost(:\d+)?)$/;
router.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && !ALLOWED.test(origin)) return res.status(403).json({ error: 'Origin not allowed' });
  next();
});

router.post('/scorecard', (req, res) => {
  const b = req.body || {};
  if (!crm().isConfigured()) return res.status(503).json({ error: `${crmName()} is not connected on the server yet` });
  if (!b.note || !(b.name || b.email || b.company)) return res.status(400).json({ error: 'Need a name, email, or company, plus notes' });

  const id = crypto.randomUUID();
  const job = { status: 'running', step: 'Starting', at: Date.now() };
  jobs.set(id, job);
  const name = crmName();
  crm().pushScorecard({
    name: String(b.name || '').slice(0, 120),
    email: String(b.email || '').slice(0, 200),
    title: String(b.title || '').slice(0, 120),
    company: String(b.company || '').slice(0, 200),
    website: String(b.website || '').slice(0, 200),
    source: String(b.source || ''),
    repEmail: String(b.repEmail || ''),
    packageLine: String(b.packageLine || '').slice(0, 200),
    note: String(b.note).slice(0, 20000),
    leadId: b.leadId || null,
    contactId: b.contactId || null,
    accountId: b.accountId || null,
  }, step => { job.step = step; })
    .then(result => { Object.assign(job, { status: 'done', step: 'Done', result: { crm: 'nutshell', crmName: name, url: result.leadId ? `https://app.nutshell.com/lead/${result.leadId}` : null, ...result } }); })
    .catch(e => {
      console.error(`[${name}] scorecard push failed:`, e.message);
      Object.assign(job, { status: 'error', error: /timeout|504|aborted/i.test(e.message) ? `${name} is responding slowly or is down. Try again in a few minutes.` : e.message });
    });

  // Forget old jobs.
  for (const [k, j] of jobs) if (Date.now() - j.at > JOB_TTL_MS) jobs.delete(k);
  res.status(202).json({ jobId: id });
});

// Which CRM the scorecard sends to, so the page can label its button. ?area=audit or onboarding
// says whether that GHL-only area is on (crm 'off' when it isn't).
router.get('/provider', (req, res) => {
  const area = ['audit', 'onboarding'].includes(req.query.area) ? req.query.area : null;
  if (area) return res.json({ area, crm: ghl.on(area) ? 'ghl' : 'off', name: 'Go High Level' });
  res.json({ crm: ghl.on('scorecard') ? 'ghl' : 'nutshell', name: crmName() });
});

router.get('/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Unknown job (the server may have restarted). Send again.' });
  res.json(job);
});

const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// ── Business Audit (internal page, filled in with the client on the onboarding call) ──
// CRM_PROVIDER_AUDIT (or CRM_PROVIDER) = ghl turns it on. A note on the client's existing contact,
// matched by the pasted GHL contact link, else by email: never a new contact or opportunity.
// Same job + poll shape as /scorecard, so the page reuses that send flow.
const SCORE_OK = v => v === 'na' || (Number.isInteger(v) && v >= 1 && v <= 5);
router.post('/business-audit', (req, res) => {
  const b = req.body || {};
  if (!ghl.on('audit')) return res.status(503).json({ error: 'Sending is off on the server (CRM_PROVIDER_AUDIT is not ghl yet). Use Copy CRM note and paste it on their contact.' });
  if (!b.note) return res.status(400).json({ error: 'Nothing to send' });
  if (!b.email && !b.contactId) return res.status(400).json({ error: 'Add the client email or their GHL contact link' });
  if (!b.repEmail) return res.status(400).json({ error: 'Pick the assigned strategist' });
  if (!Array.isArray(b.scores) || !b.scores.length || !b.scores.every(SCORE_OK)) return res.status(400).json({ error: 'Every area needs a score or N/A before sending' });

  const id = crypto.randomUUID();
  const job = { status: 'running', step: 'Starting', at: Date.now() };
  jobs.set(id, job);
  ghl.noteOnContact({
    contactId: str(b.contactId, 60) || null,
    email: str(b.email, 200),
    note: str(b.note, 50000),
    userId: ghl.USERS[str(b.repEmail, 200).toLowerCase()] || null,
    tags: [ghl.TAGS.audit],
  }, step => { job.step = step; })
    .then(result => { Object.assign(job, { status: 'done', step: 'Done', result: { crm: 'ghl', crmName: 'Go High Level', created: [], ...result } }); })
    .catch(e => {
      console.error('[Go High Level] business audit note failed:', e.message);
      Object.assign(job, { status: 'error', error: e.code === 'NO_CONTACT' ? `${e.message}. Check the email or paste their GHL contact link in section 1.`
        : /timeout|504|aborted/i.test(e.message) ? 'Go High Level is responding slowly or is down. Try again in a few minutes.' : e.message });
    });
  for (const [k, j] of jobs) if (Date.now() - j.at > JOB_TTL_MS) jobs.delete(k);
  res.status(202).json({ jobId: id });
});

// ── Pre-Onboarding Checklist (client-facing page, sent when a deal closes) ──
// CRM_PROVIDER_ONBOARDING (or CRM_PROVIDER) = ghl turns it on. The client's note goes on their existing
// contact, matched by email only: no new contact. Clients see plain answers, never CRM ids or links.
const PASSWORD_RE = /\b(password|passwd|passcode|pwd|pw)\s*(:|=|\bis\b)\s*\S/i;
const tries = new Map();
function limited(ip) {
  const now = Date.now();
  const list = (tries.get(ip) || []).filter(t => now - t < 10 * 6e4);
  list.push(now);
  tries.set(ip, list);
  if (tries.size > 5000) for (const [k, v] of tries) if (now - v[v.length - 1] > 10 * 6e4) tries.delete(k);
  return list.length > 10;
}
router.post('/onboarding', async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true });  // honeypot: bots fill every field
  const ip = String(req.get('x-forwarded-for') || req.ip || '').split(',')[0].trim();
  if (limited(ip)) return res.status(429).json({ error: 'Too many tries. Please wait a few minutes and send again.' });
  if (!ghl.on('onboarding')) return res.status(503).json({ error: "We couldn't send this right now.", code: 'OFF' });
  const email = str(b.email, 200).toLowerCase(), name = str(b.name, 120), company = str(b.company, 200), summary = str(b.summary, 30000);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (!summary) return res.status(400).json({ error: 'Nothing to send yet.' });
  if (PASSWORD_RE.test(summary)) return res.status(400).json({ error: 'It looks like a password is in one of your notes. Please remove it and invite us as a user instead.', code: 'PASSWORD' });
  const day = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' });
  const note = [`PRE-ONBOARDING CHECKLIST · sent by the client from the web form · ${day}`, `From: ${name || '(no name)'} <${email}>${company ? ` · ${company}` : ''}`, '', summary].join('\n');
  try {
    const r = await ghl.noteOnContact({ email, note, tags: [ghl.TAGS.onboarding] });
    res.json(r.dryRun ? { ok: true, dryRun: true, wouldWrite: r.wouldWrite, matchedBy: r.matchedBy } : { ok: true });
  } catch (e) {
    if (e.code === 'NO_CONTACT') return res.status(404).json({ error: 'No match for that email.', code: 'NO_MATCH' });
    console.error('[Go High Level] onboarding note failed:', e.message);
    res.status(502).json({ error: "We couldn't send this right now.", code: 'CRM' });
  }
});

module.exports = router;
