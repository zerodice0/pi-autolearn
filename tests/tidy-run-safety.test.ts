// Tidy runs that must not start while autolearn is off, must not overlap, and confirm their findings as
// reviewed only after a real success (docs/LESSONS.md sections 11 and 13).
import { test, expect, beforeAll, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import autolearn from "../index.ts";
import {
	abandonTidy, autoTidyWait, claimLive, finishTidy, newTidyId, prepareDirs, readTidyClaim, readTidyFile, readTidyState, recordLesson,
	reviewedKeys, serializeNote, startTidy, TIDY_LEASE_MS, TIDY_RETRY_MS, updateTidyFile,
} from "../lessons.ts";
import type { Note } from "../lessons.ts";
import { EMBEDDING_CONNECT } from "../embedding-link.ts";
import { parseRuns, type Schedule } from "../schedule.ts";

const repo = path.resolve(import.meta.dir, "..");
let suiteDir: string;
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
const savedChild = process.env.PI_SUBAGENT_CHILD;
beforeAll(() => {
	fs.mkdirSync(path.join(repo, ".test-tmp"), { recursive: true });
	suiteDir = fs.mkdtempSync(path.join(repo, ".test-tmp", "tidy-run-safety-"));
});
afterAll(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	if (savedChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
	else process.env.PI_SUBAGENT_CHILD = savedChild;
	if (suiteDir) fs.rmSync(suiteDir, { recursive: true, force: true });
});

const mk = (topic: string, lessons: Note["lessons"]): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons });
/** Yesterday (local): a fixed date would in time turn the note into a `small` finding as well. */
const recent = new Date(Date.now() - 86_400_000).toLocaleDateString("sv-SE");
const signing = (n: number) => ({
	title: `첫 실기기 빌드가 서명에서 멈추면 재시도한다 ${n}`,
	meta: `${recent} · app · ${n % 2 ? "server" : "laptop"}`,
	body: "새 워크트리의 첫 실기기 설치는 codesign이 프로비저닝 프로필을 늦게 받아 실패하므로 같은 명령을 다시 실행한다.",
});
const schedule: Schedule = {
	owner: "server", time: "04:00", days: [], model: "anthropic/claude-sonnet-4-5", depth: "normal",
	deferIfActive: true, maxMinutes: 30, updated: "2026-12-01T00:00:00.000Z", updatedBy: "laptop",
};
const TRIGGER = { text: "autolearn:scheduled-tidy", source: "interactive" };
const stop = { message: { role: "assistant", stopReason: "stop" } };
const failed = { message: { role: "assistant", stopReason: "error", errorMessage: "401 unauthorized" } };

/** A vault with two similar lessons in one note, written an hour ago so nobody counts as working. */
async function env(name: string, config: Record<string, unknown> = {}, withSchedule = true) {
	const root = path.join(suiteDir, name);
	const agentDir = path.join(root, "agent");
	const vault = path.join(root, "vault");
	const dir = path.join(vault, "agent-lessons");
	fs.mkdirSync(path.join(dir, "topics"), { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault }, defaultVault: "vault", host: "server", ...config }));
	fs.writeFileSync(path.join(dir, "topics", "a.md"), serializeNote(mk("a", [signing(1), signing(2)])));
	const hourAgo = new Date(Date.now() - 3600_000);
	fs.utimesSync(path.join(dir, "topics", "a.md"), hourAgo, hourAgo);
	const dirs = await prepareDirs(fs.realpathSync(vault), dir);
	if (withSchedule) await updateTidyFile(dirs, (raw) => void (raw.schedule = schedule));
	return { root, agentDir, vault, dir, dirs, cwd: path.join(root, "work") };
}

