// Tier 1: peer books (issue #262). The token check that the daemon holding a
// target's record runs, and the refusal that names only the caller's own
// contacts, against a scratch home.
import assert from 'node:assert/strict';
import test from 'node:test';
import { restorePeerAddress, peerSend } from '../../src/core/free.ts';
import { addPeer, answerInWindow, askKept, asksNamed, askStanding, asksWaiting, askWindowEnds, dropAsk, findAsk, findPeer, PEER_ASK_GRACE_MS, freedBookOfSession, freedRefusal, linkPeerEntry, newPeerToken, pairToken, peerDoctorLines, PEER_ASK_WINDOW_MS, PEER_ASKS_WAITING_MAX, putAsk, readPeerBook, sessionAddresses, tokensMatch, unknownPeer, verifyPeer, PeerRefused } from '../../src/core/peers.ts';
import { emptyParent, readParent, saveParent } from '../../src/core/registry.ts';
import { isolate } from '../fixtures/isolated.ts';

test('the target\'s record decides: the matching token passes, and any other is refused', (t) => {
  isolate(t, 'bellwether-peers-');
  const token = newPeerToken();
  addPeer({ address: 'child-a', name: 'writer' }, { address: 'parent-p', name: 'boss', token, since: '2026-11-28T00:00:00.000Z', relation: 'former-parent' });
  assert.equal(verifyPeer('child-a', 'parent-p', token).name, 'boss');
  assert.throws(() => verifyPeer('child-a', 'parent-p', newPeerToken()), PeerRefused);
  assert.throws(() => verifyPeer('child-a', 'parent-p', token.slice(1)), /does not match/);
  assert.throws(() => verifyPeer('child-a', 'parent-p', ''), /does not match/);
  assert.throws(() => verifyPeer('child-a', 'someone-else', token), /holds no address someone-else/);
  assert.throws(() => verifyPeer('nobody', 'parent-p', token), /no peer record for nobody/);
  assert.equal(tokensMatch(token, token), true);
  assert.equal(tokensMatch('', ''), false, 'an empty token never matches');
});

test('an address the caller lacks is refused with the caller\'s own contacts only', (t) => {
  isolate(t, 'bellwether-peers-');
  addPeer({ address: 'child-a', name: 'writer' }, { address: 'parent-p', name: 'boss', token: newPeerToken(), since: 'now', relation: 'former-parent' });
  addPeer({ address: 'parent-p', name: 'boss' }, { address: 'child-a', name: 'writer', token: newPeerToken(), since: 'now', relation: 'freed-child' });
  addPeer({ address: 'parent-p', name: 'boss' }, { address: 'child-b', name: 'lighthouse', token: newPeerToken(), since: 'now', relation: 'freed-child' });
  const own = readPeerBook('child-a');
  assert.equal(findPeer(own, 'child-b'), undefined, 'a sibling the parent also freed is not in the child\'s book');
  const refusal = unknownPeer(own, 'child-b');
  assert.match(refusal, /your contacts: boss \(parent-p\)\.$/);
  assert.doesNotMatch(refusal.replace('"child-b"', ''), /lighthouse|child-b/);
  assert.match(unknownPeer(undefined, 'x'), /You hold no peer addresses/);
  assert.equal(findPeer(own, 'boss')?.address, 'parent-p', 'a name only one entry carries finds it');
});

test('doctor names each freeing from the owner\'s side, and a freed agent\'s refusal names its former parent', (t) => {
  isolate(t, 'bellwether-peers-');
  const token = newPeerToken();
  addPeer({ address: 'child-a', name: 'writer' }, { address: 'parent-p', name: 'boss', token, since: 'then', relation: 'former-parent' }, { at: '2026-11-28T00:00:00.000Z', by: 'parent-p', byName: 'boss', name: 'writer', kind: 'claude' });
  addPeer({ address: 'parent-p', name: 'boss' }, { address: 'child-a', name: 'writer', token, since: 'then', relation: 'freed-child', host: 'child-box' });
  const lines = peerDoctorLines();
  assert.ok(lines.includes('ok    parent-p freed writer (child-a) on machine child-box at then; it is a peer, reached with peer_send'), lines.join('\n'));
  assert.ok(lines.includes('ok    writer (child-a) is a freed agent, freed by boss (parent-p) at 2026-11-28T00:00:00.000Z; 1 contact'), lines.join('\n'));
  const book = readPeerBook('child-a');
  assert.ok(book);
  assert.match(freedRefusal('parent_report', book), /writer was freed by boss at 2026-11-28T00:00:00\.000Z.*peer_send to parent-p/s);
  assert.doesNotMatch(JSON.stringify(lines), new RegExp(token), 'doctor never prints a token');
});

