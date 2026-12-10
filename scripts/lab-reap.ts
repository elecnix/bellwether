// Remove a lab root a killed lab run left behind (issue #506): stop its herdr
// server and every harness daemon that carries the root, then remove the
// root. It refuses a directory that is not a lab root, or one whose owner
// still runs.
import fs from 'node:fs';
import path from 'node:path';
import { abandoned, LAB_OWNER_FILE, reapLab } from '../test/lab/herdr-lab.ts';

const root = process.argv[2];
if (!root) {
  console.error('usage: node scripts/lab-reap.ts <lab root>');
  process.exit(2);
}
const resolved = path.resolve(root);
if (!path.basename(resolved).startsWith('bw-lab-') || !fs.existsSync(path.join(resolved, LAB_OWNER_FILE))) {
  console.error(`${resolved} is not a lab root: a lab root is a bw-lab- directory that holds ${LAB_OWNER_FILE}. Nothing removed.`);
  process.exit(1);
}
const owner = abandoned(resolved);
if (!owner) {
  console.error(`${resolved} belongs to a lab run that still runs. Stop that run instead. Nothing removed.`);
  process.exit(1);
}
const stopped = await reapLab(resolved);
console.log(`removed ${resolved}, left by pid ${owner.pid}${stopped.length ? `, and stopped ${stopped.length} process(es): ${stopped.join('; ')}` : ''}`);
