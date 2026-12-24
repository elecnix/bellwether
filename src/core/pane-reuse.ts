// Keeping the pane a session already has: a restart quits the harness at its
// own prompt and starts the session again in that pane, so the tab keeps its
// id, its place and its label (issue #420). The pane is usually free, because
// a harness that exits leaves its shell at the prompt in the pane it ran in.
//
// Quitting a harness is only safe once the pane shows nothing to lose. So this
// module refuses before it sends a key when herdr reports a turn in progress,
// when a dialog is on screen, or when the input box holds text somebody typed.
// A caller that has accepted the loss of a live turn passes `allowMidTurn`,
// which lets a working harness go and still refuses a blocked one, a dialog
// and a draft. Faint text that a harness drew for a suggestion is not somebody's,
// so it quits like an empty box.
// Claude Code asks for its two ctrl+d presses to arrive together, so the keys
// of one harness travel in one call.
//
// After the keys, herdr reports the agent released, and the shell takes the
// foreground back. A pane that closes with its harness is gone, which the
// caller reads as "nothing of this pane is left". A pane whose foreground is
// something else is left open as it was.
import { HerdrApiError, type HerdrClient, type HerdrEvent } from './herdr-client.ts';
import { detectModal } from './modal.ts';
import { harnessFor, type HarnessEntry } from './harnesses/index.ts';
import { processInfoOf, type ProcessInfo } from './start-check.ts';
import { backgroundJobs, processTable, type BackgroundJob, type ProcessEntry } from './move-leftovers.ts';
import type { SessionWork } from './transcript.ts';
import type { Screen } from './screen.ts';
import { keepKey, listedRows } from './startup-dialogs.ts';

/** How long a harness gets to leave its prompt after its keys go out. */
export const QUIT_TIMEOUT_MS = 20_000;

/** How long the shell gets to take the foreground back, once herdr released the agent. */
export const SHELL_TIMEOUT_MS = 5_000;

/** How often that wait reads the pane's foreground, which herdr sends no event for. */
const SHELL_POLL_MS = 250;

/**
 * How often a quit watches for the question a harness asks instead of leaving
 * while work it started still runs, which herdr sends no event for either
 * (issue #573).
 */
const QUESTION_POLL_MS = 400;

/** How long that question gets to leave the screen once it has been answered. */
const QUESTION_CLEAR_MS = 2_000;

/**
 * What became of a harness a restart asked to leave its pane:
 *
 * - `prompt`: it left, and its shell has the foreground.
 * - `pane-gone`: the pane closed with it, so nothing of that pane is left.
 * - `no-prompt`: it left, and something other than its shell has the
 *   foreground.
 * - `not-reusable`: no key was sent, and the reason says what stopped it.
 */
export type QuitResult =
  | { ended: 'prompt' | 'pane-gone' | 'no-prompt' }
  | {
      ended: 'not-reusable';
      reason: string;
      quiet?: boolean;
      /**
       * What stopping the quit was about, when a caller refuses differently for
       * it: text somebody typed into the input box and never sent, which
       * quitting would throw away (issue #423), or work the session still runs
       * in the background, which quitting could stop or detach (issue #573).
       */
      holds?: 'draft' | 'background-work';
    };

export interface QuitOptions {
  /** The caller's last look at whose session the pane holds, taken right before the keys. What it throws, the quit throws, with no key sent. */
  beforeKeys?: () => Promise<void>;
  /** How long the harness gets to leave its prompt. */
  timeoutMs?: number;
  /** How long the shell gets to take the foreground back. */
  shellTimeoutMs?: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
  /**
   * Quit a harness herdr reports working, whose turn the caller has already
   * said it will lose. A pane herdr reports blocked still refuses, because it
   * waits on a question, and so does a dialog or a draft on the screen.
   */
  allowMidTurn?: boolean;
  /** The session's transcript, when the caller already knows where it is. */
  transcript?: string;
  /** The harness session and directory, for a harness whose transcript the caller has not located. */
  session?: string;
  cwd?: string;
  /**
   * The child id a session carries in its environment, which lets the process
   * tree say whether the background tasks its transcript names still run. A
   * restart of a session with no child id leaves it unset and keeps the
   * transcript's own answer.
   */
  childId?: string;
  /** The pane's shell and foreground group, already read, so the process tree can be walked. */
  processInfo?: ProcessInfo;
  /** How to read the process table, for a test; `processTable` otherwise. */
  processTableFor?: (childId: string, tasks?: HarnessEntry['tasks']) => Promise<ProcessEntry[] | undefined>;
}

function paneNotThere(error: unknown): boolean {
  return error instanceof HerdrApiError && (error.code === 'pane_not_found' || error.code === 'agent_not_found');
}

