// A small herdr world for the fake socket: tab.create makes a pane, agent.start
// puts an agent in it with a session, and the list and snapshot methods report
// what exists. A resume flag in the start arguments becomes the pane's session,
// the way a harness reopens the session it was asked for.
import { backgroundWorkQuestion } from './claude-screens.ts';
import { HARNESSES, launchWords, type RecordedRequest } from './fake-herdr.ts';
import { paneReadAnswer } from './ghost-screens.ts';

export interface FakePane {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  terminal_id: string;
  agent_status: 'idle' | 'working' | 'blocked' | 'done' | 'unknown';
  agent?: string;
  name?: string;
  /** The tab label herdr reports for the pane. */
  label?: string;
  cwd?: string;
  agent_session?: { agent: string; kind: 'id' | 'path'; source: string; value: string };
  /** The arguments the agent started with. */
  args?: string[];
  /** For an agent started through a route: the words typed before the harness name, and the assignments in front of them. */
  launcher?: string[];
  assignments?: string[];
  /** The line typed into the pane, as herdr received it. */
  typed?: string;
  /** What pane.read shows. */
  screen?: string;
  /** Text somebody typed into the harness's input box and has not sent, which ctrl+d must not take. */
  draft?: string;
  /**
   * The background-work question this pane asks instead of leaving, and how
   * many tasks it names (issue #573). The harness stays until the question is
   * answered, and the option it is answered with decides what happens to the
   * work: `stay` keeps it, and the other two stop it or detach it.
   */
  quitAsks?: { tasks: number; detachFirst?: boolean };
  /**
   * What the background-work question did to the pane's work when it was
   * answered with something other than Stay: `stopped` is the option that
   * ends the tasks, and `background` the one that detaches them, which no
   * restart may ever choose.
   */
  detached?: 'stopped' | 'background';
  /**
   * Which process group has the pane: the harness, or the shell it left at its
   * prompt. `pane.process_info` reports it, as a pane at a shell prompt means a
   * start can use it.
   */
  foreground?: 'program' | 'shell';
  /** The process group in the pane's foreground, when a case needs a certain one there. */
  foregroundGroup?: number;
  /** The foreground processes as herdr reports them, when a case reads their names. */
  processes?: { pid: number; name?: string; argv?: string[] }[];
  /** The pid of the pane's shell, when a case runs a real process tree in the pane (issue #849). */
  shellPid?: number;
  /**
   * The argv of the pane's foreground program, when a case needs one that is
   * not the harness its agent names, such as a terminal multiplexer (issue
   * #858).
   */
  processArgv?: string[];
  /**
   * What the pane shows once its harness leaves: the shell it ran in, nothing
   * at all (its own shell was the harness), or a program that took the
   * foreground from that shell.
   */
  quitLeaves?: 'shell' | 'close' | 'program';
  /**
   * Whether the harness submits a line herdr types with agent.prompt. A
   * harness at its prompt does, and herdr then reports a turn: `working`, and
   * `idle` a moment later. False is a harness still drawing its startup
   * screen, whose keystrokes feed a banner or a first-run question and never
   * reach the model, so herdr reports nothing (issue #459).
   */
  takesTyping?: boolean;
}

/** Claude Code's development-channel confirmation, as a child paints it. */
export const CHANNEL_DIALOG = [
  'WARNING: Loading development channels',
  '',
  '--dangerously-load-development-channels is for local channel development only.',
  'Channels: server:bellwether',
  '',
  ' ❯ 1. I am using this for local development',
  '   2. Exit',
].join('\n');

const READY = '╭──────────╮\n│ >        │\n╰──────────╯';

/** What a pane shows once its harness left it: its shell's prompt, no input box. */
export const SHELL_PROMPT = 'example-host:~$ ';

/** The keys each harness needs to leave its own prompt, as its entry in src/core/harnesses declares them. */
const QUIT_KEYS = new Map<string, number>([
  ['claude', 2],
  ['pi', 1],
  ['omp', 1],
  ['fake-agent', 1],
]);

