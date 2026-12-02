// Tier 1: the packaged slack-channel plugin's pure parts (plugins/slack-channel)
// and the Slack Web API client both Slack plugins share (plugins/_lib/slack.js).
// Every channel id, user and token here is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkManifest } from '../../src/core/watch-plugins.ts';
import { SlackError, slackCall } from '../../plugins/_lib/slack.js';
import { ParamsRefused, compileRules, messageText, pollOnce, startCursor } from '../../plugins/slack-channel/channel.js';

const PLUGIN_DIR = path.resolve(import.meta.dirname, '../../plugins/slack-channel');

test('the manifest passes the daemon’s own check: plugin/1, one secret from a preset, no tool', () => {
  const file = path.join(PLUGIN_DIR, 'plugin.json');
  const manifest = checkManifest(JSON.parse(fs.readFileSync(file, 'utf8')), 'slack-channel', file);
  assert.equal(manifest.protocol, 'plugin/1');
  assert.deepEqual(manifest.secrets, ['SLACK_TOKEN']);
  assert.deepEqual(manifest.tools, {});
});

test('a rule needs a kind and a pattern that compiles, and names only fields the plugin reads', () => {
  const [rule] = compileRules([{ kind: 'alert', pattern: '^Title: \\[(Triggered|Warn)', flags: 'i' }]);
  assert.equal(rule?.kind, 'alert');
  assert.deepEqual(rule?.fields, ['text', 'attachments', 'blocks']);
  assert.ok(rule?.regex.test('title: [triggered] example'));
  assert.throws(() => compileRules([]), (error: Error) => error instanceof ParamsRefused && /at least one rule/.test(error.message));
  assert.throws(() => compileRules([{ kind: 'alert', pattern: '(' }]), /rules\[0\]\.pattern does not compile/);
  assert.throws(() => compileRules([{ kind: 'alert', pattern: 'x', flags: 'g' }]), /flags takes i, m, s and u/);
  assert.throws(() => compileRules([{ kind: 'alert', pattern: 'x', fields: ['secret'] }]), /fields takes text, attachments, blocks, username/);
});

test('a message’s text gathers the fields a rule names: its text, its attachments, its blocks and its sender', () => {
  const message = {
    ts: '1733130000.000100',
    text: 'top line',
    username: 'example-bot',
    attachments: [{ pretext: 'pre', title: 'Example alert', text: 'body', fields: [{ title: 'env', value: 'example' }], fallback: 'fb' }],
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'block text' } }, { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'rich ' }, { type: 'link', url: 'https://example.com', text: 'link' }] }] }],
  };
  assert.equal(messageText(message, ['text']), 'top line');
  assert.equal(messageText(message, ['attachments']), 'pre\nExample alert\nbody\nenv: example');
  assert.equal(messageText(message, ['blocks']), 'block text\nrich link');
  assert.equal(messageText(message, ['username']), 'example-bot');
  assert.equal(messageText({ ts: '1', bot_profile: { name: 'example-app' } }, ['username']), 'example-app');
});

test('a new watch starts at now, at the beginning, or at a time; a cursor carries on and a channel added later starts at now', () => {
  const now = Date.parse('2026-12-02T10:00:00Z');
  assert.deepEqual(startCursor(['C0EXAMPLE1', 'C0EXAMPLE2'], { hasCursor: false, since: 'now' }, now), { channels: { C0EXAMPLE1: '1796205600.000000', C0EXAMPLE2: '1796205600.000000' } });
  assert.deepEqual(startCursor(['C0EXAMPLE1'], { hasCursor: false, since: 'beginning' }, now), { channels: { C0EXAMPLE1: '0' } });
  assert.deepEqual(startCursor(['C0EXAMPLE1'], { hasCursor: false, since: '2026-12-01T00:00:00Z' }, now), { channels: { C0EXAMPLE1: '1796083200.000000' } });
  assert.deepEqual(startCursor(['C0EXAMPLE1', 'C0EXAMPLE2'], { hasCursor: true, cursor: { channels: { C0EXAMPLE1: '1764000000.000200' } }, since: 'beginning' }, now), { channels: { C0EXAMPLE1: '1764000000.000200', C0EXAMPLE2: '1796205600.000000' } });
});

/** A history call over fixed messages, newest first in pages of two, the way Slack answers. */
function fakeHistory(byChannel: Record<string, { ts: string; text: string }[]>, calls: Record<string, unknown>[] = []) {
  return async (method: string, params: Record<string, string>) => {
    calls.push({ method, ...params });
    assert.equal(method, 'conversations.history');
    const all = (byChannel[params['channel'] ?? ''] ?? []).filter((message) => Number(message.ts) > Number(params['oldest'] ?? '0')).sort((a, b) => Number(b.ts) - Number(a.ts));
    const start = Number(params['cursor'] ?? '0');
    const page = all.slice(start, start + 2);
    const more = start + 2 < all.length;
    return { ok: true, messages: page, has_more: more, response_metadata: { next_cursor: more ? String(start + 2) : '' } };
  };
}