function fakePi(flags: Record<string, unknown>, agentDir: string, cwd = agentDir) {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	// Like a team member: no timers are installed or removed for this fake session.
	process.env.PI_SUBAGENT_CHILD = "1";
	const handlers = new Map<string, ((e: any, c: any) => unknown)[]>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const sent: any[] = [];
	const notes: string[] = [];
	let connects = 0;
	let active: string[] = [];
	const pi = {
		on: (n: string, h: any) => void handlers.set(n, [...(handlers.get(n) ?? []), h]),
		registerTool: (t: any) => void tools.set(t.name, t),
		registerCommand: (n: string, c: any) => void commands.set(n, c),
		registerFlag: () => {},
		getFlag: (n: string) => flags[n],
		getActiveTools: () => active,
		setActiveTools: (a: string[]) => void (active = a),
		sendMessage: (m: any) => void sent.push(m),
		getCommands: () => [],
		events: { on: () => {}, emit: (channel: string) => void (channel === EMBEDDING_CONNECT && connects++) },
		setModel: async () => true,
		setThinkingLevel: () => {},
	};
	let aborted = 0;
	/** Answers of the next `ctx.isIdle()` calls; once used up the agent is idle. */
	const idle: boolean[] = [];
	const ctx: any = {
		cwd, hasUI: true, ui: { notify: (m: string) => void notes.push(m) }, isIdle: () => (idle.length ? idle.shift()! : true), abort: () => void aborted++,
		model: { provider: "anthropic", id: "claude-sonnet-4-5" },
		modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), getAvailable: () => [{ provider: "anthropic", id: "claude-sonnet-4-5" }] },
	};
	const emit = async (name: string, event: Record<string, unknown> = {}) => {
		let last: unknown;
		for (const h of handlers.get(name) ?? []) last = (await h({ type: name, ...event }, ctx)) ?? last;
		return last;
	};
	autolearn(pi as any);
	const command = (args: string) => commands.get("autolearn").handler(args, ctx);
	return { emit, tools, command, sent, notes, idle, active: () => active, aborted: () => aborted, connects: () => connects };
}

const until = async (cond: () => boolean) => {
	for (let i = 0; i < 100 && !cond(); i++) await Bun.sleep(20);
	expect(cond()).toBe(true);
};

// ---------------------------------------------------------------- claims in the vault

test("claim: only one of several concurrent starts wins, and a long run leaves ordinary lesson writes alone", async () => {
	const e = await env("claim-race", {}, false);
	const ids = Array.from({ length: 6 }, () => newTidyId());
	const results = await Promise.all(ids.map((id) => startTidy(e.dirs, { id, host: "h", kind: "auto", keys: [] })));
	expect(results.filter((r) => r.ok)).toHaveLength(1);
	const winner = ids[results.findIndex((r) => r.ok)];
	expect(readTidyClaim(e.dir)).toMatchObject({ id: winner, host: "h", kind: "auto", pid: process.pid });
	for (const r of results) if (!r.ok) expect(r.reason).toContain("진행 중");
	// The claim is only a record in the file: the folder lock is free, so a lesson can be recorded meanwhile.
	await recordLesson({ vaultPath: fs.realpathSync(e.vault), dir: e.dir, project: "p", host: "h" }, { action: "add", topic: "b", title: "다른 일반 기록", body: "정리가 도는 동안에도 기록할 수 있다.", description: "d" });
	expect(fs.existsSync(path.join(e.dir, "topics", "b.md"))).toBe(true);
	// The owner may start again (renew); nobody else can finish or drop it.
	expect(await finishTidy(e.dirs, "someone-else")).toBe(false);
	expect(await abandonTidy(e.dirs, "someone-else")).toBe(false);
	expect(readTidyClaim(e.dir)?.id).toBe(winner);
});

