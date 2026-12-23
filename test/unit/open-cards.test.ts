// Tier 1: the card gate's inbox lookup. A retirement used to end
// a session that still had a card open in the person's inbox, so the answer
// they gave had no session to reach. The gate asks the inbox's search for the
// session's cards, and this file drives the lookup against a real HTTP server
// on a scratch port, so the query and the reply's shape are the wire's.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cardAgent, cardGate, cardPlace, describedCard, openCardsOf, type CardAnswer } from '../../src/core/open-cards.ts';

/** A server that answers one search, and records what it was asked. */
async function inbox(t: test.TestContext, answer: (url: URL) => { status?: number; body?: unknown }): Promise<{ url: string; asked: URL[] }> {
  const asked: URL[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://inbox');
    asked.push(url);
    const { status = 200, body = {} } = answer(url);
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { url: `http://127.0.0.1:${address.port}`, asked };
}

test('the lookup asks for one agent\'s cards and keeps the ones it still waits on', async (t) => {
  const { url, asked } = await inbox(t, () => ({
    body: {
      results: [
        { card: { id: '43f2ad814508348c', title: 'Ship the release?' }, state: 'open' },
        { card: { id: 'aaaabbbbccccdddd', title: 'Which name?' }, state: 'answered' },
        { card: { id: 'eeeeffff00001111', title: 'Old question' }, state: 'closed' },
        { card: { id: '1111222233334444', title: 'Already read' }, state: 'read' },
        { card: { id: '5555666677778888', title: 'Waiting on triage' }, state: 'in-triage' },
      ],
    },
  }));
  const answer = await openCardsOf('claude:session-of-c-retire', { place: { url, token: 'secret' } });
  assert.deepEqual(answer, {
    cards: [
      { id: '43f2ad814508348c', state: 'open', title: 'Ship the release?' },
      { id: 'aaaabbbbccccdddd', state: 'answered', title: 'Which name?' },
      { id: '5555666677778888', state: 'in-triage', title: 'Waiting on triage' },
    ],
  });
  const [search] = asked;
  assert.equal(search?.pathname, '/v1/search');
  assert.equal(search?.searchParams.get('agent'), 'claude:session-of-c-retire');
  assert.equal(search?.searchParams.get('state'), null, 'every state comes back, and the gate keeps the ones that wait');
});

test('an inbox that answers an error, or cannot be reached, is unknown rather than no cards', async (t) => {
  const failing = await inbox(t, () => ({ status: 500, body: { error: 'boom' } }));
  const bad = await openCardsOf('claude:s', { place: { url: failing.url, token: 'secret' } });
  assert.ok('unknown' in bad && /answered 500/.test(bad.unknown), JSON.stringify(bad));

  const closed = await inbox(t, () => ({}));
  await new Promise<void>((done) => closed.url && done());
  const unreachable = await openCardsOf('claude:s', { place: { url: 'http://127.0.0.1:9', token: 'secret' }, timeoutMs: 200 });
  assert.ok('unknown' in unreachable && /could not be asked/.test(unreachable.unknown), JSON.stringify(unreachable));
});

test('a machine with no inbox has no cards, and one with a client file is found there', async (t) => {
  assert.deepEqual(await openCardsOf('claude:s', { place: undefined, fetch: (() => assert.fail('no fetch without an inbox')) as unknown as typeof fetch }), { cards: [] });
});

test('the place comes from the environment first, and then from the client file', async (t) => {
  assert.deepEqual(cardPlace({ YOUR_ATTENTION_URL: 'http://inbox.example/', YOUR_ATTENTION_TOKEN: 'tok' }, '/nowhere'), { url: 'http://inbox.example', token: 'tok' });
  const home = process.env['YOUR_ATTENTION_HOME'] as string;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: 'http://client.example', token: 'client-token', id: 'c1' }));
  assert.deepEqual(cardPlace({ YOUR_ATTENTION_HOME: home }, '/nowhere'), { url: 'http://client.example', token: 'client-token' });
});

