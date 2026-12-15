// Tier 1: the consent step of agent_peer against a far daemon (issue #836).
// A daemon from before the step answers a probe without `consent`, and would
// link at once on the write that follows. The caller refuses before that
// write, so a link to a session it does not hold never forms without asking.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { HerdrClient, HerdrPane } from '../../src/core/herdr-client.ts';
import { LOCAL_HOST } from '../../src/core/machine.ts';
import { linkPeer, type RelayPeerAsk, type RelayPeerAnswer } from '../../src/core/peer-link.ts';
import { readPeerBook } from '../../src/core/peers.ts';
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
