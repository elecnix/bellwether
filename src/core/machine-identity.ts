// A record names a machine by its hostname, and a laptop's mDNS name follows
// the lease its network gives it: MacBookPro-de-Nicolas-1848.local becomes
// MacBookPro-de-Nicolas-1656.local with no move at all (issue #309). A restart
// then refused a session for a reason that had nothing to do with the request.
//
// Each Bellwether home therefore keeps one id for the machine it lives on. A
// record that carries that id is this machine's, whatever its hostname says
// now. A record an older release wrote carries no id, and answers by its
// hostname, which is what the daemon stamps when it starts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_HOST } from './machine.ts';
import { bellwetherHome } from './paths.ts';
import type { ParentRecord } from './types.ts';

/** The id each home has answered with, so one run reads the file once. */
const known = new Map<string, string>();

/** The file that holds one home's id for its machine. */
export function machineIdPath(home = bellwetherHome()): string {
  return path.join(home, 'machine-id');
}

/**
 * This machine's stable id, as the Bellwether home records it, and made on
 * first use. A home that cannot be written answers with an id for this run
 * alone, which no record can match.
 */
export function localMachineId(home = bellwetherHome()): string {
  const cached = known.get(home);
  if (cached) return cached;
  const file = machineIdPath(home);
  try {
    const value = fs.readFileSync(file, 'utf8').trim();
    if (value) {
      known.set(home, value);
      return value;
    }
  } catch {
    // Not recorded yet.
  }
  const id = crypto.randomUUID();
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(file, `${id}\n`, { mode: 0o600, flag: 'wx' });
    known.set(home, id);
    return id;
  } catch {
    // Another process made it first, or the home refuses a write: read what is there.
    try {
      const value = fs.readFileSync(file, 'utf8').trim();
      if (value) {
        known.set(home, value);
        return value;
      }
    } catch {
      // A home that cannot be written keeps no id.
    }
    return id;
  }
}

/**
 * Whether a record belongs to this machine. A record that carries a machine id
 * answers by that id, so a hostname that followed its DHCP lease changes
 * nothing. A record an older release wrote answers by its hostname.
 */
export function sameMachine(record: Pick<ParentRecord, 'host' | 'machineId'>, here = os.hostname(), id = localMachineId()): boolean {
  if (record.machineId) return record.machineId === id;
  return record.host === LOCAL_HOST || record.host === here;
}
