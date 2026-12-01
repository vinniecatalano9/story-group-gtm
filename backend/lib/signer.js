// Who signs an email reply (Vincent, 2026-12-01): the name on the inbox it goes
// out from. Before this the drafter signed "McKenna" on video threads and
// "Vincent" on everything else, so Aaron's and Lydia's inboxes signed as Vincent.
const NAMES = [
  [/^vincent/i, 'Vincent'],
  [/^mckenna/i, 'McKenna'],
  [/^lydia/i, 'Lydia'],
  [/^aaron/i, 'Aaron'],
  [/^michelle/i, 'Michelle'],
];
const TRAILING_NAME = /\n+\s*(?:Vincent|McKenna|Lydia|Aaron|Michelle)\s*$/;

/** Name for the inbox, or a fallback by offer when the inbox is unknown. */
function signerFor(eaccount, offer = '') {
  const local = String(eaccount || '').split('@')[0].trim();
  for (const [re, name] of NAMES) if (re.test(local)) return name;
  return offer === 'video' ? 'McKenna' : 'Vincent';
}

/** Drop any sign-off the draft carries and put the inbox owner's name on. */
function applySignoff(text, name) {
  return `${String(text || '').replace(TRAILING_NAME, '').trimEnd()}\n\n${name}`;
}

module.exports = { signerFor, applySignoff };
