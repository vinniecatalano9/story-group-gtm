// lib/approvedPricing.js: the one approved source for prices in automated
// replies and drafts (config/approved_pricing.json, Vincent 12/6). Code fills
// these lines in; a model never writes a price. Any other dollar figure in a
// draft is a problem (see strayAmounts).
const P = require('../config/approved_pricing.json');

const fill = (s, name) => s.replace('{name}', name ? ` ${name}` : '');
const prLine = name => fill(P.pr_first_ask, name);
const videoLine = name => fill(P.video_first_ask, name);

/** Dollar figures in `text` that aren't on the approved list. */
function strayAmounts(text) {
  const found = String(text || '').match(/\$\s?\d[\d,]*(?:\.\d+)?\s?[kK]?/g) || [];
  return found.map(s => s.replace(/\s/g, '')).filter(s => !P.allowed_amounts.includes(s));
}

module.exports = { P, prLine, videoLine, prFollow: P.pr_follow, videoFollow: P.video_follow, strayAmounts };
