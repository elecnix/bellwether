// Tier 1: the channel policy. Claude Code loads a plugin channel on
// --channels only when its managed settings allow that plugin, and Bellwether
// turns every other entry into a development channel, which loads after the
// dialog it answers for the sessions it starts. Every path here is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { policyAllows, policyFiles, policyRefusal, readChannelPolicy, refusedOnCommandLine } from '../../src/core/channel-policy.ts';
import { channelArgs } from '../../src/core/harnesses/claude.ts';

function folder(t: test.TestContext, files: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body));
  }
  return dir;
}

test('an allowlisted plugin loads on --channels, and nothing else does', (t) => {
  const dir = folder(t, {
    'managed-settings.json': { channelsEnabled: true, allowedChannelPlugins: [{ plugin: 'gh-monitor', marketplace: 'elecnix-plugins' }] },
  });
  const policy = readChannelPolicy({}, dir);
  assert.equal(policy.present, true);
  assert.equal(policyAllows('plugin:gh-monitor@elecnix-plugins', policy), true);
  assert.equal(policyAllows('plugin:slack-bot@claude-slack-bot', policy), false, 'a plugin the policy does not name');
  assert.equal(policyAllows('server:bellwether', policy), false, 'a server entry needs the development flag');
});

test('a machine with no managed settings allows no plugin channel on --channels', (t) => {
  const dir = folder(t, {});
  const policy = readChannelPolicy({}, dir);
  assert.equal(policy.present, false);
  assert.equal(policyAllows('plugin:gh-monitor@elecnix-plugins', policy), false);
  assert.match(policyRefusal('plugin:gh-monitor@elecnix-plugins', policy), /no managed settings file/);
});

test('channelsEnabled false turns every channel off', (t) => {
  const dir = folder(t, {
    'managed-settings.json': { channelsEnabled: false, allowedChannelPlugins: [{ plugin: 'gh-monitor', marketplace: 'elecnix-plugins' }] },
  });
  const policy = readChannelPolicy({}, dir);
  assert.equal(policyAllows('plugin:gh-monitor@elecnix-plugins', policy), false);
  assert.match(policyRefusal('plugin:gh-monitor@elecnix-plugins', policy), /channelsEnabled false/);
});

test('a drop-in that sets its own allowlist replaces the main file\'s, and comes after it', (t) => {
  const dir = folder(t, {
    'managed-settings.json': { channelsEnabled: true, allowedChannelPlugins: [{ plugin: 'gh-monitor', marketplace: 'elecnix-plugins' }] },
    'managed-settings.d/30-channels.json': { allowedChannelPlugins: [{ plugin: 'slack-bot', marketplace: 'claude-slack-bot' }] },
  });
  assert.deepEqual(policyFiles(dir).map((file) => path.basename(file)), ['managed-settings.json', '30-channels.json']);
  const policy = readChannelPolicy({}, dir);
  assert.equal(policyAllows('plugin:slack-bot@claude-slack-bot', policy), true);
  assert.equal(policyAllows('plugin:gh-monitor@elecnix-plugins', policy), false, 'the later list owns the key whole');
  // channelsEnabled from the main file stands, because the drop-in does not set it.
  assert.equal(policy.channelsEnabled, true);
});

test('launch arguments put an allowed entry on --channels and every other on the development flag', (t) => {
  const dir = folder(t, {
    'managed-settings.json': { channelsEnabled: true, allowedChannelPlugins: [{ plugin: 'gh-monitor', marketplace: 'elecnix-plugins' }] },
  });
  const policy = readChannelPolicy({}, dir);
  assert.deepEqual(
    channelArgs(['plugin:gh-monitor@elecnix-plugins', 'plugin:slack-bot@claude-slack-bot', 'server:bellwether'], undefined, policy),
    ['--channels=plugin:gh-monitor@elecnix-plugins', '--dangerously-load-development-channels=plugin:slack-bot@claude-slack-bot', '--dangerously-load-development-channels=server:bellwether'],
  );
});

test('a command line names the --channels entries the policy refuses', (t) => {
  const dir = folder(t, {
    'managed-settings.json': { channelsEnabled: true, allowedChannelPlugins: [{ plugin: 'gh-monitor', marketplace: 'elecnix-plugins' }] },
  });
  const policy = readChannelPolicy({}, dir);
  const line = 'claude --channels=plugin:gh-monitor@elecnix-plugins --channels=plugin:slack-bot@claude-slack-bot --dangerously-load-development-channels=plugin:other@x';
  assert.deepEqual(refusedOnCommandLine(line, policy), ['plugin:slack-bot@claude-slack-bot'], 'the allowed entry and the development flag are left out');
  assert.deepEqual(refusedOnCommandLine('claude --resume abc', policy), []);
});
