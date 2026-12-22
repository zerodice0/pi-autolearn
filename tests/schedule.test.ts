// Scheduled tidy (docs/LESSONS.md section 13): settings, decisions, timer files, the setup wizard and
// the run the timer starts, with index.ts wired to a fake pi.
import { test, expect, beforeAll, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import autolearn from "../index.ts";
import {
	auditLessons, startTidy, finishTidy, newTidyId, reviewedKeys, knownHosts, newestNoteMtime, prepareDirs, readTidyFile, readTidyState, serializeNote, updateTidyFile,
} from "../lessons.ts";
import type { Note } from "../lessons.ts";
import {
	decideRun, daysLabel, installTimer, installedTimerFiles, launchdPlist, overdue, parseDays, parseRuns, parseSchedule, parseTime,
	nextFiring, recentlyActive, runSummary, type Schedule, slots, systemdUnits, timerCurrent, timerFiles, timerName, type TimerSpec, uninstallTimer, withRun,
	installedTimers, lastScheduled, timerMarker, classifyError, switchesToFallback,
} from "../schedule.ts";
import { scheduleWizard, type WizardInput } from "../wizard.ts";

const repo = path.resolve(import.meta.dir, "..");
let suiteDir: string;
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => {
	fs.mkdirSync(path.join(repo, ".test-tmp"), { recursive: true });
	suiteDir = fs.mkdtempSync(path.join(repo, ".test-tmp", "schedule-"));
});
afterAll(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	if (suiteDir) fs.rmSync(suiteDir, { recursive: true, force: true });
});

const base: Schedule = {
	owner: "server", time: "04:00", days: [], model: "anthropic/claude-sonnet-4-5", thinking: "medium", depth: "normal",
	deferIfActive: true, maxMinutes: 30, updated: "2026-12-01T00:00:00.000Z", updatedBy: "laptop",
};

test("settings: times, days and stored schedules are parsed and checked", () => {
	expect(["4:00", "04:00", "0400", "23:59"].map(parseTime)).toEqual(["04:00", "04:00", "04:00", "23:59"]);
	expect(["24:00", "4:60", "four", ""].map(parseTime)).toEqual([undefined, undefined, undefined, undefined]);
	expect(parseDays("매일")).toEqual([]);
	expect(parseDays("평일")).toEqual([1, 2, 3, 4, 5]);
	expect(parseDays("weekend")).toEqual([0, 6]);
	expect(parseDays("금, 월요일,수")).toEqual([1, 3, 5]);
	expect(parseDays("mon,Wednesday")).toEqual([1, 3]);
	expect(parseDays("월,someday")).toBeUndefined();
	expect([[], [1, 2, 3, 4, 5], [0, 6], [1, 3]].map(daysLabel)).toEqual(["매일", "평일", "주말", "월,수"]);
	expect(parseSchedule({ owner: "a", time: "4:00", model: "p/m" })).toEqual({
		owner: "a", time: "04:00", days: [], model: "p/m", depth: "normal", deferIfActive: true, maxMinutes: 30, updated: "", updatedBy: "",
	});
	expect(parseSchedule({ ...base, thinking: "huge", depth: "x", maxMinutes: 2, days: [9, 1, 1] })).toMatchObject({ depth: "normal", maxMinutes: 30, days: [1] });
	expect(parseSchedule({ ...base, thinking: "huge" })).not.toHaveProperty("thinking");
	expect(parseSchedule({ ...base, model: "" })).toBeUndefined();
	expect(parseSchedule("x")).toBeUndefined();
	expect(parseSchedule({ ...base, fallback: "openai-codex/gpt-6.2-sol", fallbackThinking: "xhigh" })).toMatchObject({ fallback: "openai-codex/gpt-6.2-sol", fallbackThinking: "xhigh" });
	// A fallback that is the scheduled model or not a plain name is dropped, with its thinking level.
	for (const fallback of [base.model, "p/m\nx", ""]) {
		const sc = parseSchedule({ ...base, fallback, fallbackThinking: "high" });
		expect(sc).not.toHaveProperty("fallback");
		expect(sc).not.toHaveProperty("fallbackThinking");
	}
	// Values from the synced file end up in timer files and a command line: only plain names pass.
	for (const model of ["p/m\nExecStart=/bin/sh", "-p/m", "p/m x", 'p/"m', "noslash"]) expect(parseSchedule({ ...base, model })).toBeUndefined();
	for (const owner of ["a b", "a\nb", "-x", ""]) expect(parseSchedule({ ...base, owner })).toBeUndefined();
	for (const model of ["amazon-bedrock/anthropic.claude-sonnet-4-5:0", "openrouter/~anthropic/claude-latest", "cloudflare-workers-ai/@cf/meta/llama"])
		expect(parseSchedule({ ...base, model })?.model).toBe(model);
	expect(parseRuns([{ at: "t", host: "h", status: "ok", findings: 3, changes: { replace: 2, bad: "x" } }, { host: "h" }])).toEqual([
		{ at: "t", host: "h", status: "ok", findings: 3, changes: { replace: 2 } },
	]);
	const many = Array.from({ length: 35 }, (_, i) => ({ at: String(i), host: "h", status: "ok" as const }));
	expect(withRun(many, { at: "new", host: "h", status: "ok" }).map((r) => r.at)).toEqual([...many.slice(-29).map((r) => r.at), "new"]);
});

