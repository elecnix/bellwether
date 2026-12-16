// What crosses the relay for search_agent's handle read (issue #838): the
// sessions a parent asks about and the handles a far daemon answers. It
// imports nothing, because the daemon protocol, which every adapter loads,
// parses these, and the reader that opens transcripts stays in
// session-handles.ts.

/** One live session to read a handle for: the harness herdr detected, the session it reports, and the pane's folder. */
export interface HandleAsk {
  kind?: string;
  session: string;
  cwd?: string;
}

/** The asks a far parent sent, with any entry that lacks a session left out. */
export function parseHandleAsks(items: readonly unknown[]): HandleAsk[] {
  return items.flatMap((item): HandleAsk[] => {
    if (!item || typeof item !== 'object') return [];
    const { kind, session, cwd } = item as Record<string, unknown>;
    if (typeof session !== 'string' || !session) return [];
    return [{ session, ...(typeof kind === 'string' ? { kind } : {}), ...(typeof cwd === 'string' ? { cwd } : {}) }];
  });
}

/** The handles a far daemon answered, with any entry that is not a handle left out. */
export function parseHandles(text: string, host: string): Record<string, string> {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new Error(`machine ${host} answered the handle read with ${JSON.stringify(text.slice(0, 120))}`);
  }
  if (!answer || typeof answer !== 'object') return {};
  return Object.fromEntries(Object.entries(answer as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && Boolean(entry[1])));
}
