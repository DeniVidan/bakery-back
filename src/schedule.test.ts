import assert from 'node:assert/strict';
import { getMondayOfDate, isBeforeBakeCutoff, localIsoDate, parseIsoDate } from './schedule';

assert.equal(localIsoDate(new Date(2026, 11, 9, 23, 30)), '2026-12-09');
assert.equal(parseIsoDate('2026-13-50'), null);
assert.equal(localIsoDate(getMondayOfDate(new Date(2026, 11, 13, 15))), '2026-12-07');
assert.equal(
  isBeforeBakeCutoff(new Date(2026, 11, 12, 12), new Date(2026, 11, 9, 5, 59), '06:00', 72),
  true,
);
assert.equal(
  isBeforeBakeCutoff(new Date(2026, 11, 12, 12), new Date(2026, 11, 9, 6, 0), '06:00', 72),
  false,
);

console.log('Scheduling date checks passed.');
