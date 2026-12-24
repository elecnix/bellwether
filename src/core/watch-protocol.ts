// The plugin protocol, plugin/1 (docs/design/watch-plugins.md, "The plugin
// protocol"): newline-delimited JSON both ways, one frame per line, 64 KiB at
// most per frame. The daemon writes `init`, `ack`, `delivered`, `read`,
// `call`, `pause`, `resume` and `stop` to the plugin's standard input, and
// reads `event`, `cursor`, `status`, `heartbeat`, `result` and `done` from
// its standard output. The `lines` protocol turns each line of output into
// one event instead. Everything here is pure, so the supervisor and the
// tests share one reading of a frame.
import { cutText } from './cut-text.ts';
import type { WatchCursor } from './watch-types.ts';

/** Who made a tool call, as a plugin hears it: the session's registry id, its pane and harness, and its child id when it has one. */
export interface ToolCaller {
  session: string;
  harness?: string;
  paneId?: string;
  childId?: string;
}

/** The largest frame either side sends. */
export const FRAME_MAX_BYTES = 64 * 1024;
/** How many events a plugin may have in flight without an ack. */
export const INFLIGHT_WINDOW = 32;

export type PluginStatus = 'ok' | 'degraded' | 'waiting';

export type PluginFrame =
  | { type: 'event'; id: string; cursor?: WatchCursor; hasCursor?: true; at: string; kind: string; text: string; meta?: Record<string, unknown>; coalesce?: string; files?: string[] }
  | { type: 'cursor'; cursor: WatchCursor }
  | { type: 'status'; status: PluginStatus; reason?: string }
  | { type: 'heartbeat' }
  | { type: 'result'; request: string; ok: boolean; text?: string; error?: string }
  | { type: 'done'; reason: string }
  | { type: 'resume-request'; key: string; to: string; text: string; card?: string; by?: 'person'; host?: string; asked?: string };

export type DaemonFrame =
  | { type: 'init'; watch: { id: string; name: string }; owner?: string; params: Record<string, unknown>; secrets: Record<string, string>; cursor?: WatchCursor; hasCursor: boolean; since: string; stateDir: string; instance?: string; machines?: string[]; resumeMarks?: true }
  | { type: 'machines'; machines: string[] }
  | { type: 'ack'; id: string }
  | { type: 'delivered'; id: string }
  | { type: 'read'; id: string }
  | { type: 'call'; request: string; tool: string; args: Record<string, unknown>; caller: ToolCaller }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'stop' }
  | { type: 'resume-result'; key: string; outcome: 'resumed' | 'queued' | 'refused'; paneId?: string; session?: string; position?: number; reason?: string };

/** A time as ISO 8601 in UTC, so two compare as text, or nothing for a value that is no time. */
export function isoTime(value: unknown): string | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

/** A frame the daemon refused, with a code the log and the health event name. */
export class FrameError extends Error {
  readonly code: 'invalid_json' | 'not_an_object' | 'unknown_type' | 'bad_field' | 'oversize' | 'window';

  constructor(code: FrameError['code'], message: string) {
    super(message);
    this.name = 'FrameError';
    this.code = code;
  }
}

/**
 * Whole lines out of a byte stream. A line longer than the frame limit is
 * skipped and counted, never held whole, so a plugin that floods one line
 * cannot grow the daemon's memory.
 */
export class FrameSplitter {
  private pending: Buffer[] = [];
  private heldBytes = 0;
  private skipping = false;

  push(chunk: Buffer): { lines: string[]; oversize: number } {
    const lines: string[] = [];
    let oversize = 0;
    let start = 0;
    for (let at = chunk.indexOf(0x0a); at >= 0; at = chunk.indexOf(0x0a, start)) {
      const piece = chunk.subarray(start, at);
      if (this.skipping || this.heldBytes + piece.length > FRAME_MAX_BYTES) oversize += 1;
      else lines.push(Buffer.concat([...this.pending, piece]).toString('utf8').replace(/\r$/, ''));
      this.pending = [];
      this.heldBytes = 0;
      this.skipping = false;
      start = at + 1;
    }
    const rest = chunk.subarray(start);
    if (rest.length && !this.skipping) {
      if (this.heldBytes + rest.length > FRAME_MAX_BYTES) {
        this.pending = [];
        this.heldBytes = 0;
        this.skipping = true;
      } else {
        this.pending.push(Buffer.from(rest));
        this.heldBytes += rest.length;
      }
    }
    return { lines, oversize };
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const bad = (message: string): FrameError => new FrameError('bad_field', message);

/** A short string of at most `max` characters, or a refusal that names the field. */
function shortString(frame: Record<string, unknown>, field: string, max: number, required = true): string | undefined {
  const value = frame[field];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || !value.length || value.length > max) throw bad(`${String(frame['type'])} needs ${field} as a string of 1 to ${max} characters`);
  return value;
}

/** A relative path inside the plugin's state directory: no absolute path and no `..`. */
function relativeFile(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 512 || value.startsWith('/') || value.split(/[\\/]/).includes('..') || value.includes('\0')) throw bad('an event names files as relative paths inside its stateDir');
  return value;
}