test("claim: a dead process, an expired lease and another machine's live claim", async () => {
	const e = await env("claim-stale", {}, false);
	const now = new Date("2026-12-10T00:00:00Z");
	// A claim by a process on this machine that no longer exists does not hold the run back.
	const gone = spawnSync(process.execPath, ["-e", "0"]).pid!;
	const old = newTidyId();
	await updateTidyFile(e.dirs, (raw) => {
		raw.running = { id: old, host: "h1", machine: require("node:os").hostname(), pid: gone, kind: "auto", at: now.toISOString(), until: new Date(now.getTime() + TIDY_LEASE_MS).toISOString(), keys: ["x"] };
	});
	expect(claimLive(readTidyClaim(e.dir)!, now)).toBe(false);
	const mine = newTidyId();
	expect((await startTidy(e.dirs, { id: mine, host: "h2", kind: "manual", keys: ["y"], now })).ok).toBe(true);
	// The old owner finishing late changes nothing: its claim was replaced.
	expect(await finishTidy(e.dirs, old)).toBe(false);
	expect(readTidyState(e.dir)).toBeUndefined();
	// Another machine's claim cannot be checked for liveness: it holds until its end time.
	await updateTidyFile(e.dirs, (raw) => {
		raw.running = { id: old, host: "other", machine: "some-other-machine", pid: 1, kind: "scheduled", at: now.toISOString(), until: new Date(now.getTime() + 600_000).toISOString(), keys: [] };
	});
	expect((await startTidy(e.dirs, { id: mine, host: "h2", kind: "manual", keys: [], now: new Date(now.getTime() + 300_000) })).ok).toBe(false);
	expect((await startTidy(e.dirs, { id: mine, host: "h2", kind: "manual", keys: [], now: new Date(now.getTime() + 601_000) })).ok).toBe(true);
});

test("claim: findings are reviewed only after finishTidy; a dropped run leaves them and waits an hour for automatic retries", async () => {
	const e = await env("claim-review", {}, false);
	const now = new Date("2026-12-10T00:00:00Z");
	const first = newTidyId();
	await startTidy(e.dirs, { id: first, host: "h", kind: "auto", keys: reviewedKeys([{ kind: "small", topic: "t", count: 1, newest: "" }]), now });
	// While running nothing is reviewed and no interval has started.
	expect(readTidyState(e.dir)).toBeUndefined();
	expect(await abandonTidy(e.dirs, first, now)).toBe(true);
	const afterFail = readTidyState(e.dir);
	expect(afterFail).toBeUndefined();
	const raw = readTidyFile(e.dir);
	expect(raw.running).toBeUndefined();
	expect(raw.failedAt).toBe(now.toISOString());
	expect(raw.reviewed).toBeUndefined();
	// An automatic run waits TIDY_RETRY_MS after a failure, then may retry; a manual run does not wait.
	expect(autoTidyWait(raw, new Date(now.getTime() + 60_000))).toContain("실패");
	expect(autoTidyWait(raw, new Date(now.getTime() + TIDY_RETRY_MS))).toBeUndefined();
	const second = newTidyId();
	expect((await startTidy(e.dirs, { id: second, host: "h", kind: "manual", keys: ["k1"], now: new Date(now.getTime() + 61_000) })).ok).toBe(true);
	expect(await finishTidy(e.dirs, second)).toBe(true);
	expect(readTidyState(e.dir)).toMatchObject({ host: "h", reviewed: ["k1"] });
	expect(readTidyFile(e.dir).failedAt).toBeUndefined();
	expect(autoTidyWait(readTidyFile(e.dir), new Date(now.getTime() + 3600_000))).toContain("24시간");
});

