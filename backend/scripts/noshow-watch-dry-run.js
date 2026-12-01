// Dry run of the no-show watch: shows what it would decide, writes nothing, sends nothing.
// Run on the VPS: node scripts/noshow-watch-dry-run.js [hoursBack]   (default: the normal 30 to 150 min window)
// With hoursBack it looks at every prospect meeting that started in the last N hours (at least 30 min ago).
require('dotenv').config();
const { runNoShowWatch } = require('../cron/noshow-watch');
const hours = Number(process.argv[2] || 0);
(async () => {
  const r = await runNoShowWatch({ dryRun: true, ...(hours ? { windowMin: hours * 60 } : {}) });
  console.log(JSON.stringify(r, null, 1));
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
