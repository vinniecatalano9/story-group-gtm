// Business Audit and Pre-Onboarding Checklist routes (12/20): notes land on the existing GHL contact
// (pasted link first, else email), get a tag, and never create a contact or an opportunity.
//
//   node scripts/test-business-audit.js                  tests against a fake GHL (no network)
//   node scripts/test-business-audit.js --serve          the CRM routes on :3001 for the two pages, fake GHL
//                                                        (test@example.com is the only contact it knows)
//   GHL_API_KEY=.. GHL_LOCATION_ID=.. node scripts/test-business-audit.js --serve --live
//                                                        real GHL lookups, dry run: every GHL write is blocked
const express = require('express');

const SERVE = process.argv.includes('--serve'), LIVE = process.argv.includes('--live');
if (LIVE && !(process.env.GHL_API_KEY && process.env.GHL_LOCATION_ID)) { console.error('--live needs GHL_API_KEY and GHL_LOCATION_ID'); process.exit(1); }
if (!LIVE) { process.env.GHL_API_KEY = 'test'; process.env.GHL_LOCATION_ID = 'LOC'; }
if (LIVE) process.env.CRM_DRY_RUN = '1';
process.env.CRM_PROVIDER_AUDIT = 'ghl';
process.env.CRM_PROVIDER_ONBOARDING = 'ghl';

const GHL = 'https://services.leadconnectorhq.com';
const realFetch = global.fetch;
const calls = [];
const json = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body), json: async () => body });
function fakeGhl(method, path) {
  if (path === '/contacts/search/duplicate') return null;  // answered below from the query
  if (path === '/contacts/search') return json(200, { contacts: [] });
  if (method === 'GET' && path === '/contacts/PASTED123') return json(200, { contact: { id: 'PASTED123', firstName: 'Pat', lastName: 'Pasted', email: 'pat@example.com' } });
  if (method === 'GET' && /^\/contacts\/[^/]+$/.test(path)) return json(404, { message: 'Contact not found' });
  if (method === 'POST' && /^\/contacts\/[^/]+\/notes$/.test(path)) return json(200, { note: { id: 'N1' } });
  if (method === 'POST' && /^\/contacts\/[^/]+\/tags$/.test(path)) return json(200, { tags: ['x'] });
  return json(404, { message: `unmocked ${method} ${path}` });
}
global.fetch = async (url, opts = {}) => {
  if (!String(url).startsWith(GHL)) return realFetch(url, opts);
  const u = new URL(url), path = u.pathname, method = opts.method || 'GET';
  calls.push({ method, path, body: opts.body ? JSON.parse(opts.body) : null });
  if (LIVE) {
    // Dry run on the real account: only reads go out (the contact search is a POST that only reads).
    if (method !== 'GET' && path !== '/contacts/search') throw Object.assign(new Error(`dry run blocked GHL ${method} ${path}`), { status: 400 });
    return realFetch(url, opts);
  }
  if (path === '/contacts/search/duplicate') {
    const email = u.searchParams.get('email');
    return json(200, email === 'test@example.com' ? { contact: { id: 'BYEMAIL', firstName: 'Test', lastName: 'Person', email } } : {});
  }
  return fakeGhl(method, path);
};

const app = express();
app.use(require('cors')());  // as in server.js
app.use(express.json({ limit: '10mb' }));
app.use('/api/crm', require('../routes/nutshell'));

if (SERVE) {
  app.listen(3001, () => console.log(`CRM routes on http://localhost:3001/api/crm (${LIVE ? 'real GHL, dry run: reads only' : 'fake GHL'}). Ctrl-C to stop.`));
  // Log each send's GHL calls.
  setInterval(() => { while (calls.length) { const c = calls.shift(); console.log(`GHL ${c.method} ${c.path}${c.body && c.body.tags ? ' ' + JSON.stringify(c.body.tags) : ''}`); } }, 500);
  return;
}

let fail = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
const writes = () => calls.filter(c => c.method !== 'GET' && c.path !== '/contacts/search');
const created = () => calls.some(c => c.method === 'POST' && (c.path === '/contacts/' || c.path === '/opportunities/'));
const SCORES = [5, 4, 'na', 3, 2, 1, 5, 4, 3, 2, 1, 'na', 5, 5, 5];
const audit = { email: 'test@example.com', repEmail: 'michelle@storygroup.io', note: 'BUSINESS AUDIT test note', scores: SCORES };

