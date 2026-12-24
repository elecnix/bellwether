// Finding a child's transcript. The watcher reads the last assistant message
// from it, which is where a finished child's answer already sits, and the
// error a turn ended on, which a harness writes in the same place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cutText } from './cut-text.ts';
import type { ActivityEvent } from './turn-clock.ts';
import type { ChildSession } from './types.ts';

/** Claude Code's state root, which a lab overrides with CLAUDE_CONFIG_DIR. */
export function claudeConfigDir(): string {
  return process.env['CLAUDE_CONFIG_DIR'] ?? path.join(os.homedir(), '.claude');
}

/** Claude Code caps a project directory name at this many characters. */
const CLAUDE_PROJECT_DIR_MAX = 200;

/** The 32-bit string hash Claude Code appends to a project directory name it cut short. */
function claudeNameHash(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
  return hash;
}

/**
 * The directory Claude Code keeps a working directory's sessions in, under
 * `projects`. It replaces every character outside A-Z, a-z and 0-9 with a
 * dash. A name longer than 200 characters keeps its first 200, then a dash
 * and the base-36 hash of the whole working directory. Pi names its session
 * directories by a different rule, so this is for Claude Code only.
 */
export function claudeProjectDir(cwd: string): string {
  const name = cwd.replace(/[^A-Za-z0-9]/g, '-');
  if (name.length <= CLAUDE_PROJECT_DIR_MAX) return name;
  return `${name.slice(0, CLAUDE_PROJECT_DIR_MAX)}-${Math.abs(claudeNameHash(cwd)).toString(36)}`;
}

/** The file Claude Code writes a session to, for a session id and the directory it started in. */
export function claudeTranscriptPath(sessionId: string, cwd: string, configDir = claudeConfigDir()): string {
  return path.join(configDir, 'projects', claudeProjectDir(cwd), `${sessionId}.jsonl`);
}

function newestFile(dir: string, matches: (name: string) => boolean, depth = 3): string | undefined {
  let best: { file: string; mtime: number } | undefined;
  const walk = (current: string, remaining: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory() && remaining > 0) walk(full, remaining - 1);
      else if (entry.isFile() && matches(entry.name)) {
        try {
          const mtime = fs.statSync(full).mtimeMs;
          if (!best || mtime > best.mtime) best = { file: full, mtime };
        } catch {
          // A transcript that vanished is not an error here.
        }
      }
    }
  };
  walk(dir, depth);
  return best?.file;
}

/** Pi names a session file `<timestamp>_<session id>.jsonl`, so the file name ends with the session id. */
const endsWith = (sessionId: string) => (name: string): boolean => name.endsWith(`${sessionId}.jsonl`);

/** Where a session's transcript is, or why there is none on this machine. */
export type TranscriptLookup = { path: string; missing?: undefined } | { path?: undefined; missing: string };

/** The working directory as given and as the kernel resolves it. Claude Code names its directory after the second. */
function cwdForms(cwd: string): string[] {
  try {
    const real = fs.realpathSync(cwd);
    return real === cwd ? [cwd] : [cwd, real];
  } catch {
    return [cwd];
  }
}

/** A session herdr reported as a path is the transcript itself. */
export function locateSessionPath(sessionId: string): TranscriptLookup | undefined {
  if (!(sessionId.includes('/') || sessionId.endsWith('.jsonl'))) return undefined;
  return fs.existsSync(sessionId) ? { path: sessionId } : { missing: `the session file ${sessionId} does not exist` };
}

/**
 * Claude Code's transcript for a session: one JSONL file named after the
 * session id, under the directory Claude Code names after the working
 * directory. When there is no file, the answer says why, because a child
 * that exits before its first turn never gets one.
 */
