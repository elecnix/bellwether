// The pane gate: whether herdr, looking at the child's own pane, can say the
// child waits at rest. A typed message lands as if a person typed it, so it
// goes only into a child at rest with an empty input box, and a pane whose
// state Bellwether cannot read takes nothing (issue #821).
//
// The gate belongs to the machine that owns the pane. agent_send runs it
// before it types here, and the daemon on a child's machine runs the same one
// before it types a parent's message that crossed the relay (issue #828).
import type { HerdrClient } from './herdr-client.ts';
import { detectModal } from './modal.ts';
import { statusOf } from './pane-reuse.ts';
import { quietAge } from './roster.ts';
import { shownScreen, type Screen } from './screen.ts';

/** Why a pane may not take a typed message, as the gate found it. */
export type PaneRefusal =
  | { kind: 'unreadable'; error: string }
  | { kind: 'dialog'; screen: Screen; question: string }
  | { kind: 'draft' }
  | { kind: 'working'; quietFor?: string }
  | { kind: 'status'; status: string | undefined }
  | { kind: 'box'; status: string | undefined };

export interface PaneGateInput {
  herdr: HerdrClient;
  paneId: string;
  /**
   * Read the child's status and its input box as well, as agent_send needs.
   * A start's brief leaves this out: the pane it just opened may not show its
   * box yet.
   */
  expectIdle?: boolean;
  /**
   * The record's last status, read only when herdr answers for no agent in the
   * pane. A daemon that owns the pane passes none: whatever its own herdr does
   * not prove about the pane takes nothing.
   */
  fallbackStatus?: string;
  /** When the child last produced something, for the working refusal's words. */
  lastBusyAt?: string;
  now?: number;
  signal?: AbortSignal;
}

export type PaneGateAnswer = { atRest: true } | { atRest: false; refusal: PaneRefusal; why: string };

/** What herdr shows in the child's pane, and whether that pane takes a typed message. */
export async function paneGate(input: PaneGateInput): Promise<PaneGateAnswer> {
  let screen: Screen;
  try {
    // TODO(api): herdr reports a pane's status and the agent in it, but not
    // whether a dialog is up or what its input box holds. A `pane.screen`
    // field carrying the dialog and the box state would retire this read, as
    // quitHarness in pane-reuse.ts asks for the same thing. A pane whose state
    // Bellwether cannot read is never typed into, on either path: it cannot
    // tell whether a dialog waits there (issue #821).
    screen = await input.herdr.paneRead({ paneId: input.paneId, source: 'visible', lines: 40 }, input.signal);
  } catch (error) {
    const error_ = (error as Error).message;
    return { atRest: false, refusal: { kind: 'unreadable', error: error_ }, why: `Bellwether could not read the pane, so nothing was typed: ${error_}` };
  }
  // The screen decides before the status: herdr can report a child working
  // while a dialog waits in its pane, and the tool description promises the
  // dialog and its keys in that case (issue #821).
  const dialog = detectModal({ plain: screen.plain, content: screen.content });
  if (dialog) return { atRest: false, refusal: { kind: 'dialog', screen, question: dialog }, why: `the child is on a dialog, and nothing was typed: ${dialog}` };
  // A draft is refused on either path: a message or a brief beside it would
  // join a person's text.
  if (screen.box?.state === 'DRAFT') return { atRest: false, refusal: { kind: 'draft' }, why: 'its input box holds a draft nobody sent, so nothing was typed' };
  if (!input.expectIdle) return { atRest: true };
  // The record's status names the turn a watcher last heard about, and herdr's
  // own answer may be newer, so a pane herdr does not list falls back to the
  // record rather than to "idle".
  const status = (await statusOf(input.herdr, input.paneId, input.signal).catch(() => undefined)) ?? input.fallbackStatus;
  if (status === 'working') {
    return { atRest: false, refusal: { kind: 'working', ...(input.lastBusyAt ? { quietFor: quietAge(input.lastBusyAt, input.now ?? Date.now()) } : {}) }, why: 'herdr reports the child working, so nothing was typed' };
  }
  // A child herdr reports `blocked`, or reports nothing about, has no pane this
  // path may type into: the dialog itself was the case above.
  if (status !== 'idle' && status !== 'done') return { atRest: false, refusal: { kind: 'status', status }, why: `herdr reports the child ${status}, so nothing was typed` };
  // The rule is an idle child with an empty input box: a suggestion the
  // harness drew faint (GHOST) is nobody's text, and a box Bellwether cannot
  // read is no proof that the pane waits at a prompt.
  if (screen.box?.state !== 'EMPTY' && screen.box?.state !== 'GHOST') return { atRest: false, refusal: { kind: 'box', status }, why: 'its screen shows no empty input box, so nothing was typed' };
  return { atRest: true };
}

/** What a caller says about a pane the gate refused, to the parent that asked. */
export interface PaneRefusalWords {
  name: string;
  paneId: string;
  messageId: string;
  /** A start's brief, which a start never types after a dialog. */
  brief?: boolean;
}

/** The refusal in words a parent reads, the same on either machine. */
export function paneRefusalText(refusal: PaneRefusal, words: PaneRefusalWords): string {
  const { name, paneId, messageId } = words;
  switch (refusal.kind) {
    case 'unreadable':
      return `Bellwether could not read ${name}'s screen in pane ${paneId}, so it cannot tell whether a dialog or a draft is on it, and nothing was typed: ${refusal.error}. Message ${messageId} is on the record as undelivered.`;
    case 'dialog': {
      const dialog = shownScreen(refusal.screen);
      return words.brief
        ? `${name} is on a dialog in pane ${paneId}, so its brief was not typed. The dialog:\n${dialog}\n\nA start never answers a dialog, so nothing was typed.`
        : `${name} is on a dialog in pane ${paneId}, so nothing was typed. The dialog:\n${dialog}\n\nThe message was not sent. Reply with agent_send keys, for example ["enter"] or ["down","enter"].`;
    }
    case 'draft':
      return `${name}'s input box in pane ${paneId} holds text nobody sent, so nothing was typed: a message beside a draft would join it. Read the pane with agent_read, and send once its box is empty. Message ${messageId} is on the record as undelivered.`;
    case 'working':
      return `${name} is working in pane ${paneId}, so nothing was typed: a running turn is not one to cut into${refusal.quietFor ? `, and it has been quiet for ${refusal.quietFor}` : ''}. Message ${messageId} is on the record as undelivered. Send it again once the turn ends.`;
    case 'status':
      return `${name} is ${refusal.status}, so Bellwether cannot tell that its input box waits at the end of a turn, and nothing was typed. Read the pane with agent_read, and send once it reads idle. Message ${messageId} is on the record as undelivered.`;
    case 'box':
      return `${name}'s screen in pane ${paneId} shows no input box Bellwether can read as empty, and herdr reports it ${refusal.status}, so nothing was typed: only a child at rest with an empty input box takes a message. Read the pane with agent_read, and send once its box reads empty. Message ${messageId} is on the record as undelivered.`;
  }
}