export interface FakeWorld {
  /** The raw result for a request, an `{error}` object, or undefined. */
  answer(request: RecordedRequest): unknown;
  panes: Map<string, FakePane>;
  /** Where the world sends status events: set it to the fake socket's send. */
  emit: (frame: unknown) => void;
  /** Called on every agent.start, before the world answers it. */
  onStart?: (pane: FakePane) => void;
  /**
   * Shell functions the panes' startup files define, by name, each with the
   * arguments it puts in front of its caller's, as an operator's `claude`
   * wrapper adds development channels. A line that names one bare, which is
   * what herdr's agent.start types, runs the function; `command` skips it.
   */
  shellFunctions: Map<string, string[]>;
  /**
   * Shell functions the panes' startup files define under a route launcher's
   * name, each of which runs the harness it was handed directly, so the
   * launcher never runs and its environment never reaches the harness. A line
   * that names the launcher first runs the function; `env` skips it.
   */
  launcherFunctions: Set<string>;
  /** Put a pane in the world, with or without an agent. */
  add(pane: Partial<FakePane> & { pane_id: string }): FakePane;
  /** An answer in the fake socket's `respond` shape, or undefined for the default. */
  respond(request: RecordedRequest): { result: unknown } | { error: { code: string; message: string } } | undefined;
}


/**
 * Split a line into words as a POSIX shell does for the forms a launch line
 * uses: spaces, single quotes, double quotes kept literal, and backslashes.
 * Command substitution is not run: `NAME="$(cat 'f')"` stays one word.
 */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = '';
  let started = false;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] as string;
    if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (char === '\\' && index + 1 < line.length) {
      index += 1;
      word += line[index];
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(word);
      word = '';
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (started) words.push(word);
  return words;
}

export interface FakeWorldOptions {
  /**
   * Close a workspace with its last pane, as herdr does: workspace.list leaves
   * it out, and tab.create in it fails with workspace_not_found (issue #185).
   * Off by default, where the world's own workspace always exists.
   */
  closeEmptyWorkspaces?: boolean;
  /**
   * How long after a harness starts herdr names its session, as herdr 0.9.5
   * does: it reports the agent detected first, and the harness's own
   * integration reports the session about 0.8 s later. A world that names it
   * at once answers as fast as a harness could, which is not what a restart
   * meets on a real machine. `never` is a harness whose herdr integration is
   * missing, which names no session at all.
   */
  sessionReportsAfterMs?: number | 'never';
}

