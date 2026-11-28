// Tier 1: a report that waits in this machine's relay outbox rides a link the
// machine already holds, when the parent's daemon never dials in because its
// record marks the child exited (issue #310). The queue and the links are
// fakes, so each answer can be picked: taken, refused for good, or about a
// parent this machine does not hold.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ForwardEntry } from '../../src/core/relay-records.ts';
import { forwardWaiting, type ForwardLink } from '../../src/daemon/relay.ts';
import type { RelayForwardAnswer, RelayReport } from '../../src/daemon/protocol.ts';

function entry(childId: string, parentId = 'parent-far', receipt = `rp-${childId}`): ForwardEntry {
  return { receipt, childId, parentId, status: 'progress', text: `from ${childId}`, at: '2026-11-28T16:04:54.000Z' };
}

function queueOf(...entries: ForwardEntry[]): { waiting(): ForwardEntry[]; connected(parentId: string): boolean; ack(receipt: string, refused?: string, answer?: string): void; acks: { receipt: string; refused?: string; answer?: string }[]; subscribed: Set<string> } {
  const kept = [...entries];
  const acks: { receipt: string; refused?: string; answer?: string }[] = [];
  const subscribed = new Set<string>();
  return {
    waiting: () => [...kept],
    connected: (parentId) => subscribed.has(parentId),
    ack(receipt, refused, answer) {
      acks.push({ receipt, ...(refused ? { refused } : {}), ...(answer ? { answer } : {}) });
      const index = kept.findIndex((candidate) => candidate.receipt === receipt);
      if (index >= 0) kept.splice(index, 1);
    },
    acks,
    subscribed,
  };
}

function linksOf(hosts: { host: string; answer?: RelayForwardAnswer | Error }[]): ForwardLink & { sent: { host: string; report: RelayReport }[] } {
  const sent: { host: string; report: RelayReport }[] = [];
  return {
    sent,
    connectedHosts: () => hosts.filter((host) => !(host.answer instanceof Error) || hosts.includes(host)).map((host) => host.host),
    async forward(host, report) {
      sent.push({ host, report });
      const found = hosts.find((candidate) => candidate.host === host);
      if (found?.answer instanceof Error) throw found.answer;
      return found?.answer ?? { unknown: true };
    },
  };
}

test('a waiting report goes over a link this machine holds, and leaves the outbox once that daemon takes it', async () => {
  const queue = queueOf(entry('c-one'));
  const links = linksOf([{ host: 'parent-box', answer: { accepted: true } }]);
  assert.equal(await forwardWaiting(queue, links), 1);
  assert.deepEqual(links.sent.map(({ host, report }) => [host, report.receipt, report.childId]), [['parent-box', 'rp-c-one', 'c-one']]);
  assert.deepEqual(queue.acks, [{ receipt: 'rp-c-one' }]);
  assert.deepEqual(queue.waiting(), []);
});

test('a report a parent daemon already collects is never handed over as well, and a collected report never goes twice', async () => {
  const queue = queueOf(entry('c-subscribed'), entry('c-waiting'));
  queue.subscribed.add('parent-far');
  const links = linksOf([{ host: 'parent-box', answer: { accepted: true } }]);
  assert.equal(await forwardWaiting(queue, links), 0, 'no link carries an entry that a subscriber collects');
  assert.deepEqual(links.sent, []);
  // The same entry again, after a first accepted hand-over, has left the queue.
  const second = queueOf(entry('c-once'));
  const accepting = linksOf([{ host: 'parent-box', answer: { accepted: true } }]);
  assert.equal(await forwardWaiting(second, accepting), 1);
  assert.equal(await forwardWaiting(second, accepting), 0, 'the collected report does not go out a second time');
  assert.equal(accepting.sent.length, 1);
});

test('a link that holds no such parent is passed over, and the next link the machine reaches takes the report', async () => {
  const queue = queueOf(entry('c-two'));
  const links = linksOf([
    { host: 'other-box', answer: { unknown: true } },
    { host: 'parent-box', answer: { accepted: true } },
  ]);
  assert.equal(await forwardWaiting(queue, links), 1);
  assert.deepEqual(links.sent.map(({ host }) => host), ['other-box', 'parent-box']);
  assert.deepEqual(queue.acks, [{ receipt: 'rp-c-two' }]);
});

test('a refusal keeps the entry, marked refused, and the child is told', async () => {
  const queue = queueOf(entry('c-three'));
  const links = linksOf([{ host: 'parent-box', answer: { refused: 'this machine holds no parent parent-far with child c-three' } }]);
  assert.equal(await forwardWaiting(queue, links), 0);
  assert.deepEqual(queue.acks, [{ receipt: 'rp-c-three', refused: 'this machine holds no parent parent-far with child c-three' }]);
});

test('a machine with no link sends nothing, and keeps every report', async () => {
  const queue = queueOf(entry('c-four'));
  const links = linksOf([]);
  assert.equal(await forwardWaiting(queue, links), 0);
  assert.deepEqual(links.sent, []);
  assert.deepEqual(queue.waiting().map((candidate) => candidate.receipt), ['rp-c-four']);
});

test('a link that fails mid-answer leaves the report waiting for the next connection', async () => {
  const queue = queueOf(entry('c-five'));
  const links = linksOf([{ host: 'parent-box', answer: new Error('machine parent-box did not answer a forwarded report within 10000 ms') }]);
  const logs: string[] = [];
  assert.equal(await forwardWaiting(queue, links, (line) => logs.push(line)), 0);
  assert.deepEqual(queue.waiting().map((candidate) => candidate.receipt), ['rp-c-five']);
  assert.match(logs[0] ?? '', /could not hand report rp-c-five from child c-five to a machine this daemon reaches: machine parent-box did not answer/);
});
