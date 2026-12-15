// The signing handle of a live session that no Bellwether record names
// (issue #798 follow-up). A session started by hand never passes through a
// spawn, an adoption or a resume, so neither a child record nor a knowledge
// entry has its handle. herdr still reports its harness and its session, and
// the harness's transcript starts with the injected handle, so the machine
// that holds the transcript reads it there with the harness's own reader.
//
// Only the handle leaves this module: a far daemon answers a parent's
// `relay-search-handles` with handles alone, never transcript text.
import type { HandleAsk } from './handle-ask.ts';
import { harnessNamed } from './harnesses/index.ts';

export type { HandleAsk } from './handle-ask.ts';


/** The handle the session's transcript starts with, on this machine, or undefined when its harness injects none or the file is not here. */
export function handleHere(ask: HandleAsk): string | undefined {
  const conversation = harnessNamed(ask.kind)?.conversation;
  if (!conversation?.signingHandle) return undefined;
  try {
    const found = conversation.locate(ask.session, ask.cwd);
    return found.path ? conversation.signingHandle(found.path) : undefined;
  } catch {
    return undefined;
  }
}

/** Each session's handle on this machine, keyed by the session as herdr reported it. A session with none is left out. */
export function handlesHere(asks: readonly HandleAsk[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const ask of asks) {
    const handle = handleHere(ask);
    if (handle) found[ask.session] = handle;
  }
  return found;
}