/** One frame from a plugin, read for the fields its type has. */
export function parsePluginFrame(line: string): PluginFrame {
  if (Buffer.byteLength(line) > FRAME_MAX_BYTES) throw new FrameError('oversize', `a frame of ${Buffer.byteLength(line)} bytes is over the ${FRAME_MAX_BYTES}-byte limit`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new FrameError('invalid_json', 'a frame is not JSON');
  }
  if (!isRecord(parsed)) throw new FrameError('not_an_object', 'a frame is a JSON object');
  const frame = parsed;
  switch (frame['type']) {
    case 'event': {
      const id = shortString(frame, 'id', 200) as string;
      const atText = shortString(frame, 'at', 64) as string;
      const at = Date.parse(atText);
      if (Number.isNaN(at)) throw bad('event needs at as an ISO time');
      const kind = shortString(frame, 'kind', 64) as string;
      if (typeof frame['text'] !== 'string') throw bad('event needs text as a string');
      const coalesce = shortString(frame, 'coalesce', 200, false);
      if (frame['meta'] !== undefined && !isRecord(frame['meta'])) throw bad('event meta is an object');
      if (frame['files'] !== undefined && (!Array.isArray(frame['files']) || frame['files'].length > 16)) throw bad('event files is a list of at most 16 paths');
      const files = Array.isArray(frame['files']) ? frame['files'].map(relativeFile) : undefined;
      return {
        type: 'event',
        id,
        ...('cursor' in frame ? { cursor: frame['cursor'], hasCursor: true as const } : {}),
        at: new Date(at).toISOString(),
        kind,
        text: frame['text'],
        ...(frame['meta'] !== undefined ? { meta: frame['meta'] as Record<string, unknown> } : {}),
        ...(coalesce !== undefined ? { coalesce } : {}),
        ...(files ? { files } : {}),
      };
    }
    case 'cursor':
      if (!('cursor' in frame)) throw bad('cursor needs cursor');
      return { type: 'cursor', cursor: frame['cursor'] };
    case 'status': {
      const status = frame['status'];
      if (status !== 'ok' && status !== 'degraded' && status !== 'waiting') throw bad('status is ok, degraded or waiting');
      const reason = shortString(frame, 'reason', 500, false);
      return { type: 'status', status, ...(reason ? { reason } : {}) };
    }
    case 'heartbeat':
      return { type: 'heartbeat' };
    case 'result': {
      const request = shortString(frame, 'request', 200) as string;
      if (typeof frame['ok'] !== 'boolean') throw bad('result needs ok as a boolean');
      const text = typeof frame['text'] === 'string' ? cutText(frame['text'], 8_000) : undefined;
      const error = typeof frame['error'] === 'string' ? cutText(frame['error'], 2_000) : undefined;
      return { type: 'result', request, ok: frame['ok'], ...(text !== undefined ? { text } : {}), ...(error !== undefined ? { error } : {}) };
    }
    case 'done':
      return { type: 'done', reason: shortString(frame, 'reason', 500, false) ?? 'the source ended' };
    case 'resume-request': {
      const key = shortString(frame, 'key', 500) as string;
      const to = shortString(frame, 'to', 300) as string;
      if (typeof frame['text'] !== 'string') throw bad('resume-request needs text as a string');
      const card = shortString(frame, 'card', 200, false);
      const host = shortString(frame, 'host', 253, false);
      const asked = isoTime(frame['asked']);
      // A person's act asked (issue #596). Any other value is refused, so a plugin cannot claim a third kind of asker.
      if (frame['by'] !== undefined && frame['by'] !== 'person') throw bad('resume-request: by is person or absent');
      return { type: 'resume-request', key, to, text: frame['text'], ...(card ? { card } : {}), ...(frame['by'] === 'person' ? { by: 'person' as const } : {}), ...(host ? { host } : {}), ...(asked ? { asked } : {}) };
    }
    default:
      throw new FrameError('unknown_type', `a frame of type ${JSON.stringify(frame['type'])} is not in plugin/1`);
  }
}

/** One frame to a plugin, as one line. */
export function formatDaemonFrame(frame: DaemonFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

/** The events a plugin has sent that the daemon has not acknowledged yet. */
export class InflightWindow {
  private readonly ids = new Set<string>();

  /** Count one more event in flight, or answer false when the window was already full. */
  add(id: string): boolean {
    if (this.ids.size >= INFLIGHT_WINDOW) return false;
    this.ids.add(id);
    return true;
  }

  ack(id: string): void {
    this.ids.delete(id);
  }

  get full(): boolean {
    return this.ids.size >= INFLIGHT_WINDOW;
  }

  clear(): void {
    this.ids.clear();
  }
}

/**
 * One line of a `lines` plugin as an event. The id is the run and the line's
 * number, because such a plugin keeps its own cursor and does not replay. A
 * line that is a JSON object with a `text` may name its own id, kind, time,
 * metadata and coalesce key.
 */
export function lineEvent(line: string, where: { run: string; n: number; at: string; kind: string }): Extract<PluginFrame, { type: 'event' }> | undefined {
  if (!line.trim()) return undefined;
  const fallback = { type: 'event' as const, id: `l-${where.run}-${where.n}`, at: where.at, kind: where.kind, text: line };
  if (!line.trimStart().startsWith('{')) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return fallback;
  }
  if (!isRecord(parsed) || typeof parsed['text'] !== 'string') return fallback;
  const pick = (field: string, max: number): string | undefined => {
    const value = parsed[field];
    return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
  };
  const at = pick('at', 64);
  const parsedAt = at ? Date.parse(at) : Number.NaN;
  return {
    type: 'event',
    id: pick('id', 200) ?? fallback.id,
    at: Number.isNaN(parsedAt) ? where.at : new Date(parsedAt).toISOString(),
    kind: pick('kind', 64) ?? where.kind,
    text: parsed['text'],
    ...(isRecord(parsed['meta']) ? { meta: parsed['meta'] } : {}),
    ...(pick('coalesce', 200) ? { coalesce: pick('coalesce', 200) as string } : {}),
  };
}
