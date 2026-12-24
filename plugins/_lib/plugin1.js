// @ts-check
// The plugin/1 side the packaged plugins share (docs/watches.md, "The plugin/1
// frames"). A packaged plugin is plain JavaScript, because Node does not strip
// types from a file under node_modules, where an installed package keeps its
// plugins. The directory's name starts with an underscore, so Bellwether never
// reads it as a plugin.
//
// `runPlugin` reads `init`, hands the plugin a host, and keeps the frames in
// order: `emit` resolves once the daemon's `ack` says the event and its cursor
// are on disk, waits while 32 events are in flight or the daemon has paused
// the plugin, and a heartbeat goes out while the event loop turns.

/**
 * @typedef {{ watch: { id: string, name: string }, owner?: string, params: Record<string, any>, secrets: Record<string, string>, cursor?: any, hasCursor: boolean, since: string, stateDir: string, instance?: string, resumeMarks?: boolean, machines?: string[] }} Init
 * @typedef {{ session: string, pane?: string, harness?: string, childId?: string }} Caller
 * @typedef {{ ok: boolean, text?: string, error?: string }} CallResult
 * @typedef {{ id: string, kind: string, text: string, at?: string, meta?: Record<string, string>, coalesce?: string, cursor?: any }} PluginEvent
 * @typedef {{ key: string, to: string, text: string, card?: string, by?: 'person', asked?: string }} ResumeRequest
 * @typedef {{ outcome: 'resumed', paneId?: string, session?: string, text?: string } | { outcome: 'queued', position: number, reason: string } | { outcome: 'refused', reason: string }} ResumeAnswer
 * @typedef {object} Host
 * @property {Init} init
 * @property {(event: PluginEvent) => Promise<void>} emit Resolves once the daemon has the event on disk.
 * @property {(cursor: any) => void} cursor Progress with no event.
 * @property {(status: 'ok' | 'degraded' | 'waiting', reason?: string) => void} status
 * @property {(reason: string) => void} done The source ended.
 * @property {(handler: (tool: string, args: Record<string, any>, caller: Caller) => Promise<CallResult>) => void} onCall
 * @property {() => boolean} paused Whether the daemon asked the plugin to stop reading its source.
 * @property {(handler: () => void) => void} onResume The one handler a resume calls; a later registration replaces it.
 * @property {(handler: (kind: 'delivered' | 'read', id: string) => void) => void} onFeedback Hears that an event reached the session, then the model, for a manifest with `feedback`.
 * @property {(request: ResumeRequest, queued?: (answer: ResumeAnswer) => void) => Promise<ResumeAnswer>} resume Ask the daemon to resume a retired agent, for a preset with `mayResume`. A queued answer goes to `queued`, and the promise settles with the outcome.
 * @property {() => string[]} machines The other machines where the daemon has child records, for a watch the daemon owns.
 * @property {(handler: () => void) => void} onMachines The one handler a change of `machines` calls.
 * @property {AbortSignal} signal Aborted on `stop` or when standard input closes.
 */

/** The most events in flight without an ack. */
export const WINDOW = 32;

/**
 * @param {(host: Host) => Promise<void> | void} main
 * @param {{ input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, exit?: (code: number) => void, heartbeatMs?: number }} [io]
 */
