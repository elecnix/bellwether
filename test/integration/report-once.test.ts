// Issue #77, as it recurred on 0.1.32. A child's report reached a Claude Code
// parent twice with one receipt, seven seconds apart: once when the channel
// pushed it, and again when the parent's own turn ended and the channel's
// resend-at-idle found the entry still unread in its local view. The read had
// already reached the daemon. What put the entry back in that view was a
// publish the daemon wrote before it read the receipt: every publish hands
// the adapter each unread entry, so a push that crosses the receipt on the
// socket arrives after the adapter has dropped the entry, and brings it back.
//
// The daemon here is the real one, with a scripted service, so the test
// decides when the crossing publish goes out. The channel is the real server,
// started the way Claude Code starts it, and the transcript is a file the test
// writes the way Claude Code 2.1.332 writes a channel message's delivery.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DaemonClient } from '../../src/daemon/client.ts';
import { startDaemon, type ServiceFactory } from '../../src/daemon/server.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';
import type { OutboxEntry } from '../../src/core/types.ts';
import { removeTree } from '../fixtures/tree.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, '..', '..', 'bin', 'bellwether-mcp.js');
const session = '4c3b2a19-0f8e-4d7c-9b6a-5e4d3c2b1a09';
const PARENT_PANE = 'w9:p1';
const RECEIPT = 'bw-0a1b2c3d4e5f';

function report(read = false): OutboxEntry {
  return {
    receipt: RECEIPT,
    childId: 'child-7',
    name: 'context-police',
    kind: 'claude',
    paneId: 'w9:p2',
    event: 'report',
    text: 'context-police (w9:p2) reported progress, sent through the parent_report tool:\nThe lane crossed its threshold.',
    at: new Date().toISOString(),
    via: 'tool',
    read,
  };
}

interface Scripted {
  /** Hand the session's adapter a list of entries, as a publish does. */
  publish: (entries: OutboxEntry[]) => void;
  /** Report the parent's own pane status to the adapter that watches it. */
  status: (status: string) => void;
  /** The receipts the adapter sent back. */
  receipts: string[];
  /** Whether the adapter watches the parent's pane yet. */
  watching: () => boolean;
}

/**
 * A service that holds one report until its receipt arrives, like the
 * watcher's outbox. `crossOnReceipt` writes one more publish of the entry,
 * still unread, as the daemon's next line after the receipt: the line a
 * publish wrote before the daemon read the receipt reaches the adapter there.
 */
function scripted(crossOnReceipt: boolean): { factory: ServiceFactory; state: Scripted } {
  let handler: ((entries: OutboxEntry[]) => void) | undefined;
  const panes = new Set<(status: string) => void>();
  let read = false;
  const state: Scripted = {
    publish: (entries) => handler?.(entries),
    status: (status) => {
      for (const watch of panes) watch(status);
    },
    receipts: [],
    watching: () => panes.size > 0,
  };
  const factory: ServiceFactory = () => ({
    pending: () => (read ? [] : [report()]),
    markRead: (receipts) => {
      state.receipts.push(...receipts);
      if (crossOnReceipt && !read) handler?.([report()]);
      if (receipts.includes(RECEIPT)) read = true;
    },
    onEvents: (next) => {
      handler = next;
    },
    tool: async (name) => `ran ${name}`,
    watchPane: (_paneId, watch) => {
      panes.add(watch);
      watch('working');
      return () => panes.delete(watch);
    },
    stop: () => {},
  });
  return { factory, state };
}

interface Lab {
  root: string;
  home: string;
  socket: string;
  transcript: string;
  env: Record<string, string>;
}

