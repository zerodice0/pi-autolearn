// updates.ts is a shared file copied unchanged from pi-team; these checks follow pi-team's updates.test.ts.
import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headCommit, updatesLine, watchUpdates } from "../updates.ts";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();
const commit = (repo: string, name: string) => {
	writeFileSync(join(repo, name), name);
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", name);
	return git(repo, "rev-parse", "HEAD");
};

test("headCommit follows the checkout through loose refs, packed refs, a detached head and a worktree", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-updates-"));
	try {
		const repo = join(dir, "repo");
		mkdirSync(join(repo, "src", "deep"), { recursive: true });
		git(repo, "init", "-q");
		const first = commit(repo, "a");
		expect(headCommit(join(repo, "src", "deep"))).toBe(first);
		const second = commit(repo, "b");
		expect(headCommit(repo)).toBe(second);
		git(repo, "pack-refs", "--all");
		expect(headCommit(repo)).toBe(second);
		git(repo, "checkout", "-q", "--detach", first);
		expect(headCommit(repo)).toBe(first);
		git(repo, "checkout", "-q", "-");
		const tree = join(dir, "tree");
		git(repo, "worktree", "add", "-q", "-b", "side", tree);
		expect(headCommit(tree)).toBe(second);
		const third = commit(tree, "c");
		expect(headCommit(tree)).toBe(third);
		expect(headCommit(repo)).toBe(second);
		expect(headCommit(dir)).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("one line names every updated extension", () => {
	expect(updatesLine(new Map())).toBeUndefined();
	expect(
		updatesLine(
			new Map([
				["pi-team", { loaded: "a2981d5aaaa", current: "b7a2ceb0000" }],
				["pi-autolearn", { loaded: "1111111222", current: "3333333444" }],
			]),
		),
	).toBe("updated on disk, /reload to use: pi-team a2981d5→b7a2ceb, pi-autolearn 1111111→3333333");
});

test("the widget line appears after a commit to the checkout and goes away when the loaded code matches it again", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-updates-watch-"));
	try {
		git(dir, "init", "-q");
		const loaded = commit(dir, "a");
		const handlers = new Map<string, ((...a: unknown[]) => unknown)[]>();
		const pi = { on: (n: string, h: (...a: unknown[]) => unknown) => void handlers.set(n, [...(handlers.get(n) ?? []), h]) };
		const widgets: (string[] | undefined)[] = [];
		const ctx = { hasUI: true, ui: { setWidget: (_key: string, lines: string[] | undefined) => void widgets.push(lines) } };
		const fire = async (n: string) => {
			for (const h of handlers.get(n) ?? []) await h({}, ctx);
		};
		watchUpdates(pi as never, "pi-autolearn-test", dir, loaded);
		await fire("session_start");
		expect(widgets).toEqual([]);
		const next = commit(dir, "b");
		await fire("agent_settled");
		expect(widgets).toEqual([[`updated on disk, /reload to use: pi-autolearn-test ${loaded.slice(0, 7)}→${next.slice(0, 7)}`]]);
		// /reload: pi clears extension widgets (resetExtensionUI) and evaluates the module again, so the
		// loaded commit is the checkout's and nothing is drawn back.
		await fire("session_shutdown");
		handlers.clear();
		widgets.length = 0;
		watchUpdates(pi as never, "pi-autolearn-test", dir, next);
		await fire("session_start");
		await fire("agent_settled");
		expect(widgets).toEqual([]);
		await fire("session_shutdown");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
