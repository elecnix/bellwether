// Where a holder's children live on one machine (issue #504). herdr pane ids
// repeat across sessions, so every part keyed by host stays right only while
// one holder's live children on one machine name one herdr session. This
// module is the one place that decides it, and `test/unit/herdr-link.test.ts`
// fails on a caller elsewhere that reads a hello's socket or the machine file
// to choose where a child goes or is looked for.
//
// The rule, for holder H and machine M:
//   1. The link of H's live children on M, which all agree.
//   2. With none, on this machine, the herdr of H's last hello: a child's tab
//      belongs beside its parent.
//   3. With no hello here either, M's machine file: H has no pane on M.
// A workflow's record is a holder too (workflow-host.ts): its steps are its
// children, and its hello is the herdr its owner's children took when it began.
// A far machine's file decides the session there in step 3 (machine.ts,
// FarSession), and a far child's record keeps it as its link.
//
// It answers a second question too: which herdr a session's own pane is in.
// That is the herdr the session's own hello named, and the modules that
// follow that pane, a claim's judge and the far judge, take it from
// ownPaneHerdr rather than read the hello themselves (issue #693).
import net from 'node:net';
import { HerdrClient, socketOfMachineHerdr } from './herdr-client.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { readMachineConfig } from './machine-file.ts';
import { readParent } from './registry.ts';
import type { ChildRecord, ParentRecord } from './types.ts';

/**
 * The herdr a session's own pane is in, as its hello named it. The session's
 * adapter runs in that pane and reports the herdr it runs under, so no rule
 * about where children go applies: a claim on the pane and the far judge
 * that follows it read that herdr and no other.
 */
export function ownPaneHerdr(hello: { herdrSocket?: string }): string | undefined {
  return hello.herdrSocket;
}

/** The shape of anything that may name a session's own pane's herdr: a hello, a request, a record. */
export interface OwnPane {
  herdrSocket?: string;
}

/** What names a session's own pane: a socket path, or a hello, a request or a record that may carry one. */
export type OwnPaneSource = string | OwnPane | undefined;

/**
 * The third question, the write side of the second: the fields that write
 * down which herdr a session's own pane is in, into a hello, a request or a
 * record, so that ownPaneHerdr and the children's rule read it back. A socket
 * path always writes the field; a hello or a record writes it only when it
 * names one. Every writer takes the fields from here, so no module outside
 * this one names the field to read it or to decide by it.
 */
export function ownPaneFields(source: string): { herdrSocket: string };
export function ownPaneFields(source: OwnPaneSource): { herdrSocket?: string };
export function ownPaneFields(source: OwnPaneSource): { herdrSocket?: string } {
  if (typeof source === 'string') return { herdrSocket: source };
  const socket = source ? ownPaneHerdr(source) : undefined;
  return socket ? { herdrSocket: socket } : {};
}

/**
 * The herdr a workflow's holder reports as its own pane's. A holder has no
 * pane: its record keeps the herdr chosen for its owner's children when the
 * workflow started, and a record from before that keeps none, so its owner's
 * own pane stands in.
 */
export function workflowHolderPane(holder: { herdrSocket?: string }, owner: { herdrSocket?: string } | undefined): string | undefined {
  return ownPaneHerdr(holder) ?? (owner ? ownPaneHerdr(owner) : undefined);
}

/** Why the herdr was chosen, which a spawn's reply and doctor say when it differs from the hello's. */
export type LinkSource = 'children' | 'hello' | 'machine-file';

/** The herdr a child's pane lives in: its record's link, and for a local child from before the link, its holder's hello. */
export function linkOf(child: ChildRecord, holder: Pick<ParentRecord, 'herdrSocket'>): string | undefined {
  if (child.paneHerdr) return child.paneHerdr;
  return hostOf(child) === LOCAL_HOST ? holder.herdrSocket : undefined;
}

function liveOn(holder: Pick<ParentRecord, 'children'>, host: string): ChildRecord[] {
  return holder.children.filter((child) => !child.exitedAt && hostOf(child) === host);
}

