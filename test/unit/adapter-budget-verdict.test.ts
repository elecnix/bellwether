// Tier 1, issue #712: which figures the adapter budget holds a channel server to.
import assert from 'node:assert/strict';
import test from 'node:test';
import { budgetBreaches, type ProcessCost } from '../../scripts/adapter-cost.ts';

const bare: ProcessCost = { rssMiB: 44.8, pssMiB: 10.9, privateMiB: 7.0, cpuMs: 20 };

test('a channel server over bare Node plus 6 MiB of private memory breaks the budget', () => {
  assert.deepEqual(budgetBreaches({ rssMiB: 60, pssMiB: 16, privateMiB: 13.5, cpuMs: 60 }, bare), ['private memory is over bare Node plus 6 MiB']);
});

test('a channel server over the bound only in PSS holds, because PSS divides shared pages by how many processes share them', () => {
  // CI's figures for one head: 6.4 MiB of PSS over bare Node, 5.8 MiB of private memory.
  assert.deepEqual(budgetBreaches({ rssMiB: 54.2, pssMiB: 17.3, privateMiB: 12.8, cpuMs: 60 }, bare), []);
});

test('a channel server over bare Node plus 200 ms of start CPU breaks the budget', () => {
  assert.deepEqual(budgetBreaches({ rssMiB: 54, pssMiB: 15, privateMiB: 12, cpuMs: 221 }, bare), ['start CPU is over bare Node plus 200 ms']);
});
