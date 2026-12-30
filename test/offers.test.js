import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseCloud } from '../src/offers.js';

const offers = [
  { label: 'fast-4cpu', provider: 'Fast', perMinute: 0.1, speed: 2, queueSeconds: 5 },
  { label: 'cheap-linux', perMinute: 0.04 },
  { label: 'unavailable', perMinute: 0, available: false },
];

test('uses the lowest available total estimated cost, including rounding, speed and markup', () => {
  const result = chooseCloud(offers, { markupPercent: 25 });
  assert.equal(result.label, 'cheap-linux');
  assert.equal(result.baseUsd, 0.2);
  assert.equal(result.markupUsd, 0.05);
  assert.equal(result.estimatedUsd, 0.25);
  assert.equal(result.seconds, 300);
  const bySecond = chooseCloud([offers[0], { label: 'seconds', perMinute: 0.08, roundSeconds: 1 }], {
    durationSeconds: 61,
  });
  assert.equal(bySecond.label, 'seconds');
  assert.equal(bySecond.billedSeconds, 61);
});

test('uses queue time for deadlines but charges only for rounded execution time', () => {
  const fast = chooseCloud(offers, { deadlineSeconds: 155 });
  assert.equal(fast.provider, 'Fast');
  assert.equal(fast.seconds, 155);
  assert.equal(fast.billedSeconds, 180);
  assert.match(fast.reason, /within the deadline/);
  assert.equal(chooseCloud(offers, { deadlineSeconds: 300 }).label, 'cheap-linux');
  const impossible = chooseCloud(offers, { deadlineSeconds: 154 });
  assert.equal(impossible.label, 'fast-4cpu');
  assert.match(impossible.reason, /Fastest/);
  assert.match(impossible.reason, /No offer/);
});

test('equal costs favor faster responses and identical offers retain operator order', () => {
  const candidates = ['one', 'two', 'three'].map((label, i) => ({
    label,
    queueSeconds: i ? 5 : 8,
    perMinute: 0,
  }));
  assert.equal(chooseCloud(candidates).label, 'two');
  assert.equal(chooseCloud(candidates).estimatedUsd, 0);
});

test('missing or unavailable capacity gives the configured fallback without any made-up estimate', () => {
  const fallback = chooseCloud([offers[2]], { defaultLabel: 'ubuntu-24.04', markupPercent: 25 });
  assert.equal(fallback.label, 'ubuntu-24.04');
  for (const key of ['estimatedUsd', 'baseUsd', 'markupUsd', 'seconds', 'billedSeconds']) {
    assert.equal(fallback[key], null);
  }
  assert.equal(chooseCloud([]).label, 'ubuntu-latest');
});

test('both configured and default labels reject reserved, composite or expression-like values', () => {
  for (const label of [
    'self-hosted',
    'SELF-HOSTED',
    'cci-local',
    'CcI-test',
    'a,b',
    'foo\nbar',
    'ubuntu latest',
    '${{ matrix.os }}',
    'trusted/github',
    '[ubuntu-latest]',
    '--local',
    '',
    0,
  ]) {
    assert.throws(() => chooseCloud([{ label, perMinute: 0 }]));
    assert.throws(() => chooseCloud([], { defaultLabel: label }));
  }
  assert.throws(() => chooseCloud([offers[0], { label: 'FAST-4CPU', perMinute: 1 }]), /Duplicate/);
});

test('rejects malformed offers and invalid configuration rather than choosing a misleading estimate', () => {
  for (const change of [
    { provider: '\n' },
    { speed: 0 },
    { perMinute: -1 },
    { roundSeconds: 1.5 },
    { speed: 1e-280 },
    { perMinute: Infinity },
    { perMinute: undefined },
    { available: 'no' },
    { queueSeconds: -1 },
  ]) {
    assert.throws(() => chooseCloud([{ ...offers[0], ...change }]));
  }
  for (const options of [{ markupPercent: -10 }, { durationSeconds: 0 }, { deadlineSeconds: NaN }]) {
    assert.throws(() => chooseCloud(offers, options));
  }
  assert.throws(() => chooseCloud(null));
});
