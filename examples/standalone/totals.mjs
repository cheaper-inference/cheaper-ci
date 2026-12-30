import assert from 'node:assert/strict';
import test from 'node:test';
import { total } from './receipt.mjs';

test('quantities multiply integer prices', () => {
  assert.equal(total([{ cents: 109, quantity: 3 }]), 327);
});

test('ten cents plus twenty cents totals thirty cents', () => {
  assert.equal(
    total([
      { cents: 10, quantity: 1 },
      { cents: 20, quantity: 1 },
    ]),
    30,
  );
});
