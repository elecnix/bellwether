// @ts-check
// The slack-channel plugin's pure parts: the rules a preset gives, the text a
// rule reads from a message, where each channel's cursor starts, and one poll
// of every channel, which turns new messages into the frames the plugin sends.
import { meta } from '../_lib/plugin1.js';
import { msToTs, tsToIso } from '../_lib/slack.js';

/** A refusal of the watch's parameters, which no restart would fix. */
export class ParamsRefused extends Error {}

/** The parts of a message a rule can match. */
export const FIELDS = ['text', 'attachments', 'blocks', 'username'];
const DEFAULT_FIELDS = ['text', 'attachments', 'blocks'];

/**
 * @typedef {{ kind: string, regex: RegExp, fields: string[], channels?: string[] }} Rule
 * @typedef {{ channels: Record<string, string> }} Cursor
 * @typedef {{ ts: string, text?: string, user?: string, username?: string, bot_id?: string, bot_profile?: { name?: string }, thread_ts?: string, subtype?: string, attachments?: any[], blocks?: any[] }} Message
 * @typedef {{ type: 'event', id: string, kind: string, text: string, at: string, meta: Record<string, string>, cursor: Cursor }} EventFrame
 * @typedef {{ type: 'cursor', cursor: Cursor }} CursorFrame
 */

/**
 * Rules from the parameters, each with its pattern compiled.
 * @param {unknown} raw
 * @returns {Rule[]}
 */
export function compileRules(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new ParamsRefused('rules holds at least one rule: a kind and a pattern.');
  return raw.map((rule, index) => {
    const at = `rules[${index}]`;
    if (!rule || typeof rule.kind !== 'string' || !/^[a-z0-9_.-]{1,32}$/.test(rule.kind)) throw new ParamsRefused(`${at}.kind is a short lower case name.`);
    if (typeof rule.pattern !== 'string' || !rule.pattern) throw new ParamsRefused(`${at}.pattern is a regular expression.`);
    const flags = rule.flags ?? '';
    if (typeof flags !== 'string' || !/^[imsu]*$/.test(flags)) throw new ParamsRefused(`${at}.flags takes i, m, s and u.`);
    const fields = rule.fields ?? DEFAULT_FIELDS;
    if (!Array.isArray(fields) || !fields.length || !fields.every((field) => FIELDS.includes(field))) throw new ParamsRefused(`${at}.fields takes ${FIELDS.join(', ')}.`);
    let regex;
    try {
      regex = new RegExp(rule.pattern, flags);
    } catch (error) {
      throw new ParamsRefused(`${at}.pattern does not compile: ${/** @type {Error} */ (error).message}`);
    }
    return { kind: rule.kind, regex, fields, ...(Array.isArray(rule.channels) ? { channels: rule.channels } : {}) };
  });
}

/** @param {any} value @returns {string} */
const str = (value) => (typeof value === 'string' ? value : '');

/** The text of a block, a rich text element, or a list of either. @param {any} node @returns {string[]} */
function blockText(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(blockText);
  if (node.type === 'text' || node.type === 'link') return [str(node.text) || str(node.url)];
  if (node.type === 'mrkdwn' || node.type === 'plain_text') return [str(node.text)];
  if (node.type === 'rich_text_section' || node.type === 'rich_text_preformatted' || node.type === 'rich_text_quote') return [blockText(node.elements).join('')];
  const out = [];
  if (node.text) out.push(...blockText(node.text));
  if (node.fields) out.push(...blockText(node.fields));
  if (node.elements) out.push(...blockText(node.elements));
  return out;
}

/**
 * The text of the fields a rule reads, one part per line.
 * @param {Message} message
 * @param {string[]} fields
 */
export function messageText(message, fields) {
  /** @type {string[]} */
  const parts = [];
  for (const field of fields) {
    if (field === 'text') parts.push(str(message.text));
    else if (field === 'username') parts.push(str(message.username) || str(message.bot_profile?.name));
    else if (field === 'attachments')
      for (const attachment of message.attachments ?? []) {
        parts.push(str(attachment.pretext), str(attachment.title), str(attachment.text));
        for (const item of attachment.fields ?? []) parts.push([str(item.title), str(item.value)].filter(Boolean).join(': '));
        if (!attachment.pretext && !attachment.title && !attachment.text) parts.push(str(attachment.fallback));
      }
    else if (field === 'blocks') parts.push(...blockText(message.blocks ?? []));
  }
  return parts.filter(Boolean).join('\n');
}