export function locateClaudeTranscript(sessionId: string | undefined, cwd: string | undefined): TranscriptLookup {
  if (!sessionId) return { missing: 'herdr has not reported the session yet' };
  const asPath = locateSessionPath(sessionId);
  if (asPath) return asPath;
  const expected = cwd ? cwdForms(cwd).map((form) => claudeTranscriptPath(sessionId, form)) : [];
  const direct = expected.find((file) => fs.existsSync(file));
  if (direct) return { path: direct };
  // A session started in another directory, or under a rule this code does not know.
  const root = path.join(claudeConfigDir(), 'projects');
  const found = newestFile(root, endsWith(sessionId), 1);
  if (found) return { path: found };
  const where = expected[0] ?? `${root}/*/${sessionId}.jsonl`;
  return { missing: `Claude Code has not written ${where}. It writes the file at the session's first turn, so a child that exits before one has no transcript.` };
}

/** Pi's session file: herdr reports its path, or a file under pi's sessions directory ends in the session id. */
export function locatePiTranscript(sessionId: string | undefined): TranscriptLookup {
  if (!sessionId) return { missing: 'herdr has not reported the session yet' };
  const asPath = locateSessionPath(sessionId);
  if (asPath) return asPath;
  const root = path.join(process.env['PI_CODING_AGENT_DIR'] ?? path.join(os.homedir(), '.pi', 'agent'), 'sessions');
  const found = newestFile(root, endsWith(sessionId));
  return found ? { path: found } : { missing: `no file under ${root} ends in ${sessionId}.jsonl` };
}

/** How much of a transcript's start the folder read takes, so a long session costs no whole-file read (issue #861). */
const FOLDER_SCAN_BYTES = 256 * 1024;

/** A transcript found for a session this machine holds no record of, with the folder it records (issue #861). */
export interface FoundTranscript {
  file: string;
  cwd: string;
}

/** The leading lines of a transcript, read from a bounded prefix. */
function transcriptHead(file: string): string[] {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return [];
  }
  try {
    const buffer = Buffer.alloc(FOLDER_SCAN_BYTES);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('utf8').split('\n');
  } catch {
    return [];
  } finally {
    fs.closeSync(fd);
  }
}

/** The folder a Claude Code transcript records, from its first line that carries one: every line of a session repeats it. */
export function claudeTranscriptFolder(file: string): string | undefined {
  for (const line of transcriptHead(file)) {
    if (!line.includes('"cwd"')) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const cwd = entry['cwd'];
      if (typeof cwd === 'string' && path.isAbsolute(cwd)) return cwd;
    } catch {
      // A line cut short by a write in progress is not the entry.
    }
  }
  return undefined;
}

