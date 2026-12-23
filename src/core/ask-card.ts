// Asking the operator on a your-attention card (issue #884). A session that
// asks to widen its own launch line never gets it at once: the daemon posts a
// card that names the session, the flags to add and the line it runs with now,
// and waits for the person's answer. An approval takes the restart, a declined
// card leaves the session as it was and tells it why.
//
// The cards go through the inbox's own command, `your-attention`, so the
// daemon keeps no inbox client of its own: that command holds the token and
// the key of a sealed inbox, opens the inbox on a 428, and keeps its stream
// reconnecting. `post` makes the card, `watch` streams the answers to cards
// posted under a Bellwether agent id of its own, and `ack` marks the answer
// read once the grant is on the record. The card's agent id is
// `bellwether:<harness>:<session>`: the session's own inbox channel holds the
// same token, and an answer addressed to the session would reach that channel
// too, whose acknowledgment could take it before this daemon saw it.
//
// Where the proof that a person answered comes from (issue #884). An `answer`
// event on the agent stream exists only after the inbox stored an answer, and
// only the inbox's owner role stores one: `POST /v1/cards/<id>/answer` refuses
// every role but owner, and the inbox's other paths that write an answer (a
// hand-over or a forward carrying one) are owner-only too. An agent closes a
// card with `POST /v1/cards/<id>/close` (the `card_close` tool): a close writes
// no answer and sends no event on an agent stream, so it can neither approve
// nor end this wait. A line for another card, or for anything but an answer,
// is not this card's answer and is ignored. The grant is only as strong as the
// custody of the owner token: a session that could read an owner token could
// answer as the owner, the same limit every inbox approval has.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { cardAgent, cardPlace } from './open-cards.ts';
import { executables, installCandidates, pathCandidates } from './binaries.ts';

/** The command that posts and watches the cards. */
export const INBOX_COMMAND = 'your-attention';

/** Where the inbox's command is: the machine's `BELLWETHER_YOUR_ATTENTION`, this process's PATH, then the usual install directories. */
export function inboxCommand(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const named = env['BELLWETHER_YOUR_ATTENTION']?.trim();
  if (named) return fs.existsSync(named) ? named : undefined;
  return executables([...pathCandidates(INBOX_COMMAND, env['PATH']), ...installCandidates(INBOX_COMMAND, env)])[0];
}

/**
 * The agent id a card for this session goes to, so only the daemon's own
 * watch stream receives the answer: `bellwether:` before the `<harness>:<id>`
 * the inbox uses for the session. Undefined for a record with no session.
 */
export function argCardAgent(kind: string, session: string | undefined): string | undefined {
  const agent = cardAgent(kind, session);
  return agent ? `bellwether:${agent}` : undefined;
}

/** Why the operator cannot be asked. */
export const NO_INBOX_REFUSAL = `This machine has no inbox Bellwether can reach, so the operator cannot be asked to approve a session widening its own permissions, and the restart did not run. A parent may grant it with agent_restart child=<name> add_args=[...] from a session whose own line carries the flag, or the operator may restart the session by hand.`;

/** What the operator answered on the card, or why there is no answer. */
export type ArgCardAnswer =
  | { kind: 'approved'; card: string; at: string }
  | { kind: 'declined'; card: string; at: string; comment?: string }
  | { kind: 'expired'; card: string }
  | { kind: 'cancelled'; card: string }
  | { kind: 'unavailable'; reason: string };

/** What a post or an ack takes, for a test to replace the command or the environment. */
export interface ArgCardOptions {
  env?: NodeJS.ProcessEnv;
  /** The command to run. Absent, `inboxCommand` finds it. */
  bin?: string;
  signal?: AbortSignal;
  /** When the wait gives up, as an ISO time. */
  until?: string;
  /** How long a post or an ack may take. */
  commandMs?: number;
}

function run(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ stdout: string; error?: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) resolve({ stdout: String(stdout ?? ''), error: String(stderr || error.message).trim() || error.message });
      else resolve({ stdout: String(stdout ?? '') });
    });
  });
}

/** Whether the inbox is configured for this machine at all. */
export function inboxReachable(env: NodeJS.ProcessEnv = process.env): boolean {
  return cardPlace(env) !== undefined;
}

/**
 * The options a widening card offers. The first is the approval, the second
 * the refusal, so an answer names one of them by its id or its label.
 */
const APPROVE = 'Approve';
const DECLINE = 'Decline';

/** Whether an answer approves the widening: only a pick of the Approve option does. */
export function answerApproves(choice: unknown, comment: unknown): boolean {
  if (typeof choice === 'string') {
    const value = choice.trim();
    if (value === APPROVE || value === APPROVE.toLowerCase() || value === 'o1') return true;
    if (value === DECLINE || value === DECLINE.toLowerCase() || value === 'o2') return false;
  }
  if (Array.isArray(choice)) return choice.length === 1 && answerApproves(choice[0], comment);
  return false;
}

/** What a post or a wait needs from the caller. */
export interface ArgCardAsk {
  /** The agent the answer goes to: the daemon's own id for the session, from `argCardAgent`. */
  agent: string;
  title: string;
  text: string;
}

