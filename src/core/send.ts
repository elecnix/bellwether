// A parent's message to a live child. agent_send, a depth grant and a spawn
// that finds its resume target alive all go through messageChild, so each
// takes the same path and leaves the same record.
//
// The message goes into the child's session when its harness has a way in and
// its own Bellwether server or extension is connected to this daemon: a Claude
// Code child's channel, or a pi or omp child's extension. Anything else is
// typed into the child's pane through herdr's agent.prompt, as before, and
// only into a pane that herdr reports idle with no dialog and no draft on
// screen (issue #821). Either way the child record keeps which path carried
// it and why.
import { deafReason } from './deaf.ts';
import { AuthorityRefused } from './authority.ts';
import crypto from 'node:crypto';
import { HerdrApiError, type HerdrClient } from './herdr-client.ts';
import { LOCAL_HOST, hostOf } from './machine.ts';
import { BLANK_SCREEN, shownScreen } from './screen.ts';
import { harnessFor, type HarnessEntry } from './harnesses/index.ts';
import { paneGate, paneRefusalText } from './pane-gate.ts';
import { typedMessage } from './message-text.ts';
import { readParent, updateChild } from './registry.ts';
import { messageDropped, messageHeld, messageNeverSent, messagePushed, messageRead, messageSending, messageTyped, messageUnanswered, phaseOf, preview, relayAnswerLost, toReplay, type NewMessage, type Typing } from './delivery.ts';
import type { ChildMessage, ChildRecord } from './types.ts';
import type { InboxMessage } from '../daemon/protocol.ts';

export type { InboxMessage } from '../daemon/protocol.ts';

/**
 * What the child's session said to a message: it holds it, or why it could
 * not take it. `unanswered` is a push the session had not answered within the
 * bound, or whose connection closed first: it may still take it, so the
 * message must not be typed as well. `inDoubt` marks a message to another
 * machine whose relay answer was lost (issue #218): the far daemon may have
 * pushed it, so nothing is typed, and the parent's daemon asks again once the
 * relay is back. Its `via` is then empty, because no adapter is known. An
 * answer with `refused` comes from a child's machine that holds its pane for
 * someone else: authority refuses the message, and nothing is typed (issue #279).
 */
export type InboxAnswer = (
  | {
      delivered: true;
      via: string;
      unanswered?: string;
      inDoubt?: true;
      /**
       * The daemon on the child's machine typed the message into its pane,
       * after its own pane gate (issue #828). `typedReason` says why that
       * machine's session path did not take it.
       */
      typed?: true;
      typedReason?: string;
    }
  | {
      delivered: false;
      reason: string;
      refused?: string;
      held?: true;
      /** That machine ran the pane gate and refused, so its reason is the whole refusal a parent reads. */
      paneRefused?: true;
      /** herdr there failed after the gate, so the text may have reached the pane. */
      typedInDoubt?: true;
      /** The relay to that machine was down, so the message never left this one. Set by this daemon, never by an answer from there. */
      unreachable?: true;
    }
) & {
  /** What the daemon repaired on the way, for the caller's reply, such as a claim restored on the child's machine (issue #219). */
  note?: string;
};

/** How a push into a child's session behaves. */
export interface InboxOptions {
  /**
   * Wait for the child's session to connect before giving up on it, as a
   * start's brief does: the harness has only just started, and its adapter
   * connects to its daemon a moment later. Without it, a session that is not
   * connected answers at once.
   */
  awaitSession?: boolean;
  /**
   * Keep the message for the child's session instead of typing it when that
   * session has not connected by the end of the wait, and answer `held`: a
   * start's brief belongs to the session path even before the session is
   * there, because a pane still drawing its startup screen takes keystrokes
   * for a banner or a first-run question (issue #459).
   */
  hold?: boolean;
  /**
   * The caller wants the message typed only into a pane at rest. On this
   * machine the gate runs before typing, and on another machine the daemon
   * there runs it: this one never types into a pane it does not own
   * (issue #828).
   */
  expectIdle?: boolean;
}

/**
 * The daemon's way into a child's own session, through the Bellwether adapter
 * connected for it: on this machine, or through the daemon on the child's
 * machine over the relay.
 */