/** The folder a pi session file records, on its first line, the session header. */
export function piTranscriptFolder(file: string): string | undefined {
  const first = transcriptHead(file).find((line) => line.trim() !== '');
  if (!first) return undefined;
  try {
    const entry = JSON.parse(first) as Record<string, unknown>;
    const cwd = entry['cwd'];
    return entry['type'] === 'session' && typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A Claude Code session's transcript found by its id among this machine's
 * transcript roots, with the folder it records: the fallback a person's resume
 * request takes when no record answers to the session (issue #861).
 */
export function locateClaudeSession(sessionId: string): FoundTranscript | undefined {
  const found = locateClaudeTranscript(sessionId, undefined);
  if (!found.path) return undefined;
  const cwd = claudeTranscriptFolder(found.path);
  return cwd ? { file: found.path, cwd } : undefined;
}

/** The same fallback for a pi session, whose transcript is a file under pi's sessions directory ending in the session id. */
export function locatePiSession(sessionId: string): FoundTranscript | undefined {
  const found = locatePiTranscript(sessionId);
  if (!found.path) return undefined;
  const cwd = piTranscriptFolder(found.path);
  return cwd ? { file: found.path, cwd } : undefined;
}

/** The most of a transcript's start a handle lookup reads, so a long session costs no whole-file read (issue #798). */
const HANDLE_SCAN_BYTES = 1024 * 1024;

/** The injected identity appears among the transcript's first entries, never after a conversation has started. */
const HANDLE_SCAN_LINES = 64;

/** The line a session's identity injection writes: `Your agent handle is cc-…`, or pi's name form. */
const INJECTED_HANDLE = /\bYour agent (?:handle|name) is ([a-z][a-z0-9_-]{0,31})(?![a-z0-9_-])/;

/** Claude Code's SessionStart context marker, which no ordinary user message carries. */
const SESSION_START_CONTEXT = 'SessionStart hook additional context';

/** A line whose message role is the system prompt pi writes. */
const SYSTEM_ROLE = /"role"\s*:\s*"system"/;

/**
 * The signing handle a Claude Code or pi transcript carries at its start, or
 * undefined when the file is missing, unreadable or holds no injected line
 * (issue #798). It reads only a bounded prefix and returns only the captured
 * handle, never any other transcript text. A name, tab label or environment
 * value is no substitute: only Claude Code's SessionStart context or a system
 * role line counts.
 */
export function transcriptHandle(file: string): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(HANDLE_SCAN_BYTES);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, read).toString('utf8').split('\n').slice(0, HANDLE_SCAN_LINES)) {
      if (!line.includes(SESSION_START_CONTEXT) && !SYSTEM_ROLE.test(line)) continue;
      const handle = INJECTED_HANDLE.exec(line)?.[1];
      if (handle) return handle;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** herdr's agent_session for a pane, as a kind and a value. */
export function sessionFrom(agentSession: unknown): ChildSession | undefined {
  const value = sessionValueFrom(agentSession);
  if (!value) return undefined;
  const kind = typeof agentSession === 'object' && agentSession !== null ? (agentSession as Record<string, unknown>)['kind'] : undefined;
  return { kind: typeof kind === 'string' && kind ? kind : value.includes('/') ? 'path' : 'id', value };
}

/** The name herdr reports for an agent, when it differs from the one the parent gave. */
export function agentNameOf(agent: Record<string, unknown>, given: string): string | undefined {
  const name = agent['name'];
  return typeof name === 'string' && name && name !== given ? name : undefined;
}

/**
 * The provider and model a pi session file says it runs on: its first
 * model_change entry, which pi writes when the session starts. Undefined when
 * the file is missing or names none yet.
 */
export function piSessionModel(file: string): { provider: string; id: string } | undefined {
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  for (const line of content.split('\n')) {
    if (!line.includes('"model_change"')) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry['type'] === 'model_change' && typeof entry['provider'] === 'string' && typeof entry['modelId'] === 'string') return { provider: entry['provider'], id: entry['modelId'] };
    } catch {
      // A line cut short by a write in progress is not the entry.
    }
  }
  return undefined;
}

/** The session value herdr reports for a pane, whatever shape it takes. */
export function sessionValueFrom(agentSession: unknown): string | undefined {
  if (typeof agentSession === 'string') return agentSession;
  if (typeof agentSession === 'object' && agentSession !== null) {
    const value = (agentSession as Record<string, unknown>)['value'];
    if (typeof value === 'string' && value.length > 0) return value;
    const id = (agentSession as Record<string, unknown>)['id'];
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return undefined;
}

/** The text of a transcript message body: a string, or the text parts of a list. */
export function messageText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value.map((entry) => (typeof entry === 'string' ? entry : typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>)['text'] === 'string' ? String((entry as Record<string, unknown>)['text']) : '')).filter(Boolean);
    return parts.length ? parts.join('\n') : undefined;
  }
  return undefined;
}

