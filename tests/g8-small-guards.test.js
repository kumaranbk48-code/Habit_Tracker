import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as reminderWindow from '../src/lib/reminderWindow.js';
import * as alarmQueueUtils from '../src/lib/alarmQueueUtils.js';

const ROOT = process.cwd();

test('G8: getTimeValue validates hour 0-23 and minute 0-59 and useReminderScheduler uses it', () => {
  assert.equal(typeof reminderWindow.getTimeValue, 'function');

  assert.equal(reminderWindow.getTimeValue('08:05'), '08:05');
  assert.equal(reminderWindow.getTimeValue('0:0'), '00:00');
  assert.equal(reminderWindow.getTimeValue('23:59'), '23:59');
  assert.equal(reminderWindow.getTimeValue({ value: '14:30:00' }), '14:30');

  for (const invalid of ['24:00', '25:10', '12:60', '12:99', '-1:30', 'abc:def', '123:00', '08:600', '', null, undefined]) {
    assert.equal(reminderWindow.getTimeValue(invalid), '', `Expected empty string for invalid time ${String(invalid)}`);
  }

  const schedulerSrc = fs.readFileSync(path.join(ROOT, 'src', 'hooks', 'useReminderScheduler.js'), 'utf8');
  assert.ok(schedulerSrc.includes('getTimeValue'), 'useReminderScheduler.js must use getTimeValue');
  assert.equal(
    /parseInt\(parts\[0\],\s*10\)\s*\|\|\s*0/.test(schedulerSrc),
    false,
    'useReminderScheduler.js must not silently coerce invalid hours/minutes with parseInt || 0'
  );
});

test('G8: filterValidAlarmQueueItems always returns { kept, removed } even on non-array input', () => {
  for (const badQueue of [null, undefined, 'not-an-array', 123, {}]) {
    const res = alarmQueueUtils.filterValidAlarmQueueItems(badQueue, [], { isFreshServerFetch: true });
    assert.deepEqual(res, { kept: [], removed: [] });
  }
});

test('G8: generateUniqueSnoozeId creates distinct positive 32-bit ints within the same millisecond and AlarmTakeoverModal uses it', () => {
  assert.equal(typeof alarmQueueUtils.generateUniqueSnoozeId, 'function');

  const fixedMs = 1765400000000;
  const ids = new Set();
  for (let i = 0; i < 50; i++) {
    const id = alarmQueueUtils.generateUniqueSnoozeId(fixedMs);
    assert.equal(Number.isInteger(id), true);
    assert.ok(id >= 1 && id <= 2147483647, `Snooze ID ${id} must fit in signed 32-bit int`);
    ids.add(id);
  }
  assert.equal(ids.size, 50, '50 snooze calls within the same ms must yield 50 unique IDs');

  const modalSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'AlarmTakeoverModal.jsx'), 'utf8');
  assert.ok(modalSrc.includes('generateUniqueSnoozeId'), 'AlarmTakeoverModal.jsx must use generateUniqueSnoozeId');
  assert.equal(
    modalSrc.includes('Date.now() / 1000) % 2000000000'),
    false,
    'AlarmTakeoverModal.jsx must not compute snoozeId from raw seconds mod 2e9'
  );
});
