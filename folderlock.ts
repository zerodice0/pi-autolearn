/**
 * Cross-process lock for one lessons folder (pure node, no pi API).
 *
 * The lock lives inside the folder it guards, at `<dir>/.autolearn-locks/<hostname>.lock`, so every
 * process that writes the same folder on this machine finds the same lock whatever its HOME or
 * PI_CODING_AGENT_DIR is. The host name in the file name keeps the lock files that a sync tool
 * carries over from another machine from ever blocking this one; they are never read here.
 *
 * The lock is a directory that always holds one file `owner-<token>` (pid, process start time,
 * heartbeat in its mtime). A holder prepares `.tmp-<token>/owner-<token>` first and renames the
 * whole directory to the lock path: rename onto a non-empty directory fails, so exactly one process
 * wins and the lock is never visible without an owner. To release or to reclaim a dead lock, only
 * the owner file that was observed (it has a unique token) is unlinked, then `rmdir` is tried. A
 * waiter that raced with a new holder therefore unlinks nothing of the new holder's and its `rmdir`
 * fails because the directory is not empty. No lock is ever moved out of the way.
 *
 * A lock is reclaimed only when its owner looks dead (the pid is gone or was reused by a process
 * that started later) and its heartbeat is older than `staleMs`. A live holder is never robbed for
 * its age alone; the age condition also protects a holder in another PID namespace, whose pid looks
 * dead from here. Waiting gives up after `waitMs` with an error and writes nothing.
 *
 * Nothing here follows a symlink or removes anything it did not create: `.autolearn-locks` and the
 * lock path must be real directories (otherwise the lock is refused), only a regular file named
 * `owner-<24 hex>` is read or unlinked, and a lock that cannot be reclaimed (no owner file, an owner
 * that is not a regular file, unlink refused) is left alone until the wait runs out. A crashed
 * acquirer's `.tmp-<token>` directory is left where it is; only the acquirer itself removes it.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const LOCK_DIR = ".autolearn-locks";

export interface FolderLockOptions {
	/** Give up waiting after this long. */
	waitMs?: number;
	/** A lock whose owner looks dead and whose heartbeat is older than this is reclaimed. */
	staleMs?: number;
	/** How often a holder refreshes its heartbeat. */
	heartbeatMs?: number;
	/** Pause between attempts. */
	pollMs?: number;
	/** Override of `os.hostname()`. */
	host?: string;
	/** Override of the pid written into the owner file (tests). */
	pid?: number;
}

const DEFAULTS = { waitMs: 60_000, staleMs: 20_000, heartbeatMs: 3_000, pollMs: 40 };
const TMP_PREFIX = ".tmp-";
const OWNER_PREFIX = "owner-";
const OWNER_RE = /^owner-[0-9a-f]{24}$/;

/** A held lock. */
export interface FolderLock {
	/** Throws when this lock was reclaimed or removed, so a holder that lost it writes nothing more. */
	check(): void;
	release(): void;
}

interface Holder {
	token: string;
	pid?: number;
	start?: string;
	ageMs: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errCode = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const hostKey = (host: string) => host.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 64) || "host";

/** Where the lock of `dir` on this machine is. */
export function lockPathOf(dir: string, host: string = os.hostname()): string {
	return path.join(dir, LOCK_DIR, `${hostKey(host)}.lock`);
}

/** Start time of a process (Linux `/proc` clock ticks), to tell a reused pid from the original. */
function startTimeOf(pid: number): string | undefined {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || undefined;
	} catch {
		return undefined;
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return errCode(e) === "EPERM";
	}
}

/** Remove a directory this process made for itself: its owner file by exact name, then the directory. */
function removeOwnTmp(tmp: string, token: string): void {
	try {
		fs.unlinkSync(path.join(tmp, `${OWNER_PREFIX}${token}`));
	} catch {}
	try {
		fs.rmdirSync(tmp);
	} catch {}
}