test("claim: the check runs on the file's latest content under the lock, and a refused start writes nothing", async () => {
	const e = await env("claim-check", {}, false);
	const before = fs.existsSync(path.join(e.dir, ".autolearn-tidy.json")) ? fs.readFileSync(path.join(e.dir, ".autolearn-tidy.json"), "utf8") : "";
	const refused = await startTidy(e.dirs, { id: newTidyId(), host: "h", kind: "auto", keys: [], eligible: () => "이미 끝남" });
	expect(refused).toEqual({ ok: false, reason: "이미 끝남" });
	const after = fs.existsSync(path.join(e.dir, ".autolearn-tidy.json")) ? fs.readFileSync(path.join(e.dir, ".autolearn-tidy.json"), "utf8") : "";
	expect(after).toBe(before);
	// Another process finished a tidy after this one looked: the check sees it.
	const id = newTidyId();
	await startTidy(e.dirs, { id, host: "other", kind: "auto", keys: [] });
	await finishTidy(e.dirs, id);
	const late = await startTidy(e.dirs, { id: newTidyId(), host: "h", kind: "auto", keys: [], eligible: (raw) => autoTidyWait(raw) });
	expect(late.ok).toBe(false);
});

// ---------------------------------------------------------------- the timer's run

test("off: no run starts, not even a forced one, and nothing is sent to the embedding server or written", async () => {
	const e = await env("off", { enabled: false });
	for (const flags of [{ "autolearn-tidy": e.dir }, { "autolearn-tidy": e.dir, "autolearn-tidy-now": true }]) {
		const f = fakePi(flags, e.agentDir);
		await f.emit("session_start");
		expect(f.active()).toEqual([]);
		expect(await f.emit("input", TRIGGER)).toEqual({ action: "handled" });
		expect(f.connects()).toBe(0);
	}
	expect(readTidyFile(e.dir).runs).toBeUndefined();
	expect(readTidyFile(e.dir).running).toBeUndefined();
	// Turning it on again lets the same forced run through (and it does ask for the embedding provider).
	fs.writeFileSync(path.join(e.agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault: e.vault }, defaultVault: "vault", host: "server" }));
	const on = fakePi({ "autolearn-tidy": e.dir, "autolearn-tidy-now": true }, e.agentDir);
	await on.emit("session_start");
	expect(((await on.emit("input", TRIGGER)) as any).action).toBe("transform");
	expect(on.connects()).toBeGreaterThan(0);
	await on.emit("message_end", stop);
	await on.emit("agent_settled", { aborted: false });
});

test("off: a switch made after the process started also stops the run before the embedding server is asked", async () => {
	const e = await env("off-late");
	const f = fakePi({ "autolearn-tidy": e.dir, "autolearn-tidy-now": true }, e.agentDir);
	await f.emit("session_start");
	expect(f.active()).toEqual(["lesson_search", "lesson_record"]);
	fs.writeFileSync(path.join(e.agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault: e.vault }, defaultVault: "vault", host: "server", enabled: false }));
	expect(await f.emit("input", TRIGGER)).toEqual({ action: "handled" });
	expect(f.connects()).toBe(0);
	expect(f.active()).toEqual([]);
	expect(readTidyFile(e.dir).running).toBeUndefined();
});

test("status says whether scheduled runs happen: not while off, forced runs included", async () => {
	const e = await env("status");
	fs.mkdirSync(e.cwd, { recursive: true });
	const text = async () => {
		const f = fakePi({}, e.agentDir, e.cwd);
		await f.emit("session_start");
		await f.command("status");
		return f.notes.join("\n");
	};
	expect(await text()).toContain("scheduled run: vault/agent-lessons: 이 기기가 담당, 예약 시각에 실행함");
	fs.writeFileSync(path.join(e.agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault: e.vault }, defaultVault: "vault", host: "server", enabled: false }));
	expect(await text()).toContain("scheduled run: vault/agent-lessons: 실행하지 않음 — autolearn이 꺼져 있음 (강제 실행과 임베딩 포함)");
});