test("decide: owner only, once a day, put off while someone works and given up after three tries", () => {
	const now = new Date(2026, 11, 2, 5, 0);
	const at = (h: number, status: string) => ({ at: new Date(2026, 11, 2, h).toISOString(), host: "server", status } as any);
	const d = (over: Partial<Parameters<typeof decideRun>[0]>) => decideRun({ schedule: base, host: "server", runs: [], now, active: false, ...over });
	expect(d({})).toEqual({ run: true });
	expect(d({ host: "laptop" })).toMatchObject({ run: false, record: false, reason: "정리 담당 기기는 server입니다" });
	expect(d({ host: "laptop", force: true })).toEqual({ run: true });
	expect(d({ runs: [at(4, "ok")] })).toMatchObject({ run: false, record: false });
	// The tries after a 23:00 firing pass midnight and still belong to that firing.
	const late = { ...base, time: "23:00" };
	const sat2300 = new Date(2026, 11, 5, 23, 5).toISOString();
	expect(decideRun({ schedule: late, host: "server", runs: [{ at: sat2300, host: "server", status: "ok" }], now: new Date(2026, 11, 6, 0, 0), active: false })).toMatchObject({ run: false, record: false });
	expect(decideRun({ schedule: late, host: "server", runs: [{ at: new Date(2026, 11, 6, 0, 1).toISOString(), host: "server", status: "ok" }], now: new Date(2026, 11, 6, 23, 0), active: false })).toEqual({ run: true });
	const deferredLate = [23, 24, 25].map((h) => ({ at: new Date(2026, 11, 5, h, 0).toISOString(), host: "server", status: "deferred" as const }));
	expect(decideRun({ schedule: late, host: "server", runs: deferredLate, now: new Date(2026, 11, 6, 2, 0), active: true })).toMatchObject({ status: "skipped" });
	expect(lastScheduled({ ...base, time: "22:30", days: [6] }, new Date(2026, 11, 7, 1, 0))).toEqual(new Date(2026, 11, 5, 22, 30));
	expect(d({ runs: [at(4, "failed")] })).toEqual({ run: true });
	// A run on another day or by another host does not count.
	expect(d({ runs: [{ ...at(4, "ok"), at: new Date(2026, 11, 1, 4).toISOString() }, { ...at(4, "ok"), host: "laptop" }] })).toEqual({ run: true });
	expect(d({ active: true })).toMatchObject({ run: false, status: "deferred", record: true });
	expect(d({ active: true, runs: [at(4, "deferred"), at(5, "deferred"), at(6, "deferred")] })).toMatchObject({ run: false, status: "skipped", record: true });
	expect(d({ active: true, schedule: { ...base, deferIfActive: false } })).toEqual({ run: true });
	const t = now.getTime();
	expect(recentlyActive(t - 10 * 60_000, 0, t)).toBe(true);
	expect(recentlyActive(undefined, t - 29 * 60_000, t)).toBe(true);
	expect(recentlyActive(t - 31 * 60_000, t - 40 * 60_000, t)).toBe(false);
	expect(recentlyActive(undefined, 0, t)).toBe(false);
	// A note from a host whose clock runs far ahead is not "now".
	expect(recentlyActive(undefined, t + 3600_000, t)).toBe(false);
	// Daily: a scheduled time more than three days ago with no finished run since.
	const saved = { ...base, updated: new Date(2026, 10, 30, 12).toISOString() };
	expect(overdue(saved, [], new Date(2026, 11, 3, 12))).toBe(false);
	expect(overdue(saved, [], new Date(2026, 11, 4, 5))).toBe(true);
	expect(overdue(saved, [{ at: new Date(2026, 11, 1, 4, 10).toISOString(), host: "server", status: "nothing" }], new Date(2026, 11, 4, 5))).toBe(false);
	expect(overdue(saved, [{ at: new Date(2026, 11, 1, 4, 10).toISOString(), host: "server", status: "failed" }], new Date(2026, 11, 4, 5))).toBe(true);
	// Weekly (Saturday): no warning on the days in between, only when a Saturday was missed.
	const weekly = { ...saved, days: [6] };
	const sat = { at: new Date(2026, 11, 5, 4, 10).toISOString(), host: "server", status: "ok" as const };
	expect(overdue(weekly, [sat], new Date(2026, 11, 11, 12))).toBe(false);
	expect(overdue(weekly, [sat], new Date(2026, 11, 15, 12))).toBe(true);
	const ok = runSummary({ at: new Date(2026, 11, 2, 4, 12).toISOString(), host: "server", status: "ok", findings: 18, changes: { replace: 5, delete: 4, move: 1 } });
	expect(ok).toBe("교훈 정리(server, 12-02 04:12): 후보 18건 검토, 고침 5건, 지움 4건, 옮김 1건");
	expect(runSummary({ at: new Date(2026, 11, 2, 4, 0).toISOString(), host: "server", status: "ok", findings: 2, changes: {} })).toEndWith("후보 2건 검토, 바꾼 교훈 없음");
	expect(runSummary({ at: new Date(2026, 11, 2, 4, 0).toISOString(), host: "server", status: "failed", reason: "401" })).toEndWith("실패 — 401");
	expect(runSummary({ at: new Date(2026, 11, 2, 4, 0).toISOString(), host: "server", status: "ok", findings: 3, changes: { replace: 1 }, model: "o/b", fallbackFrom: "a/a", fallbackReason: "사용량 소진" }))
		.toEndWith("후보 3건 검토, 고침 1건 [주 모델 a/a: 사용량 소진 → 대체 모델 o/b]");
	const kinds = {
		quota: ["You have hit your usage limit. Try again later.", '{"type":"error","error":{"type":"insufficient_quota"}}', "billing hard limit"],
		rate_limit: ["429 Too Many Requests", "rate_limit_error: rate limit exceeded"],
		overloaded: ["529 overloaded_error", "503 Service Unavailable"],
		auth: ["401 Unauthorized", "OAuth token expired; please login again"],
		outage: ["fetch failed: ECONNRESET", "500 Internal Server Error", "request timed out"],
		request: ["400 invalid_request_error: prompt is too long", "context_length_exceeded"],
		other: ["something odd"],
	} as const;
	for (const [kind, messages] of Object.entries(kinds)) for (const m of messages) expect([m, classifyError(m)]).toEqual([m, kind]);
	expect(switchesToFallback("quota") && switchesToFallback("auth") && switchesToFallback("other")).toBe(true);
	expect(switchesToFallback("request")).toBe(false);
});

