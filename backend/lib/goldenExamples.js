// lib/goldenExamples.js: the 4 real past replies most like this one (reply agent v2, 2026-11-30).
//
// The examples are real replies Story Group sent, tagged and ranked in the
// engine repo (auto-reply/training, golden_examples.jsonl). The offline test
// on 100 past replies went from 67% to 74% sendable with them in the prompt.
//
// data/golden_examples.json holds real prospect messages, and this repo is
// public, so the file is gitignored and copied to the VPS by hand. Missing
// file = no examples, never an error.
//
// Retrieval is the same TF-IDF as make_testset.py: cosine on what the
// prospect said, same channel preferred, booked outcomes nudged up, never the
// same thread, never an example quoting an old price (dropped when the file
// was built).

const fs = require('fs');
const path = require('path');

const FILE = () => process.env.GOLDEN_EXAMPLES_FILE || path.join(__dirname, '..', 'data', 'golden_examples.json');
const OUT_RANK = { booked: 0.15, next_step: 0.08, continued: 0.03 };

let INDEX = null;

const tok = s => (String(s || '').toLowerCase().match(/[a-z']{3,}/g) || []);

function load() {
  if (INDEX) return INDEX;
  let pool = [];
  try {
    pool = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
  } catch (e) {
    console.warn('[goldenExamples] no examples file, drafting without them:', e.message);
  }
  const docs = pool.map(g => tok(g.them));
  const df = new Map();
  for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) || 0) + 1);
  const N = docs.length;
  const vec = words => {
    const c = new Map();
    for (const w of words) c.set(w, (c.get(w) || 0) + 1);
    const v = new Map();
    let norm = 0;
    for (const [w, n] of c) {
      const x = (1 + Math.log(n)) * Math.log((N + 1) / ((df.get(w) || 0) + 1));
      v.set(w, x);
      norm += x * x;
    }
    norm = Math.sqrt(norm) || 1;
    for (const [w, x] of v) v.set(w, x / norm);
    return v;
  };
  INDEX = { pool, vec, vecs: docs.map(vec) };
  return INDEX;
}

/**
 * @returns [{ channel, type, outcome, them, us, score, sim }] best first. `sim`
 * is the raw text similarity (0 to 1) before the channel and outcome nudges.
 */
function nearest({ text, channel = 'linkedin', k = 4, excludeThread = null } = {}) {
  const { pool, vec, vecs } = load();
  if (!pool.length || !String(text || '').trim()) return [];
  const q = vec(tok(text));
  const scored = [];
  pool.forEach((g, i) => {
    if (excludeThread && g.thread === excludeThread) return;
    let sim = 0;
    const v = vecs[i];
    for (const [w, x] of q) sim += x * (v.get(w) || 0);
    let score = sim;
    if (g.channel === channel) score += 0.1;
    score += OUT_RANK[g.outcome] || 0;
    scored.push({ ...g, sim, score });
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}

/** The prompt block the offline test proved out (run_eval_vps.js, run B). */
function formatForPrompt(examples) {
  if (!examples || !examples.length) return '';
  return `
=== REAL REPLIES WE SENT IN SIMILAR SITUATIONS ===
These are real replies from our team to messages like this one. Match their length, tone and shape. The rules above ALWAYS win over these examples: never copy a price, a day, a time, a name or a link from them, and never break a rule because an example did.
${examples.map((e, i) => `Example ${i + 1} (${e.channel}, outcome: ${e.outcome || 'unknown'})\nTHEM: ${e.them}\nUS: ${e.us}`).join('\n\n')}
=== END EXAMPLES ===
`;
}

module.exports = { nearest, formatForPrompt, _reset: () => { INDEX = null; } };
