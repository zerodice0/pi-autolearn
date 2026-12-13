// /autolearn setup: the settings menu driven by a queued fake UI, and the config lock it relies on.
import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import autolearn from "../index.ts";
import { autolearnSetup, type SetupEnv, type SetupUI } from "../setup.ts";
import { loadConfig, parseConfig, projectTopic, setProjectChoice, updateConfig } from "../lessons.ts";

const repo = path.resolve(import.meta.dir, "..");
let suiteDir: string;
let root: string;
let file: string;
let vaultA: string;
let vaultB: string;
const saved = { dir: process.env.PI_CODING_AGENT_DIR, child: process.env.PI_SUBAGENT_CHILD };
let n = 0;
const PROJECT = "/work/proj";

beforeAll(() => {
	fs.mkdirSync(path.join(repo, ".test-tmp"), { recursive: true });
	suiteDir = fs.mkdtempSync(path.join(repo, ".test-tmp", "setup-"));
});
afterAll(() => {
	if (saved.dir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved.dir;
	if (saved.child === undefined) delete process.env.PI_SUBAGENT_CHILD;
	else process.env.PI_SUBAGENT_CHILD = saved.child;
	if (suiteDir) fs.rmSync(suiteDir, { recursive: true, force: true });
});
beforeEach(() => {
	root = path.join(suiteDir, `case-${++n}`);
	fs.mkdirSync(root, { recursive: true });
	vaultA = fs.realpathSync(fs.mkdirSync(path.join(root, "work-docs"), { recursive: true }) ?? root);
	vaultA = path.join(fs.realpathSync(root), "work-docs");
	vaultB = path.join(fs.realpathSync(root), "personal-notes");
	fs.mkdirSync(vaultA, { recursive: true });
	fs.mkdirSync(vaultB, { recursive: true });
	file = path.join(root, "autolearn.json");
	delete process.env.PI_SUBAGENT_CHILD;
});

const write = (c: object) => fs.writeFileSync(file, JSON.stringify(c, null, 2));
const read = () => JSON.parse(fs.readFileSync(file, "utf8"));

type Answer = string | undefined | ((title: string, options?: string[]) => string | undefined);
/** The option that starts with `prefix`. */
const pick = (prefix: string): Answer => (title, options) => {
	const o = options?.find((x) => x.startsWith(prefix));
	if (!o) throw new Error(`no option starting with "${prefix}" in [${options?.join(" | ")}] (${title})`);
	return o;
};
const type = (text: string): Answer => text;

function harness(answers: Answer[], extra: Partial<SetupEnv> = {}) {
	const asked: { kind: string; title: string; options?: string[] }[] = [];
	const notes: string[] = [];
	const calls = { changed: 0, schedule: 0 };
	const next = (kind: string, title: string, options?: string[]) => {
		asked.push({ kind, title, options });
		if (!answers.length) throw new Error(`unexpected ${kind}: ${title}`);
		const a = answers.shift();
		return typeof a === "function" ? a(title, options) : a;
	};
	const ui: SetupUI = {
		select: async (t, o) => next("select", t, o),
		input: async (t) => next("input", t),
		notify: (m) => void notes.push(m),
	};
	const env: SetupEnv = {
		file,
		root: PROJECT,
		vaults: (cfg) => Object.fromEntries(Object.entries(cfg.vaults).map(([k, v]) => [k, v])),
		projectTopic: () => projectTopic(PROJECT, loadConfig(file).projectTopics),
		defaultTopic: () => projectTopic(PROJECT, {}),
		changed: () => void calls.changed++,
		schedule: async () => void calls.schedule++,
		...extra,
	};
	return { run: () => autolearnSetup(ui, env), asked, notes, calls, left: () => answers.length };
}

const menu = (h: ReturnType<typeof harness>, i = 0) => h.asked.filter((a) => a.title.startsWith("autolearn 설정"))[i];

test("menu: lists every setting with its current value; close and cancel leave", async () => {
	write({ vaults: { "work-docs": vaultA }, defaultVault: "work-docs", host: "laptop", autoContinue: true, minToolCalls: 7, rules: [{ prefix: "/work", vault: "work-docs", exclusive: true }], projectTopics: { [PROJECT]: "proj-x" } });
	const h = harness(["닫기"]);
	await h.run();
	const o = menu(h).options!;
	expect(o).toEqual([
		"enabled: 켜짐",
		"autoContinue: 켜짐",
		"autoTidy: 켜짐",
		"minToolCalls: 7",
		"compactCapture: 켜짐",
		"compactMinToolCalls: 10",
		"host: laptop",
		"folder: agent-lessons",
		"vaults: 1개",
		"rules: 1개",
		"이 프로젝트의 vault: 규칙: work-docs",
		"defaultVault: work-docs",
		"이 프로젝트의 주제: proj-x",
		"임베딩 전송: 임베딩 확장 없음 · 꺼진 vault 0개",
		"예약 정리: 열기",
		"닫기",
	] as any);
	const cancelled = harness([undefined]);
	await cancelled.run();
	expect(cancelled.left()).toBe(0);
	expect(fs.existsSync(`${file}.lock`)).toBe(false);
});

test("booleans and numbers: a pick saves at once and returns to the menu with the new value; invalid input stays on the item", async () => {
	write({ keepMe: { a: 1 } });
	const h = harness([
		pick("enabled"), pick("꺼짐"),
		pick("autoContinue"), pick("켜짐"),
		pick("autoTidy"), pick("꺼짐"),
		pick("compactCapture"), pick("꺼짐"),
		pick("minToolCalls"), type("abc"), type("-1"), type("1.5"), type("99999999999999999999"), type("12"),
		pick("compactMinToolCalls"), type("0"),
		pick("minToolCalls"), type("   "), // blank: back without a change
		pick("autoTidy"), pick("← 뒤로"),
		"닫기",
	]);
	await h.run();
	expect(read()).toEqual({ keepMe: { a: 1 }, enabled: false, autoContinue: true, autoTidy: false, compactCapture: false, minToolCalls: 12, compactMinToolCalls: 0 });
	const cfg = parseConfig(read());
	expect([cfg.enabled, cfg.minToolCalls, cfg.compactMinToolCalls]).toEqual([false, 12, 0]);
	// the rejected values were reported on the item, in order
	const inputs = h.asked.filter((a) => a.kind === "input").map((a) => a.title);
	expect(inputs[1]).toContain('"abc"은(는) 0 이상의 정수가 아닙니다');
	expect(inputs[2]).toContain('"-1"');
	expect(inputs[3]).toContain('"1.5"');
	expect(inputs[4]).toContain("99999999999999999999");
	expect(inputs[5]).not.toContain(" — ");
	// the menu shows the new values and the confirmation line
	expect(menu(h, 1).title).toContain("enabled (교훈 기능): 꺼짐");
	expect(menu(h, 1).options).toContain("enabled: 꺼짐");
	expect(h.calls.changed).toBe(6);
});

test("host and folder: validated like the schedule and the resolver, reset to the default, unknown keys kept", async () => {
	write({ host: "old", extra: [1] });
	const h = harness([
		pick("host"), pick("바꾸기"), type("bad host!"), type("../x"), type("work-laptop"),
		pick("folder"), pick("바꾸기"), type("../escape"), type(".hidden"), type("my-lessons"),
		pick("host"), pick("기본값으로"),
		pick("folder"), pick("← 뒤로"),
		"닫기",
	]);
	await h.run();
	expect(read()).toEqual({ extra: [1], folder: "my-lessons" });
	const typed = h.asked.filter((a) => a.kind === "input").map((a) => a.title);
	expect(typed[1]).toContain("기기 이름");
	expect(typed[4]).toContain("폴더 이름");
	expect(menu(h, 2).options).toContain("host: work-laptop");
	expect(menu(h, 3).options![6]).toMatch(/^host: .+ \(자동\)$/);
	expect(menu(h, 3).options).toContain("folder: my-lessons");
});

test("vaults: add, change the path, remove; names and paths are checked", async () => {
	write({ vaults: { existing: vaultB }, other: true });
	const h = harness([
		pick("vaults"),
		pick("+ vault 추가"), type("none"), type("existing"), type("a\u0001b"), type("work-docs"),
		type("nowhere/x"), type("/does/not/exist"), type(vaultA),
		pick("existing →"), pick("경로 바꾸기"), type(vaultA), // change
		pick("work-docs →"), pick("삭제"), pick("지우기"),
		pick("existing →"), pick("경로 바꾸기"), type("   "), // blank: back to the list
		pick("← 뒤로"),
		"닫기",
	]);
	await h.run();
	expect(read()).toEqual({ vaults: { existing: vaultA }, other: true });
	const titles = h.asked.filter((a) => a.kind === "input").map((a) => a.title);
	expect(titles[1]).toContain("예약된 이름");
	expect(titles[2]).toContain("이미 있습니다");
	expect(titles[3]).toContain("제어 문자");
	expect(titles[5]).toContain("절대 경로");
	expect(titles[6]).toContain("경로를 찾을 수 없습니다");
	// a file is not a vault directory
	fs.writeFileSync(path.join(root, "afile"), "x");
	const g = harness([pick("vaults"), pick("+ vault 추가"), type("f"), type(path.join(root, "afile")), type(vaultB), pick("← 뒤로"), "닫기"]);
	await g.run();
	expect(g.asked.filter((a) => a.kind === "input")[2].title).toContain("디렉터리가 아닙니다");
	expect(read().vaults.f).toBe(vaultB);
});

test("vaults: removing one that is still used names where", async () => {
	write({ vaults: { "work-docs": vaultA }, defaultVault: "work-docs", rules: [{ prefix: "/w", vault: "work-docs" }] });
	const h = harness([pick("vaults"), pick("work-docs →"), pick("삭제"), pick("취소"), pick("← 뒤로"), "닫기"]);
	await h.run();
	const confirm = h.asked.find((a) => a.title.includes("설정에서 지울까요"))!;
	expect(confirm.title).toContain("규칙 /w");
	expect(confirm.title).toContain("기본 vault");
	expect(read().vaults).toEqual({ "work-docs": vaultA });
});

test("rules: add, edit every field and delete; bad prefixes, duplicates and folders are rejected", async () => {
	write({ vaults: { "work-docs": vaultA, "personal-notes": vaultB }, keep: 1 });
	const h = harness([
		pick("rules"),
		pick("+ 규칙 추가"), type("relative/dir"), type("/work"), pick("work-docs"), type("../x"), type("team-notes"), pick("exclusive:"),
		pick("+ 규칙 추가"), type("/work/"), type("~/private"), pick("직접 입력"), type("not-listed"), type(""), pick("exclusive 아님"),
		pick("/work →"), pick("접두 경로"), type("~/private"), type("/clients"),
		pick("/clients →"), pick("vault"), pick("personal-notes"),
		pick("/clients →"), pick("폴더"), type(""),
		pick("/clients →"), pick("exclusive"), pick("exclusive: "),
		pick("~/private →"), pick("삭제"), pick("지우기"),
		pick("← 뒤로"),
		"닫기",
	]);
	await h.run();
	expect(read().rules).toEqual([{ prefix: "/clients", vault: "personal-notes", exclusive: true }]);
	expect(read().keep).toBe(1);
	const typed = h.asked.filter((a) => a.kind === "input").map((a) => a.title);
	expect(typed[1]).toContain("절대 경로이거나 ~로 시작");
	expect(typed[3]).toContain("폴더 이름");
	expect(typed.some((t) => t.includes("규칙이 이미 있습니다"))).toBe(true);
});

test("rules: the first state after adding keeps folder and exclusive", async () => {
	write({ vaults: { "work-docs": vaultA } });
	const h = harness([pick("rules"), pick("+ 규칙 추가"), type("/work"), pick("work-docs"), type("team-notes"), pick("exclusive:"), pick("← 뒤로"), "닫기"]);
	await h.run();
	expect(read().rules).toEqual([{ prefix: "/work", vault: "work-docs", folder: "team-notes", exclusive: true }]);
	expect(parseConfig(read()).rules).toEqual([{ prefix: "/work", vault: "work-docs", folder: "team-notes", exclusive: true }]);
});

test("rules: an edit changes only the edited field and keeps unknown keys and entries parseConfig drops", async () => {
	const dropped = { note: "no prefix, dropped by parseConfig" };
	const a = { prefix: "/a", vault: "work-docs", folder: "f", extra: { keep: true } };
	const b = { prefix: "/b", vault: "work-docs", legacy: 1 };
	write({ vaults: { "work-docs": vaultA, "personal-notes": vaultB }, rules: [dropped, a, "junk", b] });
	const h = harness([
		pick("rules"),
		pick("/b →"), pick("vault"), pick("personal-notes"),
		pick("/a →"), pick("exclusive"), pick("exclusive: "),
		pick("/a →"), pick("폴더"), type(""),
		pick("← 뒤로"),
		"닫기",
	]);
	await h.run();
	expect(read().rules).toEqual([dropped, { prefix: "/a", vault: "work-docs", exclusive: true, extra: { keep: true } }, "junk", { prefix: "/b", vault: "personal-notes", legacy: 1 }]);
	const d = harness([pick("rules"), pick("/a →"), pick("삭제"), pick("지우기"), pick("← 뒤로"), "닫기"]);
	await d.run();
	expect(read().rules).toEqual([dropped, "junk", { prefix: "/b", vault: "personal-notes", legacy: 1 }]);
});

test("rules: an edit is refused when another session moved the rule meanwhile", async () => {
	const rules = [{ prefix: "/a", vault: "work-docs" }, { prefix: "/b", vault: "work-docs" }];
	write({ vaults: { "work-docs": vaultA }, rules });
	const moved = [rules[1], rules[0]];
	const h = harness([
		pick("rules"), pick("/a →"), pick("접두 경로"),
		() => (write({ vaults: { "work-docs": vaultA }, rules: moved }), "/a2"),
		pick("← 뒤로"),
		"닫기",
	]);
	await h.run();
	expect(read().rules).toEqual(moved);
	const titles = h.asked.filter((a) => a.title.startsWith("rules")).map((a) => a.title);
	expect(titles.at(-1)).toContain("바뀌었거나 옮겨져 적용하지 않았습니다");
	// A delete of a moved rule is refused the same way.
	write({ rules });
	const d = harness([pick("rules"), pick("/b →"), pick("삭제"), () => (write({ rules: [rules[1]] }), "지우기"), pick("← 뒤로"), "닫기"]);
	await d.run();
	expect(read().rules).toEqual([rules[1]]);
});

test("project topic: the shown default ignores the stored name, and typing default resets like /autolearn topic default", async () => {
	write({ projectTopics: { [PROJECT]: "custom", "/other": "x" } });
	const h = harness([pick("이 프로젝트의 주제"), pick("바꾸기"), type("Default"), pick("이 프로젝트의 주제"), pick("← 뒤로"), "닫기"]);
	await h.run();
	const topicMenu = h.asked.filter((a) => a.kind === "select" && a.title.startsWith("이 프로젝트의 주제:"));
	expect(topicMenu[0].title).toBe("이 프로젝트의 주제: custom");
	expect(topicMenu[0].options).toContain("기본값으로 되돌리기 (project-proj)");
	expect(read().projectTopics).toEqual({ "/other": "x" });
	expect(menu(h, 1).options).toContain("이 프로젝트의 주제: project-proj (기본)");
	expect(topicMenu[1].title).toBe("이 프로젝트의 주제: project-proj (기본값)");
	// "default" is not stored as a topic name.
	write({});
	const g = harness([pick("이 프로젝트의 주제"), pick("바꾸기"), type("default"), "닫기"]);
	await g.run();
	expect(read()).toEqual({ projectTopics: {} });
});

test("this project's vault and the default vault: choices come from the vault list; a rule blocks the project choice", async () => {
	write({ vaults: { "work-docs": vaultA, "personal-notes": vaultB } });
	const h = harness([
		pick("이 프로젝트의 vault"), pick("personal-notes"),
		pick("defaultVault"), pick("work-docs"),
		pick("이 프로젝트의 vault"), pick("기록하지 않음"),
		pick("defaultVault"), pick("매번 묻기"),
		pick("이 프로젝트의 vault"), pick("저장된 선택 지우기"),
		pick("defaultVault"), pick("work-docs"),
		pick("defaultVault"), pick("설정 지우기"),
		"닫기",
	]);
	await h.run();
	expect(read()).toEqual({ vaults: { "work-docs": vaultA, "personal-notes": vaultB }, projects: {} });
	const pv = harness([pick("이 프로젝트의 vault"), pick("personal-notes"), "닫기"]);
	await pv.run();
	expect(read().projects[PROJECT]).toBe("personal-notes");
	expect(menu(pv, 1).options).toContain("이 프로젝트의 vault: personal-notes");
	// an exclusive vault is not offered; a matching rule decides the project and cannot be overridden
	write({ vaults: { "work-docs": vaultA, "personal-notes": vaultB }, rules: [{ prefix: "/work", vault: "work-docs", exclusive: true }] });
	const e = harness([pick("defaultVault"), (_, o) => (expect(o).not.toContain("work-docs"), o!.at(-1)), "닫기"]);
	await e.run();
	write({ vaults: { "work-docs": vaultA }, rules: [{ prefix: "/work", vault: "work-docs" }] });
	const r = harness([pick("이 프로젝트의 vault"), "닫기"]);
	await r.run();
	expect(menu(r, 1).title).toContain("규칙(/work → work-docs)으로 정해져 있어 바꿀 수 없습니다");
	expect(read().projects).toBeUndefined();
});

test("project topic: lower-cased and checked like /autolearn topic; reset removes it", async () => {
	write({ projectTopics: { "/other": "x" } });
	const h = harness([
		pick("이 프로젝트의 주제"), pick("바꾸기"), type("bad topic"), type("-x"), type("My-Proj"),
		pick("이 프로젝트의 주제"), pick("바꾸기"), type("a/b"), type("second"),
		pick("이 프로젝트의 주제"), pick("기본값으로"),
		pick("이 프로젝트의 주제"), pick("← 뒤로"),
		"닫기",
	]);
	await h.run();
	expect(read().projectTopics).toEqual({ "/other": "x" });
	const typed = h.asked.filter((a) => a.kind === "input").map((a) => a.title);
	expect(typed[1]).toContain("[a-z0-9][a-z0-9-]{0,47}");
	expect(menu(h, 1).options).toContain("이 프로젝트의 주제: my-proj");
	expect(menu(h, 2).options).toContain("이 프로젝트의 주제: second");
	expect(menu(h, 3).options![12]).toBe("이 프로젝트의 주제: project-proj (기본)");
});

test("schedule opens its screen; embedding setup is only help text; cancel leaves and back keeps the menu", async () => {
	write({});
	const h = harness([pick("예약 정리"), "닫기"]);
	await h.run();
	expect(h.calls).toMatchObject({ schedule: 1, changed: 0 });
	expect(h.asked.filter((a) => a.title.startsWith("autolearn 설정"))).toHaveLength(2);
	expect(menu(h).title.split("\n").at(-1)).toBe("임베딩 검색은 /embedding setup에서 설정하세요.");
	// The server itself is set up in /embedding setup; the menu only has the per-vault send switch.
	expect(menu(h).options!.filter((label) => label.includes("임베딩"))).toEqual(["임베딩 전송: 임베딩 확장 없음 · 꺼진 vault 0개"]);
	const c = harness([pick("enabled"), undefined]); // dialog dismissed inside an item
	await c.run();
	expect(c.left()).toBe(0);
	const i = harness([pick("minToolCalls"), undefined]);
	await i.run();
	expect(i.left()).toBe(0);
	const back = harness([pick("enabled"), pick("← 뒤로"), pick("vaults"), pick("← 뒤로"), pick("rules"), pick("← 뒤로"), "닫기"]);
	await back.run();
	expect(back.asked.filter((a) => a.title.startsWith("autolearn 설정"))).toHaveLength(4);
	expect(read()).toEqual({}); // nothing was saved
});

test("a config that cannot be read ends the setup with a message; a failed save is reported on the menu", async () => {
	fs.writeFileSync(file, "{broken");
	const bad = harness([]);
	await bad.run();
	expect(bad.notes[0]).toContain("설정 파일을 읽을 수 없습니다");
	write({});
	fs.writeFileSync(`${file}.lock`, `${process.pid}\n`); // a fresh lock held by someone else
	const h = harness([pick("enabled"), pick("꺼짐"), (t) => (expect(t).toContain("저장하지 못했습니다"), "닫기")]);
	const t0 = Date.now();
	await h.run();
	expect(Date.now() - t0).toBeGreaterThanOrEqual(4500);
	fs.rmSync(`${file}.lock`);
	expect(read()).toEqual({});
}, 15000);

// ---------------------------------------------------------------- config lock

test("config writes: take the lock, release it, take over a lock left by a dead process, keep unknown keys", () => {
	write({ unknown: { x: 1 }, vaults: { v: vaultA } });
	const cfg = updateConfig(file, (raw) => void (raw.enabled = false));
	expect(cfg.enabled).toBe(false);
	expect(read()).toEqual({ unknown: { x: 1 }, vaults: { v: vaultA }, enabled: false });
	expect(fs.readdirSync(root).filter((f) => f.startsWith("autolearn.json")).sort()).toEqual(["autolearn.json"]);
	setProjectChoice(file, PROJECT, "v");
	expect(read().projects).toEqual({ [PROJECT]: "v" });
	fs.writeFileSync(`${file}.lock`, "999999\n");
	const old = new Date(Date.now() - 60_000);
	fs.utimesSync(`${file}.lock`, old, old);
	updateConfig(file, (raw) => void (raw.autoTidy = false));
	expect(read().autoTidy).toBe(false);
	expect(fs.existsSync(`${file}.lock`)).toBe(false);
	// An invalid file is never overwritten, and the lock is released after the error.
	fs.writeFileSync(file, "{broken");
	expect(() => updateConfig(file, () => {})).toThrow();
	expect(fs.readFileSync(file, "utf8")).toBe("{broken");
	expect(fs.existsSync(`${file}.lock`)).toBe(false);
});

test("config lock: a holder whose lock was taken over never removes the new holder's lock", () => {
	write({});
	const other = "424242\nanother-holders-token\n";
	updateConfig(file, () => {
		fs.rmSync(`${file}.lock`); // as if it had been judged stale and taken over by someone else
		fs.writeFileSync(`${file}.lock`, other);
	});
	expect(fs.readFileSync(`${file}.lock`, "utf8")).toBe(other);
	// A live holder's lock is not taken over before it is stale, and it stays when the wait ends.
	expect(() => updateConfig(file, () => {})).toThrow("다른 프로세스");
	expect(fs.readFileSync(`${file}.lock`, "utf8")).toBe(other);
}, 15000);

// ---------------------------------------------------------------- the command

function fakePi(hasUI: boolean, ui: object) {
	process.env.PI_CODING_AGENT_DIR = root;
	const commands = new Map<string, any>();
	const handlers = new Map<string, ((e: any, c: any) => unknown)[]>();
	let active: string[] = [];
	const pi = {
		on: (name: string, h: any) => void handlers.set(name, [...(handlers.get(name) ?? []), h]),
		registerTool: () => {},
		registerCommand: (name: string, c: any) => void commands.set(name, c),
		registerFlag: () => {},
		getFlag: () => undefined,
		getActiveTools: () => active,
		setActiveTools: (a: string[]) => void (active = a),
		sendMessage: () => {},
		events: { on: () => {}, emit: () => {} },
	};
	const notes: string[] = [];
	const ctx: any = { cwd: vaultA, hasUI, ui: { notify: (m: string) => void notes.push(m), ...ui }, isIdle: () => true };
	autolearn(pi as any);
	return { commands, ctx, notes };
}

test("/autolearn setup: needs a UI; with one it edits the config file the session uses", async () => {
	fs.writeFileSync(path.join(root, "autolearn.json"), JSON.stringify({ vaults: { "work-docs": vaultA }, defaultVault: "work-docs", autoTidy: false }));
	const quiet = fakePi(false, {});
	await quiet.commands.get("autolearn").handler("setup", quiet.ctx);
	expect(quiet.notes[0]).toContain("UI가 있는 세션에서만");
	const answers: Answer[] = [pick("autoContinue"), pick("켜짐"), pick("minToolCalls"), type("3"), "닫기"];
	const f = fakePi(true, {
		select: async (t: string, o: string[]) => {
			const a = answers.shift();
			return typeof a === "function" ? a(t, o) : a;
		},
		input: async (t: string) => {
			const a = answers.shift();
			return typeof a === "function" ? a(t) : a;
		},
	});
	await f.commands.get("autolearn").handler("setup", f.ctx);
	expect(answers).toHaveLength(0);
	expect(read()).toMatchObject({ autoContinue: true, minToolCalls: 3 });
});
