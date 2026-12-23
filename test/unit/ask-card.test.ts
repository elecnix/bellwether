// Tier 1: the operator's answer on a widening card (issue #884). The daemon
// accepts an approval only for the exact card it posted: an answer line on the
// inbox stream only wakes it, and the answer comes from the card it reads back.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { answerApproves, postCard, postedCard, waitOnCard, wakesFor, wideningText, wideningTitle, type ArgCardAnswer, type ArgCardAsk } from '../../src/core/ask-card.ts';
import { fakeCardInbox, type FakeCardInbox } from '../fixtures/fake-card-inbox.ts';

const ASK: ArgCardAsk = { agent: 'bellwether:claude:sess-1', title: 'worker asks to restart with wider permissions', text: '**worker** asked.\n\nApprove or decline.' };

interface Rig {
  inbox: FakeCardInbox;
  card: string;
  wait: (options?: { commandMs?: number; until?: string; rereadMs?: number }) => Promise<ArgCardAnswer>;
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
  for (const [field, value] of [['agent', 'bellwether:claude:other'], ['kind', 'system'], ['title', 'other'], ['text', 'other'], ['priority', 'later'], ['deliver', 'none'], ['from', 'someone'], ['recommendation', 'Approve it.'], ['options', [{ id: 'o1', label: 'Approve' }, { id: 'o2', label: 'Also approve' }]]] as const) {
    await t.test(field, async (sub) => {
      const rig = await posted(sub);
      rig.inbox.card(rig.card)[field] = value;
      rig.inbox.answer(rig.card, 'o1');
      assert.equal((await rig.wait()).kind, 'unverified');
    });
  }
});

test('what the inbox or its owner sets leaves an approval standing', async (t) => {
  const cases: Record<string, Record<string, unknown>> = {
    'default tags': { tags: { topic: 'agent-permissions', team: 'example' }, tagFrom: { team: 'example-client' } },
    'a triage pass': { triage: { state: 'passed', at: 1 }, pushback: [{ id: 'p1', kind: 'advice', reason: 'fine' }] },
    'the post command and the inbox': { origin: { harness: 'cli', host: 'example' }, series: 'example-job', createdAt: 1, updatedAt: 2, replies: [], followedBy: 'c9', archivedAt: 3, returnNotices: [], reassignedFrom: [] },
    'what a read adds': { localFiles: true, publicKey: 'example', bodyFallback: { body: '', faults: [] } },
    'a field that is null': { somethingNew: null },
  };
  for (const [name, fields] of Object.entries(cases)) {
    await t.test(name, async (sub) => {
      const rig = await posted(sub);
      Object.assign(rig.inbox.card(rig.card), fields);
      rig.inbox.answer(rig.card, 'o1');
      assert.equal((await rig.wait()).kind, 'approved');
    });
  }
});

test('a card that carries what only a poster sets declines', async (t) => {
  for (const field of ['body', 'html', 'status', 'attachments', 'approvals', 'questions', 'multiple', 'screen', 'closed', 'dialog', 'rating', 'expiresAt', 'pullRequests', 'follows', 'images', 'secrets', 'template', 'widgets']) {
    await t.test(field, async (sub) => {
      const rig = await posted(sub);
      rig.inbox.card(rig.card)[field] = 'added';
      rig.inbox.answer(rig.card, 'o1');
      const answer = await rig.wait();
      assert.equal(answer.kind, 'unverified');
      assert.match((answer as { why: string }).why, new RegExp(`carries ${field}, which was not posted`));
    });
  }
});

test('a card with a field Bellwether does not know declines and names it', async (t) => {
  const rig = await posted(t);
  rig.inbox.card(rig.card)['somethingNew'] = false;
  rig.inbox.answer(rig.card, 'o1');
  const answer = await rig.wait();
  assert.equal(answer.kind, 'unverified');
  assert.match((answer as { why: string }).why, /somethingNew, which Bellwether does not recognise/);
});

test('the answer as a 0.2.15 inbox stores it after a click on its page grants or declines', async (t) => {
  // Recorded from `GET /v1/cards/<id>` with the daemon's token: the inbox stores the bare option id.
  for (const [choice, kind] of [['o1', 'approved'], ['o2', 'declined']] as const) {
    await t.test(choice, async (sub) => {
      const rig = await posted(sub);
      rig.inbox.answer(rig.card, choice);
      rig.inbox.stored(rig.card, { card: rig.card, version: 1, values: { choice }, comment: '', delivery: 'default', savedAt: 1, deliveredAt: 2, readAt: null, forcedAt: null, previous: [], deliveredTo: ['example-connection'] });
      assert.equal((await rig.wait()).kind, kind);
    });
  }
});

test('the card goes out recommending a decline, and one that recommends the approval declines', async (t) => {
  const rig = await posted(t);
  const card = rig.inbox.card(rig.card);
  assert.equal(card['recommendation'], "Decline: this request came from the agent's own session, not from you. Approve only if you asked it for wider permissions.");
  const options = card['options'] as { label: string; recommended?: boolean }[];
  assert.deepEqual(options.filter((option) => option.recommended).map((option) => option.label), ['Decline']);
  card['options'] = options.map(({ recommended: _, ...option }) => (option.label === 'Approve' ? { ...option, recommended: true } : option));
  rig.inbox.answer(rig.card, 'o1');
  assert.equal((await rig.wait()).kind, 'unverified');
});

test('a card that triage returns declines at once, with its reason, and the notice is acknowledged', async (t) => {
  const rig = await posted(t);
  const waiting = rig.wait();
  rig.inbox.sendBack(rig.card, 'Say what happens today.');
  assert.deepEqual(await waiting, { kind: 'withdrawn', card: rig.card, returned: true, reason: 'Say what happens today.' });
  assert.deepEqual(rig.inbox.noticed, [`${rig.card}@5`]);
});

