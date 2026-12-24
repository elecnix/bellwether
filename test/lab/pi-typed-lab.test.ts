// Tier 3: what a real pi does with a line herdr types into its pane (issue
// #927). herdr types into pi only when its Bellwether extension is not
// connected, so the pi here loads none. A `!` line at pi's prompt runs in its
// shell, and `/probecmd` expands the prompt template of that name. A start's
// brief takes the same typed path then. The model is the scripted endpoint, so
// no account is spent. It skips without herdr, without a recent pi, and on a
// machine whose network is not sealed (typed-lab.ts gives the command), so CI
// stays green.
import path from 'node:path';
import test from 'node:test';
import { PI_LAB_FLOOR } from './harness-probe.ts';
import { hasHerdr } from './herdr-lab.ts';
import { assertTypedAsText, PROBE_MARKER, startHarness, typedHarness, typedLab, type TypedLab } from './typed-lab.ts';

const pi = await typedHarness('pi', PI_LAB_FLOOR, 'the oldest pi the lab\'s extension is written against');
const skip = !(await hasHerdr()) ? 'herdr is not on PATH' : pi.skip;

async function piPane(it: TypedLab, binary: string): Promise<string> {
  const models = it.write('pi-agent/models.json', JSON.stringify({ providers: { 'example-lab': { baseUrl: `${it.models.url}/v1`, api: 'openai-completions', apiKey: 'test-key-from-the-lab', models: [{ id: 'example-model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
  it.write('pi-agent/settings.json', JSON.stringify({ defaultProvider: 'example-lab', defaultModel: 'example-model' }));
  it.write('pi-agent/prompts/probecmd.md', PROBE_MARKER);
  return startHarness(it, { PI_CODING_AGENT_DIR: path.dirname(models), PI_OFFLINE: '1' }, [binary, '--approve']);
}

for (const brief of [false, true]) {
  test(`a ${brief ? 'brief' : 'message'} herdr types into pi reaches the model whole, whatever it starts with, and runs nothing`, { skip, timeout: 300_000 }, async (t) => {
    if (pi.skip !== false) return;
    const it = await typedLab(t);
    await assertTypedAsText({ it, pane: await piPane(it, pi.binary), kind: 'pi', brief });
  });
}