test("a model error leaves the findings for the next firing: failed is not turned into nothing", async () => {
	const e = await env("fail-retry");
	const a = fakePi({ "autolearn-tidy": e.dir }, e.agentDir);
	await a.emit("session_start");
	expect(((await a.emit("input", TRIGGER)) as any).action).toBe("transform");
	expect(readTidyClaim(e.dir)).toMatchObject({ kind: "scheduled", host: "server" });
	await a.emit("message_end", failed);
	await a.emit("agent_settled", { aborted: false });
	expect(parseRuns(readTidyFile(e.dir).runs)).toMatchObject([{ status: "failed", reason: "401 unauthorized" }]);
	expect(readTidyClaim(e.dir)).toBeUndefined();
	expect(readTidyState(e.dir)).toBeUndefined();
	// The later firing the same day tidies the same findings again, and success then confirms them.
	const b = fakePi({ "autolearn-tidy": e.dir }, e.agentDir);
	await b.emit("session_start");
	expect(((await b.emit("input", TRIGGER)) as any).action).toBe("transform");
	await b.emit("message_end", stop);
	await b.emit("agent_settled", { aborted: false });
	expect(parseRuns(readTidyFile(e.dir).runs).map((r) => r.status)).toEqual(["failed", "ok"]);
	expect(readTidyState(e.dir)!.reviewed).toHaveLength(1);
	expect(readTidyClaim(e.dir)).toBeUndefined();
	// Done for today: the third firing does nothing and records nothing.
	const c = fakePi({ "autolearn-tidy": e.dir }, e.agentDir);
	await c.emit("session_start");
	expect(await c.emit("input", TRIGGER)).toEqual({ action: "handled" });
	expect(parseRuns(readTidyFile(e.dir).runs)).toHaveLength(2);
});

test("an aborted run, a run cut off by exit and a run that never got an answer are not successes", async () => {
	const e = await env("not-success");
	const attempt = async (end: (f: ReturnType<typeof fakePi>) => Promise<void>) => {
		const f = fakePi({ "autolearn-tidy": e.dir, "autolearn-tidy-now": true }, e.agentDir);
		await f.emit("session_start");
		expect(((await f.emit("input", TRIGGER)) as any).action).toBe("transform");
		await end(f);
		expect(readTidyClaim(e.dir)).toBeUndefined();
		expect(readTidyState(e.dir)).toBeUndefined();
		return parseRuns(readTidyFile(e.dir).runs).at(-1);
	};
	expect(await attempt(async (f) => void (await f.emit("message_end", stop), await f.emit("agent_settled", { aborted: true })))).toMatchObject({ status: "failed", reason: "중단됨" });
	expect(await attempt(async (f) => void (await f.emit("message_end", stop), await f.emit("session_shutdown", { reason: "quit" })))).toMatchObject({ status: "failed", reason: "실행이 끝나기 전에 pi가 종료됨" });
	expect(await attempt(async (f) => void (await f.emit("agent_settled", { aborted: false })))).toMatchObject({ status: "failed", reason: "모델이 끝까지 답하지 않음" });
	// An error that pi's own retry got past does not make the run fail.
	const f = fakePi({ "autolearn-tidy": e.dir, "autolearn-tidy-now": true }, e.agentDir);
	await f.emit("session_start");
	await f.emit("input", TRIGGER);
	await f.emit("message_end", failed);
	await f.emit("message_end", stop);
	await f.emit("agent_settled", { aborted: false });
	expect(parseRuns(readTidyFile(e.dir).runs).at(-1)).toMatchObject({ status: "ok" });
	expect(readTidyState(e.dir)!.reviewed).toHaveLength(1);
});