export async function runPlugin(main, io = {}) {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const exit = io.exit ?? ((code) => process.exit(code));
  /** @param {Record<string, unknown>} frame */
  const write = (frame) => {
    output.write(`${JSON.stringify(frame)}\n`);
  };
  const stop = new AbortController();
  /** @type {Map<string, () => void>} */
  const acks = new Map();
  /** @type {(() => void)[]} */
  const waiters = [];
  /** @type {(() => void) | undefined} */
  let resumeHandler;
  /** @type {((kind: 'delivered' | 'read', id: string) => void) | undefined} */
  let feedbackHandler;
  let paused = false;
  /** @type {((tool: string, args: Record<string, any>, caller: Caller) => Promise<CallResult>) | undefined} */
  let callHandler;
  /** @type {Map<string, { queued?: (answer: ResumeAnswer) => void, settle: (answer: ResumeAnswer) => void }>} */
  const resumes = new Map();
  /** @type {string[]} */
  let machines = [];
  /** @type {(() => void) | undefined} */
  let machinesHandler;
  /** @type {(init: Init) => void} */
  let gotInit = () => {};
  /** @type {Promise<Init>} */
  const initialized = new Promise((resolve) => {
    gotInit = resolve;
  });
  const wake = () => {
    for (const waiter of waiters.splice(0)) waiter();
  };
  let buffered = '';
  input.setEncoding?.('utf8');
  input.on('data', (/** @type {string | Buffer} */ chunk) => {
    buffered += chunk.toString();
    for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      /** @type {any} */
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame?.type === 'init') {
        machines = Array.isArray(frame.machines) ? frame.machines.map(String) : [];
        gotInit(frame);
      } else if (frame?.type === 'machines' && Array.isArray(frame.machines)) {
        machines = frame.machines.map(String);
        machinesHandler?.();
      } else if (frame?.type === 'resume-result' && typeof frame.key === 'string') {
        const waiting = resumes.get(frame.key);
        const { type: _type, key: _key, ...answer } = frame;
        if (answer.outcome === 'queued') waiting?.queued?.(answer);
        else if (waiting) {
          resumes.delete(frame.key);
          waiting.settle(answer);
        }
      } else if (frame?.type === 'ack' && typeof frame.id === 'string') {
        acks.get(frame.id)?.();
        acks.delete(frame.id);
        wake();
      } else if (frame?.type === 'pause') paused = true;
      else if (frame?.type === 'resume') {
        paused = false;
        wake();
        resumeHandler?.();
      } else if ((frame?.type === 'delivered' || frame?.type === 'read') && typeof frame.id === 'string') {
        feedbackHandler?.(frame.type, frame.id);
      } else if (frame?.type === 'call' && typeof frame.request === 'string') {
        const request = frame.request;
        if (!callHandler) write({ type: 'result', request, ok: false, error: 'this plugin answers no call' });
        else
          callHandler(String(frame.tool ?? ''), frame.args ?? {}, frame.caller ?? { session: '' })
            .then((result) => write({ type: 'result', request, ...result }))
            .catch((/** @type {Error} */ error) => write({ type: 'result', request, ok: false, error: error.message }));
      } else if (frame?.type === 'stop') stop.abort();
    }
  });
  input.on('end', () => stop.abort());
  stop.signal.addEventListener('abort', () => {
    wake();
    setTimeout(() => exit(0), 50).unref?.();
  });
  const init = await initialized;
  const period = io.heartbeatMs ?? (Number(process.env['BELLWETHER_WATCH_HEARTBEAT_SECONDS'] ?? '') * 500 || 60_000);
  const beat = setInterval(() => write({ type: 'heartbeat' }), period);
  beat.unref?.();
  stop.signal.addEventListener('abort', () => clearInterval(beat));
  write({ type: 'heartbeat' });
  /** @type {Host} */
  const host = {
    init,
    async emit(event) {
      while ((paused || acks.size >= WINDOW) && !stop.signal.aborted) await new Promise((resolve) => waiters.push(() => resolve(undefined)));
      if (stop.signal.aborted) return;
      /** @type {Promise<void>} */
      const acked = new Promise((resolve) => acks.set(event.id, resolve));
      write({ type: 'event', at: event.at ?? new Date().toISOString(), ...event });
      await Promise.race([acked, new Promise((resolve) => stop.signal.addEventListener('abort', () => resolve(undefined), { once: true }))]);
    },
    cursor(value) {
      write({ type: 'cursor', cursor: value });
    },
    status(status, reason) {
      write({ type: 'status', status, ...(reason ? { reason: cut(reason, 500) } : {}) });
    },
    done(reason) {
      write({ type: 'done', reason: cut(reason, 500) });
      stop.abort();
    },
    onCall(handler) {
      callHandler = handler;
    },
    paused: () => paused,
    onResume(handler) {
      resumeHandler = handler;
    },
    onFeedback(handler) {
      feedbackHandler = handler;
    },
    resume(request, queued) {
      return new Promise((settle) => {
        const before = resumes.get(request.key);
        // A second request of a key in flight hears the same outcome as the first.
        resumes.set(request.key, {
          queued: (answer) => (before?.queued?.(answer), queued?.(answer)),
          settle: (answer) => (before?.settle(answer), settle(answer)),
        });
        if (!before) write({ type: 'resume-request', ...request });
      });
    },
    machines: () => machines,
    onMachines(handler) {
      machinesHandler = handler;
    },
    signal: stop.signal,
  };
  await main(host);
}

/**
 * The first `max` characters of a text, or one fewer when the cut would leave
 * half of an emoji, which a strict JSON reader refuses. This repeats `cutText`
 * in src/core/cut-text.ts, because a packaged plugin loads no TypeScript.
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function cut(text, max) {
  const splits = max < text.length && /^[\ud800-\udbff][\udc00-\udfff]$/.test(text.slice(max - 1, max + 1));
  return text.slice(0, splits ? max - 1 : max);
}

/**
 * A metadata map the daemon accepts: keys of `[a-z_]{1,32}`, single-line
 * values of at most 200 characters, at most 12 entries.
 * @param {Record<string, unknown>} fields
 * @returns {Record<string, string>}
 */
export function meta(fields) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    if (Object.keys(out).length >= 12) break;
    if (value === undefined || value === null || value === '' || !/^[a-z_]{1,32}$/.test(key)) continue;
    out[key] = cut(String(value).replace(/[\r\n]+/g, ' '), 200);
  }
  return out;
}
