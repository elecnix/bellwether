// Tier 1: a daemon's state belongs to that daemon (issue #693). Tests start
// several daemons in one process, and child ids repeat across homes, so a
// module that exports one instance holding per-child state would serve one
// home's state to another home's daemon. Such an instance is made by the
// daemon that owns it and handed to the parts that read it. This case fails on
// a module under src/ that exports an object it constructed, unless the list
// below gives the reason that instance holds nothing per child.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** An exported binding whose value the module constructs. */
const EXPORTED_INSTANCE = /^export\s+(?:const|let|var)\s+(\w+)\s*(?::\s*([^=]+?))?\s*=\s*new\s+(\w+)/;

/**
 * Exported instances that hold no per-child state, each with the reason. A
 * name added here needs a reason a reviewer can check against the class.
 */
const ALLOWED: Record<string, string> = {
  machineNames: "herdr's saved machines and their names, which are the machine's own and the same for every daemon on it",
  daemonMemoryWatch: "the resident size of each plugin's process group, keyed by its process group id, which is unique on the machine whichever daemon started it (issue #753)",
};

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

interface Instance {
  file: string;
  line: number;
  name: string;
  type: string;
}

function exportedInstances(): Instance[] {
  const found: Instance[] = [];
  for (const file of sources(path.join(ROOT, 'src'))) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((text, index) => {
      const match = EXPORTED_INSTANCE.exec(text);
      if (!match) return;
      const [, name, declared, made] = match as unknown as [string, string, string | undefined, string];
      // A binding declared read-only cannot gather state after the module loads.
      if (declared && /^\s*Readonly/.test(declared)) return;
      found.push({ file: path.relative(ROOT, file), line: index + 1, name, type: made });
    });
  }
  return found;
}

test('no module under src/ exports an instance it made, apart from the ones that hold nothing per child', () => {
  const offenders = exportedInstances().filter((instance) => !(instance.name in ALLOWED));
  assert.deepEqual(
    offenders.map((instance) => `${instance.file}:${instance.line} exports ${instance.name}, a new ${instance.type}`),
    [],
    'Make the instance a member of the daemon that owns it, as startDaemon does with the ActivityBook, and pass it to the parts that read it.',
  );
});

test('every allowed instance still exists, so the list never outlives its reason', () => {
  const names = new Set(exportedInstances().map((instance) => instance.name));
  assert.deepEqual(Object.keys(ALLOWED).filter((name) => !names.has(name)), []);
});
