// The doctor line for a relay link to a machine this machine's herdr has no
// saved profile for (issue #850). The relay keeps such a link while a record
// names a live child, a freed child or a departure there, and retries it every
// minute, because herdr sends no event when a person saves a machine: the next
// retry is how the relay learns of one. A retry never helps a machine that was
// never saved, such as the fake machine of a test whose records reached the
// operator's home. So doctor warns, lists each record that keeps the link,
// with its file, and says what ends it.
import path from 'node:path';
import { endingOf } from './link-ending.ts';
import { holderOf } from './holder.ts';
import { hostOf, unsavedMachine } from './machine.ts';
import { registryPath, workflowDir } from './paths.ts';
import type { ParentRecord, RelayHostState } from './types.ts';

/** One record that keeps a link to the machine open. */
interface Holding {
  parent: ParentRecord;
  what: string;
}

/** Each child or freed child, in every record here, that keeps the link to that machine open. */
function holdings(state: Pick<RelayHostState, 'host' | 'target' | 'children'>, parents: readonly ParentRecord[]): Holding[] {
  const there = (host: string): boolean => host === state.host || (state.target !== undefined && host === state.target);
  return parents.flatMap((parent) => [
    ...parent.children.filter((child) => state.children.includes(child.id) || there(hostOf(child))).map((child) => ({ parent, what: `child ${child.name} (${child.id})` })),
    ...(parent.freed ?? []).filter((freed) => there(freed.host)).map((freed) => ({ parent, what: `freed child ${freed.id}` })),
  ]);
}

/** The files a record keeps: its registry file, and a workflow's directory when a workflow holds it. */
function filesOf(parent: ParentRecord, home: string): string[] {
  const files = [registryPath(parent.id, home)];
  try {
    const holder = holderOf(parent);
    if (holder.kind === 'workflow') files.push(workflowDir(holder.workflowId, home));
  } catch {
    // A record written wrong still has its registry file to name.
  }
  return files;
}

/**
 * The warning for a link whose last error says herdr has no saved machine by
 * that name, or undefined for any other link.
 */
export function describeUnsavedMachine(state: RelayHostState, parents: readonly ParentRecord[], home: string): string | undefined {
  const ending = endingOf(state);
  if (!ending || ending.stopped) return undefined;
  const machine = unsavedMachine(ending.text);
  if (!machine) return undefined;
  const held = holdings(state, parents);
  const byRecord = new Map<string, { parent: ParentRecord; what: string[] }>();
  for (const { parent, what } of held) {
    const entry = byRecord.get(parent.id) ?? { parent, what: [] };
    entry.what.push(what);
    byRecord.set(parent.id, entry);
  }
  const records = [...byRecord.values()].map(({ parent, what }) => `${what.join(', ')} of ${parent.id} (${filesOf(parent, home).join(' and ')})`);
  const holders = records.length ? `The records that keep it open: ${records.join('; ')}.` : `No record in ${path.join(home, 'parents')} names it now, and the link closes at the next pass.`;
  return (
    `relay ${state.host}: herdr on this machine has no saved machine ${machine}, so the relay cannot reach it, and it has retried every minute, ${state.attempts} attempt(s) since ${state.since}. ` +
    `${holders} If the machine is real, save it with herdr machine add and the next retry connects. Otherwise those records are left over, for instance from a test run without its isolation preload: remove the files named here, then run bellwether drain, and the relay closes the link.`
  );
}