test("two triggers at once, or two processes at once, start one run", async () => {
	const e = await env("concurrent");
	const a = fakePi({ "autolearn-tidy": e.dir }, e.agentDir);
	await a.emit("session_start");
	const twice = (await Promise.all([a.emit("input", TRIGGER), a.emit("input", TRIGGER)])) as any[];
	expect(twice.map((r) => r.action).sort()).toEqual(["handled", "transform"]);
	await a.emit("message_end", stop);
	await a.emit("agent_settled", { aborted: false });
	expect(parseRuns(readTidyFile(e.dir).runs)).toHaveLength(1);

	// A second day's findings, claimed by two processes that both passed the earlier checks.
	fs.writeFileSync(path.join(e.dir, "topics", "a.md"), serializeNote(mk("a", [signing(3), signing(4)])));
	const hourAgo = new Date(Date.now() - 3600_000);
	fs.utimesSync(path.join(e.dir, "topics", "a.md"), hourAgo, hourAgo);
	await updateTidyFile(e.dirs, (raw) => void (raw.runs = []));
	const b = fakePi({ "autolearn-tidy": e.dir }, e.agentDir);
	const c = fakePi({ "autolearn-tidy": e.dir }, e.agentDir);
	await Promise.all([b.emit("session_start"), c.emit("session_start")]);
	const both = (await Promise.all([b.emit("input", TRIGGER), c.emit("input", TRIGGER)])) as any[];
	expect(both.map((r) => r.action).sort()).toEqual(["handled", "transform"]);
	const winner = both[0].action === "transform" ? b : c;
	await winner.emit("message_end", stop);
	await winner.emit("agent_settled", { aborted: false });
	expect(parseRuns(readTidyFile(e.dir).runs).map((r) => r.status)).toEqual(["ok"]);
});

test("the timer's run does not start while a session's tidy is running, and says nothing is done", async () => {
	const e = await env("overlap");
	const id = newTidyId();
	await startTidy(e.dirs, { id, host: "laptop", kind: "manual", keys: [] });
	const f = fakePi({ "autolearn-tidy": e.dir, "autolearn-tidy-now": true }, e.agentDir);
	await f.emit("session_start");
	expect(await f.emit("input", TRIGGER)).toEqual({ action: "handled" });
	expect(readTidyClaim(e.dir)?.id).toBe(id);
	expect(readTidyFile(e.dir).runs).toBeUndefined();
});

// ---------------------------------------------------------------- tidy turns inside a session

async function session(name: string, config: Record<string, unknown> = {}) {
	const e = await env(name, config, false);
	fs.mkdirSync(e.cwd, { recursive: true });
	const f = fakePi({}, e.agentDir, e.cwd);
	await f.emit("session_start");
	return { e, f };
}

test("/autolearn tidy: reviewed only after the turn succeeds; an error or an abort lets the next request run again", async () => {
	const { e, f } = await session("manual");
	await f.command("tidy");
	expect(f.sent).toHaveLength(1);
	expect(readTidyClaim(e.dir)).toMatchObject({ kind: "manual" });
	// A second request while it runs is refused, and nothing is reviewed yet.
	await f.command("tidy");
	expect(f.sent).toHaveLength(1);
	expect(readTidyState(e.dir)).toBeUndefined();
	await f.emit("message_end", failed);
	await f.emit("agent_settled", { aborted: false });
	await until(() => !readTidyClaim(e.dir));
	expect(readTidyState(e.dir)).toBeUndefined();

	await f.command("tidy");
	expect(f.sent).toHaveLength(2);
	await f.emit("message_end", stop);
	await f.emit("agent_settled", { aborted: true });
	await until(() => !readTidyClaim(e.dir));
	expect(readTidyState(e.dir)).toBeUndefined();

	await f.command("tidy");
	expect(f.sent).toHaveLength(3);
	await f.emit("message_end", stop);
	await f.emit("agent_settled", { aborted: false });
	await until(() => !!readTidyState(e.dir));
	expect(readTidyState(e.dir)!.reviewed).toHaveLength(1);
	expect(readTidyClaim(e.dir)).toBeUndefined();
});

test("/autolearn tidy while another host or the timer is tidying: refused with the reason, nothing sent", async () => {
	const { e, f } = await session("manual-busy");
	const id = newTidyId();
	await startTidy(e.dirs, { id, host: "server", kind: "scheduled", keys: [] });
	await f.command("tidy");
	expect(f.sent).toHaveLength(0);
	expect(f.notes.join("\n")).toContain("정리를 시작하지 않았습니다");
	expect(f.notes.join("\n")).toContain("server에서 정리(scheduled)");
	expect(readTidyClaim(e.dir)?.id).toBe(id);
});