test('a session that never learnt its child id is found by the address its freeing gave it', (t) => {
  isolate(t, 'bellwether-peers-');
  const at = '2026-11-28T00:00:00.000Z';
  addPeer(
    { address: 'child-a', name: 'writer' },
    { address: 'parent-p', name: 'boss', token: newPeerToken(), since: at, relation: 'former-parent', registryId: 'parent-p' },
    { at, by: 'parent-p', byName: 'boss', name: 'writer', kind: 'pi', session: 'sess-1' },
  );
  // The session's own record on its machine, written from a hello that named no child id.
  const record = saveParent(emptyParent('pi', 'sess-1', '/work'));
  assert.deepEqual(sessionAddresses(readParent(record.id), undefined, record.id), [record.id], 'the registry id is the only name the record carries');

  assert.equal(freedBookOfSession('sess-1')?.address, 'child-a');
  assert.equal(freedBookOfSession('another-session'), undefined);
  restorePeerAddress(record.id, 'sess-1');
  const healed = readParent(record.id);
  assert.equal(healed?.peerAddress, 'child-a');
  assert.equal(healed?.childId, 'child-a', 'the address is the child id the start gave it');
  assert.deepEqual(sessionAddresses(healed), ['child-a', record.id]);
  assert.equal(readPeerBook(sessionAddresses(healed)[0] as string)?.name, 'writer', 'the first name that holds a book is the one a peer_send reads');

  // A record that already names its address keeps it, and a session with no freeing on this machine gains nothing.
  restorePeerAddress(record.id, 'another-session');
  assert.equal(readParent(record.id)?.peerAddress, 'child-a');
  const other = saveParent(emptyParent('pi', 'sess-2', '/work'));
  restorePeerAddress(other.id, 'sess-2');
  assert.equal(readParent(other.id)?.peerAddress, undefined);
});

test('a book that names the session by its transcript path answers the id the hello carries, and the id still wins first', (t) => {
  isolate(t, 'bellwether-peers-');
  const at = '2026-11-28T00:00:00.000Z';
  const id = '01a21a27-7c4f-7700-b9d6-5ed4a695d25a';
  const transcript = `/home/nicolas/.pi/agent/sessions/--home-nicolas-Source-dotfiles-main--/2026-11-26T23-18-45-072Z_${id}.jsonl`;
  // herdr reported the session as its transcript path, so the freeing kept the path while the session's own record keeps the id.
  addPeer(
    { address: 'child-a', name: 'writer' },
    { address: 'parent-p', name: 'boss', token: newPeerToken(), since: at, relation: 'former-parent', registryId: 'parent-p' },
    { at, by: 'parent-p', byName: 'boss', name: 'writer', kind: 'pi', session: transcript },
  );
  assert.equal(freedBookOfSession(id)?.address, 'child-a', 'the identity the two spellings share is what the heal compares');
  assert.equal(freedBookOfSession(transcript)?.address, 'child-a', 'the exact case still answers');
  assert.equal(freedBookOfSession('/a/b/2026-11-26T23-18-45-072Z_01a21a27-7c4f-7700-b9d6-5ed4a695d25a.jsonl')?.address, 'child-a', 'a second path spelling of the same session heals too');
  assert.equal(freedBookOfSession('00000000-0000-0000-0000-000000000000'), undefined, 'another id matches nothing');
  assert.equal(freedBookOfSession('/a/b/2026-11-26T23-18-45-072Z_some-other-session.jsonl'), undefined, 'another session\'s path matches nothing');

  // The heal itself, from the id its hello carries to the address the book holds.
  const record = saveParent(emptyParent('pi', id, '/work'));
  restorePeerAddress(record.id, id);
  assert.equal(readParent(record.id)?.peerAddress, 'child-a');
});