/**
 * Where each channel's read starts. A cursor the daemon kept carries on; a new
 * watch starts at `since`: now, the beginning, or an ISO time; and a channel
 * the cursor lacks, added to the parameters later, starts at now.
 * @param {string[]} channels
 * @param {{ hasCursor: boolean, cursor?: any, since: string }} init
 * @param {number} now
 * @returns {Cursor}
 */
export function startCursor(channels, init, now) {
  const kept = init.hasCursor && init.cursor && typeof init.cursor.channels === 'object' ? init.cursor.channels : undefined;
  let first = msToTs(now);
  if (!kept && init.since === 'beginning') first = '0';
  else if (!kept && init.since !== 'now' && !Number.isNaN(Date.parse(init.since))) first = msToTs(Date.parse(init.since));
  /** @type {Record<string, string>} */
  const out = {};
  for (const channel of channels) out[channel] = typeof kept?.[channel] === 'string' ? kept[channel] : kept ? msToTs(now) : first;
  return { channels: out };
}

/**
 * Every message after `oldest` in one channel, oldest first. Slack answers
 * newest first, a page at a time, so the read collects every page first.
 * @param {string} channel
 * @param {string} oldest
 * @param {import('../_lib/slack.js').SlackCall} call
 * @returns {Promise<Message[]>}
 */
export async function readHistory(channel, oldest, call) {
  /** @type {Message[]} */
  const messages = [];
  let next = '';
  do {
    const answer = await call('conversations.history', { channel, oldest, inclusive: 'false', limit: '200', ...(next ? { cursor: next } : {}) });
    messages.push(...(answer.messages ?? []));
    next = answer.has_more ? String(answer.response_metadata?.next_cursor ?? '') : '';
  } while (next);
  return messages.filter((message) => typeof message.ts === 'string' && Number(message.ts) > Number(oldest)).sort((a, b) => Number(a.ts) - Number(b.ts));
}

/**
 * One poll of every channel: an event for each rule each new message matches,
 * then a cursor past everything read. An event carries the cursor up to its
 * message only when it is that message's last event, so a run that stops
 * between two events of one message sends the second again.
 * @param {{ channels: string[], rules: Rule[], cursor: Cursor, call: import('../_lib/slack.js').SlackCall, onChannelError?: (channel: string, error: Error) => boolean }} poll
 * @returns {Promise<(EventFrame | CursorFrame)[]>}
 */
export async function pollOnce(poll) {
  /** @type {(EventFrame | CursorFrame)[]} */
  const frames = [];
  const position = { ...poll.cursor.channels };
  for (const channel of poll.channels) {
    let messages;
    try {
      messages = await readHistory(channel, position[channel] ?? '0', poll.call);
    } catch (error) {
      if (poll.onChannelError?.(channel, /** @type {Error} */ (error))) continue;
      throw error;
    }
    for (const message of messages) {
      // One event per kind: two rules of one kind would give one id twice.
      const kinds = new Set();
      const matched = poll.rules.filter((rule) => (!rule.channels || rule.channels.includes(channel)) && !kinds.has(rule.kind) && rule.regex.test(messageText(message, rule.fields)) && kinds.add(rule.kind));
      matched.forEach((rule, index) => {
        const last = index === matched.length - 1;
        const cursor = { channels: { ...position, ...(last ? { [channel]: message.ts } : {}) } };
        frames.push({
          type: 'event',
          id: `${channel}-${message.ts}-${rule.kind}`,
          kind: rule.kind,
          text: messageText(message, DEFAULT_FIELDS) || messageText(message, rule.fields),
          at: tsToIso(message.ts),
          meta: meta({ channel, ts: message.ts, thread_ts: message.thread_ts !== message.ts ? message.thread_ts : undefined, user: message.user, bot: message.bot_profile?.name ?? message.username }),
          cursor,
        });
      });
      position[channel] = message.ts;
    }
  }
  frames.push({ type: 'cursor', cursor: { channels: position } });
  return frames;
}
