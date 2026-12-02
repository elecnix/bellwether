// `bellwether watch-host <module>`: a plugin written as a JavaScript module
// runs under this small host, which speaks plugin/1 for it on standard input
// and output (docs/design/watch-plugins.md, "A plugin is a command with a
// manifest"). The module never runs inside the daemon: the host is a process
// of its own, which the supervisor starts like any other plugin command.
//
// The module's default export takes the host and resolves when its source has
// nothing more to say:
//
//   export default async function plugin(host) {
//     host.onCall(async (tool, args, caller) => ({ ok: true, text: `${tool} for ${caller.session}` }));
//     for await (const item of source(host.init.params, host.init.cursor)) {
//       await host.emit({ id: item.id, kind: 'comment', text: item.body, cursor: item.cursor });
//     }
//     host.done('the pull request merged');
//   }
//
// `emit` resolves once the daemon has the event and its cursor on disk, and
// waits while 32 events are in flight or the daemon has paused the plugin. The
// host sends a heartbeat on its own while the event loop turns, so a module
// that spins without yielding stalls and is started again.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WatchCursor } from './watch-types.ts';
import type { ToolCaller } from './watch-protocol.ts';

export interface HostInit {
  watch: { id: string; name: string };
  /** The registry id of the session that receives the watch's events. */
  owner?: string;
  params: Record<string, unknown>;
  secrets: Record<string, string>;
  cursor?: WatchCursor;
  hasCursor: boolean;
  since: string;
  stateDir: string;
  instance?: string;
}

export interface HostEvent {
  id: string;
  kind: string;
  text: string;
  at?: string;
  meta?: Record<string, string>;
  coalesce?: string;
  files?: string[];
  cursor?: WatchCursor;
}

export interface WatchHost {
  init: HostInit;
  /** Resolves once the daemon has the event and its cursor on disk. */
  emit(event: HostEvent): Promise<void>;
  /** Move the cursor past items the module filtered out. */
  cursor(value: WatchCursor): void;
  status(status: 'ok' | 'degraded' | 'waiting', reason?: string): void;
  /** The source ended. The host exits once the frame is out. */
  done(reason: string): void;
  /** Answer a session's call to one of the tools the manifest declares, with the caller's identity. */
  onCall(handler: (tool: string, args: Record<string, unknown>, caller: ToolCaller) => Promise<{ ok: boolean; text?: string; error?: string }>): void;
  onFeedback(handler: (kind: 'delivered' | 'read', id: string) => void): void;
  /** Aborted when the daemon sends stop or closes standard input. */
  signal: AbortSignal;
}

/** How often the host says it is alive, unless the supervisor's environment names the period. */
const DEFAULT_HEARTBEAT_MS = 60_000;

export async function runWatchHost(modulePath: string, io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream; exit: (code: number) => void } = { input: process.stdin, output: process.stdout, exit: (code) => process.exit(code) }): Promise<void> {
  const write = (frame: Record<string, unknown>): void => {
    io.output.write(`${JSON.stringify(frame)}\n`);
  };
  const stop = new AbortController();
  const acks = new Map<string, () => void>();
  let paused = false;
  const resumeWaiters: (() => void)[] = [];
  const windowWaiters: (() => void)[] = [];
  let callHandler: Parameters<WatchHost['onCall']>[0] | undefined;
  let feedbackHandler: Parameters<WatchHost['onFeedback']>[0] | undefined;
  let resolveInit: (init: HostInit) => void = () => {};
  const initialized = new Promise<HostInit>((resolve) => {
    resolveInit = resolve;
  });
  let buffered = '';
  io.input.setEncoding?.('utf8');
  io.input.on('data', (chunk: string | Buffer) => {
    buffered += chunk.toString();
    for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      let frame: { type?: string; id?: string; request?: string; tool?: string; args?: Record<string, unknown>; caller?: ToolCaller } & Partial<HostInit>;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame.type === 'init') resolveInit(frame as unknown as HostInit);
      else if (frame.type === 'ack' && frame.id) {
        acks.get(frame.id)?.();
        acks.delete(frame.id);
        windowWaiters.shift()?.();
      } else if (frame.type === 'pause') paused = true;
      else if (frame.type === 'resume') {
        paused = false;
        for (const wake of resumeWaiters.splice(0)) wake();
      } else if ((frame.type === 'delivered' || frame.type === 'read') && frame.id) feedbackHandler?.(frame.type, frame.id);
      else if (frame.type === 'call' && frame.request) {
        const request = frame.request;
        const handler = callHandler;
        if (!handler) write({ type: 'result', request, ok: false, error: 'this plugin answers no call' });
        else
          void handler(frame.tool ?? '', frame.args ?? {}, frame.caller ?? { session: '' })
            .then((result) => write({ type: 'result', request, ...result }))
            .catch((error: Error) => write({ type: 'result', request, ok: false, error: error.message }));
      } else if (frame.type === 'stop') stop.abort();
    }
  });
  io.input.on('end', () => stop.abort());
  stop.signal.addEventListener('abort', () => setTimeout(() => io.exit(0), 50).unref?.());
  const init = await initialized;
  const period = Number(process.env['BELLWETHER_WATCH_HEARTBEAT_SECONDS'] ?? '') * 500 || DEFAULT_HEARTBEAT_MS;
  const beat = setInterval(() => write({ type: 'heartbeat' }), period);
  beat.unref?.();
  write({ type: 'heartbeat' });
  const host: WatchHost = {
    init,
    async emit(event) {
      while (paused) await new Promise<void>((resolve) => resumeWaiters.push(resolve));
      while (acks.size >= 32) await new Promise<void>((resolve) => windowWaiters.push(resolve));
      const acked = new Promise<void>((resolve) => acks.set(event.id, resolve));
      const { cursor, ...rest } = event;
      write({ type: 'event', at: new Date().toISOString(), ...rest, ...(cursor === undefined ? {} : { cursor }) });
      await acked;
    },
    cursor(value) {
      write({ type: 'cursor', cursor: value });
    },
    status(status, reason) {
      write({ type: 'status', status, ...(reason ? { reason } : {}) });
    },
    done(reason) {
      write({ type: 'done', reason });
      stop.abort();
    },
    onCall(handler) {
      callHandler = handler;
    },
    onFeedback(handler) {
      feedbackHandler = handler;
    },
    signal: stop.signal,
  };
  const module = (await import(pathToFileURL(path.resolve(modulePath)).href)) as { default?: (host: WatchHost) => Promise<void> | void };
  if (typeof module.default !== 'function') throw new Error(`${modulePath} has no default export that takes the host`);
  await module.default(host);
}