(async () => {
  const server = app.listen(0);
  const base = `http://localhost:${server.address().port}/api/crm`;
  const post = async (path, body) => { const r = await realFetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() }; };
  const runJob = async body => {
    const s = await post('/business-audit', body);
    if (s.status !== 202) return { status: s.status, error: s.j.error };
    for (let i = 0; i < 50; i++) {
      await new Promise(r => setTimeout(r, 20));
      const j = await (await realFetch(`${base}/jobs/${s.j.jobId}`)).json();
      if (j.status !== 'running') return j;
    }
    return { status: 'timeout' };
  };

  // Business Audit
  calls.length = 0;
  let j = await runJob({ ...audit, contactId: 'PASTED123' });
  const note = calls.find(c => /\/notes$/.test(c.path)), tag = calls.find(c => /\/tags$/.test(c.path));
  ok(j.status === 'done' && note && note.path === '/contacts/PASTED123/notes', 'audit: pasted link, note lands on that contact');
  ok(note && note.body.body === audit.note && note.body.userId === 'DS5TkMngtPyrC1q8pccO', 'audit: note text as sent, written as the strategist');
  ok(tag && tag.body.tags[0] === 'business-audit:submitted', 'audit: tagged business-audit:submitted');
  ok(!created(), 'audit: no contact or opportunity created');
  ok(!calls.some(c => c.path.startsWith('/contacts/search')), 'audit: pasted link skips the email lookup');

  calls.length = 0;
  j = await runJob({ ...audit, contactId: 'BADLINK99' });
  ok(j.status === 'done' && j.result.contactId === 'BYEMAIL' && j.result.matchedBy === 'email', 'audit: bad link falls back to email');

  calls.length = 0;
  j = await runJob({ ...audit, email: 'nobody@example.com' });
  ok(j.status === 'error' && /No GHL contact/.test(j.error) && !writes().length, 'audit: no match is an error, nothing written');

  calls.length = 0;
  let r = await post('/business-audit', { ...audit, scores: [4, 'na', 2, ...new Array(12).fill(null)] });
  ok(r.status === 400 && !calls.length, 'audit: blocked until every area has a score or N/A');
  r = await post('/business-audit', { ...audit, repEmail: '' });
  ok(r.status === 400, 'audit: needs the assigned strategist');
  r = await post('/business-audit', { ...audit, email: '', contactId: '' });
  ok(r.status === 400, 'audit: needs an email or a contact link');
  process.env.CRM_PROVIDER_AUDIT = 'nutshell';
  r = await post('/business-audit', audit);
  ok(r.status === 503, 'audit: area off (CRM_PROVIDER_AUDIT not ghl) refuses');
  const prov = await (await realFetch(`${base}/provider?area=audit`)).json();
  ok(prov.crm === 'off', 'provider?area=audit says off');
  process.env.CRM_PROVIDER_AUDIT = 'ghl';

  // Pre-Onboarding Checklist
  const ob = { email: 'Test@Example.com', name: 'Test Person', company: 'Test Co', summary: 'Logo files: Provided · https://drive.google.com/x' };
  calls.length = 0;
  r = await post('/onboarding', ob);
  const obNote = calls.find(c => /\/notes$/.test(c.path)), obTag = calls.find(c => /\/tags$/.test(c.path));
  ok(r.status === 200 && r.j.ok && obNote && obNote.path === '/contacts/BYEMAIL/notes', 'onboarding: matched by email, note added');
  ok(obNote && /^PRE-ONBOARDING CHECKLIST/.test(obNote.body.body) && obNote.body.body.includes(ob.summary), 'onboarding: note has the header and the summary');
  ok(obTag && obTag.body.tags[0] === 'onboarding:checklist-submitted', 'onboarding: tagged onboarding:checklist-submitted');
  ok(!created() && Object.keys(r.j).join() === 'ok', 'onboarding: nothing created, client gets no ids or links');

  calls.length = 0;
  r = await post('/onboarding', { ...ob, email: 'stranger@example.com' });
  ok(r.status === 404 && r.j.code === 'NO_MATCH' && !writes().length, 'onboarding: no match, no new contact');
  r = await post('/onboarding', { ...ob, summary: 'Website login, password: hunter2' });
  ok(r.status === 400 && r.j.code === 'PASSWORD', 'onboarding: a password in a note is refused');
  r = await post('/onboarding', { ...ob, summary: 'No password needed, we invited you' });
  ok(r.status === 200, 'onboarding: the word "password" alone is fine');
  calls.length = 0;
  r = await post('/onboarding', { ...ob, website: 'http://spam' });
  ok(r.status === 200 && !calls.length, 'onboarding: honeypot does nothing');

  // Dry run: lookups only
  process.env.CRM_DRY_RUN = '1';
  calls.length = 0;
  j = await runJob(audit);
  ok(j.status === 'done' && j.result.dryRun && j.result.wouldWrite.note === audit.note && !writes().length, 'dry run (audit): looks up, writes nothing, returns the note');
  calls.length = 0;
  r = await post('/onboarding', ob);
  ok(r.status === 200 && r.j.dryRun && /^PRE-ONBOARDING CHECKLIST/.test(r.j.wouldWrite.note) && !writes().length, 'dry run (onboarding): looks up, writes nothing');
  delete process.env.CRM_DRY_RUN;

  server.close();
  console.log(fail ? `${fail} failed` : 'All passed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL threw:', e.message); process.exit(1); });
