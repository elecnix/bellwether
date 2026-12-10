// A scripted watch plugin, the test double for docs/design/watch-plugins.md.
// `writePlugin` writes a plugin directory with its manifest. Run as a program,
// this file is the plugin: it reads the `init` frame, then follows the script
// its parameters give. It emits events from a cursor, crashes, hangs, stops
// its heartbeat, floods, reports a status, answers an act and ends, and it
// writes what it received to a trace file in its state directory, so a case
// can read what the daemon sent without a second channel.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FAKE_PLUGIN_MAIN = fileURLToPath(import.meta.url);

/** The command that runs this file as a plugin, under the node that runs the tests. */
export function fakePluginCommand(): string[] {
  return [process.execPath, '--disable-warning=ExperimentalWarning', FAKE_PLUGIN_MAIN];
}

/** The schema the fake plugin's parameters follow. */
export const FAKE_PARAMS = {
  type: 'object',
  properties: {
    items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, kind: { type: 'string' }, coalesce: { type: 'string' }, at: { type: 'string' }, meta: {}, files: { type: 'array', items: { type: 'string' } } }, required: ['id', 'text'] } },
    crashAfter: { type: 'integer', minimum: 0 },
    crashRuns: { type: 'array', items: { type: 'integer' } },
    hang: { type: 'boolean' },
    silent: { type: 'boolean' },
    heartbeatMs: { type: 'integer', minimum: 10 },
    flood: { type: 'integer', minimum: 0 },
    floodBytes: { type: 'integer', minimum: 0 },
    done: { type: 'string' },
    status: { type: 'object', properties: { status: { type: 'string' }, reason: { type: 'string' } } },
    printSecret: { type: 'boolean' },
    ignoreStop: { type: 'boolean' },
    filterCursor: { type: 'integer' },
    raw: { type: 'array', items: { type: 'string' } },
    allocateMb: { type: 'integer', minimum: 0 },
  },
};

export interface PluginOverrides {
  name?: string;
  protocol?: string;
  params?: Record<string, unknown>;
  secrets?: string[];
  tools?: Record<string, unknown>;
  alias?: string;
  requires?: string[];
  exclusive?: string | null;
  heartbeatSeconds?: number;
  feedback?: boolean;
  command?: string[];
  env?: string[];
  doneOnExit?: boolean;
  linesKind?: string;
  memoryMb?: number;
  /** Run this file as the plugin. */
  runnable?: boolean;
}