/** A turn that ended on a provider error, as the harness wrote it into its transcript. */
export interface TurnError {
  /** When the harness wrote the failed turn. */
  at: string;
  /** What the provider answered, in the harness's own words. */
  message: string;
  /** The provider the turn asked, when the entry names one. */
  provider?: string;
  /** The model the turn asked, when the entry names one. */
  model?: string;
  /** Whether the provider refused the credential, rather than failing another way. */
  auth: boolean;
  /**
   * Set when the child had finished no turn its parent heard of in this pane,
   * so the failure is its first turn there: for a child on a route, the turn
   * that shows whether its harness got the launcher's environment (issue #681).
   */
  firstTurn?: true;
}

/**
 * What a refused credential reads like across providers: a missing or rejected
 * key, an unauthorized answer, or a forbidden one. The message is the
 * harness's, so this only decides how the parent is told, never whether the
 * turn failed.
 */
const AUTH_FAILURE = /api[ _-]?key|unauthori[sz]ed|forbidden|credential|authentication|permission denied|\b401\b|\b403\b/i;

/**
 * The error the last turn of a transcript ended on, or undefined when that
 * turn finished. A harness writes a failed turn as an assistant message, and
 * the newest assistant message decides: an error there is the turn the child
 * just took, and any message after it means the child has moved on. pi writes
 * `stopReason: "error"` with an `errorMessage`. Claude Code writes a synthetic
 * message flagged `isApiErrorMessage`, with the provider's line as its content
 * and the status beside it, and it writes a subagent's turn as a sidechain
 * entry, which is not the child's own turn.
 */
export function lastTurnError(file: string): TurnError | undefined {
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const lines = content.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line?.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    // A subagent's turn is not the child's, so it never decides the turn.
    if (record['isSidechain'] === true) continue;
    const message = record['message'];
    const role = record['type'] === 'assistant' ? 'assistant' : typeof message === 'object' && message !== null ? (message as Record<string, unknown>)['role'] : undefined;
    if (role !== 'assistant') continue;
    const body = (typeof message === 'object' && message !== null ? message : record) as Record<string, unknown>;
    // Claude Code's own failed turn: a synthetic message whose model reads
    // `<synthetic>` and whose status and error code sit on the entry.
    if (record['isApiErrorMessage'] === true) {
      const code = typeof record['error'] === 'string' ? record['error'].trim() : '';
      const text = messageText(body['content'])?.trim() || code;
      if (!text) return undefined;
      const status = typeof record['apiErrorStatus'] === 'number' ? record['apiErrorStatus'] : undefined;
      const model = typeof body['model'] === 'string' && !body['model'].startsWith('<') ? body['model'] : undefined;
      const at = typeof record['timestamp'] === 'string' ? record['timestamp'] : new Date().toISOString();
      return { at, message: text, ...(model ? { model } : {}), auth: AUTH_FAILURE.test(text) || AUTH_FAILURE.test(code) || status === 401 || status === 403 };
    }
    if (body['stopReason'] !== 'error') return undefined;
    const text = typeof body['errorMessage'] === 'string' ? body['errorMessage'].trim() : '';
    if (!text) return undefined;
    const provider = typeof body['provider'] === 'string' ? body['provider'] : undefined;
    const model = typeof body['model'] === 'string' ? body['model'] : undefined;
    const at = typeof body['timestamp'] === 'string' ? body['timestamp'] : typeof record['timestamp'] === 'string' ? (record['timestamp'] as string) : new Date().toISOString();
    return { at, message: text, ...(provider ? { provider } : {}), ...(model ? { model } : {}), auth: AUTH_FAILURE.test(text) };
  }
  return undefined;
}

/**
 * The model a Pi or Claude Code transcript's newest turn asked, as the harness
 * wrote it. A Claude Code entry names it on the assistant message, and a pi
 * entry names its provider beside it. Undefined when no turn names a model,
 * or when the model is the harness's own synthetic name such as `<synthetic>`.
 */
