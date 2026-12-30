import assert from 'node:assert/strict';
import test from 'node:test';
import { probeHost, sizeHost } from '../src/host.js';

const host = {
  cpus: 16,
  totalMemoryMb: 32768,
  freeMemoryMb: 28672,
  freeDiskMb: 102400,
  load: 0,
  idleSeconds: 300,
};

test('reads host capacity without requiring desktop access', async () => {
  const sample = await probeHost();
  assert.equal(sample.os, process.platform);
  assert.equal(sample.arch, process.arch);
  assert.ok(sample.cpus >= 1 && sample.totalMemoryMb >= sample.freeMemoryMb);
  assert.ok(Number.isFinite(sample.freeDiskMb) && sample.freeDiskMb >= 0);
  assert.ok(sample.idleSeconds === null || sample.idleSeconds >= 0);
  const missing = await probeHost({ directory: 'package.json/nonexistent' });
  assert.equal(sizeHost(missing).available, 0);
});

test('caps capacity by configured ceiling, CPUs, RAM and disk after reserves', () => {
  assert.equal(sizeHost(host).slots, 6);
  assert.equal(sizeHost(host, { maxSlots: 0 }).available, 0);
  assert.equal(sizeHost({ ...host, cpus: 8 }).slots, 3);
  assert.equal(sizeHost({ ...host, totalMemoryMb: 16384, freeMemoryMb: 8192 }).slots, 3);
  assert.equal(sizeHost({ ...host, freeDiskMb: 15359 }).available, 0);
  assert.equal(sizeHost({ ...host, freeDiskMb: 15360 }).available, 1);
  assert.equal(sizeHost(host, { reserveCpus: 4, cpuPerSlot: 4 }).available, 3);
  assert.equal(sizeHost(host, { reserveDiskMb: 100000, diskMbPerSlot: 1200 }).available, 2);
});

test('live pressure blocks new admissions even with configured capacity remaining', () => {
  const low = sizeHost({ ...host, freeMemoryMb: 6143 });
  assert.equal(low.slots, 6);
  assert.equal(low.available, 0);
  assert.match(low.reason, /free memory/);
  assert.equal(sizeHost({ ...host, freeMemoryMb: 6144 }).available, 1);
  assert.equal(sizeHost({ ...host, load: 12.9 }).available, 1);
  assert.equal(sizeHost({ ...host, load: 13.1 }).available, 0);
  assert.equal(sizeHost({ ...host, load: 99 }).available, 0);
});

test('accounts for already booked jobs without charging active CPU use twice', () => {
  const current = sizeHost({ ...host, load: 6, freeMemoryMb: 16384 }, { activeSlots: 3 });
  assert.equal(current.available, 3);
  assert.equal(current.activeSlots, 3);
  assert.equal(current.reason, null);
  assert.equal(sizeHost(host, { activeSlots: 6 }).available, 0);
  assert.equal(sizeHost(host, { maxSlots: 1, activeSlots: 2 }).available, 0);
});

test('a required idle threshold fails closed on unavailable signals or recent activity', () => {
  for (const idleSeconds of [null, undefined, -1, NaN, Infinity, 299]) {
    const result = sizeHost({ ...host, idleSeconds }, { idleSeconds: 300 });
    assert.equal(result.available, 0);
    assert.match(result.reason, /idle|activity/);
  }
  assert.equal(sizeHost(host, { idleSeconds: 300 }).available, 6);
  assert.equal(sizeHost({ ...host, idleSeconds: null }).available, 6);
});

test('invalid resource readings and configuration cannot grant capacity', () => {
  for (const key of ['cpus', 'totalMemoryMb', 'freeMemoryMb', 'freeDiskMb', 'load']) {
    for (const value of [undefined, -1, NaN, Infinity, '1234']) {
      assert.equal(sizeHost({ ...host, [key]: value }).available, 0);
    }
  }
  for (const config of [
    { maxSlots: -1 },
    { cpuPerSlot: 0 },
    { memoryMbPerSlot: 0 },
    { diskMbPerSlot: -1 },
    { activeSlots: 1.5 },
    { reserveCpus: -1 },
    { reserveMemoryMb: -1 },
    { idleSeconds: '0' },
  ])
    assert.throws(() => sizeHost(host, config));
});
