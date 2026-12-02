// Whether the pi on PATH is one a lab case may run. A lab case loads
// Bellwether's pi extension into whichever pi the shell finds first, so a
// stale pi earlier on PATH, such as 0.61.1 from ~/node_modules/.bin, would run
// the case against an API the extension is not written for and fail in a place
// that points at the code under test. The check answers the resolved path
// together with its version, or a reason the case states when it skips.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { compareVersions } from '../../src/daemon/handover.ts';

const run = promisify(execFile);

/**
 * The oldest pi the lab's extension is written against. pi 0.84.4 added
 * `ui_prompt_start` and `ui_prompt_end`, the newest events the extension
 * registers, and its changelog dates `session_info_changed` to 0.80.3, so an
 * older pi runs a session whose dialogs Bellwether cannot see.
 */
export const PI_LAB_FLOOR = '0.84.4';

/** A harness the lab may run. */
export interface LabHarness {
  readonly skip: false;
  readonly binary: string;
  readonly version: string;
}

/** Why the lab may not run a harness, in a sentence the case prints when it skips. */
export type Unavailable = { readonly skip: string };

/**
 * The named binary on PATH, when its version is at or past the floor: its
 * resolved path and version, or the reason the case skips.
 */
export async function labHarness(name: string, floor: string, what: string, env: NodeJS.ProcessEnv = process.env): Promise<LabHarness | Unavailable> {
  const binary = onPath(name, env);
  if (binary === undefined) return { skip: `no ${name} on PATH` };
  let printed: string;
  try {
    const { stdout, stderr } = await run(binary, ['--version'], { timeout: 15_000, env });
    printed = `${stdout}${stderr}`;
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    const said = `${failure.stdout ?? ''}${failure.stderr ?? ''}`.trim() || failure.message || 'no output';
    return { skip: `${name} at ${binary} would not report its version: ${firstLine(said)}` };
  }
  const version = printed.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0];
  if (version === undefined) return { skip: `${name} at ${binary} printed no version: ${firstLine(printed.trim())}` };
  const order = compareVersions(version, floor);
  if (order === undefined) return { skip: `${name} at ${binary} reported ${version}, which is not a version` };
  if (order < 0) return { skip: `${name} ${version} at ${binary} is older than ${floor}, ${what}` };
  return { skip: false, binary, version };
}

/** Whether the pi on PATH may run the lab's pi cases. */
export function piAvailability(env: NodeJS.ProcessEnv = process.env): Promise<LabHarness | Unavailable> {
  return labHarness('pi', PI_LAB_FLOOR, 'the oldest pi the lab\'s extension is written against', env);
}

/** The executable `name` in one of the PATH directories, or undefined, as a shell would resolve it. */
function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function firstLine(text: string): string {
  return text.split('\n')[0]?.trim() ?? '';
}
