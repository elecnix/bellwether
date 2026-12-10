// The machine file of a test's machine, naming the herdr that machine runs
// (issue #775). A daemon asks herdr for its saved machines only when this file
// names one, so a case that stands for a machine with saved machines names its
// herdr here, the way `bellwether machine herdr` does on a real one.
import fs from 'node:fs';
import path from 'node:path';
import type test from 'node:test';
import { machineConfigPath } from '../../src/core/machine-file.ts';

/** Write the machine file the preload's BELLWETHER_CONFIG points at, and remove it after the case. */
export function nameMachineHerdr(t: test.TestContext, herdr: { session: string } | { socket: string }): string {
  const file = machineConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ herdr }, null, 2)}\n`);
  t.after(() => fs.rmSync(file, { force: true }));
  return file;
}
