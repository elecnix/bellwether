// The receipt scan is the only thing that decides an event is read, so it is
// tested without a session: a real file, a real byte offset, a real append.
// A receipt counts only in the line where Claude Code records a channel
// message reaching the model, never in a tool result that happens to quote it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ReceiptScan, claudeConfigDir, findTranscript } from '../../src/integrations/claude/transcript.ts';
import { claudeProjectDir } from '../../src/core/transcript.ts';

function scratch(): { root: string; cwd: string; session: string; file: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-scan-'));
  const cwd = '/tmp/some worktree';
  const session = '11111111-2222-3333-4444-555555555555';
  const dir = path.join(root, 'projects', claudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  return { root, cwd, session, file: path.join(dir, `${session}.jsonl`) };
}

/** The line Claude Code writes when a channel message reaches the model mid-turn or starts a turn. */
function append(file: string, text: string, server = 'bellwether'): void {
  const prompt = `<channel source="${server}">${text}</channel>`;
  fs.appendFileSync(file, `${JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: 'channel', server } } })}\n`);
}

/** A line that quotes a receipt without being a delivery. */
function quote(file: string, line: unknown): void {
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
}

test('findTranscript falls back to any project directory', () => {
  const { root, session } = scratch();
  const other = path.join(root, 'projects', '-elsewhere-');
  fs.mkdirSync(other, { recursive: true });
  const file = path.join(other, `${session}.jsonl`);
  fs.writeFileSync(file, '');
  assert.equal(findTranscript(session, '/not/that/worktree', root), file);
  fs.rmSync(root, { recursive: true, force: true });
});

test('scan ignores a receipt written before it started', () => {
  const { root, cwd, session, file } = scratch();
  append(file, 'receipt bw-aaaaaaaaaaaa from an earlier run');
  const scan = new ReceiptScan(session, cwd, root);
  scan.start();
  assert.deepEqual([...scan.scan(['bw-aaaaaaaaaaaa'])], []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('scan reports only the receipts in the bytes since the last look', () => {
  const { root, cwd, session, file } = scratch();
  const scan = new ReceiptScan(session, cwd, root);
  scan.start();
  append(file, 'event one, receipt bw-111111111111');
  assert.deepEqual([...scan.scan(['bw-111111111111', 'bw-222222222222'])], ['bw-111111111111']);
  append(file, 'event two, receipt bw-222222222222');
  assert.deepEqual([...scan.scan(['bw-111111111111', 'bw-222222222222'])], ['bw-222222222222']);
  // A second look over the same bytes finds nothing new.
  assert.deepEqual([...scan.scan(['bw-222222222222'])], []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('search finds a receipt from before this server started', () => {
  const { root, cwd, session, file } = scratch();
  append(file, 'event from the previous server, receipt bw-333333333333');
  const scan = new ReceiptScan(session, cwd, root);
  assert.deepEqual([...scan.search(['bw-333333333333', 'bw-444444444444'])], ['bw-333333333333']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a receipt in a tool result, a typed prompt or a queued line is not a delivery', () => {
  const { root, cwd, session, file } = scratch();
  const scan = new ReceiptScan(session, cwd, root);
  scan.start();
  // The parent ran cat on its outbox file: the receipt reaches the model as tool output.
  quote(file, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '"receipt": "bw-666666666666"' }] } });
  quote(file, { type: 'user', message: { role: 'user', content: 'what happened to bw-666666666666?' } });
  // Claude Code queued the notice, and has not handed it to the model yet.
  quote(file, { type: 'queue-operation', operation: 'enqueue', content: '<channel source="bellwether">receipt bw-666666666666</channel>' });
  assert.deepEqual([...scan.scan(['bw-666666666666'])], []);
  assert.deepEqual([...scan.search(['bw-666666666666'])], []);
  append(file, 'receipt bw-666666666666');
  assert.deepEqual([...scan.scan(['bw-666666666666'])], ['bw-666666666666']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a delivery from the plugin copy of the server counts, and one from another channel does not', () => {
  const { root, cwd, session, file } = scratch();
  const scan = new ReceiptScan(session, cwd, root);
  scan.start();
  append(file, 'receipt bw-777777777777', 'plugin:bellwether:bellwether');
  append(file, 'receipt bw-888888888888', 'your-attention');
  assert.deepEqual([...scan.scan(['bw-777777777777', 'bw-888888888888'])], ['bw-777777777777']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a line still being written is read whole on the next look', () => {
  const { root, cwd, session, file } = scratch();
  const scan = new ReceiptScan(session, cwd, root);
  scan.start();
  const line = JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'receipt bw-999999999999', origin: { kind: 'channel', server: 'bellwether' } } });
  fs.appendFileSync(file, line.slice(0, 40));
  assert.deepEqual([...scan.scan(['bw-999999999999'])], []);
  fs.appendFileSync(file, `${line.slice(40)}\n`);
  assert.deepEqual([...scan.scan(['bw-999999999999'])], ['bw-999999999999']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('search reads a transcript longer than one string can hold, in pieces', () => {
  const { root, cwd, session, file } = scratch();
  // The incident's session held 1.9 GB of transcript. A scan that joins the
  // whole file into one string dies at V8's limit before the server can answer
  // a single tool call, so this file is only a little over that limit, and
  // sparse, which writes nothing to the disk.
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 545 * 1024 * 1024);
  // A file with no newline in it is one line no scan can hold: it ends here.
  fs.appendFileSync(file, '\n');
  append(file, 'receipt bw-huge00000001');
  const scan = new ReceiptScan(session, cwd, root);
  assert.deepEqual([...scan.search(['bw-huge00000001'])], ['bw-huge00000001']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a delivery line that straddles a read boundary is read whole', () => {
  const { root, cwd, session, file } = scratch();
  // The scan reads 4 MiB at a time, so the line starts 20 bytes before a
  // boundary and ends past it.
  const boundary = 4 * 1024 * 1024;
  const filler = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' } })}\n`;
  const room = boundary - 20;
  let body = filler.repeat(Math.floor(room / filler.length));
  body += `${'x'.repeat(room - Buffer.byteLength(body))}\n`;
  assert.equal(Buffer.byteLength(body), boundary - 19);
  fs.writeFileSync(file, body);
  append(file, 'receipt bw-boundary0001');
  const scan = new ReceiptScan(session, cwd, root);
  assert.deepEqual([...scan.search(['bw-boundary0001'])], ['bw-boundary0001']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a missing transcript is quiet, not thrown', () => {
  const scan = new ReceiptScan('no-such-session', '/nowhere', fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-empty-')));
  scan.start();
  assert.deepEqual([...scan.scan(['bw-555555555555'])], []);
  assert.deepEqual([...scan.search(['bw-555555555555'])], []);
});

test('the config root honours CLAUDE_CONFIG_DIR', () => {
  const previous = process.env['CLAUDE_CONFIG_DIR'];
  process.env['CLAUDE_CONFIG_DIR'] = '/tmp/lab-config';
  assert.equal(claudeConfigDir(), '/tmp/lab-config');
  if (previous === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
  else process.env['CLAUDE_CONFIG_DIR'] = previous;
});