const spec = (over: Partial<TimerSpec> = {}): TimerSpec => ({
	name: timerName("My Vault", "agent-lessons", "/v/My Vault/agent-lessons"),
	description: "pi-autolearn scheduled tidy of My Vault/agent-lessons",
	argv: ["/home/u/.pi/agent/bin/pi", "-p", "--model", "p/m", "-e", "/x/index.ts", "--autolearn-tidy", "/v/My Vault/agent-lessons", "--", "autolearn:scheduled-tidy"],
	cwd: "/v/My Vault/agent-lessons",
	env: { PATH: "/n/bin:/usr/bin:/bin", PI_CODING_AGENT_DIR: "/home/u/agent$x" },
	marker: { dir: "/v/My Vault/agent-lessons", agentDir: "/home/u/.pi/agent" },
	log: "/home/u/.pi/agent/autolearn/x.log",
	slots: slots({ ...base, time: "22:30", days: [6] }),
	maxMinutes: 30,
	...over,
});

test("timers: firings past midnight move to the next day; systemd and launchd files quote paths with spaces", () => {
	expect(timerName("My Vault", "agent-lessons", "/v/My Vault/agent-lessons")).toMatch(/^pi-autolearn-tidy-my-vault-agent-lessons-[0-9a-f]{8}$/);
	// Names that fold alike still get different timers.
	expect(timerName("메모", "교훈", "/a")).not.toBe(timerName("노트", "정리", "/b"));
	expect(timerName("메모", "교훈", "/a")).toMatch(/^pi-autolearn-tidy-lessons-/);
	expect(slots({ ...base, time: "22:30", days: [6] })).toEqual([
		{ hour: 22, minute: 30, days: [6] }, { hour: 23, minute: 30, days: [6] }, { hour: 0, minute: 30, days: [0] }, { hour: 1, minute: 30, days: [0] },
	]);
	expect(slots({ ...base, deferIfActive: false })).toEqual([{ hour: 4, minute: 0, days: [] }]);
	// Saturday 2026-12-05 23:00 → the next firing is 23:30 the same day; on Sunday 02:00 it is Saturday again.
	const sat = slots({ ...base, time: "22:30", days: [6] });
	expect(nextFiring(sat, new Date(2026, 11, 5, 23, 0))).toEqual(new Date(2026, 11, 5, 23, 30));
	expect(nextFiring(sat, new Date(2026, 11, 6, 2, 0))).toEqual(new Date(2026, 11, 12, 22, 30));
	expect(nextFiring(slots(base), new Date(2026, 11, 6, 4, 30))).toEqual(new Date(2026, 11, 6, 5, 0));
	const u = systemdUnits(spec({ argv: ["/a b/pi", "100%", "$HOME", 'q"x'] }));
	expect(u.service).toContain('ExecStart="/a b/pi" "100%%" "$$HOME" "q\\"x"');
	expect(u.service).toContain('Environment="PATH=/n/bin:/usr/bin:/bin"');
	expect(u.service).toContain('Environment="PI_CODING_AGENT_DIR=/home/u/agent$x"');
	expect(() => systemdUnits(spec({ argv: ["/p", "a\nExecStart=/bin/sh"] }))).toThrow(/control character/);
	expect(() => launchdPlist(spec({ cwd: "/a\u0007" }))).toThrow(/control character/);
	expect(u.service).toContain("WorkingDirectory=/v/My Vault/agent-lessons");
	expect(u.service).toContain("TimeoutStartSec=40min");
	expect(u.timer.match(/^OnCalendar=.*$/gm)).toEqual([
		"OnCalendar=Sat *-*-* 22:30:00", "OnCalendar=Sat *-*-* 23:30:00", "OnCalendar=Sun *-*-* 00:30:00", "OnCalendar=Sun *-*-* 01:30:00",
	]);
	expect(systemdUnits(spec({ slots: slots(base) })).timer).toContain("OnCalendar=*-*-* 04:00:00\nOnCalendar=*-*-* 05:00:00");
	const plist = launchdPlist(spec({ argv: ["/p", "a&b<c>"] }));
	expect(plist).toContain("<string>a&amp;b&lt;c&gt;</string>");
	expect(plist).toMatch(/<key>Label<\/key><string>dev\.pi-autolearn\.tidy-my-vault-agent-lessons-[0-9a-f]{8}<\/string>/);
	expect(plist.match(/<key>Weekday<\/key><integer>0<\/integer><key>Hour<\/key><integer>0<\/integer><key>Minute<\/key><integer>30<\/integer>/g)).toHaveLength(1);
	expect(launchdPlist(spec({ slots: slots(base) }))).not.toContain("Weekday");
});