test('a poll reads each channel oldest first, emits one event per matching rule, and moves the cursor past what matched nothing', async () => {
  const rules = compileRules([{ kind: 'alert', pattern: 'Triggered' }, { kind: 'paging', pattern: 'page' }]);
  const history = fakeHistory({
    C0EXAMPLE1: [{ ts: '100.000001', text: 'Triggered: example' }, { ts: '101.000001', text: 'chatter' }, { ts: '102.000001', text: 'Triggered and page' }, { ts: '103.000001', text: 'more chatter' }],
    C0EXAMPLE2: [{ ts: '100.000002', text: 'page example-user' }],
  });
  const frames = await pollOnce({ channels: ['C0EXAMPLE1', 'C0EXAMPLE2'], rules, cursor: { channels: { C0EXAMPLE1: '99', C0EXAMPLE2: '99' } }, call: history });
  const events = frames.filter((frame) => frame.type === 'event');
  assert.deepEqual(events.map((event) => [event.id, event.kind]), [
    ['C0EXAMPLE1-100.000001-alert', 'alert'],
    ['C0EXAMPLE1-102.000001-alert', 'alert'],
    ['C0EXAMPLE1-102.000001-paging', 'paging'],
    ['C0EXAMPLE2-100.000002-paging', 'paging'],
  ]);
  // The first of two events for one message keeps the cursor before that message, past 101 that matched nothing, so a crash between the two loses neither.
  assert.deepEqual(events.map((event) => event.cursor.channels['C0EXAMPLE1']), ['100.000001', '101.000001', '102.000001', '103.000001']);
  assert.equal(events[0]?.at, new Date(100_000).toISOString());
  assert.deepEqual(events[0]?.meta, { channel: 'C0EXAMPLE1', ts: '100.000001' });
  assert.deepEqual(frames.at(-1), { type: 'cursor', cursor: { channels: { C0EXAMPLE1: '103.000001', C0EXAMPLE2: '100.000002' } } });
});

test('two rules of one kind give one event per message, and that event carries the message’s cursor', async () => {
  const history = fakeHistory({ C0EXAMPLE1: [{ ts: '100.000001', text: 'Triggered and Warn' }] });
  const frames = await pollOnce({ channels: ['C0EXAMPLE1'], rules: compileRules([{ kind: 'alert', pattern: 'Triggered' }, { kind: 'alert', pattern: 'Warn' }]), cursor: { channels: { C0EXAMPLE1: '0' } }, call: history });
  const events = frames.filter((frame) => frame.type === 'event');
  assert.deepEqual(events.map((event) => [event.id, event.cursor.channels['C0EXAMPLE1']]), [['C0EXAMPLE1-100.000001-alert', '100.000001']]);
});

test('a poll from a cursor reads only what came after it', async () => {
  const calls: Record<string, unknown>[] = [];
  const history = fakeHistory({ C0EXAMPLE1: [{ ts: '100.000001', text: 'Triggered old' }, { ts: '200.000001', text: 'Triggered new' }] }, calls);
  const frames = await pollOnce({ channels: ['C0EXAMPLE1'], rules: compileRules([{ kind: 'alert', pattern: 'Triggered' }]), cursor: { channels: { C0EXAMPLE1: '100.000001' } }, call: history });
  assert.deepEqual(frames.filter((frame) => frame.type === 'event').map((event) => event.id), ['C0EXAMPLE1-200.000001-alert']);
  assert.equal(calls[0]?.['oldest'], '100.000001');
});

test('a rule restricted to some channels matches only there', async () => {
  const history = fakeHistory({ C0EXAMPLE1: [{ ts: '100.000001', text: 'deploy failed' }], C0EXAMPLE2: [{ ts: '100.000002', text: 'deploy failed' }] });
  const frames = await pollOnce({ channels: ['C0EXAMPLE1', 'C0EXAMPLE2'], rules: compileRules([{ kind: 'deploy', pattern: 'deploy failed', channels: ['C0EXAMPLE2'] }]), cursor: { channels: { C0EXAMPLE1: '0', C0EXAMPLE2: '0' } }, call: history });
  assert.deepEqual(frames.filter((frame) => frame.type === 'event').map((event) => event.id), ['C0EXAMPLE2-100.000002-deploy']);
});

test('the Slack client posts the token as a bearer, and reads a rate limit and an error as a SlackError', async () => {
  const seen: { url: string; auth: string; body: string }[] = [];
  const answers = [new Response('', { status: 429, headers: { 'retry-after': '3' } }), Response.json({ ok: false, error: 'invalid_auth' }), Response.json({ ok: true, messages: [] })];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') ?? '', body: String(init?.body) });
    return answers.shift() as Response;
  };
  const options = { token: 'xoxb-example-token', base: 'http://127.0.0.1:9/api/', fetch };
  await assert.rejects(slackCall('conversations.history', { channel: 'C0EXAMPLE1' }, options), (error: Error) => error instanceof SlackError && error.code === 'ratelimited' && error.retryAfterMs === 3000);
  await assert.rejects(slackCall('conversations.history', { channel: 'C0EXAMPLE1' }, options), (error: Error) => error instanceof SlackError && error.code === 'invalid_auth');
  assert.deepEqual(await slackCall('conversations.history', { channel: 'C0EXAMPLE1' }, options), { ok: true, messages: [] });
  assert.equal(seen[0]?.url, 'http://127.0.0.1:9/api/conversations.history');
  assert.equal(seen[0]?.auth, 'Bearer xoxb-example-token');
  assert.equal(seen[0]?.body, 'channel=C0EXAMPLE1');
});
