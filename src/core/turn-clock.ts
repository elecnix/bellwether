// The turn clock: what one run of a child is doing, read from the harness's
// own record rather than from its screen (issue #693). It holds when the turn
// started, which tool calls are open and since when, and the last moment the
// turn produced something. A redraw is not one of its events, so a spinner or
// a ticking counter moves nothing here.
//
// Four events fold into it, whatever their source:
//
//   turn-start  the harness began a turn
//   tool-start  a tool call began, with its id, its tool and what it names
//   produced    a model message, or with `call` the result of that call
//   turn-stop   the turn ended
//
// A harness entry declares where its events come from (`classify.activity`
// in `src/core/harnesses/types.ts`): its own adapter sends them (`events`), or
// the watcher reads them from the transcript with `src/core/transcript-cursor.ts`
// (`transcript`). The clock lives in the daemon's memory, in `activityBook` for
// an adapter's events and in the watcher for a transcript, and never on the
// record: a write per tool call on every child is a cost the
// daemon does not pay. What keeps a notice from repeating across a restart is
// the id of the call a stuck event named, which `turn.ts` writes once per
// notice. After a restart the clock is rebuilt from the harness's record at
// the next look, and until then it is unknown and raises nothing.

/** One tool call the turn has open: its id, its tool, what it names, and when it began. */
export interface ClockCall {
  readonly id: string;
  readonly tool: string;
  readonly detail?: string;
  readonly since: number;
  /** The model message the call belongs to, when the harness names one. */
  readonly message?: string;
}

/** What one run of a child is doing, as its harness recorded it. */
export interface TurnClock {
  /** When the newest turn began, when a source said so. */
  readonly turnStartedAt?: number;
  /** When the newest turn ended, when a source said so. */
  readonly stoppedAt?: number;
  /** The last moment the turn produced something: a start, a call, a message or a result. */
  readonly movedAt?: number;
  /** The calls open now, oldest first. */
  readonly calls: readonly ClockCall[];
}

export type ActivityEvent =
  | { readonly kind: 'turn-start'; readonly at: number }
  | { readonly kind: 'tool-start'; readonly at: number; readonly id: string; readonly tool: string; readonly detail?: string; readonly message?: string }
  | { readonly kind: 'produced'; readonly at: number; readonly call?: string; readonly message?: string }
  | { readonly kind: 'turn-stop'; readonly at: number };

export const ACTIVITY_KINDS = ['turn-start', 'tool-start', 'produced', 'turn-stop'] as const;

export const EMPTY_CLOCK: TurnClock = { calls: [] };

function later(held: number | undefined, at: number): number {
  return held === undefined || at > held ? at : held;
}

/**
 * Fold one event into the clock. The result is a new object, and the input
 * is never changed.
 *
 * A turn that starts or stops leaves no call open: a call from before it
 * belongs to a turn that is over. A model message closes every open call of
 * an earlier message, because a harness writes the next message only once
 * the calls before it ended, so a call still open there was interrupted. A
 * call that began before the newest turn stopped is a late read of that turn,
 * and opens nothing.
 */
export function foldActivity(clock: TurnClock, event: ActivityEvent): TurnClock {
  const movedAt = later(clock.movedAt, event.at);
  switch (event.kind) {
    case 'turn-start':
      return { ...clock, turnStartedAt: later(clock.turnStartedAt, event.at), movedAt, calls: clock.calls.filter((call) => call.since > event.at) };
    case 'turn-stop':
      return { ...clock, stoppedAt: later(clock.stoppedAt, event.at), movedAt, calls: [] };
    case 'tool-start': {
      if (clock.calls.some((call) => call.id === event.id)) return { ...clock, movedAt };
      if (clock.stoppedAt !== undefined && event.at <= clock.stoppedAt && (clock.turnStartedAt === undefined || clock.turnStartedAt <= clock.stoppedAt)) return { ...clock, movedAt };
      const call: ClockCall = { id: event.id, tool: event.tool, since: event.at, ...(event.detail ? { detail: event.detail } : {}), ...(event.message ? { message: event.message } : {}) };
      return { ...clock, movedAt, calls: [...clock.calls, call] };
    }
    case 'produced': {
      if (event.call !== undefined) return { ...clock, movedAt, calls: clock.calls.filter((call) => call.id !== event.call) };
      // A model message: a call of an earlier message that never got its result was left behind.
      const calls = clock.calls.filter((call) => (event.message === undefined ? call.since > event.at : call.message === event.message));
      return { ...clock, movedAt, calls };
    }
  }
}

