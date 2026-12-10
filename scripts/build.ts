// `npm run build`: the npm package's dist/, as bundles of its entry points
// (issue #712). scripts/bundle.ts says why an install runs bundles. The
// package's type check is `npm run typecheck`, which emits nothing.
import path from 'node:path';
import { bundleEntries } from './bundle.ts';

const root = path.resolve(import.meta.dirname, '..');
await bundleEntries(path.join(root, 'dist'));
process.stderr.write('bundled the entry points into dist\n');
