// Their local time next to our EST times (Vincent, 2026-12-01):
//   "12 PM or 4 PM EST" -> "12 PM or 4 PM EST (9 AM or 1 PM PST)"
// Only when we're confident where they are and it isn't Eastern. Unknown,
// vague ("United States") or Eastern: the text is left exactly as it was.

const STATES = {
  AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix', AR: 'America/Chicago', CA: 'America/Los_Angeles',
  CO: 'America/Denver', CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', FL: 'America/New_York',
  GA: 'America/New_York', HI: 'Pacific/Honolulu', ID: 'America/Boise', IL: 'America/Chicago', IN: 'America/New_York',
  IA: 'America/Chicago', KS: 'America/Chicago', KY: 'America/New_York', LA: 'America/Chicago', ME: 'America/New_York',
  MD: 'America/New_York', MA: 'America/New_York', MI: 'America/New_York', MN: 'America/Chicago', MS: 'America/Chicago',
  MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago', NV: 'America/Los_Angeles', NH: 'America/New_York',
  NJ: 'America/New_York', NM: 'America/Denver', NY: 'America/New_York', NC: 'America/New_York', ND: 'America/Chicago',
  OH: 'America/New_York', OK: 'America/Chicago', OR: 'America/Los_Angeles', PA: 'America/New_York', RI: 'America/New_York',
  SC: 'America/New_York', SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago', UT: 'America/Denver',
  VT: 'America/New_York', VA: 'America/New_York', WA: 'America/Los_Angeles', WV: 'America/New_York', WI: 'America/Chicago',
  WY: 'America/Denver',
};
const NAMES = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT',
  delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL',
  indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA',
  michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV',
  'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND',
  ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA',
  'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};
// LinkedIn metro names that carry no state ("Greater Seattle Area", "San Francisco Bay Area").
const METROS = [
  [/san francisco|bay area|silicon valley|los angeles|san diego|sacramento|orange county|inland empire|fresno/, 'CA'],
  [/seattle|spokane/, 'WA'], [/portland, oregon|greater portland(?!, maine)/, 'OR'], [/las vegas|reno/, 'NV'],
  [/phoenix|tucson/, 'AZ'], [/denver|boulder|colorado springs/, 'CO'], [/salt lake/, 'UT'], [/boise/, 'ID'],
  [/albuquerque/, 'NM'], [/chicago/, 'IL'], [/dallas|fort worth|houston|austin|san antonio/, 'TX'],
  [/minneapolis|st\. paul/, 'MN'], [/kansas city/, 'MO'], [/st\. louis/, 'MO'], [/nashville|memphis/, 'TN'],
  [/new orleans/, 'LA'], [/milwaukee|madison/, 'WI'], [/omaha/, 'NE'], [/oklahoma city|tulsa/, 'OK'],
  [/honolulu/, 'HI'], [/anchorage/, 'AK'],
];

/** IANA zone for a state code, a "City, State, Country" string or a LinkedIn metro. Null when unsure. */
function zoneFor(location) {
  const raw = String(location || '').trim();
  if (!raw || /^(n\/?a|none|unknown|united states|usa|us)$/i.test(raw)) return null;
  if (/^[A-Z]{2}$/i.test(raw)) return STATES[raw.toUpperCase()] || null;
  const low = raw.toLowerCase();
  // Outside the US ("Toronto, Ontario, Canada"): leave it alone.
  const parts = low.split(',').map(x => x.trim()).filter(Boolean);
  const last = parts[parts.length - 1];
  if (parts.length > 1 && last !== 'united states' && !NAMES[last] && !(/^[a-z]{2}$/.test(last) && STATES[last.toUpperCase()])) return null;
  // "Washington DC" before "Washington" the state.
  if (/washington,? d\.?c|district of columbia|dc-baltimore/.test(low)) return STATES.DC;
  for (const part of low.split(',').map(s => s.trim())) {
    if (NAMES[part]) return STATES[NAMES[part]];
    if (/^[a-z]{2}$/.test(part) && STATES[part.toUpperCase()]) return STATES[part.toUpperCase()];
  }
  for (const [re, st] of METROS) if (re.test(low)) return STATES[st];
  return null;
}

/** Their best-known location string from a reply doc (and an optional Instantly lead payload). */
function locationOf(reply = {}, leadPayload = null) {
  if (reply.lead_location) return reply.lead_location;
  const raw = reply.raw_payload ? (reply.raw_payload.data || reply.raw_payload) : {};
  if (raw.lead && raw.lead.location) return raw.lead.location;
  const p = leadPayload || {};
  const st = String(p.state || '').trim();
  if (st && !/^n\/?a$/i.test(st)) return st;
  return '';
}

const ET = 'America/New_York';
function fmt(date, tz) {
  const t = date.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).replace(':00', '');
  const abbr = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(date).find(x => x.type === 'timeZoneName').value;
  return { t, abbr };
}

/**
 * Add their local times after the EST times in `text`. `slots.starts` are the
 * ISO starts for time1/time2. Times the text names that aren't in slots are left alone.
 */
function addLocalTimes(text, slots, location) {
  const tz = zoneFor(location);
  if (!text || !tz || !slots || !Array.isArray(slots.starts) || !slots.starts.length) return text;
  const probe = new Date(slots.starts[0]);
  if (fmt(probe, tz).abbr === fmt(probe, ET).abbr) return text; // they're on Eastern
  const pairs = [[slots.time1, slots.starts[0]], [slots.time2, slots.starts[1]]].filter(([t, s]) => t && s);
  const local = pairs.map(([t, s]) => ({ est: t, ...fmt(new Date(s), tz) }));
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = text;
  if (local.length === 2) {
    const re = new RegExp(`${esc(local[0].est)} or ${esc(local[1].est)} (EST|ET|EDT)(?! \\()`);
    if (re.test(out)) return out.replace(re, m => `${m} (${local[0].t} or ${local[1].t} ${local[0].abbr})`);
  }
  for (const [t, s] of pairs) {
    const re = new RegExp(`${esc(t)} (EST|ET|EDT)(?! \\()`);
    if (re.test(out)) { const l = fmt(new Date(s), tz); out = out.replace(re, m => `${m} (${l.t} ${l.abbr})`); break; }
  }
  return out;
}

module.exports = { zoneFor, locationOf, addLocalTimes };