test("timers: install writes the files and enables them, a changed setting is no longer current, uninstall removes them", () => {
	const home = path.join(suiteDir, "home");
	const saved = process.env.XDG_CONFIG_HOME;
	delete process.env.XDG_CONFIG_HOME;
	try {
		for (const kind of ["systemd", "launchd"] as const) {
			const calls: string[] = [];
			const run = (cmd: string, args: string[]) => {
				calls.push(`${cmd} ${args.join(" ")}`);
				return cmd === "loginctl" ? "Linger=no\n" : "";
			};
			// A path with "--" (not allowed inside an XML comment) and a backslash still round-trips through the marker.
			const t = spec({ log: path.join(home, "logs", "x.log"), marker: { dir: "/v/a--b\\c", agentDir: "/home/u/.pi/agent" } });
			expect(timerCurrent(kind, t, home)).toBe(false);
			const warnings = installTimer(kind, t, run, home);
			expect(timerCurrent(kind, t, home)).toBe(true);
			expect(timerCurrent(kind, { ...t, argv: [...t.argv, "--thinking", "high"] }, home)).toBe(false);
			expect(installedTimerFiles(kind, t.name, home)).toEqual(timerFiles(kind, t, home).map((x) => x.file));
			if (kind === "systemd") {
				expect(calls).toContain(`systemctl --user enable --now ${t.name}.timer`);
				expect(warnings[0]).toContain("loginctl enable-linger");
				expect(timerFiles(kind, t, home)[0].file).toBe(path.join(home, ".config/systemd/user", `${t.name}.service`));
			} else {
				expect(calls.some((c) => c.startsWith("launchctl bootstrap gui/"))).toBe(true);
				expect(warnings).toEqual([]);
			}
			expect(installedTimers(kind, home)).toEqual([t.name]);
			expect(timerMarker(kind, t.name, home)).toEqual(t.marker);
			expect(uninstallTimer(kind, t.name, run, home)).toBe(true);
			expect(installedTimers(kind, home)).toEqual([]);
			expect(installedTimerFiles(kind, t.name, home)).toEqual([]);
			expect(uninstallTimer(kind, t.name, run, home)).toBe(false);
		}
	} finally {
		if (saved !== undefined) process.env.XDG_CONFIG_HOME = saved;
	}
});

