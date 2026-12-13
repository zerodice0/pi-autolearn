// Project paths and rules (one spelling for `~`, symlinks and trailing slashes; first matching rule wins and
// overlaps are reported), and the per-vault switch for sending lessons to the embedding server.
import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import autolearn from "../index.ts";
import { EMBEDDING_CONNECT, type EmbeddingApi, type EmbeddingConnect, type EmbeddingInfo, type EmbeddingSettings } from "../embedding-link.ts";
import { serverLocality, embeddingStatusLines } from "../embedding-policy.ts";
import {
	configWarnings, embeddingOffReason, embeddingOffReasonForDir, isInside, loadConfig, matchRule, matchingRules, parseConfig, projectEntry, projectTopic,
	resolveProject, ruleIssues, serializeNote, setEmbeddingVault, setProjectChoice, setProjectTopic, updateConfig, type Note,
} from "../lessons.ts";
import { autolearnSetup, type SetupEnv, type SetupUI } from "../setup.ts";
import { searchLessonsSemantic, tidyVectors, pendingBuild, INLINE_MAX } from "../semantic.ts";

const repo = path.resolve(import.meta.dir, "..");
let suiteDir: string;
let root: string;
let agentDir: string;
const saved = { dir: process.env.PI_CODING_AGENT_DIR, child: process.env.PI_SUBAGENT_CHILD, ceiling: process.env.GIT_CEILING_DIRECTORIES };
let n = 0;

