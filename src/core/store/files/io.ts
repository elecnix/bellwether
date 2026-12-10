// The file primitives backend 1 writes through, so a conformance case can
// watch each one and stop the process at it. Every write is a temp file and a
// rename, which is what keeps a second reader from meeting a half-written
// record; a call that writes two files says so where it does.
import fs from 'node:fs';
import path from 'node:path';

/** Thrown by an io a test has armed, to stand for a process that stopped inside a call. */
export class StoreCrashed extends Error {
  readonly at: number;

  constructor(at: number) {
    super(`the process stopped at file operation ${at}`);
    this.name = 'StoreCrashed';
    this.at = at;
  }
}

export interface WriteOptions {
  /** The mode of the temp file, before it is renamed over the target. */
  mode?: number;
  /** The mode of the directory the target sits in, when it has to be made. */
  dirMode?: number;
}

export interface FileIo {
  /** Make a directory and its parents, with this mode for each directory it makes. */
  mkdirp(dir: string, mode?: number): void;
  readText(file: string): string | undefined;
  readBuffer(file: string): Buffer | undefined;
  /** The bytes from an offset to the end, which an appended journal reads forward from where it stood. */
  readFrom(file: string, offset: number): Buffer | undefined;
  /** The device and inode, so a reader that cached a journal knows a rename replaced it. */
  identity(file: string): string | undefined;
  /** Write a temp file and rename it over the target: a reader opens the old or the new, never a half-written one. */
  writeAtomic(file: string, text: string, options?: WriteOptions): void;
  /**
   * Append one line, on a line of its own. A process that stops here leaves the
   * bytes it wrote, and the next append starts after a newline when the file
   * does not end with one, so the half line never takes the next line with it
   * (issue #485).
   */
  append(file: string, text: string, options?: WriteOptions): void;
  remove(file: string): boolean;
  /** Remove a directory and everything under it. */
  removeTree(dir: string): void;
  /** Remove an empty directory, and answer whether it went. */
  removeDir(dir: string): boolean;
  exists(file: string): boolean;
  size(file: string): number;
  /** The modification time in milliseconds, or undefined when the file is not there. */
  changedAt(file: string): number | undefined;
  /** The names under a directory, or none when it is not there. */
  list(dir: string): string[];
  /** Whether a directory is there, which is not the same as holding a file. */
  isDir(dir: string): boolean;
}

/** The filesystem as the daemon uses it. */
export function systemIo(): FileIo {
  return {
    mkdirp(dir, mode) {
      fs.mkdirSync(dir, { recursive: true, ...(mode === undefined ? {} : { mode }) });
      if (mode !== undefined) fs.chmodSync(dir, mode);
    },
    readText(file) {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    },
    readBuffer(file) {
      try {
        return fs.readFileSync(file);
      } catch {
        return undefined;
      }
    },
    readFrom(file, offset) {
      let fd: number | undefined;
      try {
        fd = fs.openSync(file, 'r');
        const size = fs.fstatSync(fd).size;
        const length = Math.max(0, size - offset);
        const buffer = Buffer.alloc(length);
        let read = 0;
        while (read < length) {
          const got = fs.readSync(fd, buffer, read, length - read, offset + read);
          if (got === 0) break;
          read += got;
        }
        return buffer.subarray(0, read);
      } catch {
        return undefined;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },
    identity(file) {
      try {
        const stat = fs.statSync(file);
        return `${stat.dev}:${stat.ino}`;
      } catch {
        return undefined;
      }
    },
    writeAtomic(file, text, options = {}) {
      const dir = path.dirname(file);
      fs.mkdirSync(dir, { recursive: true, ...(options.dirMode === undefined ? {} : { mode: options.dirMode }) });
      // A mode the caller names is the mode the file and its directory get,
      // whatever the umask took. A umask can only clear bits, so a machine with
      // `umask 077` would otherwise leave a 0700 directory at 0500 and a 0600
      // file at 0400 (issue #487).
      if (options.dirMode !== undefined) fs.chmodSync(dir, options.dirMode);
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, text, options.mode === undefined ? undefined : { mode: options.mode });
      if (options.mode !== undefined) fs.chmodSync(temp, options.mode);
      fs.renameSync(temp, file);
    },
    append(file, text, options = {}) {
      const dir = path.dirname(file);
      fs.mkdirSync(dir, { recursive: true, ...(options.dirMode === undefined ? {} : { mode: options.dirMode }) });
      if (options.dirMode !== undefined) fs.chmodSync(dir, options.dirMode);
      const fd = fs.openSync(file, 'a+', options.mode);
      try {
        // An append keeps the file it finds, so a mode the caller names is set on that file each time:
        // a spool an older release left at 0644 narrows at its next report (issue #487).
        if (options.mode !== undefined) fs.fchmodSync(fd, options.mode);
        const size = fs.fstatSync(fd).size;
        const last = Buffer.alloc(1);
        const lead = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a ? '\n' : '';
        fs.writeFileSync(fd, `${lead}${text}`);
      } finally {
        fs.closeSync(fd);
      }
    },
    remove(file) {
      try {
        fs.rmSync(file);
        return true;
      } catch {
        return false;
      }
    },
    removeTree(dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    },
    removeDir(dir) {
      try {
        fs.rmdirSync(dir);
        return true;
      } catch {
        return false;
      }
    },
    exists(file) {
      return fs.existsSync(file);
    },
    size(file) {
      try {
        return fs.statSync(file).size;
      } catch {
        return 0;
      }
    },
    changedAt(file) {
      try {
        return fs.statSync(file).mtimeMs;
      } catch {
        return undefined;
      }
    },
    list(dir) {
      try {
        return fs.readdirSync(dir);
      } catch {
        return [];
      }
    },
    isDir(dir) {
      try {
        return fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    },
  };
}

/**
 * An io that stops the process at its `stopAt`th file change, counting from
 * zero, and does nothing after that. `tear` writes the first half of the text
 * before it stops, which is what a crash inside an append leaves behind.
 */
export function crashingIo(inner: FileIo, stopAt: number, options: { tear?: boolean } = {}): FileIo {
  let changes = 0;
  const step = (): boolean => {
    const here = changes++;
    if (here !== stopAt) return false;
    return true;
  };
  return {
    ...inner,
    writeAtomic(file, text, opts) {
      if (!step()) return inner.writeAtomic(file, text, opts);
      if (options.tear) {
        // The temp file is written and never renamed, so no reader of the target sees it.
        const temp = `${file}.${process.pid}.tmp`;
        inner.mkdirp(path.dirname(file), opts?.dirMode);
        inner.writeAtomic(temp, text.slice(0, Math.ceil(text.length / 2)), opts);
      }
      throw new StoreCrashed(stopAt);
    },
    append(file, text, opts) {
      if (!step()) return inner.append(file, text, opts);
      if (options.tear) {
        inner.mkdirp(path.dirname(file), opts?.dirMode);
        inner.append(file, text.slice(0, Math.ceil(text.length / 2)), opts);
      }
      throw new StoreCrashed(stopAt);
    },
    remove(file) {
      if (!step()) return inner.remove(file);
      throw new StoreCrashed(stopAt);
    },
    removeTree(dir) {
      if (!step()) return inner.removeTree(dir);
      throw new StoreCrashed(stopAt);
    },
    removeDir(dir) {
      if (!step()) return inner.removeDir(dir);
      throw new StoreCrashed(stopAt);
    },
  };
}
