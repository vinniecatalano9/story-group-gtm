// Load Michelle's handed-over GHL leads (12/4) into the cadence backlog queue.
// Nothing sends: leads land with state 'backlog', running false. The queue is
// off until cadence_meta/backlog.enabled is set (services/cadenceBacklog.js).
//
// Input: JSON list of { email, first_name, last_name, phone, ghl_opp_id,
// ghl_contact_id, created, source } (emails already Clearout valid on 12/4).
// Run on the VPS:  node scripts/michelle-backlog-load.js leads.json [--dry]
require('dotenv').config();
const fs = require('fs');
const { db } = require('../services/db');
const { toE164 } = require('../services/ringcentral');
const { tzForPhone } = require('../lib/areaCodes');

const [file, flag] = process.argv.slice(2);
const dry = flag === '--dry';
const rows = JSON.parse(fs.readFileSync(file, 'utf8'));

(async () => {
  const col = db.collection('ad_leads');
  const out = { created: 0, reset: 0, skipped: [] };
  for (const r of rows) {
    const email = String(r.email || '').trim().toLowerCase();
    const ref = col.doc(email);
    const snap = await ref.get();
    const cur = snap.exists ? snap.data() : null;
    if (cur && (cur.running || cur.email1_sent_at || ['opted_out', 'booked_other', 'meeting'].includes(cur.state))) {
      out.skipped.push(`${email}: ${cur.running ? 'running' : cur.email1_sent_at ? 'Email 1 already sent' : cur.state}`);
      continue;
    }
    const phone = toE164(r.phone) || null;
    const dm = /social dm/i.test(r.source || '');
    const fields = {
      email, first_name: r.first_name || '', last_name: r.last_name || '',
      phone_raw: r.phone || '', phone, tz: tzForPhone(phone),
      source: `Michelle backlog (${r.source || 'GHL'})`, rep: 'Vincent',
      ghl_opp_id: r.ghl_opp_id, ghl_contact_id: r.ghl_contact_id,
      state: 'backlog', running: false, track: null, opener: 'sg',
      backlog_rank: new Date(r.created).getTime(), backlog_added_at: new Date(),
      // Social DM leads never gave text consent: email only (Vincent, 12/4).
      email_only: dm || !phone,
      email_check: { status: 'valid', at: new Date(), via: 'Clearout 12/4 (backlog load)' },
      steps_done: {}, pending_approval: null, pending_approved: false, offer: null, thread: null, blocked_reason: null,
      updated_at: new Date(),
    };
    if (dry) { console.log(cur ? 'reset ' : 'create', email, fields.tz, fields.email_only ? 'email only' : ''); continue; }
    if (cur) { await ref.update(fields); out.reset++; }
    else {
      await ref.set({ ...fields, role: '', frustration: '', company: '', notes: '', sheet_row: null, text_only: false, hold_reason: '',
        timeline: [{ type: 'note', text: 'Added to the backlog queue (Michelle lead, 12/4)', at: new Date() }],
        seen_email_ids: [], seen_sms_ids: [], sheet_dirty: false, created_at: new Date() });
      out.created++;
    }
  }
  console.log(JSON.stringify(out, null, 1));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
