// The fleet's topology, and what changed in it (issue #332). A topology is
// what the daemon already knows: every session whose record it writes, every
// child those sessions hold on any machine, every child they freed into a
// peer, and every relay link it keeps open. Two of them, taken before and
// after a change, give the deltas an observer receives, so the stream has no
// second implementation of the facts to drift from the registry.
//
// This module is pure: the records, the link states and the clock come in as
// arguments, which is how the model and the tests state what changed.
import { holderOf } from './holder.ts';
import { acquiredBy, heldByAdoption } from './authority.ts';
import { endingOf } from './link-ending.ts';
import type { Departure, ParentRecord, RelayHostState } from './types.ts';

/** What the daemon holds about one session, for the topology. */
export interface TopologySession {
  id: string;
  harness: string;
  host: string;
  cwd: string;
  depth: number;
  /** The child id it has under its own parent, when it is a Bellwether child. */
  childId?: string;
  /** The address a freeing gave it, when its parent let it go. */
  peerAddress?: string;
  paneId?: string;
  /**
   * The pane herdr last reported for the session, when the record followed it
   * there (issue #479). A viewer reads `paneId` as where the session runs.
   */
  paneFollowed?: { from?: string; to: string; at: string };
  /**
   * Set when herdr lists no pane for the session and no connection is open for
   * it, with the pane it last ran in. `paneId` keeps that pane, so a reader that
   * draws a session in a pane reads `ended` first (issue #479).
   */
  ended?: { pane: string; at: string };
  /** The name the session's own harness gives it, when it reported one. A session no harness named, and a record from an older release, carries none. */
  agentName?: string;
  connected: boolean;
}

/** One child as its parent's record holds it. */
export interface TopologyChild {
  id: string;
  parentId: string;
  parentSession: string;
  name: string;
  kind: string;
  harness: string;
  host: string;
  /** How it came under this parent: a spawn, an adoption, or a resume. */
  origin: 'spawn' | 'adopt' | 'resume';
  /** Whether the parent holds it by adoption now, from `heldByAdoption`, which is authority's to say. */
  held: 'started' | 'adopted';
  state: 'live' | 'moving' | 'exited';
  paneId?: string;
  /** The place it last left, when a move or a teleport took it away. */
  movedFrom?: Departure;
  crossingFailed?: { at: string; from: string; to: string; error: string };
  /** When Bellwether last started its harness itself, which a spawn or a resume knows and an adoption does not. */
  launchedAt?: string;
  startedAt: string;
  exitedAt?: string;
}

/** One agent a session freed, now a peer with an address. */
export interface TopologyPeer {
  id: string;
  formerParentId: string;
  name: string;
  kind: string;
  host: string;
  paneId?: string;
  freedAt: string;
}

/** One machine this daemon holds a connection to. */
export interface TopologyLink {
  host: string;
  status: RelayHostState['status'];
  since: string;
  /** Why the newest connection failed, when it failed. A close that was meant is a stop instead (issue #432). */
  lastError?: string;
  lastStoppedAt?: string;
  lastStopReason?: string;
}

export interface Topology {
  sessions: TopologySession[];
  children: TopologyChild[];
  peers: TopologyPeer[];
  links: TopologyLink[];
}

/** What a snapshot is taken from: the daemon's registry, its relay links, and the sessions connected now. */
export interface TopologyInput {
  parents: readonly ParentRecord[];
  links: readonly TopologyLink[];
  /** The sessions connected to the daemon, with the moment each connection opened. */
  sessions: readonly { parentId: string; connectedAt: string }[];
  /** The clock a change without a time of its own reads. */
  now?: () => number;
}

export type TopologyEventKind =
  | 'session-connected'
  | 'session-left'
  | 'session-moved'
  | 'session-ended'
  | 'child-spawned'
  | 'child-adopted'
  | 'child-exited'
  | 'child-moved'
  | 'crossing-failed'
  | 'pane-claimed'
  | 'pane-lost'
  | 'child-freed'
  | 'machine-reachable'
  | 'machine-lost';