/** Post the card and return its id, or why the inbox could not be reached. */
export async function postCard(ask: ArgCardAsk, options: ArgCardOptions = {}): Promise<{ card: string } | { unavailable: string }> {
  const env = options.env ?? process.env;
  const bin = options.bin ?? inboxCommand(env);
  if (!bin || !inboxReachable(env)) return { unavailable: !inboxReachable(env) ? 'this machine has no your-attention inbox configured' : `${INBOX_COMMAND} is not installed on it` };
  const posted = await run(bin, ['post', '--agent', ask.agent, '--title', ask.title, '--text', ask.text, '--option', APPROVE, '--option', DECLINE, '--priority', 'now'], env, options.commandMs ?? 30_000);
  const card = posted.stdout.trim().split('\n').at(-1)?.trim() ?? '';
  if (posted.error || !card) return { unavailable: `${INBOX_COMMAND} post failed: ${posted.error ?? 'it printed no card id'}` };
  return { card };
}

/** Wait for one card's answer on the inbox stream of the agent that posted it. */
export function waitOnCard(agent: string, card: string, options: ArgCardOptions = {}): Promise<ArgCardAnswer> {
  const env = options.env ?? process.env;
  const bin = options.bin ?? inboxCommand(env);
  if (!bin) return Promise.resolve({ kind: 'unavailable', reason: `${INBOX_COMMAND} is not installed on this machine` });
  return watchCard(bin, agent, card, env, options);
}

/** Post a card asking the operator to approve a widening, and wait for its answer. */
export async function askOnCard(ask: ArgCardAsk, options: ArgCardOptions = {}): Promise<ArgCardAnswer> {
  const posted = await postCard(ask, options);
  if ('unavailable' in posted) return { kind: 'unavailable', reason: posted.unavailable };
  return waitOnCard(ask.agent, posted.card, options);
}

/**
 * Read one line of the inbox stream: what it says about this card's answer,
 * or undefined when it is not an answer to this card. Only a `type: answer`
 * line whose card id is this card's counts; a close, a change, an answer to
 * another card and anything else never approves.
 */
export function answerFromLine(line: string, card: string): ArgCardAnswer | undefined {
  let event: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    event = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (event['type'] !== 'answer') return undefined;
  const answered = typeof event['card'] === 'object' && event['card'] !== null ? (event['card'] as Record<string, unknown>) : {};
  if (answered['id'] !== card) return undefined;
  const answer = typeof event['answer'] === 'object' && event['answer'] !== null ? (event['answer'] as Record<string, unknown>) : {};
  const values = typeof answer['values'] === 'object' && answer['values'] !== null ? (answer['values'] as Record<string, unknown>) : {};
  const answeredAt = new Date().toISOString();
  if (answerApproves(values['choice'], answer['comment'])) return { kind: 'approved', card, at: answeredAt };
  return { kind: 'declined', card, at: answeredAt, ...(typeof answer['comment'] === 'string' && answer['comment'].trim() ? { comment: answer['comment'].trim() } : {}) };
}

/**
 * Wait for the answer to one card on the inbox's stream for its agent. Watch
 * prints one JSON line per answer; the line whose card id is this card's ends
 * the wait.
 */
function watchCard(bin: string, agent: string, card: string, env: NodeJS.ProcessEnv, options: ArgCardOptions): Promise<ArgCardAnswer> {
  const untilMs = options.until ? Date.parse(options.until) : Number.POSITIVE_INFINITY;
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const stop = (answer: ArgCardAnswer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancelled);
      child.kill('SIGTERM');
      resolve(answer);
    };
    const cancelled = (): void => stop({ kind: 'cancelled', card });
    const child = spawn(bin, ['watch', '--agent', agent, '--type', 'answer'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const left = untilMs - Date.now();
    const timer = setTimeout(() => stop({ kind: 'expired', card }), Number.isFinite(left) ? Math.max(0, left) : 2 ** 31 - 1);
    timer.unref?.();
    if (Number.isFinite(untilMs) && left <= 0) stop({ kind: 'expired', card });
    if (options.signal?.aborted) cancelled();
    else options.signal?.addEventListener('abort', cancelled, { once: true });
    child.on('error', (error) => {
      stop({ kind: 'unavailable', reason: `${INBOX_COMMAND} watch failed: ${error.message}` });
    });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      buffer += String(chunk);
      for (;;) {
        const at = buffer.indexOf('\n');
        if (at < 0) break;
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        const answered = answerFromLine(line, card);
        if (answered) stop(answered);
      }
    });
    child.on('exit', () => {
      if (!settled) stop(signalAborted(options.signal) ? { kind: 'cancelled', card } : { kind: 'expired', card });
    });
  });
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Mark the card's answer read, now that the grant is on the record. A failure leaves the answer unread for a later watch. */
export async function ackCard(card: string, options: ArgCardOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const bin = options.bin ?? inboxCommand(env);
  if (!bin) return 'the inbox command is not installed';
  const done = await run(bin, ['ack', card], env, options.commandMs ?? 30_000);
  return done.error ? `${INBOX_COMMAND} ack failed: ${done.error}` : undefined;
}

/** The card's title, which names the session that asks. */
export function wideningTitle(name: string): string {
  return `${name} asks to restart with wider permissions`;
}

/** The card's text: the flags to add, the line the session runs with now, and what the answer does. */
export function wideningText(name: string, added: readonly string[], current: readonly string[], widenings: readonly string[]): string {
  const flags = added.join(' ');
  return [
    `**${name}** asked to restart itself with **${flags}**, which widens what it may do without asking (${widenings.join(', ')}).`,
    '',
    'Its launch line now:',
    '',
    '```',
    current.length ? current.join(' ') : '(no extra arguments)',
    '```',
    '',
    `After the restart it would run with:`,
    '',
    '```',
    `${current.join(' ')} ${flags}`.trim(),
    '```',
    '',
    '**Approve** restarts it on the same session with those arguments, once its turn ends. **Decline** leaves it as it was and tells it you declined.',
  ].join('\n');
}
