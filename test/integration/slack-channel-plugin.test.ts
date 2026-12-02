// Tier 2: the supervisor runs the packaged slack-channel plugin against a fake
// Slack Web API (test/fixtures/fake-slack.ts), with the token from a preset.
// Each case reads the events the store holds and the calls the fake recorded,
// never the network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { watchStderrPath } from '../../src/core/paths.ts';
import { store } from '../../src/core/store/index.ts';
import { addWatch } from '../../src/core/watches.ts';
import { WatchSupervisor } from '../../src/daemon/watch-supervisor.ts';
import { startFakeSlack, type FakeSlack } from '../fixtures/fake-slack.ts';
import { ISOLATION_ROOT } from '../fixtures/isolation.ts';

const OWNER = 'pi-session-slack-channel';
const PACKAGED = path.resolve(import.meta.dirname, '../../plugins');
const TOKEN = 'xoxb-example-token-0001';
const RULES = [
  { kind: 'alert', pattern: '^Title: \\[(Triggered|Warn)' },
  { kind: 'deploy', pattern: 'deploy failed', fields: ['attachments'] },
];

async function world(params: Record<string, unknown>, token = TOKEN): Promise<{ slack: FakeSlack; supervisor: () => WatchSupervisor; watch: (since?: string) => string }> {
  const root = fs.mkdtempSync(path.join(ISOLATION_ROOT, 'slack-channel-'));
  const slack = await startFakeSlack(TOKEN);
  const tokens = path.join(root, 'tokens.env');
  fs.writeFileSync(tokens, `export EXAMPLE_SLACK_TOKEN=${token}\n`, { mode: 0o600 });
  const presets = path.join(root, 'watches.json');
  fs.writeFileSync(presets, JSON.stringify({ presets: { 'example-alerts': { plugin: 'slack-channel', params, secrets: { SLACK_TOKEN: `file:${tokens}#EXAMPLE_SLACK_TOKEN` } } } }), { mode: 0o600 });
  const local = path.join(root, 'local');
  fs.mkdirSync(local, { mode: 0o700 });
  const env = { PATH: process.env['PATH'] ?? '', HOME: root, LANG: 'C.UTF-8', TMPDIR: root, BELLWETHER_SLACK_API_URL: slack.base };
  return {
    slack,
    supervisor: () => new WatchSupervisor({ roots: { packaged: PACKAGED, local }, presets, env, backoffStartMs: 50 }),
    watch: (since = 'now') => addWatch(store(), { name: `alerts-${Math.random().toString(36).slice(2, 8)}`, ownerId: OWNER, plugin: 'slack-channel', source: 'package', params, preset: 'example-alerts', since }).id,
  };
}

const pluginEvents = (watchId: string) => store().watchEvents(OWNER, { watchId }).filter((event) => event.origin === 'plugin');
const healthTexts = (watchId: string) => store().watchEvents(OWNER, { watchId }).filter((event) => event.kind === 'health').map((event) => event.text);

