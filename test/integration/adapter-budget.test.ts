// Tier 2, issue #712: what a Claude Code channel server costs the machine.
// Claude Code starts one for each session, so its memory and start time are
// paid once per session. The budget bounds what a session adds: at rest, the
// server's PSS and its private memory are each at most bare Node's plus 6 MiB,
// and it starts in at most bare Node's CPU plus 200 ms. Bare Node is measured
// in the same run, so the bound holds on a slower or busier machine. RSS also
// counts the Node binary's pages that every process shares, so it is printed
// beside the bound and not held to one: a newly loaded built-in shows there.
//
// The figures come from /proc/<pid>/smaps_rollup, which Linux alone offers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { measureBare, measureChannel, medianCost, type ProcessCost } from '../../scripts/adapter-cost.ts';
import { bundleEntries } from '../../scripts/bundle.ts';

// The same bundles an npm install and the plugin run, built from these sources.
const BUILT = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-budget-')), 'dist');
const CHANNEL = path.join(BUILT, 'integrations/claude/channel.js');
const DAEMON = path.join(BUILT, 'daemon/main.js');
const RUNS = 3;

const MEMORY_MARGIN_MIB = 6;
const CPU_MARGIN_MS = 200;

const skip = fs.existsSync('/proc/self/smaps_rollup') ? false : 'this machine has no /proc/<pid>/smaps_rollup, which only Linux offers, so the budget cannot be read here';

function line(label: string, cost: ProcessCost): string {
  return `${label}: ${cost.rssMiB.toFixed(1)} MiB RSS, ${cost.pssMiB.toFixed(1)} MiB PSS, ${cost.privateMiB.toFixed(1)} MiB private, ${Math.round(cost.cpuMs)} ms CPU`;
}

test('a channel server at rest costs at most bare Node plus 6 MiB of PSS and of private memory, and starts within bare Node plus 200 ms of CPU', { skip }, async (t) => {
  await bundleEntries(BUILT);
  const bare: ProcessCost[] = [];
  const channel: ProcessCost[] = [];
  for (let i = 0; i < RUNS; i++) {
    bare.push(await measureBare());
    channel.push(await measureChannel(CHANNEL, { daemon: DAEMON }));
  }
  const floor = medianCost(bare);
  const cost = medianCost(channel);
  t.diagnostic(line('bare node', floor));
  t.diagnostic(line('channel server', cost));
  assert.ok(cost.pssMiB <= floor.pssMiB + MEMORY_MARGIN_MIB, `${line('channel server', cost)}; ${line('bare node', floor)}: PSS is over bare Node plus ${MEMORY_MARGIN_MIB} MiB`);
  assert.ok(cost.privateMiB <= floor.privateMiB + MEMORY_MARGIN_MIB, `${line('channel server', cost)}; ${line('bare node', floor)}: private memory is over bare Node plus ${MEMORY_MARGIN_MIB} MiB`);
  assert.ok(cost.cpuMs <= floor.cpuMs + CPU_MARGIN_MS, `${line('channel server', cost)}; ${line('bare node', floor)}: start CPU is over bare Node plus ${CPU_MARGIN_MS} ms`);
});
