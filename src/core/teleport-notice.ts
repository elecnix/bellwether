// What a teleported agent is told before its first turn (issue #226). The
// notice is the first input its resumed session reads, so it says, in the
// words a person would use, which machine and directory the agent left, which
// it is in now, who sent it and why, and what did not come with it.
import os from 'node:os';
import { LOCAL_HOST } from './machine.ts';
import type { TeleportState } from './teleport-plan.ts';
import type { ModelChange } from './model-map.ts';
import { routeLabel } from './routes.ts';
import type { ChildRoute } from './types.ts';

export interface NoticePlace {
  /** The machine's name as a person knows it. */
  machine: string;
  cwd: string;
}

export interface NoticeInput {
  from: NoticePlace;
  to: NoticePlace;
  /** When the teleport was asked for. */
  at: string;
  /** Who asked for it: the agent's parent, or the agent itself. */
  requester: 'parent' | 'self';
  reason?: string;
  state: TeleportState;
  /** The pair this session runs on at the destination, in place of the one it ran on before. */
  model?: ModelChange;
  /** The route this session runs on, which it keeps at the destination. */
  route?: ChildRoute;
  /** Why the agent's worktree claim did not cross, when it had one (issue #939). */
  claimDropped?: string;
}

/** A host as the notice names it: a saved herdr machine by its label, and this machine by its hostname, since the agent will not be on this machine when it reads it. */
export function machineLabel(host: string): string {
  return host === LOCAL_HOST ? os.hostname() : host;
}

export function teleportNotice(input: NoticeInput): string {
  const before = input.state === 'stopped' ? 'You were stopped, and you' : 'You';
  const why = input.reason ? `, because ${input.reason.replace(/\.$/, '')}` : '';
  const model = input.model
    ? `Your session ran on ${input.model.from} before, and it runs here on ${input.model.to}: ${input.to.machine} does not offer ${input.model.from}, and ${input.requester === 'self' ? 'the person who asked for this teleport' : 'your parent'} chose ${input.model.to} in its place. The change is on your record and in teleport.log.`
    : undefined;
  const route = input.route ? `You still run on route ${routeLabel(input.route)}: ${input.to.machine} starts you behind the launcher its own routes file defines for it.` : undefined;
  return [
    `${before} were teleported from machine ${input.from.machine}, directory ${input.from.cwd}, to machine ${input.to.machine}, directory ${input.to.cwd}, at ${input.at}, at ${input.requester === 'self' ? 'your own' : "your parent's"} request${why}.`,
    ...(model ? ['', model] : []),
    ...(route ? ['', route] : []),
    ...(input.claimDropped ? ['', `Retirement will leave ${input.to.cwd} in place: ${input.claimDropped}.`] : []),
    '',
    `Your conversation crossed. Your worktree, the shell jobs you ran and any file outside the session did not cross: ${input.requester === 'self' ? `you prepared ${input.to.cwd} yourself before you asked` : `your parent prepared ${input.to.cwd} for you`}. A background command you started before the teleport will not report back. Check the state of ${input.to.cwd} before you rely on anything you did there.`,
  ].join('\n');
}