/** What changed, in the words a person reads and the facts a program needs. */
export interface TopologyEvent {
  kind: TopologyEventKind;
  /** The moment the record says the change happened. */
  at: string;
  /** The session that holds the child, or whose own connection changed. A machine event names none. */
  parentId?: string;
  /** The parent's harness session, when the event concerns a child. */
  parentSession?: string;
  childId?: string;
  /** Every machine the change touches: the child's, or both ends of a move. */
  hosts: string[];
  /** The machine the event is mainly about, which a scope reads. */
  host?: string;
  paneId?: string;
  /** What changed from, such as the pane or the machine the child left. */
  from?: string;
  /** What changed to. */
  to?: string;
  /** One line for a person, naming who is whose child, where, and when. */
  text: string;
}

const LOCAL = 'local';

function iso(now: () => number): string {
  return new Date(now()).toISOString();
}

function hostOf(host: string | undefined): string {
  return host && host.length ? host : LOCAL;
}

/** Build the topology the daemon holds now, in one deterministic order. */
export function topologyOf(input: TopologyInput): Topology {
  const connected = new Map(input.sessions.map((entry) => [entry.parentId, entry.connectedAt]));
  const sessions: TopologySession[] = [];
  const children: TopologyChild[] = [];
  const peers: TopologyPeer[] = [];
  for (const parent of [...input.parents].sort((a, b) => a.id.localeCompare(b.id))) {
    // A workflow's record has no harness and no session: it shows as the workflow that holds its steps.
    const holder = holderOf(parent);
    sessions.push({
      id: parent.id,
      harness: holder.kind === 'session' ? holder.harness : holder.kind,
      host: hostOf(parent.host),
      cwd: parent.cwd,
      depth: parent.depth,
      ...(parent.childId ? { childId: parent.childId } : {}),
      ...(parent.peerAddress ? { peerAddress: parent.peerAddress } : {}),
      ...(parent.paneId ? { paneId: parent.paneId } : {}),
      ...(parent.paneFollowed ? { paneFollowed: parent.paneFollowed } : {}),
      ...(parent.paneEnd && parent.paneId ? { ended: { pane: parent.paneId, at: parent.paneEnd.at } } : {}),
      ...(parent.agentName ? { agentName: parent.agentName } : {}),
      connected: connected.has(parent.id),
    });
    for (const child of [...parent.children].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
      const state: TopologyChild['state'] = child.moving ? 'moving' : child.exitedAt ? 'exited' : 'live';
      children.push({
        id: child.id,
        parentId: parent.id,
        parentSession: holder.kind === 'session' ? `${holder.harness}:${holder.session}` : holder.kind === 'workflow' ? `workflow:${holder.workflowId}` : `schedule:${holder.scheduleId}`,
        name: child.name,
        kind: child.kind,
        harness: child.harness,
        host: hostOf(child.host),
        origin: acquiredBy(child),
        held: heldByAdoption(child) ? 'adopted' : 'started',
        state,
        ...(child.paneId ? { paneId: child.paneId } : {}),
        ...(child.movedFrom ? { movedFrom: child.movedFrom } : {}),
        ...(child.crossingFailed ? { crossingFailed: { at: child.crossingFailed.at, from: child.crossingFailed.from, to: child.crossingFailed.to, error: child.crossingFailed.error } } : {}),
        ...(child.launchedAt ? { launchedAt: child.launchedAt } : {}),
        startedAt: child.startedAt,
        ...(child.exitedAt ? { exitedAt: child.exitedAt } : {}),
      });
    }
    for (const freed of parent.freed ?? []) {
      peers.push({ id: freed.id, formerParentId: parent.id, name: freed.name, kind: freed.kind, host: hostOf(freed.host), ...(freed.paneId ? { paneId: freed.paneId } : {}), freedAt: freed.freedAt });
    }
  }
  children.sort((a, b) => a.parentId.localeCompare(b.parentId) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  peers.sort((a, b) => a.formerParentId.localeCompare(b.formerParentId) || a.id.localeCompare(b.id));
  const links: TopologyLink[] = [...input.links]
    .map((link) => ({ host: link.host, status: link.status, since: link.since, ...(link.lastError ? { lastError: link.lastError } : {}), ...(link.lastStoppedAt ? { lastStoppedAt: link.lastStoppedAt } : {}), ...(link.lastStopReason ? { lastStopReason: link.lastStopReason } : {}) }))
    .sort((a, b) => a.host.localeCompare(b.host));
  return { sessions, children, peers, links };
}

function childLabel(child: Pick<TopologyChild, 'name' | 'id'>): string {
  return `${child.name} (${child.id})`;
}

function spawnEvent(child: TopologyChild, kind: 'child-spawned' | 'child-adopted', at: string): TopologyEvent {
  const where = `${child.host}${child.paneId ? ` in pane ${child.paneId}` : ''}`;
  const text = kind === 'child-adopted' ? `session ${child.parentId} adopted ${childLabel(child)} on ${where}` : `child ${childLabel(child)} of session ${child.parentId} appeared on ${where}, running ${child.kind}`;
  return { kind, at, parentId: child.parentId, parentSession: child.parentSession, childId: child.id, hosts: [child.host], host: child.host, ...(child.paneId ? { paneId: child.paneId } : {}), text };
}

/** What changed between two topologies, oldest fact first, and nothing when nothing did. */
export function topologyDelta(before: TopologyInput, after: TopologyInput): TopologyEvent[] {
  const now = after.now ?? before.now ?? Date.now;
  const was = topologyOf(before);
  const is = topologyOf(after);
  const events: TopologyEvent[] = [];

  const sessionsBefore = new Map(was.sessions.map((session) => [session.id, session]));
  for (const session of is.sessions) {
    const earlier = sessionsBefore.get(session.id);
    sessionsBefore.delete(session.id);
    if (earlier && earlier.connected !== session.connected) {
      if (session.connected) {
        const entry = after.sessions.find((candidate) => candidate.parentId === session.id);
        events.push({ kind: 'session-connected', at: entry?.connectedAt ?? iso(now), parentId: session.id, hosts: [session.host], host: session.host, text: `session ${session.id} (${session.harness}) connected on ${session.host}` });
      } else {
        events.push({ kind: 'session-left', at: iso(now), parentId: session.id, hosts: [session.host], host: session.host, text: `session ${session.id} (${session.harness}) left the daemon` });
      }
    }
    if (earlier && earlier.paneId !== session.paneId && session.paneId) {
      const from = earlier.paneId;
      events.push({ kind: 'session-moved', at: session.paneFollowed?.at ?? iso(now), parentId: session.id, hosts: [session.host], host: session.host, paneId: session.paneId, ...(from ? { from } : {}), to: session.paneId, text: `session ${session.id} (${session.harness}) runs in pane ${session.paneId} on ${session.host}${from ? `, where its record named ${from}` : ''}` });
    }
    if (earlier && !earlier.ended && session.ended) {
      events.push({ kind: 'session-ended', at: session.ended.at, parentId: session.id, hosts: [session.host], host: session.host, ...(session.paneId ? { paneId: session.paneId } : {}), from: session.ended.pane, text: `session ${session.id} (${session.harness}) runs in no pane on ${session.host}: its last pane ${session.ended.pane} closed` });
    }
  }
  for (const earlier of sessionsBefore.values()) {
    if (!earlier.connected) continue;
    events.push({ kind: 'session-left', at: iso(now), parentId: earlier.id, hosts: [earlier.host], host: earlier.host, text: `session ${earlier.id} (${earlier.harness}) left the daemon` });
  }

  const childrenBefore = new Map(was.children.map((child) => [`${child.parentId}\n${child.id}`, child]));
  const peersAfter = new Set(is.peers.map((peer) => peer.id));
  const nowIso = iso(now);
  for (const child of is.children) {
    const key = `${child.parentId}\n${child.id}`;
    const earlier = childrenBefore.get(key);
    childrenBefore.delete(key);
    if (!earlier) {
      events.push(spawnEvent(child, child.held === 'adopted' ? 'child-adopted' : 'child-spawned', child.launchedAt ?? child.startedAt));
      continue;
    }
    if (earlier.host !== child.host) {
      const from = child.movedFrom?.host ?? earlier.host;
      events.push({ kind: 'child-moved', at: child.movedFrom?.at ?? nowIso, parentId: child.parentId, parentSession: child.parentSession, childId: child.id, hosts: [...new Set([from, child.host])], host: child.host, from, to: child.host, ...(child.paneId ? { paneId: child.paneId } : {}), text: `${childLabel(child)} moved from ${from} to ${child.host}` });
    }
    if (!earlier.crossingFailed && child.crossingFailed) {
      const crossing = child.crossingFailed;
      events.push({ kind: 'crossing-failed', at: crossing.at, parentId: child.parentId, parentSession: child.parentSession, childId: child.id, hosts: [...new Set([crossing.from, crossing.to])], host: crossing.to, from: crossing.from, to: crossing.to, text: `the crossing of ${childLabel(child)} from ${crossing.from} to ${crossing.to} failed: ${crossing.error}` });
    }
    if (earlier.paneId !== child.paneId) {
      if (child.paneId) {
        events.push({ kind: 'pane-claimed', at: nowIso, parentId: child.parentId, parentSession: child.parentSession, childId: child.id, hosts: [child.host], host: child.host, paneId: child.paneId, ...(earlier.paneId ? { from: earlier.paneId } : {}), to: child.paneId, text: `${childLabel(child)} now runs in pane ${child.paneId} on ${child.host}${earlier.paneId ? `, where it ran in ${earlier.paneId}` : ''}` });
      } else if (earlier.paneId) {
        events.push({ kind: 'pane-lost', at: nowIso, parentId: child.parentId, parentSession: child.parentSession, childId: child.id, hosts: [child.host], host: child.host, from: earlier.paneId, text: `${childLabel(child)} lost its pane ${earlier.paneId} on ${child.host}` });
      }
    }
    if (earlier.state !== child.state) {
      if (child.state === 'exited') events.push({ kind: 'child-exited', at: child.exitedAt ?? nowIso, parentId: child.parentId, parentSession: child.parentSession, childId: child.id, hosts: [child.host], host: child.host, ...(child.paneId ? { paneId: child.paneId } : {}), text: `${childLabel(child)} of session ${child.parentId} exited on ${child.host}` });
      else if (child.state === 'live') events.push({ kind: 'child-spawned', at: nowIso, parentId: child.parentId, parentSession: child.parentSession, childId: child.id, hosts: [child.host], host: child.host, ...(child.paneId ? { paneId: child.paneId } : {}), text: `${childLabel(child)} runs again for session ${child.parentId} on ${child.host}` });
    }
  }
  for (const earlier of childrenBefore.values()) {
    // A child that left the record and became a peer was freed, which the peer's own event says.
    if (peersAfter.has(earlier.id)) continue;
    events.push({ kind: 'child-exited', at: earlier.exitedAt ?? nowIso, parentId: earlier.parentId, parentSession: earlier.parentSession, childId: earlier.id, hosts: [earlier.host], host: earlier.host, text: `${childLabel(earlier)} of session ${earlier.parentId} left the record on ${earlier.host}` });
  }

  const peersBefore = new Map(was.peers.map((peer) => [peer.id, peer]));
  for (const peer of is.peers) {
    const earlier = peersBefore.get(peer.id);
    peersBefore.delete(peer.id);
    if (earlier) continue;
    events.push({ kind: 'child-freed', at: peer.freedAt, parentId: peer.formerParentId, childId: peer.id, hosts: [peer.host], host: peer.host, ...(peer.paneId ? { paneId: peer.paneId } : {}), text: `${peer.name} (${peer.id}) is no longer a child of session ${peer.formerParentId}: it is a peer now, on ${peer.host}` });
  }

  const linksBefore = new Map(was.links.map((link) => [link.host, link]));
  for (const link of is.links) {
    const earlier = linksBefore.get(link.host);
    linksBefore.delete(link.host);
    if (!earlier) {
      if (link.status === 'connected') events.push({ kind: 'machine-reachable', at: link.since, hosts: [link.host], host: link.host, text: `machine ${link.host} answers the relay` });
      continue;
    }
    if (earlier.status !== 'connected' && link.status === 'connected') {
      events.push({ kind: 'machine-reachable', at: link.since, hosts: [link.host], host: link.host, text: `machine ${link.host} answers the relay again` });
    } else if (earlier.status === 'connected' && link.status !== 'connected') {
      events.push({ kind: 'machine-lost', at: link.since, hosts: [link.host], host: link.host, from: 'connected', to: link.status, text: `machine ${link.host} stopped answering the relay: ${endingOf(link)?.text ?? link.status}` });
    }
  }
  for (const earlier of linksBefore.values()) {
    if (earlier.status !== 'connected') continue;
    events.push({ kind: 'machine-lost', at: nowIso, hosts: [earlier.host], host: earlier.host, from: 'connected', to: 'gone', text: `machine ${earlier.host} no longer needs a relay connection` });
  }

  return events;
}

/** Whether an event belongs to a scope of machines. An empty scope keeps every machine. */
export function inScope(event: Pick<TopologyEvent, 'hosts'>, machines: readonly string[] | undefined): boolean {
  if (!machines || machines.length === 0) return true;
  return event.hosts.some((host) => machines.includes(host));
}