export function fakeWorld(workspace = 'w1', options: FakeWorldOptions = {}): FakeWorld {
  const panes = new Map<string, FakePane>();
  const labels = new Map<string, string>();
  let next = 10;
  // herdr reports a tab's label on the tab, not on the agent it lists, and
  // Bellwether reads it from `tab.list` (a restart gives its new tab that label).
  const agents = (): FakePane[] => [...panes.values()].filter((pane) => pane.agent).map(({ label: _tabLabel, ...pane }) => pane);
  const tabsOf = (workspaceId: string): Record<string, unknown>[] => [...new Set([...panes.values()].filter((pane) => pane.workspace_id === workspaceId).map((pane) => pane.tab_id))].map((tab) => {
    const pane = [...panes.values()].find((entry) => entry.tab_id === tab);
    return { tab_id: tab, workspace_id: workspaceId, label: pane?.label ?? null };
  });
  const add = (pane: Partial<FakePane> & { pane_id: string }): FakePane => {
    const full: FakePane = { tab_id: `${workspace}:t-${pane.pane_id}`, workspace_id: workspace, terminal_id: `term-${pane.pane_id}`, agent_status: pane.agent ? 'idle' : 'unknown', foreground: 'program', ...pane };
    panes.set(full.pane_id, full);
    return full;
  };
  const status = (world: FakeWorld, pane: FakePane, agentStatus: FakePane['agent_status']): void => {
    pane.agent_status = agentStatus;
    setTimeout(() => world.emit({ event: 'pane_agent_status_changed', data: { pane_id: pane.pane_id, agent_status: agentStatus } }), 20);
  };
  /** Put an agent in a pane, the way agent.start or a typed launch does. */
  const start = (world: FakeWorld, pane: FakePane, kind: string, args: string[]): void => {
    const flag = args.findIndex((arg) => arg === '--resume' || arg === '--session');
    const value = flag >= 0 ? String(args[flag + 1]) : `fresh-${pane.pane_id}`;
    pane.agent = kind;
    pane.args = args;
    pane.foreground = 'program';
    const session: NonNullable<FakePane['agent_session']> = { agent: kind, kind: value.includes('/') ? 'path' : 'id', source: `herdr:${kind}`, value };
    // A real herdr names a session only once the harness's own integration
    // reports it, which is after herdr reports the agent detected.
    const reportsAfter = options.sessionReportsAfterMs;
    if (reportsAfter === undefined) pane.agent_session = session;
    else {
      delete pane.agent_session;
      if (reportsAfter !== 'never') {
        const timer = setTimeout(() => {
          if (panes.get(pane.pane_id) === pane && pane.agent === kind && !pane.agent_session) pane.agent_session = session;
        }, reportsAfter);
        timer.unref?.();
      }
    }
    world.onStart?.(pane);
    // A Claude Code session loaded with the development channel opens on
    // the confirmation and waits; one started without the flag does not.
    if (pane.agent === 'claude' && args.some((arg) => arg.startsWith('--dangerously-load-development-channels'))) {
      pane.screen = CHANNEL_DIALOG;
      status(world, pane, 'blocked');
    } else {
      pane.screen = READY;
      pane.agent_status = 'idle';
    }
  };
  /**
   * A harness leaving its prompt, as herdr sees it: a shell that stays reports
   * the agent released, and a pane whose shell was the harness's own closes.
   * `ctrl+d` takes thinking text with it, so a box holding a draft keeps the
   * harness where it is.
   */
  const leave = (world: FakeWorld, pane: FakePane): void => {
    delete pane.agent;
    delete pane.agent_session;
    delete pane.args;
    delete pane.name;
    delete pane.draft;
    pane.agent_status = 'unknown';
    pane.foreground = 'shell';
    pane.screen = SHELL_PROMPT;
    if (pane.quitLeaves === 'close') {
      panes.delete(pane.pane_id);
      setTimeout(() => world.emit({ event: 'pane_closed', data: { pane_id: pane.pane_id } }), 20);
      return;
    }
    if (pane.quitLeaves === 'program') {
      pane.foreground = 'program';
      pane.screen = 'building the example release…';
    }
    setTimeout(() => world.emit({ event: 'pane_agent_detected', data: { pane_id: pane.pane_id, released: true, workspace_id: pane.workspace_id } }), 20);
  };
  /**
   * The option a question acts on for a call's keys: a digit chooses that
   * numbered option, Enter chooses the one carrying the marker, and Escape is
   * the decline the question maps to Stay. Undefined when the keys choose none.
   */
  const optionChosen = (question: string, keys: string[]): string | undefined => {
    const options = question.split('\n').flatMap((line) => {
      const match = /^(\s*)(❯\s*)?(\d+)\.\s+(\S.*)$/u.exec(line);
      return match ? [{ digit: match[3] as string, label: (match[4] ?? '').trim(), selected: match[2] !== undefined }] : [];
    });
    const digit = keys.find((key) => /^\d+$/u.test(key)) ?? (keys.includes('Enter') ? options.find((option) => option.selected)?.digit : undefined);
    if (digit !== undefined) return options.find((option) => option.digit === digit)?.label;
    return keys.includes('Escape') ? 'Stay' : undefined;
  };
  const quitKeys = (world: FakeWorld, pane: FakePane | undefined, keys: string[]): void => {
    if (!pane?.agent || pane.draft) return;
    const needed = QUIT_KEYS.get(pane.agent);
    if (!needed) return;
    const presses = keys.filter((key) => key === 'ctrl+d').length;
    if (pane.quitAsks) {
      const question = backgroundWorkQuestion(pane.quitAsks.tasks, { detachFirst: pane.quitAsks.detachFirst });
      if (pane.screen === question) {
        // Claude Code closes this question on ctrl+d by stopping the tasks,
        // so a keystroke sent again is a loss, not a retry.
        if (presses >= needed) {
          pane.detached = 'stopped';
          leave(world, pane);
          return;
        }
        const chosen = optionChosen(question, keys);
        if (chosen === undefined) return;
        if (/^Stay\b/u.test(chosen)) {
          pane.screen = READY;
          return;
        }
        pane.detached = /background/u.test(chosen) ? 'background' : 'stopped';
        leave(world, pane);
        return;
      }
      // The quit keys bring the question up, and nothing leaves until it is answered.
      if (presses >= needed) pane.screen = question;
      return;
    }
    if (presses < needed) return;
    leave(world, pane);
  };
  const shellFunctions = new Map<string, string[]>();
  const launcherFunctions = new Set<string>();
  return {
    panes,
    shellFunctions,
    launcherFunctions,
    emit: () => {},
    add,
    respond(request) {
      const answer = this.answer(request);
      if (answer === undefined) return undefined;
      if (typeof answer === 'object' && answer !== null && 'error' in answer) return answer as { error: { code: string; message: string } };
      return { result: answer };
    },
    answer(request: RecordedRequest): unknown {
      const params = request.params;
      switch (request.method) {
        case 'tab.create': {
          let into = workspace;
          if (options.closeEmptyWorkspaces) {
            into = typeof params['workspace_id'] === 'string' ? params['workspace_id'] : workspace;
            if (![...panes.values()].some((pane) => pane.workspace_id === into)) return { error: { code: 'workspace_not_found', message: `herdr workspace ${into} not found` } };
          }
          const id = `${into}:p${next}`;
          const tab = `${into}:t${next}`;
          next += 1;
          add({ pane_id: id, tab_id: tab, workspace_id: into, cwd: typeof params['cwd'] === 'string' ? params['cwd'] : undefined });
          return { type: 'tab_created', tab: { tab_id: tab }, root_pane: { pane_id: id } };
        }
        case 'workspace.create': {
          // herdr makes a workspace with one tab and its root pane. The
          // workspace lives as long as one of its panes does.
          const id = `w${next}`;
          next += 1;
          const label = typeof params['label'] === 'string' ? params['label'] : id;
          labels.set(id, label);
          add({ pane_id: `${id}:p1`, tab_id: `${id}:t1`, workspace_id: id, cwd: typeof params['cwd'] === 'string' ? params['cwd'] : undefined });
          return { type: 'workspace_created', workspace: { workspace_id: id, label }, tab: { tab_id: `${id}:t1`, workspace_id: id }, root_pane: { pane_id: `${id}:p1` } };
        }
        case 'tab.list':
          return { type: 'tab_list', tabs: tabsOf(String(params['workspace_id'])) };
        case 'workspace.list': {
          const held = [...panes.values()].map((pane) => pane.workspace_id);
          const ids = [...new Set(options.closeEmptyWorkspaces ? held : [workspace, ...held])];
          return { type: 'workspace_list', workspaces: ids.map((id) => ({ workspace_id: id, label: labels.get(id) ?? id, tab_count: new Set([...panes.values()].filter((pane) => pane.workspace_id === id).map((pane) => pane.tab_id)).size })) };
        }
        case 'agent.start': {
          // herdr takes an agent NAME that reads as a slug, which a tab LABEL
          // need not: a person renames a tab to anything (2026-12-07).
          const name = String(params['name']);
          if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) return { error: { code: 'invalid_agent_name', message: "herdr agent name must start with a lowercase letter and contain only lowercase letters, digits, '-' or '_' (1-32 characters)" } };
          const pane = panes.get(String(params['pane_id']));
          if (!pane) return { error: { code: 'pane_not_found', message: 'no such pane' } };
          const kind = String(params['kind']);
          const args = Array.isArray(params['args']) ? (params['args'] as string[]) : [];
          pane.name = name;
          // herdr types the kind's bare name at the shell prompt, so a function of that name runs.
          start(this, pane, kind, [...(shellFunctions.get(kind) ?? []), ...args]);
          return { type: 'agent_started' };
        }
        case 'pane.send_input': {
          // A line typed at the shell prompt: the shell splits it into words,
          // and the first harness name among them is the program herdr detects
          // behind whatever launcher runs it. A bare start types the harness
          // behind the shell's `command`, which is no launcher.
          const pane = panes.get(String(params['pane_id']));
          if (!pane) return { error: { code: 'pane_not_found', message: 'no such pane' } };
          const text = typeof params['text'] === 'string' ? params['text'] : '';
          const keys = Array.isArray(params['keys']) ? (params['keys'] as string[]) : [];
          if (pane.agent || !keys.includes('Enter')) return { type: 'ok' };
          // The line is a plain launch, or one that changes directory and runs
          // the program through `env` in the pane a restart kept.
          const launch = launchWords(text);
          const words = launch.words;
          if (!words.length) return { type: 'ok' };
          // Any harness the registry holds, including one a test defines, can follow `command`.
          const wrapped = !launch.bare && shellFunctions.has(words[0] ?? '') && HARNESSES.has(words[0] ?? '');
          const at = launch.bare || wrapped ? 0 : words.findIndex((word, index) => index > 0 && HARNESSES.has(word));
          if (at < 0) return { type: 'ok' };
          pane.typed = text;
          pane.assignments = launch.env;
          // A function of the launcher's name takes a line that names the
          // launcher first, and runs the harness without it.
          const shadowed = !launch.fromPath && launcherFunctions.has(words[0] ?? '');
          pane.launcher = launch.bare || wrapped || shadowed ? undefined : words.slice(0, at);
          if (launch.bare) pane.name = undefined;
          if (launch.cwd) pane.cwd = launch.cwd;
          const harness = words[at] as string;
          start(this, pane, harness, [...(wrapped ? (shellFunctions.get(harness) ?? []) : []), ...words.slice(at + 1)]);
          setTimeout(() => this.emit({ event: 'pane_agent_detected', data: { pane_id: pane.pane_id, agent: pane.agent, workspace_id: pane.workspace_id } }), 20);
          return { type: 'ok' };
        }
        case 'agent.prompt': {
          const pane = panes.get(String(params['target']));
          // herdr 0.9.5 types only into a pane where it detects an agent, and
          // answers agent_not_found otherwise, a program in front or the shell (issue #735).
          if (!pane?.agent) return { error: { code: 'agent_not_found', message: `agent target ${String(params['target'])} not found` } };
          // A harness herdr detected and that is not blocked takes the line.
          if (pane.foreground !== 'shell' && pane.takesTyping !== false && pane.agent_status !== 'blocked') {
            status(this, pane, 'working');
            const timer = setTimeout(() => {
              if (panes.get(pane.pane_id) === pane && pane.agent_status === 'working') status(this, pane, 'idle');
            }, 200);
            timer.unref?.();
          }
          return { type: 'agent_prompted' };
        }
        case 'agent.rename': {
          const pane = panes.get(String(params['target']));
          if (!pane?.agent) return { error: { code: 'agent_not_found', message: 'no agent in that pane' } };
          pane.name = String(params['name']);
          return { type: 'ok' };
        }
        case 'pane.read': {
          const pane = panes.get(String(params['pane_id']));
          return paneReadAnswer(params, pane?.screen ?? '');
        }
        case 'pane.process_info': {
          // A pane's shell, and the process group in its foreground: a harness
          // runs in the foreground, so it is never the shell's own group. The
          // pids are synthetic, and the shape is what a move's background-job
          // check reads: with it, a process that carries BELLWETHER_CHILD is
          // judged as a job rather than read as "cannot tell" (issue #405).
          const pane = panes.get(String(params['pane_id']));
          if (!pane) return { error: { code: 'pane_not_found', message: 'no such pane' } };
          const shell = pane.foreground === 'shell';
          // A pane started through a route reports the launcher in the argv of
          // its foreground group, as herdr does, so a restart can read the
          // route its record no longer names.
          const foreground = pane.processes ?? (pane.launcher
            ? [{ argv: [...(pane.assignments ?? []), ...pane.launcher, pane.agent ?? 'claude', ...(pane.args ?? [])] }]
            : pane.processArgv
              ? [{ argv: pane.processArgv }]
              : shell
                ? [{ argv: ['/bin/bash'] }]
                : pane.agent
                  ? [{ argv: [pane.agent, ...(pane.args ?? [])] }]
                  : []);
          return { type: 'pane_process_info', process_info: { pane_id: pane.pane_id, shell_pid: pane.shellPid ?? 900_000, foreground_process_group_id: shell ? (pane.shellPid ?? 900_000) : (pane.foregroundGroup ?? 900_001), foreground_processes: foreground } };
        }
        case 'agent.send_keys': {
          const pane = panes.get(String(params['target']));
          const keys = Array.isArray(params['keys']) ? (params['keys'] as string[]) : [];
          // The cursor starts on option 1, so Enter or the digit 1 accepts.
          if (pane?.screen === CHANNEL_DIALOG && (keys.includes('Enter') || keys.includes('1'))) {
            pane.screen = READY;
            status(this, pane, 'idle');
          } else {
            quitKeys(this, pane, keys);
          }
          return { type: 'ok' };
        }
        case 'agent.get': {
          const pane = panes.get(String(params['target']));
          if (!pane?.agent) return { error: { code: 'agent_not_found', message: 'no agent in that pane' } };
          return { type: 'agent_info', agent: pane };
        }
        case 'agent.list':
          return { type: 'agent_list', agents: agents() };
        case 'pane.list':
          return { type: 'pane_list', panes: [...panes.values()] };
        case 'session.snapshot':
          return { type: 'session_snapshot', snapshot: { panes: [...panes.values()], agents: agents() } };
        case 'pane.get': {
          const pane = panes.get(String(params['pane_id']));
          return pane ? { type: 'pane_info', pane } : { error: { code: 'pane_not_found', message: 'no such pane' } };
        }
        case 'pane.close': {
          // A pane close makes herdr send pane_closed for that pane.
          const pane = panes.get(String(params['pane_id']));
          if (!pane) return { error: { code: 'pane_not_found', message: 'no such pane' } };
          panes.delete(pane.pane_id);
          setTimeout(() => this.emit({ event: 'pane_closed', data: { pane_id: pane.pane_id } }), 20);
          return { type: 'ok' };
        }
        case 'tab.close': {
          // A tab close makes herdr send tab_closed and no pane event, which is
          // what a watcher sees when the daemon closes a child's tab.
          const closed = [...panes.values()].filter((pane) => pane.tab_id === params['tab_id']);
          for (const pane of closed) panes.delete(pane.pane_id);
          for (const tab of new Set(closed.map((pane) => pane.tab_id))) setTimeout(() => this.emit({ event: 'tab_closed', data: { tab_id: tab } }), 20);
          return { type: 'ok' };
        }
        case 'workspace.close': {
          // Every tab and pane in the workspace goes with it.
          for (const pane of [...panes.values()].filter((entry) => entry.workspace_id === params['workspace_id'])) {
            panes.delete(pane.pane_id);
            setTimeout(() => this.emit({ event: 'pane_closed', data: { pane_id: pane.pane_id } }), 20);
          }
          return { type: 'ok' };
        }
        default:
          return undefined;
      }
    },
  };
}
