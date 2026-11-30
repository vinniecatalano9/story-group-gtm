// One-time (11/30/2026): GHL leads came in with sms_consent null because the
// intake read consent only from the Nutshell form note, so every text was
// skipped as "no SMS consent on record". This reads the GHL contact field
// "Assessment SMS Consent" onto each lead and, for leads still in the intro
// track who said yes, puts texts back:
//   - text1 only if Email 1 went out in the last 24 hours (it says "just sent you an email")
//   - text2/text3/text4 whose scheduled day is today or later
//   - if none of those is due within 2 days, text3 as the catch-up text
//     ("I'm sure this got buried. Does {day} at {time} ET work?")
// Leads who said no, DM leads with no field, finished, replied or booked leads are left alone.
// Run on the VPS: node scripts/sms-consent-backfill.js          (dry run, changes nothing)
//                 node scripts/sms-consent-backfill.js --apply
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
require('../services/db'); // initializes Firebase
const admin = require('firebase-admin');
const cadence = require('../services/cadence');
const ghl = require('../services/ghl');
const leadForm = require('../services/leadForm');
const copy = require('../lib/cadenceCopy');
const APPLY = process.argv.includes('--apply');
const toDate = v => (v && v.toDate ? v.toDate() : v ? new Date(v) : null);
const DAY = 864e5;

(async () => {
  const leads = await cadence.listLeads();
  const texts = copy.TRACKS.intro.filter(s => s.channel === 'sms');
  const report = { consent_set: [], texts_restored: [], left: [] };
  for (const lead of leads) {
    if (!lead.ghl_contact_id || lead.sms_consent) continue;
    const contact = await ghl.getContact(lead.ghl_contact_id).catch(() => null);
    const consent = await leadForm.ghlConsentOf(contact).catch(() => null);
    const name = cadence.fullName(lead);
    if (!consent) { report.left.push(`${name}: no consent field`); continue; }
    const patch = { sms_consent: consent, sms_consent_at: null, sms_consent_text: `GHL contact field "${leadForm.GHL_CONSENT_FIELD}": ${consent} (backfill 11/30)`, sheet_dirty: true };
    report.consent_set.push(`${name}: ${consent}`);
    const restore = [];
    if (consent === 'yes' && lead.running && lead.track === 'intro' && lead.phone) {
      const done = lead.steps_done || {};
      const skippedForConsent = s => done[s.id] && done[s.id].status === 'skipped' && /no SMS consent on record/.test(done[s.id].reason || '');
      const email1At = toDate(lead.email1_sent_at || lead.first_touch_at);
      const day1 = lead.day1 ? new Date(`${lead.day1}T12:00:00Z`) : (email1At || new Date());
      const today = new Date(); today.setUTCHours(12, 0, 0, 0);
      const when = s => new Date(day1.getTime() + ((s.day || 1) - 1) * DAY);
      for (const s of texts) {
        if (!skippedForConsent(s) || s.onlyWithoutEmail) continue;
        if (s.id === 'text1') { if (email1At && Date.now() - email1At < DAY) restore.push(s.id); continue; }
        if (when(s) >= today) restore.push(s.id);
      }
      const soon = restore.some(id => { const s = texts.find(t => t.id === id); return id === 'text1' || when(s) - today <= 2 * DAY; });
      if (!soon && skippedForConsent(texts.find(t => t.id === 'text3')) && !restore.includes('text3')) restore.push('text3');
      for (const id of restore) patch[`steps_done.${id}`] = admin.firestore.FieldValue.delete();
      if (restore.length) report.texts_restored.push(`${name} (${lead.phone}, day1 ${lead.day1 || '?'}): ${restore.join(', ')}`);
    }
    if (APPLY) {
      await cadence.saveLead(lead.email, patch);
      await admin.firestore().collection('ad_leads').doc(lead.email).update({
        timeline: admin.firestore.FieldValue.arrayUnion({ at: new Date(), kind: 'note', text: `SMS consent from GHL: ${consent}${restore.length ? `; texts back on: ${restore.join(', ')}` : ''}` }),
      }).catch(e => console.warn('timeline', lead.email, e.message));
      if (restore.length) await cadence.refreshNext(lead.email);
    }
  }
  console.log(APPLY ? 'APPLIED' : 'DRY RUN (nothing changed)');
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
