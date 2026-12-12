import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LOCK_DIR, lockFolder, lockPathOf, withFolderLock } from "../folderlock.ts";

let dir: string;
const fast = { pollMs: 5, heartbeatMs: 20, host: "testhost" };
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "autolearn-folderlock-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const lockPath = () => lockPathOf(dir, "testhost");
const ownerOf = () => fs.readdirSync(lockPath()).find((n) => n.startsWith("owner-"))!;

/** A pid that is not running (a finished child process). */
function deadPid(): number {
	const r = Bun.spawnSync([process.execPath, "-e", "0"]);
	return r.pid ?? 2 ** 22 - 3;
}

test("the lock path depends on the folder and host name only, not on HOME or PI_CODING_AGENT_DIR", () => {
	const before = lockPathOf(dir, "box one");
	const oldHome = process.env.HOME;
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.HOME = path.join(dir, "elsewhere");
	process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
	try {
		expect(lockPathOf(dir, "box one")).toBe(before);
	} finally {
		if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
		if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
	}
	expect(before).toBe(path.join(dir, LOCK_DIR, "box_one.lock"));
});

test("a held lock blocks others until released; release leaves nothing in the folder", async () => {
	const a = await lockFolder(dir, fast);
	expect(fs.readdirSync(lockPath())).toHaveLength(1);
	await expect(lockFolder(dir, { ...fast, waitMs: 60 })).rejects.toThrow(/Timed out .* nothing was written/);
	a.release();
	a.release(); // twice is harmless
	expect(fs.readdirSync(dir)).toEqual([]);
	const b = await lockFolder(dir, fast);
	b.release();
});

test("a lock of another host name does not block this one", async () => {
	const other = await lockFolder(dir, { ...fast, host: "otherhost" });
	const mine = await lockFolder(dir, { ...fast, waitMs: 200 });
	mine.release();
	other.release();
});

test("a live holder is never taken over for its age alone, as long as its pid is alive", async () => {
	const a = await lockFolder(dir, { ...fast, heartbeatMs: 60_000 });
	const old = new Date(Date.now() - 3_600_000);
	fs.utimesSync(path.join(lockPath(), ownerOf()), old, old);
	await expect(lockFolder(dir, { ...fast, staleMs: 10, waitMs: 100 })).rejects.toThrow(/Timed out/);
	a.check();
	a.release();
});

test("a dead holder's lock is reclaimed only once its heartbeat is old; its owner file is the only thing removed", async () => {
	const pid = deadPid();
	const ghost = await lockFolder(dir, { ...fast, pid, heartbeatMs: 60_000 });
	// Fresh heartbeat: a dead pid alone is not enough (it could be another PID namespace).
	await expect(lockFolder(dir, { ...fast, staleMs: 5_000, waitMs: 80 })).rejects.toThrow(/Timed out/);
	const old = new Date(Date.now() - 60_000);
	fs.utimesSync(path.join(lockPath(), ownerOf()), old, old);
	const taker = await lockFolder(dir, { ...fast, staleMs: 5_000, waitMs: 1_000 });
	taker.check();
	// The reclaimed holder wakes up: it notices the loss, and its release does not hurt the new holder.
	expect(() => ghost.check()).toThrow(/taken over or removed/);
	ghost.release();
	expect(fs.existsSync(lockPath())).toBe(true);
	await expect(lockFolder(dir, { ...fast, waitMs: 50 })).rejects.toThrow(/Timed out/);
	taker.release();
	expect(fs.readdirSync(dir)).toEqual([]);
});

test("waiters racing for one dead lock end up with exactly one holder at a time", async () => {
	const ghost = await lockFolder(dir, { ...fast, pid: deadPid(), heartbeatMs: 60_000 });
	const old = new Date(Date.now() - 60_000);
	fs.utimesSync(path.join(lockPath(), ownerOf()), old, old);
	let inside = 0;
	let overlap = 0;
	let done = 0;
	await Promise.all(
		Array.from({ length: 8 }, async () => {
			// Separate lock objects (not the in-process queue), as separate processes would use.
			const l = await lockFolder(dir, { ...fast, staleMs: 5_000, waitMs: 10_000 });
			inside++;
			if (inside > 1) overlap++;
			await new Promise((r) => setTimeout(r, 5));
			l.check();
			inside--;
			done++;
			l.release();
		}),
	);
	ghost.release();
	expect(done).toBe(8);
	expect(overlap).toBe(0);
});

test("an empty lock directory left by a crashed release is free, and an abandoned .tmp directory is left alone", async () => {
	fs.mkdirSync(lockPath(), { recursive: true });
	const abandoned = path.join(dir, LOCK_DIR, ".tmp-abandoned");
	fs.mkdirSync(abandoned);
	fs.writeFileSync(path.join(abandoned, "owner-abandoned"), "1\n\nx\n");
	const old = new Date(Date.now() - 3_600_000);
	fs.utimesSync(abandoned, old, old);
	const a = await lockFolder(dir, fast);
	a.release();
	const b = await lockFolder(dir, fast); // a free lock is taken at once
	await expect(lockFolder(dir, { ...fast, waitMs: 40 })).rejects.toThrow(/Timed out/);
	expect(fs.readdirSync(abandoned)).toEqual(["owner-abandoned"]);
	b.release();
});

