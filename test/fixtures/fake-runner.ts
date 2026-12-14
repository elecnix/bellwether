// A scripted stand-in for a workflow's runner (src/workflows/protocol.ts). Run
// as a program, it reads the `init` frame and follows `init.args.mode`, so a
// case of test/integration/workflow-supervisor.test.ts drives each way a
// runner can behave without a real script.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FAKE_RUNNER_MAIN = fileURLToPath(import.meta.url);

/** The command that runs this file as a runner, under the node that runs the tests. */
export function fakeRunnerCommand(): string[] {
  return [process.execPath, '--disable-warning=ExperimentalWarning', FAKE_RUNNER_MAIN];
}

/** What a case asks the fake runner to do. */
export interface FakeRunnerArgs {
  mode: 'call' | 'return' | 'throw' | 'silent' | 'spin' | 'allocate' | 'garbage' | 'env' | 'idle' | 'oversize';
  value?: unknown;
  allocateMb?: number;
}

function runFake(): void {
  const write = (frame: unknown): void => {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  };
  let buffered = '';
  let args: FakeRunnerArgs | undefined;
  const waiting = new Map<string, (value: unknown) => void>();
  let beat: NodeJS.Timeout | undefined;
  const heartbeat = (): void => {
    beat = setInterval(() => write({ type: 'heartbeat' }), 100);
  };

  const begin = async (): Promise<void> => {
    if (!args) return;
    switch (args.mode) {
      case 'return':
        write({ type: 'phase', name: 'only' });
        write({ type: 'log', text: 'returning' });
        write({ type: 'return', value: args.value ?? null });
        return;
      case 'call': {
        heartbeat();
        const answer = await new Promise((resolve) => {
          waiting.set('r1', resolve);
          write({ type: 'call', request: 'r1', call: 0, hash: 'a'.repeat(64), kind: 'agent', args: { prompt: 'do the thing' } });
        });
        write({ type: 'return', value: { got: answer } });
        return;
      }
      case 'throw':
        write({ type: 'throw', error: 'the script broke' });
        process.exit(1);
        return;
      case 'silent':
        setInterval(() => {}, 60_000);
        return;
      case 'spin':
        write({ type: 'heartbeat' });
        for (;;) {
          // A script that never yields.
        }
      case 'allocate': {
        heartbeat();
        const kept: Buffer[] = [];
        for (let n = 0; n < (args.allocateMb ?? 0); n += 1) kept.push(Buffer.alloc(1024 * 1024, 1));
        write({ type: 'log', text: `allocated ${kept.length} MiB` });
        setInterval(() => kept.length, 60_000);
        return;
      }
      case 'garbage':
        heartbeat();
        process.stdout.write('this is not a frame\n');
        return;
      case 'oversize':
        heartbeat();
        process.stdout.write(`${'x'.repeat(2 * 1024 * 1024)}`);
        return;
      case 'env':
        write({ type: 'return', value: Object.keys(process.env).sort() });
        return;
      case 'idle':
        heartbeat();
        return;
    }
  };

  process.stdin.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    let at = buffered.indexOf('\n');
    while (at >= 0) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      at = buffered.indexOf('\n');
      let frame: { type?: string; request?: string; ok?: boolean; value?: unknown; error?: string; args?: FakeRunnerArgs };
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame.type === 'init') {
        args = frame.args;
        void begin();
      } else if (frame.type === 'result' && frame.request) {
        waiting.get(frame.request)?.(frame.ok ? frame.value : { error: frame.error });
        waiting.delete(frame.request);
      } else if (frame.type === 'stop') {
        if (beat) clearInterval(beat);
        process.exit(0);
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

if (process.argv[1] && path.resolve(process.argv[1]) === FAKE_RUNNER_MAIN) runFake();
