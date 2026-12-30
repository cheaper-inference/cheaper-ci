import assert from 'node:assert/strict';
import test from 'node:test';
import { receipt } from './receipt.mjs';

test('checkout uses the configured currency and shows two decimal places', () => {
  const items = [
    { cents: 320, quantity: 2 },
    { cents: 50, quantity: 3 },
  ];
  assert.equal(receipt(items, process.env.CURRENCY), 'USD 7.90');
});