/**
 * Whether a pane is a bare shell this start may use: herdr lists it, no agent
 * holds it, and its foreground process group is the shell's own. A harness
 * that is still attached, a pane herdr does not list, and a program that took
 * the foreground all answer false, and each leaves the pane as it was.
 */
export async function paneAtShell(client: HerdrClient, paneId: string, signal?: AbortSignal): Promise<boolean> {
  if (!paneId) return false;
  const listed = await client.paneList(signal).catch(() => []);
  if (!listed.some((pane) => pane.paneId === paneId)) return false;
  const agents = await client.agentList(signal).catch(() => []);
  if (agents.some((pane) => pane.paneId === paneId)) return false;
  const info = processInfoOf(await client.request('pane.process_info', { pane_id: paneId }, { signal }).catch(() => undefined));
  return info !== undefined && info.foregroundGroup === info.shellPid;
}

/** The status herdr reports for a pane, or undefined when no agent answers for it. */
export async function statusOf(client: HerdrClient, paneId: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const result = await client.request('agent.get', { target: paneId }, { signal });
    const agent = typeof result === 'object' && result !== null ? (result as Record<string, unknown>)['agent'] : undefined;
    const value = typeof agent === 'object' && agent !== null ? (agent as Record<string, unknown>)['agent_status'] : undefined;
    return typeof value === 'string' && value ? value : undefined;
  } catch (error) {
    if (paneNotThere(error)) return undefined;
    throw error;
  }
}

/** A pane's screen, or undefined when herdr cannot read it, which is nothing to read rather than a failed act. */
async function readScreen(client: HerdrClient, paneId: string, signal?: AbortSignal): Promise<Screen | undefined> {
  try {
    // TODO(api): herdr reports a pane's status and the agent in it, but not the
    // question a harness draws instead of leaving while work it started still
    // runs. A `pane.pending_question` field, or an agent status that counted a
    // session's background work, would retire this read.
    return await client.paneRead({ paneId, source: 'visible', lines: 40 }, signal);
  } catch {
    return undefined;
  }
}

/**
 * The background work a session's transcript names that is still live, as a
 * count.
 *
 * The transcript is where the session names each task it starts and hears
 * when one ends, so it is the only evidence for a task whose harness runs it
 * inside its own process, such as a background agent. A task a shell runs
 * leaves a process, and that process is the stronger evidence. A task Claude
 * Code killed writes no end marker, so its start stays in the transcript
 * forever and the transcript alone would refuse every later restart (issue
 * #573). When the caller knows the child id and the pane's process tree, and
 * that tree shows no job at all, the shell tasks it names are gone and only
 * the agents count. Anything the process tree cannot answer, such as a pane
 * herdr does not describe, leaves the transcript's count as it stands.
 */
export function liveBackground(work: SessionWork, jobs: BackgroundJob[] | { unknown: string } | undefined): number {
  if (Array.isArray(jobs) && jobs.length === 0) return work.agentBackground.length;
  return work.background.length;
}

function reportedBackground(entry: HarnessEntry, options: QuitOptions): Promise<number | undefined> | undefined {
  const located = options.transcript ?? (options.session === undefined ? undefined : entry.conversation?.locate(options.session, options.cwd).path);
  if (!located) return undefined;
  const read = entry.conversation?.sessionWork;
  if (!read) return Promise.resolve(entry.conversation?.backgroundWork?.(located)?.length);
  const work = read(located);
  if (!work) return Promise.resolve(undefined);
  if (!work.shellBackground.length || !options.childId || !options.processInfo) return Promise.resolve(work.background.length);
  const tableFor = options.processTableFor ?? processTable;
  return tableFor(options.childId, entry.tasks).then(
    (table) => (table ? liveBackground(work, backgroundJobs(table, options.processInfo, entry.tasks)) : work.background.length),
    () => work.background.length,
  );
}

/**
 * The sentence a restart gives for a session that still runs work in the
 * background: what stopping it would lose, and what the person does first
 * (issue #573). The count is what the session reported, or what the harness's
 * own question listed.
 */
function backgroundSentence(name: string, tasks: number | undefined): string {
  if (tasks === undefined || tasks < 1) return `${name} still has background work running, and quitting it would stop that work. Stop it in the session first, then restart it.`;
  const one = tasks === 1;
  return `${name} has ${tasks} background ${one ? 'task' : 'tasks'} still running, and quitting it would stop that work. Stop ${one ? 'it' : 'them'} in the session first, then restart it.`;
}

/** A pause whose timer never holds the process open. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Quit a harness at its own prompt, so the same pane can run the next one.
 * No key goes out unless herdr reports the child idle or done, the screen
 * shows no dialog, and the input box reads EMPTY or GHOST. The harness's own
 * entry says which keys quit it; a harness whose entry names none, and a pane
 * that already shows a bare shell, are answered without sending anything.
 */