test('the machines whose link is open are asked for a freed child this one holds no session for', async (t) => {
  isolate(t, 'bellwether-peers-');
  // The freeing wrote both books, and this machine holds the child's too, because the child was here when its parent freed it.
  const token = newPeerToken();
  addPeer({ address: 'parent-p', name: 'boss' }, { address: 'child-a', name: 'writer', token, since: 'now', relation: 'freed-child' });
  addPeer({ address: 'child-a', name: 'writer' }, { address: 'parent-p', name: 'boss', token, since: 'now', relation: 'former-parent', registryId: 'parent-p' });
  const asked: string[] = [];
  const reply = await peerSend(
    {
      inbox: async () => ({ delivered: false, reason: 'no session of writer that takes messages is connected to this machine\'s Bellwether daemon' }),
      relayHosts: () => ['child-box', 'other-box'],
      relayPeer: async (host, _parentId, childId) => {
        asked.push(`${host} ${childId}`);
        return host === 'child-box' ? { delivered: true, via: 'claude-channel' } : { delivered: false, reason: 'this machine holds no running child child-a' };
      },
    },
    { address: 'parent-p', registryId: 'parent-p', name: 'boss' },
    'child-a',
    'Still there?',
  );
  assert.match(reply, /^Sent to writer: writer's session took it as message m-[0-9a-f]+, through claude-channel on machine child-box\.$/);
  // Every machine is asked at once, because a quiet one must not hold up the machine that holds the peer.
  assert.deepEqual(asked.sort(), ['child-box child-a', 'other-box child-a'], 'each machine whose link is open is asked for the one address');
});

test('an address no book on this machine holds is refused only after every open link was asked', async (t) => {
  isolate(t, 'bellwether-peers-');
  addPeer({ address: 'parent-p', name: 'boss' }, { address: 'child-a', name: 'writer', token: newPeerToken(), since: 'now', relation: 'freed-child' });
  const asked: string[] = [];
  await assert.rejects(
    peerSend(
      {
        inbox: async () => ({ delivered: false, reason: 'no session of writer that takes messages is connected to this machine\'s Bellwether daemon' }),
        relayHosts: () => ['other-box'],
        relayPeer: async (host) => {
          asked.push(host);
          return { delivered: false, reason: 'this machine holds no running child child-a' };
        },
      },
      { address: 'parent-p', registryId: 'parent-p', name: 'boss' },
      'child-a',
      'Still there?',
    ),
    /writer's session did not take the message: this machine holds no peer record for child-a\. The machines whose link is open answered: machine other-box: this machine holds no running child child-a.*Nothing was typed/s,
  );
  assert.deepEqual(asked, ['other-box'], 'the refusal says which machines were asked');
});

test('a machine that never answers takes its place in the refusal, and one that does still delivers', async (t) => {
  isolate(t, 'bellwether-peers-');
  addPeer({ address: 'parent-p', name: 'boss' }, { address: 'child-a', name: 'writer', token: newPeerToken(), since: 'now', relation: 'freed-child' });
  const quiet = { relayHosts: () => ['quiet-box', 'child-box'], fanoutMs: 60, relayPeer: (host: string) => (host === 'child-box' ? Promise.resolve({ delivered: true as const, via: 'claude-channel' }) : new Promise<never>(() => {})) };
  const started = Date.now();
  assert.match(
    await peerSend({ ...quiet }, { address: 'parent-p', registryId: 'parent-p', name: 'boss' }, 'child-a', 'Still there?'),
    /^Sent to writer: writer's session took it as message m-[0-9a-f]+, through claude-channel on machine child-box\.$/,
  );
  assert.ok(Date.now() - started < 5_000, 'the machine that answered ends the wait, whatever a quiet one does');

  // The quiet machine alone: the call returns at the deadline, and names it with the words "did not answer".
  const refused = Date.now();
  await assert.rejects(
    peerSend({ relayHosts: () => ['quiet-box'], fanoutMs: 60, relayPeer: () => new Promise<never>(() => {}) }, { address: 'parent-p', registryId: 'parent-p', name: 'boss' }, 'child-a', 'Still there?'),
    /this machine holds no peer record for child-a\. The machines whose link is open answered: machine quiet-box: did not answer within 0\.1 s\. Nothing was typed/s,
  );
  assert.ok(Date.now() - refused < 5_000, 'the fan-out ends at its deadline rather than hanging the call');
});

test('a linked pair keeps the smaller token whichever book is written last, and a link never rewrites a freeing\'s entry (issue #686)', (t) => {
  isolate(t, 'bellwether-peers-');
  const [low, high] = [newPeerToken(), newPeerToken()].sort() as [string, string];
  assert.equal(pairToken(undefined, high), high, 'a book with no entry takes the token offered');
  assert.equal(pairToken(low, high), low);
  assert.equal(pairToken(high, low), low);

  // Two links of one pair cross: each side's book is written once from each link, in either order.
  const link = (owner: string, other: string, token: string) => linkPeerEntry({ address: owner, name: owner }, { address: other, name: other, token, since: 'now', relation: 'peer' });
  link('a', 'b', high);
  link('b', 'a', low);
  link('b', 'a', high);
  link('a', 'b', low);
  assert.equal(readPeerBook('a')?.peers.find((peer) => peer.address === 'b')?.token, low);
  assert.equal(readPeerBook('b')?.peers.find((peer) => peer.address === 'a')?.token, low);
  assert.equal(readPeerBook('a')?.peers.length, 1, 'one entry per address');

  const freed = newPeerToken();
  addPeer({ address: 'child-c', name: 'writer' }, { address: 'parent-p', name: 'boss', token: freed, since: 'then', relation: 'former-parent' });
  const kept = link('child-c', 'parent-p', '0'.repeat(64));
  assert.equal(kept.relation, 'former-parent');
  assert.equal(readPeerBook('child-c')?.peers.find((peer) => peer.address === 'parent-p')?.token, freed, 'the freeing\'s token stays');
  assert.ok(peerDoctorLines().some((line) => /a \(a\) is linked with b \(b\)/.test(line)), 'doctor names a link');
});

test('a request to link waits for its window, a decline stands for the same window, and a lapsed one counts as none (issue #836)', (t) => {
  isolate(t, 'bellwether-peers-');
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const hour = 60 * 60 * 1000;
  const recent = new Date(now - hour).toISOString();
  const old = new Date(now - PEER_ASK_WINDOW_MS - hour).toISOString();
  const gone = new Date(now - PEER_ASK_WINDOW_MS - PEER_ASK_GRACE_MS - hour).toISOString();
  assert.equal(PEER_ASK_WINDOW_MS, 24 * hour);
  assert.equal(PEER_ASKS_WAITING_MAX, 5);
  const ask = { direction: 'out' as const, address: 'example-target', name: 'target', host: 'local', at: recent, state: 'waiting' as const };
  assert.equal(askStanding(ask, now), 'waiting');
  assert.equal(askStanding({ ...ask, at: old }, now), 'lapsed');
  assert.equal(askStanding({ ...ask, at: old, state: 'declined', answeredAt: recent }, now), 'declined', 'a decline counts from its own time');
  assert.equal(askStanding({ ...ask, state: 'declined', answeredAt: old }, now), 'lapsed');
  assert.equal(askWindowEnds({ ...ask, state: 'declined', answeredAt: recent }), new Date(now - hour + PEER_ASK_WINDOW_MS).toISOString());

  putAsk({ address: 'example-asker', name: 'asker' }, ask, now);
  putAsk({ address: 'example-asker', name: 'asker' }, { ...ask, address: 'example-late', name: 'late', at: old }, now);
  putAsk({ address: 'example-asker', name: 'asker' }, { ...ask, address: 'example-gone', name: 'gone', at: gone }, now);
  const book = readPeerBook('example-asker');
  assert.equal(findAsk(book, 'out', 'target', now), undefined, 'findAsk takes an address only');
  assert.deepEqual(asksNamed(book, 'out', 'target', now).map((each) => each.address), ['example-target'], 'a name finds every request under it');
  assert.equal(findAsk(book, 'out', 'example-late', now), undefined, 'a lapsed request is no request');
  assert.equal(askKept({ ...ask, at: old }, now), true, 'a lapsed request stays for the grace, so a late acceptance still finds it');
  assert.equal(askKept({ ...ask, at: gone }, now), false);
  assert.equal(answerInWindow({ ...ask, at: old }, new Date(now - 2 * hour - PEER_ASK_WINDOW_MS + 1).toISOString()), true);
  assert.equal(answerInWindow({ ...ask, at: old }, new Date(now).toISOString()), false);
  assert.equal(findAsk(book, 'in', 'example-target', now), undefined, 'a direction is its own');
  assert.equal(asksWaiting(book, now), 1);
  assert.equal(book?.peers.length, 0, 'a request writes no link');
  // A later write drops what passed the grace, and keeps a lapsed request inside it.
  putAsk({ address: 'example-asker', name: 'asker' }, { ...ask, address: 'example-third', name: 'third' }, now);
  assert.deepEqual(readPeerBook('example-asker')?.asks?.map((each) => each.address), ['example-target', 'example-late', 'example-third']);
  dropAsk('example-asker', 'out', 'example-third');
  assert.deepEqual(readPeerBook('example-asker')?.asks?.map((each) => each.address), ['example-target', 'example-late']);
});

test('peer_send to an address that only a request names says where the request stands (issue #836)', (t) => {
  isolate(t, 'bellwether-peers-');
  const at = new Date().toISOString();
  putAsk({ address: 'example-asker', name: 'asker' }, { direction: 'out', address: 'example-target', name: 'target', host: 'local', at, state: 'waiting' });
  putAsk({ address: 'example-asker', name: 'asker' }, { direction: 'out', address: 'example-no', name: 'no', host: 'local', at, state: 'declined', answeredAt: at });
  putAsk({ address: 'example-asker', name: 'asker' }, { direction: 'in', address: 'example-from', name: 'from', host: 'local', at, state: 'waiting' });
  const book = readPeerBook('example-asker');
  assert.match(unknownPeer(book, 'example-target'), /You asked target \(example-target\) to link at .*has not answered/);
  assert.match(unknownPeer(book, 'no'), /no \(example-no\) declined your link request .*refuses a new request before/);
  assert.match(unknownPeer(book, 'example-from'), /from asked to link with you .*Accept with agent_peer target=example-from/);
});
