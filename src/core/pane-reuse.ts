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
import { harnessFor } from './harnesses/index.ts';
import { processInfoOf } from './start-check.ts';

/** How long a harness gets to leave its prompt after its keys go out. */
export const QUIT_TIMEOUT_MS = 20_000;

/** How long the shell gets to take the foreground back, once herdr released the agent. */
export const SHELL_TIMEOUT_MS = 5_000;

/** How often that wait reads the pane's foreground, which herdr sends no event for. */
const SHELL_POLL_MS = 250;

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
       * Text somebody typed into the input box and never sent, which quitting
       * would throw away. A restart refuses to close that pane whoever opened
       * it, so this says which refusal the caller gives (issue #423).
       */
      holds?: 'draft';
    };

export interface QuitOptions {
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
async function statusOf(client: HerdrClient, paneId: string, signal?: AbortSignal): Promise<string | undefined> {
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

  let timedOut = false;
  let sendError: string | undefined;
  try {
    const timer = setTimeout(() => {
      timedOut = true;
      woke();
    }, timeoutMs);
    timer.unref?.();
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
    if (sendError === undefined) await changed;
    clearTimeout(timer);
  } finally {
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
