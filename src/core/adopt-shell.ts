// Adopting a pane from a session's own shell (issue #575).
//
// A session that started before the operator's settings loaded Bellwether's
// adapter holds no agent_adopt, and nothing adds one while it runs: a harness
// loads a Bellwether server or extension only at its start. Its shell knows
// the child id the session reports under, and that id is what proves which
// session asks, exactly as `bellwether report --child` proves who a report
// comes from. The pane the session adopts becomes a child in that session's
// own registry rather than in its parent's, so the tree keeps the shape it
// had and the session's parent reads the new child beneath it.
//
// The registry goes where the session runs, so this verb serves a session that
// runs on this machine, with a record in this machine's registry. One that runs
// on another machine keeps its registry there, and this machine cannot write it.
import type { GatewayReport } from './gateway.ts';
import type { HerdrClient } from './herdr-client.ts';
import { adoptPane, adoptTarget, adoptedReach, type AdoptResult } from './adopt.ts';
import { emptyParent, parentId, readParent, saveParent } from './registry.ts';
import { localParentOf } from './report.ts';
import { readRelayRecord } from './relay-records.ts';
import { sessionIdentity } from './session-identity.ts';
import { localMachineId } from './machine-identity.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { sameSessionSpelling } from './peers.ts';
import { herdrLink } from './spawn.ts';
import type { ChildRecord, Harness, ParentRecord } from './types.ts';
import type { SessionReach } from './adopted-session.ts';
import type { PaneClaim } from './pane-claims.ts';
import type { NextStart } from './next-start.ts';
import { ownPaneFields, type OwnPane } from './herdr-link.ts';

/** What a shell tells the daemon about the session that ran it. */
export interface AdoptingShell extends OwnPane {
  /** The child id the session reports under. */
  childId: string;
  /** The herdr pane this shell runs in, which a child id of another session's does not match. */
  paneId?: string;
  workspaceId?: string;
}

/** The session a shell stands for, and the registry its new child goes into. */
export interface AdoptingSession {
  /** The session's own registry: the one its adopted children and its spawns land in. */
  registry: ParentRecord;
  /** True when this call made the registry, because the session never had one. */
  created: boolean;
  /** The session's record in its own parent's registry. */
  child: ChildRecord;
  /** The pane the session runs in, as its record names it. */
  paneId?: string;
}

/** A session cannot adopt its way into a loop: the panes above it are out of bounds. */
export interface PaneAbove {
  paneId: string;
  /** What the reader calls it: the label its registry carries, or the registry id. */
  name: string;
}

/**
 * The session a shell stands for, from the child id it names. An id this
 * machine's registry holds, whose session runs here, is what proves which
 * session asked; anything else is refused by name, so no shell adopts on
 * another session's id.
 */
export function adoptingSession(shell: AdoptingShell, seen: { sessionInPane?: string } = {}): AdoptingSession {
  const local = localParentOf(shell.childId);
  if (!local) refuseUnheld(shell.childId);
  const { parent, child } = local;
  if (child.exitedAt) throw new Error(`Child ${child.id} (${child.name}) exited at ${child.exitedAt}, so its session does not run and nothing adopted anything: a session adopts from its own shell while it runs.`);
  refuseAnotherPane(child, shell.paneId, seen.sessionInPane);
  const host = hostOf(child);
  if (host !== LOCAL_HOST) throw new Error(`Child ${child.id} (${child.name}) runs on machine ${host}, and the registry its own children belong in is that machine's own: a shell here cannot write it. Nothing was adopted. Run the adopt on machine ${host}.`);
  if (!child.session) throw new Error(`The record of child ${child.id} (${child.name}) names no harness session, so this machine cannot tell which registry the session's own children belong to: herdr reports the session when the pane runs its harness. Nothing was adopted.`);
  const session = sessionIdentity(child.session.value);
  // A child record spells its harness as a string; the registry keys it as the harness's own name.
  const harness = child.harness as Harness;
  const id = parentId(harness, session);
  const existing = readParent(id);
  const registry =
    existing ??
    saveParent(
      emptyParent(harness, session, child.cwd ?? parent.cwd, {
        host: LOCAL_HOST,
        machineId: localMachineId(),
        depth: child.depth,
        childId: child.id,
        ...(child.maxDepth === undefined ? {} : { maxDepth: child.maxDepth }),
        ...(child.paneId ? { paneId: child.paneId } : {}),
        ...(shell.workspaceId ? { workspaceId: shell.workspaceId } : {}),
        ...ownPaneFields(shell),
      }),
    );
  return { registry, created: !existing, child, ...(child.paneId ? { paneId: child.paneId } : {}) };
}

