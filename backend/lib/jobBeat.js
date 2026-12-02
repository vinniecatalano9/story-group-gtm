// jobBeat: records when every cron job in server.js last ran, how long it took,
// and any console.error/warn it printed, so scripts/sg-health.js can tell a job
// that's working from one that went quiet or keeps failing.
//
// install(cron) wraps cron.schedule once at startup. Each job is named from its
// own code (the module it requires plus the function it calls). Errors are tied
// to the job that printed them through AsyncLocalStorage, so overlapping jobs
// don't get each other's errors. State goes to ~/.sg-jobs.json after every run.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const FILE = process.env.SG_JOBS_FILE || path.join(os.homedir(), '.sg-jobs.json');
const DAY = 24 * 3600 * 1000;
const als = new AsyncLocalStorage();
let state = { started_at: new Date().toISOString(), jobs: {} };

function nameFor(fn, expr, taken) {
  const src = fn.toString();
  let name = null;
  let m = src.match(/const\s*\{\s*(\w+)[^}]*\}\s*=\s*require\(['"]\.\/(?:cron|services|lib)\/([\w-]+)['"]\)/);
  if (m) name = `${m[2]}.${m[1]}`;
  if (!name && (m = src.match(/require\(['"]\.\/(?:cron|services|lib)\/([\w-]+)['"]\)\.(\w+)/))) name = `${m[1]}.${m[2]}`;
  if (!name && (m = src.match(/require\(['"]\.\/(?:cron|services|lib)\/([\w-]+)['"]\)/))) name = m[1];
  if (!name) name = `job ${expr}`;
  if (taken.has(name)) name = `${name} (${expr})`;
  taken.add(name);
  return name;
}

function save() {
  try { fs.writeFileSync(FILE, JSON.stringify(state)); } catch (e) { /* never break a job over this */ }
}

function note(level, args) {
  const ctx = als.getStore();
  if (!ctx) return;
  const j = state.jobs[ctx.name];
  const text = args.map(a => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ').slice(0, 300);
  const now = Date.now();
  j.issues = (j.issues || []).filter(i => now - Date.parse(i.at) < DAY).slice(-49);
  j.issues.push({ at: new Date(now).toISOString(), level, text });
  ctx.issues++;
}

function install(cron) {
  if (cron.__jobBeat) return;
  cron.__jobBeat = true;
  try {
    const prev = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (prev && prev.jobs) state.jobs = prev.jobs;
  } catch { /* first run */ }
  state.started_at = new Date().toISOString();
  for (const level of ['error', 'warn']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { try { note(level, args); } catch { /* ignore */ } orig(...args); };
  }
  const taken = new Set();
  const schedule = cron.schedule.bind(cron);
  cron.schedule = (expr, fn, opts = {}) => {
    const name = nameFor(fn, expr, taken);
    const prev = state.jobs[name] || {};
    state.jobs[name] = { ...prev, expr, tz: opts.timezone || null, running: false };
    const wrapped = async (...a) => {
      const j = state.jobs[name];
      const ctx = { name, issues: 0 };
      j.last_start = new Date().toISOString();
      j.running = true;
      const t = Date.now();
      try {
        return await als.run(ctx, () => fn(...a));
      } catch (e) {
        als.run(ctx, () => note('error', [`uncaught: ${e.message}`]));
        throw e;
      } finally {
        j.running = false;
        j.last_end = new Date().toISOString();
        j.last_ms = Date.now() - t;
        j.last_ok = ctx.issues === 0;
        j.runs = (j.runs || 0) + 1;
        save();
      }
    };
    return schedule(expr, wrapped, opts);
  };
  save();
}

module.exports = { install, FILE };