beforeAll(() => {
	fs.mkdirSync(path.join(repo, ".test-tmp"), { recursive: true });
	suiteDir = fs.mkdtempSync(path.join(repo, ".test-tmp", "privacy-"));
	// The test projects lie inside this repository's checkout; git must not report the checkout as their root.
	process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync(suiteDir);
});
afterAll(() => {
	if (saved.dir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved.dir;
	if (saved.child === undefined) delete process.env.PI_SUBAGENT_CHILD;
	else process.env.PI_SUBAGENT_CHILD = saved.child;
	if (saved.ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
	else process.env.GIT_CEILING_DIRECTORIES = saved.ceiling;
	if (suiteDir) fs.rmSync(suiteDir, { recursive: true, force: true });
});
beforeEach(() => {
	root = path.join(fs.realpathSync(suiteDir), `case-${++n}`);
	fs.mkdirSync(root, { recursive: true });
	agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_SUBAGENT_CHILD;
});
const mkdir = (...p: string[]) => fs.mkdirSync(path.join(root, ...p), { recursive: true }) && path.join(root, ...p);

// ---------------------------------------------------------------- paths and rules

test("isInside: a directory whose name starts with two dots is inside its parent", () => {
	expect(isInside("/a/..cache/x", "/a")).toBe(true);
	expect(isInside("/a/b", "/a")).toBe(true);
	expect(isInside("/a", "/a")).toBe(true);
	expect(isInside("/b", "/a")).toBe(false);
	expect(isInside("/a/../b", "/a")).toBe(false);
});

test("rules: ~, a trailing slash, a symlinked prefix and a not yet existing directory under a symlink all name the same place", () => {
	const home = mkdir("home");
	const real = mkdir("home", "real-work");
	fs.symlinkSync(real, path.join(home, "work-link"));
	const project = mkdir("home", "real-work", "app");
	const rule = (prefix: string) => [{ prefix, vault: "v" }];
	for (const prefix of ["~/real-work", "~/real-work/", "~/work-link", `${home}/work-link/`, "~/work-link/./"])
		expect(matchRule(project, rule(prefix), home)?.vault, prefix).toBe("v");
	// The project may be given through the symlink too.
	expect(matchRule(path.join(home, "work-link", "app"), rule("~/real-work"), home)?.vault).toBe("v");
	// A prefix that does not exist yet still resolves through the symlink of its parent.
	const later = path.join(real, "future", "p");
	expect(matchRule(later, rule("~/work-link/future"), home)?.vault).toBe("v");
	expect(matchRule(path.join(home, "other"), rule("~/real-work"), home)).toBeUndefined();
});

test("rules: a relative prefix never matches (it would depend on the directory pi started in)", () => {
	const project = mkdir("rel", "app");
	const cwd = process.cwd();
	try {
		process.chdir(path.join(root, "rel"));
		expect(matchRule(project, [{ prefix: "app", vault: "v" }], "/nowhere")).toBeUndefined();
		expect(matchRule(project, [{ prefix: ".", vault: "v" }], "/nowhere")).toBeUndefined();
	} finally {
		process.chdir(cwd);
	}
	const vaults = { v: mkdir("vault") };
	expect(ruleIssues([{ prefix: "app", vault: "v" }], vaults).map((i) => i.kind)).toEqual(["relative"]);
});

test("rules: the first matching rule keeps its meaning; shadowed and overlapping rules are reported", () => {
	const home = mkdir("h");
	const vaults = { a: mkdir("va"), b: mkdir("vb"), c: mkdir("vc") };
	const rules = [
		{ prefix: "~/work/secret", vault: "a", exclusive: true },
		{ prefix: "~/work", vault: "b" },
		{ prefix: "~/work/secret/deep", vault: "c" }, // inside rule 1: never reached
		{ prefix: "~/work/", vault: "c" }, // same place as rule 2
		{ prefix: "~/nowhere", vault: "missing" },
	];
	const project = mkdir("h", "work", "secret", "deep", "x");
	expect(matchRule(project, rules, home)?.vault).toBe("a");
	expect(matchingRules(project, rules, home).map((m) => m.index)).toEqual([0, 1, 2, 3]);
	const issues = ruleIssues(rules, vaults, home);
	expect(issues.filter((i) => i.kind === "shadowed").map((i) => i.index)).toEqual([2, 3]);
	expect(issues.find((i) => i.kind === "overlap")?.index).toBe(1); // rule 2 contains the earlier, narrower rule 1
	expect(issues.find((i) => i.kind === "vault")?.index).toBe(4);
	expect(issues.find((i) => i.index === 3)?.message).toContain("규칙 #2");
	// Order, not specificity, decides: swapping gives the broad rule to the whole tree.
	expect(matchRule(project, [rules[1], rules[0]], home)?.vault).toBe("b");
	expect(ruleIssues([rules[1], rules[0]], vaults, home).filter((i) => i.kind === "shadowed").map((i) => i.index)).toEqual([1]);
});

test("projects and projectTopics: ~, a trailing slash and a symlink find the same project", () => {
	const home = mkdir("home2");
	const real = mkdir("home2", "code", "app");
	fs.symlinkSync(path.join(home, "code"), path.join(home, "c"));
	const vaults = { notes: mkdir("notes") };
	const cfg = parseConfig({ projects: { "~/c/app/": "notes" }, projectTopics: { "~/code/app": "my-topic" } });
	expect(resolveProject(real, cfg, vaults, home)).toMatchObject({ kind: "on", vault: "notes" });
	expect(projectEntry(cfg.projectTopics, real, home)?.value).toBe("my-topic");
	// The exact key still wins over an equivalent one.
	expect(projectEntry({ [real]: "exact", "~/code/app": "alias" }, real, home)?.value).toBe("exact");
	const off = parseConfig({ projects: { "~/code/app": false } });
	expect(resolveProject(real, off, vaults, home)).toMatchObject({ kind: "off", reason: expect.stringContaining("기록하지 않도록") });
});

test("setProjectChoice and setProjectTopic replace every spelling of the root and keep other keys", () => {
	const file = path.join(root, "autolearn.json");
	const project = mkdir("proj", "app");
	fs.writeFileSync(file, JSON.stringify({ unknown: 1, projects: { [`${project}/`]: "old", "/elsewhere": "keep" }, projectTopics: { [`${project}/`]: "old-topic" } }));
	setProjectChoice(file, project, "new");
	setProjectTopic(file, project, "new-topic");
	const raw = JSON.parse(fs.readFileSync(file, "utf8"));
	expect(raw.unknown).toBe(1);
	expect(raw.projects).toEqual({ "/elsewhere": "keep", [project]: "new" });
	expect(raw.projectTopics).toEqual({ [project]: "new-topic" });
	setProjectChoice(file, project, undefined);
	setProjectTopic(file, project, undefined);
	const after = JSON.parse(fs.readFileSync(file, "utf8"));
	expect(after.projects).toEqual({ "/elsewhere": "keep" });
	expect(after.projectTopics).toEqual({});
});

test("projectTopic reads a topic stored under another spelling of the root", () => {
	const project = mkdir("pt", "app");
	expect(projectTopic(project, { [`${project}/`]: "mine" })).toBe("mine");
	expect(projectTopic(project, {})).toBe("project-app");
});

test("configWarnings: duplicate keys, relative keys, unknown vault names and defaultVault", () => {
	const vaults = { notes: mkdir("n1") };
	const cfg = parseConfig({
		projects: { "/p/a": "notes", "/p/a/": false, relative: "notes" },
		embeddingVaults: { gone: false, notes: false, "/some/dir": false },
		defaultVault: "missing",
	});
	const w = configWarnings(cfg, vaults);
	expect(w.some((l) => l.startsWith("projects: 같은 프로젝트를 가리키는 키가 여러 개") && l.includes("/p/a, /p/a/"))).toBe(true);
	expect(w.some((l) => l.includes('키 "relative"'))).toBe(true);
	expect(w.some((l) => l.includes('"gone"는 알 수 없는 vault'))).toBe(true);
	expect(w.some((l) => l.includes('defaultVault "missing"'))).toBe(true);
	expect(w.some((l) => l.includes('"notes"'))).toBe(false);
	expect(configWarnings(parseConfig({ vaults: {} }), {})).toEqual([]);
});

// ---------------------------------------------------------------- embedding policy

test("embedding policy: on by default, so an existing config keeps working; false switches a vault off by name, alias, directory key or path", () => {
	const dir1 = mkdir("pv1");
	const dir2 = mkdir("pv2");
	const vaults = { one: dir1, uno: dir1, two: dir2 };
	expect(parseConfig({}).embeddingVaults).toEqual({});
	expect(embeddingOffReason(parseConfig({}), vaults, "one")).toBeUndefined();
	// Non-boolean values are ignored rather than switching anything.
	expect(parseConfig({ embeddingVaults: { one: "no", two: 0 } }).embeddingVaults).toEqual({});
	const byName = parseConfig({ embeddingVaults: { one: false } });
	expect(embeddingOffReason(byName, vaults, "one")).toContain('"one"');
	// The same directory under another name is off too: an alias cannot reopen it.
	expect(embeddingOffReason(byName, vaults, "uno")).toContain('"one"');
	expect(embeddingOffReason(byName, vaults, "two")).toBeUndefined();
	const byPath = parseConfig({ embeddingVaults: { [path.dirname(dir1)]: false } });
	expect(embeddingOffReason(byPath, vaults, "two")).toContain("경로");
	// A folder is judged by the vault that contains it, however the vault is named.
	const lessons = path.join(dir1, "agent-lessons");
	expect(embeddingOffReasonForDir(byName, vaults, lessons)).toContain('"one"');
	expect(embeddingOffReasonForDir(byName, vaults, path.join(dir2, "agent-lessons"))).toBeUndefined();
	expect(embeddingOffReasonForDir(parseConfig({ embeddingVaults: { [dir1]: false } }), {}, lessons)).toContain("경로");
	// A vault that is explicitly true while an alias is false is off (the safe side).
	expect(embeddingOffReason(parseConfig({ embeddingVaults: { one: false, uno: true } }), vaults, "uno")).toBeDefined();
});

test("setEmbeddingVault writes only false, removes the entry to switch back on, and keeps unknown keys", () => {
	const file = path.join(root, "autolearn.json");
	fs.writeFileSync(file, JSON.stringify({ keep: { a: 1 }, vaults: {} }));
	expect(setEmbeddingVault(file, "notes", false).embeddingVaults).toEqual({ notes: false });
	expect(JSON.parse(fs.readFileSync(file, "utf8")).keep).toEqual({ a: 1 });
	expect(setEmbeddingVault(file, "notes", true).embeddingVaults).toEqual({});
	expect(loadConfig(file).embeddingVaults).toEqual({});
});

test("serverLocality: loopback is local, everything else (including a name that might resolve here) is remote", () => {
	for (const u of ["http://127.0.0.1:18765", "http://localhost:1/x", "http://[::1]:5", "http://127.1.2.3", "http://0.0.0.0:80", "http://[::ffff:127.0.0.1]:3"])
		expect(serverLocality(u).kind, u).toBe("local");
	for (const u of ["http://server.example:18765", "http://192.168.0.4:1", "https://10.0.0.2", "http://127.0.0.1.example.com"]) expect(serverLocality(u).kind, u).toBe("remote");
	expect(serverLocality("").kind).toBe("unset");
	expect(serverLocality(undefined).kind).toBe("unset");
	expect(serverLocality("not a url").kind).toBe("unknown");
	expect(serverLocality("http://server.example:1").label).toBe("원격(server.example)");
	const lines = embeddingStatusLines({ found: true, mode: "on", url: "http://server.example:1", vault: "work", vaultOff: undefined }).join("\n");
	expect(lines).toContain("원격(server.example)");
	expect(lines).toContain("이 기기 밖으로");
	expect(lines).toContain("검색어");
	expect(lines).toContain("제목, 주제 이름, 본문");
	expect(embeddingStatusLines({ found: true, mode: "on", url: "http://127.0.0.1:1", vault: "work", vaultOff: "vault \"work\"의 임베딩 전송이 꺼져 있음" })[0]).toContain("꺼짐, 보내지 않음");
});

// ---------------------------------------------------------------- nothing is sent from a vault that is off

const DIM = 8;
function fakeEmbedding(opts: Partial<EmbeddingSettings> = {}) {
	const settings: EmbeddingSettings = { mode: "on", url: "http://server.example:18765", timeoutMs: 1000, ...opts };
	const info: EmbeddingInfo = { model: "test/embed-1", dim: DIM, docFormat: "title: {title} | text: {text}", queryPrompt: "q" };
	const sent = { queries: [] as string[], docs: [] as string[], probes: 0 };
	const enc = (t: string) => {
		const v = new Float32Array(DIM);
		for (let i = 0; i < t.length; i++) v[t.charCodeAt(i) % DIM] += 1;
		return v;
	};
	const cosine: EmbeddingApi["cosine"] = (a, b) => Array.from(a).reduce((d, x, i) => d + x * b[i], 0) / ((Math.hypot(...Array.from(a)) * Math.hypot(...Array.from(b))) || 1);
	const api: EmbeddingApi = {
		version: 1, provider: "test", dim: DIM, maxBatch: 64, cosine,
		settings: () => settings,
		status: () => ({ state: "ok", info }),
		statusLine: () => `연결됨 (${info.model})`,
		probe: async () => (sent.probes++, { state: "ok" as const }),
		embedQueries: async (texts) => (sent.queries.push(...texts), { info, vectors: texts.map(enc), ms: 1 }),
		embedDocuments: async (docs) => (sent.docs.push(...docs.map((d) => d.title)), { info, vectors: docs.map((d) => enc(`${d.title}${d.text}`)), ms: 1 }),
		topK: (q, vectors, k) => vectors.map((v, index) => ({ index, score: cosine(q, v) })).sort((a, b) => b.score - a.score).slice(0, k),
	};
	return { api, sent, settings };
}

const lesson = (title: string, body: string) => ({ title, meta: "2026-12-01 · app · laptop", body });
const writeNote = (dir: string, topic: string, lessons: Note["lessons"]) => {
	fs.mkdirSync(path.join(dir, "topics"), { recursive: true });
	fs.writeFileSync(path.join(dir, "topics", `${topic}.md`), serializeNote({ topic, description: "d", frontExtra: [], intro: "", lessons }));
};

test("semantic: a blocked folder sends nothing for a search and answers by words with the reason", async () => {
	const dir = path.join(mkdir("sv"), "agent-lessons");
	writeNote(dir, "ios", [lesson("signing", "codesign fails"), lesson("other", "weather")]);
	const s = fakeEmbedding();
	const out = await searchLessonsSemantic(dir, { query: "codesign" }, { embedding: s.api, blocked: () => "vault \"sv\"의 임베딩 전송이 꺼져 있음" });
	expect(out.split("\n")[0]).toBe('검색 방식: 단어 검색 (이유: vault "sv"의 임베딩 전송이 꺼져 있음)');
	expect(out).toContain("signing");
	expect(s.sent).toEqual({ queries: [], docs: [], probes: 0 });
	// Not blocked: the same call sends.
	const on = await searchLessonsSemantic(dir, { query: "codesign" }, { embedding: s.api, blocked: () => undefined });
	expect(on.split("\n")[0]).toContain("의미 검색");
	expect(s.sent.queries).toEqual(["codesign"]);
});

test("semantic: tidyVectors of a blocked folder sends nothing, with or without waiting, and as a child", async () => {
	const dir = path.join(mkdir("tv"), "agent-lessons");
	writeNote(dir, "ios", [lesson("signing", "codesign fails")]);
	const notes = (await import("../lessons.ts")).readNotes(dir);
	const s = fakeEmbedding();
	for (const opts of [{ wait: true }, { wait: false }, { wait: false, child: true }]) {
		const r = await tidyVectors(dir, notes, { embedding: () => s.api, blocked: () => "off", ...opts });
		expect(r).toEqual({ reason: "off" });
	}
	expect(s.sent).toEqual({ queries: [], docs: [], probes: 0 });
});

test("semantic: a background build stops after the batch in flight when the vault is switched off", async () => {
	const dir = path.join(mkdir("bg"), "agent-lessons");
	writeNote(dir, "many", Array.from({ length: INLINE_MAX * 2 + 4 }, (_, i) => lesson(`item ${i}`, `car ${i}`)));
	const s = fakeEmbedding();
	let off = false;
	const docs = s.api.embedDocuments;
	let batches = 0;
	s.api.embedDocuments = async (...a) => {
		batches++;
		const r = await docs(...a);
		off = true; // the user switches the vault off while the first batch is in flight
		return r;
	};
	const out = await searchLessonsSemantic(dir, { query: "car" }, { embedding: () => s.api, blocked: () => (off ? "off" : undefined) });
	expect(out.split("\n")[0]).toContain("백그라운드에서 만드는 중");
	await pendingBuild(dir);
	expect(batches).toBe(1);
	expect(s.sent.docs).toHaveLength(16);
});

// ---------------------------------------------------------------- wiring in index.ts

function fakePi(hasUI: boolean, provider: () => EmbeddingApi | undefined, ui: object = {}) {
	const handlers = new Map<string, ((e: any, c: any) => unknown)[]>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	let active: string[] = [];
	const pi = {
		on: (name: string, h: any) => void handlers.set(name, [...(handlers.get(name) ?? []), h]),
		registerTool: (t: any) => void tools.set(t.name, t),
		registerCommand: (name: string, c: any) => void commands.set(name, c),
		registerFlag: () => {},
		getFlag: () => undefined,
		getActiveTools: () => active,
		setActiveTools: (a: string[]) => void (active = a),
		sendMessage: () => {},
		appendEntry: () => {},
		events: { on: () => {}, emit: (channel: string, req: EmbeddingConnect) => {
			if (channel !== EMBEDDING_CONNECT || req.want !== 1) return;
			const api = provider();
			if (api) req.reply(api);
		} },
	};
	const notes: string[] = [];
	const ctx: any = { cwd: path.join(root, "project"), hasUI, ui: { notify: (m: string) => void notes.push(m), select: async () => undefined, input: async () => undefined, confirm: async () => false, ...ui }, isIdle: () => true };
	const emit = async (name: string, event: Record<string, unknown> = {}) => {
		let last: unknown;
		for (const h of handlers.get(name) ?? []) last = (await h({ type: name, ...event }, ctx)) ?? last;
		return last;
	};
	autolearn(pi as any);
	return { emit, tools, commands, ctx, notes };
}

const configFile = () => path.join(agentDir, "autolearn.json");
const writeConfig = (c: object) => fs.writeFileSync(configFile(), JSON.stringify(c));
const text = (r: any) => r.content[0].text as string;

test("wiring: lesson_search sends nothing from a vault that is off, follows a change at once, and status says so", async () => {
	const vault = fs.realpathSync(mkdir("v-wire"));
	mkdir("project");
	writeNote(path.join(vault, "agent-lessons"), "ios", [lesson("signing", "codesign fails"), lesson("other", "weather")]);
	writeConfig({ vaults: { wire: vault }, defaultVault: "wire", host: "h", autoTidy: false, embeddingVaults: { wire: false } });
	const s = fakeEmbedding();
	const f = fakePi(false, () => s.api);
	await f.emit("session_start");
	const out = text(await f.tools.get("lesson_search").execute("1", { query: "codesign" }));
	expect(out.split("\n")[0]).toContain("단어 검색 (이유: vault \"wire\"의 임베딩 전송이 꺼져 있음");
	expect(out).toContain("signing");
	expect(s.sent).toEqual({ queries: [], docs: [], probes: 0 });
	await f.commands.get("autolearn").handler("status", f.ctx);
	const status = f.notes.at(-1)!;
	expect(status).toContain("embedding send: vault wire: 꺼짐, 보내지 않음 (서버: 원격(server.example))");
	expect(status).toContain("embedding scope:");
	expect(s.sent.probes).toBe(0);
	// Switching it on in the file (as another session or the setup would) applies to the next search without a reload.
	setEmbeddingVault(configFile(), "wire", true);
	const on = text(await f.tools.get("lesson_search").execute("2", { query: "codesign" }));
	expect(on.split("\n")[0]).toContain("의미 검색");
	expect(s.sent.queries).toEqual(["codesign"]);
	await f.commands.get("autolearn").handler("status", f.ctx);
	expect(f.notes.at(-1)).toContain("embedding send: vault wire: 켜짐, 서버(원격(server.example))로 보냄 — 교훈 내용이 이 기기 밖으로 나갈 수 있음");
	expect(s.sent.probes).toBe(1);
	// Back off through an alias of the same directory.
	updateConfig(configFile(), (raw) => void (raw.vaults = { wire: vault, alias: vault }));
	setEmbeddingVault(configFile(), "alias", false);
	const before = s.sent.queries.length;
	expect(text(await f.tools.get("lesson_search").execute("3", { query: "codesign" }))).toContain("단어 검색");
	expect(s.sent.queries).toHaveLength(before);
});

test("wiring: an unreadable config blocks sending instead of allowing it", async () => {
	const vault = fs.realpathSync(mkdir("v-bad"));
	mkdir("project");
	writeNote(path.join(vault, "agent-lessons"), "ios", [lesson("signing", "codesign fails")]);
	writeConfig({ vaults: { bad: vault }, defaultVault: "bad", host: "h", autoTidy: false });
	const s = fakeEmbedding();
	const f = fakePi(false, () => s.api);
	await f.emit("session_start");
	fs.writeFileSync(configFile(), "{ not json");
	const out = text(await f.tools.get("lesson_search").execute("1", { query: "codesign" }));
	expect(out.split("\n")[0]).toContain("임베딩 전송을 막음");
	expect(s.sent).toEqual({ queries: [], docs: [], probes: 0 });
});

test("wiring: with defaultVault \"none\" the answer is kept for the project and the default stays none", async () => {
	const vault = fs.realpathSync(mkdir("v-ask"));
	const project = mkdir("project");
	writeConfig({ vaults: { askme: vault }, defaultVault: false, host: "h", autoTidy: false });
	const f = fakePi(true, () => undefined, { select: async (_t: string, o: string[]) => o.find((x) => x === "askme") });
	await f.emit("session_start");
	await new Promise((r) => setTimeout(r, 50));
	const raw = JSON.parse(fs.readFileSync(configFile(), "utf8"));
	expect(raw.defaultVault).toBe(false);
	expect(raw.projects).toEqual({ [fs.realpathSync(project)]: "askme" });
});

test("wiring: status shows the rule that applies, the rules it hides, and config warnings", async () => {
	const vault = fs.realpathSync(mkdir("v-rule"));
	const project = mkdir("work", "project");
	writeConfig({
		vaults: { r: vault },
		host: "h",
		autoTidy: false,
		rules: [{ prefix: root + "/work", vault: "r", folder: "lessons" }, { prefix: root + "/work/project", vault: "r" }],
	});
	const f = fakePi(false, () => undefined);
	f.ctx.cwd = project;
	await f.emit("session_start");
	await f.commands.get("autolearn").handler("status", f.ctx);
	const status = f.notes.at(-1)!;
	expect(status).toContain(`rule: #1 ${root}/work → r/lessons (처음 맞는 규칙)`);
	expect(status).toContain("rule (가려짐): #2");
	expect(status).toContain("config warning: 규칙 #2");
});

// ---------------------------------------------------------------- setup screen

type Answer = string | undefined | ((title: string, options?: string[]) => string | undefined);
const pick = (prefix: string): Answer => (title, options) => {
	const o = options?.find((x) => x.startsWith(prefix));
	if (!o) throw new Error(`no option starting with "${prefix}" in [${options?.join(" | ")}] (${title})`);
	return o;
};
function harness(answers: Answer[], extra: Partial<SetupEnv> = {}) {
	const asked: { kind: string; title: string; options?: string[] }[] = [];
	const calls = { changed: 0 };
	const next = (kind: string, title: string, options?: string[]) => {
		asked.push({ kind, title, options });
		if (!answers.length) throw new Error(`unexpected ${kind}: ${title}`);
		const a = answers.shift();
		return typeof a === "function" ? a(title, options) : a;
	};
	const ui: SetupUI = { select: async (t, o) => next("select", t, o), input: async (t) => next("input", t), notify: () => {} };
	const env: SetupEnv = {
		file: configFile(),
		root: "/work/proj",
		vaults: (cfg) => ({ ...cfg.vaults }),
		projectTopic: () => "project-proj",
		defaultTopic: () => "project-proj",
		changed: () => void calls.changed++,
		schedule: async () => {},
		...extra,
	};
	return { run: () => autolearnSetup(ui, env), asked, calls };
}

test("setup: the embedding screen shows what is sent and where, and switches a vault off and on", async () => {
	const a = mkdir("sa");
	const b = mkdir("sb");
	writeConfig({ vaults: { alpha: a, beta: b } });
	const h = harness([pick("임베딩 전송"), pick("alpha"), pick("alpha"), pick("← 뒤로"), "닫기"], { embedding: () => ({ found: true, mode: "on", url: "http://server.example:1" }) });
	await h.run();
	const screen = h.asked.filter((x) => x.title.startsWith("임베딩 전송"));
	expect(screen).toHaveLength(3);
	const first = screen[0];
	expect(first.title).toContain("검색어");
	expect(first.title).toContain("제목, 주제 이름, 본문");
	expect(first.title).toContain("서버: 원격(server.example)");
	expect(first.title).toContain("기기 밖으로");
	expect(first.options).toEqual(["alpha: 켜짐", "beta: 켜짐", "← 뒤로"]);
	expect(screen[1].options).toEqual(["alpha: 꺼짐 (보내지 않음)", "beta: 켜짐", "← 뒤로"]);
	expect(screen[1].title).toContain("alpha: 임베딩 전송을 껐습니다");
	expect(screen[2].options).toEqual(["alpha: 켜짐", "beta: 켜짐", "← 뒤로"]);
	expect(loadConfig(configFile()).embeddingVaults).toEqual({});
	expect(h.calls.changed).toBe(2);
	const menu = h.asked.filter((x) => x.title.startsWith("autolearn 설정"));
	expect(menu[0].options).toContain("임베딩 전송: 서버 원격(server.example) · 꺼진 vault 0개");
});

test("setup: a vault that is off through an alias cannot be switched on from its own row, and the reason is shown", async () => {
	const a = mkdir("sc");
	writeConfig({ vaults: { alpha: a, alias: a }, embeddingVaults: { alpha: false } });
	const h = harness([pick("임베딩 전송"), pick("alias"), pick("← 뒤로"), "닫기"]);
	await h.run();
	const screens = h.asked.filter((x) => x.title.startsWith("임베딩 전송"));
	expect(screens[0].options).toEqual(["alias: 꺼짐 (보내지 않음)", "alpha: 꺼짐 (보내지 않음)", "← 뒤로"]);
	expect(screens[1].title).toContain('"alpha"');
	expect(loadConfig(configFile()).embeddingVaults).toEqual({ alpha: false });
	expect(screens[0].title).toContain("임베딩 확장(pi-embedding-gemma2)이 없어");
});

test("setup: the rules screen shows the applied rule and warnings", async () => {
	const v = mkdir("sd");
	writeConfig({ vaults: { v }, rules: [{ prefix: "/work", vault: "v" }, { prefix: "/work/proj", vault: "v" }] });
	const h = harness([pick("rules"), pick("← 뒤로"), "닫기"]);
	await h.run();
	const rulesScreen = h.asked.find((x) => x.title.startsWith("rules"))!;
	expect(rulesScreen.title).toContain("현재 프로젝트에는 규칙 #1(/work)이 적용됩니다 (#2도 맞지만 가려짐)");
	expect(rulesScreen.title).toContain("경고: 규칙 #2");
	expect(h.asked[0].options).toContain("rules: 2개 · 경고 1");
});

test("setup: a prefix that spells an existing rule's place differently is refused", async () => {
	const v = mkdir("se");
	const work = mkdir("se-work");
	fs.symlinkSync(work, path.join(root, "se-link"));
	writeConfig({ vaults: { v }, rules: [{ prefix: work, vault: "v" }] });
	const h = harness([pick("rules"), pick("+ 규칙 추가"), `${root}/se-link/`, undefined]);
	await h.run();
	const inputs = h.asked.filter((x) => x.kind === "input");
	expect(inputs).toHaveLength(2);
	expect(inputs[1].title).toContain("규칙 #1");
	expect(inputs[1].title).toContain("규칙이 이미 있습니다 (규칙 #1");
	expect(loadConfig(configFile()).rules).toHaveLength(1);
});
