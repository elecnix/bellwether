// Tier 1: the consent step of agent_peer against a far daemon (issue #836).
// A daemon from before the step answers a probe without `consent`, and would
// link at once on the write that follows. The caller refuses before that
// write, so a link to a session it does not hold never forms without asking.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { HerdrClient, HerdrPane } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { checkFarAnswer, isOwnParent, linkPeer, type RelayPeerAsk, type RelayPeerAnswer } from '../../src/core/peer-link.ts';
import { newPeerToken, PEER_ASK_WINDOW_MS, putAsk, readPeerBook } from '../../src/core/peers.ts';
import { saveRelayRecord } from '../../src/core/relay-records.ts';
import { emptyParent, saveParent } from '../../src/core/registry.ts';
import { isolate } from '../fixtures/isolated.ts';

function herdr(agents: Partial<HerdrPane>[]): HerdrClient {
  return { agentList: async () => agents as HerdrPane[], paneList: async () => [] } as unknown as HerdrClient;
}

test('a far daemon that predates the consent step gets no write: the caller refuses after the probe, and nothing is linked', async (t) => {
  isolate(t, 'bellwether-consent-');
  const record = saveParent(emptyParent('claude-code', 'sess-example-caller', '/work', { paneId: 'w1:p1', host: LOCAL_HOST }));
  const asks: RelayPeerAsk[] = [];
  const old = async (_host: string, ask: RelayPeerAsk): Promise<RelayPeerAnswer> => {
    asks.push(ask);
    return { address: 'example-far', name: 'far-mate', kind: 'claude-code', token: '', already: false };
  };
  const hooks = {
    clientFor: async (host: string) => (host === LOCAL_HOST ? herdr([{ paneId: 'w1:p1', agent: 'claude', name: 'me' }]) : herdr([{ paneId: 'w1:p5', agent: 'claude', name: 'far-mate', agentSessionId: 'sess-example-far' }])),
    relayLink: old,
  };
  await assert.rejects(linkPeer(hooks, record.id, {}, { target: 'w1:p5', machine: 'example-box' }), /machine example-box, whose Bellwether predates the consent step .*Nothing was linked/);
  assert.equal(asks.length, 1, 'only the probe went out, and it writes nothing there');
  assert.equal(asks[0]?.token, undefined);
  assert.equal(readPeerBook(record.id), undefined, 'the caller wrote nothing');
});

test('a session whose parent runs on another machine finds that parent by its relay record, so the link to it skips the request (issue #836)', (t) => {
  isolate(t, 'bellwether-consent-');
  const record = saveParent(emptyParent('claude-code', 'sess-example-far-kid', '/work', { paneId: 'w1:p3', host: LOCAL_HOST, childId: 'example-kid-0001' }));
  assert.equal(isOwnParent(record, 'claude-code-example-parent'), false);
  saveRelayRecord({ schema: 1, childId: 'example-kid-0001', name: 'kid', kind: 'claude', parentId: 'claude-code-example-parent', registeredAt: new Date().toISOString() });
  assert.equal(isOwnParent(record, 'claude-code-example-parent'), true);
  assert.equal(isOwnParent(record, 'claude-code-example-other'), false);
});

test('an acceptance from another machine counts inside its window even after the request lapsed, once, and a late one is refused (issue #836)', (t) => {
  isolate(t, 'bellwether-consent-');
  const window = PEER_ASK_WINDOW_MS;
  const asked = new Date(Date.now() - window - 60_000).toISOString();
  putAsk({ address: 'example-asker', name: 'asker' }, { direction: 'out', address: 'example-far', name: 'far-mate', host: 'example-box', at: asked, state: 'waiting' });
  const from = { address: 'example-far', name: 'far-mate', kind: 'claude-code' };
  const same = (host: string): boolean => host === 'example-box';
  const token = newPeerToken();
  assert.deepEqual(checkFarAnswer('example-asker', from, { token, answer: 'accepted', at: new Date(Date.parse(asked) + window + 1).toISOString(), askedAt: asked }, same), { refused: `example-far accepted at ${new Date(Date.parse(asked) + window + 1).toISOString()}, after the window of the request example-asker made at ${asked}` });
  assert.ok('refused' in checkFarAnswer('example-asker', from, { token, answer: 'accepted', at: asked, askedAt: asked }, () => false), 'an answer from another machine than the request names is refused');
  assert.match((checkFarAnswer('example-asker', from, { token, answer: 'accepted', at: asked, askedAt: new Date(Date.parse(asked) - 1).toISOString() }, same) as { refused: string }).refused, /answered the request example-asker made at .*, and the book keeps the one made at/, 'an answer to an earlier request is refused');
  const inside = checkFarAnswer('example-asker', from, { token, answer: 'accepted', at: new Date(Date.parse(asked) + 1_000).toISOString(), askedAt: asked }, same);
  assert.ok('apply' in inside, 'an acceptance made inside the window counts after the lapse');
  inside.apply();
  assert.equal(readPeerBook('example-asker')?.peers.find((entry) => entry.address === 'example-far')?.token, token);
  assert.equal(readPeerBook('example-asker')?.asks?.length ?? 0, 0);
  assert.deepEqual(checkFarAnswer('example-asker', from, { token, answer: 'accepted', at: asked, askedAt: asked }, same), { taken: true }, 'a second delivery finds the link and writes nothing');
});
