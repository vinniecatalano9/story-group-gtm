// node scripts/test-intake-speed.js: how long a new GHL lead waits before its first email (no network).
const assert = require('assert');
const { tooSoon } = require('../services/leadIntake');
const now = Date.now();
const ago = min => new Date(now - min * 6e4).toISOString();
assert.equal(tooSoon(ago(0.5), { email: 'a@b.com' }, now), true, '30 seconds old: wait');
assert.equal(tooSoon(ago(1.1), { email: 'a@b.com' }, now), false, 'a minute old with an email: go');
assert.equal(tooSoon(ago(5), { phone_raw: '5125551234' }, now), true, 'no email yet at 5 minutes: wait, unclaimed');
assert.equal(tooSoon(ago(21), { phone_raw: '5125551234' }, now), false, 'no email after 20 minutes: go with what we have');
assert.equal(tooSoon(ago(5), null, now), true, 'contact not readable yet: wait');
console.log('test-intake-speed: 5 pass');
