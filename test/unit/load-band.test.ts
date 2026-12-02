// Tier 1: a machine's band from one reading (docs/load.md).
import assert from 'node:assert/strict';
import test from 'node:test';
import { bandOf, readLocal } from '../../src/core/load-band.ts';

test('the band is the worst among the signals read, and a signal not read counts for nothing', () => {
  assert.deepEqual(bandOf({ at: 'x', load: 0.4, memory: 0.5 }), { band: 'normal', because: [] });
  assert.deepEqual(bandOf({ at: 'x', load: 1.2, memory: 0.5 }), { band: 'elevated', because: ['load 1.20'] });
  assert.deepEqual(bandOf({ at: 'x', load: 0.2, memory: 0.96, swap: 0.6 }), { band: 'high', because: ['memory 96%', 'swap 60%'] });
  assert.deepEqual(bandOf({ at: 'x' }), { band: 'normal', because: [] });
});

test('this machine reads at least its load and memory', () => {
  const reading = readLocal();
  assert.equal(typeof reading.load, 'number');
  assert.equal(typeof reading.memory, 'number');
});
