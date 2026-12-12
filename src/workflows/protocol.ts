// The frames between the daemon and a workflow's runner (docs/design/workflows.md,
// "The runner"). One JSON object per line on the runner's standard input and
// output, as a plugin/1 plugin speaks. The runner holds no token and no
// socket, and exits when its standard input closes. It writes nothing under
// the Bellwether home: every effect of the script is a `call` the daemon
// answers, and the daemon alone writes the journal.

/** At most this many bytes in one frame: 1 MiB, since `init` carries the script. */
export const MAX_FRAME_BYTES = 64 * 1024 * 16;

/** How often the runner sends a heartbeat while its event loop runs. */
export const HEARTBEAT_MS = 1_000;

/** The kinds of call a script makes that reach the daemon. */
export type CallKind = 'agent' | 'hint';

/** What `agent(prompt, options)` asks for, as the daemon receives it. */
export interface AgentCall {
  prompt: string;
  /** The harness, such as `claude-code` or `pi`. The daemon's default when absent. */
  harness?: string;
  /** A name for the step, for workflow_list and the child's tab. */
  name?: string;
  /** The working directory, under the workflow's own when relative. */
  cwd?: string;
  /** A route, as agent_spawn takes it. */
  via?: string;
  model?: string;
  /** The machine the step runs on, as agent_spawn takes it. This machine when absent. */
  machine?: string;
  /** A worktree of the run's base for this step. The one isolation this release takes. */
  isolation?: 'worktree';
}

/** Daemon to runner. */
export type ToRunner =
  | {
      type: 'init';
      workflowId: string;
      /** The script's text. */
      script: string;
      args: unknown;
      budget: { maxSteps: number; maxConcurrent: number; wallMs?: number };
    }
  /** The answer to one call, which the journal holds before the daemon sends it. */
  | { type: 'result'; request: string; ok: true; value: unknown }
  | { type: 'result'; request: string; ok: false; error: string }
  /** Stop: the runner exits at once. */
  | { type: 'stop' };

/** Runner to daemon. */
export type FromRunner =
  /**
   * A call at a place. `call` counts the script's calls from 0 in the order it
   * makes them, and `hash` is the SHA-256 of the kind and its arguments. The
   * daemon picks the attempt from the journal.
   */
  | { type: 'call'; request: string; call: number; hash: string; kind: 'agent'; args: AgentCall }
  | { type: 'call'; request: string; call: number; hash: string; kind: 'hint'; args: Record<string, never> }
  | { type: 'phase'; name: string }
  | { type: 'log'; text: string }
  | { type: 'heartbeat' }
  /** The script returned this value, which JSON can carry. */
  | { type: 'return'; value: unknown }
  /** The script threw, or the realm refused it. The runner exits after this frame. */
  | { type: 'throw'; error: string };

/** A frame the runner sent, checked: an unknown or malformed frame throws with the reason. */
export function parseRunnerFrame(line: string): FromRunner {
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch (error) {
    throw new Error(`a runner frame is not JSON: ${(error as Error).message}`);
  }
  if (!frame || typeof frame !== 'object') throw new Error('a runner frame is not an object');
  const value = frame as Record<string, unknown>;
  switch (value['type']) {
    case 'call': {
      if (typeof value['request'] !== 'string' || !Number.isInteger(value['call']) || (value['call'] as number) < 0 || typeof value['hash'] !== 'string' || !/^[0-9a-f]{64}$/.test(value['hash'] as string)) throw new Error('a call frame needs a request id, a call number from 0 and a SHA-256 hash');
      if (value['kind'] === 'agent') {
        const args = value['args'] as Record<string, unknown> | undefined;
        if (!args || typeof args['prompt'] !== 'string' || !args['prompt']) throw new Error('an agent call needs a prompt');
        for (const key of ['harness', 'name', 'cwd', 'via', 'model']) if (args[key] !== undefined && typeof args[key] !== 'string') throw new Error(`an agent call's ${key} is a string`);
        return value as FromRunner;
      }
      if (value['kind'] === 'hint') return { type: 'call', request: value['request'] as string, call: value['call'] as number, hash: value['hash'] as string, kind: 'hint', args: {} };
      throw new Error(`a call frame's kind is agent or hint, not ${String(value['kind'])}`);
    }
    case 'phase':
      if (typeof value['name'] !== 'string') throw new Error('a phase frame needs a name');
      return { type: 'phase', name: value['name'] };
    case 'log':
      if (typeof value['text'] !== 'string') throw new Error('a log frame needs text');
      return { type: 'log', text: value['text'] };
    case 'heartbeat':
      return { type: 'heartbeat' };
    case 'return':
      return { type: 'return', value: value['value'] };
    case 'throw':
      return { type: 'throw', error: typeof value['error'] === 'string' ? value['error'] : 'the script threw' };
    default:
      throw new Error(`a runner frame's type is call, phase, log, heartbeat, return or throw, not ${String(value['type'])}`);
  }
}

/** One frame for the runner's standard input. */
export function formatToRunner(frame: ToRunner): string {
  return `${JSON.stringify(frame)}\n`;
}