test("an automatic tidy in a session: claimed before the turn, dropped when it fails, retried after the wait", async () => {
	const { e, f } = await session("auto");
	const settle = { entries: [], continue: false, outcome: "completed" };
	const r = (await f.emit("agent_before_settle", settle)) as any;
	expect(r.continue).toBe(true);
	expect(readTidyClaim(e.dir)).toMatchObject({ kind: "auto" });
	// A manual request in the same session does not start a second run.
	await f.command("tidy");
	expect(f.sent).toHaveLength(0);
	await f.emit("message_end", failed);
	await f.emit("agent_settled", { aborted: false });
	await until(() => !readTidyClaim(e.dir));
	expect(readTidyState(e.dir)).toBeUndefined();
	expect(autoTidyWait(readTidyFile(e.dir))).toContain("실패");
	// A new session right after does not retry automatically (an hour's wait) ...
	const g = fakePi({}, e.agentDir, e.cwd);
	await g.emit("session_start");
	expect(await g.emit("agent_before_settle", settle)).toBeUndefined();
	// ... but after the wait it does, and success is confirmed.
	await updateTidyFile(e.dirs, (raw) => void (raw.failedAt = new Date(Date.now() - TIDY_RETRY_MS - 1000).toISOString()));
	const h = fakePi({}, e.agentDir, e.cwd);
	await h.emit("session_start");
	expect(((await h.emit("agent_before_settle", settle)) as any).continue).toBe(true);
	await h.emit("message_end", stop);
	await h.emit("agent_settled", { aborted: false });
	await until(() => !!readTidyState(e.dir));
	expect(readTidyFile(e.dir).failedAt).toBeUndefined();
});

test("exiting a session during its tidy turn gives the findings back", async () => {
	const { e, f } = await session("exit");
	await f.command("tidy");
	expect(readTidyClaim(e.dir)).toBeDefined();
	await f.emit("message_end", stop);
	await f.emit("session_shutdown", { reason: "quit" });
	expect(readTidyClaim(e.dir)).toBeUndefined();
	expect(readTidyState(e.dir)).toBeUndefined();
});

// ---------------------------------------------------------------- a tidy start that is called off, and one right after another

test("a manual tidy called off because the agent got busy leaves no failure and no wait", async () => {
	const { e, f } = await session("withdraw-manual");
	// Idle at the first check, busy once the claim has been written.
	f.idle.push(true, false);
	await f.command("tidy");
	expect(f.sent).toHaveLength(0);
	expect(f.notes.join("\n")).toContain("작업 중입니다");
	expect(readTidyClaim(e.dir)).toBeUndefined();
	expect(readTidyFile(e.dir).failedAt).toBeUndefined();
	expect(autoTidyWait(readTidyFile(e.dir))).toBeUndefined();
	// The request can be repeated at once.
	await f.command("tidy");
	expect(f.sent).toHaveLength(1);
});

test("an automatic tidy called off because a capture turn began is tried again at the next settle, not an hour later", async () => {
	const { e, f } = await session("withdraw-auto", { autoContinue: true, minToolCalls: 1 });
	const settle = { entries: [], continue: false, outcome: "completed" };
	const first = f.emit("agent_before_settle", settle);
	for (let i = 0; i < 4; i++) await Promise.resolve();
	// While the first check reads the vault and writes its claim, a capture turn is requested.
	await f.emit("tool_execution_end");
	expect(((await f.emit("agent_before_settle", settle)) as any).continue).toBe(true);
	expect(await first).toBeUndefined();
	expect(readTidyClaim(e.dir)).toBeUndefined();
	expect(readTidyFile(e.dir).failedAt).toBeUndefined();
	await f.emit("message_end", stop);
	await f.emit("agent_settled", { aborted: false });
	const next = (await f.emit("agent_before_settle", settle)) as any;
	expect(next?.continue).toBe(true);
	expect(readTidyClaim(e.dir)).toMatchObject({ kind: "auto" });
});