export function lastTranscriptModel(file: string): string | undefined {
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const lines = content.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line?.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    // A subagent's turn names the subagent's model, not the session's.
    if (record['isSidechain'] === true) continue;
    const message = record['message'];
    const role = record['type'] === 'assistant' ? 'assistant' : typeof message === 'object' && message !== null ? (message as Record<string, unknown>)['role'] : undefined;
    if (role !== 'assistant') continue;
    const body = (typeof message === 'object' && message !== null ? message : record) as Record<string, unknown>;
    const model = typeof body['model'] === 'string' ? body['model'] : undefined;
    if (!model || model.startsWith('<')) continue;
    const provider = typeof body['provider'] === 'string' ? body['provider'] : undefined;
    return provider ? `${provider}/${model}` : model;
  }
  return undefined;
}

/**
 * The last assistant message in a Pi or Claude Code transcript, which is where
 * a finished child's answer sits. Undefined when the file is missing or holds none.
 */
export function lastAssistantMessage(file: string): string | undefined {
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const lines = content.split('\n').filter((line) => line.trim().length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let entry: unknown;
    try {
      entry = JSON.parse(lines[index] ?? 'null');
    } catch {
      continue;
    }
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const message = record['message'];
    const role = record['type'] === 'assistant' ? 'assistant' : typeof message === 'object' && message !== null ? (message as Record<string, unknown>)['role'] : undefined;
    if (role !== 'assistant') continue;
    const body = typeof message === 'object' && message !== null ? (message as Record<string, unknown>)['content'] : record['content'];
    const text = messageText(body);
    if (text?.trim()) return text;
  }
  return undefined;
}

/** A background shell's result, which names the task the session started. */
const BACKGROUND_TASK_START = /Command running in background with ID: ([A-Za-z0-9_-]+)/g;
/** A subagent launched in the background, which reports under the agent id its result names. */
const BACKGROUND_AGENT_START = /Async agent launched[\s\S]{0,400}?agentId: ([A-Za-z0-9_-]+)/g;
/** The notification a finished task arrives in, which names the task it ends. */
const BACKGROUND_TASK_END = /<task-id>([^<\s]+)<\/task-id>/g;

/**
 * The tool call a session is inside, as its harness wrote it: a call it made
 * with no result after it yet. The `detail` is what the call names on one
 * line, such as a shell command, and `since` is when the harness wrote it.
 */
export interface OpenCall {
  /** The id the harness gave the call, which its result carries. */
  id: string;
  /** The tool the call names, as the harness spells it. */
  tool: string;
  /** What the call names, on one shortened line: a command, a path, a pattern. */
  detail?: string;
  /** When the harness wrote the call, which is when the tool started in the turn. */
  since?: string;
}

/** What a harness's conversation says about the work a session is still doing. */
export interface SessionWork {
  /** The background tasks the harness has not reported finished, by id (issue #573). */
  background: string[];
  /**
   * The background tasks a shell runs, whose liveness the process tree can
   * check: a task whose process is gone left its start marker in the
   * transcript, because a killed task writes no end (issue #573).
   */
  shellBackground: string[];
  /** The background agents, which run inside the harness and leave no process of their own. */
  agentBackground: string[];
  /** The call the session is inside, when the newest turn made one and it has no result yet. */
  openCall?: OpenCall;
}

/**
 * The work a session's transcript shows it still does: the background tasks
 * its harness has not reported finished, and the tool call it is inside. One
 * read answers both, because both come from the same lines. Undefined when the
 * file cannot be read, so a caller never reads a missing transcript as a
 * session with nothing running.
 */
export function sessionWorkIn(file: string): SessionWork | undefined {
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const lines = content.split('\n');
  const shells = new Set<string>();
  const agents = new Set<string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    for (const match of line.matchAll(BACKGROUND_TASK_START)) shells.add(match[1] as string);
    for (const match of line.matchAll(BACKGROUND_AGENT_START)) agents.add(match[1] as string);
    for (const match of line.matchAll(BACKGROUND_TASK_END)) {
      shells.delete(match[1] as string);
      agents.delete(match[1] as string);
    }
  }
  const openCall = openCallInLines(lines);
  return { background: [...new Set([...shells, ...agents])], shellBackground: [...shells], agentBackground: [...agents], ...(openCall ? { openCall } : {}) };
}