/** Fails the test when the wait does not end (a synchronous loop never lets the timer run). */
async function failsInTime(opts: Parameters<typeof lockFolder>[1], message: RegExp) {
	let timerRan = false;
	const timer = setTimeout(() => { timerRan = true; }, 60);
	const started = Date.now();
	await expect(lockFolder(dir, { ...fast, staleMs: 10, waitMs: 300, ...opts })).rejects.toThrow(message);
	clearTimeout(timer);
	expect(Date.now() - started).toBeLessThan(5_000);
	expect(timerRan).toBe(true);
}

const outsideDir = () => {
	const out = fs.mkdtempSync(path.join(os.tmpdir(), "autolearn-outside-"));
	fs.writeFileSync(path.join(out, "keep.txt"), "keep");
	return out;
};
const GHOST_OWNER = `owner-${"ab".repeat(12)}`;
const ageOf = (p: string) => { const t = new Date(Date.now() - 3_600_000); fs.utimesSync(p, t, t); };

test("a stale owner that is a directory is left untouched and the wait ends at its limit", async () => {
	fs.mkdirSync(path.join(lockPath(), GHOST_OWNER), { recursive: true });
	fs.writeFileSync(path.join(lockPath(), GHOST_OWNER, "data.txt"), "data");
	ageOf(path.join(lockPath(), GHOST_OWNER));
	await failsInTime({}, /Timed out .*no usable owner file/);
	expect(fs.readFileSync(path.join(lockPath(), GHOST_OWNER, "data.txt"), "utf8")).toBe("data");
});

test("a stale owner file that cannot be unlinked (read-only lock directory) ends in a timeout, not a loop", async () => {
	if (process.getuid?.() === 0) return; // root ignores directory permissions
	fs.mkdirSync(lockPath(), { recursive: true });
	const owner = path.join(lockPath(), GHOST_OWNER);
	fs.writeFileSync(owner, `${deadPid()}\n\n${"ab".repeat(12)}\n`);
	ageOf(owner);
	fs.chmodSync(lockPath(), 0o555);
	try {
		await failsInTime({}, /Timed out .*could not be removed/);
		expect(fs.existsSync(owner)).toBe(true);
	} finally {
		fs.chmodSync(lockPath(), 0o755);
	}
});

test("symlinks are never followed: .autolearn-locks, the lock path, an owner file and a .tmp entry", async () => {
	const out = outsideDir();
	const snapshot = () => fs.readdirSync(out).sort();
	// 1. .autolearn-locks is a symlink to a directory outside the folder.
	fs.symlinkSync(out, path.join(dir, LOCK_DIR), "dir");
	await expect(lockFolder(dir, fast)).rejects.toThrow(/not a plain directory/);
	expect(snapshot()).toEqual(["keep.txt"]);
	fs.unlinkSync(path.join(dir, LOCK_DIR));
	// 2. The lock path is a symlink to a directory holding a stale-looking owner file.
	fs.writeFileSync(path.join(out, GHOST_OWNER), `${deadPid()}\n\n${"ab".repeat(12)}\n`);
	ageOf(path.join(out, GHOST_OWNER));
	fs.mkdirSync(path.join(dir, LOCK_DIR));
	fs.symlinkSync(out, lockPath(), "dir");
	await expect(lockFolder(dir, { ...fast, staleMs: 10, waitMs: 200 })).rejects.toThrow(/not a plain directory/);
	expect(snapshot()).toEqual([GHOST_OWNER, "keep.txt"].sort());
	fs.unlinkSync(lockPath());
	// 3. The owner file is a symlink to a file outside.
	fs.mkdirSync(lockPath());
	fs.symlinkSync(path.join(out, "keep.txt"), path.join(lockPath(), GHOST_OWNER));
	await failsInTime({}, /Timed out/);
	expect(fs.readFileSync(path.join(out, "keep.txt"), "utf8")).toBe("keep");
	fs.rmSync(lockPath(), { recursive: true });
	// 4. A .tmp-* symlink pointing outside is not followed while another holder is waited for.
	const holder = await lockFolder(dir, fast);
	fs.symlinkSync(out, path.join(dir, LOCK_DIR, ".tmp-evil"), "dir");
	ageOf(out);
	await expect(lockFolder(dir, { ...fast, waitMs: 80 })).rejects.toThrow(/Timed out/);
	holder.release();
	expect(snapshot()).toEqual([GHOST_OWNER, "keep.txt"].sort());
	fs.rmSync(out, { recursive: true, force: true });
});

test("the heartbeat keeps the holder's owner file fresh", async () => {
	const a = await lockFolder(dir, { ...fast, heartbeatMs: 15 });
	const file = path.join(lockPath(), ownerOf());
	const old = new Date(Date.now() - 60_000);
	fs.utimesSync(file, old, old);
	await new Promise((r) => setTimeout(r, 80));
	expect(Date.now() - fs.statSync(file).mtimeMs).toBeLessThan(5_000);
	a.release();
});

test("withFolderLock serializes work in one process, releases on error and passes check", async () => {
	const order: string[] = [];
	const run = (name: string, ms: number, fail = false) =>
		withFolderLock(dir, async (check) => {
			check();
			order.push(`${name} in`);
			await new Promise((r) => setTimeout(r, ms));
			order.push(`${name} out`);
			if (fail) throw new Error("boom");
		}, fast);
	const results = await Promise.allSettled([run("a", 20, true), run("b", 5), run("c", 5)]);
	expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
	expect(order).toEqual(["a in", "a out", "b in", "b out", "c in", "c out"]);
	expect(fs.readdirSync(dir)).toEqual([]);
});
