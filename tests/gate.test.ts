// Capture before compaction (docs/LESSONS.md section 12): index.ts wired to a fake pi and a fake
// compactor that asks on the compaction gate the way handoff.ts and pi-team do.
import { test, expect, beforeAll, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import autolearn from "../index.ts";
import { COMPACT_GATE, type CompactGate } from "../gate.ts";

const repo = path.resolve(import.meta.dir, "..");
let suiteDir: string;
let agentDir: string;
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
const savedChild = process.env.PI_SUBAGENT_CHILD;

beforeAll(() => {
	fs.mkdirSync(path.join(repo, ".test-tmp"), { recursive: true });
	suiteDir = fs.mkdtempSync(path.join(repo, ".test-tmp", "gate-"));
	agentDir = path.join(suiteDir, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(path.join(suiteDir, "vault"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	// These tests are about a normal session; a run inside a subagent child would see itself as one.
	delete process.env.PI_SUBAGENT_CHILD;
});
afterAll(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	if (savedChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
	else process.env.PI_SUBAGENT_CHILD = savedChild;
	if (suiteDir) fs.rmSync(suiteDir, { recursive: true, force: true });
});

type Handler = (event: any, ctx: any) => unknown;
type Entry = { type: string; customType?: string; content?: unknown };

/** The parts of ExtensionAPI index.ts uses, with pi's dispatch rules for boundary events and the event bus. */
function fakePi() {
	const handlers = new Map<string, Handler[]>();
	const listeners = new Map<string, ((data: unknown) => Promise<void>)[]>();
	const sent: { message: any; options: any }[] = [];
	let active = ["read", "bash"];
	const tools = new Map<string, any>();
	const pi = {
		on: (name: string, h: Handler) => void handlers.set(name, [...(handlers.get(name) ?? []), h]),
		registerTool: (t: any) => void tools.set(t.name, t),
		registerCommand: () => {},
		registerFlag: () => {},
		getFlag: () => undefined,
		getActiveTools: () => active,
		setActiveTools: (names: string[]) => void (active = names),
		sendMessage: (message: unknown, options: unknown) => void sent.push({ message, options }),
		events: {
			// pi wraps every listener in an async function, so only the synchronous part runs inside emit().
			on: (channel: string, h: (data: unknown) => unknown) =>
				void listeners.set(channel, [...(listeners.get(channel) ?? []), async (d) => void (await h(d))]),
			emit: (channel: string, data: unknown) => {
				for (const h of listeners.get(channel) ?? []) void h(data);
			},
		},
	};
	const notes: string[] = [];
	const ctx = {
		cwd: suiteDir,
		hasUI: true,
		ui: { notify: (m: string) => void notes.push(m), select: async () => undefined },
		isIdle: () => true,
	};
	const emit = async (name: string, event: Record<string, unknown> = {}) => {
		let last: unknown;
		for (const h of handlers.get(name) ?? []) last = (await h({ type: name, ...event }, ctx)) ?? last;
		return last;
	};
	/** turn_end / agent_before_settle: each handler sees the entries and continue proposed so far. */
	const boundary = async (name: string, event: Record<string, unknown>) => {
		let state = { entries: [] as Entry[], continue: false };
		for (const h of handlers.get(name) ?? []) {
			const r = (await h({ type: name, outcome: "completed", ...event, ...state }, ctx)) as Partial<typeof state> | undefined;
			if (r?.entries) state = { ...state, entries: r.entries };
			if (r?.continue !== undefined) state = { ...state, continue: r.continue };
		}
		return state;
	};
	return { pi, emit, boundary, sent, notes, ctx, tools };
}

/** A compactor in the style of handoff.ts: compacts at turn ends with tool results and after a run settles. */
function compactor(pi: ReturnType<typeof fakePi>["pi"], log: string[]) {
	pi.on("turn_end", (event) => {
		if (event.outcome !== "completed" || !event.toolResults.length) return;
		const gate: CompactGate = { source: "test", phase: "turn_end", defer: false, entries: [] };
		pi.events.emit(COMPACT_GATE, gate);
		if (gate.defer) {
			log.push("turn_end:deferred");
			return gate.entries!.length ? { entries: [...event.entries, ...gate.entries!], continue: true } : undefined;
		}
		log.push("turn_end:compacted");
		return { entries: [...event.entries, { type: "compaction", summary: "s", firstKeptEntryId: "x" }] };
	});
	pi.on("agent_settled", () => {
		const gate: CompactGate = { source: "test", phase: "settled" };
		pi.events.emit(COMPACT_GATE, gate);
		log.push(gate.defer ? "settled:deferred" : "settled:compacted");
	});
}

function setup(config: Record<string, unknown> = {}, compactorFirst = false) {
	fs.writeFileSync(
		path.join(agentDir, "autolearn.json"),
		JSON.stringify({ vaults: { vault: path.join(suiteDir, "vault") }, defaultVault: "vault", autoTidy: false, ...config }),
	);
	const f = fakePi();
	const log: string[] = [];
	if (compactorFirst) compactor(f.pi, log);
	autolearn(f.pi as any);
	if (!compactorFirst) compactor(f.pi, log);
	return { ...f, log };
}

const toolResult = [{ role: "toolResult" }];
const work = async (f: ReturnType<typeof setup>, n: number) => {
	for (let i = 0; i < n; i++) await f.emit("tool_execution_end", { toolName: "bash" });
};
const customTypes = (entries: Entry[]) => entries.map((e) => e.customType ?? e.type);
const blocked = async (f: ReturnType<typeof setup>, toolName: string) =>
	!!((await f.emit("tool_call", { toolName, input: {} })) as { block?: boolean } | undefined)?.block;

test("a compaction with fewer tool calls than compactMinToolCalls since the last capture goes ahead", async () => {
	const f = setup();
	await f.emit("session_start");
	await work(f, 9);
	const r = await f.boundary("turn_end", { toolResults: toolResult });
	expect(f.log).toEqual(["turn_end:compacted"]);
	expect(customTypes(r.entries)).toEqual(["compaction"]);
});

test("mid-run: the capture runs before the compaction, the task resumes, then the compaction goes ahead", async () => {
	const f = setup();
	await f.emit("session_start");
	await f.emit("agent_start");
	await work(f, 10);

	// The compactor defers and appends the capture prompt; tool results start the next request anyway.
	let r = await f.boundary("turn_end", { toolResults: toolResult });
	expect(f.log).toEqual(["turn_end:deferred"]);
	expect(customTypes(r.entries)).toEqual(["autolearn-compact-capture"]);
	expect(r.continue).toBe(true);
	expect(f.notes.some((n) => n.includes("교훈을 캡처"))).toBe(true);

	// During the capture only the lesson tools run, and the compactor keeps waiting without adding entries.
	expect(await blocked(f, "bash")).toBe(true);
	expect(await blocked(f, "lesson_search")).toBe(false);
	await f.emit("tool_execution_end", { toolName: "lesson_record" });
	r = await f.boundary("turn_end", { toolResults: toolResult });
	expect(f.log).toEqual(["turn_end:deferred", "turn_end:deferred"]);
	expect(r.entries).toEqual([]);

	// The capture answers without tools: the task resumes with one more request.
	r = await f.boundary("turn_end", { toolResults: [] });
	expect(customTypes(r.entries)).toEqual(["autolearn-resume"]);
	expect(r.continue).toBe(true);
	expect(await blocked(f, "bash")).toBe(false);

	// The next turn end with tool results compacts, even after many parallel tool calls in the resumed turn.
	await work(f, 15);
	r = await f.boundary("turn_end", { toolResults: toolResult });
	expect(f.log.at(-1)).toBe("turn_end:compacted");
	expect(customTypes(r.entries)).toEqual(["compaction"]);
});

test("mid-run: a capture that keeps calling tools resumes the task after 12 lesson tool calls", async () => {
	const f = setup();
	await f.emit("session_start");
	await work(f, 10);
	await f.boundary("turn_end", { toolResults: toolResult });
	for (let i = 0; i < 11; i++) {
		await f.emit("tool_execution_end", { toolName: "lesson_search" });
		expect((await f.boundary("turn_end", { toolResults: toolResult })).entries).toEqual([]);
	}
	await f.emit("tool_execution_end", { toolName: "lesson_search" });
	const r = await f.boundary("turn_end", { toolResults: toolResult });
	// autolearn ran first here, so the compactor already compacts at the same boundary.
	expect(customTypes(r.entries)).toEqual(["autolearn-resume", "compaction"]);
	expect(r.continue).toBe(true);
});

for (const compactorFirst of [false, true]) {
	test(`settled: the capture turn runs on the idle session, then the compaction (compactor loaded ${compactorFirst ? "first" : "last"})`, async () => {
		const f = setup({}, compactorFirst);
		await f.emit("session_start");
		await f.emit("agent_start");
		await work(f, 10);
		expect((await f.boundary("agent_before_settle", {})).entries).toEqual([]);
		await f.emit("agent_settled", { aborted: false });
		expect(f.log).toEqual(["settled:deferred"]);
		expect(f.sent).toHaveLength(1);
		expect(f.sent[0].message.customType).toBe("autolearn-compact-capture");
		expect(f.sent[0].options).toEqual({ triggerTurn: true });

		// The capture run: only lesson tools, no autoContinue nudge, and the compaction follows its settle.
		await f.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
		await f.emit("agent_start");
		expect(await blocked(f, "bash")).toBe(true);
		await f.emit("tool_execution_end", { toolName: "lesson_record" });
		expect((await f.boundary("agent_before_settle", {})).entries).toEqual([]);
		await f.emit("agent_settled", { aborted: false });
		expect(f.log).toEqual(["settled:deferred", "settled:compacted"]);
		expect(f.sent).toHaveLength(1);
		expect(await blocked(f, "bash")).toBe(false);
	});
}

test("an autoContinue capture counts as the capture, so the compaction after it goes ahead", async () => {
	const f = setup({ autoContinue: true });
	await f.emit("session_start");
	await f.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
	await work(f, 10);
	expect(customTypes((await f.boundary("agent_before_settle", {})).entries)).toEqual(["autolearn-nudge"]);
	await f.emit("agent_start");
	await f.emit("tool_execution_end", { toolName: "lesson_record" });
	expect((await f.boundary("agent_before_settle", {})).entries).toEqual([]);
	await f.emit("agent_settled", { aborted: false });
	expect(f.log).toEqual(["settled:compacted"]);
	expect(f.sent).toHaveLength(0);
});

test("no capture when compactCapture is off or the session has no UI", async () => {
	const off = setup({ compactCapture: false });
	await off.emit("session_start");
	await work(off, 20);
	await off.boundary("turn_end", { toolResults: toolResult });
	expect(off.log).toEqual(["turn_end:compacted"]);

	const headless = setup();
	headless.ctx.hasUI = false;
	await headless.emit("session_start");
	await work(headless, 20);
	await headless.emit("agent_settled", { aborted: false });
	expect(headless.log).toEqual(["settled:compacted"]);
	expect(headless.sent).toHaveLength(0);
});

test("compactMinToolCalls from the config sets how much work a compaction needs before it gets a capture", async () => {
	const f = setup({ compactMinToolCalls: 3 });
	await f.emit("session_start");
	await work(f, 3);
	await f.boundary("turn_end", { toolResults: toolResult });
	expect(f.log).toEqual(["turn_end:deferred"]);
});

test("session start brings this host's index up to date, removes index conflict copies and reports note conflict copies", async () => {
	const f = setup();
	const dir = path.join(suiteDir, "vault", "agent-lessons");
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(path.join(dir, "topics"), { recursive: true });
	const note = "---\ndescription: d\n---\n# alpha\n\n## 다른 호스트의 교훈\n*2026-11-27 · x · other*\n\n본문\n";
	fs.writeFileSync(path.join(dir, "topics", "alpha.md"), note);
	fs.writeFileSync(path.join(dir, "topics", "alpha.sync-conflict-20261127-120144-QRSTUVW.md"), `${note}\n## 사본에만\n*m*\n\nx\n`);
	const header = "# 교훈 목차\n\npi-autolearn이 다시 만드는 파일이다. 직접 고치지 않는다.\n";
	fs.writeFileSync(path.join(dir, "AUTOLEARN.sync-conflict-20261127-120144-QRSTUVW.md"), header);

	await f.emit("session_start");
	await Bun.sleep(50);
	expect(fs.readFileSync(path.join(dir, "AUTOLEARN.md"), "utf8")).toContain("[alpha](topics/alpha.md)");
	expect(fs.existsSync(path.join(dir, "AUTOLEARN.sync-conflict-20261127-120144-QRSTUVW.md"))).toBe(false);
	expect(f.notes.join("\n")).toContain("topics/alpha.sync-conflict-20261127-120144-QRSTUVW.md (device QRSTUVW; 2026-11-27 12:01:44; 1 lesson(s) only in the copy: \"사본에만\")");

	// A note from another host shows up in the index before the next prompt.
	fs.writeFileSync(path.join(dir, "topics", "beta.md"), note.replaceAll("alpha", "beta"));
	await f.emit("before_agent_start", { systemPromptOptions: { sections: {} } });
	await Bun.sleep(50);
	expect(fs.readFileSync(path.join(dir, "AUTOLEARN.md"), "utf8")).toContain("[beta](topics/beta.md)");

	// The record result carries the warning so the agent can tell the user.
	const r = await f.tools.get("lesson_record").execute("id", { action: "add", topic: "alpha", title: "새 규칙", body: "충돌 사본 경고가 결과에 붙는다." });
	expect(r.content[0].text).toContain("Warning: sync conflict copies");
	expect(r.content[0].text).toContain("alpha.sync-conflict-20261127-120144-QRSTUVW.md");
	fs.rmSync(dir, { recursive: true, force: true });
});