/** The panes above a session in the tree: its parent's, and each one above that. */
export function panesAbove(childId: string): PaneAbove[] {
  const above: PaneAbove[] = [];
  let id: string | undefined = childId;
  for (let hops = 0; id && hops < 32; hops += 1) {
    const found = localParentOf(id);
    if (!found) break;
    const paneId = found.parent.paneId;
    if (paneId && !above.some((entry) => entry.paneId === paneId)) above.push({ paneId, name: found.parent.label ?? found.parent.id });
    id = found.parent.childId;
  }
  return above;
}

/** The refusal for adopting a pane of the adopter itself, or of a session above it, which would make the tree a loop. */
export function adoptRefusal(pane: { paneId: string; agentSessionId?: string }, adopting: AdoptingSession): string | undefined {
  const own = adopting.paneId ?? adopting.registry.paneId;
  const who = adopting.child.name;
  if (own && pane.paneId === own) return `Pane ${pane.paneId} is the pane ${who} runs in, so it cannot adopt it: a session adopts panes other than its own.`;
  // A resume by hand leaves the record on the old pane, and herdr still knows which session runs here.
  const session = adopting.child.session?.value;
  if (session && pane.agentSessionId && sameSessionSpelling(session, pane.agentSessionId)) return `Pane ${pane.paneId} runs the session ${who} itself runs, so it cannot adopt it: a session adopts panes other than its own.`;
  const found = panesAbove(adopting.child.id).find((entry) => entry.paneId === pane.paneId);
  if (!found) return undefined;
  return `Pane ${pane.paneId} is the pane of ${found.name}, which ${who} reports to, so adopting it would make the tree a loop: ${who} would be its parent's parent. Nothing was adopted.`;
}

/** What the shell verb needs from the daemon, so the act reads the same from a test as from the daemon. */
export interface AdoptShellHooks {
  /** Whether a Bellwether adapter from a pane of this machine is connected, and how new it is. */
  sessionReach?: (paneId: string) => SessionReach;
  /** The gateway the adapter connected from a pane reports. */
  sessionGateway?: (paneId: string) => GatewayReport | undefined;
  /** Whether this session's own adapter is connected, so its watcher covers the child at once. */
  watched?: (registryId: string) => boolean;
  /** Ask the daemon on a pane's machine to record the adoption, over the relay connection. */
  claim?: (host: string, claim: PaneClaim) => Promise<{ childId: string; held: boolean; session?: SessionReach; messages?: boolean; nextStart?: NextStart }>;
  /** Tell the session's own service to watch a child that arrived in its registry. */
  adopted?: (registryId: string, childId: string) => void;
  log?: (message: string) => void;
}

/**
 * Adopt a pane for the session a shell stands for: resolve that session, then
 * run the same adoption `agent_adopt` runs, with the session's own registry as
 * the parent. The reply is written for the session that ran the command, since
 * its model reads it and nothing else will.
 */
