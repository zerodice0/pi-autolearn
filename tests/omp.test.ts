import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { COMPACT_GATE } from "../gate.ts";
import { serializeNote } from "../lessons.ts";
import ompExtension, { onlyLessonCommands } from "../omp.ts";
import { timerName } from "../schedule.ts";

const isolated = process.env.AUTOLEARN_OMP_TEST_CHILD === "1";

if (!isolated) {
	test("only literal lesson commands are accepted by the capture guard", () => {
		for (const command of [
			"lesson_search",
			`  lesson_search --query "quoted words"  \t\n`,
			`lesson_record -j '{"body":"$(echo text) and \`literal\`"}'`,
			`lesson_search -j '{"query":"a"}'; lesson_record -j '{"title":"b"}' &&\nlesson_search`,
			`lesson_record -j - <<'EOF'\n{"body":"$(echo text); \`literal\`"}\nEOF\nlesson_search`,
			`lesson_record -j - <<"JSON"\n{"body":"second heredoc style"}\nJSON`,
		]) expect(onlyLessonCommands(command)).toBe(true);
		for (const command of [
			"", "  \t\n", ";lesson_search", "lesson_search;;lesson_record", "lesson_search &&",
			"echo nope", "lesson_search_more", "lesson_search; echo nope", "lesson_search\necho nope",
			"lesson_search $(echo nope)", 'lesson_search "$(echo nope)"', 'lesson_search "`echo nope`"',
			"lesson_search | lesson_record", "lesson_search >out", "lesson_search 2>out", "lesson_search <(echo nope)",
			"lesson_search & lesson_record", "lesson_search || lesson_record", "VAR=1 lesson_search",
			"lesson_search 'unfinished", 'lesson_search "unfinished', "lesson_search \\",
			"lesson_record -j - <<EOF\n{}\nEOF", "lesson_record -j - <<'EOF'\n{}\n",
			"lesson_record -j - <<'EOF' >out\n{}\nEOF", "lesson_record -j - <<'EOF'\n{}\nEOF\necho nope",
		]) expect(onlyLessonCommands(command)).toBe(false);
	});

	test("omp lifecycle works in an isolated process", async () => {
		// useOmp changes the host for every extension imported in one process.
		const proc = Bun.spawn([process.execPath, "test", import.meta.path], {
			env: { ...process.env, AUTOLEARN_OMP_TEST_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		if (code !== 0) throw new Error(`${stdout}\n${stderr}`);
	});
} else {
	let suiteDir: string;
	beforeAll(() => {
		const base = path.resolve(import.meta.dir, "..", ".test-tmp");
		fs.mkdirSync(base, { recursive: true });
		suiteDir = fs.realpathSync(fs.mkdtempSync(path.join(base, "omp-")));
		process.env.HOME = path.join(suiteDir, "home");
		process.env.XDG_CONFIG_HOME = path.join(suiteDir, "config");
		process.env.GIT_CEILING_DIRECTORIES = suiteDir;
		delete process.env.PI_SUBAGENT_CHILD;
		// Even a regression must not invoke the host's timer manager or start a real pi session.
		const bin = path.join(suiteDir, "bin");
		fs.mkdirSync(bin);
		for (const command of ["systemctl", "launchctl", "pi"]) {
			fs.writeFileSync(path.join(bin, command), `#!/bin/sh\n: > '${suiteDir}/timer-command-called'\n`, { mode: 0o700 });
		}
		process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
	});
	afterAll(() => {
		if (suiteDir) fs.rmSync(suiteDir, { recursive: true, force: true });
	});

	function sandbox(name: string, config: Record<string, unknown> = {}) {
		const root = path.join(suiteDir, name);
		const cwd = path.join(root, "project");
		const vault = path.join(root, "vault");
		const dir = path.join(vault, "agent-lessons");
		const agent = path.join(root, "pi");
		const otherAgent = path.join(root, "omp");
		for (const p of [cwd, vault, agent, otherAgent]) fs.mkdirSync(p, { recursive: true });
		process.env.AUTOLEARN_PI_DIR = agent;
		process.env.PI_CODING_AGENT_DIR = otherAgent;
		const file = path.join(agent, "autolearn.json");
		fs.writeFileSync(file, JSON.stringify({ vaults: { testvault: vault }, defaultVault: "testvault", host: "fixture", ...config }));
		fs.writeFileSync(path.join(otherAgent, "autolearn.json"), JSON.stringify({ enabled: false }));
		return { cwd, dir, agent, otherAgent, file, vault };
	}

	type Host = Parameters<typeof ompExtension>[0];
	type Tool = Parameters<Host["registerTool"]>[0];
	type Command = Parameters<Host["registerCommand"]>[1];
	function fakeHost(cwd: string, kind: "main" | "sub" = "main") {
		const listeners = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const channels = new Map<string, (event: unknown) => void>();
		const tools = new Map<string, Tool>();
		const commands = new Map<string, Command>();
		const notices: string[] = [];
		const sent: unknown[] = [];
		const probes: unknown[] = [];
		const dialogs: string[] = [];
		let active = ["bash"];
		const ctx = {
			cwd, agent: { kind }, hasUI: true, isIdle: () => true,
			modelRegistry: { getAvailable: () => [{ provider: "p", id: "m" }] },
			ui: {
				notify: (message: string) => void notices.push(message),
				select: async (title: string) => { dialogs.push(title); return undefined; },
				confirm: async (title: string) => { dialogs.push(title); return false; },
				input: async (title: string) => { dialogs.push(title); return undefined; },
			},
		};
		const api = {
			on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { listeners.set(name, handler); },
			registerTool: (tool: Tool) => void tools.set(tool.name, tool),
			registerCommand: (name: string, command: Command) => void commands.set(name, command),
			getActiveTools: () => active,
			setActiveTools: (names: string[]) => void (active = names),
			sendMessage: (message: unknown) => void sent.push(message),
			appendEntry: (...args: unknown[]) => void probes.push(args),
			events: {
				on: (channel: string, callback: (event: unknown) => void) => void channels.set(channel, callback),
				emit: (channel: string, event: unknown) => channels.get(channel)?.(event),
			},
		};
		ompExtension(api as unknown as Host);
		const emit = async <T = unknown>(name: string, event: Record<string, unknown> = {}) =>
			(await listeners.get(name)?.({ type: name, ...event }, ctx)) as T | undefined;
		return {
			emit, ctx, notices, sent, probes, dialogs, tools,
			command: (args: string) => commands.get("autolearn")!.handler(args, ctx as unknown as Parameters<Command["handler"]>[1]),
			prompt: (prompt = "User request") => emit<{ systemPrompt: string[] }>("before_agent_start", { reason: "prompt", prompt, systemPrompt: ["Base", "Earlier extension"] }),
			stop: () => emit<{ continue: true; additionalContext: string }>("session_stop"),
			end: (stopReason = "stop") => emit("agent_end", { messages: [{ role: "assistant", stopReason }, { role: "toolResult" }] }),
			call: (toolName: string, input = {}, parentToolCallId?: string) => emit<{ block: boolean }>("tool_call", { toolName, input, parentToolCallId }),
			execute: (name: string, input: Record<string, unknown>) => tools.get(name)!.execute("tool-id", input, undefined, undefined, ctx as unknown as Parameters<Tool["execute"]>[4]),
			compactGate: (gate: object) => api.events.emit(COMPACT_GATE, gate),
		};
	}

	test("the prompt section stays byte-stable until clear, compaction or a settings change", async () => {
		const e = sandbox("prompt");
		const f = fakeHost(e.cwd);
		await f.emit("session_start");
		const first = (await f.prompt())!.systemPrompt;
		expect(first.slice(0, -1)).toEqual(["Base", "Earlier extension"]);
		expect(first.at(-1)).toContain("vault: testvault");
		await f.execute("lesson_record", { action: "add", topic: "changed-topic", title: "사용자 설정", body: "작업 범위가 바뀌면 설정을 다시 읽는다.", description: "설정 변경" });
		expect((await f.prompt())!.systemPrompt).toEqual(first);
		await f.emit("session_clear");
		const refreshed = (await f.prompt())!.systemPrompt;
		expect(refreshed.at(-1)).toContain("changed-topic");
		await f.execute("lesson_record", { action: "add", topic: "second-topic", title: "오류 메시지", body: "오류에는 실패한 작업의 이름을 포함한다.", description: "오류 분석" });
		expect((await f.prompt())!.systemPrompt).toEqual(refreshed);
		await f.emit("session_compact");
		expect((await f.prompt())!.systemPrompt.at(-1)).toContain("second-topic");
		await f.command("topic custom-project");
		expect((await f.prompt())!.systemPrompt.at(-1)).toContain("custom-project");
		await f.command("off");
		expect(await f.prompt()).toBeUndefined();
		await f.command("on");
		expect((await f.prompt())!.systemPrompt.at(-1)).toContain("custom-project");
		const alternate = path.join(path.dirname(e.vault), "alternate");
		fs.mkdirSync(alternate);
		const config = JSON.parse(fs.readFileSync(e.file, "utf8"));
		config.vaults.alternate = alternate;
		fs.writeFileSync(e.file, JSON.stringify(config));
		await f.command("vault alternate");
		expect((await f.prompt())!.systemPrompt.at(-1)).toContain("vault: alternate");
	});

	test("switch and branch recalculate the project instead of keeping the previous project section", async () => {
		const e = sandbox("switch");
		const f = fakeHost(e.cwd);
		await f.emit("session_start");
		expect((await f.prompt())!.systemPrompt.at(-1)).toContain("project-project");
		for (const [event, project] of [["session_switch", "switched"], ["session_branch", "branched"]]) {
			f.ctx.cwd = path.join(path.dirname(e.cwd), project);
			fs.mkdirSync(f.ctx.cwd);
			await f.emit(event);
			expect((await f.prompt())!.systemPrompt.at(-1)).toContain(`project-${project}`);
		}
	});

	test("a nested tool is not counted twice and capture unlocks tools after exactly one continuation", async () => {
		const f = fakeHost(sandbox("capture", { autoContinue: true, minToolCalls: 2 }).cwd);
		await f.emit("session_start");
		await f.prompt();
		const shell = { command: `lesson_search -j '{"query":"notes"}'` };
		await f.call("bash", shell);
		await f.call("lesson_search", {}, "outer");
		expect(await f.stop()).toBeUndefined();
		await f.end();
		await f.prompt();
		await f.call("bash", shell);
		await f.call("read");
		const continuation = await f.stop();
		expect(continuation?.continue).toBe(true);
		expect(continuation?.additionalContext).toContain("Automated capture turn");
		await f.end();
		for (const toolName of ["eval", "read", "write", "task"]) expect(await f.call(toolName)).toMatchObject({ block: true });
		expect(await f.call("bash", { command: "lesson_search; echo nope" })).toMatchObject({ block: true });
		expect(await f.call("bash", shell)).toBeUndefined();
		expect(await f.call("lesson_search", {}, "outer")).toBeUndefined();
		expect(await f.call("lesson_record", {}, "outer")).toBeUndefined();
		expect(await f.stop()).toBeUndefined();
		await f.end();
		expect(await f.call("read")).toBeUndefined();
	});

	test("an aborted or errored continuation without session_stop releases the capture guard", async () => {
		const f = fakeHost(sandbox("interruption", { autoContinue: true, minToolCalls: 1 }).cwd);
		await f.emit("session_start");
		for (const reason of ["aborted", "error"]) {
			await f.prompt();
			await f.call("read");
			expect((await f.stop())?.continue).toBe(true);
			await f.end();
			expect(await f.call("read")).toMatchObject({ block: true });
			await f.end(reason);
			expect(await f.call("read")).toBeUndefined();
		}
	});

	test("subagents do not ask for a vault or start capture turns", async () => {
		const e = sandbox("child", { defaultVault: false, autoContinue: true, minToolCalls: 0 });
		const f = fakeHost(e.cwd, "sub");
		await f.emit("session_start");
		expect(f.dialogs).toEqual([]);
		await f.command("vault testvault");
		expect((await f.prompt())!.systemPrompt.at(-1)).toContain("vault: testvault");
		expect(await f.stop()).toBeUndefined();
		await f.command("capture");
		expect(f.sent).toEqual([]);
	});

	test("omp never claims automatic tidy work or manages timers, and schedule inspection is read-only", async () => {
		const e = sandbox("tidy", { autoTidy: true, compactMinToolCalls: 0 });
		const topics = path.join(e.dir, "topics");
		fs.mkdirSync(topics, { recursive: true });
		const date = new Date().toLocaleDateString("sv-SE");
		fs.writeFileSync(path.join(topics, "signing.md"), serializeNote({
			topic: "signing", description: "서명", frontExtra: [], intro: "",
			lessons: [1, 2].map((n) => ({
				title: `첫 실기기 빌드가 서명에서 멈추면 재시도한다 ${n}`, meta: `${date} · app · fixture`,
				body: "새 워크트리의 첫 실기기 설치는 codesign이 프로비저닝 프로필을 늦게 받아 실패하므로 같은 명령을 다시 실행한다.",
			})),
		}));
		const f = fakeHost(e.cwd);
		await f.emit("session_start");
		await f.prompt();
		expect(await f.stop()).toBeUndefined();
		const tidyFile = path.join(e.dir, ".autolearn-tidy.json");
		expect(fs.existsSync(tidyFile)).toBe(false);
		const gate = { phase: "settled", defer: false };
		f.compactGate(gate);
		expect(gate.defer).toBe(false);
		const schedule = JSON.stringify({ schedule: { owner: "fixture", time: "04:00", model: "p/m", updated: new Date().toISOString() } });
		fs.writeFileSync(tidyFile, schedule);
		const name = timerName("testvault", "agent-lessons", e.dir);
		const logs = path.join(e.agent, "autolearn");
		fs.mkdirSync(logs);
		fs.writeFileSync(path.join(logs, `${name}.log`), "existing schedule log\n");
		await f.emit("session_switch");
		expect(f.dialogs).toEqual([]);
		for (const args of ["tidy", "schedule", "schedule run", "schedule install", "schedule off", "schedule set time=05:00", "schedule owner elsewhere"]) {
			await f.command(args);
			expect(f.notices.at(-1)).toBe("정리와 예약은 pi에서 실행합니다");
		}
		expect(fs.readFileSync(tidyFile, "utf8")).toBe(schedule);
		expect(fs.existsSync(path.join(suiteDir, "timer-command-called"))).toBe(false);
		expect(f.sent).toEqual([]);
		await f.command("schedule status");
		expect(f.notices.at(-1)).toContain("담당 fixture");
		await f.command("schedule log");
		expect(f.notices.at(-1)).toContain("existing schedule log");
		await f.command("tidy off");
		expect(JSON.parse(fs.readFileSync(e.file, "utf8")).autoTidy).toBe(false);
	});

	test("omp shares pi configuration and lastPrompt, uses write approval, and skips search probes", async () => {
		const e = sandbox("config");
		const f = fakeHost(e.cwd);
		await f.emit("session_start");
		await f.command("status");
		expect(f.notices.at(-1)).toContain("vault: testvault");
		expect(f.notices.at(-1)).toContain("omp에서 실행 중입니다. 정리와 압축 전 캡처는 pi에서만 실행합니다.");
		expect(f.notices.at(-1)).not.toContain("compactCapture:");
		expect(f.tools.get("lesson_search")?.approval).toBe("read");
		expect(f.tools.get("lesson_record")?.approval).toBe("write");
		await f.execute("lesson_search", { query: "test" });
		expect(f.probes).toEqual([]);
		await f.prompt();
		const local = JSON.parse(fs.readFileSync(path.join(e.agent, "autolearn-local.json"), "utf8"));
		expect(Number.isFinite(Date.parse(local.lastPrompt))).toBe(true);
		expect(fs.existsSync(path.join(e.otherAgent, "autolearn-local.json"))).toBe(false);
	});
}