test("a request right after a tidy turn ended sees the confirmed state, for a success and for a failure", async () => {
	const { e, f } = await session("settle-race");
	await f.command("tidy");
	expect(f.sent).toHaveLength(1);
	await f.emit("message_end", stop);
	await f.emit("agent_settled", { aborted: false });
	// No waiting for the confirmation write: the pair counts as reviewed, so no second turn starts.
	await f.command("tidy");
	expect(f.sent).toHaveLength(1);
	expect(f.notes.join("\n")).toContain("정리할 교훈이 없습니다");
	expect(readTidyState(e.dir)!.reviewed).toHaveLength(1);

	// A failure is dropped before the next request is judged: a manual request runs at once, and the failure stays recorded.
	const { e: e2, f: g } = await session("settle-race-failed");
	await g.command("tidy");
	await g.emit("message_end", failed);
	await g.emit("agent_settled", { aborted: false });
	await g.command("tidy");
	expect(g.sent).toHaveLength(2);
	expect(readTidyFile(e2.dir).failedAt).toBeDefined();
});

// ---------------------------------------------------------------- merging between topics inside a tidy turn

/** Two topics with the same lesson, the second one private. */
async function twoTopics(name: string, withSchedule: boolean) {
	const e = await env(name, {}, withSchedule);
	const topics = path.join(e.dir, "topics");
	fs.writeFileSync(path.join(topics, "a.md"), serializeNote(mk("a", [signing(1)])));
	fs.writeFileSync(path.join(topics, "b.md"), serializeNote(mk("b", [signing(2)])));
	fs.chmodSync(path.join(topics, "a.md"), 0o644);
	fs.chmodSync(path.join(topics, "b.md"), 0o600);
	const old = new Date(Date.now() - 3600_000);
	for (const f of ["a.md", "b.md"]) fs.utimesSync(path.join(topics, f), old, old);
	fs.mkdirSync(e.cwd, { recursive: true });
	return { e, mode: (t: string) => fs.statSync(path.join(topics, `${t}.md`)).mode & 0o777 };
}
const merge = (title: string) => ({ action: "replace", topic: "a", title, body: "새 워크트리의 첫 실기기 설치는 서명이 늦어 실패하므로 같은 명령을 다시 실행한다." });

test("a session's tidy turn narrows the note that takes in a lesson of another topic, and only during the turn", async () => {
	const { e, mode } = await twoTopics("merge-session", false);
	const f = fakePi({}, e.agentDir, e.cwd);
	await f.emit("session_start");
	const record = f.tools.get("lesson_record");
	await f.command("tidy");
	expect(f.sent).toHaveLength(1);
	await record.execute("1", merge(signing(1).title));
	expect(mode("a")).toBe(0o600);
	await f.emit("message_end", stop);
	await f.emit("agent_settled", { aborted: false });
	await until(() => !!readTidyState(e.dir));
	// After the turn the same call is an ordinary replace: the note keeps the mode it has.
	fs.chmodSync(path.join(e.dir, "topics", "a.md"), 0o644);
	await record.execute("2", merge(signing(1).title));
	expect(mode("a")).toBe(0o644);
});

test("a scheduled tidy run narrows the note that takes in a lesson of another topic", async () => {
	const { e, mode } = await twoTopics("merge-scheduled", true);
	const f = fakePi({ "autolearn-tidy": e.dir }, e.agentDir);
	await f.emit("session_start");
	expect(((await f.emit("input", TRIGGER)) as any).action).toBe("transform");
	await f.tools.get("lesson_record").execute("1", merge(signing(1).title));
	expect(mode("a")).toBe(0o600);
	await f.emit("message_end", stop);
	await f.emit("agent_settled", { aborted: false });
});
