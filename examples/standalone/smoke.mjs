import assert from 'node:assert/strict';
import test from 'node:test';
import { receipt } from './receipt.mjs';

test('an empty basket has a zero balance', () => {
  assert.equal(receipt([], 'CAD'), 'CAD 0.00');
});
