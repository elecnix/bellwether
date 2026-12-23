// The cards a child's session still waits on, asked of the inbox before a
// retirement ends that session. A card the session posted names
// it as `<harness>:<session>`, the same id `bellwether ancestry` takes, so one
// search finds every card it owes the person or the person owes it. Retirement
// refuses while one is open, because the person's answer would have no session
// to reach, and `orphan_cards` is the caller's word that it leaves them anyway.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sessionIdOf } from './ancestry.ts';
import { kindOfHarness } from './harnesses/index.ts';

/**
 * The card states whose answer has not reached its agent, or never came: the
 * person still owes one, or the agent has not read the one they gave. All of
 * them leave something undone when the session ends.
 */
export const WAITING_CARD_STATES = ['in-triage', 'held', 'open', 'orphaned', 'answered', 'delivered'] as const;

/** One card a session still waits on, as the refusal names it. */
export interface WaitingCard {
  id: string;
  state: string;
  /** The card's title, when the inbox sends it in the clear. A hosted inbox seals it. */
  title?: string;
}

/** What the inbox said about a session's cards, or why it could not be asked. */
export type CardAnswer = { cards: WaitingCard[] } | { unknown: string };

/** Where the inbox is and which token reaches it. */
export interface CardPlace {
  url: string;
  token: string;
  /** The key of a sealed inbox, which opens it when it answers 428. Only a pairing file holds one. */
  key?: string;
}

/** A request to the inbox. A locked sealed inbox answers 428, so it is opened with the pairing's key and asked once more. */
export async function inboxFetch(place: CardPlace, route: string, init: RequestInit = {}, doFetch: typeof fetch = fetch): Promise<Response> {
  const headers = { authorization: `Bearer ${place.token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) };
  const send = () => doFetch(`${place.url}${route}`, { ...init, headers });
  const answer = await send();
  if (answer.status !== 428 || !place.key) return answer;
  await (await doFetch(`${place.url}/v1/key/open`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ key: place.key }), ...(init.signal ? { signal: init.signal } : {}) })).body?.cancel();
  return send();
}

/** How long a lookup may take before the gate gives up on it and says so. */
const CARD_TIMEOUT_MS = 2_000;

/**
 * The inbox this machine's sessions post to, found the way the your-attention
 * command finds it, under `~/.your-attention` or `YOUR_ATTENTION_HOME`:
 * `YOUR_ATTENTION_URL` with `YOUR_ATTENTION_TOKEN`, then the pairing in
 * `client.json`, then the inbox this machine serves, whose address is in
 * `server.json` and whose agent token is in `agent-token`. Each source counts
 * only when it gives both, so one's address never goes with another's token. A
 * machine with none has no cards to check, and the gate lets a retirement through.
 */
export function cardPlace(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): CardPlace | undefined {
  const dir = env['YOUR_ATTENTION_HOME'] || path.join(home, '.your-attention');
  const read = (name: string): string | undefined => {
    try {
      return fs.readFileSync(path.join(dir, name), 'utf8').trim();
    } catch {
      return undefined;
    }
  };
  const field = (name: string, key: string): unknown => {
    try {
      return (JSON.parse(read(name) ?? '') as Record<string, unknown> | null)?.[key];
    } catch {
      return undefined;
    }
  };
  const both = (url: unknown, token: unknown): CardPlace | undefined =>
    typeof url === 'string' && url.trim() && typeof token === 'string' && token.trim() ? { url: url.trim().replace(/\/+$/, ''), token: token.trim() } : undefined;
  const found =
    both(env['YOUR_ATTENTION_URL'], env['YOUR_ATTENTION_TOKEN']) ??
    both(field('client.json', 'url'), field('client.json', 'token')) ??
    both(field('server.json', 'url'), read('agent-token'));
  // The key goes only to the address its pairing names.
  const key = field('client.json', 'key');
  const paired = both(field('client.json', 'url'), 'any');
  return found && typeof key === 'string' && paired?.url === found.url ? { ...found, key } : found;
}

/** The cards a session still waits on, from one paged search of the inbox. */
export async function openCardsOf(
  agent: string,
  options: { place?: CardPlace; fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<CardAnswer> {
  const place = options.place ?? cardPlace();
  // No inbox on this machine means no card was ever posted from it.
  if (!place) return { cards: [] };
  const doFetch = options.fetch ?? fetch;
  const query = `/v1/search?q=*&agent=${encodeURIComponent(agent)}&format=page&limit=100`;
  try {
    const answer = await inboxFetch(place, query, { signal: AbortSignal.timeout(options.timeoutMs ?? CARD_TIMEOUT_MS) }, doFetch);
    if (!answer.ok) return { unknown: `the inbox at ${place.url} answered ${answer.status}` };
    const body: unknown = await answer.json();
    const results = typeof body === 'object' && body !== null && Array.isArray((body as { results?: unknown }).results) ? ((body as { results: unknown[] }).results as Record<string, unknown>[]) : [];
    const waiting = new Set<string>(WAITING_CARD_STATES);
    const cards: WaitingCard[] = [];
    for (const result of results) {
      const card = typeof result['card'] === 'object' && result['card'] !== null ? (result['card'] as Record<string, unknown>) : undefined;
      const state = typeof result['state'] === 'string' ? result['state'] : undefined;
      const id = typeof card?.['id'] === 'string' ? card['id'] : undefined;
      if (!state || !id || !waiting.has(state)) continue;
      const title = typeof card?.['title'] === 'string' ? card['title'] : undefined;
      cards.push({ id, state, ...(title ? { title } : {}) });
    }
    return { cards };
  } catch (error) {
    return { unknown: `the inbox at ${place.url} could not be asked (${(error as Error).message})` };
  }
}

/** What the gate decided: a refusal for the caller, or a note its reply carries. */
export interface CardGate {
  refusal?: string;
  note?: string;
}

/** One card, as a refusal lists it: its state, its id, and its title when the inbox sent one. */
export function describedCard(card: WaitingCard): string {
  const title = card.title ? ` "${card.title}"` : '';
  return `${card.id} (${card.state}${title})`;
}

/**
 * The agent id a session's cards name, `<harness>:<session>` in the notation
 * `bellwether ancestry` takes, or undefined for a record with no harness
 * session, which has posted no card this daemon can find.
 */
export function cardAgent(kind: string, session: string | undefined): string | undefined {
  const id = session ? sessionIdOf(session) : '';
  return id ? `${kindOfHarness(kind)}:${id}` : undefined;
}

/**
 * The gate's answer for a session that is going away: a refusal naming every
 * card it still waits on, unless the caller passed `orphan_cards`, in which
 * case the reply carries a note naming what it leaves behind. An inbox that
 * cannot be asked does not block a retirement: the note says it was not
 * checked, so the parent can decide.
 */
export function cardGate(actor: string, agent: string | undefined, answer: CardAnswer, orphanCards: boolean): CardGate {
  if ('unknown' in answer) return { note: `${actor}'s cards were not checked: ${answer.unknown}.` };
  if (!answer.cards.length) return {};
  const list = answer.cards.map(describedCard).join(', ');
  const plural = answer.cards.length === 1 ? '' : 's';
  if (!orphanCards) {
    return {
      refusal: `${actor} still has ${answer.cards.length} open card${plural} it posted: ${list}. Closing it now leaves the person's answer with no session to reach, so Bellwether refuses. Close the card${plural}, or wait for the answer, or pass orphan_cards: true to retire anyway, and the person is told each card was orphaned. Nothing was written.`,
    };
  }
  return { note: `${actor} leaves ${answer.cards.length} open card${plural} behind, which the person should close: ${list}.` };
}
