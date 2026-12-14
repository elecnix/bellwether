// A pane whose holder no longer runs. A parent session that ended without
// retiring keeps its record, and the record keeps its children, so a child that
// still runs in its pane stays held by a session nobody can reach. Until this
// module, agent_adopt refused such a pane forever, and the topology drew the
// child with no live parent above it.
//
// The holder counts as alive on any sign of life: a connection to this
// machine's daemon, its session in a pane herdr lists, or a pane herdr lists
// under the record's pane id with a session herdr does not name. Only a holder
// with none of these is dead, and only then does an adoption take the child.
// The child moves to the adopter as a retiring parent's children move
// (`adoptHeld` in src/core/disposition.ts), so it keeps its id, its files and
// the parent_report path its adapter already names. Nothing marks it exited,
// because it never stopped running.
import { withChildLock } from './child-lock.ts';
import { adoptHeld } from './disposition.ts';
import type { HerdrPane } from './herdr-client.ts';
import { runEnds } from './incarnation.ts';
import { archiveChild } from './exited.ts';
import { keepsBriefs } from './brief-history.ts';
import { sameSession } from './pane-fate.ts';
import { readParent, removeChild } from './registry.ts';
import { sessionOf } from './holder.ts';
import type { ChildRecord, ParentRecord } from './types.ts';

/** Whether a parent session runs, and the evidence for that answer. */
export type HolderLife = { alive: boolean; why: string };

/** What a caller can read about a parent session: its connection to this daemon, and the agents its herdr lists. */
export interface HolderView {
  connected: boolean;
  /** The agents of the herdr the session said hello from. Undefined when herdr could not be read. */
  agents: readonly HerdrPane[] | undefined;
}

/**
 * Whether a parent session that holds a child still runs. Every doubt answers
 * alive, because a wrong answer the other way takes a child from a session that
 * still supervises it.
 */
export function holderLife(parent: Pick<ParentRecord, 'id' | 'paneId' | 'releasedAt' | 'restartRequestedAt' | 'crossing'> & Parameters<typeof sessionOf>[0], view: HolderView): HolderLife {
  // A workflow's record has no session for herdr to list: src/core/workflows.ts says when the workflow ends, never herdr.
  const holder = sessionOf(parent);
  if (!holder) return { alive: true, why: `a workflow holds the record ${parent.id}, and only its end frees its steps` };
  if (view.connected) return { alive: true, why: `session ${parent.id} is connected to this machine's daemon` };
  if (parent.releasedAt) return { alive: true, why: `another machine serves the record of session ${parent.id}` };
  if (parent.restartRequestedAt) return { alive: true, why: `session ${parent.id} waits on a restart it asked for` };
  if (parent.crossing) return { alive: true, why: `session ${parent.id} is crossing to another machine` };
  if (!view.agents) return { alive: true, why: `herdr could not be read to see whether session ${parent.id} runs` };
  const running = view.agents.find((pane) => sameSession(pane.agentSessionId, holder.session));
  if (running) return { alive: true, why: `herdr lists session ${parent.id} in pane ${running.paneId}` };
  const own = parent.paneId ? view.agents.find((pane) => pane.paneId === parent.paneId) : undefined;
  if (own && !own.agentSessionId) return { alive: true, why: `herdr lists an agent in pane ${own.paneId}, the pane of session ${parent.id}, without naming its session` };
  const where = own
    ? `, because its pane ${parent.paneId} runs another session`
    : parent.paneId
      ? ` and no pane ${parent.paneId}`
      : '';
  return { alive: false, why: `herdr lists no pane that runs session ${parent.id}${where}, and no connection to this machine's daemon is open for it` };
}

/** How a caller learns whether a parent session runs. The daemon reads its own connections and the herdr of the session's record. */
export interface HolderCheck {
  /** The whole answer, which may read herdr. */
  life: (parent: ParentRecord) => Promise<HolderLife>;
  /** The connection half alone, asked again with no await before the write, so a session that says hello meanwhile keeps its child. */
  connected: (parentId: string) => boolean;
}

