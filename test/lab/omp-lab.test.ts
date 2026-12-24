// Tier 3: what a real omp does with a line herdr types into its pane (issue
// #927). herdr types into omp only when its Bellwether extension is not
// connected, so the omp here loads none. herdr detects omp through its own
// integration, installed in the lab's home. A start's brief takes that typed
// path, and agent_send does not yet (issue #964). The model is the scripted
// endpoint, so no account is spent. It skips without herdr, without omp on PATH,
// and on a machine whose network is not sealed (typed-lab.ts gives the
// command), so CI stays green.
import { execFile } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { hasHerdr, herdrBinary, labEnvironment } from './herdr-lab.ts';
import { assertSendRefused, assertTypedAsText, PROBE_MARKER, labHome, startHarness, typedHarness, typedLab, type TypedLab } from './typed-lab.ts';

const run = promisify(execFile);
const omp = await typedHarness('omp', '19.0.0', 'the omp the case was written against');
const skip = !(await hasHerdr()) ? 'herdr is not on PATH' : omp.skip;

async function ompPane(it: TypedLab, binary: string): Promise<string> {
  const models = it.write('.omp/agent/models.yml', JSON.stringify({ providers: { 'example-lab': { baseUrl: `${it.models.url}/v1`, api: 'openai-completions', apiKey: 'test-key-from-the-lab', models: [{ id: 'example-model' }] } } }));
  it.write('work/.omp/commands/probecmd.md', PROBE_MARKER);
  // herdr installs into omp's default directory under the lab's home. It refuses
  // while PI_CODING_AGENT_DIR names one, which pi would share.
  const { PI_CODING_AGENT_DIR: _pi, ...base } = labEnvironment(it.lab.root);
  await run(herdrBinary(), ['--session', it.lab.session, 'integration', 'install', 'omp'], { env: { ...base, ...labHome(it.lab.root) }, timeout: 30_000 });
  const env = { PI_CODING_AGENT_DIR: path.dirname(models), OMP_SKIP_SETUP: '1' };
  // herdr reports omp idle before omp takes an Enter, so the case waits for its input line.
  return startHarness(it, env, [binary, '--model', 'example-lab/example-model'], '╰─');
}

// Bellwether cannot read omp's input box yet, so agent_send types no message
// into an omp pane (https://github.com/elecnix/bellwether/issues/964). The fix
// for it replaces this case with the message hazards, as the pi file has them.
test('agent_send types nothing into omp today, because Bellwether cannot read its input box (issue #964)', { skip, timeout: 300_000 }, async (t) => {
  if (omp.skip !== false) return;
  const it = await typedLab(t);
  await assertSendRefused(it, await ompPane(it, omp.binary), 'omp');
});

test('a brief herdr types into omp reaches the model whole, whatever it starts with, and runs nothing', { skip, timeout: 300_000 }, async (t) => {
  if (omp.skip !== false) return;
  const it = await typedLab(t);
  // omp adds one space after a line it takes as a paste. The header and the text before it are whole.
  await assertTypedAsText({ it, pane: await ompPane(it, omp.binary), kind: 'omp', brief: true, unwrap: (block) => block.replace(/ $/, '') });
});
