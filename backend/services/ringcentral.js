// RingCentral REST API, JWT auth (server-only app, acts as Vincent's extension).
// .env: RINGCENTRAL_CLIENT_ID, RINGCENTRAL_CLIENT_SECRET, RINGCENTRAL_JWT
// Optional: RINGCENTRAL_SERVER (default production; sandbox is
// https://platform.devtest.ringcentral.com)
const CLIENT_ID = () => process.env.RINGCENTRAL_CLIENT_ID;
const CLIENT_SECRET = () => process.env.RINGCENTRAL_CLIENT_SECRET;
const JWT = () => process.env.RINGCENTRAL_JWT;
const SERVER = () => (process.env.RINGCENTRAL_SERVER || 'https://platform.ringcentral.com').replace(/\/$/, '');

let _token = null; // { access_token, expires_at }

function isConfigured() {
  return !!(CLIENT_ID() && CLIENT_SECRET() && JWT());
}

/** Access token, cached until ~1 min before expiry (token calls are rate limited). */
async function getToken() {
  if (_token && Date.now() < _token.expires_at) return _token.access_token;
  const res = await fetch(`${SERVER()}/restapi/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': 'Basic ' + Buffer.from(`${CLIENT_ID()}:${CLIENT_SECRET()}`).toString('base64'),
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: JWT(),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`RingCentral auth ${res.status}: ${data.error_description || data.message || res.statusText}`);
  _token = {
    access_token: data.access_token,
    expires_at: Date.now() + ((data.expires_in || 3600) - 60) * 1000,
  };
  return _token.access_token;
}

/**
 * fetch with the login attached. RingCentral drops the oldest login when another
 * script signs in, and the server kept using the dead one for up to an hour
 * (12/16: Karina's call wasn't logged). On a 401, sign in again and retry once;
 * a 401 was never processed, so a retried send can't go out twice.
 */
async function authed(url, opts = {}) {
  const go = async () => {
    const token = await getToken();
    return { token, res: await fetch(url, { ...opts, headers: { ...(opts.headers || {}), 'Authorization': `Bearer ${token}` } }) };
  };
  const first = await go();
  if (first.res.status !== 401) return first.res;
  if (_token && _token.access_token === first.token) _token = null;
  return (await go()).res;
}

async function api(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const res = await authed(`${SERVER()}${path}${qs ? `?${qs}` : ''}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`RingCentral ${path} ${res.status}: ${data.message || data.errorCode || res.statusText}`);
  return data;
}

/** Who the JWT belongs to. Used by the status endpoint to prove auth works. */
async function whoAmI() {
  const ext = await api('/restapi/v1.0/account/~/extension/~');
  return { id: ext.id, name: ext.name, extensionNumber: ext.extensionNumber, email: ext.contact?.email };
}

/**
 * Calls on Vincent's extension that have a recording, since dateFrom (ISO).
 * Auto call recording must be on in the Admin Portal or nothing comes back.
 */
// A call from the Call button (RingOut) is logged with no lead number and 0
// seconds (seen 12/15): the first leg is Vincent's own phone, and the lead is on a
// later one. callList.placeCall saves who each tap was for, so put the number and
// the time spent with the lead back on the record before anything reads it.
const MY_LEG = 'RingOutClientToSubscriber';
function fixButtonCalls(records, placed = []) {
  return (records || []).flatMap(r => {
    const mine = (r.legs || []).find(l => l.legType === MY_LEG);
    if (!mine) return [r];
    if (!/connected|accepted/i.test(mine.result || '')) return []; // his phone never picked up, so the lead was never dialed
    const start = +new Date(r.startTime);
    const tap = placed.map(p => ({ to: p.to, gap: start - +(p.at && p.at.toDate ? p.at.toDate() : new Date(p.at)) }))
      .filter(p => p.gap > -30e3 && p.gap < 3 * 6e4).sort((a, b) => Math.abs(a.gap) - Math.abs(b.gap))[0];
    const theirs = r.legs.filter(l => l !== mine && l.action !== 'Phone Call' && l.legType !== 'Accept');
    const best = theirs.slice().sort((a, b) => (b.duration || 0) - (a.duration || 0))[0];
    // No lead leg listed: use the longest time we have. Too long only means the follow ups wait.
    const duration = best ? best.duration || 0 : Math.max(r.duration || 0, mine.duration || 0);
    const phoneNumber = (tap && tap.to) || (best && best.to && best.to.phoneNumber) || (r.to && r.to.phoneNumber);
    return [{ ...r, direction: 'Outbound', duration, result: best ? best.result : r.result, to: { ...(r.to || {}), phoneNumber }, button: true }];
  });
}
async function withButtonCalls(records) {
  if (!(records || []).some(r => (r.legs || []).some(l => l.legType === MY_LEG))) return records || [];
  const snap = await require('./db').db.collection('cadence_meta').doc('calls').get();
  return fixButtonCalls(records, (snap.data() || {}).placed || []);
}

