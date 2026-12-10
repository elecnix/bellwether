// The MCP server side a Bellwether channel needs, over stdio, with no
// framework (issue #712).
//
// Claude Code starts one channel server for each session, so what the server
// loads is paid once per session. The SDK's server, with its schema library
// and validators, held about 19 MB of private memory in each. A channel
// answers a handful of methods: the handshake, a ping, the tool list and a
// tool call, and it sends two notifications. This module speaks that much of
// the protocol and nothing else. test/unit/mcp-server.test.ts replays frames
// recorded from a real Claude Code start, so a harness release that changes
// what it sends is a fixture update.
//
// The transport is newline-delimited JSON-RPC 2.0 on stdin and stdout, as the
// MCP stdio transport defines it. stdout carries only the protocol.

/** The protocol revisions this server speaks, newest first, as the SDK it replaced listed them. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]!;

/** JSON-RPC's error codes, as the protocol uses them. */
export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const;

/** An error a handler throws to answer with a code of its own. */
export class McpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

export interface ServerInfo {
  name: string;
  version: string;
}

export interface ServerOptions {
  capabilities: Record<string, unknown>;
  instructions?: string;
}

/** What a request handler receives beside the params: a signal that aborts when the client cancels the request. */
export interface RequestExtra {
  signal: AbortSignal;
}

export type RequestHandler = (params: Record<string, unknown>, extra: RequestExtra) => unknown;

type Id = string | number;

interface Frame {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

/** Where the server reads and writes. Tests pass their own pair. */
export interface Stdio {
  input: NodeJS.ReadableStream;
  output: { write(chunk: string, callback: (error?: Error | null) => void): boolean };
}

export class McpServer {
  private readonly handlers = new Map<string, RequestHandler>();
  private readonly inFlight = new Map<Id, AbortController>();
  private io: Stdio | undefined;
  private closed = false;
  /** Called once the client sends notifications/initialized. */
  oninitialized: (() => void) | undefined;
  /** Called once the input ends or closes. */
  onclose: (() => void) | undefined;

  private readonly info: ServerInfo;
  private readonly options: ServerOptions;

  constructor(info: ServerInfo, options: ServerOptions) {
    this.info = info;
    this.options = options;
  }

  /** Answer a request method. A method with no handler gets MethodNotFound, as the SDK answered. */
  setRequestHandler(method: string, handler: RequestHandler): void {
    this.handlers.set(method, handler);
  }

  /** Read requests from the input and write answers to the output. */
  connect(io: Stdio = { input: process.stdin, output: process.stdout }): void {
    this.io = io;
    let buffer = '';
    io.input.setEncoding?.('utf8');
    io.input.on('data', (chunk: string | Buffer) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        if (line.trim()) this.receive(line);
      }
    });
    const close = (): void => {
      if (this.closed) return;
      this.closed = true;
      for (const controller of this.inFlight.values()) controller.abort();
      this.inFlight.clear();
      this.onclose?.();
    };
    io.input.on('end', close);
    io.input.on('close', close);
  }

  /** Send a notification. It resolves once the frame is written. */
  notification(message: { method: string; params?: Record<string, unknown> }): Promise<void> {
    return this.send({ jsonrpc: '2.0', method: message.method, ...(message.params ? { params: message.params } : {}) });
  }

  /** Tell the client the tool list changed, so it asks for it again. */
  sendToolListChanged(): Promise<void> {
    return this.notification({ method: 'notifications/tools/list_changed' });
  }

  private send(frame: Record<string, unknown>): Promise<void> {
    const io = this.io;
    if (!io || this.closed) return Promise.reject(new Error('Not connected'));
    return new Promise((resolve, reject) => {
      io.output.write(`${JSON.stringify(frame)}\n`, (error) => (error ? reject(error) : resolve()));
    });
  }

  private answer(id: Id | null, body: { result: unknown } | { error: { code: number; message: string } }): void {
    void this.send({ jsonrpc: '2.0', id, ...body }).catch(() => {});
  }

  private receive(line: string): void {
    let frame: Frame;
    try {
      frame = JSON.parse(line) as Frame;
    } catch {
      this.answer(null, { error: { code: ErrorCode.ParseError, message: 'Parse error' } });
      return;
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.jsonrpc !== '2.0') {
      this.answer(null, { error: { code: ErrorCode.InvalidRequest, message: 'Invalid Request' } });
      return;
    }
    const params = frame.params && typeof frame.params === 'object' && !Array.isArray(frame.params) ? (frame.params as Record<string, unknown>) : {};
    const hasId = typeof frame.id === 'string' || typeof frame.id === 'number';
    if (typeof frame.method !== 'string') return; // A response to a request this server never sends.
    if (!hasId) {
      this.notified(frame.method, params);
      return;
    }
    void this.request(frame.id as Id, frame.method, params);
  }

  private notified(method: string, params: Record<string, unknown>): void {
    if (method === 'notifications/initialized') this.oninitialized?.();
    else if (method === 'notifications/cancelled') {
      const id = params['requestId'];
      if (typeof id === 'string' || typeof id === 'number') this.inFlight.get(id)?.abort(params['reason']);
    }
    // Every other notification, such as a roots change, asks nothing of a channel.
  }

  private async request(id: Id, method: string, params: Record<string, unknown>): Promise<void> {
    if (method === 'initialize') {
      const asked = params['protocolVersion'];
      const protocolVersion = typeof asked === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
      this.answer(id, {
        result: { protocolVersion, capabilities: this.options.capabilities, serverInfo: this.info, ...(this.options.instructions ? { instructions: this.options.instructions } : {}) },
      });
      return;
    }
    if (method === 'ping') {
      this.answer(id, { result: {} });
      return;
    }
    const handler = this.handlers.get(method);
    if (!handler) {
      this.answer(id, { error: { code: ErrorCode.MethodNotFound, message: 'Method not found' } });
      return;
    }
    const controller = new AbortController();
    this.inFlight.set(id, controller);
    try {
      const result = await handler(params, { signal: controller.signal });
      // A cancelled request gets no answer: the client has stopped waiting for it.
      if (!controller.signal.aborted) this.answer(id, { result });
    } catch (error) {
      if (!controller.signal.aborted) {
        const code = error instanceof McpError ? error.code : ErrorCode.InternalError;
        this.answer(id, { error: { code, message: (error as Error).message || 'Internal error' } });
      }
    } finally {
      this.inFlight.delete(id);
    }
  }
}
