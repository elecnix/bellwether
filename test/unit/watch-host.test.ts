// Tier 1: `bellwether watch-host` speaks plugin/1 for a plugin written as a
// module (docs/design/watch-plugins.md): emit waits for the ack, act gets a
// result, and done ends the run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runWatchHost } from '../../src/core/watch-host.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

test('a module emits through the host, which waits for each ack, answers a call and ends on done', async () => {
  // Under the preload's root, which goes when the process exits, even after a failure.
  const dir = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'host-'));
  const module = path.join(dir, 'main.mjs');
  fs.writeFileSync(module, `export default async function (host) {
    host.onCall(async (tool, args, caller) => ({ ok: true, text: tool + ':' + args.text + ':' + caller.session }));
    await host.emit({ id: 'm1', kind: 'example', text: 'from ' + host.init.params.target, cursor: { n: 1 } });
    host.cursor({ n: 2 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    host.done('the example ended');
  }\n`);
  const input = new PassThrough();
  const output = new PassThrough();
  const frames: Record<string, unknown>[] = [];
  let buffered = '';
  output.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
      const frame = JSON.parse(buffered.slice(0, end)) as Record<string, unknown>;
      buffered = buffered.slice(end + 1);
      frames.push(frame);
      if (frame['type'] === 'event') {
        input.write(`${JSON.stringify({ type: 'call', request: 'r1', tool: 'echo', args: { text: 'hi' }, caller: { session: 'pi-example' } })}\n`);
        input.write(`${JSON.stringify({ type: 'ack', id: frame['id'] })}\n`);
      }
    }
  });
  let exited: number | undefined;
  const running = runWatchHost(module, { input, output, exit: (code) => (exited = code) });
  input.write(`${JSON.stringify({ type: 'init', watch: { id: 'w_1', name: 'example' }, params: { target: 'example/repo#1' }, secrets: {}, hasCursor: false, since: 'now', stateDir: dir })}\n`);
  await running;
  await new Promise((resolve) => setTimeout(resolve, 80));
  const kinds = frames.map((frame) => frame['type']);
  assert.deepEqual(kinds.filter((kind) => kind !== 'heartbeat'), ['event', 'result', 'cursor', 'done']);
  assert.deepEqual(frames.find((frame) => frame['type'] === 'event'), { type: 'event', at: (frames.find((frame) => frame['type'] === 'event') as { at: string }).at, id: 'm1', kind: 'example', text: 'from example/repo#1', cursor: { n: 1 } });
  assert.deepEqual(frames.find((frame) => frame['type'] === 'result'), { type: 'result', request: 'r1', ok: true, text: 'echo:hi:pi-example' });
  assert.equal(exited, 0);
});