const mk = (topic: string, lessons: Note["lessons"]): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons });
/** Yesterday (local): a fixed date would in time turn the note into a `small` finding as well. */
const recent = new Date(Date.now() - 86_400_000).toLocaleDateString("sv-SE");
const signing = (n: number) => ({
	title: `첫 실기기 빌드가 서명에서 멈추면 재시도한다 ${n}`,
	meta: `${recent} · app · ${n % 2 ? "server" : "laptop"}`,
	body: "새 워크트리의 첫 실기기 설치는 codesign이 프로비저닝 프로필을 늦게 받아 실패하므로 같은 명령을 다시 실행한다.",
});

test("lessons: the tidy file keeps schedule and runs when a tidy is claimed; audit limits pairs; hosts and newest note", async () => {
	const vault = fs.realpathSync(fs.mkdirSync(path.join(suiteDir, "keep"), { recursive: true }) ?? path.join(suiteDir, "keep"));
	const dirs = await prepareDirs(vault, path.join(vault, "agent-lessons"));
	await updateTidyFile(dirs, (raw) => {
		raw.schedule = base;
		raw.runs = [{ at: "x", host: "server", status: "ok" }];
	});
	{
		const id = newTidyId();
		await startTidy(dirs, { id, host: "laptop", kind: "auto", keys: reviewedKeys([]), now: new Date("2026-12-02T00:00:00Z") });
		await finishTidy(dirs, id);
	}
	const raw = readTidyFile(dirs.dir);
	expect(raw.schedule).toEqual(base);
	expect(raw.runs).toHaveLength(1);
	expect(readTidyState(dirs.dir)).toEqual({ last: "2026-12-02T00:00:00.000Z", host: "laptop", reviewed: [] });
	const notes = [mk("a", Array.from({ length: 6 }, (_, i) => signing(i)))];
	expect(auditLessons(notes).filter((f) => f.kind === "similar")).toHaveLength(12);
	expect(auditLessons(notes, new Date(), { maxPairs: 3 }).filter((f) => f.kind === "similar")).toHaveLength(3);
	expect(knownHosts(notes)).toEqual(["laptop", "server"]);
	expect(newestNoteMtime(dirs.dir)).toBe(0);
	fs.writeFileSync(path.join(dirs.topics, "a.md"), serializeNote(notes[0]));
	expect(newestNoteMtime(dirs.dir)).toBeGreaterThan(Date.now() - 60_000);
	// An unreadable tidy file is not rewritten: that would drop the schedule and the run records.
	fs.writeFileSync(path.join(dirs.dir, ".autolearn-tidy.json"), "{ broken");
	await expect(updateTidyFile(dirs, (raw) => void (raw.x = 1))).rejects.toThrow(/JSON으로 읽을 수 없어/);
	expect(fs.readFileSync(path.join(dirs.dir, ".autolearn-tidy.json"), "utf8")).toBe("{ broken");
});

