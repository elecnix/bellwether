// Tier 1: where Bellwether shortens free text that ends up in a file or a JSON
// message (issue #935). JavaScript counts an emoji as two units, and a cut
// between the two leaves half of it, which a strict JSON reader such as jq
// refuses together with the whole file. Each case puts an emoji on the limit.
import assert from 'node:assert/strict';
import test from 'node:test';
import { shortenLine } from '../../src/core/adopted-pane.ts';
import { cutStart } from '../../src/core/cut-text.ts';
import { trim } from '../../src/core/watcher.ts';
import { meta } from '../../plugins/_lib/plugin1.js';
import { store } from '../../src/core/store/index.ts';
import { callDetail } from '../../src/core/transcript.ts';
import { cleanLine } from '../../src/core/watch-fence.ts';
import { parsePluginFrame } from '../../src/core/watch-protocol.ts';
import { addWatch, commitPluginEvent } from '../../src/core/watches.ts';

/** Text whose emoji takes the character at `limit` and the one after it. */
const onLimit = (limit: number): string => `${'a'.repeat(limit - 1)}😀${'b'.repeat(9_000)}`;

test('a cut never leaves half of an emoji', () => {
  const result = (field: 'text' | 'error', limit: number): string => {
    const frame = parsePluginFrame(JSON.stringify({ type: 'result', request: 'r1', ok: true, [field]: onLimit(limit) }));
    return (frame.type === 'result' ? frame[field] : undefined) ?? '';
  };
  const cuts: Record<string, string> = {
    'the detail of a tool call': callDetail({ command: onLimit(159) }) ?? '',
    'a quoted draft': shortenLine(onLimit(77)),
    'a line of a watch event': cleanLine(onLimit(64), 64),
    'a metadata value of a packaged plugin': meta({ title: onLimit(200) })['title'] ?? '',
    'the text of a plugin result': result('text', 8_000),
    'the error of a plugin result': result('error', 2_000),
  };
  for (const [what, text] of Object.entries(cuts)) {
    assert.match(text, /^a+(…|\.\.\.)?$/u, `${what}: ${JSON.stringify(text.slice(-8))}`);
  }
});

test('the preview of a watch event whose body went to a file ends on a whole character', () => {
  const watch = addWatch(store(), { name: 'emoji', ownerId: 'claude-code-emoji', plugin: 'example', source: 'local', params: {}, since: 'now' });
  commitPluginEvent(store(), watch.id, { type: 'event', id: 'e1', at: '2026-12-24T00:00:00.000Z', kind: 'message', text: onLimit(600) } as Parameters<typeof commitPluginEvent>[2]);
  const text = store().watchEvents('claude-code-emoji', { watchId: watch.id })[0]?.text ?? '';
  assert.match(text, /^a{599}…$/u, JSON.stringify(text.slice(-8)));
});

test('the last lines of a screen start on a whole character', () => {
  const text = trim(`${'a'.repeat(50)}😀${'b'.repeat(2_999)}`);
  assert.match(text, /^b{2999}$/u, JSON.stringify(text.slice(0, 8)));
  assert.equal(cutStart('a😀', 2), '😀', 'an emoji that fits stays');
});
