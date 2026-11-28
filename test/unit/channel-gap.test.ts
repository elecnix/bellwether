// Tier 1: why a Claude Code session's Bellwether server takes no message, as
// the daemon can see it from that session's hello (issue #308). The sentence
// names the channel flag the command line carried, the adapter the session
// loads, the first adapter that carries channel messages, and then the one of
// those that failed. Before this change it named two causes at once, so a
// reader had to guess between them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { channelGap } from '../../src/core/harnesses/claude.ts';

const MINIMUM = '0.1.9';

test('an adapter older than the release that carries channel messages is the cause, and the flag it named is still reported', () => {
  const why = channelGap({ client: '0.1.8', build: '3ea9698a4ed9', channel: 'plugin:bellwether@elecnix-plugins' }, '0.1.10');
  assert.match(why, /its command line named `?plugin:bellwether@elecnix-plugins`?/);
  assert.match(why, /the session loaded Bellwether adapter 0\.1\.8 \(build 3ea9698a4ed9\)/);
  assert.match(why, new RegExp(`carries channel messages only from ${MINIMUM.replace(/\./g, '\\.')} on`));
  assert.match(why, /restart the session with a resume so it loads 0\.1\.10/);
  assert.doesNotMatch(why, /named no channel/, 'the command line named one, and the sentence says so');
});

test('a current adapter is not blamed for missing channel messages when its command line named one', () => {
  const why = channelGap({ client: '0.1.10', channel: 'plugin:bellwether@elecnix-plugins' }, '0.1.10');
  assert.match(why, /its command line named `?plugin:bellwether@elecnix-plugins`?/);
  assert.match(why, /(it loaded|the session loaded) Bellwether adapter 0\.1\.10, which carries channel messages/);
  assert.doesNotMatch(why, /only from|predates|names no channel that loads Bellwether/);
});

test('a command line that named no Bellwether channel is the cause, and the sentence gives the flags that would', () => {
  const why = channelGap({ client: '0.1.10', channel: null }, '0.1.10');
  assert.match(why, /its command line named no channel that loads Bellwether/);
  assert.match(why, /--dangerously-load-development-channels=plugin:bellwether@elecnix-plugins or =server:bellwether/);
  assert.match(why, /it loads Bellwether adapter 0\.1\.10|The session loaded Bellwether adapter 0\.1\.10/);
  assert.doesNotMatch(why, /only from 0\.1\.9 on/, 'a current adapter is not the cause here');
});

test('an adapter too old to report its command line says that, rather than claiming no flag was there', () => {
  const why = channelGap({ client: '0.1.8' }, '0.1.10');
  assert.match(why, /the session loaded Bellwether adapter 0\.1\.8/);
  assert.match(why, /its adapter does not report the channel flag its command line carried/);
  assert.match(why, /restart the session with a resume so it loads 0\.1\.10/);
  assert.doesNotMatch(why, /named no channel/, 'the daemon never saw the command line, so it does not claim it was empty');
});

test('an adapter that named neither its version nor its channel flag says both, and names no cause it cannot see', () => {
  const why = channelGap({}, '0.1.10');
  assert.match(why, /did not say which Bellwether adapter it loaded/);
  assert.match(why, /does not report the channel flag its command line carried/);
  assert.doesNotMatch(why, /named no channel/, 'an unreported fact is not a fact');
});
