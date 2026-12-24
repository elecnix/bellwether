// Whether a session still runs, asked before every start (issue #1023).
//
// herdr's panes answer for a session in herdr, and each start reads them
// itself. A session in a desktop app or a plain terminal has no pane there, so
// this module reads two more sources: the connections this daemon holds, and
// the harness's own process files, where its registry entry has them.
//
// Both name a process, and only a process that runs counts: the pid and the
// start time have to match, so a file or a connection that a harness left
// behind never blocks a start. A connection that names no process doesn't
// count. So right after a daemon restart, a session of a harness without
// process files, such as pi, goes unseen until its adapter has reconnected.
//
// Both sources are this machine's own. A start on another machine through its
// herdr alone, such as a resume of a child there, doesn't ask that machine.
//
// A restart replaces the harness in a pane, so a session that runs in that
// pane doesn't stop it. A restart takes the processes in the pane from herdr.
// Two copies that already run, one of them in the pane, are issue #857's.
import { writeDaemonLog } from './daemon-record.ts';
import type { HerdrClient } from './herdr-client.ts';
import { HerdrApiError } from './herdr-client.ts';
import { placeInPane } from './child-identity.ts';
import { harnessFor } from './harnesses/index.ts';
import { hostOf, LOCAL_HOST } from './machine.ts';
import { sameSession } from './pane-fate.ts';
import { QUIT_TIMEOUT_MS } from './pane-reuse.ts';
import { processParents, stillRuns } from './process-start.ts';
import { listParents } from './registry.ts';
import { processInfoOf } from './start-check.ts';
import type { ChildRecord, ParentRecord } from './types.ts';

/** A connection of a session to this daemon whose hello named the process of its harness. */
export interface SessionConnection {
  harness: string;
  session: string;
  pid: number;
  /** The start time that process had at the hello. */
  start: string;
  /** When it said hello, in epoch milliseconds. */
  seenAt: number;
  cwd: string;
}

/** The connections a daemon holds now. The daemon hands it to each start. */
export type SessionConnections = () => readonly SessionConnection[];

/** How long a start waits for a harness whose run just ended, which is what a restart gives a harness to quit. The wait ends once the process has gone. */
const ENDING_WAIT_MS = QUIT_TIMEOUT_MS;
const ENDING_POLL_MS = 200;

export interface RunningAsk {
  /** The harness kind and the session a start is about to open. */
  kind: string;
  session: string;
  /** Undefined only where the caller was handed none, so a start always says so. */
  connections: SessionConnections | undefined;
  /** The pane whose harness this start replaces. */
  pane?: string | undefined;
  /** When Bellwether ended the session's last run, or read its end. */
  endedAt?: string | undefined;
}

/** How often a start reads the process files while one doesn't parse, and how long after each read. */
const FILE_READS = 4;
const FILE_AGAIN_MS = 5;

interface Found {
  pid: number;
  cwd?: string | undefined;
  seen: string[];
}

/** The session a harness's own file gives for a process, unless an earlier process with that pid left the file. */
function sessionInFile(kind: string, pid: number): string | undefined {
  const processes = harnessFor(kind)?.processes;
  const session = processes?.sessionOf(pid);
  return session !== undefined && processes?.running(session).some((run) => run.pid === pid) ? session : undefined;
}

/** The processes that run a session on this machine, by its harness's files and this daemon's connections. */
function processesOf(ask: RunningAsk, unread: (file: string, bytes: number) => void): Found[] {
  const entry = harnessFor(ask.kind);
  const found = new Map<number, Found>();
  const add = (pid: number, cwd: string | undefined, seen: string): void => {
    const before = found.get(pid);
    found.set(pid, { pid, cwd: before?.cwd ?? cwd, seen: [...(before?.seen ?? []), seen] });
  };
  for (const { pid, file, cwd } of entry?.processes?.running(ask.session, unread) ?? []) add(pid, cwd, `${file} names it`);
  for (const connection of ask.connections?.() ?? []) {
    if (connection.harness !== entry?.harness || !sameSession(connection.session, ask.session)) continue;
    // The harness's own file is newer than a hello, right after the session in it changed.
    const now = sessionInFile(ask.kind, connection.pid);
    if (now && !sameSession(now, ask.session)) continue;
    if (stillRuns(connection.pid, { start: connection.start, ranAt: connection.seenAt })) add(connection.pid, connection.cwd, 'it is connected to this daemon');
  }
  return [...found.values()];
}