/** What an adoption took from a holder that no longer runs. */
export interface TakenFrom {
  parentId: string;
  childId: string;
  why: string;
}

/**
 * The record still says what the check read: the same parent holds the same
 * child, live, its session has not connected since, and it stands for the
 * session the pane runs now. A record that names another session is stale, and
 * taking it would hand the adopter a child the pane contradicts, so it stays
 * with its parent as it does today.
 */
function unchanged(parentId: string, child: ChildRecord, session: string | undefined, connected: (parentId: string) => boolean): { parent: ParentRecord; child: ChildRecord } | undefined {
  if (connected(parentId)) return undefined;
  const parent = readParent(parentId);
  const current = parent?.children.find((entry) => entry.id === child.id);
  if (!parent || !current || current.exitedAt || current.paneId !== child.paneId) return undefined;
  if (session && current.session?.value && !sameSession(current.session.value, session)) return undefined;
  return { parent, child: current };
}

/**
 * Move the child a dead parent holds to the adopter, under the child's lock, so
 * no resume, restart or retirement works on it meanwhile. The adopter's
 * registry is written before the dead one drops the child, so a crash between
 * the two writes leaves it held. Answers undefined, with nothing written, when
 * the holder runs or the record changed after the check.
 */
export async function takeFromDeadHolder(owner: { parent: ParentRecord; child: ChildRecord }, adopter: ParentRecord, session: string | undefined, life: HolderLife, connected: (parentId: string) => boolean, log?: (message: string) => void): Promise<{ child: ChildRecord; taken: TakenFrom } | undefined> {
  if (life.alive) return undefined;
  return withChildLock(owner.child.id, `${owner.child.name} (child ${owner.child.id})`, 'adopt from a parent that no longer runs', async () => {
    const found = unchanged(owner.parent.id, owner.child, session, connected);
    if (!found) return undefined;
    adoptHeld(adopter, found.parent, found.child);
    log?.(`adopt: pane ${found.child.paneId}: session ${adopter.id} takes ${found.child.name} (child ${found.child.id}) from session ${found.parent.id}, which no longer runs: ${life.why}`);
    const child = readParent(adopter.id)?.children.find((entry) => entry.id === found.child.id) ?? found.child;
    return { child, taken: { parentId: found.parent.id, childId: found.child.id, why: life.why } };
  });
}

/**
 * Release the child a dead parent here holds, for a parent on another machine
 * that adopts its pane. That parent's registry is on its own machine, so the
 * record cannot move there: the claim that machine asks for is written first,
 * by `claim`, under the child's own id, and the dead parent's record then moves
 * to its archive, ended by the adoption, where a person can still read it.
 */
export async function releaseToFarAdopter<T>(owner: { parent: ParentRecord; child: ChildRecord }, adopter: string, session: string | undefined, life: HolderLife, connected: (parentId: string) => boolean, claim: (childId: string) => T, log?: (message: string) => void): Promise<{ answer: T; taken: TakenFrom } | undefined> {
  if (life.alive) return undefined;
  return withChildLock(owner.child.id, `${owner.child.name} (child ${owner.child.id})`, 'adopt from a parent that no longer runs', async () => {
    const found = unchanged(owner.parent.id, owner.child, session, connected);
    if (!found) return undefined;
    const answer = claim(found.child.id);
    const at = new Date().toISOString();
    const ended: ChildRecord = { ...found.child };
    runEnds(ended, { at, paneEnd: { pane: found.child.paneId, ...(found.child.workspaceId ? { workspaceId: found.child.workspaceId } : {}), how: 'taken-over', at, reason: `session ${adopter} on another machine adopted the pane, because ${life.why}` } });
    archiveChild(found.parent.id, ended, { unreadBrief: keepsBriefs(ended) });
    removeChild(found.parent.id, found.child.id);
    log?.(`relay-adopt: pane ${found.child.paneId}: session ${adopter} on another machine takes ${found.child.name} (child ${found.child.id}) from session ${found.parent.id}, which no longer runs: ${life.why}`);
    return { answer, taken: { parentId: found.parent.id, childId: found.child.id, why: life.why } };
  });
}