test("wizard: steps forward with defaults, goes back, rejects a bad time and returns the settings", async () => {
	const answers: (string | ((options: string[]) => string))[] = [];
	const seen: string[] = [];
	const ui = {
		select: async (title: string, options: string[]) => {
			seen.push(title.split("\n")[0]);
			const a = answers.shift();
			return typeof a === "function" ? a(options) : a;
		},
		input: async (title: string) => {
			seen.push(title);
			const a = answers.shift();
			return typeof a === "function" ? a([]) : a;
		},
	};
	const pick = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix))!;
	const w: WizardInput = {
		folders: [{ label: "notes/agent-lessons", dir: "/n" }, { label: "work/learn", dir: "/w" }],
		currentDir: "/w",
		host: "laptop",
		schedule: (dir) => (dir === "/n" ? { ...base, owner: "server" } : undefined),
		hosts: () => ["server", "laptop", "desk"],
		models: [{ id: "anthropic/claude-sonnet-4-5", reasoning: true }, { id: "openai/small", reasoning: false }],
		currentModel: "openai/small",
		pending: () => ({ light: 5, normal: 9, deep: 20 }),
	};
	answers.push(
		pick("notes/agent-lessons"),
		pick("server"),
		"직접 입력…", "25:00", // invalid time: the step repeats
		"← 뒤로", // back to the owner
		pick("desk"),
		"직접 입력…", "3:15", pick("평일"),
		pick("미루지 않고"),
		pick("anthropic/claude-sonnet-4-5"), pick("high"),
		"직접 입력…", "anthropic/claude-sonnet-4-5", // the fallback cannot be the scheduled model: the step repeats
		pick("openai/small"),
		pick("깊게"), pick("60분"),
		"저장",
	);
	const r = await scheduleWizard(ui, w);
	expect(r).toEqual({
		dir: "/n",
		schedule: {
			owner: "desk", time: "03:15", days: [1, 2, 3, 4, 5], model: "anthropic/claude-sonnet-4-5", thinking: "high", fallback: "openai/small",
			depth: "deep", deferIfActive: false, maxMinutes: 60,
		},
	});
	expect(seen[0]).toContain("(1/7)");
	expect(seen.filter((t) => t.startsWith("(2/7)"))).toHaveLength(2);
	expect(seen.some((t) => t.includes('"25:00"은(는) 시각이 아닙니다'))).toBe(true);
	expect(seen.some((t) => t.includes("주 모델과 달라야 함"))).toBe(true);
	expect(seen.at(-1)).toStartWith("(7/7)");
	// The current project's folder comes first; a model without thinking levels skips that question; cancel returns nothing.
	answers.push((o) => o[0], (o) => o[0], (o) => o[0], (o) => o[0], (o) => o[0], pick("openai/small"), (o) => o[0], (o) => o[0], (o) => o[0], "저장");
	const second = await scheduleWizard(ui, w);
	expect(second).toMatchObject({ dir: "/w", schedule: { owner: "laptop", time: "04:00", model: "openai/small", depth: "light" } });
	expect(second!.schedule).not.toHaveProperty("fallback");
	// The depth step also takes counts that arrive later (they are computed in slices).
	answers.push((o) => o[0], (o) => o[0], (o) => o[0], (o) => o[0], (o) => o[0], pick("openai/small"), (o) => o[0], (o) => o[0], (o) => o[0], "저장");
	let asked = "";
	const late = await scheduleWizard({ ...ui, select: async (t: string, o: string[]) => { if (t.startsWith("(6/7) 정리 깊이")) asked = o.join("\n"); return ui.select(t, o); } }, { ...w, pending: async () => ({ light: 1, normal: 2, deep: 3 }) });
	expect(late).toMatchObject({ dir: "/w", schedule: { depth: "light" } });
	expect(asked).toContain("지금 후보 3건");
	answers.push(pick("work/learn"), undefined as any);
	expect(await scheduleWizard(ui, w)).toBeUndefined();
});

// ---------------------------------------------------------------- the run the timer starts

function fakePi(flags: Record<string, unknown>, agentDir: string, available = ["anthropic/claude-sonnet-4-5", "openai-codex/gpt-6.2-sol"]) {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const handlers = new Map<string, ((e: any, c: any) => unknown)[]>();
	const tools = new Map<string, any>();
	let active: string[] = [];
	const pi = {
		on: (n: string, h: any) => void handlers.set(n, [...(handlers.get(n) ?? []), h]),
		registerTool: (t: any) => void tools.set(t.name, t),
		registerCommand: () => {},
		registerFlag: () => {},
		getFlag: (n: string) => flags[n],
		getActiveTools: () => active,
		setActiveTools: (a: string[]) => void (active = a),
		sendMessage: () => {},
		events: { on: () => {}, emit: () => {} },
		setModel: async (m: any) => {
			if (!available.includes(`${m.provider}/${m.id}`)) return false;
			switched.push(`${m.provider}/${m.id}`);
			ctx.model = m;
			return true;
		},
		setThinkingLevel: (t: string) => void switched.push(`thinking:${t}`),
	};
	let aborted = 0;
	const switched: string[] = [];
	const split = (s: string) => ({ provider: s.slice(0, s.indexOf("/")), id: s.slice(s.indexOf("/") + 1) });
	const ctx: any = {
		cwd: agentDir, hasUI: false, ui: { notify: () => {} }, isIdle: () => true, abort: () => void aborted++,
		model: split("anthropic/claude-sonnet-4-5"),
		modelRegistry: { find: (provider: string, id: string) => ({ provider, id }), getAvailable: () => available.map(split) },
	};
	const emit = async (name: string, event: Record<string, unknown> = {}) => {
		let last: unknown;
		for (const h of handlers.get(name) ?? []) last = (await h({ type: name, ...event }, ctx)) ?? last;
		return last;
	};
	autolearn(pi as any);
	return { emit, tools, active: () => active, aborted: () => aborted, switched };
}