export async function adoptFromShell(client: HerdrClient, shell: AdoptingShell & { target: string; name?: string; machine?: string }, hooks: AdoptShellHooks = {}): Promise<string> {
  // A record can name the pane a session left, as after a resume by hand, so herdr's own answer for the shell's pane decides that case.
  const adopting = adoptingSession(shell, { ...(shell.paneId ? { sessionInPane: await paneSession(client, shell.paneId) } : {}) });
  const parsed = adoptTarget(shell.target, shell.machine);
  const answer = await adoptPane(client, adopting.registry, {
    target: parsed.target,
    host: parsed.host,
    ...(shell.name ? { name: shell.name } : {}),
    ...(hooks.sessionReach ? { sessionReach: hooks.sessionReach } : {}),
    ...(hooks.sessionGateway ? { sessionGateway: hooks.sessionGateway } : {}),
    ...(hooks.claim ? { claim: hooks.claim } : {}),
    forbid: (pane) => adoptRefusal(pane, adopting),
  });
  hooks.log?.(`adopt ${answer.child.name} (${answer.child.id}) in pane ${answer.child.paneId} of session ${adopting.registry.id}${answer.already ? ', which already held it' : ''}`);
  if (!answer.already) hooks.adopted?.(adopting.registry.id, answer.child.id);
  return adoptionLines(answer, adopting, parsed.host, hooks);
}

/** What the session that ran the command reads: the child, its registry, and what its parent now sees. */
function adoptionLines(answer: AdoptResult, adopting: AdoptingSession, host: string, hooks: AdoptShellHooks): string {
  const { child } = answer;
  if (answer.already) return `${child.name} in pane ${child.paneId} is already a child of this session, as ${child.id}.`;
  const where = host === LOCAL_HOST ? '' : ` on machine ${host}`;
  const lines = [
    `Adopted ${child.name}, a ${child.kind} agent${where} in pane ${child.paneId}, as child ${child.id}.`,
    `Its record is in this session's own registry, ${adopting.registry.id}${adopting.created ? ', which this call made' : ''}, so the session you report to reads it beneath you and your own children keep landing there.`,
    adoptedReach(answer.session, host, answer.messages, child.kind, child),
  ];
  if (!(hooks.watched?.(adopting.registry.id) ?? false)) lines.push(`This session holds no Bellwether adapter, so no watcher covers ${child.name} yet: its status changes reach nobody until this session starts one. Its record stands, and the session you report to reads it either way.`);
  lines.push(`The children this session holds: \`bellwether list --parent ${adopting.registry.id}\`.`);
  lines.push(`herdr link: ${herdrLink('pane', child.paneId)}`);
  return lines.join('\n');
}

/** The harness session herdr reports in a pane, which says whether a moved session still stands behind a shell. */
async function paneSession(client: HerdrClient, paneId: string): Promise<string | undefined> {
  try {
    const agents = await client.agentList();
    return agents.find((pane) => pane.paneId === paneId)?.agentSessionId;
  } catch {
    // A herdr that cannot answer leaves the record as the only proof.
    return undefined;
  }
}

/**
 * A child id proves the session in the pane the shell runs in, and no other
 * (issue #575). The record's pane settles it, and so does herdr reporting the
 * same session in the shell's pane, which a resume by hand leaves behind: a
 * session herdr moved keeps its child id.
 */
function refuseAnotherPane(record: Pick<ChildRecord, 'id' | 'name' | 'paneId' | 'session'>, callerPaneId: string | undefined, sessionInPane: string | undefined): void {
  if (!callerPaneId || !record.paneId || record.paneId === callerPaneId) return;
  if (sessionInPane && record.session && sameSessionSpelling(record.session.value, sessionInPane)) return;
  throw new Error(`Child ${record.id} (${record.name}) runs in pane ${record.paneId}, and this shell names pane ${callerPaneId}, so the child id proves nothing about the session in pane ${callerPaneId}. Nothing was adopted: a shell adopts with the child id of the session whose pane it runs in.`);
}

/** Why an id no registry here holds proves nothing, and where such a session's record does live. */
function refuseUnheld(childId: string): never {
  const relay = readRelayRecord(childId);
  if (relay && !relay.retiredAt) {
    throw new Error(`Child ${childId} (${relay.name}) belongs to a parent on another machine, which holds the record that says where the session sits in the tree. This machine keeps only a relay record of it, and a shell here cannot write that session's own registry, so nothing was adopted: run the adopt on the machine the session runs on, where its registry is.`);
  }
  throw new Error(`no Bellwether record on this machine holds child ${childId}, so it proves nothing about the session that ran this command. A shell adopts with the child id its session reports under, the one \`bellwether report --child\` takes. Nothing was adopted.`);
}
