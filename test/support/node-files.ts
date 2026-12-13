import * as nodeFs from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { LinuxError } from "@oxvm/sdk/js-process";
import { kit } from "@oxvm/sdk/wasm";
import type { FileDescriptor, SyncFiles } from "../../src/host-types.ts";

type LinuxTimestamp = Parameters<SyncFiles["utimes"]>[1];
type BatchOp = Parameters<SyncFiles["batch"]>[0][number];
type BatchStep = ReturnType<SyncFiles["batch"]>["results"][number];

/** The host takes at most this many operations in one file batch. */
const MAX_BATCH_OPS = 64;

export interface UtimesCall {
  readonly path: string;
  readonly access: LinuxTimestamp;
  readonly modification: LinuxTimestamp;
  readonly followLinks: boolean;
}

export interface NodeFiles {
  readonly files: SyncFiles;
  /** Every `utimes` call made, with the times exactly as the host was given them. */
  readonly utimes: UtimesCall[];
  /** The real path behind a VM path. */
  readonly real: (path: string) => string;
  /** How many descriptors are still open. */
  readonly openDescriptors: () => number;
  /** Every call made, as `operation path` lines, for tests that check what reached the host. */
  readonly calls: string[];
}

/** VM directories and the directories of the test machine that stand in for them. */
export type Trees = Readonly<Record<string, string>>;

/** The host's descriptors are branded numbers; a predicate is how a plain number earns the brand without an assertion. */
function isDescriptor(value: number): value is FileDescriptor {
  return Number.isSafeInteger(value) && value >= 0;
}
function asDescriptor(value: number): FileDescriptor {
  if (!isDescriptor(value)) throw new LinuxError(9);
  return value;
}

/** The tree that holds a VM path: the longest one that is the path or one of its parents. */
function treeOf(trees: Trees, path: string): string | undefined {
  return Object.keys(trees).filter(tree => path === tree || path.startsWith(`${tree}/`)).sort((left, right) => right.length - left.length)[0];
}

/**
 * A stand-in for the VM's synchronous file API that works on directories of the test machine: `/workspace` is `root`,
 * or each VM directory of `root` is the test directory it names, and every other path does not exist. It fails the way
 * the host does, with a `LinuxError` that carries the Linux errno, and it keeps file positions the way a file descriptor
 * does, because Node has no `lseek`.
 */