test('a machine that serves its own inbox is found by its server file and its agent token file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-inbox-home-'));
  const write = (name: string, content: string) => fs.writeFileSync(path.join(home, name), content);
  const place = (env: NodeJS.ProcessEnv = {}) => cardPlace({ ...env, YOUR_ATTENTION_HOME: home }, '/nowhere');
  write('server.json', JSON.stringify({ url: 'http://server.example/', port: 1, pid: 1 }));
  assert.equal(place(), undefined, 'a server file alone holds no token');
  write('agent-token', 'agent-token-value\n');
  write('owner-token', 'owner-token-value\n');
  assert.deepEqual(place(), { url: 'http://server.example', token: 'agent-token-value' });
  assert.deepEqual(place({ YOUR_ATTENTION_URL: 'http://env.example' }), { url: 'http://server.example', token: 'agent-token-value' }, 'the environment counts only with both');
  write('client.json', JSON.stringify({ url: 'http://client.example' }));
  assert.deepEqual(place(), { url: 'http://server.example', token: 'agent-token-value' }, 'a client file with no token is no pairing, and no url mixes with another token');
  write('client.json', JSON.stringify({ url: 'http://client.example', token: 'client-token' }));
  assert.deepEqual(place(), { url: 'http://client.example', token: 'client-token' });
});

test('the retirement gate finds open cards on a machine that serves its inbox and on one that joined another', async (t) => {
  const { url, asked } = await inbox(t, () => ({ body: { results: [{ card: { id: 'aaaabbbbccccdddd' }, state: 'open' }] } }));
  for (const [layout, files] of [
    ['serves', { 'server.json': JSON.stringify({ url }), 'agent-token': 'served-token\n' }],
    ['joined', { 'client.json': JSON.stringify({ url, token: 'paired-token', id: 'c1' }) }],
  ] as const) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `bellwether-inbox-${layout}-`));
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(home, name), content);
    const before = asked.length;
    const answer = await openCardsOf('claude:s', { place: cardPlace({ YOUR_ATTENTION_HOME: home }, '/nowhere') });
    assert.deepEqual(answer, { cards: [{ id: 'aaaabbbbccccdddd', state: 'open' }] }, layout);
    assert.equal(asked.length, before + 1, layout);
  }
});

test('the gate refuses while a card waits, and passes with the caller\'s word and a note', () => {
  const answer: CardAnswer = { cards: [{ id: '43f2ad814508348c', state: 'open', title: 'Ship it?' }] };
  const refusal = cardGate('feat-x', 'claude:s', answer, false);
  assert.match(refusal.refusal ?? '', /^feat-x still has 1 open card it posted: 43f2ad814508348c \(open "Ship it\?"\)\. Closing it now leaves the person's answer with no session to reach/);
  assert.match(refusal.refusal ?? '', /pass orphan_cards: true/);
  assert.equal(refusal.note, undefined);
  const orphaned = cardGate('feat-x', 'claude:s', answer, true);
  assert.equal(orphaned.refusal, undefined);
  assert.match(orphaned.note ?? '', /^feat-x leaves 1 open card behind, which the person should close: 43f2ad814508348c/);
  assert.deepEqual(cardGate('feat-x', 'claude:s', { cards: [] }, false), {});
  assert.match(cardGate('feat-x', 'claude:s', { unknown: 'the inbox at http://x answered 500' }, false).note ?? '', /feat-x's cards were not checked: the inbox at http:\/\/x answered 500/);
});

test('a card is listed by its state, its id, and the title only when the inbox sends one', () => {
  assert.equal(describedCard({ id: 'abc', state: 'open', title: 'Ship it' }), 'abc (open "Ship it")');
  assert.equal(describedCard({ id: 'abc', state: 'answered' }), 'abc (answered)');
});

test('the agent id a card names is the harness and the session, as ancestry takes it', () => {
  assert.equal(cardAgent('claude', 'session-1'), 'claude:session-1');
  assert.equal(cardAgent('claude-code', 'session-1'), 'claude:session-1');
  assert.equal(cardAgent('pi', '/home/x/.pi/agent/sessions/dir/2026-12-02T18-39-05-055Z_01a2380d-995b-70c0-acf5-48868400dfde.jsonl'), 'pi:01a2380d-995b-70c0-acf5-48868400dfde');
  assert.equal(cardAgent('claude', undefined), undefined);
});