test("timer run: tidies the owner's folder once, records the result, and skips when it is not due", async () => {
	const root = path.join(suiteDir, "run");
	const agentDir = path.join(root, "agent");
	const vault = path.join(root, "vault");
	fs.mkdirSync(agentDir, { recursive: true });
	const dir = path.join(vault, "agent-lessons");
	fs.mkdirSync(path.join(dir, "topics"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault }, defaultVault: "vault", host: "server" }));
	fs.writeFileSync(path.join(dir, "topics", "a.md"), serializeNote(mk("a", [signing(1), signing(2)])));
	// The note was written an hour ago, so nobody is working.
	const hourAgo = new Date(Date.now() - 3600_000);
	fs.utimesSync(path.join(dir, "topics", "a.md"), hourAgo, hourAgo);
	const dirs = await prepareDirs(fs.realpathSync(vault), dir);
	await updateTidyFile(dirs, (raw) => void (raw.schedule = base));

	const f = fakePi({ "autolearn-tidy": dir }, agentDir);
	await f.emit("session_start");
	expect(f.active()).toEqual(["lesson_search", "lesson_record"]);
	const r = (await f.emit("input", { text: "autolearn:scheduled-tidy", source: "interactive" })) as any;
	expect(r.action).toBe("transform");
	expect(r.text).toContain("Automated lesson tidy turn");
	expect(r.text).toContain("similar");
	// Other text is left alone, and the trigger cannot start a second tidy.
	expect(await f.emit("input", { text: "hello", source: "interactive" })).toBeUndefined();
	expect(await f.emit("input", { text: "autolearn:scheduled-tidy", source: "interactive" })).toEqual({ action: "handled" });
	await f.tools.get("lesson_record").execute("1", { action: "replace", topic: "a", title: signing(1).title, body: "합친 본문" });
	await f.tools.get("lesson_record").execute("2", { action: "delete", topic: "a", title: signing(2).title });
	await f.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
	await f.emit("agent_settled", { aborted: false });
	const runs = parseRuns(readTidyFile(dirs.dir).runs);
	expect(runs).toHaveLength(1);
	expect(runs[0]).toMatchObject({ host: "server", status: "ok", findings: 1, changes: { replace: 1, delete: 1 } });
	// The replaced lesson keeps its date (a tidy run learns nothing new) and is marked as written by a tidy turn.
	expect(fs.readFileSync(path.join(dir, "topics", "a.md"), "utf8")).toContain(`*${recent} · app · server · 자동 정리*\n\n합친 본문`);

	// Later firings the same day do nothing and record nothing.
	const again = fakePi({ "autolearn-tidy": dir }, agentDir);
	await again.emit("session_start");
	expect(await again.emit("input", { text: "autolearn:scheduled-tidy", source: "interactive" })).toEqual({ action: "handled" });
	expect(parseRuns(readTidyFile(dirs.dir).runs)).toHaveLength(1);

	// Another host is not the owner; a folder outside the known vaults is refused.
	fs.writeFileSync(path.join(agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault }, defaultVault: "vault", host: "laptop" }));
	const other = fakePi({ "autolearn-tidy": dir }, agentDir);
	await other.emit("session_start");
	expect(await other.emit("input", { text: "autolearn:scheduled-tidy", source: "interactive" })).toEqual({ action: "handled" });
	const stray = fakePi({ "autolearn-tidy": path.join(root, "elsewhere") }, agentDir);
	await stray.emit("session_start");
	expect(stray.active()).toEqual([]);
	expect(await stray.emit("input", { text: "autolearn:scheduled-tidy", source: "interactive" })).toEqual({ action: "handled" });
	expect(parseRuns(readTidyFile(dirs.dir).runs)).toHaveLength(1);
});

test("timer run: work in the last 30 minutes puts it off and records that; a model error is recorded as a failure", async () => {
	const root = path.join(suiteDir, "defer");
	const agentDir = path.join(root, "agent");
	const vault = path.join(root, "vault");
	const dir = path.join(vault, "agent-lessons");
	fs.mkdirSync(path.join(dir, "topics"), { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault }, defaultVault: "vault", host: "server" }));
	fs.writeFileSync(path.join(dir, "topics", "a.md"), serializeNote(mk("a", [signing(1), signing(2)])));
	const dirs = await prepareDirs(fs.realpathSync(vault), dir);
	await updateTidyFile(dirs, (raw) => void (raw.schedule = base));
	const f = fakePi({ "autolearn-tidy": dir }, agentDir);
	await f.emit("session_start");
	expect(await f.emit("input", { text: "autolearn:scheduled-tidy", source: "interactive" })).toEqual({ action: "handled" });
	expect(parseRuns(readTidyFile(dirs.dir).runs)).toMatchObject([{ status: "deferred" }]);
	// --autolearn-tidy-now runs anyway; a model error ends it as failed.
	const now = fakePi({ "autolearn-tidy": dir, "autolearn-tidy-now": true }, agentDir);
	await now.emit("session_start");
	expect(((await now.emit("input", { text: "autolearn:scheduled-tidy", source: "interactive" })) as any).action).toBe("transform");
	await now.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "401 unauthorized" } });
	await now.emit("agent_settled", { aborted: false });
	expect(parseRuns(readTidyFile(dirs.dir).runs).at(-1)).toMatchObject({ status: "failed", reason: "401 unauthorized" });
});

