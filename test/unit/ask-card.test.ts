// Tier 1: the operator's answer on a widening card (issue #884). The daemon
// accepts an approval only for the exact card it posted: an answer line on the
// inbox stream only wakes it, and the answer comes from the card it reads back.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { answerApproves, postCard, postedCard, waitOnCard, wakesFor, type ArgCardAnswer, type ArgCardAsk } from '../../src/core/ask-card.ts';
import { fakeCardInbox, type FakeCardInbox } from '../fixtures/fake-card-inbox.ts';

const ASK: ArgCardAsk = { agent: 'bellwether:claude:sess-1', title: 'worker asks to restart with wider permissions', text: '**worker** asked.\n\nApprove or decline.' };

interface Rig {
  inbox: FakeCardInbox;
  card: string;
  wait: (options?: { commandMs?: number; until?: string }) => Promise<ArgCardAnswer>;
}

async function posted(t: TestContext): Promise<Rig> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-ask-card-'));
  const inbox = await fakeCardInbox(dir);
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await inbox.close();
  });
  const said = await postCard(ASK, { env: inbox.env });
  assert.ok('card' in said);
  const record = postedCard(said.card, ASK);
  return { inbox, card: said.card, wait: (options = {}) => waitOnCard(ASK.agent, record, { env: inbox.env, signal: controller.signal, ...options }) };
}

test('an approval on the untouched card grants', async (t) => {
  const rig = await posted(t);
  rig.inbox.answer(rig.card, 'o1');
  assert.equal((await rig.wait()).kind, 'approved');
});

test('a decline on the untouched card declines, with its comment', async (t) => {
  const rig = await posted(t);
  rig.inbox.answer(rig.card, 'o2', 'not now');
  const answer = await rig.wait();
  assert.equal(answer.kind, 'declined');
  assert.equal((answer as { comment?: string }).comment, 'not now');
});

test('a card patched after posting declines, even when the answer picks Approve', async (t) => {
  const rig = await posted(t);
  rig.inbox.card(rig.card)['text'] = 'Something else.';
  rig.inbox.card(rig.card)['version'] = 2;
  rig.inbox.answer(rig.card, 'o1');
  assert.equal((await rig.wait()).kind, 'unverified');
});

test('a card patched and patched back declines, because of its version', async (t) => {
  const rig = await posted(t);
  rig.inbox.card(rig.card)['version'] = 3;
  rig.inbox.answer(rig.card, 'o1');
  assert.equal((await rig.wait()).kind, 'unverified');
});

test('a card whose content differs at the posted version declines', async (t) => {
  for (const [field, value] of [['title', 'other'], ['text', 'other'], ['priority', 'later'], ['options', [{ id: 'o1', label: 'Approve' }, { id: 'o2', label: 'Also approve' }]]] as const) {
    await t.test(field, async (sub) => {
      const rig = await posted(sub);
      rig.inbox.card(rig.card)[field] = value;
      rig.inbox.answer(rig.card, 'o1');
      assert.equal((await rig.wait()).kind, 'unverified');
    });
  }
});

test('a card that carries anything the daemon did not set declines', async (t) => {
  for (const field of ['body', 'html', 'recommendation', 'status', 'tags', 'attachments', 'approvals', 'questions', 'multiple', 'screen', 'closed']) {
    await t.test(field, async (sub) => {
      const rig = await posted(sub);
      rig.inbox.card(rig.card)[field] = 'added';
      rig.inbox.answer(rig.card, 'o1');
      assert.equal((await rig.wait()).kind, 'unverified');
    });
  }
});

test('the answer comes from the card read back, never from the event', async (t) => {
  const rig = await posted(t);
  rig.inbox.answer(rig.card, 'o2');
  // The stream replays that line first; this one claims an approval.
  rig.inbox.wake({ type: 'answer', card: rig.inbox.card(rig.card), answer: { values: { choice: 'o1' }, comment: '' } });
  assert.equal((await rig.wait()).kind, 'declined');
});

test('a forged or replayed event alone grants nothing', async (t) => {
  const rig = await posted(t);
  rig.inbox.wake({ type: 'answer', card: rig.inbox.card(rig.card), answer: { values: { choice: 'o1' }, comment: '' } });
  assert.equal((await rig.wait()).kind, 'unverified');
});

test('a failed, unreadable or timed-out read-back declines', async (t) => {
  for (const how of ['status', 'garbage', 'hang'] as const) {
    await t.test(how, async (sub) => {
      const rig = await posted(sub);
      rig.inbox.answer(rig.card, 'o1');
      rig.inbox.breakReads(how);
      assert.equal((await rig.wait({ commandMs: 500 })).kind, 'unverified');
    });
  }
});

test('a record with no version or hash, as an earlier daemon wrote, grants nothing', async (t) => {
  const rig = await posted(t);
  rig.inbox.answer(rig.card, 'o1');
  const answer = await waitOnCard(ASK.agent, { card: rig.card } as never, { env: rig.inbox.env });
  assert.equal(answer.kind, 'unverified');
});

test('only an answer line for this card wakes the wait, and only the Approve option approves', () => {
  assert.equal(wakesFor(JSON.stringify({ type: 'answer', card: { id: 'c1' } }), 'c1'), true);
  for (const line of [JSON.stringify({ type: 'closed', card: { id: 'c1' } }), JSON.stringify({ type: 'answer', card: { id: 'c2' } }), JSON.stringify({ type: 'answer' }), '[]', 'not json', '']) assert.equal(wakesFor(line, 'c1'), false, line);
  assert.equal(answerApproves('Approve'), true);
  assert.equal(answerApproves(['o1']), true);
  assert.equal(answerApproves(['o1', 'o2']), false);
  assert.equal(answerApproves('something else'), false);
});
