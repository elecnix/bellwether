// A preload for a daemon that runs in a process of its own: it reports a
// machine with room for a resume, whatever this one is doing, because a resume
// reads the real load band (src/core/load-band.ts).
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';

const read = fs.readFileSync;
os.loadavg = () => [0, 0, 0];
os.freemem = () => os.totalmem();
fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
  if (file === '/proc/meminfo' || file === '/proc/pressure/io') throw new Error(`${file} is hidden from this case`);
  return (read as (...args: unknown[]) => unknown)(file, ...rest);
}) as typeof fs.readFileSync;
syncBuiltinESMExports();