export function nodeFiles(root: string | Trees, standard?: Pick<SyncFiles, "read" | "writeAll">): NodeFiles {
  const calls: string[] = [];
  const utimes: UtimesCall[] = [];
  const positions = new Map<number, number>();
  const trees: Trees = typeof root === "string" ? { "/workspace": root } : root;

  function real(path: string): string {
    const tree = treeOf(trees, path);
    const directory = tree === undefined ? undefined : trees[tree];
    if (tree === undefined || directory === undefined) throw new LinuxError(2);
    return join(directory, path.slice(tree.length));
  }
  /** The VM path of a resolved path of the test machine, as the VM's realpath gives it. */
  function virtual(resolved: string): string {
    for (const [tree, directory] of Object.entries(trees).sort(([left], [right]) => right.length - left.length)) {
      const base = nodeFs.realpathSync(directory);
      if (resolved === base || resolved.startsWith(`${base}/`)) return `${tree}${resolved.slice(base.length)}`;
    }
    throw new LinuxError(2);
  }
  function linuxError(error: unknown): never {
    const code: unknown = error instanceof Error ? Reflect.get(error, "code") : undefined;
    const errno: unknown = typeof code === "string" ? Reflect.get(constants.errno, code) : undefined;
    throw new LinuxError(typeof errno === "number" ? errno : 5);
  }
  function guard<T>(operation: () => T): T {
    try {
      return operation();
    } catch (error: unknown) {
      return linuxError(error);
    }
  }
  const text = (path: string | Uint8Array): string => (typeof path === "string" ? path : new TextDecoder().decode(path));
  const toStat = (found: nodeFs.BigIntStats): ReturnType<SyncFiles["stat"]> => ({
    device: found.dev, inode: found.ino, links: found.nlink, mode: Number(found.mode), uid: Number(found.uid), gid: Number(found.gid),
    size: found.size, accessedNs: found.atimeNs, modifiedNs: found.mtimeNs, changedNs: found.ctimeNs,
  });

  const files: SyncFiles = {
    open(path, flags = 0, mode = 0o666) {
      calls.push(`open ${text(path)}`);
      const fd = guard(() => nodeFs.openSync(real(text(path)), flags, mode));
      positions.set(fd, 0);
      return asDescriptor(fd);
    },
    close(fd) {
      calls.push(`close ${String(fd)}`);
      positions.delete(fd);
      guard(() => { nodeFs.closeSync(fd); });
    },
    read(fd, count) {
      if (fd <= 2 && standard !== undefined) return standard.read(fd, count);
      const position = positions.get(fd) ?? 0;
      const buffer = Buffer.alloc(count);
      const read = guard(() => nodeFs.readSync(fd, buffer, 0, count, position));
      positions.set(fd, position + read);
      return Uint8Array.from(buffer.subarray(0, read));
    },
    write(fd, bytes) {
      const position = positions.get(fd) ?? 0;
      const written = guard(() => nodeFs.writeSync(fd, bytes, 0, bytes.length, position));
      positions.set(fd, position + written);
      return written;
    },
    pread(fd, count, offset) {
      if (offset < 0n) throw new LinuxError(22);
      const buffer = Buffer.alloc(count);
      const read = guard(() => nodeFs.readSync(fd, buffer, 0, count, Number(offset)));
      return Uint8Array.from(buffer.subarray(0, read));
    },
    pwrite(fd, bytes, offset) {
      if (offset < 0n) throw new LinuxError(22);
      return guard(() => nodeFs.writeSync(fd, bytes, 0, bytes.length, Number(offset)));
    },
    writeAll(fd, bytes) {
      if (fd <= 2 && standard !== undefined) { standard.writeAll(fd, bytes); return; }
      let offset = 0;
      while (offset < bytes.length) offset += files.write(fd, bytes.subarray(offset));
    },
    seek(fd, offset, origin = "start") {
      const base = origin === "end" ? guard(() => nodeFs.fstatSync(fd).size) : origin === "current" ? positions.get(fd) ?? 0 : 0;
      const position = base + Number(offset);
      if (position < 0) throw new LinuxError(22);
      positions.set(fd, position);
      return BigInt(position);
    },
    fstat: fd => toStat(guard(() => nodeFs.fstatSync(fd, { bigint: true }))),
    stat: path => toStat(guard(() => nodeFs.statSync(real(text(path)), { bigint: true }))),
    lstat: path => toStat(guard(() => nodeFs.lstatSync(real(text(path)), { bigint: true }))),
    // The real host lists "." and ".." too, which is why the bridge filters them.
    readdir: path => [".", "..", ...guard(() => nodeFs.readdirSync(real(text(path))))].map(name => ({ name, nameBytes: new TextEncoder().encode(name), type: 0 })),
    mkdir(path, mode = 0o777) { calls.push(`mkdir ${text(path)}`); guard(() => { nodeFs.mkdirSync(real(text(path)), { mode }); }); },
    rename(from, to) { calls.push(`rename ${text(from)} ${text(to)}`); guard(() => { nodeFs.renameSync(real(text(from)), real(text(to))); }); },
    unlink(path, directory = false) {
      calls.push(`${directory ? "rmdir" : "unlink"} ${text(path)}`);
      guard(() => { if (directory) nodeFs.rmdirSync(real(text(path))); else nodeFs.unlinkSync(real(text(path))); });
    },
    chmod(path, mode) { calls.push(`chmod ${text(path)}`); guard(() => { nodeFs.chmodSync(real(text(path)), mode & 0o7777); }); },
    fchmod(fd, mode) { guard(() => { nodeFs.fchmodSync(fd, mode & 0o7777); }); },
    truncate(path, length) { calls.push(`truncate ${text(path)} ${String(length)}`); guard(() => { nodeFs.truncateSync(real(text(path)), Number(length)); }); },
    ftruncate(fd, length) { guard(() => { nodeFs.ftruncateSync(fd, Number(length)); }); },
    utimes(path, access, modification, options) {
      const followLinks = options?.followLinks !== false;
      calls.push(`utimes ${text(path)}`);
      utimes.push({ path: text(path), access, modification, followLinks });
      guard(() => {
        const target = real(text(path));
        const current = followLinks ? nodeFs.statSync(target) : nodeFs.lstatSync(target);
        const resolve = (time: LinuxTimestamp, existing: Date): Date => (time === "now" ? new Date() : time === "omit" ? existing : time);
        const set = followLinks ? nodeFs.utimesSync : nodeFs.lutimesSync;
        set(target, resolve(access, current.atime), resolve(modification, current.mtime));
      });
    },
    link(from, to) { guard(() => { nodeFs.linkSync(real(text(from)), real(text(to))); }); },
    symlink(target, path) { calls.push(`symlink ${text(path)}`); guard(() => { nodeFs.symlinkSync(text(target), real(text(path))); }); },
    readlink: path => guard(() => nodeFs.readlinkSync(real(text(path)))),
    realpath: path => virtual(guard(() => nodeFs.realpathSync(real(text(path))))),
    readFile: (path, maxBytes) => {
      const bytes = guard(() => nodeFs.readFileSync(real(text(path))));
      if (maxBytes !== undefined && bytes.length > maxBytes) throw new LinuxError(27);
      return Uint8Array.from(bytes);
    },
    writeFile(path, bytes) { guard(() => { nodeFs.writeFileSync(real(text(path)), bytes); }); },
    fsync() { /* nothing to flush on the test machine */ },
    fdatasync(fd) { guard(() => { nodeFs.fdatasyncSync(fd); }); },
    batch(ops) {
      // The host refuses a malformed batch before running any of it: an empty or oversized one, or a barrier that is not last.
      if (ops.length === 0 || ops.length > MAX_BATCH_OPS) throw new RangeError(`A file batch takes 1 to ${String(MAX_BATCH_OPS)} operations`);
      ops.forEach((op, index) => {
        if ((op.kind === "fsync" || op.kind === "fdatasync") && index + 1 !== ops.length) throw new RangeError(`${op.kind} is only allowed as the final operation of a file batch`);
      });
      const step = (op: BatchOp): BatchStep => {
        switch (op.kind) {
          case "open": return { kind: "open", fd: files.open(op.path, op.flags, op.mode) };
          case "close": files.close(op.fd); return { kind: "close" };
          case "pread": return { kind: "pread", bytes: files.pread(op.fd, op.count, op.offset) };
          case "pwrite": return { kind: "pwrite", written: files.pwrite(op.fd, op.bytes, op.offset) };
          case "fstat": return { kind: "fstat", stat: files.fstat(op.fd) };
          case "lstat": return { kind: "lstat", stat: files.lstat(op.path) };
          case "ftruncate": files.ftruncate(op.fd, op.length); return { kind: "ftruncate" };
          case "fdatasync": files.fdatasync(op.fd); return { kind: "fdatasync" };
          case "fsync": files.fsync(op.fd); return { kind: "fsync" };
          default: {
            const exhaustive: never = op;
            throw new RangeError(`Unknown file batch operation ${String(exhaustive)}`);
          }
        }
      };
      // Operations run in order; the first that fails with an errno stops the batch, and the steps before it stand.
      const results: BatchStep[] = [];
      for (const [index, op] of ops.entries()) {
        try {
          results.push(step(op));
        } catch (error: unknown) {
          if (error instanceof LinuxError) return { results, error: { index, errno: error.errno } };
          throw error;
        }
      }
      return { results };
    },
    dup() { throw new LinuxError(38); },
    pipe() { throw new LinuxError(38); },
  };
  return { files, utimes, real, openDescriptors: () => positions.size, calls };
}

/** The real kit's errno helpers, so that tests map errors exactly as the runner's host does. */
export const errno = kit.errno;
