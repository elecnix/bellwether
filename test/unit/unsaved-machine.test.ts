// Tier 1: the line doctor prints for a relay to a machine this machine's herdr
// has no saved profile for (issue #850). The relay retries such a link every
// minute for as long as a record keeps it open, and a retry never fixes it, so
// doctor warns and lists each record that keeps it, with the files to remove.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { pickMachine, unsavedMachine } from '../../src/core/machine.ts';
import { describeUnsavedMachine } from '../../src/core/unsaved-machine.ts';
import type { ChildRecord, ParentRecord, RelayHostState } from '../../src/core/types.ts';

const home = path.join('/scratch', '.bellwether');

function refusal(selector: string): string {
  try {
    pickMachine([{ id: 'm-1', label: 'build-box', target: 'build-box', session: 'default', enabled: true }], selector);
  } catch (error) {
    return `machine ${selector} could not be resolved: ${(error as Error).message}`;
  }
  throw new Error('pickMachine accepted a machine it does not have');
}

const state: RelayHostState = { host: 'child-box', status: 'reconnecting', since: '2026-12-14T16:37:00.000Z', attempts: 1833, children: ['bfa4fce60db2ee06'], lastError: refusal('child-box') };

function child(fields: Partial<ChildRecord>): ChildRecord {
  return { id: 'bfa4fce60db2ee06', name: 'far-step', kind: 'pi', paneId: 'w1:p1', tabId: 'w1:t1', host: 'child-box', origin: 'spawn', startedAt: '2026-12-14T16:36:00.000Z', lastStatus: 'working', statusChangedAt: '2026-12-14T16:36:00.000Z', depth: 1, ...fields } as ChildRecord;
}

const holder = { id: 'workflow-wf_0f20443dd021', holder: 'workflow', workflowId: 'wf_0f20443dd021', host: 'local', children: [child({})] } as unknown as ParentRecord;
const session = { id: 'pi-someone', harness: 'pi', session: 'someone', host: 'local', children: [child({ id: 'c-other', host: 'other-box' })] } as unknown as ParentRecord;

test("the relay's refusal names the machine herdr has no saved profile for, and nothing else does", () => {
  assert.equal(unsavedMachine(refusal('child-box')), 'child-box');
  assert.equal(unsavedMachine(refusal('box.lan')), 'box.lan');
  assert.equal(unsavedMachine('ssh child-box bellwether relay-bridge exited with 255: Connection refused'), undefined);
});

test('doctor warns on a relay to an unsaved machine and lists the workflow record that holds it, with its files', () => {
  const line = describeUnsavedMachine(state, [holder, session], home);
  assert.ok(line);
  assert.match(line, /^relay child-box: herdr on this machine has no saved machine child-box/);
  assert.match(line, /1833 attempt\(s\) since 2026-12-14T16:37:00\.000Z/);
  assert.match(line, /child far-step \(bfa4fce60db2ee06\) of workflow-wf_0f20443dd021/);
  assert.ok(line.includes(path.join(home, 'parents', 'workflow-wf_0f20443dd021.json')), line);
  assert.ok(line.includes(path.join(home, 'workflows', 'wf_0f20443dd021')), line);
  assert.match(line, /herdr machine add|save the machine/i);
  assert.doesNotMatch(line, /c-other|pi-someone/, 'a record for another machine is left out');
});

test('a relay that failed for another reason gets no such line', () => {
  assert.equal(describeUnsavedMachine({ ...state, lastError: 'ssh child-box bellwether relay-bridge exited with 255: Connection refused' }, [holder], home), undefined);
  assert.equal(describeUnsavedMachine({ ...state, lastError: undefined }, [holder], home), undefined);
});

test("a session's record is named with its own file and no workflow directory", () => {
  const mine = { ...session, children: [child({ id: 'c-mine', name: 'mine' })] } as unknown as ParentRecord;
  const line = describeUnsavedMachine(state, [mine], home) ?? '';
  assert.match(line, /child mine \(c-mine\) of pi-someone/);
  assert.ok(line.includes(path.join(home, 'parents', 'pi-someone.json')), line);
  assert.doesNotMatch(line, /workflows/);
});