export async function quitHarness(client: HerdrClient, child: { name: string; kind: string; paneId: string }, options: QuitOptions = {}): Promise<QuitResult> {
  const { name, kind, paneId } = child;
  const notReusable = (reason: string, quiet = false): QuitResult => ({ ended: 'not-reusable', reason, ...(quiet ? { quiet: true } : {}) });
  const entry = harnessFor(kind);
  if (!entry) return notReusable(`Bellwether has no entry for a ${kind} harness, so it cannot say which keys quit one.`);
  if (!entry.quit) return notReusable(`Bellwether's entry for a ${kind} harness does not say which keys quit it.`);
  if (!paneId) return notReusable(`${name} has no pane to keep.`);

  const panes = await client.paneList(options.signal).catch(() => []);
  if (!panes.some((pane) => pane.paneId === paneId)) return { ended: 'pane-gone' };

  const status = await statusOf(client, paneId, options.signal);
  if (status === undefined) {
    // No agent answers for the pane, so the harness already left it.
    return (await paneAtShell(client, paneId, options.signal)) ? { ended: 'prompt' } : { ended: 'no-prompt' };
  }
  if (status !== 'idle' && status !== 'done') {
    if (!options.allowMidTurn || status !== 'working') return notReusable(`herdr reports ${name} ${status} in pane ${paneId}, and agent_restart never quits a harness mid-turn. Ask it to finish, then restart it.`);
    options.log?.(`pane ${paneId}: herdr reports ${name} working, and the restart cuts that turn short at the caller's request`);
  }

  let screen;
  try {
    // TODO(api): herdr reports a pane's status and the agent in it, but not
    // whether the harness's input box holds a draft somebody typed. A
    // `pane.input_box` field, or a harness status that says `drafting`, would
    // retire this read.
    screen = await client.paneRead({ paneId, source: 'visible', lines: 40 }, options.signal);
  } catch (error) {
    return notReusable(`Bellwether could not read ${name}'s screen in pane ${paneId}: ${(error as Error).message}`);
  }
  const dialog = detectModal({ plain: screen.plain, content: screen.content });
  if (dialog) return notReusable(`${name} is on a dialog in pane ${paneId}, and quitting would leave the question unanswered: ${dialog}`);
  if (!screen.box) return notReusable(`Bellwether could not read ${name}'s input box in pane ${paneId}, so it cannot tell whether a draft is in it. Read it with agent_read, and restart once its box is empty.`);
  if (screen.box.state === 'DRAFT') {
    // The advice belongs to the restart's refusal, on either origin (issue #423).
    return { ended: 'not-reusable', holds: 'draft', reason: `${name}'s input box in pane ${paneId} holds text nobody sent, and quitting would throw it away.` };
  }
  // Last before any key: the work the session itself reports it still runs in
  // the background. The quit keys of such a session bring up a question, and
  // two of its three options lose that work, so the restart refuses here,
  // with the count and the way out (issue #573).
  // The pane's shell and foreground group, so the process tree can say whether
  // the background tasks the transcript names still run (issue #573).
  const info = options.processInfo ?? processInfoOf(await client.request('pane.process_info', { pane_id: paneId }, { signal: options.signal }).catch(() => undefined));
  const reported = await reportedBackground(entry, info ? { ...options, processInfo: info } : options);
  if (reported !== undefined && reported > 0) {
    return { ended: 'not-reusable', holds: 'background-work', reason: backgroundSentence(name, reported) };
  }
  const question = entry.quit.background;

  const timeoutMs = options.timeoutMs ?? QUIT_TIMEOUT_MS;
  const controller = new AbortController();
  const relay = (): void => controller.abort();
  options.signal?.addEventListener('abort', relay, { once: true });
  // herdr sends `pane.agent_detected` with `released` when a harness exits in a
  // pane whose shell stays, and a close event when the pane goes with it.
  let left: 'released' | 'closed' | undefined;
  let woke: () => void = () => {};
  const changed = new Promise<void>((resolve) => {
    woke = () => resolve();
  });
  let subscription;
  try {
    subscription = await client.subscribe(
      [
        { type: 'pane.agent_detected', pane_id: paneId },
        { type: 'pane.exited' },
        { type: 'pane.closed' },
      ],
      (event: HerdrEvent) => {
        if (event.data['pane_id'] !== paneId) return;
        // herdr names these events with a dot on the wire and an underscore in
        // the fake socket a test uses, so both spellings count.
        const closed = /^pane[._](exited|closed)$/.test(event.event);
        if (closed) {
          left = 'closed';
          return woke();
        }
        if (event.data['released'] !== true) return;
        left = 'released';
        woke();
      },
      controller.signal,
    );
  } catch (error) {
    options.signal?.removeEventListener('abort', relay);
    return notReusable(`herdr would not report pane ${paneId} to agent_restart, so nothing was sent to it: ${(error as Error).message}`);
  }

  try {
    await options.beforeKeys?.();
  } catch (error) {
    options.signal?.removeEventListener('abort', relay);
    subscription.close();
    throw error;
  }

  let timedOut = false;
  let sendError: string | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    woke();
  }, timeoutMs);
  timer.unref?.();
  try {
    // Pane feature: a parent asked the restart to keep the child's pane
    // (issue #420), and the only way a harness leaves its prompt is its own
    // quit keys. One call, because a harness that asks for two presses needs
    // them to arrive together: Claude Code's ctrl+d twice is one pair.
    // An error from this call says herdr did not take the keystroke, not that
    // it never arrived, so the wait for the release is skipped and the read
    // below decides. A harness that stays is a refusal either way.
    await client.sendKeys(paneId, [...entry.quit.keys], options.signal).catch((error: unknown) => {
      sendError = (error as Error).message;
    });
    if (sendError === undefined && question) {
      // A harness with work still running draws its question instead of
      // leaving, and waits there while herdr reports nothing. Watch the screen
      // for it, so the act answers it rather than waits out its bound
      // (issue #573).
      let listed: number | undefined;
      for (;;) {
        await Promise.race([changed, pause(QUESTION_POLL_MS)]);
        if (left !== undefined || timedOut) break;
        const shown = await readScreen(client, paneId, options.signal);
        if (!shown || !question.asks.test(shown.plain)) continue;
        const rows = listedRows(shown, question.asks);
        // A question still drawing its options is not answered yet: the read
        // must show the block before any key goes out.
        if (!rows) continue;
        listed = rows.rows.length + rows.hidden;
        // The option that keeps the work, read by its label: the option that
        // detaches it is one position away and is never chosen (issue #573).
        const kept = keepKey(shown, question.keep, question.asks);
        // TODO(api): a key typed into the pane answers a question no API
        // reaches. A herdr call that answered a harness's question by the
        // option's meaning, or a Claude Code setting that refused to stop a
        // session with background work, would retire these keys.
        await client.sendKeys(paneId, [kept], options.signal).catch((error: unknown) => options.log?.(`pane ${paneId}: herdr answered an error to ${kept}: ${(error as Error).message}`));
        const deadline = Date.now() + QUESTION_CLEAR_MS;
        for (;;) {
          const after = await readScreen(client, paneId, options.signal);
          if (!after || !question.asks.test(after.plain)) break;
          if (Date.now() >= deadline) {
            return notReusable(`${backgroundSentence(name, listed ?? reportedBackground(entry, options))} ${name} still shows the question in pane ${paneId}, so a person has to answer it.`);
          }
          await pause(QUESTION_POLL_MS / 4);
        }
        const tasks = listed ?? reportedBackground(entry, options);
        return { ended: 'not-reusable', holds: 'background-work', reason: `${backgroundSentence(name, tasks)} Bellwether answered the question the quit keys brought up with ${question.keep}, so the session is where it was.` };
      }
    }
    if (sendError === undefined) await changed;
  } finally {
    clearTimeout(timer);
    subscription?.close();
    controller.abort();
    options.signal?.removeEventListener('abort', relay);
  }

  if (sendError !== undefined) {
    const status = await statusOf(client, paneId, options.signal);
    if (status !== undefined) {
      return notReusable(`${name} is still ${status} in pane ${paneId}, and herdr answered the keys that quit it with an error: ${sendError}`);
    }
    options.log?.(`pane ${paneId}: herdr answered an error to the quit keys, and the harness left anyway: ${sendError}`);
  }
  if (timedOut) {
    // The keys went out and the harness stays, which is a refusal to reuse the
    // pane rather than a harness that left. The pane is as it was.
    return notReusable(`${name} did not leave pane ${paneId} within ${(timeoutMs / 1000).toFixed(0)} s of ${entry.quit.keys.join(' ')}, so the pane is still its own.`);
  }
  if (left === 'closed') return { ended: 'pane-gone' };
  options.log?.(`pane ${paneId}: ${kind} left its prompt`);
  // The shell takes the foreground back once the harness's process is gone,
  // and herdr reports no event for that. One bounded wait reads it.
  const deadline = Date.now() + (options.shellTimeoutMs ?? SHELL_TIMEOUT_MS);
  for (;;) {
    if (await paneAtShell(client, paneId, options.signal)) return { ended: 'prompt' };
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, SHELL_POLL_MS));
  }
  const stillListed = await client.paneList(options.signal).catch(() => []);
  return stillListed.some((pane) => pane.paneId === paneId) ? { ended: 'no-prompt' } : { ended: 'pane-gone' };
}
