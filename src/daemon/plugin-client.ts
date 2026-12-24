// An attached plugin's side of the daemon socket (docs/design/watch-plugins.md,
// "An attached plugin is a running service"). A service that runs on its own,
// such as an inbox, connects with the token a person granted, declares its
// tools, answers each `tool-call` and sends messages to sessions. It is a
// small client, so a service written in Node needs no protocol code of its own.
import net from 'node:net';
import { defaultDaemonSocket } from './client.ts';
import type { ToolCaller } from '../core/watch-protocol.ts';

export interface PluginClientOptions {
  name: string;
  token: string;
  /** The tools to declare, by their part after the namespace, each with a description and a schema. */
  tools?: Record<string, unknown>;
  socketPath?: string;
}

export type CallHandler = (tool: string, args: Record<string, unknown>, caller: ToolCaller) => Promise<{ ok: boolean; text?: string; error?: string }>;

export class PluginClient {
  private readonly socket: net.Socket;
  private buffer = '';
  private handler: CallHandler | undefined;
  /** Answers awaited by key. A handler that answers false keeps waiting, as a queued resume does. */
  private readonly waiting = new Map<string, (answer: Record<string, unknown>) => boolean | void>();
  private readyWaiter: ((answer: Record<string, unknown>) => void) | undefined;
  private readonly readHandlers = new Set<(id: string) => void>();
  private revokedReason: string | undefined;
  private closedResolve: () => void = () => {};
  /** Resolves when the daemon closes the connection, as a revocation or a hand-over does. */
  readonly closed: Promise<void>;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    this.closed = new Promise<void>((resolve) => {
      this.closedResolve = resolve;
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.read(chunk));
    socket.on('close', () => this.closedResolve());
    socket.on('error', () => this.closedResolve());
  }

  /** Connect, say hello and wait for the daemon to answer with the whole tool names, or its refusal. */
  static async connect(options: PluginClientOptions): Promise<{ client: PluginClient; tools: string[] }> {
    const socketPath = options.socketPath ?? process.env['BELLWETHER_DAEMON_SOCKET'] ?? defaultDaemonSocket(process.env['BELLWETHER_HOME'] ?? '');
    const socket = net.createConnection(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const client = new PluginClient(socket);
    const answer = await client.ask({ type: 'plugin-hello', name: options.name, token: options.token, protocol: 'plugin/1', pid: process.pid, ...(options.tools ? { tools: options.tools } : {}) });
    if (answer['type'] === 'error') {
      socket.destroy();
      throw new Error(String(answer['message']));
    }
    return { client, tools: Array.isArray(answer['tools']) ? (answer['tools'] as string[]) : [] };
  }

  /** Answer each call a session makes to one of this plugin's tools. */
  onCall(handler: CallHandler): void {
    this.handler = handler;
  }

  /** Hear that the model read a message, for a grant with feedback. */
  onRead(handler: (id: string) => void): void {
    this.readHandlers.add(handler);
  }

  /** Why the daemon revoked this plugin, once it has. */
  get revoked(): string | undefined {
    return this.revokedReason;
  }

  /** Declare the whole tool list again, and get the names it goes by. */
  async declare(tools: Record<string, unknown>): Promise<string[]> {
    const answer = await this.ask({ type: 'plugin-tools', tools });
    if (answer['type'] === 'error') throw new Error(String(answer['message']));
    return Array.isArray(answer['tools']) ? (answer['tools'] as string[]) : [];
  }

  /** Send one message to one session: `session:<id>`, `child:<id>`, `pane:<id>` or `name:<agent>`. */
  async message(message: { id: string; to: string; text: string; at?: string; meta?: Record<string, string> }): Promise<{ ok: boolean; error?: string; retry_after_ms?: number }> {
    return new Promise((resolve) => {
      this.waiting.set(`m:${message.id}`, (answer) => resolve(answer as { ok: boolean; error?: string; retry_after_ms?: number }));
      this.write({ type: 'message', ...message });
    });
  }

  /**
   * Ask the daemon to resume a retired agent with an answer as its first
   * message. `onQueued` hears a `queued` answer while the machine runs its cap,
   * and the promise settles with `resumed` or `refused`.
   */
  async resume(request: { key: string; to: string; text: string; card?: string; by?: 'person'; host?: string; asked?: string }, onQueued: (answer: Record<string, unknown>) => void = () => {}): Promise<{ outcome: 'resumed' | 'refused'; reason?: string; paneId?: string; session?: string }> {
    return new Promise((resolve) => {
      this.waiting.set(`r:${request.key}`, (answer) => {
        if (answer['outcome'] === 'queued') {
          onQueued(answer);
          return false;
        }
        resolve(answer as { outcome: 'resumed' | 'refused'; reason?: string });
        return true;
      });
      this.write({ type: 'resume-request', ...request });
    });
  }

  heartbeat(): void {
    this.write({ type: 'heartbeat' });
  }

  close(): void {
    this.write({ type: 'bye' });
    this.socket.end();
  }

  private ask(frame: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      this.readyWaiter = resolve;
      this.write(frame);
    });
  }

  private write(frame: Record<string, unknown>): void {
    if (this.socket.writable) this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    for (let end = this.buffer.indexOf('\n'); end >= 0; end = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (frame['type'] === 'plugin-ready' || (frame['type'] === 'error' && this.readyWaiter)) {
        const waiter = this.readyWaiter;
        this.readyWaiter = undefined;
        waiter?.(frame);
      } else if (frame['type'] === 'message-result') {
        const key = `m:${String(frame['id'])}`;
        this.waiting.get(key)?.(frame);
        this.waiting.delete(key);
      } else if (frame['type'] === 'resume-result') {
        const key = `r:${String(frame['key'])}`;
        if (this.waiting.get(key)?.(frame) !== false) this.waiting.delete(key);
      } else if (frame['type'] === 'tool-call') {
        const id = String(frame['id']);
        const handler = this.handler;
        if (!handler) this.write({ type: 'tool-result', id, ok: false, error: 'this plugin answers no call' });
        else
          void handler(String(frame['tool']), (frame['args'] as Record<string, unknown>) ?? {}, (frame['caller'] as ToolCaller) ?? { session: '' })
            .then((result) => this.write({ type: 'tool-result', id, ...result }))
            .catch((error: Error) => this.write({ type: 'tool-result', id, ok: false, error: error.message }));
      } else if (frame['type'] === 'read' && typeof frame['id'] === 'string') {
        for (const handler of this.readHandlers) handler(frame['id']);
      } else if (frame['type'] === 'revoked') {
        this.revokedReason = typeof frame['reason'] === 'string' ? frame['reason'] : 'revoked';
      }
    }
  }
}