async function getRecordedCalls(dateFrom) {
  const data = await api('/restapi/v1.0/account/~/extension/~/call-log', {
    withRecording: 'true',
    view: 'Detailed',
    type: 'Voice',
    dateFrom,
    perPage: '100',
  });
  return (await withButtonCalls(data.records)).filter(r => r.recording?.contentUri);
}

// ── SMS ──────────────────────────────────────────────────────────────────────
// Needs the SMS and Read Messages scopes on the RingCentral app (developer
// console > the app > Settings > Application scopes). Until they're added the
// API answers 403 and these return null with a warning; nothing crashes.

const SMS_FROM = () => process.env.RINGCENTRAL_SMS_FROM; // optional; else the extension's SMS-capable number
let _smsFrom = null;

async function post(path, body) {
  const res = await authed(`${SERVER()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`RingCentral ${path} ${res.status}: ${data.message || data.errorCode || res.statusText}`);
    err.status = res.status;
    err.code = data.errorCode;
    throw err;
  }
  return data;
}

const scopeMissing = e => e && (e.status === 403 || /InsufficientPermissions|\b403\b/.test(e.message));

/** "+15125551234" from any US format, or null. Fake 555-5555 style numbers count as none. */
function toE164(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (ten.length !== 10 || /^[01]/.test(ten) || /5555555$/.test(ten) || ten.slice(3, 6) === '555' && ten.slice(6, 8) === '01') return null;
  return `+1${ten}`;
}

/** The registered (10DLC) number texts go out from. */
async function smsFromNumber() {
  if (SMS_FROM()) return toE164(SMS_FROM()) || SMS_FROM();
  if (_smsFrom) return _smsFrom;
  const data = await api('/restapi/v1.0/account/~/extension/~/phone-number', { perPage: '100' });
  const n = (data.records || []).find(r => (r.features || []).includes('SmsSender'));
  if (!n) throw new Error('No SMS-capable number on this extension (set RINGCENTRAL_SMS_FROM)');
  _smsFrom = n.phoneNumber;
  return _smsFrom;
}

/** Send one text. Returns the message record, or null when SMS isn't set up yet. */
async function sendSms(to, text) {
  if (!isConfigured()) { console.warn('[ringcentral] not configured: text not sent'); return null; }
  const num = toE164(to);
  if (!num) throw new Error(`Not a textable number: ${to}`);
  try {
    return await post('/restapi/v1.0/account/~/extension/~/sms', {
      from: { phoneNumber: await smsFromNumber() },
      to: [{ phoneNumber: num }],
      text,
    });
  } catch (e) {
    if (scopeMissing(e)) { console.warn('[ringcentral] SMS scope missing on the app: text not sent.', e.message); return null; }
    throw e;
  }
}

/**
 * Inbound texts since dateFrom (ISO), oldest first: [{ id, from, text, at }].
 * Returns null (not []) when the Read Messages scope is missing, so callers can
 * tell "no texts" from "can't look".
 */
async function getInboundSms(dateFrom) {
  if (!isConfigured()) return null;
  try {
    const out = [];
    for (let page = 1; page <= 10; page++) {
      const data = await api('/restapi/v1.0/account/~/extension/~/message-store', {
        messageType: 'SMS', direction: 'Inbound', dateFrom, perPage: '100', page: String(page),
      });
      for (const m of data.records || []) {
        out.push({ id: String(m.id), from: m.from && m.from.phoneNumber, text: m.subject || '', at: m.creationTime });
      }
      if (!data.navigation || !data.navigation.nextPage) break;
    }
    return out.sort((a, b) => new Date(a.at) - new Date(b.at));
  } catch (e) {
    if (scopeMissing(e)) { console.warn('[ringcentral] Read Messages scope missing: inbound texts unreadable.', e.message); return null; }
    throw e;
  }
}

/** Can this app send and read texts yet? For the status endpoint. */
async function smsStatus() {
  if (!isConfigured()) return { configured: false };
  const out = { configured: true };
  try { out.from = await smsFromNumber(); } catch (e) { out.from_error = e.message; }
  try {
    await api('/restapi/v1.0/account/~/extension/~/message-store', { messageType: 'SMS', perPage: '1' });
    out.read_messages = true;
  } catch (e) { out.read_messages = false; out.read_error = e.message; }
  return out;
}

/**
 * Any call with this number since `since` (ISO): finished calls in the call
 * log, or one in progress right now. For the meeting no-show check.
 */
async function hadCallWith(phone, since) {
  const num = toE164(phone);
  if (!num || !isConfigured()) return null;
  const log = await api('/restapi/v1.0/account/~/extension/~/call-log', { phoneNumber: num.replace('+', ''), dateFrom: since, perPage: '20' });
  if ((log.records || []).some(r => (r.duration || 0) > 0)) return true;
  const live = await api('/restapi/v1.0/account/~/extension/~/active-calls', { perPage: '20' }).catch(() => ({ records: [] }));
  return (live.records || []).some(r => [r.from && r.from.phoneNumber, r.to && r.to.phoneNumber].includes(num));
}

/** Outbound voice calls since dateFrom (ISO), oldest first: [{ id, to, at, duration, result, recorded }]. */
async function outboundCalls(dateFrom) {
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const data = await api('/restapi/v1.0/account/~/extension/~/call-log', { type: 'Voice', direction: 'Outbound', view: 'Detailed', dateFrom, perPage: '100', page: String(page) });
    for (const r of await withButtonCalls(data.records)) out.push({ id: String(r.id), to: r.to && r.to.phoneNumber, at: r.startTime, duration: r.duration || 0, result: r.result || '', recorded: !!r.recording });
    if (!data.navigation || !data.navigation.nextPage) break;
  }
  return out.sort((a, b) => new Date(a.at) - new Date(b.at));
}

/** Calls both ways since dateFrom (ISO): [{ id, direction, other, at, duration, recorded }]. `other` is the outside number, E.164. */
async function voiceCalls(dateFrom) {
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const data = await api('/restapi/v1.0/account/~/extension/~/call-log', { type: 'Voice', view: 'Detailed', dateFrom, perPage: '100', page: String(page) });
    for (const r of await withButtonCalls(data.records)) {
      const who = r.direction === 'Inbound' ? r.from : r.to;
      out.push({ id: String(r.id), direction: r.direction, other: toE164(who && who.phoneNumber), at: r.startTime, duration: r.duration || 0, recorded: !!r.recording });
    }
    if (!data.navigation || !data.navigation.nextPage) break;
  }
  return out;
}

/** Calls going on right now: [{ other, at }]. */
async function liveCalls() {
  const data = await api('/restapi/v1.0/account/~/extension/~/active-calls', { perPage: '20' });
  return (data.records || []).map(r => ({ other: toE164(((r.direction === 'Inbound' ? r.from : r.to) || {}).phoneNumber), at: r.startTime }));
}

/** Texts sent from this line since dateFrom (ISO), automatic and typed alike: [{ id, to, at }]. */
async function outboundSms(dateFrom) {
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const data = await api('/restapi/v1.0/account/~/extension/~/message-store', { messageType: 'SMS', direction: 'Outbound', dateFrom, perPage: '100', page: String(page) });
    for (const m of data.records || []) out.push({ id: String(m.id), to: m.to && m.to[0] && m.to[0].phoneNumber, at: m.creationTime, status: m.messageStatus });
    if (!data.navigation || !data.navigation.nextPage) break;
  }
  return out.filter(m => !FAILED_STATUSES.includes(m.status));
}

/**
 * RingOut: rings `from` (Vincent's phone), asks him to press 1 so voicemail
 * can't answer for him, then dials `to` showing the business number.
 */
async function ringOut({ from, to }) {
  return post('/restapi/v1.0/account/~/extension/~/ring-out', {
    from: { phoneNumber: from }, to: { phoneNumber: to }, callerId: { phoneNumber: await smsFromNumber() }, playPrompt: true,
  });
}

/** Did the first leg of a RingOut fail right away? Returns RingCentral's word for it, or null when it's ringing or we can't tell. */
async function ringFailed(id, tries = 3) {
  for (let i = 0; id && i < tries; i++) {
    await new Promise(r => setTimeout(r, 1500));
    const d = await api(`/restapi/v1.0/account/~/extension/~/ring-out/${encodeURIComponent(id)}`).catch(() => null);
    const s = d && d.status && d.status.callerStatus;
    if (/^(Invalid|Busy|NoAnswer|Rejected|GenericError|InternationalDisabled)$/i.test(s || '')) return s;
  }
  return null;
}

// A text RingCentral couldn't deliver (bad number, landline, carrier refusal).
const FAILED_STATUSES = ['SendingFailed', 'DeliveryFailed'];
const isNumberFailure = e => !!e && e.status !== 401 && e.status !== 403 && e.status !== 429
  && /invalid.*(number|recipient)|number.*(invalid|not valid)|landline|not (sms|text|mobile)[- ]?(capable|enabled)|cannot receive|unreachable|MSG-(?:246|247|248)/i.test(`${e.code || ''} ${e.message || ''}`);

/** One sent text's record, for its delivery status. */
async function getMessage(id) {
  return api(`/restapi/v1.0/account/~/extension/~/message-store/${encodeURIComponent(id)}`);
}

const STOP_WORDS = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|stop all|remove me|opt out|optout)\s*[.!]?\s*$/i;
const isStop = text => STOP_WORDS.test(String(text || ''));

module.exports = { isConfigured, getToken, api, whoAmI, getRecordedCalls, fixButtonCalls, sendSms, getInboundSms, smsStatus, toE164, isStop, hadCallWith, smsFromNumber, outboundCalls, voiceCalls, liveCalls, outboundSms, ringOut, ringFailed, getMessage, FAILED_STATUSES, isNumberFailure };
