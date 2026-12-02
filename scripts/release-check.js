// The entry `npm run release` runs. It is plain JavaScript, and it holds no
// TypeScript syntax, because a Node that cannot strip types refuses to import
// scripts/release.ts at all: the 0.1.26 release stopped there with
// `ERR_UNKNOWN_FILE_EXTENSION`, before the script's first line ran (issue #585).
//
// So the two things the script needs from the machine are checked here, before
// the release script is imported. Each refusal says that nothing was changed and
// gives the command that works. A machine that passes both starts the script,
// which repeats the checks for a caller that imports it instead.
import { homedir } from 'node:os';
import process from 'node:process';
import { findOnPath, ghRefusal, targetIn, typescriptRefusal } from './release-runtime.js';

const home = homedir();
const target = targetIn(process.argv.slice(2));
// A person asking for the usage line is not starting a release, so the checks
// wait: they describe what to install, and the usage line describes the command.
const refusals = process.argv.includes('--help') ? [] : [
  typescriptRefusal({ node: process.version, typescript: process.features.typescript, home, target }),
  ghRefusal({ gh: findOnPath('gh'), home, target }),
].filter((refusal) => refusal !== undefined);

if (refusals.length > 0) {
  for (const refusal of refusals) console.error(`release: ${refusal}`);
  process.exitCode = 1;
} else {
  const { main } = await import('./release.ts');
  process.exitCode = await main(process.argv.slice(2));
}