async function waitFor<T>(what: string, read: () => T | undefined | false, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('a read-back from the beginning sends each matching message once, and a restart reads on from the cursor', async () => {
  const { slack, supervisor, watch } = await world({ channels: ['C0EXAMPLE1', 'C0EXAMPLE2'], rules: RULES });
  slack.history['C0EXAMPLE1'] = [
    { ts: '1700000001.000100', text: 'Title: [Triggered] example monitor' },
    { ts: '1700000002.000100', text: 'chatter that matches nothing' },
    { ts: '1700000003.000100', text: 'Title: [Warn] example latency' },
    { ts: '1700000004.000100', text: 'Title: [Recovered] example monitor' },
  ];
  slack.history['C0EXAMPLE2'] = [{ ts: '1700000005.000100', text: '', attachments: [{ title: 'example-service', text: 'deploy failed on example-env' }] }];
  const id = watch('beginning');
  let running = supervisor();
  try {
    running.start(id);
    await waitFor('three events', () => pluginEvents(id).length === 3);
    await waitFor('the cursor past the last message', () => (store().watchCursor(id)?.cursor as { channels?: Record<string, string> } | undefined)?.channels?.['C0EXAMPLE1'] === '1700000004.000100');
    assert.deepEqual(pluginEvents(id).map((event) => [event.kind, event.meta?.['channel']]), [['alert', 'C0EXAMPLE1'], ['alert', 'C0EXAMPLE1'], ['deploy', 'C0EXAMPLE2']]);
    assert.equal(pluginEvents(id)[0]?.text, 'Title: [Triggered] example monitor');
    assert.equal(pluginEvents(id)[2]?.text, 'example-service\ndeploy failed on example-env');
    assert.equal(pluginEvents(id)[0]?.at, new Date(1_700_000_001_000).toISOString());
    await running.stopAll();
    slack.history['C0EXAMPLE1']?.push({ ts: '1700000006.000100', text: 'Title: [Triggered] example second' });
    running = supervisor();
    running.start(id);
    await waitFor('the fourth event', () => pluginEvents(id).length === 4);
    assert.match(pluginEvents(id)[3]?.text ?? '', /example second/);
    assert.deepEqual([...new Set(slack.calls.map((call) => call.method))], ['conversations.history'], 'the plugin only reads');
    assert.ok(slack.calls.every((call) => call.token === TOKEN));
  } finally {
    await running.stopAll();
    await slack.close();
  }
});

test('a watch that starts now skips the past, and since an ISO time reads back from that time', async () => {
  const { slack, supervisor, watch } = await world({ channels: ['C0EXAMPLE1'], rules: RULES });
  const recent = Date.now() / 1000 - 60;
  slack.history['C0EXAMPLE1'] = [
    { ts: '1700000001.000100', text: 'Title: [Triggered] old' },
    { ts: `${Math.floor(recent)}.000100`, text: 'Title: [Triggered] within the hour' },
  ];
  const now = watch('now');
  const iso = watch(new Date(Date.now() - 3_600_000).toISOString());
  const running = supervisor();
  try {
    running.start(now);
    running.start(iso);
    await waitFor('the read-back event', () => pluginEvents(iso).length === 1);
    assert.match(pluginEvents(iso)[0]?.text ?? '', /within the hour/);
    await waitFor('the first watch’s first read', () => slack.calls.filter((call) => call.method === 'conversations.history').length >= 2);
    await waitFor('the first watch’s cursor', () => store().watchCursor(now) !== undefined);
    assert.deepEqual(pluginEvents(now), []);
  } finally {
    await running.stopAll();
    await slack.close();
  }
});

test('a missing channel and a rate limit leave the watch degraded with the reason, and the other channel still arrives', async () => {
  const { slack, supervisor, watch } = await world({ channels: ['C0EXAMPLE9', 'C0EXAMPLE1'], rules: RULES });
  slack.history['C0EXAMPLE1'] = [{ ts: '1700000001.000100', text: 'Title: [Triggered] example' }];
  slack.failNext['conversations.history'] = [{ status: 429, retryAfter: 1 }];
  const id = watch('beginning');
  const running = supervisor();
  try {
    running.start(id);
    await waitFor('the event', () => pluginEvents(id).length === 1);
    await waitFor('the degraded state', () => store().watch(id)?.watchState === 'degraded');
    assert.ok(healthTexts(id).some((text) => /rate-limited conversations\.history/.test(text) || /C0EXAMPLE9: channel_not_found/.test(text)));
    await waitFor('the channel in the reason', () => /C0EXAMPLE9: channel_not_found/.test(store().watch(id)?.watchStateReason ?? ''));
  } finally {
    await running.stopAll();
    await slack.close();
  }
});

test('a rate limit leaves the watch degraded only until Slack answers again', async () => {
  const { slack, supervisor, watch } = await world({ channels: ['C0EXAMPLE1'], rules: RULES });
  slack.history['C0EXAMPLE1'] = [{ ts: '1700000001.000100', text: 'Title: [Triggered] example' }];
  slack.failNext['conversations.history'] = [{ status: 429, retryAfter: 1 }];
  const id = watch('beginning');
  const running = supervisor();
  try {
    running.start(id);
    await waitFor('the event', () => pluginEvents(id).length === 1);
    await waitFor('the rate-limit health event', () => healthTexts(id).some((text) => /rate-limited conversations\.history/.test(text)));
    await waitFor('running again', () => store().watch(id)?.watchState === 'running');
  } finally {
    await running.stopAll();
    await slack.close();
  }
});

test('a token Slack refuses stops the plugin with the reason and no value in the log, and the watch restarts to read the preset again', async () => {
  const { slack, supervisor, watch } = await world({ channels: ['C0EXAMPLE1'], rules: RULES }, 'xoxb-example-wrong-token');
  slack.history['C0EXAMPLE1'] = [];
  const id = watch();
  const running = supervisor();
  try {
    running.start(id);
    await waitFor('a health event for the exit', () => healthTexts(id).some((text) => /exited with code 1/.test(text)));
    await waitFor('the log line', () => fs.existsSync(watchStderrPath(id)) && fs.readFileSync(watchStderrPath(id), 'utf8').includes('invalid_auth'));
    assert.ok(!fs.readFileSync(watchStderrPath(id), 'utf8').includes('xoxb-example-wrong-token'));
    assert.deepEqual(pluginEvents(id), []);
  } finally {
    await running.stopAll();
    await slack.close();
  }
});

test('rules that do not compile end the watch with the reason, before any call to Slack', async () => {
  const { slack, supervisor, watch } = await world({ channels: ['C0EXAMPLE1'], rules: [{ kind: 'alert', pattern: '(' }] });
  const id = watch();
  const running = supervisor();
  try {
    running.start(id);
    await waitFor('the done state', () => store().watch(id)?.watchState === 'done');
    assert.match(store().watch(id)?.doneReason ?? '', /rules\[0\]\.pattern does not compile/);
    assert.deepEqual(slack.calls, []);
  } finally {
    await running.stopAll();
    await slack.close();
  }
});
