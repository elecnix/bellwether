// A workflow's runner (docs/design/workflows.md, "The runner"). The daemon
// starts one per running workflow, in a process group of its own with a
// scrubbed environment and a memory ceiling, and speaks to it in the frames of
// src/workflows/protocol.ts on its standard input and output. The runner holds
// no token and no socket, writes nothing to disk, and exits when its standard
// input closes.
//
// The script runs in a `vm` realm with no clock, no randomness, no module
// loader, no process, no timers and no network, so it gives the same calls in
// the same order on every run, and a replay can answer them from the journal.
// The realm keeps the script deterministic. It is no security boundary: the
// process and its scrubbed environment are what protect the daemon and its
// secrets, and the script runs with its user's rights.
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { HEARTBEAT_MS, type AgentCall, type FromRunner, type ToRunner } from './protocol.ts';

/** The options of `agent` this release passes to the daemon. */
const AGENT_OPTIONS = ['harness', 'name', 'cwd', 'via', 'model', 'machine', 'isolation'] as const;

/** Options a later issue adds, refused by name until then. */
const LATER_OPTIONS: Record<string, string> = {
  schema: '#718 adds a result schema',
};

/** The same value with every object's keys in order, so a hash does not depend on the order a script wrote them. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedKeys((value as Record<string, unknown>)[key])]));
  return value;
}

/** The hash of a call: SHA-256 of its kind and its arguments, keys sorted. */
export function callHash(kind: string, args: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify([kind, sortedKeys(args)])).digest('hex');
}

/** What the realm says in place of each thing it lacks. */
const CLOCK = 'a workflow script has no clock: Date is absent, so a replay gives the same answers';
const RANDOM = 'a workflow script has no randomness: Math.random is absent, so a replay gives the same answers';

/** Code run inside the realm before the script, which takes out the clock and randomness. */
const PRELUDE = `
(() => {
  const refuse = (why) => function () { throw new Error(why); };
  const NoDate = refuse(${JSON.stringify(CLOCK)});
  NoDate.now = refuse(${JSON.stringify(CLOCK)});
  NoDate.parse = refuse(${JSON.stringify(CLOCK)});
  NoDate.UTC = refuse(${JSON.stringify(CLOCK)});
  Object.defineProperty(globalThis, 'Date', { value: NoDate, writable: false, configurable: false });
  Object.defineProperty(Math, 'random', { value: refuse(${JSON.stringify(RANDOM)}), writable: false, configurable: false });
})();
`;

/** A value in the realm's own objects, so the script never holds one of the runner's. */
type InRealm = (text: string) => unknown;

interface Pending {
  resolve: (value: unknown) => void;
}

/** The runner: one per process. */
class Runner {
  private nextCall = 0;
  private nextRequest = 0;
  private readonly pending = new Map<string, Pending>();
  private ended = false;
  private heartbeat: NodeJS.Timeout | undefined;

  private readonly write: (frame: FromRunner) => Promise<void>;

  constructor(write: (frame: FromRunner) => Promise<void>) {
    this.write = write;
  }

  start(): void {
    this.heartbeat = setInterval(() => void this.write({ type: 'heartbeat' }), HEARTBEAT_MS);
    void this.write({ type: 'heartbeat' });
  }

  receive(frame: ToRunner): void {
    if (frame.type === 'init') {
      void this.run(frame);
      return;
    }
    if (frame.type === 'stop') {
      void this.exit(0);
      return;
    }
    const waiting = this.pending.get(frame.request);
    if (!waiting) return;
    this.pending.delete(frame.request);
    waiting.resolve(frame.ok ? frame.value : null);
  }

  /** Send a call at the next place, numbered now, so the order the script issues calls is the order of the numbers. */
  private call(kind: 'agent', args: AgentCall): Promise<unknown>;
  private call(kind: 'hint', args: Record<string, never>): Promise<unknown>;
  private call(kind: 'agent' | 'hint', args: AgentCall | Record<string, never>): Promise<unknown> {
    const call = this.nextCall++;
    const request = `r${this.nextRequest++}`;
    const answered = new Promise<unknown>((resolve) => this.pending.set(request, { resolve }));
    void this.write({ type: 'call', request, call, hash: callHash(kind, args), kind, args } as FromRunner);
    return answered;
  }