/** What a restart knows of the processes in the pane it replaces: whether the session runs there, or why herdr can't say. */
async function runsInPane(client: HerdrClient, ask: RunningAsk, paneId: string, found: readonly Found[]): Promise<boolean | { unknown: string }> {
  let info: ReturnType<typeof processInfoOf>;
  let parents: Map<number, number>;
  try {
    info = processInfoOf(await client.request('pane.process_info', { pane_id: paneId }));
    parents = processParents();
  } catch (error) {
    if (error instanceof HerdrApiError && error.code === 'pane_not_found') return false;
    return { unknown: (error as Error).message };
  }
  if (!info) return { unknown: 'its answer named no shell' };
  const shell = info.shellPid;
  if (found.some(({ pid }) => placeInPane(pid, shell, parents) === 'inside')) return true;
  // Under tmux a child's processes aren't under the pane's shell, so herdr's
  // name for the pane decides, unless a harness there runs another session.
  const entry = harnessFor(ask.kind);
  const here = [...parents.keys()].filter((pid) => placeInPane(pid, shell, parents) === 'inside');
  const connected = (ask.connections?.() ?? []).filter(({ harness, pid, start, seenAt }) => harness === entry?.harness && here.includes(pid) && stillRuns(pid, { start, ranAt: seenAt }));
  if (connected.length || here.some((pid) => sessionInFile(ask.kind, pid) !== undefined)) return false;
  try {
    const now = (await client.paneGet(paneId)).paneId;
    return (await client.agentList()).some((pane) => pane.paneId === now && sameSession(pane.agentSessionId, ask.session));
  } catch (error) {
    return { unknown: (error as Error).message };
  }
}

/** Why a start of a session has to wait or stop, because that session still runs, or undefined when nothing says it does. */
export async function runningRefusal(client: HerdrClient, ask: RunningAsk): Promise<string | undefined> {
  const logged = new Set<string>();
  // A harness can be writing its file as it's read. The daemon serves others until the next read.
  const look = async (): Promise<Found[]> => {
    for (let attempt = 1; ; attempt += 1) {
      let broken = false;
      const seen = processesOf(ask, (file, bytes) => {
        broken = true;
        const read = `${file}, read ${attempt} of ${FILE_READS}`;
        if (logged.has(read)) return;
        logged.add(read);
        writeDaemonLog(`start check: a process file did not parse: ${read}, ${bytes} bytes`);
      });
      if (seen.length || !broken || attempt === FILE_READS) return seen;
      await new Promise((resolve) => setTimeout(resolve, FILE_AGAIN_MS));
    }
  };
  let found = await look();
  if (!found.length) return undefined;
  if (ask.pane) {
    const there = await runsInPane(client, ask, ask.pane, found);
    if (there === true) return undefined;
    if (there !== false) return `session ${ask.session} still runs, in ${describe(found)}, and herdr did not say which processes run in pane ${ask.pane} (${there.unknown}), so Bellwether can't tell whether that is the harness it would replace. It started nothing and closed nothing. A restart needs that answer from herdr.`;
  }
  // The harness Bellwether just ended may take a moment to leave.
  // The clock can be set back meanwhile, so the wait runs on one that can't.
  const until = ask.endedAt === undefined ? 0 : performance.now() + Math.min(Date.parse(ask.endedAt) - Date.now(), 0) + ENDING_WAIT_MS;
  while (found.length && performance.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, ENDING_POLL_MS));
    found = await look();
  }
  if (!found.length) return undefined;
  return `session ${ask.session} still runs${ask.pane ? ` outside pane ${ask.pane}` : ''}: ${describe(found)}. Bellwether didn't start it again, because two copies would work on one conversation and the same files. Go on in the copy that runs. A new start is possible once it has ended.`;
}

function describe(found: readonly Found[]): string {
  return found.map(({ pid, cwd, seen }) => `process ${pid}${cwd ? ` in folder ${cwd}` : ''} (${seen.join(', and ')})`).join(', and ');
}

/** The running child on this machine whose record names a session, in any registry but `own`. */
export function runningChildNaming(session: string, own?: string): { parent: ParentRecord; child: ChildRecord } | undefined {
  for (const parent of listParents()) {
    if (parent.id === own) continue;
    const child = parent.children.find((entry) => !entry.exitedAt && hostOf(entry) === LOCAL_HOST && sameSession(entry.session?.value, session));
    if (child) return { parent, child };
  }
  return undefined;
}

/** What a start says when a running child's record names the session, which says nothing of whether the session runs (issue #1028). */
export function childNamingText({ parent, child }: { parent: ParentRecord; child: ChildRecord }, session: string): string {
  return `the record of ${child.name} (child ${child.id}) still names session ${session}, so Bellwether did not start it without that child id. That record has the child running in pane ${child.paneId || '(none)'}, which says nothing of whether that session runs. Its parent, session ${parent.id}, acts on the child.`;
}
