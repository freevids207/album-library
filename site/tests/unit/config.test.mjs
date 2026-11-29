// config.test.mjs - which ranks may see the user directory.
// Regression: String('').split(',') is [''], and Number('') is 0, so an empty
// setting must be filtered out BEFORE it becomes rank 0 ("guests only").

import test from 'node:test';
import assert from 'node:assert/strict';
import { directoryRankSet, dailyUploadLimitFor } from '../../functions/_lib/config.js';

test('an empty or missing directory_view_ranks setting means everyone', () => {
  assert.deepEqual([...directoryRankSet({})].sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual([...directoryRankSet(undefined)].sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual([...directoryRankSet({ directory_view_ranks: '' })].sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual([...directoryRankSet({ directory_view_ranks: '   ' })].sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual([...directoryRankSet({ directory_view_ranks: ',' })].sort(), [0, 1, 2, 3, 4]);
});

test('a set list only grants those ranks', () => {
  assert.deepEqual([...directoryRankSet({ directory_view_ranks: '0,1,2,3,4' })].sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual([...directoryRankSet({ directory_view_ranks: '0,2,4' })].sort(), [0, 2, 4]);
  assert.deepEqual([...directoryRankSet({ directory_view_ranks: '0,2,4' })].includes(1), false);
});

test('broken values fall back to everyone instead of locking the directory', () => {
  assert.deepEqual([...directoryRankSet({ directory_view_ranks: 'abc' })].sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual([...directoryRankSet({ directory_view_ranks: '9,99' })].sort(), [0, 1, 2, 3, 4]);
  assert.deepEqual([...directoryRankSet({ directory_view_ranks: '1,,3' })].sort(), [1, 3]);
});

// Per-rank DAILY upload budget (owner, 2026-10-31: "per hour different for
// each rank with option for infinite"). 0 must survive as UNLIMITED - the
// old code did `Number(x) || 20`, which turned an explicit 0 into 20.
test('the daily upload limit is per rank and 0 really means unlimited', () => {
  // each rank reads its own key
  assert.equal(dailyUploadLimitFor({ upload_daily_newbie: '3' }, 1, true), 3);
  assert.equal(dailyUploadLimitFor({ upload_daily_super: '9000' }, 4, true), 9000);
  assert.equal(dailyUploadLimitFor({ upload_daily_guest: '7' }, 0, false), 7);

  // 0 = unlimited (never re-interpreted as a default)
  assert.equal(dailyUploadLimitFor({ upload_daily_member: '0' }, 2, true), 0);
  assert.equal(dailyUploadLimitFor({ upload_daily_guest: '0' }, 0, false), 0);

  // blank / missing per-rank falls back to the legacy per-user number
  assert.equal(dailyUploadLimitFor({ upload_daily_member: '', user_daily_uploads: '500' }, 2, true), 500);
  assert.equal(dailyUploadLimitFor({ guest_daily_uploads: '10' }, 0, false), 10);
  // ...and the legacy number is unlimited at 0 too
  assert.equal(dailyUploadLimitFor({ user_daily_uploads: '0' }, 2, true), 0);

  // nothing configured at all = the built-in 20/day
  assert.equal(dailyUploadLimitFor({}, 3, true), 20);
  assert.equal(dailyUploadLimitFor(undefined, 1, false), 20);

  // garbage never becomes a surprise limit
  assert.equal(dailyUploadLimitFor({ upload_daily_newbie: 'abc', user_daily_uploads: 'x' }, 1, true), 20);
  assert.equal(dailyUploadLimitFor({ upload_daily_newbie: '-5' }, 1, true), 20);
  // non-integers are floored, not rounded up
  assert.equal(dailyUploadLimitFor({ upload_daily_newbie: '3.7' }, 1, true), 3);
});
