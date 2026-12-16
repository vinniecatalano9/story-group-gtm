// RingCentral drops our login: sign in again and retry once (12/16). No network. Run: node scripts/test-rc-login.js
Object.assign(process.env, { RINGCENTRAL_CLIENT_ID: 'a', RINGCENTRAL_CLIENT_SECRET: 'b', RINGCENTRAL_JWT: 'c', RINGCENTRAL_SMS_FROM: '+15125550009' });
let logins = 0, good = 'T1', sent = 0, always401 = false; const bodies = [];
const reply = (status, data) => ({ ok: status < 400, status, statusText: String(status), json: async () => data, headers: { get: () => null } });
global.fetch = async (url, o = {}) => {
  if (/oauth\/token/.test(url)) { logins++; good = `T${logins}`; return reply(200, { access_token: good, expires_in: 3600 }); }
  if (always401 || o.headers.Authorization !== `Bearer ${good}`) return reply(401, { message: 'Token not found' });
  if (o.method === 'POST') { sent++; bodies.push(o.body); }
  return reply(200, { id: 7, records: [] });
};
const rc = require('../services/ringcentral');
let fail = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) fail++; };
(async () => {
  await rc.api('/x'); await rc.api('/x'); ok(logins === 1, 'one login is reused');
  good = 'kicked'; await rc.api('/x'); ok(logins === 2, 'login dropped: signs in again and the check works');
  good = 'kicked'; await rc.ringOut({ from: '+15125550000', to: '+15125550001' }).catch(e => ok(false, e.message)); ok(sent === 1 && logins === 3, `login dropped during a call tap: placed once (${sent})`);
  always401 = true; const before = logins; let msg = ''; await rc.api('/x').catch(e => { msg = e.message; }); ok(/401/.test(msg) && logins === before + 1, 'still refused: one retry, then a plain error');
  console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
})();
