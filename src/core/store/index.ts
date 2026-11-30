// Opening a home's store: which backend it runs, and the one instance this
// process talks to. `store.json` beside the state decides, `BELLWETHER_STORE`
// overrides it for a test or a drill, and a home that records neither runs the
// files, which is what every home does today.
//
// A backend never converts another backend's state on start. A daemon that
// meets a backend it lacks, or an interface version it does not know, exits
// before it writes anything, and its error names the selection, this release,
// and the release that serves it.
import fs from 'node:fs';
import { BELLWETHER_VERSION } from '../version.ts';
import { bellwetherHome, storeSelectionPath } from '../paths.ts';
import { FILES_SELECTION, KNOWN_BACKENDS, STORE_INTERFACE, type Store, type StoreSelection } from './interface.ts';
import { FilesStore } from './files/store.ts';

/** The selection a home names, or this release's default when it names none. */
export function readSelection(home = bellwetherHome()): StoreSelection {
  const named = process.env['BELLWETHER_STORE'];
  const file = storeSelectionPath(home);
  const recorded = readRecorded(file, home);
  if (named) {
    const format = KNOWN_BACKENDS.get(named);
    if (format === undefined) throw new StoreRefused(`the environment selects the ${JSON.stringify(named)} backend for ${home}, and this release ${BELLWETHER_VERSION} serves only ${listBackends()}. A release that serves it, or \`bellwether store migrate\`, moves this home.`);
    return { interface: recorded?.interface ?? STORE_INTERFACE, backend: named, format };
  }
  if (!recorded) return FILES_SELECTION;
  if (recorded.interface !== STORE_INTERFACE) throw new StoreRefused(`${file} names interface ${recorded.interface} and this release ${BELLWETHER_VERSION} speaks interface ${STORE_INTERFACE}. It serves ${listBackends()}. A release that speaks that interface, or \`bellwether store migrate\`, moves this home.`);
  const format = KNOWN_BACKENDS.get(recorded.backend);
  if (format === undefined) throw new StoreRefused(`${file} selects the ${JSON.stringify(recorded.backend)} backend, and this release ${BELLWETHER_VERSION} serves only ${listBackends()}. A release that serves it, or \`bellwether store migrate\`, moves this home.`);
  return { interface: STORE_INTERFACE, backend: recorded.backend, format };
}

/** A selection this release cannot serve, raised before anything is written. */
export class StoreRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreRefused';
  }
}

function readRecorded(file: string, home: string): StoreSelection | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StoreRefused(`${file} does not hold JSON, so the backend of ${home} is not known. This release serves ${listBackends()}; a person who wrote that file by hand can name one of them.`);
  }
  const record = parsed as Partial<StoreSelection>;
  if (typeof record.backend !== 'string' || typeof record.interface !== 'number') throw new StoreRefused(`${file} names no interface and backend, so the backend of ${home} is not known. This release serves ${listBackends()}.`);
  return { interface: record.interface, backend: record.backend, format: typeof record.format === 'number' ? record.format : KNOWN_BACKENDS.get(record.backend) ?? 0 };
}

/** The backends this release serves, for an error or a `doctor` line. */
export function listBackends(): string {
  return [...KNOWN_BACKENDS.keys()].map((name) => `the ${name} backend`).join(', ');
}

/** The stores this process has opened, one per home, so a test that moves its home moves its store. */
const opened = new Map<string, Store>();

/** Open the backend a home selects, or the one a caller names, and make it the store this process talks to there. */
export function openStore(home = bellwetherHome(), selection = readSelection(home)): Store {
  const instance = new FilesStore({ home, selection });
  opened.set(home, instance);
  return instance;
}

/** The store for this home, opened on first use. A home keeps one instance per process. */
export function store(home = bellwetherHome()): Store {
  return opened.get(home) ?? openStore(home);
}

/** Close the store a home runs, so the next call opens it again. */
export function closeStore(home = bellwetherHome()): void {
  const instance = opened.get(home);
  if (!instance) return;
  instance.close();
  opened.delete(home);
}