/** The most characters a call's detail keeps, so a long command stays on one line. */
const DETAIL_LIMIT = 160;

/** The input fields that name what a call does, in the order worth naming. */
const DETAIL_FIELDS = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt'] as const;

/**
 * The call a session is inside: a call in its newest assistant message with no
 * result after it. A harness writes the call when the tool starts and the
 * result when it returns, so a call still without one is running. A newer
 * assistant message means the turn moved on, as an interrupted call does, and
 * a subagent's calls are its own, not the session's. Claude Code writes one
 * entry per content block and names them all with one message id, so the run
 * of entries sharing the newest id is one message. Scanned from the end, so a
 * long transcript costs the lines after the newest assistant message rather
 * than all of them.
 */
function openCallInLines(lines: readonly string[]): OpenCall | undefined {
  const calls: { id: string; tool: string; input?: Record<string, unknown>; since?: string }[] = [];
  const answered = new Set<string>();
  /** The message id of the newest assistant entry, once one is found. */
  let newest: string | null | undefined;
  let found = false;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line?.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    // A subagent's turn is not the child's own, so neither are the calls in it.
    if (record['isSidechain'] === true) continue;
    const body = typeof record['message'] === 'object' && record['message'] !== null ? (record['message'] as Record<string, unknown>) : undefined;
    const blocks = body && Array.isArray(body['content']) ? (body['content'] as unknown[]) : [];
    // Results and ends come after their call, so they are read first.
    for (const block of blocks) {
      if (typeof block !== 'object' || block === null) continue;
      const part = block as Record<string, unknown>;
      if (part['type'] === 'tool_result' && typeof part['tool_use_id'] === 'string') answered.add(part['tool_use_id']);
    }
    if (typeof body?.['toolCallId'] === 'string') answered.add(body['toolCallId']);
    if (record['type'] !== 'assistant' && body?.['role'] !== 'assistant') continue;
    const id = typeof body?.['id'] === 'string' ? body['id'] : null;
    // An older assistant message ends the newest one, whatever calls it made.
    if (found && id !== newest) break;
    if (!found) {
      found = true;
      newest = id;
    }
    const since = typeof record['timestamp'] === 'string' ? record['timestamp'] : undefined;
    for (const block of blocks) {
      if (typeof block !== 'object' || block === null) continue;
      const part = block as Record<string, unknown>;
      if ((part['type'] !== 'tool_use' && part['type'] !== 'toolCall') || typeof part['id'] !== 'string') continue;
      const input = typeof part['input'] === 'object' && part['input'] !== null ? (part['input'] as Record<string, unknown>) : typeof part['arguments'] === 'object' && part['arguments'] !== null ? (part['arguments'] as Record<string, unknown>) : undefined;
      calls.push({ id: part['id'], tool: typeof part['name'] === 'string' ? part['name'] : 'a tool', ...(input ? { input } : {}), ...(since ? { since } : {}) });
    }
    // Without a message id, this entry is the whole message, and an earlier
    // one is another message (pi writes one entry per assistant message).
    if (newest === null) break;
  }
  const open = calls.find((call) => !answered.has(call.id));
  if (!open) return undefined;
  const detail = detailOf(open.input);
  return { id: open.id, tool: open.tool, ...(detail ? { detail } : {}), ...(open.since ? { since: open.since } : {}) };
}

/**
 * The turn-clock events in transcript lines, oldest first (issue #693). An
 * assistant entry is a model message, and each call in it starts a tool call;
 * a result names the call it ends. Both Claude Code's entries and pi's are
 * read: Claude Code writes `tool_use` blocks and answers them with
 * `tool_result` blocks in a user entry, and pi writes `toolCall` blocks and
 * answers each with a `toolResult` message. A subagent's entries are its own,
 * and an entry an extension writes, or a hook's attachment, is not the turn
 * producing anything. An entry with no time of its own takes `now`.
 */
