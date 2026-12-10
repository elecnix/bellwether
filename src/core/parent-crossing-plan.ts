// The decisions a parent session's crossing makes, as pure functions, so a
// unit case reads them without a daemon, a herdr or a second machine.
//
// The order is the one model/ParentCrossing.tla fixes (issues #235, #383):
//
//   1. reach    the destination must contact every machine that runs a child,
//               or the whole move is refused, by machine, before any copy;
//   2. ask      the destination writes the list the source sends and verifies
//               the copy, so it can take the tree without the source;
//   3. relay    the source writes a relay record for each child its registry
//               listed, so the reports wait there for the destination;
//   4. release  the source marks its record released: its registry stops
//               listing the tree and its doctor stops printing it;
//   5. take     the destination's record becomes the live one, marked taken,
//               and it starts the session the copy resumes;
//   6. tell     it tells every child machine which machine serves the tree;
//   7. commit   with every machine told, the mark goes.
//
// Each step is separated from the next by a write the next daemon can read, so
// a daemon that stops leaves a state the model names: the source still serves,
// or the destination holds a verified copy and finishes.
import { holderIfWhole } from './holder.ts';
import { hostOf } from './machine.ts';
import type { CrossList, CrossStage } from './types.ts';
import type { ParentRecord } from './types.ts';

/** The stages a crossing passes, in order. A record keeps the last one it finished. */
export const CROSS_STAGES: readonly CrossStage[] = ['checked', 'copied', 'relayed', 'stopped', 'released', 'taken', 'started', 'told', 'committed'];

/** How far a crossing got, by the index of its stage, or -1 for a crossing that never started. */
export function stageIndex(stage: CrossStage | undefined): number {
  return stage ? CROSS_STAGES.indexOf(stage) : -1;
}

/** Whether a stage comes before another, used by the rollback and by the recovery. */
export function before(a: CrossStage | undefined, b: CrossStage): boolean {
  return stageIndex(a) < stageIndex(b);
}

/** The machines that run this tree's children, with the child ids on each, as the tells need them. */
export function childMachines(record: ParentRecord): { host: string; ids: string[] }[] {
  const byHost = new Map<string, string[]>();
  for (const child of record.children) {
    if (child.exitedAt) continue;
    const host = hostOf(child);
    const ids = byHost.get(host) ?? [];
    ids.push(child.id);
    byHost.set(host, ids);
  }
  return [...byHost.entries()].map(([host, ids]) => ({ host, ids }));
}

/** The machines the destination must be able to contact: every one that runs a child, other than itself. */
export function reachTargets(record: ParentRecord, destination: string): string[] {
  return childMachines(record)
    .map((entry) => entry.host)
    .filter((host) => host !== destination);
}

/** The refusal that names a machine the destination could not contact. One machine, by name. */
export function unreachableRefusal(destination: string, unreachable: readonly string[]): string | undefined {
  if (!unreachable.length) return undefined;
  const named = unreachable.map((host) => `machine ${host}`).join(', ');
  return `machine ${destination} cannot contact ${named}, which runs a child of this session, so the whole move was refused before anything was copied. Nothing moved, and this session was not stopped.`;
}

/** What the crossing refuses from the record and the destination alone, before any machine is read. */
export interface ParentCrossFacts {
  parentId: string;
  record: ParentRecord;
  target: string;
  /** The directory it resumes in at the destination, which must already exist there. */
  cwd: string;
  /** Why the target cannot take it, such as a probe that failed or a folder that is gone. */
  targetRefused?: string;
}

export function parentCrossRefusals(facts: ParentCrossFacts): string[] {
  const { record, target } = facts;
  const refusals: string[] = [];
  if (record.releasedAt) {
    refusals.push(`session ${record.id} was moved to machine ${record.releasedTo ?? 'another machine'}, and this record is the one it left; nothing moved.`);
  }
  if (record.crossing) {
    refusals.push(`a crossing of session ${record.id} to machine ${record.crossing.stage === 'taken' ? 'another machine' : record.crossing.from} is under way at stage ${record.crossing.stage}, so this one changed nothing. Bellwether doctor names it; let the next daemon finish or undo it.`);
  }
  const holder = holderIfWhole(record);
  if (holder?.kind === 'workflow') {
    refusals.push(`record ${record.id} belongs to the workflow ${holder.workflowId}, which runs no session to resume on machine ${target}; a workflow stays on the machine that started it.`);
  } else if (!holder) {
    refusals.push(`session ${record.id} names no harness session, so there is nothing to resume on machine ${target}.`);
  }
  if (facts.targetRefused) refusals.push(facts.targetRefused);
  return refusals;
}


/** The reply a parent hears when its crossing is accepted: the steps, and what to prepare. */
export function crossingReply(record: ParentRecord, target: string, cwd: string, boundMs: number): string {
  const seconds = boundMs >= 60_000 && boundMs % 60_000 === 0 ? `${boundMs / 60_000} min` : `${(boundMs / 1000).toFixed(1)} s`;
  return [
    `This session moves to machine ${target}, in folder ${cwd}, once this turn ends, within ${seconds}. Bellwether copies its conversation and its list there, gives each child of this session a relay record on the machine it runs on, releases this machine's record, and starts the session there, where it carries on.`,
    `Prepare the folder before the turn ends: Bellwether carries the conversation, never the worktree or the shell jobs. When the turn does not end within the bound, or a child machine cannot be contacted from ${target}, nothing moves and this session keeps running here.`,
  ].join('\n');
}

/** Why the destination cannot run the pi session on the provider and model it uses there, or undefined. */
export function piPairRefusal(pair: { provider: string; model: string } | undefined, target: { models?: { provider: string; model: string }[]; error?: string; file?: string; where: string }): string | undefined {
  if (!pair) return undefined;
  const label = `${pair.provider}/${pair.model}`;
  if (target.error) return `this session uses the pi provider and model ${label}, and Bellwether could not read the pairs ${target.where} offers: ${target.error}. Nothing moved.`;
  if (!target.models || !target.models.length) {
    return `this session uses the pi provider and model ${label}, and ${target.where} offers no pi pair at all. Log pi in to a provider there with /login, or add provider ${pair.provider} with model ${pair.model} to ${target.file ?? 'that machine\'s models file'} there, with its key, then ask again. Nothing moved.`;
  }
  if (!target.models.some((entry) => entry.provider === pair.provider && entry.model === pair.model)) {
    return `this session uses the pi provider and model ${label}, and ${target.where} does not offer it. Add provider ${pair.provider} with model ${pair.model} to ${target.file ?? 'that machine\'s models file'} there, with its key, then ask again. Nothing moved.`;
  }
  return undefined;
}

/** The child ids a child machine's relay records need to carry the new owner, per host. */
export function tellByHost(list: CrossList): { host: string; ids: string[] }[] {
  return list.machines;
}