test("timer run: a usage-limit error moves the run to the fallback model, which finishes it; a bad request does not", async () => {
	const root = path.join(suiteDir, "fallback");
	const agentDir = path.join(root, "agent");
	const vault = path.join(root, "vault");
	const dir = path.join(vault, "agent-lessons");
	fs.mkdirSync(path.join(dir, "topics"), { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault }, defaultVault: "vault", host: "server" }));
	fs.writeFileSync(path.join(dir, "topics", "a.md"), serializeNote(mk("a", [signing(1), signing(2)])));
	const old = new Date(Date.now() - 3600_000);
	fs.utimesSync(path.join(dir, "topics", "a.md"), old, old);
	const dirs = await prepareDirs(fs.realpathSync(vault), dir);
	const withFallback = { ...base, model: "anthropic/claude-sonnet-4-5", fallback: "openai-codex/gpt-6.2-sol", fallbackThinking: "xhigh" };
	await updateTidyFile(dirs, (raw) => void (raw.schedule = withFallback));
	const trigger = { text: "autolearn:scheduled-tidy", source: "interactive" };

	const f = fakePi({ "autolearn-tidy": dir, "autolearn-tidy-now": true }, agentDir);
	await f.emit("session_start");
	expect(((await f.emit("input", trigger)) as any).action).toBe("transform");
	await f.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "You have hit your usage limit." } });
	const r = (await f.emit("agent_before_settle", { entries: [], continue: false, outcome: "error" })) as any;
	expect(r.continue).toBe(true);
	expect(r.entries.at(-1)).toMatchObject({ customType: "autolearn-tidy-fallback" });
	expect(f.switched).toEqual(["openai-codex/gpt-6.2-sol", "thinking:xhigh"]);
	// Only once: a second failure of the fallback ends the run.
	await f.tools.get("lesson_record").execute("1", { action: "delete", topic: "a", title: signing(2).title });
	await f.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
	await f.emit("agent_settled", { aborted: false });
	expect(parseRuns(readTidyFile(dirs.dir).runs).at(-1)).toMatchObject({
		status: "ok", model: "openai-codex/gpt-6.2-sol", fallbackFrom: "anthropic/claude-sonnet-4-5", fallbackReason: "사용량 소진", changes: { delete: 1 },
	});

	// A bad request is not handed over.
	fs.writeFileSync(path.join(dir, "topics", "a.md"), serializeNote(mk("a", [signing(3), signing(4)])));
	fs.utimesSync(path.join(dir, "topics", "a.md"), old, old);
	const g = fakePi({ "autolearn-tidy": dir, "autolearn-tidy-now": true }, agentDir);
	await g.emit("session_start");
	expect(((await g.emit("input", trigger)) as any).action).toBe("transform");
	await g.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "400 invalid_request_error: prompt is too long" } });
	expect(await g.emit("agent_before_settle", { entries: [], continue: false, outcome: "error" })).toBeUndefined();
	await g.emit("agent_settled", { aborted: false });
	expect(g.switched).toEqual([]);
	expect(parseRuns(readTidyFile(dirs.dir).runs).at(-1)).toMatchObject({ status: "failed", model: "anthropic/claude-sonnet-4-5" });
	expect(parseRuns(readTidyFile(dirs.dir).runs).at(-1)).not.toHaveProperty("fallbackFrom");

	// A scheduled model this host cannot use at all starts on the fallback.
	fs.writeFileSync(path.join(dir, "topics", "a.md"), serializeNote(mk("a", [signing(5), signing(6)])));
	fs.utimesSync(path.join(dir, "topics", "a.md"), old, old);
	const h = fakePi({ "autolearn-tidy": dir, "autolearn-tidy-now": true }, agentDir, ["openai-codex/gpt-6.2-sol"]);
	await h.emit("session_start");
	expect(((await h.emit("input", trigger)) as any).action).toBe("transform");
	expect(h.switched).toEqual(["openai-codex/gpt-6.2-sol", "thinking:xhigh"]);
	await h.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
	await h.emit("agent_settled", { aborted: false });
	expect(parseRuns(readTidyFile(dirs.dir).runs).at(-1)).toMatchObject({ status: "ok", fallbackFrom: "anthropic/claude-sonnet-4-5", fallbackReason: "인증 없음" });
});