export function transcriptActivity(lines: readonly string[], now: number): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  for (const line of lines) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (record['isSidechain'] === true) continue;
    const body = typeof record['message'] === 'object' && record['message'] !== null ? (record['message'] as Record<string, unknown>) : undefined;
    if (!body) continue;
    const stamp = typeof record['timestamp'] === 'string' ? Date.parse(record['timestamp']) : typeof body['timestamp'] === 'number' ? body['timestamp'] : NaN;
    const at = Number.isFinite(stamp) ? stamp : now;
    const blocks = Array.isArray(body['content']) ? (body['content'] as unknown[]) : [];
    const assistant = record['type'] === 'assistant' || body['role'] === 'assistant';
    if (assistant) {
      const message = typeof body['id'] === 'string' ? body['id'] : undefined;
      events.push({ kind: 'produced', at, ...(message ? { message } : {}) });
      for (const block of blocks) {
        if (typeof block !== 'object' || block === null) continue;
        const part = block as Record<string, unknown>;
        if ((part['type'] !== 'tool_use' && part['type'] !== 'toolCall') || typeof part['id'] !== 'string') continue;
        const input = typeof part['input'] === 'object' && part['input'] !== null ? (part['input'] as Record<string, unknown>) : typeof part['arguments'] === 'object' && part['arguments'] !== null ? (part['arguments'] as Record<string, unknown>) : undefined;
        const detail = detailOf(input);
        events.push({ kind: 'tool-start', at, id: part['id'], tool: typeof part['name'] === 'string' ? part['name'] : 'a tool', ...(detail ? { detail } : {}), ...(message ? { message } : {}) });
      }
      continue;
    }
    for (const block of blocks) {
      if (typeof block !== 'object' || block === null) continue;
      const part = block as Record<string, unknown>;
      if (part['type'] === 'tool_result' && typeof part['tool_use_id'] === 'string') events.push({ kind: 'produced', at, call: part['tool_use_id'] });
    }
    if (typeof body['toolCallId'] === 'string') events.push({ kind: 'produced', at, call: body['toolCallId'] });
  }
  return events;
}

/** What a call names, on one shortened line, from the input an adapter saw: its command, its path, or its own words. */
export function callDetail(input: unknown): string | undefined {
  return detailOf(typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : undefined);
}

/** What a call names, on one shortened line: its command, its path, or its own words. */
function detailOf(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const field of DETAIL_FIELDS) {
    const value = input[field];
    if (typeof value !== 'string' || !value.trim()) continue;
    const line = value.replace(/\s+/gu, ' ').trim();
    return line.length > DETAIL_LIMIT ? `${cutText(line, DETAIL_LIMIT - 1)}…` : line;
  }
  return undefined;
}

/**
 * The work a session started in the background that its harness has not
 * reported finished, as the ids Claude Code gave each task: a background
 * shell's result names its task, and a subagent's result names its agent id,
 * and each of those ids comes back in a `<task-id>` notification once the work
 * ends. A task counts as running until that notification arrives, so a
 * session that never reported one counts it still running, which is the safe
 * direction for a restart that would otherwise quit it (issue #573).
 * Undefined when the file cannot be read, so a caller never reads a missing
 * transcript as a session with nothing running.
 */
export function backgroundWorkIn(file: string): string[] | undefined {
  return sessionWorkIn(file)?.background;
}

/**
 * The tool call a session is inside, or undefined when it is in none, and when
 * its transcript cannot be read (issue #592). A child inside a long command
 * writes nothing, so its screen is unchanged while it works; this is the read
 * that tells that quiet from a frozen turn.
 */
export function openCallIn(file: string): OpenCall | undefined {
  return sessionWorkIn(file)?.openCall;
}