const isOwnFile = (p: string) => {
	try {
		return fs.lstatSync(p).isFile();
	} catch {
		return false;
	}
};

/** Read an owner file without following a symlink; undefined unless it is a plain regular file. */
function readOwnerFile(file: string): { text: string; mtimeMs: number } | undefined {
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch {
		return undefined;
	}
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size > 256) return undefined;
		return { text: fs.readFileSync(fd, "utf8"), mtimeMs: st.mtimeMs };
	} catch {
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * What the lock path holds. `free`: nothing, or an empty directory. `held`: a directory with one
 * regular owner file. `foreign`: anything else (an owner that is not a regular file, other files);
 * it is never reclaimed. `refused`: the lock path is a symlink or not a directory.
 */
function observe(lockPath: string): { state: "free" | "foreign" | "refused" } | { state: "held"; holder: Holder } {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(lockPath);
	} catch (e) {
		return { state: errCode(e) === "ENOENT" ? "free" : "foreign" };
	}
	if (!st.isDirectory()) return { state: "refused" };
	let names: fs.Dirent[];
	try {
		names = fs.readdirSync(lockPath, { withFileTypes: true });
	} catch (e) {
		return { state: errCode(e) === "ENOENT" ? "free" : "foreign" };
	}
	if (!names.length) return { state: "free" };
	const owners = names.filter((d) => d.name.startsWith(OWNER_PREFIX));
	if (names.length !== 1 || owners.length !== 1 || !owners[0].isFile() || !OWNER_RE.test(owners[0].name)) return { state: "foreign" };
	const owner = owners[0].name;
	const read = readOwnerFile(path.join(lockPath, owner));
	if (!read) return { state: "foreign" };
	const holder: Holder = { token: owner.slice(OWNER_PREFIX.length), ageMs: Date.now() - read.mtimeMs };
	const [pid, start] = read.text.split("\n");
	if (/^\d+$/.test(pid)) holder.pid = Number(pid);
	if (start) holder.start = start;
	return { state: "held", holder };
}

/** True when the owner is gone: no such pid, or the pid now belongs to a process that started later. */
function ownerDead(h: Holder): boolean {
	if (h.pid === undefined) return true;
	if (!pidAlive(h.pid)) return true;
	if (h.start !== undefined) {
		const now = startTimeOf(h.pid);
		if (now !== undefined && now !== h.start) return true;
	}
	return false;
}

/** One attempt: true when this process now holds the lock. Throws when the lock folder is not a real directory. */
function attempt(lockPath: string, token: string, content: string): boolean {
	const parent = path.dirname(lockPath);
	const tmp = path.join(parent, `${TMP_PREFIX}${token}`);
	for (let tries = 0; tries < 3; tries++) {
		try {
			try {
				fs.mkdirSync(parent);
			} catch (e) {
				if (errCode(e) !== "EEXIST") throw e;
			}
			// Another holder can remove the empty parent after mkdir. Let ENOENT reach the retry below.
			if (!fs.lstatSync(parent).isDirectory()) throw new Error(`${parent} is not a plain directory (a symlink?); refusing to lock or write the lessons folder.`);
			fs.mkdirSync(tmp);
			fs.writeFileSync(path.join(tmp, `${OWNER_PREFIX}${token}`), content, { mode: 0o600, flag: "wx" });
			fs.renameSync(tmp, lockPath);
			return true;
		} catch (e) {
			removeOwnTmp(tmp, token);
			const code = errCode(e);
			// The parent was removed between mkdir and rename: make it again.
			if (code === "ENOENT") continue;
			// The lock exists and is not empty, or is not a directory (observe tells which), or the platform refuses to replace it.
			if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR" || code === "EISDIR" || code === "EPERM" || code === "EACCES" || code === "EBUSY") return false;
			throw e;
		}
	}
	return false;
}