function lab(): Lab {
  // The preload's root is short enough for a socket path, and on macOS it is under /tmp (issue #780).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-once-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const cwd = path.join(root, 'worktree');
  const config = path.join(root, 'claude');
  const transcript = path.join(config, 'projects', claudeProjectDir(cwd), `${session}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '');
  const socket = path.join(home, 'daemon.sock');
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: root,
    TMPDIR: os.tmpdir(),
    BELLWETHER_HOME: home,
    BELLWETHER_DAEMON_SOCKET: socket,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_SESSION_ID: session,
    CLAUDE_PROJECT_DIR: cwd,
    HERDR_PANE_ID: PARENT_PANE,
    HERDR_SOCKET_PATH: path.join(root, 'no-such-herdr.sock'),
  };
  return { root, home, socket, transcript, env };
}

/** The line Claude Code writes when a channel message enters the model's conversation. */
function deliveryLine(content: string): string {
  return `${JSON.stringify({ type: 'user', origin: { kind: 'channel', server: 'plugin:bellwether:bellwether' }, message: { role: 'user', content } })}\n`;
}

async function until<T>(what: string, check: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Notice = { method: string; params: { content: string; meta: Record<string, string> } };

async function runChannel(t: { after: (fn: () => unknown) => void }, crossOnReceipt: boolean): Promise<{ notices: Notice[]; state: Scripted; room: Lab }> {
  const room = lab();
  const { factory, state } = scripted(crossOnReceipt);
  const daemon = await startDaemon({ socketPath: room.socket, home: room.home, factory, pruneEveryMs: false });
  const notices: Notice[] = [];
  const client = new Client({ name: 'claude-code', version: '0.0.0' }, { capabilities: {} });
  client.fallbackNotificationHandler = async (notification: { method: string }): Promise<void> => {
    const notice = notification as Notice;
    if (notice.method !== 'notifications/claude/channel') return;
    notices.push(notice);
    // Claude Code writes the delivery once the message enters the conversation.
    fs.appendFileSync(room.transcript, deliveryLine(notice.params.content));
  };
  t.after(async () => {
    await client.close();
    await daemon.close();
    await removeTree(room.root);
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: room.env, stderr: 'pipe' }));
  return { notices, state, room };
}

const copiesOf = (notices: Notice[]): number => notices.filter((notice) => notice.params.meta['receipt'] === RECEIPT).length;

test('a report the parent read reaches it once, when a publish crossed its receipt and the parent then went idle', async (t) => {
  const { notices, state } = await runChannel(t, true);
  await until('the report on the channel', () => copiesOf(notices) === 1);
  await until('the receipt at the daemon', () => state.receipts.includes(RECEIPT));
  await until('the channel watching the parent pane', () => state.watching());
  // The parent's turn on the report ends, which is when the channel resends what it still holds unread.
  state.status('idle');
  await pause(1_500);
  assert.equal(copiesOf(notices), 1, `the report entered the parent's conversation ${copiesOf(notices)} times:\n${notices.map((notice) => notice.params.content).join('\n---\n')}`);
});

test('a report the parent read reaches it once when no publish crossed its receipt', async (t) => {
  const { notices, state } = await runChannel(t, false);
  await until('the report on the channel', () => copiesOf(notices) === 1);
  await until('the receipt at the daemon', () => state.receipts.includes(RECEIPT));
  await until('the channel watching the parent pane', () => state.watching());
  state.status('idle');
  await pause(1_500);
  assert.equal(copiesOf(notices), 1);
});

test('a report the harness never put in the conversation is sent once more when the parent goes idle', async (t) => {
  const room = lab();
  const { factory, state } = scripted(false);
  const daemon = await startDaemon({ socketPath: room.socket, home: room.home, factory, pruneEveryMs: false });
  const notices: Notice[] = [];
  const client = new Client({ name: 'claude-code', version: '0.0.0' }, { capabilities: {} });
  // This harness drops the first copy: no delivery line reaches the transcript until the second.
  client.fallbackNotificationHandler = async (notification: { method: string }): Promise<void> => {
    const notice = notification as Notice;
    if (notice.method !== 'notifications/claude/channel') return;
    notices.push(notice);
    if (notices.length > 1) fs.appendFileSync(room.transcript, deliveryLine(notice.params.content));
  };
  t.after(async () => {
    await client.close();
    await daemon.close();
    await removeTree(room.root);
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env: room.env, stderr: 'pipe' }));
  await until('the report on the channel', () => copiesOf(notices) === 1);
  await until('the channel watching the parent pane', () => state.watching());
  await pause(700);
  assert.deepEqual(state.receipts, [], 'no read without a delivery line');
  state.status('idle');
  await until('the one resend', () => copiesOf(notices) === 2);
  await until('the receipt at the daemon', () => state.receipts.includes(RECEIPT));
  await pause(700);
  assert.equal(copiesOf(notices), 2, 'one resend, and no more');
});

// The same crossing, seen from the client every adapter uses: a receipt the
// adapter sent keeps its entry out of the unread view, whatever the daemon's
// next publish or hello carries.
test('the client keeps an entry it acknowledged out of its unread view when a publish or a hello still carries it', async (t) => {
  const room = lab();
  const { factory, state } = scripted(true);
  const daemon = await startDaemon({ socketPath: room.socket, home: room.home, factory, pruneEveryMs: false });
  t.after(async () => {
    await daemon.close();
    await removeTree(room.root);
  });
  const client = await DaemonClient.start({ harness: 'pi', session: 'client-session', cwd: room.root, host: 'machine', depth: 0, herdrSocket: path.join(room.root, 'no-such-herdr.sock') }, { socketPath: room.socket, home: room.home, spawn: false });
  t.after(() => client.close());
  await until('the entry from the hello', () => client.unread().some((entry) => entry.receipt === RECEIPT));
  const heard: string[] = [];
  client.onEvents((entries) => heard.push(...entries.map((entry) => entry.receipt)));
  client.receipts([RECEIPT]);
  await until('the receipt at the daemon', () => state.receipts.includes(RECEIPT));
  await pause(200);
  assert.deepEqual(client.unread().map((entry) => entry.receipt), [], 'the crossing publish brought the acknowledged entry back');
  assert.deepEqual(heard, [], 'the adapter heard the acknowledged entry again');
  // A later publish that still carries it, as a daemon that lost the receipt sends, changes nothing either.
  state.publish([report()]);
  await pause(200);
  assert.deepEqual(client.unread().map((entry) => entry.receipt), []);
  assert.deepEqual(heard, []);
});
