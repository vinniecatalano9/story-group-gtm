// Dry run of the decline watch: reads the calendar and the leads, sends and writes nothing.
// Run on the VPS: node scripts/decline-watch-dry-run.js
require('dotenv').config();
require('../services/declineWatch').run({ dryRun: true }).then(r => {
  console.log(JSON.stringify(r, null, 2));
  process.exit(0);
}).catch(e => { console.error(e); process.exit(1); });