/** The socket of this machine's herdr that holds a holder's children, and why; or why there is none. */
export function localChildrenHerdr(holder: Pick<ParentRecord, 'children' | 'herdrSocket'>, env: NodeJS.ProcessEnv = process.env): { socket: string; from: LinkSource } | { none: string } {
  const live = liveOn(holder, LOCAL_HOST).map((child) => linkOf(child, holder)).find(Boolean);
  if (live) return { socket: live, from: 'children' };
  if (holder.herdrSocket) return { socket: holder.herdrSocket, from: 'hello' };
  const file = readMachineConfig(env);
  if (file.herdr) return { socket: socketOfMachineHerdr(file.herdr), from: 'machine-file' };
  return { none: `it has no live child here, no hello here named a herdr, and ${file.file} records no herdr session` };
}

/** The session a holder's live children on a far machine hold, which a new spawn there joins, or undefined when none is live there. */
export function farChildrenSession(holder: Pick<ParentRecord, 'children' | 'herdrSocket'>, host: string): string | undefined {
  if (host === LOCAL_HOST) return undefined;
  return liveOn(holder, host).map((child) => linkOf(child, holder)).find(Boolean);
}

const sockets = new WeakMap<HerdrClient, () => string>();

/**
 * A client on this machine that dials, at each connection, the herdr that
 * holds the holder's children now: it follows the rule as children start and
 * end, and never reads the hello's socket on its own.
 */
export function childrenClient(holderId: string, fallback?: string): HerdrClient {
  const socket = (): string => {
    const holder = readParent(holderId);
    const chosen = holder ? localChildrenHerdr(holder) : undefined;
    if (chosen && 'socket' in chosen) return chosen.socket;
    if (fallback) return fallback;
    throw new Error(`session ${holderId} has no herdr on this machine to hold its children: ${chosen && 'none' in chosen ? chosen.none : 'its record is gone'}`);
  };
  const client = new HerdrClient({
    label: `children of ${holderId}`,
    dial: (onReady) => {
      const connection = net.createConnection(socket());
      connection.on('connect', onReady);
      return connection;
    },
  });
  sockets.set(client, socket);
  return client;
}

/** The socket a local client dials now: a children's client's current choice, or a socket client's own path. */
export function socketOfClient(client: HerdrClient): string {
  const current = sockets.get(client);
  return current ? current() : client.socketPath;
}

/** The one line a hello gets when its session's live children here sit in another herdr session than its pane. */
export function splitNotice(holder: Pick<ParentRecord, 'children' | 'herdrSocket'>, hello: string | undefined): string | undefined {
  const held = localChildrenHerdr(holder);
  if (!hello || 'none' in held || held.from !== 'children' || held.socket === hello) return undefined;
  return `This session's pane now runs in herdr ${hello}, and its live children here stay in ${held.socket}, where they started. A new spawn here joins them until they have all ended, because one session's children on one machine share one herdr session.`;
}

/**
 * Doctor's information lines: each session whose children here live in
 * another herdr than its pane, and each far machine where a session's live
 * children hold a session other than the one its saved profile names.
 */
export function placementLines(holders: readonly ParentRecord[], profileSession: (host: string) => { session: string; named: boolean } | undefined = () => undefined): string[] {
  const lines: string[] = [];
  for (const holder of holders) {
    if (holder.releasedAt) continue;
    const held = localChildrenHerdr(holder);
    if ('socket' in held && held.from === 'children' && holder.herdrSocket && held.socket !== holder.herdrSocket) {
      lines.push(`info  herdr placement: session ${holder.id} runs in ${holder.herdrSocket}, and its live children here stay in ${held.socket}, where they started; new spawns here join them until they end`);
    }
    const hosts = new Set(holder.children.filter((child) => !child.exitedAt && hostOf(child) !== LOCAL_HOST).map(hostOf));
    for (const host of hosts) {
      const session = farChildrenSession(holder, host);
      const profile = profileSession(host);
      if (!session || !profile?.named || profile.session === session) continue;
      lines.push(`info  herdr placement: session ${holder.id}'s children on machine ${host} live in herdr session ${session}, while the saved profile names ${profile.session}; that machine's file decided, and new spawns there join them until they end. To use ${profile.session}, run \`bellwether machine herdr --session ${profile.session}\` on ${host}`);
    }
  }
  return lines;
}
