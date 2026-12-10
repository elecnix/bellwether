// Tier 2, issue #712: what a Claude Code channel server costs the machine.
// Claude Code starts one for each session, so its memory and start time are
// paid once per session. The budget bounds what a session adds: at rest, the
// server's private memory is at most bare Node's plus 7 MiB, and it starts in
// at most bare Node's CPU plus 200 ms. The gate starts bare Node and the
// server three times each and judges the medians, because the heap's timing
// spreads one head's private memory from 4.9 to 5.8 MiB over bare Node, and
// it prints every reading, so a failure shows its spread. Bare Node is
// measured in the same run, so the bound holds on a slower or busier machine.
// A median within half a MiB of the 7 MiB bound on main is an issue to open
// with the numbers, never a reason to run the gate again.
//
// PSS and RSS are printed and bound nothing. PSS divides each shared page by
// the number of processes that share it, so it reads higher on a CI runner
// with few Node processes than on a machine that runs many: one head measured
// 5.9 MiB over bare Node on a busy machine and 6.4 MiB in CI, with the same
// private memory. RSS counts the Node binary's pages that every process
// shares, so a newly loaded built-in shows there.
//
// The figures come from /proc/<pid>/smaps_rollup, which Linux alone offers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { budgetBreaches, measureBare, measureChannel, medianCost, type ProcessCost } from '../../scripts/adapter-cost.ts';
import { bundleEntries } from '../../scripts/bundle.ts';

// The same bundles an npm install and the plugin run, built from these sources.
const BUILT = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-budget-')), 'dist');
const CHANNEL = path.join(BUILT, 'integrations/claude/channel.js');
const DAEMON = path.join(BUILT, 'daemon/main.js');
const RUNS = 3;

const skip = fs.existsSync('/proc/self/smaps_rollup') ? false : 'this machine has no /proc/<pid>/smaps_rollup, which only Linux offers, so the budget cannot be read here';

function line(label: string, cost: ProcessCost): string {
  return `${label}: ${cost.rssMiB.toFixed(1)} MiB RSS, ${cost.pssMiB.toFixed(1)} MiB PSS, ${cost.privateMiB.toFixed(1)} MiB private, ${Math.round(cost.cpuMs)} ms CPU`;
}

test('a channel server at rest costs at most bare Node plus 7 MiB of private memory, and starts within bare Node plus 200 ms of CPU', { skip }, async (t) => {
  await bundleEntries(BUILT);
  const bare: ProcessCost[] = [];
  const channel: ProcessCost[] = [];
  for (let i = 0; i < RUNS; i++) {
    bare.push(await measureBare());
    channel.push(await measureChannel(CHANNEL, { daemon: DAEMON }));
  }
  bare.forEach((reading, i) => t.diagnostic(line(`bare node, run ${i + 1}`, reading)));
  channel.forEach((reading, i) => t.diagnostic(line(`channel server, run ${i + 1}`, reading)));
  const floor = medianCost(bare);
  const cost = medianCost(channel);
  t.diagnostic(line('bare node, median', floor));
  t.diagnostic(line('channel server, median', cost));
  assert.deepEqual(budgetBreaches(cost, floor), [], `${line('channel server', cost)}; ${line('bare node', floor)}`);
});
