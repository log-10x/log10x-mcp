/**
 * Private working directories under a shared temp root.
 *
 * A fixed name such as /tmp/log10x-poc-cache can be created first by another
 * local user, who could then read what lands there or plant symlinks in it.
 * `ensurePrivateDir` creates the directory with mode 0700 and refuses one that
 * is a symlink or belongs to another user, so callers never write into it.
 */
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';

export const PRIVATE_FILE_MODE = 0o600;

export function ensurePrivateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory()) {
    throw new Error(`${dir} is not a directory`);
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`${dir} belongs to another user; remove it or point the matching LOG10X_* directory variable elsewhere`);
  }
  if (uid !== undefined && (st.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700);
  }
  return dir;
}

/** Uses `override` as given when set; otherwise makes `privateDefault` private with `ensurePrivateDir`. */
export function resolveStateDir(override: string | undefined, privateDefault: string): string {
  if (override) {
    mkdirSync(override, { recursive: true });
    return override;
  }
  return ensurePrivateDir(privateDefault);
}

/** Reads a file and its mtime through one descriptor, so both describe the same file. */
export function readWithMtime(path: string): { mtime: number; raw: string } {
  const fd = openSync(path, 'r');
  try {
    return { mtime: fstatSync(fd).mtimeMs, raw: readFileSync(fd, 'utf8') };
  } finally {
    closeSync(fd);
  }
}
