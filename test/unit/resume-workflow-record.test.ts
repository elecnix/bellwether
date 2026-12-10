// Tier 1: `bellwether resume` on a workflow's record. The record is found,
// and the refusal says that a workflow holds it and that workflow_list shows
// it, rather than that no record names the target.
import assert from 'node:assert/strict';
import test from 'node:test';
import { NotASession } from '../../src/core/holder.ts';
import { resumeSession } from '../../src/core/session-resume.ts';
import { store } from '../../src/core/store/index.ts';
import { ensureHolder, startWorkflow } from '../../src/core/workflows.ts';
import type { HerdrClient } from '../../src/core/herdr-client.ts';

test("resume finds a workflow's record and refuses it as a workflow's, naming workflow_list", async () => {
  const record = startWorkflow(store(), { ownerId: `resume-owner-${process.pid}`, script: 'return 1;', cwd: '/work', budget: { maxSteps: 1, maxConcurrent: 1 }, host: 'local', ownerDepth: 0 });
  const holder = ensureHolder(store(), record, 'local', 0);
  const untouched = new Proxy({}, { get: () => { throw new Error('resume reached herdr for a workflow record'); } }) as HerdrClient;
  await assert.rejects(resumeSession(untouched, holder.id), (error: Error) => error instanceof NotASession && error.message.includes(record.id) && /workflow_list/.test(error.message));
});