  private async run(init: Extract<ToRunner, { type: 'init' }>): Promise<void> {
    const context = vm.createContext(Object.create(null), { name: `workflow ${init.workflowId}`, codeGeneration: { strings: true, wasm: false } });
    vm.runInContext(PRELUDE, context);
    const inRealm = vm.runInContext('(text) => JSON.parse(text)', context) as InRealm;
    const freeze = vm.runInContext('(function deepFreeze(value) { if (value && typeof value === "object") { Object.freeze(value); for (const key of Object.keys(value)) deepFreeze(value[key]); } return value; })', context) as (value: unknown) => unknown;
    const realmValue = (value: unknown): unknown => (value === undefined ? undefined : inRealm(JSON.stringify(value)));
    const answer = (promise: Promise<unknown>): Promise<unknown> => promise.then(realmValue);
    const api = {
      agent: (prompt: unknown, options: Record<string, unknown> = {}): Promise<unknown> => {
        if (typeof prompt !== 'string' || !prompt) throw new Error('agent takes a prompt, a string that is not empty');
        if (options === null || typeof options !== 'object') throw new Error('agent takes its options as an object');
        const args: AgentCall = { prompt };
        for (const [key, value] of Object.entries(options)) {
          if (value === undefined) continue;
          if (key in LATER_OPTIONS) throw new Error(`agent's ${key} option is not in this release: ${LATER_OPTIONS[key]}`);
          if (!(AGENT_OPTIONS as readonly string[]).includes(key)) throw new Error(`agent has no option ${key}; it takes ${AGENT_OPTIONS.join(', ')}`);
          if (typeof value !== 'string') throw new Error(`agent's ${key} option is a string`);
          (args as unknown as Record<string, string>)[key] = value;
        }
        if (args.isolation !== undefined && args.isolation !== 'worktree') throw new Error(`agent's isolation option takes 'worktree', not ${JSON.stringify(args.isolation)}`);
        return answer(this.call('agent', args));
      },
      parallel: (items: unknown, fn: unknown): Promise<unknown> => {
        if (!Array.isArray(items) || typeof fn !== 'function') throw new Error('parallel takes a list and a function');
        return Promise.all(items.map((item, index) => (fn as (item: unknown, index: number) => unknown)(item, index)));
      },
      pipeline: (items: unknown, ...stages: unknown[]): Promise<unknown> => {
        if (!Array.isArray(items) || !stages.length || !stages.every((stage) => typeof stage === 'function')) throw new Error('pipeline takes a list and one or more functions');
        return Promise.all(
          items.map(async (item, index) => {
            let value: unknown = item;
            for (const stage of stages as ((value: unknown, index: number) => unknown)[]) value = await stage(value, index);
            return value;
          }),
        );
      },
      phase: (name: unknown): void => void this.write({ type: 'phase', name: String(name) }),
      log: (text: unknown): void => void this.write({ type: 'log', text: String(text) }),
      hints: (): Promise<unknown> => answer(this.call('hint', {})),
      args: freeze(realmValue(init.args ?? null)),
      budget: freeze(realmValue(init.budget)),
    };
    for (const [name, value] of Object.entries(api)) Object.defineProperty(context, name, { value, writable: false, enumerable: true, configurable: false });
    let value: unknown;
    try {
      const script = new vm.Script(`(async () => {\n${init.script}\n})()`, { filename: `workflow-${init.workflowId}.js`, lineOffset: -1 });
      value = await (script.runInContext(context) as Promise<unknown>);
    } catch (error) {
      await this.end({ type: 'throw', error: messageOf(error) }, 1);
      return;
    }
    let text: string | undefined;
    try {
      text = value === undefined ? 'null' : JSON.stringify(value);
    } catch (error) {
      await this.end({ type: 'throw', error: `the script returned a value JSON cannot carry: ${messageOf(error)}` }, 1);
      return;
    }
    if (text === undefined) {
      await this.end({ type: 'throw', error: `the script returned a ${typeof value}, which JSON cannot carry` }, 1);
      return;
    }
    await this.end({ type: 'return', value: JSON.parse(text) }, 0);
  }

  private async end(frame: FromRunner, code: number): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    await this.write(frame);
    await this.exit(code);
  }

  private async exit(code: number): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    process.exit(code);
  }
}

/** The message of whatever a script threw, from this realm or its own. */
function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') return (error as { message: string }).message;
  return String(error);
}

/** Run the runner on this process's standard input and output. */
export function main(): void {
  const write = (frame: FromRunner): Promise<void> => new Promise((resolve) => process.stdout.write(`${JSON.stringify(frame)}\n`, () => resolve()));
  const runner = new Runner(write);
  let buffered = '';
  process.stdin.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    let at = buffered.indexOf('\n');
    while (at >= 0) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      at = buffered.indexOf('\n');
      if (!line.trim()) continue;
      let frame: ToRunner;
      try {
        frame = JSON.parse(line) as ToRunner;
      } catch {
        process.stderr.write('the runner read a line that is not JSON, and skipped it\n');
        continue;
      }
      runner.receive(frame);
    }
  });
  process.stdin.on('end', () => process.exit(0));
  runner.start();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