/** Fold events in order. */
export function foldAll(clock: TurnClock, events: readonly ActivityEvent[]): TurnClock {
  return events.reduce(foldActivity, clock);
}

/** The call the turn has been inside longest, or undefined when none is open. */
export function oldestCall(clock: TurnClock | undefined): ClockCall | undefined {
  if (!clock?.calls.length) return undefined;
  return clock.calls.reduce((oldest, call) => (call.since < oldest.since ? call : oldest));
}

/** Read one event from the arguments an adapter sent, or undefined when they name none. */
export function activityEventFrom(args: Record<string, unknown>, now: number): ActivityEvent | undefined {
  const kind = args['event'];
  const stamp = typeof args['at'] === 'number' && Number.isFinite(args['at']) ? args['at'] : typeof args['at'] === 'string' ? Date.parse(args['at']) : NaN;
  const at = Number.isFinite(stamp) ? stamp : now;
  const text = (key: string): string | undefined => (typeof args[key] === 'string' && (args[key] as string).length ? (args[key] as string) : undefined);
  if (kind === 'turn-start' || kind === 'turn-stop') return { kind, at };
  if (kind === 'tool-start') {
    const id = text('id');
    if (!id) return undefined;
    const detail = text('detail');
    return { kind, at, id, tool: text('tool') ?? 'a tool', ...(detail ? { detail } : {}) };
  }
  if (kind === 'produced') {
    const call = text('call');
    return { kind, at, ...(call ? { call } : {}) };
  }
  return undefined;
}

/**
 * The call a child's adapter makes for each event of its turn. No model sees
 * it. The daemon folds the event into the clock of the caller's child id and
 * pane, as its hello named them, with no registry read, because it comes once
 * per tool call.
 */
export const ACTIVITY_NOTICE = 'child_activity';

/** The most clocks the book keeps. A daemon watches far fewer children, so the cap only bounds a caller that names ids no registry holds. */
export const BOOK_LIMIT = 4096;

interface Held {
  /** The pane the run lives in: a child in another pane is another run, with a clock of its own. */
  run: string;
  clock: TurnClock;
}

/**
 * The clocks a child's own adapter fills, one per child, for the run in the
 * pane the adapter's hello named. The tool handler that takes the adapter's
 * events writes here, and the watcher reads it on each pass. A clock the
 * watcher builds from a transcript stays with that watcher. It is memory only:
 * a daemon that starts again reads the transcript until the adapter speaks.
 */
export class ActivityBook {
  private readonly clocks = new Map<string, Held>();

  /** Fold events for a child's run. Events for another pane start that run's clock afresh. */
  note(childId: string, run: string, events: readonly ActivityEvent[]): TurnClock {
    const held = this.clocks.get(childId);
    const base = held && held.run === run ? held.clock : EMPTY_CLOCK;
    const clock = foldAll(base, events);
    // The newest write goes last, so the oldest clock is the first to drop.
    this.clocks.delete(childId);
    this.clocks.set(childId, { run, clock });
    if (this.clocks.size > BOOK_LIMIT) this.clocks.delete(this.clocks.keys().next().value as string);
    return clock;
  }

  /** The clock of a child's run, or undefined when its adapter has not spoken for it. */
  read(childId: string, run: string): TurnClock | undefined {
    const held = this.clocks.get(childId);
    return held && held.run === run ? held.clock : undefined;
  }

  forget(childId: string): void {
    this.clocks.delete(childId);
  }
}

/** The daemon's one book. Tests that need their own pass a new ActivityBook to the watcher. */
export const activityBook = new ActivityBook();
