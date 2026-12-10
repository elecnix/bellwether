// Tier 1, issue #712: which figures the adapter budget holds a channel server to.
import assert from 'node:assert/strict';
import test from 'node:test';
import { budgetBreaches, type ProcessCost } from '../../scripts/adapter-cost.ts';

const bare: ProcessCost = { rssMiB: 44.8, pssMiB: 10.9, privateMiB: 7.0, cpuMs: 20 };

test('a channel server over bare Node plus 7 MiB of private memory breaks the budget', () => {
  assert.deepEqual(budgetBreaches({ rssMiB: 60, pssMiB: 17, privateMiB: 14.5, cpuMs: 60 }, bare), ['private memory is over bare Node plus 7 MiB']);
});

test('a channel server over bare Node plus 7 MiB only in PSS holds, because PSS divides shared pages by how many processes share them', () => {
  // CI's private memory for one head, 5.8 MiB over bare Node, with a PSS 7.5 MiB over.
  assert.deepEqual(budgetBreaches({ rssMiB: 54.2, pssMiB: 18.4, privateMiB: 12.8, cpuMs: 60 }, bare), []);
});

test('a channel server over bare Node plus 200 ms of start CPU breaks the budget', () => {
  assert.deepEqual(budgetBreaches({ rssMiB: 54, pssMiB: 15, privateMiB: 12, cpuMs: 221 }, bare), ['start CPU is over bare Node plus 200 ms']);
});

test('a channel server 6.5 MiB over bare Node in private memory holds, inside the 7 MiB bound that leaves room for the heap\'s spread', () => {
  assert.deepEqual(budgetBreaches({ rssMiB: 60, pssMiB: 17, privateMiB: 13.5, cpuMs: 60 }, bare), []);
});