/** Take the lock of the folder `dir`, waiting for a live holder. Throws when the wait runs out. */
export async function lockFolder(dir: string, options: FolderLockOptions = {}): Promise<FolderLock> {
	const o = { ...DEFAULTS, ...options };
	const lockPath = lockPathOf(dir, o.host);
	const parent = path.dirname(lockPath);
	const token = randomBytes(12).toString("hex");
	const pid = o.pid ?? process.pid;
	const content = `${pid}\n${startTimeOf(pid) ?? ""}\n${token}\n`;
	const ownerFile = path.join(lockPath, `${OWNER_PREFIX}${token}`);
	const deadline = Date.now() + o.waitMs;
	let last: Holder | undefined;
	let note = "";
	for (;;) {
		if (attempt(lockPath, token, content)) break;
		const seen = observe(lockPath);
		if (seen.state === "refused") throw new Error(`${lockPath} is not a plain directory (a symlink?); refusing to use it, nothing was written.`);
		if (seen.state === "foreign") note = " (it has no usable owner file; it was left untouched)";
		if (seen.state === "held") {
			last = seen.holder;
			note = "";
			if (seen.holder.ageMs > o.staleMs && ownerDead(seen.holder)) {
				// Only the observed owner file goes; if the lock changed hands meanwhile this unlinks
				// nothing, and rmdir fails on the new holder's non-empty directory. A failure is not
				// retried at once: it falls through to the deadline check and the pause below.
				try {
					fs.unlinkSync(path.join(lockPath, `${OWNER_PREFIX}${seen.holder.token}`));
				} catch (e) {
					note = ` (its stale owner file could not be removed: ${errCode(e) ?? "error"})`;
				}
				try {
					fs.rmdirSync(lockPath);
				} catch {}
			}
		}
		if (Date.now() >= deadline)
			throw new Error(
				`Timed out after ${Math.round(o.waitMs / 1000)}s waiting for the lessons folder lock ${lockPath}${last?.pid ? ` (held by pid ${last.pid})` : ""}${note}; nothing was written. If no pi process is using this folder, remove that directory.`,
			);
		await sleep(o.pollMs + Math.floor(Math.random() * o.pollMs));
	}
	let lost = false;
	const heartbeat = setInterval(() => {
		try {
			const now = new Date();
			fs.lutimesSync(ownerFile, now, now);
		} catch {
			lost = true;
		}
	}, o.heartbeatMs);
	heartbeat.unref();
	let released = false;
	return {
		check() {
			if (released) throw new Error(`The lessons folder lock ${lockPath} was already released.`);
			if (lost || !isOwnFile(ownerFile)) {
				lost = true;
				throw new Error(`The lessons folder lock ${lockPath} was taken over or removed while writing; stopped without writing more.`);
			}
		},
		release() {
			if (released) return;
			released = true;
			clearInterval(heartbeat);
			try {
				fs.unlinkSync(ownerFile);
			} catch {}
			try {
				fs.rmdirSync(lockPath);
			} catch {}
			// Leave no empty `.autolearn-locks` behind in the vault; fails while another host's lock is in it.
			try {
				fs.rmdirSync(parent);
			} catch {}
		},
	};
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Run `fn` holding the folder lock: first behind other work of this process on the same folder
 * (no polling between them), then against other processes. `fn` gets `check`, which it calls
 * before each write to stop when the lock was lost. Never call it again from inside `fn`.
 */
export function withFolderLock<T>(dir: string, fn: (check: () => void) => Promise<T>, options?: FolderLockOptions): Promise<T> {
	const key = lockPathOf(dir, options?.host);
	const prev = queues.get(key) ?? Promise.resolve();
	const next = prev.then(async () => {
		const lock = await lockFolder(dir, options);
		try {
			return await fn(() => lock.check());
		} finally {
			lock.release();
		}
	});
	const settled = next.catch(() => {});
	queues.set(key, settled);
	void settled.finally(() => {
		if (queues.get(key) === settled) queues.delete(key);
	});
	return next;
}