/** Write one plugin directory under a root, mode 0700, with its manifest at mode 0600. */
export function writePlugin(root: string, name: string, overrides: PluginOverrides = {}): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const { runnable, ...fields } = overrides;
  const manifest = {
    name,
    description: `The fake plugin ${name}, for a test.`,
    command: runnable ? fakePluginCommand() : ['node', 'main.ts'],
    protocol: 'plugin/1',
    params: runnable ? FAKE_PARAMS : { type: 'object', properties: {} },
    secrets: [],
    tools: runnable ? { echo: { description: 'Answer with the text it was given.', schema: { type: 'object', properties: { text: { type: 'string', maxLength: 100 } }, required: ['text'], additionalProperties: false } } } : {},
    requires: [],
    exclusive: null,
    heartbeatSeconds: 300,
    feedback: false,
    ...fields,
  };
  fs.writeFileSync(path.join(dir, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(path.join(dir, 'plugin.json'), 0o600);
  return dir;
}

interface Item {
  id: string;
  text: string;
  kind?: string;
  coalesce?: string;
  at?: string;
  meta?: unknown;
  files?: string[];
}

interface Script {
  items?: Item[];
  crashAfter?: number;
  crashRuns?: number[];
  hang?: boolean;
  silent?: boolean;
  heartbeatMs?: number;
  flood?: number;
  floodBytes?: number;
  done?: string;
  status?: { status: string; reason?: string };
  printSecret?: boolean;
  ignoreStop?: boolean;
  filterCursor?: number;
  raw?: string[];
  /** Allocate and touch this many MiB after init, and keep them. */
  allocateMb?: number;
}

async function runPlugin(): Promise<void> {
  const write = (frame: unknown): void => {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  };
  let trace = '';
  const note = (line: string): void => {
    if (trace) fs.appendFileSync(trace, `${line}\n`);
  };
  const acks = new Set<string>();
  let ackWaiter: (() => void) | undefined;
  let paused = false;
  let resumeWaiter: (() => void) | undefined;
  let script: Script = {};
  let inited: (() => void) | undefined;
  const initDone = new Promise<void>((resolve) => {
    inited = resolve;
  });
  let cursor: number | undefined;
  let buffered = '';

  process.stdin.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    let at = buffered.indexOf('\n');
    while (at >= 0) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      at = buffered.indexOf('\n');
      let frame: { type?: string; id?: string; request?: string; tool?: string; args?: { text?: string }; caller?: { session?: string }; params?: Script; cursor?: { n?: number }; owner?: string; stateDir?: string; secrets?: Record<string, string>; machines?: string[] };
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame.type === 'init') {
        script = frame.params ?? {};
        cursor = frame.cursor?.n;
        trace = path.join(frame.stateDir ?? '.', 'trace.log');
        const runs = Number(fs.existsSync(path.join(frame.stateDir ?? '.', 'runs')) ? fs.readFileSync(path.join(frame.stateDir ?? '.', 'runs'), 'utf8') : '0') + 1;
        fs.writeFileSync(path.join(frame.stateDir ?? '.', 'runs'), String(runs));
        note(`init run=${runs} cursor=${JSON.stringify(frame.cursor ?? null)} owner=${frame.owner ?? ''} machines=${(frame.machines ?? []).join(',')} secrets=${Object.keys(frame.secrets ?? {}).join(',')} env=${Object.keys(process.env).filter((key) => /TOKEN|KEY|SECRET/.test(key)).join(',')}`);
        if (script.printSecret) for (const value of Object.values(frame.secrets ?? {})) process.stderr.write(`the secret is ${value}\n`);
        (script as Script & { run?: number }).run = runs;
        inited?.();
        continue;
      }
      note(`${frame.type}${frame.id ? ` ${frame.id}` : ''}${frame.request ? ` ${frame.request}` : ''}${frame.machines ? ` ${frame.machines.join(',')}` : ''}`);
      if (frame.type === 'ack' && frame.id) {
        acks.add(frame.id);
        ackWaiter?.();
      } else if (frame.type === 'pause') paused = true;
      else if (frame.type === 'resume') {
        paused = false;
        resumeWaiter?.();
      } else if (frame.type === 'call' && frame.request) write({ type: 'result', request: frame.request, ok: true, text: `echo: ${frame.args?.text ?? ''} (for ${frame.caller?.session ?? 'nobody'})` });
      else if (frame.type === 'stop' && !script.ignoreStop) process.exit(0);
    }
  });
  process.stdin.on('end', () => {
    if (!script.ignoreStop) process.exit(0);
  });

  await initDone;
  const kept: Buffer[] = [];
  for (let n = 0; n < (script.allocateMb ?? 0); n += 1) kept.push(Buffer.alloc(1024 * 1024, 1));
  if (kept.length) note(`allocated ${kept.length} MiB`);
  const run = (script as Script & { run?: number }).run ?? 1;
  if (script.hang) {
    setInterval(() => {}, 60_000);
    return;
  }
  if (!script.silent) setInterval(() => write({ type: 'heartbeat' }), script.heartbeatMs ?? 1_000).unref();
  if (script.status) write({ type: 'status', ...script.status });
  for (const raw of script.raw ?? []) process.stdout.write(`${raw}\n`);

  let inFlight = 0;
  const emit = async (frame: Record<string, unknown>): Promise<void> => {
    while (paused) await new Promise<void>((resolve) => (resumeWaiter = resolve));
    while (inFlight - acks.size >= 32) await new Promise<void>((resolve) => (ackWaiter = resolve));
    inFlight += 1;
    write(frame);
  };
  const items = script.items ?? [];
  let emitted = 0;
  for (const [index, item] of items.entries()) {
    if (cursor !== undefined && index <= cursor) continue;
    if (script.crashAfter !== undefined && emitted >= script.crashAfter && (script.crashRuns ?? [1]).includes(run)) process.exit(3);
    await emit({ type: 'event', id: item.id, cursor: { n: index }, at: item.at ?? new Date().toISOString(), kind: item.kind ?? 'example', text: item.text, ...(item.meta !== undefined ? { meta: item.meta } : {}), ...(item.coalesce ? { coalesce: item.coalesce } : {}), ...(item.files ? { files: item.files } : {}) });
    emitted += 1;
  }
  if (script.crashAfter !== undefined && emitted >= script.crashAfter && (script.crashRuns ?? [1]).includes(run)) process.exit(3);
  if (script.filterCursor !== undefined) write({ type: 'cursor', cursor: { n: script.filterCursor } });
  for (let n = 0; n < (script.flood ?? 0); n += 1) {
    await emit({ type: 'event', id: `flood-${n}`, cursor: { n: items.length + n }, at: new Date().toISOString(), kind: 'flood', text: `flood ${n} ${'f'.repeat(script.floodBytes ?? 0)}` });
  }
  if (script.done) {
    while (inFlight - acks.size > 0) await new Promise<void>((resolve) => (ackWaiter = resolve));
    write({ type: 'done', reason: script.done });
  }
  setInterval(() => {}, 60_000);
}

if (process.argv[1] && path.resolve(process.argv[1]) === FAKE_PLUGIN_MAIN) void runPlugin();