export interface Inbox {
  (parentId: string, child: ChildRecord, message: InboxMessage, options?: InboxOptions): Promise<InboxAnswer>;
  /**
   * Resolve with the time the child's model read a message this daemon sent,
   * as its adapter reports it: at once when the record already has the read.
   * A receipt crosses back over the relay for a child on another machine.
   */
  read?: (parentId: string, childId: string, messageId: string, signal: AbortSignal) => Promise<string>;
  /** How long a start's brief waits for the child's model after its adapter received it, before it goes once more. */
  turnWaitMs?: number;
  /** The end of that wait, which a test holds and fires by hand so a read can land just before or just after it. Default a timer of `ms`. */
  deadline?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * How long a start's brief waits, after the child's adapter received it, for
 * the model behind that adapter to read it (issue #176). The
 * adapter connects while the harness is still starting, so its receipt says
 * nothing about the model. A brief that waits this long without a read goes
 * once more, and a second copy that waits as long fails the start. A copy
 * whose read came never goes again (issue #246).
 */
export const BRIEF_TURN_WAIT_MS = 20_000;

/**
 * How long a daemon waits for a just-started child's session to connect
 * before a brief is typed instead. Claude Code starts its channel server
 * after its startup dialogs, and pi and omp load the extension before they
 * draw, so either is connected within seconds of herdr detecting the harness.
 */
export const BRIEF_SESSION_WAIT_MS = 30_000;

/** What a message became, for the caller's reply. */
export interface MessageOutcome {
  message: ChildMessage;
  /** For the session path: why the session's answer is not known yet, when it had not answered within the bound. */
  unanswered?: string;
  /** For the session path: why the message waits on the record for a session that had not connected, instead of going into the pane (issue #459). */
  held?: string;
  /** The reply for the caller. */
  text: string;
}

export interface MessageInput {
  herdr: HerdrClient;
  parentId: string;
  /** Who sends it, as the child reads it. */
  from: string;
  child: ChildRecord;
  text: string;
  /** The daemon's door into the child's session. Absent outside a daemon, which leaves typing. */
  inbox?: Inbox;
  /** For a start's brief: wait for the just-started child's session to connect, and mark the message with the brief's number. */
  brief?: { n: number };
  /**
   * Rejects when the child's harness exits while the message waits for its
   * session. The message then leaves the record, so nothing on it says the
   * text was delivered, and the rejection reaches the caller.
   */
  gone?: Promise<never>;
  /** Runs before the fallback types, and throws to stop it, as a start does when the harness has exited. */
  beforeTyping?: () => Promise<void>;
  /**
   * The message id the caller keeps for this message, which a scheduled tick
   * writes on its job before the push so a re-send names the same message
   * (issue #629). Defaults to a fresh id.
   */
  id?: string;
  /** Wait for a just-started child's session to connect, as a brief does, for a message that is not a brief. */
  awaitSession?: boolean;
  /**
   * With `awaitSession`: keep the message for the session's next hello when it
   * has not connected by the end of the wait, rather than typing it, as a
   * brief does (issue #459). A restart's nudge asks for this, because a pane
   * still drawing its startup screen takes keystrokes for a banner. A harness
   * with no session path still takes the typed path.
   */
  hold?: boolean;
  /**
   * Type the message into the pane instead of pushing it to the session's
   * channel. A start whose channel copies went unread uses this as its last
   * resort: Claude Code gates channel notifications on a feature flag read at
   * startup, and when it read false the adapter is connected while the TUI
   * discards every notification, so no read receipt can ever come.
   */
  typed?: boolean;
  /** What the record says the typed path was taken for, when it is a start's last resort. */
  typedReason?: string;
  /**
   * False for a message that must never be typed, such as a teleport's notice
   * (issue #226). When the session does not take it, the message stays on the
   * record for its session's next hello, and the outcome says why.
   */
  typing?: boolean;
  /**
   * For a start: how long herdr may take to list the harness it detected, so
   * an agent_not_found inside it means "not yet" (issue #735). Without it, the
   * record's `startingUntil` gives the bound, and a run past it gets the
   * immediate refusal.
   */
  detectWithinMs?: number;
  /** Ends a wait for herdr to list the harness. */
  signal?: AbortSignal;
  /**
   * Whether the pane fallback refuses a child herdr reports working or
   * blocked (issue #821). agent_send sets it, because text typed into a
   * running turn races it and can enter the session twice. A start's typed
   * brief leaves it out: herdr may not list the harness yet, and a turn
   * already running there is the session's own startup work.
   */
  expectIdle?: boolean;
}

/** The message as the record holds it now, or as it was written when the record has lost it. */
function update(parentId: string, childId: string, fallback: ChildMessage, change: (entry: ChildRecord) => ChildMessage | undefined | void): ChildMessage {
  let now: ChildMessage | undefined;
  updateChild(parentId, childId, (entry) => {
    change(entry);
    now = entry.messages?.find((existing) => existing.id === fallback.id);
  });
  return now ?? fallback;
}

/**
 * Why a message to this child cannot go into its session, or undefined when
 * the session path may be tried.
 */
export function sessionPathRefusal(child: Pick<ChildRecord, 'kind' | 'host' | 'lastStatus' | 'deaf'>, inbox: Inbox | undefined): string | undefined {
  const entry = harnessFor(child.kind);
  if (!entry) return `Bellwether has no harness entry for kind ${child.kind}`;
  if (entry.inbox.via === 'none') return entry.inbox.reason;
  // A channel this run proved drops its messages would answer a push and lose
  // it, so the message takes the pane (issue #837).
  if (child.deaf) return deafReason(child.deaf);
  // herdr refuses a prompt to a blocked child, and the parent then sees the
  // dialog and answers it with keys. A session message would wait behind the
  // dialog without saying so.
  if (child.lastStatus === 'blocked') return 'it is blocked on a dialog, and herdr shows that dialog in place of the message';
  if (!inbox) return 'no Bellwether daemon carries this call, so no session connection is at hand';
  return undefined;
}

const VIA_LABEL: Record<string, string> = {
  'claude-channel': 'Bellwether channel',
  'pi-message': 'Bellwether pi extension',
  command: "harness's inbox command",
};

/** The adapter a session's acknowledgement names, in the words a reply uses. */
export function adapterLabel(via: string | undefined): string {
  return VIA_LABEL[via ?? ''] ?? (via || 'adapter');
}

/** Send a parent's message to a live child, by its session where it can, and record the path. */
export async function messageChild(input: MessageInput): Promise<MessageOutcome> {
  const { child, parentId, text } = input;
  const id = input.id ?? `m-${crypto.randomBytes(4).toString('hex')}`;
  const at = new Date().toISOString();
  // A session that lives on its harness's server takes a message through that
  // harness's own command, and has no pane to type into (docs/pest.md).
  const runs = harnessFor(child.kind)?.runs;
  if (runs && harnessFor(child.kind)?.inbox.via === 'command') return messageByCommand(input, runs, id, at);
  const refusal = sessionPathRefusal(child, input.inbox);
  const brief = input.brief ? { brief: input.brief.n } : {};
  let reason = refusal;
  const fresh: NewMessage = { id, at, text, from: input.from, ...(input.brief ? { brief: input.brief.n } : {}) };
  // A harness with no session path still has a pane, and a message for a child
  // on another machine takes the gate there, as a session message does
  // (issue #828). A blocked child keeps the local path, which gives the parent
  // the dialog rather than typing past it.
  const entry = harnessFor(child.kind);
  const relayInstead = input.expectIdle === true && hostOf(child) !== LOCAL_HOST && !!entry && entry.inbox.via === 'none' && refusal === entry.inbox.reason;
  if ((!refusal || relayInstead) && input.inbox && !input.typed) {
    // Recorded before the push, so a read that comes back at once finds it.
    let sent!: ChildMessage;
    updateChild(parentId, child.id, (entry) => {
      sent = messageSending(entry, fresh);
    });
    // A brief, and a notice that must never be typed, ask the session's machine
    // to keep the message for the session when it has not connected yet
    // (issue #459).
    const pushed = input.inbox(parentId, child, { id, from: input.from, text, at }, {
      ...(input.brief || input.awaitSession ? { awaitSession: true, ...(input.brief || input.typing === false || input.hold ? { hold: true } : {}) } : {}),
      ...(input.expectIdle ? { expectIdle: true } : {}),
    }).catch((error: unknown): InboxAnswer => ({ delivered: false, reason: (error as Error).message }));
    let answer: InboxAnswer;
    try {
      answer = await (input.gone ? Promise.race([pushed, input.gone]) : pushed);
    } catch (error) {
      updateChild(parentId, child.id, (entry) => messageDropped(entry, id));
      throw error;
    }
    if (answer.delivered) {
      // The machine that owns the pane typed it there, after its own gate
      // (issue #828): the record keeps that path and the reason it took.
      if (answer.typed) {
        const said = answer.typedReason ?? 'the machine that runs its pane typed it';
        // A claim restored there comes back with the answer, as it does for a
        // session message (issue #219).
        const why = answer.note ? `${said}. ${answer.note}` : said;
        const message = update(parentId, child.id, sent, (entry) => messageTyped(entry, { id, at, text, ...(input.brief ? { brief: input.brief.n } : {}) }, why, { typed: true }));
        return { message, text: `Prompted ${child.name}: herdr typed message ${id} into its pane, because ${why.replace(/\.$/, '')}.` };
      }
      const lost = answer.inDoubt ? (answer.unanswered ?? 'the relay lost the answer') : undefined;
      // A read that crossed back before this answer has settled the message, and every transition below then leaves it as read.
      const message = update(parentId, child.id, { ...sent, ...(answer.via ? { via: answer.via } : {}) }, (entry) => (lost ? relayAnswerLost(entry, id, lost) : answer.unanswered ? messageUnanswered(entry, id, answer.via, answer.unanswered) : messagePushed(entry, id, answer.via)));
      if (lost && phaseOf(message) === 'relay-in-doubt') {
        // A message that asked for a pane at rest may have gone into the pane
        // there, so this daemon typed nothing either way (issue #828).
        if (input.expectIdle) {
          return {
            message,
            unanswered: answer.unanswered,
            text: `Sent ${child.name} message ${id}, but ${lost.replace(/[.\s]+$/, '')}, so Bellwether typed nothing here: the machine that runs its pane may have put it in the session or typed it into the pane, and a second copy would enter it twice. It asks that machine again once the relay is back, and the daemon there pushes the message only if it never did. agent_list shows the answer.`,
          };
        }
        return {
          message,
          unanswered: answer.unanswered,
          text: `Pushed to ${child.name}'s session as message ${id}, but ${lost.replace(/[.\s]+$/, '')}, so nothing was typed into its pane: its session may already hold it, and a typed copy would enter it twice. Bellwether asks that machine again once the relay is back, and its daemon pushes the message only if it never did. agent_list shows the answer.`,
        };
      }
      if (answer.unanswered && phaseOf(message) === 'unanswered') {
        return {
          message,
          unanswered: answer.unanswered,
          text: `Pushed to ${child.name}'s session as message ${id}, but ${answer.unanswered}, so nothing was typed into its pane: a session that takes it late would hold two copies. agent_list shows when its model has read it, and a session that reconnects is offered it again.`,
        };
      }
      const label = adapterLabel(answer.via);
      return {
        message,
        text: `Delivered to ${child.name}'s session as message ${id}, through its ${label}; nothing was typed into its pane.${answer.note ? ` ${answer.note}` : ''} An idle ${child.name} starts a turn on it, and a busy one takes it after the tool calls in flight, before its next model call. agent_list shows when its model has read it, and if ${child.name} exits first, the exit event says it never did.`,
      };
    }
    // Another holder for the pane: nothing is typed into a pane this parent may not hold (issue #279).
    if (answer.refused) {
      const refused = answer.refused;
      updateChild(parentId, child.id, (entry) => {
        messageDropped(entry, id);
        messageNeverSent(entry, fresh, refused);
      });
      throw new AuthorityRefused(`${answer.refused} Message ${id} was not typed, and stays on the record as never delivered.`);
    }
    // A repair on the way, such as a claim restored on the child's machine, still goes in the reply (issue #219).
    reason = answer.note ? `${answer.reason.replace(/\.$/, '')}. ${answer.note}` : answer.reason;
    // Its harness has a session path, and nothing was connected by the end of
    // the wait: the message waits on the record for the session's next hello
    // rather than going into a pane that may still draw its startup screen
    // (issue #459). A far daemon that predates `hold` answers without it, and
    // the message takes the typed path below.
    if (answer.held) {
      const why = reason;
      const message = update(parentId, child.id, sent, (entry) => messageHeld(entry, id, why));
      return {
        message,
        held: why,
        text: `${child.name}'s session has not connected yet, so Bellwether held message ${id} for it: ${why.replace(/\.$/, '')}. Nothing was typed into its pane, and its session is offered the message when it connects.`,
      };
    }
    // A message that is never typed stays on the record, held for the
    // session's next hello, which offers it (issue #278).
    if (input.typing === false) {
      const why = reason;
      const message = update(parentId, child.id, sent, (entry) => messageHeld(entry, id, why));
      return { message, unanswered: why, text: `${child.name}'s session did not take message ${id}, because ${why.replace(/\.$/, '')}. It is never typed, and its session is offered it when it next connects.` };
    }
    // A message that asks for a pane at rest is typed by the machine that runs
    // the pane, never by this one (issue #828). That machine's answer carries
    // the refusal, and the record says the message was not delivered.
    if (input.expectIdle && hostOf(child) !== LOCAL_HOST) {
      const base = answer.paneRefused
        ? reason
        : `${child.name}'s pane is on machine ${hostOf(child)}, and Bellwether types there only through that machine's daemon, which answered: ${reason.replace(/[.\s]+$/, '')}.${answer.typedInDoubt ? '' : ' Nothing was typed.'}`;
      const message = update(parentId, child.id, sent, (entry) => messageTyped(entry, { id, at, text, ...(input.brief ? { brief: input.brief.n } : {}) }, base, answer.typedInDoubt ? { inDoubt: base } : { refused: base }));
      throw new PaneRefused(answer.typedInDoubt ? `${base} Bellwether cannot tell whether the text reached the pane, so message ${id} is recorded as typed in doubt.` : answer.paneRefused ? message.undelivered ?? base : `${base} Message ${id} is on the record as undelivered.`);
    }
    // The fallback records a message of its own under the same id.
    updateChild(parentId, child.id, (entry) => messageDropped(entry, id));
  }
  if (input.typing === false) {
    const why = reason ?? 'the session path was not available';
    let kept!: ChildMessage;
    updateChild(parentId, child.id, (entry) => {
      kept = messageNeverSent(entry, fresh, why);
    });
    return { message: kept, unanswered: why, text: `${child.name}'s session cannot take message ${id}, because ${why.replace(/\.$/, '')}, and it is never typed.` };
  }
  // A start's brief reaches here only as a last resort, and its start then
  // requires a turn from herdr after the typing (issue #459). agent_send keeps
  // the typing path as it was: a person's live message to a running child is
  // not a start's promise, and its reply names the pane that took it.
  await input.beforeTyping?.();
  return typeInto(input, id, at, reason ?? input.typedReason ?? 'the session path was not available');
}

/**
 * A message to a session on its harness's server: the harness's deliver
 * command puts it in the session's inbox, under this message's id, so a second
 * delivery of the same id replaces it rather than adding a copy. The
 * harness's receipt, read now and at each change in the session's folder,
 * marks it read once the conversation holds it. Nothing is ever typed: a
 * session there has no pane, and a delivery that fails leaves the message on
 * the record as never delivered.
 */
async function messageByCommand(input: MessageInput, runs: NonNullable<HarnessEntry['runs']>, id: string, at: string): Promise<MessageOutcome> {
  const { child, parentId, text } = input;
  const label = harnessFor(child.kind)?.label ?? child.kind;
  const fresh: NewMessage = { id, at, text, from: input.from, ...(input.brief ? { brief: input.brief.n } : {}) };
  const refuse = (why: string): never => {
    updateChild(parentId, child.id, (entry) => {
      messageDropped(entry, id);
      messageNeverSent(entry, fresh, why);
    });
    throw new Error(`${child.name}'s ${label} session did not take message ${id}: ${why.replace(/\.$/, '')}. Nothing was typed, because a ${label} session has no pane, and the message stays on the record as never delivered.`);
  };
  if (child.exitedAt) refuse('it has exited');
  let sent!: ChildMessage;
  updateChild(parentId, child.id, (entry) => {
    sent = messageSending(entry, fresh);
  });
  try {
    await runs.deliver(child, { id, from: input.from, text });
  } catch (error) {
    refuse((error as Error).message);
  }
  let message = update(parentId, child.id, sent, (entry) => messagePushed(entry, id, 'command'));
  // A server that stopped would leave the message waiting in the inbox, so the delivery starts one.
  await runs.ensure(child).catch(() => {});
  await checkCommandReceipts(parentId, readParent(parentId)?.children.find((entry) => entry.id === child.id) ?? child).catch(() => {});
  message = readParent(parentId)?.children.find((entry) => entry.id === child.id)?.messages?.find((entry) => entry.id === id) ?? message;
  const read = message.readAt ? ` Its conversation already holds it, as of ${message.readAt}.` : ' agent_list shows when its conversation holds it, and if it exits first, the exit event says it never did.';
  return { message, text: `Delivered to ${child.name}'s ${label} inbox as message ${id}, through ${label}'s own deliver command; nothing was typed, because a ${label} session has no pane. An idle ${child.name} starts a turn on it, and a busy one takes it when its turn allows.${read}` };
}

/**
 * Mark read each message a session on its harness's server holds now, by the
 * harness's own receipt. The watcher calls this at each change in the
 * session's folder, and a delivery calls it right after its push.
 */
export async function checkCommandReceipts(parentId: string, child: ChildRecord): Promise<void> {
  const entry = harnessFor(child.kind);
  const runs = entry?.runs;
  if (!runs || entry.inbox.via !== 'command') return;
  for (const message of child.messages ?? []) {
    if (message.via !== 'command' || phaseOf(message) !== 'pushed') continue;
    if (!(await runs.received(child, message.id))) continue;
    const at = new Date().toISOString();
    updateChild(parentId, child.id, (record) => {
      messageRead(record, message.id, at, 'command');
    });
  }
}

/**
 * The fallback: herdr types the message into the child's pane, where it
 * lands as if a person typed it. Only a pane that an idle or done child holds
 * takes it, with no dialog and no draft on screen (issue #821): text sent
 * while a dialog waits enters the dialog's input, and the next key then acts
 * on the answer with nobody having chosen it.
 */
async function typeInto(input: MessageInput, id: string, at: string, reason: string): Promise<MessageOutcome> {
  const { herdr, child, parentId, text } = input;
  const typed = (how: Typing): ChildMessage => {
    let kept!: ChildMessage;
    updateChild(parentId, child.id, (entry) => {
      kept = messageTyped(entry, { id, at, text, ...(input.brief ? { brief: input.brief.n } : {}) }, reason, how);
    });
    return kept ?? { id, at, path: 'keystrokes', reason, preview: preview(text) };
  };
  const refuse = (why: string, text: string): never => {
    typed({ refused: why });
    throw new PaneRefused(text);
  };
  try {
    const gate = await paneGate({
      herdr,
      paneId: child.paneId,
      ...(input.expectIdle ? { expectIdle: true } : {}),
      fallbackStatus: child.lastStatus,
      ...(child.lastBusyAt ? { lastBusyAt: child.lastBusyAt } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!gate.atRest) {
      const words = { name: child.name, paneId: child.paneId, messageId: id, ...(input.brief ? { brief: true } : {}) };
      // Pane feature: the parent's message found the child on a dialog, so the
      // parent sees the question and chooses the keys that answer it. This path
      // never answers a dialog itself. A start's brief is refused outright,
      // because a start never answers a dialog.
      if (gate.refusal.kind === 'dialog' && !input.brief) {
        const message = typed({ refused: gate.why });
        return { message, text: paneRefusalText(gate.refusal, words) };
      }
      refuse(gate.why, paneRefusalText(gate.refusal, words));
    }
    return await typeAfterGate(input, id, at, reason, typed);
  } catch (error) {
    // The gate already wrote its refusal on the record, and nothing reached
    // herdr, so the message is undelivered rather than in doubt.
    if (error instanceof PaneRefused) throw error;
    if (error instanceof HerdrApiError && child.lastStatus === 'blocked') {
      const refusedHere = typed({ refused: 'herdr refused the prompt, because the child is blocked on a dialog' });
      // Pane feature: herdr refused the parent's prompt, so the parent sees the
      // dialog that blocks the child and chooses the keys that answer it.
      const dialog = shownScreen(await herdr.paneRead({ paneId: child.paneId, source: 'detection', lines: 30 }).catch(() => BLANK_SCREEN));
      return { message: refusedHere, text: `herdr refused the prompt because ${child.name} is blocked. The dialog:\n${dialog}\n\nReply with agent_send keys, for example ["enter"] or ["down","enter"].` };
    }
    throw promptFailed(child, id, error as Error, typed);
  }
}

/** herdr types the message, once the pane passed the gate above. */
async function typeAfterGate(input: MessageInput, id: string, at: string, reason: string, typed: (how: Typing) => ChildMessage): Promise<MessageOutcome> {
  const { herdr, child } = input;
  const line = typedMessage({ id, from: input.from, at, text: input.text });
  // herdr answers agent_not_found for a pane where it lists no agent. For a
  // run still starting that means "not yet", so the line goes once herdr
  // lists the harness, within the start's bound (issue #735).
  const prompted = async (prompt: () => Promise<void>): Promise<void> => {
    try {
      await prompt();
    } catch (error) {
      const wait = notListedYet(error, child, input);
      if (wait === undefined) throw error;
      if (!(await harnessListed(herdr, child, wait, input.signal))) throw new HarnessNeverListed(error as HerdrApiError, wait);
      await prompt();
    }
  };
  if (input.brief) {
    // Pane feature: the parent that spawned this child asked for the brief
    // to reach it, and the session path was not available, so herdr types
    // the brief itself into the pane Bellwether just started, behind the
    // header every typed message carries. The person watching the pane reads
    // the task rather than a path to a file.
    await prompted(() => herdr.agentPrompt(child.paneId, line));
  } else {
    // TODO(api): a harness inbound path retires this for the harnesses that
    // have none yet: a message request in Codex's and Cline's MCP clients, or
    // OpenCode's and Kilo's session message API reached from the daemon.
    await prompted(() => herdr.agentPrompt(child.paneId, line));
  }
  const message = typed({ typed: true });
  return { message, text: `Prompted ${child.name}: herdr typed message ${id} into its pane, because ${reason.replace(/\.$/, '')}.` };
}

/**
 * The pane fallback refused the message before herdr saw it, and the record
 * already holds the reason as undelivered: herdr typed nothing (issue #821).
 */
export class PaneRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaneRefused';
  }
}

/**
 * herdr refused to type into a pane because it detects no agent there. Nothing
 * was typed, so the message is undelivered rather than in doubt, and a caller
 * that holds, such as a scheduled tick, can name the cause (issue #735).
 */
export class AgentNotInPane extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentNotInPane';
  }
}

/** A start's agent_not_found that outlasted the start's bound: herdr never listed the harness it detected. */
class HarnessNeverListed extends Error {
  readonly waitedMs: number;
  constructor(refusal: HerdrApiError, waitedMs: number) {
    super(refusal.message);
    this.name = 'HarnessNeverListed';
    this.waitedMs = waitedMs;
  }
}

/**
 * What herdr's agent_not_found means for this run, beside the send that got
 * it: the time left to wait for herdr to list a run still starting, or
 * undefined for any other error and for a run herdr already listed, which
 * takes the immediate refusal. A start passes its bound; otherwise the
 * record's `startingUntil`, which a spawn, a resume and a restart hold over
 * their start, gives it (issue #735).
 */
export function notListedYet(error: unknown, child: Pick<ChildRecord, 'startingUntil'>, input: Pick<MessageInput, 'detectWithinMs'>, now = Date.now()): number | undefined {
  if (!(error instanceof HerdrApiError) || error.code !== 'agent_not_found') return undefined;
  const left = input.detectWithinMs ?? (child.startingUntil ? Date.parse(child.startingUntil) - now : 0);
  return left > 0 ? left : undefined;
}

/**
 * Whether herdr lists an agent in the child's pane within `ms`. The
 * subscription opens before the one look at agent.get, so a detection in
 * between is not missed.
 */
async function harnessListed(herdr: HerdrClient, child: Pick<ChildRecord, 'paneId'>, ms: number, signal?: AbortSignal): Promise<boolean> {
  const controller = new AbortController();
  signal?.addEventListener('abort', () => controller.abort(), { once: true });
  let settle: (listed: boolean) => void = () => {};
  const listed = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  const timer = setTimeout(() => settle(false), ms);
  controller.signal.addEventListener('abort', () => settle(false), { once: true });
  try {
    const subscription = await herdr.subscribe(
      [{ type: 'pane.agent_detected', pane_id: child.paneId }],
      (event) => {
        const agent = event.data['agent'];
        if (event.data['pane_id'] === child.paneId && typeof agent === 'string' && agent) settle(true);
      },
      controller.signal,
    ).catch(() => undefined);
    const known = await herdr.request('agent.get', { target: child.paneId }, { signal: controller.signal }).then(
      (result) => {
        const agent = typeof result === 'object' && result !== null ? (result as Record<string, unknown>)['agent'] : undefined;
        const kind = typeof agent === 'object' && agent !== null ? (agent as Record<string, unknown>)['agent'] : undefined;
        return typeof kind === 'string' && kind !== '';
      },
      () => false,
    );
    if (known) settle(true);
    const answer = await listed;
    subscription?.close();
    return answer;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Socket errors raised before a connection opens, so herdr never received the request. */
const NOT_REACHED = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES']);

/** Whether a failed agent.prompt proves herdr typed nothing: it never got the request, or it lists no agent in the pane. Any other failure may have come after the keys. */
export function promptNeverTyped(error: unknown): boolean {
  return (error instanceof HerdrApiError && error.code === 'agent_not_found') || NOT_REACHED.has(String((error as NodeJS.ErrnoException).code));
}

/**
 * A failed agent.prompt, put on the record before the caller hears of it
 * (issue #234). An error never leaves the record silent: a request that never
 * reached herdr is recorded as undelivered, and one that left is recorded as
 * possibly typed, because herdr may have typed the text before the timeout
 * or the error came back. The error says which, so the caller knows whether
 * sending again could type the message twice.
 */
function promptFailed(child: ChildRecord, id: string, error: Error, typed: (how: Typing) => ChildMessage): Error {
  const why = error.message.replace(/[.\s]+$/, '');
  if (error instanceof HarnessNeverListed) {
    const within = `${Math.max(1, Math.round(error.waitedMs / 1000))} s`;
    typed({ refused: `herdr never listed the harness in the pane within ${within} of its start, so nothing was typed: ${why}` });
    return new AgentNotInPane(`herdr never listed ${child.kind} in ${child.name}'s pane ${child.paneId} within ${within} of its start, so nothing was typed: ${why}. The harness never appeared there. Message ${id} is on the record as undelivered.`);
  }
  // herdr names the refusal when it detects no agent in the pane, whatever holds its foreground, and types nothing (herdr 0.9.5, issue #735).
  if (error instanceof HerdrApiError && error.code === 'agent_not_found') {
    typed({ refused: `herdr sees no agent in the pane, so nothing was typed: ${why}` });
    return new AgentNotInPane(`herdr sees no agent in ${child.name}'s pane ${child.paneId}, so nothing was typed: ${why}. Message ${id} is on the record as undelivered.`);
  }
  if (NOT_REACHED.has(String((error as NodeJS.ErrnoException).code))) {
    typed({ refused: `herdr was not reachable, so nothing was typed: ${why}` });
    return new Error(`herdr was not reachable, so nothing was typed into ${child.name}'s pane: ${why}. Message ${id} is on the record as undelivered, and sending it again enters it once.`);
  }
  typed({ inDoubt: why });
  return new Error(`herdr may have typed message ${id} into ${child.name}'s pane: its agent.prompt failed after the request left, with ${why}. The record keeps the message as in doubt, and agent_list shows it. Read the pane with agent_read before you send it again, because a second agent_send could type it into the pane twice.`);
}

/** The session messages a child never read, which a reconnected session takes again. */
export function unreadSessionMessages(child: Pick<ChildRecord, 'messages'>): ChildMessage[] {
  return toReplay(child);
}

/** What a message's phase says, in the words agent_list uses for every message. */
function stateLine(message: ChildMessage): string {
  switch (phaseOf(message)) {
    case 'sending':
      return 'sending: its session has not answered yet';
    case 'held':
      return `held: its session did not take it, because ${(message.held ?? '').replace(/[.\s]+$/, '')}; it is never typed, and its session is offered it when it next connects`;
    case 'pushed':
      return 'pushed; not read yet';
    case 'unanswered':
      return `in doubt: ${(message.unanswered ?? '').replace(/[.\s]+$/, '')}, so its session may hold it; nothing was typed, and its session is offered it again when it next connects`;
    case 'relay-in-doubt':
      return `in doubt: not known whether its machine pushed it, because ${(message.relayInDoubt ?? '').replace(/[.\s]+$/, '')}; Bellwether asks again once the relay is back`;
    case 'typed-in-doubt':
      return `in doubt: not known whether herdr typed it, because its agent.prompt failed with ${message.typedInDoubt}; read its pane with agent_read before you send it again`;
    case 'typed':
      return 'typed; Bellwether cannot tell when the model read it';
    case 'read':
      return `read at ${message.readAt}`;
    case 'undelivered':
      return `undelivered: ${message.undelivered}`;
  }
}

/** One line per recent message, for agent_list. */
export function describeMessages(child: Pick<ChildRecord, 'name' | 'messages'>): string[] {
  return (child.messages ?? []).slice(-3).map((message) => {
    const path = message.path === 'session' ? `into its session through ${VIA_LABEL[message.via ?? ''] ?? 'its adapter (waiting for it to take the message)'}` : `typed into its pane, because ${message.reason ?? 'no reason was recorded'}`;
    return `${child.name}: message ${message.id} at ${message.at}, ${path}; ${stateLine(message)}. "${message.preview}"`;
  });
}
