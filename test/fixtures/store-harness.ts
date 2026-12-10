// The homes the storage conformance suite runs against. Each case gets a home
// of its own under a temporary root, and every store in a case opens on it, so
// nothing here reads or writes the live home.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StoreHarness } from '../../src/core/store/conformance.ts';
import { crashingIo, systemIo, type FileIo } from '../../src/core/store/files/io.ts';
import { FilesStore } from '../../src/core/store/files/store.ts';
import type { Store, StoreSelection } from '../../src/core/store/interface.ts';
import type { ParentRecord } from '../../src/core/types.ts';

const SELECTION: StoreSelection = { interface: 1, backend: 'files', format: 1 };

/** The hook a torn write calls halfway, which `duringWrite` arms for one call. */
export interface Paused {
  halfway?: () => void;
}

type MakeStore = (home: string, selection: StoreSelection, io: FileIo) => Store;

/**
 * A harness over backend 1. A test names a fault to build every store through
 * it, or another `make`, which is how the suite is run against a backend that
 * breaks one promise.
 */
export class FilesHarness implements StoreHarness {
  private home = '';
  private readonly homes: string[] = [];
  private readonly paused: Paused = {};
  private readonly options: { fault?: (io: FileIo, paused: Paused) => FileIo; make?: MakeStore; selection?: StoreSelection };

  constructor(options: { fault?: (io: FileIo, paused: Paused) => FileIo; make?: MakeStore; selection?: StoreSelection } = {}) {
    this.options = options;
  }

  fresh(): Store {
    this.home = fs.mkdtempSync(path.join(os.tmpdir(), 'bellwether-store-'));
    this.homes.push(this.home);
    return this.open(this.base());
  }

  second(): Store {
    return this.open(this.base());
  }

  reopen(): Store {
    return this.open(this.base());
  }

  crashing(at: number, options: { tear?: boolean } = {}): Store {
    // The fault goes under the crash, so the case stops the backend it is
    // testing rather than the filesystem below it.
    return this.open(crashingIo(this.base(), at, options));
  }

  duringWrite(read: () => void): void {
    this.paused.halfway = read;
  }

  cleanup(): void {
    for (const home of this.homes) fs.rmSync(home, { recursive: true, force: true });
  }

  private base(): FileIo {
    return this.options.fault ? this.options.fault(systemIo(), this.paused) : systemIo();
  }

  private open(io: FileIo): Store {
    const selection = this.options.selection ?? SELECTION;
    const make = this.options.make ?? ((home, chosen, given) => new FilesStore({ home, selection: chosen, io: given }));
    return make(this.home, selection, io);
  }
}

/**
 * A backend that writes a record in place, so a reader that opens it during the
 * write meets half of it. Nothing else about it differs from backend 1.
 */
export function tornWrite(io: FileIo, paused: Paused): FileIo {
  return {
    ...io,
    writeAtomic(file, text, options) {
      fs.mkdirSync(path.dirname(file), { recursive: true, ...(options?.dirMode === undefined ? {} : { mode: options.dirMode }) });
      fs.writeFileSync(file, text.slice(0, Math.floor(text.length / 2)), options?.mode === undefined ? undefined : { mode: options.mode });
      const halfway = paused.halfway;
      paused.halfway = undefined;
      halfway?.();
      fs.writeFileSync(file, text);
    },
  };
}

/** A backend that appends where the file ends, so a line a crash left unfinished takes the next one with it (issue #485). */
export function joiningAppend(io: FileIo): FileIo {
  return {
    ...io,
    append(file, text) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, text);
    },
  };
}

/** A backend that changes a record from the copy it read first, so a write it never read is lost. */
export class StaleStore extends FilesStore {
  private copy?: ParentRecord;

  override mutateParent(id: string, change: (record: ParentRecord) => void): ParentRecord | undefined {
    if (!this.copy) this.copy = super.parent(id);
    const record = this.copy;
    if (!record) return undefined;
    change(record);
    return super.saveParent(record);
  }
}

/** A backend that appends every report it is given, receipt or not. */
export class LooseStore extends FilesStore {
  override hasReport(): boolean {
    return false;
  }
}