test('a card closed without an answer declines, though no event says so', async (t) => {
  const rig = await posted(t);
  const waiting = rig.wait({ rereadMs: 50 });
  rig.inbox.dismiss(rig.card);
  assert.deepEqual(await waiting, { kind: 'withdrawn', card: rig.card, returned: false });
});

test('a sealed inbox that is locked opens with the key of its pairing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-ask-card-'));
  const inbox = await fakeCardInbox(dir);
  t.after(() => inbox.close());
  fs.writeFileSync(path.join(dir, 'client.json'), JSON.stringify({ url: inbox.url, token: inbox.token, key: 'example-key' }));
  const env: NodeJS.ProcessEnv = { ...inbox.env, YOUR_ATTENTION_HOME: dir };
  delete env['YOUR_ATTENTION_URL'];
  delete env['YOUR_ATTENTION_TOKEN'];
  inbox.seal('example-key');
  const said = await postCard(ASK, { env });
  assert.ok('card' in said, JSON.stringify(said));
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
  for (const type of ['answer', 'returned']) assert.equal(wakesFor(JSON.stringify({ type, card: { id: 'c1' } }), 'c1'), true, type);
  for (const line of [JSON.stringify({ type: 'closed', card: { id: 'c1' } }), JSON.stringify({ type: 'answer', card: { id: 'c2' } }), JSON.stringify({ type: 'answer' }), '[]', 'not json', '']) assert.equal(wakesFor(line, 'c1'), false, line);
  assert.equal(answerApproves('Approve'), true);
  assert.equal(answerApproves(['o1']), true);
  assert.equal(answerApproves(['o1', 'o2']), false);
  assert.equal(answerApproves('something else'), false);
  // The page names a box `id:label`: both halves must be the posted Approve option's.
  assert.equal(answerApproves('o1:Approve'), true);
  assert.equal(answerApproves(['o1:Approve']), true);
  for (const pick of ['o2:Approve', 'o1:Decline', 'o1:approve', 'o1:', ':Approve', 'o1:Approve:x', 'o2:Decline']) assert.equal(answerApproves(pick), false, pick);
});

test('the card goes out tagged with its topic, and a read-back without that tag declines', async (t) => {
  for (const [name, tags] of [['removed', undefined], ['changed', { topic: 'other' }], ['another tag only', { team: 'example' }]] as const) {
    await t.test(name, async (sub) => {
      const rig = await posted(sub);
      assert.deepEqual(rig.inbox.card(rig.card)['tags'], { topic: 'agent-permissions' });
      rig.inbox.card(rig.card)['tags'] = tags;
      rig.inbox.answer(rig.card, 'o1');
      assert.equal((await rig.wait()).kind, 'unverified');
    });
  }
});

const TEXT = (paneId?: string): string => wideningText('worker', ['--add-dir', '/srv/example'], ['--resume', 'sess-1'], ['--add-dir /srv/example'], paneId ? { paneId } : {});

test('the text links the asking agent to its pane when the pane is known', () => {
  assert.ok(TEXT('w1:p3').split('\n')[0]?.includes('[worker](https://herdr.invalid/v1/pane/w1:p3)'));
  assert.doesNotMatch(TEXT(), /herdr\.invalid|\]\(/);
  assert.ok(TEXT().split('\n')[0]?.includes('**worker**'));
});

test('the first paragraph holds no path and no number, and Bellwether is explained where it is named', () => {
  for (const text of [TEXT(), TEXT('w1:p3')]) {
    const first = (text.split('\n\n')[0] ?? '').replace(/\]\([^)]*\)/g, ']');
    assert.doesNotMatch(first, /[\d/]/);
    assert.match(text, /Bellwether, which supervises the coding agents on this machine,/);
    assert.equal(text.match(/Bellwether/g)?.length, 1);
  }
});

test('the recommendation in the text gives the observed fact and names Decline', () => {
  assert.match(TEXT(), /recommends \*\*Decline\*\*: this request came from the agent's own session, not from you\./);
});

test('a name that reads as an issue number stays out of the title and the first paragraph, and is given below', () => {
  for (const name of ['bug-1204', 'fix-#871', 'fix #12', '#7', 'pr-200-review']) {
    const title = wideningTitle(name, 'claude');
    assert.match(title, /^A Claude Code session must ask you/, name);
    const text = wideningText(name, ['--verbose'], [], ['--verbose'], { paneId: 'w1:p3', kind: 'claude' });
    const [first = '', ...rest] = text.split('\n\n');
    assert.ok(!first.includes(name), name);
    assert.match(first, /\[a Claude Code session\]\(https:\/\/herdr\.invalid\/v1\/pane\/w1:p3\)/);
    assert.ok(rest.join('\n').includes(`Its name is \`${name}\`, in [this pane](https://herdr.invalid/v1/pane/w1:p3).`), name);
  }
});

test('a name with no # and no three digits in a row is used as it is', () => {
  for (const name of ['worker', 'bw-card-clear', 'cc-azure-panda-81']) {
    assert.ok(wideningTitle(name, 'claude').startsWith(`${name} must ask you`), name);
    const text = wideningText(name, ['--verbose'], [], ['--verbose'], { kind: 'claude' });
    assert.ok(text.split('\n')[0]?.includes(`the agent **${name}**`), name);
    assert.doesNotMatch(text, /Its name is/);
  }
  assert.match(wideningTitle('bug-1204', 'pi'), /^A pi session must ask you/);
});
