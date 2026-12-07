// lesson_search with semantic ranking: the answer's first line, the fallback to word search with its
// reason, the per-host vector cache, who may build it, and the wiring in index.ts.
import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import autolearn from "../index.ts";
import { embeddingStatus, resetEmbeddingState } from "../embedding.ts";
import { serializeNote, searchLessons, type Note } from "../lessons.ts";
import { cacheBase, INLINE_MAX, pendingBuild, searchLessonsSemantic, writeVectors } from "../semantic.ts";
import { fakeServer } from "./fake-embed-server.ts";

const repo = path.resolve(import.meta.dir, "..");
let suiteDir: string;
let agentDir: string;
let vault: string;
let dir: string;
const saved = { dir: process.env.PI_CODING_AGENT_DIR, child: process.env.PI_SUBAGENT_CHILD };
let n = 0;

beforeAll(() => {
	fs.mkdirSync(path.join(repo, ".test-tmp"), { recursive: true });
	suiteDir = fs.mkdtempSync(path.join(repo, ".test-tmp", "semantic-"));
});
afterAll(() => {
	if (saved.dir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved.dir;
	if (saved.child === undefined) delete process.env.PI_SUBAGENT_CHILD;
	else process.env.PI_SUBAGENT_CHILD = saved.child;
	resetEmbeddingState();
	if (suiteDir) fs.rmSync(suiteDir, { recursive: true, force: true });
});
beforeEach(() => {
	const root = path.join(suiteDir, `case-${++n}`);
	agentDir = path.join(root, "agent");
	vault = path.join(root, "vault");
	fs.mkdirSync(vault, { recursive: true });
	vault = fs.realpathSync(vault);
	dir = path.join(vault, "agent-lessons");
	fs.mkdirSync(path.join(dir, "topics"), { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_SUBAGENT_CHILD;
	resetEmbeddingState();
});

const lesson = (title: string, body: string) => ({ title, meta: "2026-12-01 · app · laptop", body });
const note = (topic: string, lessons: Note["lessons"]): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons });
const writeNote = (topic: string, lessons: Note["lessons"]) => {
	fs.mkdirSync(path.dirname(path.join(dir, "topics", `${topic}.md`)), { recursive: true });
	fs.writeFileSync(path.join(dir, "topics", `${topic}.md`), serializeNote(note(topic, lessons)));
};
const useServer = (url: string, extra: object = {}) => fs.writeFileSync(path.join(agentDir, "embedding.json"), JSON.stringify({ mode: "on", url, timeoutMs: 1000, ...extra }));
const files = (root: string): string[] => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => path.join(d.parentPath, d.name)).sort();
const firstLine = (s: string) => s.split("\n")[0];
const titles = (s: string) => [...s.matchAll(/^### \S+ › (.+)$/gm)].map((m) => m[1]);

const seed = () => {
	writeNote("ios", [lesson("signing", "codesign fails on the first build, retry"), lesson("simulator", "the vault notes folder syncs")]);
	writeNote("tools", [lesson("garage", "the automobile needs repeat checks"), lesson("misc", "unrelated words about weather")]);
};

test("semantic: lessons are ranked by meaning, not by shared words, and the first line says so", async () => {
	seed();
	const s = fakeServer();
	try {
		useServer(s.url);
		const q = { query: "vehicle again" };
		// No lesson has the words "vehicle" or "again": the word search finds nothing.
		expect(searchLessons(dir, q)).toContain("일치하는 교훈이 없습니다");
		const out = await searchLessonsSemantic(dir, q);
		expect(firstLine(out)).toBe("검색 방식: 의미 검색 (test/embed-1) · 교훈 4개 중 4개 표시");
		expect(titles(out)[0]).toBe("garage");
		expect(titles(out)).toHaveLength(4);
		expect(titles(await searchLessonsSemantic(dir, { query: "vehicle again", limit: 2 }))).toHaveLength(2);
		// topic scope
		const scoped = await searchLessonsSemantic(dir, { query: "vehicle again", topic: "ios" });
		expect(titles(scoped).sort()).toEqual(["signing", "simulator"]);
		expect(firstLine(scoped)).toContain("교훈 2개 중 2개");
		// an unknown topic has nothing to rank: word search answers and says why
		expect(firstLine(await searchLessonsSemantic(dir, { query: "vehicle", topic: "nope" }))).toContain("이유: 검색할 교훈이 없음");
	} finally {
		s.stop();
	}
});

test("semantic: the 8KB cap and an empty query behave as before", async () => {
	writeNote("big", Array.from({ length: 20 }, (_, i) => lesson(`l${i}`, `car ${"x".repeat(900)} ${i}`)));
	const s = fakeServer();
	try {
		useServer(s.url);
		await searchLessonsSemantic(dir, { query: "car" }); // 20 > 16: starts the fill
		await pendingBuild(dir);
		const out = await searchLessonsSemantic(dir, { query: "car", limit: 20 });
		expect(firstLine(out)).toContain("의미 검색");
		expect(Buffer.byteLength(out)).toBeLessThanOrEqual(8 * 1024);
		expect(out).toContain("8KB에서 잘림");
		// An empty query lists titles exactly like searchLessons, with no method line.
		expect(await searchLessonsSemantic(dir, { query: "", topic: "big" })).toBe(searchLessons(dir, { query: "", topic: "big" }));
		expect(await searchLessonsSemantic(dir, { query: "  " })).toBe(searchLessons(dir, { query: "  " }));
	} finally {
		s.stop();
	}
});

test("fallback: off, unset, invalid, unreachable and loading all answer with the word search and the reason", async () => {
	seed();
	const lexical = searchLessons(dir, { query: "codesign" });
	const check = async (reason: string) => {
		const out = await searchLessonsSemantic(dir, { query: "codesign" });
		expect(firstLine(out).startsWith("검색 방식: 단어 검색 (이유: ")).toBe(true);
		expect(firstLine(out)).toContain(reason);
		expect(out.split("\n").slice(2).join("\n")).toBe(lexical);
	};
	await check("임베딩 서버 주소가 설정되지 않음"); // no embedding.json
	fs.writeFileSync(path.join(agentDir, "embedding.json"), JSON.stringify({ mode: "off", url: "http://server.example:18765" }));
	await check("임베딩 검색이 꺼져 있음");
	fs.writeFileSync(path.join(agentDir, "embedding.json"), "{bad");
	await check("임베딩 설정 파일을 쓸 수 없음");
	const dead = fakeServer();
	const deadUrl = dead.url;
	dead.stop();
	useServer(deadUrl);
	resetEmbeddingState();
	const t0 = Date.now();
	await check("임베딩 서버를 쓸 수 없음: 연결할 수 없음");
	expect(Date.now() - t0).toBeLessThan(2000);
	const loading = fakeServer({ loading: true });
	try {
		useServer(loading.url);
		resetEmbeddingState();
		await check("서버가 모델을 읽는 중");
	} finally {
		loading.stop();
	}
});

test("fallback: a server that stops answering mid-session costs one failed call, then nothing", async () => {
	seed();
	const s = fakeServer();
	useServer(s.url);
	expect(firstLine(await searchLessonsSemantic(dir, { query: "automobile" }))).toContain("의미 검색");
	s.stop();
	const t0 = Date.now();
	expect(firstLine(await searchLessonsSemantic(dir, { query: "automobile" }))).toContain("단어 검색");
	expect(Date.now() - t0).toBeLessThan(2000);
	const t1 = Date.now();
	expect(firstLine(await searchLessonsSemantic(dir, { query: "automobile" }))).toContain("5분 뒤 다시 시도");
	expect(Date.now() - t1).toBeLessThan(100);
});

test("cache: only changed lessons are embedded again; the cache lives outside the vault", async () => {
	seed();
	const before = files(vault);
	const s = fakeServer();
	try {
		useServer(s.url);
		await searchLessonsSemantic(dir, { query: "vehicle" });
		expect(s.docTitles.sort()).toEqual(["garage", "misc", "signing", "simulator"]);
		expect(fs.existsSync(`${cacheBase(dir)}.json`)).toBe(true);
		expect(cacheBase(dir).startsWith(path.join(agentDir, "cache", "autolearn-embeddings"))).toBe(true);
		s.docTitles.length = 0;
		await searchLessonsSemantic(dir, { query: "build" });
		expect(s.docTitles).toEqual([]);
		// One body changes, one lesson is added, one is deleted: two are embedded.
		writeNote("tools", [lesson("garage", "the automobile needs repeat checks, and more"), lesson("fresh", "a new car lesson")]);
		await searchLessonsSemantic(dir, { query: "build" });
		expect(s.docTitles.sort()).toEqual(["fresh", "garage"]);
		s.docTitles.length = 0;
		await searchLessonsSemantic(dir, { query: "build" });
		expect(s.docTitles).toEqual([]);
		// Moving a lesson to another topic changes its key too.
		writeNote("ios", [lesson("signing", "codesign fails on the first build, retry")]);
		writeNote("tools", [lesson("garage", "the automobile needs repeat checks, and more"), lesson("fresh", "a new car lesson"), lesson("simulator", "the vault notes folder syncs")]);
		await searchLessonsSemantic(dir, { query: "build" });
		expect(s.docTitles).toEqual(["simulator"]);
		expect(files(vault).filter((f) => !f.startsWith(path.join(dir, "topics")))).toEqual(before.filter((f) => !f.startsWith(path.join(dir, "topics"))));
	} finally {
		s.stop();
	}
});

test("cache: a changed model or document format drops the cache and every lesson is embedded again", async () => {
	seed();
	const s = fakeServer();
	try {
		useServer(s.url);
		await searchLessonsSemantic(dir, { query: "vehicle" });
		const file = `${cacheBase(dir)}.json`;
		expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ model: "test/embed-1", dim: 768, docFormat: "title: {title} | text: {text}" });
		s.docTitles.length = 0;
		s.opt.model = "test/embed-2";
		resetEmbeddingState(s.url); // the client looks at the server again, as it does every ten minutes
		await searchLessonsSemantic(dir, { query: "vehicle" });
		expect(s.docTitles).toHaveLength(4);
		expect(JSON.parse(fs.readFileSync(file, "utf8")).model).toBe("test/embed-2");
		s.docTitles.length = 0;
		s.opt.docFormat = "other: {title} {text}";
		resetEmbeddingState(s.url);
		await searchLessonsSemantic(dir, { query: "vehicle" });
		expect(s.docTitles).toHaveLength(4);
		expect(JSON.parse(fs.readFileSync(file, "utf8")).docFormat).toBe("other: {title} {text}");
	} finally {
		s.stop();
	}
});

test("cache: many missing lessons are answered by word search while the cache fills in the background", async () => {
	writeNote("many", Array.from({ length: INLINE_MAX + 5 }, (_, i) => lesson(`item ${i}`, `car number ${i}`)));
	const s = fakeServer();
	try {
		useServer(s.url);
		const first = await searchLessonsSemantic(dir, { query: "car" });
		expect(firstLine(first)).toContain(`이유: 교훈 ${INLINE_MAX + 5}개의 벡터가 아직 없음 (백그라운드에서 만드는 중)`);
		await pendingBuild(dir);
		expect(pendingBuild(dir)).toBeUndefined();
		expect(s.docTitles).toHaveLength(INLINE_MAX + 5);
		expect(fs.existsSync(`${cacheBase(dir)}.build.lock`)).toBe(false);
		s.docTitles.length = 0;
		expect(firstLine(await searchLessonsSemantic(dir, { query: "car" }))).toContain("의미 검색");
		expect(s.docTitles).toEqual([]);
		// Stale vectors are dropped by the next build: delete half of the lessons, add many new ones.
		writeNote("many", Array.from({ length: INLINE_MAX + 2 }, (_, i) => lesson(`new ${i}`, `automobile ${i}`)));
		await searchLessonsSemantic(dir, { query: "car" });
		await pendingBuild(dir);
		expect(Object.keys(JSON.parse(fs.readFileSync(`${cacheBase(dir)}.json`, "utf8")).vectors)).toHaveLength(INLINE_MAX + 2);
	} finally {
		s.stop();
	}
});

test("cache: one session per host builds; a live lock keeps others out and a dead one is taken over", async () => {
	writeNote("many", Array.from({ length: INLINE_MAX + 3 }, (_, i) => lesson(`item ${i}`, `car number ${i}`)));
	const s = fakeServer();
	try {
		useServer(s.url);
		const lock = `${cacheBase(dir)}.build.lock`;
		fs.mkdirSync(path.dirname(lock), { recursive: true });
		fs.writeFileSync(lock, `${process.pid}\n`); // held by a live process (this one stands in for another session)
		const held = await searchLessonsSemantic(dir, { query: "car" });
		expect(firstLine(held)).toContain("다른 세션이 만드는 중");
		expect(pendingBuild(dir)).toBeUndefined();
		expect(s.docTitles).toEqual([]);
		fs.writeFileSync(lock, "999999\n"); // its holder is gone
		const taken = await searchLessonsSemantic(dir, { query: "car" });
		expect(firstLine(taken)).toContain("백그라운드에서 만드는 중");
		await pendingBuild(dir);
		expect(s.docTitles).toHaveLength(INLINE_MAX + 3);
		// A lock nobody touched for minutes is stale even if the pid is alive.
		fs.writeFileSync(lock, `${process.pid}\n`);
		const old = new Date(Date.now() - 10 * 60_000);
		fs.utimesSync(lock, old, old);
		writeNote("many", Array.from({ length: INLINE_MAX + 3 }, (_, i) => lesson(`other ${i}`, `car other ${i}`)));
		await searchLessonsSemantic(dir, { query: "car" });
		await pendingBuild(dir);
		expect(s.docTitles).toHaveLength(2 * (INLINE_MAX + 3));
	} finally {
		s.stop();
	}
});

test("cache: a build lock whose pid cannot be read yet is left alone for a short while, then taken over", async () => {
	writeNote("many", Array.from({ length: INLINE_MAX + 3 }, (_, i) => lesson(`item ${i}`, `car number ${i}`)));
	const s = fakeServer();
	try {
		useServer(s.url);
		const lock = `${cacheBase(dir)}.build.lock`;
		fs.mkdirSync(path.dirname(lock), { recursive: true });
		fs.writeFileSync(lock, ""); // just created by another session, pid not written yet
		const fresh = await searchLessonsSemantic(dir, { query: "car" });
		expect(firstLine(fresh)).toContain("다른 세션이 만드는 중");
		expect(pendingBuild(dir)).toBeUndefined();
		expect(fs.readFileSync(lock, "utf8")).toBe("");
		const old = new Date(Date.now() - 30_000);
		fs.utimesSync(lock, old, old); // nobody filled it in for a long time
		expect(firstLine(await searchLessonsSemantic(dir, { query: "car" }))).toContain("백그라운드에서 만드는 중");
		await pendingBuild(dir);
		expect(s.docTitles).toHaveLength(INLINE_MAX + 3);
	} finally {
		s.stop();
	}
});

test("budget: a busy cache lock is not waited for once the budget is spent, and never past it; the vectors are saved later", async () => {
	seed();
	const s = fakeServer();
	try {
		useServer(s.url);
		const first = await searchLessonsSemantic(dir, { query: "car" }); // warms the server info; vectors are saved
		expect(firstLine(first)).toContain("의미 검색");
		const lock = `${cacheBase(dir)}.json.lock`;
		fs.writeFileSync(lock, `${process.pid}\n`); // a fresh lock held by another session
		const info = { model: "test/embed-1", dim: 768, docFormat: "title: {title} | text: {text}" };
		const t0 = Date.now();
		expect(() => writeVectors(dir, info, new Map([["k", new Float32Array(768)]]), undefined, 0)).toThrow();
		expect(Date.now() - t0).toBeLessThan(100);
		expect(fs.readFileSync(lock, "utf8")).toBe(`${process.pid}\n`);
		// A search with an uncached lesson waits for that lock at most for what is left of its budget, then answers.
		writeNote("extra", [lesson("fresh", "a new automobile lesson")]);
		const t1 = Date.now();
		const second = await searchLessonsSemantic(dir, { query: "car" });
		expect(firstLine(second)).toContain("의미 검색");
		expect(Date.now() - t1).toBeLessThan(1000 + MARGIN_MS);
		fs.rmSync(lock);
		const vectors = JSON.parse(fs.readFileSync(`${cacheBase(dir)}.json`, "utf8")).vectors;
		expect(Object.keys(vectors)).toHaveLength(4); // the new lesson was not saved; the next search does
	} finally {
		s.stop();
	}
});

test("budget: while this process builds the vault, a search does not embed documents inline", async () => {
	writeNote("many", Array.from({ length: INLINE_MAX + 4 }, (_, i) => lesson(`item ${i}`, `car number ${i}`)));
	writeNote("few", [lesson("one", "automobile alone"), lesson("two", "vehicle alone")]);
	const s = fakeServer({ docDelayMs: 700 });
	try {
		useServer(s.url, { timeoutMs: 5000 });
		const first = await searchLessonsSemantic(dir, { query: "car", topic: "many" });
		expect(firstLine(first)).toContain("백그라운드에서 만드는 중");
		expect(pendingBuild(dir)).toBeDefined();
		const before = s.docTitles.length;
		const t0 = Date.now();
		const second = await searchLessonsSemantic(dir, { query: "car", topic: "few" }); // 2 missing: small enough for inline
		expect(firstLine(second)).toContain("교훈 2개의 벡터가 아직 없음 (백그라운드에서 만드는 중)");
		expect(Date.now() - t0).toBeLessThan(500);
		expect(s.docTitles.slice(before)).not.toContain("one");
		await pendingBuild(dir);
	} finally {
		s.stop();
	}
});

test("child: a subagent child uses cached vectors and never embeds documents or writes the cache", async () => {
	seed();
	const s = fakeServer();
	try {
		useServer(s.url);
		const cold = await searchLessonsSemantic(dir, { query: "vehicle" }, { child: true });
		expect(firstLine(cold)).toContain("이유: 교훈 4개의 벡터가 캐시에 없음");
		expect(s.docTitles).toEqual([]);
		expect(fs.existsSync(`${cacheBase(dir)}.json`)).toBe(false);
		// A parent session fills the cache; the child then ranks by meaning without a document request.
		await searchLessonsSemantic(dir, { query: "vehicle" });
		const docRequests = s.embedRequests().filter((r) => r.body.kind === "document").length;
		const warm = await searchLessonsSemantic(dir, { query: "vehicle" }, { child: true });
		expect(firstLine(warm)).toContain("의미 검색");
		expect(s.embedRequests().filter((r) => r.body.kind === "document")).toHaveLength(docRequests);
		// A lesson changed after that: the child falls back instead of embedding it, and does not touch the cache.
		const cacheBefore = fs.readFileSync(`${cacheBase(dir)}.json`, "utf8");
		writeNote("tools", [lesson("garage", "changed body"), lesson("misc", "unrelated words about weather")]);
		const changed = await searchLessonsSemantic(dir, { query: "vehicle" }, { child: true });
		expect(firstLine(changed)).toContain("교훈 1개의 벡터가 캐시에 없음");
		expect(fs.readFileSync(`${cacheBase(dir)}.json`, "utf8")).toBe(cacheBefore);
		// Many missing: the child does not start a build either.
		writeNote("many", Array.from({ length: INLINE_MAX + 3 }, (_, i) => lesson(`item ${i}`, `car ${i}`)));
		await searchLessonsSemantic(dir, { query: "vehicle" }, { child: true });
		expect(pendingBuild(dir)).toBeUndefined();
		expect(fs.existsSync(`${cacheBase(dir)}.build.lock`)).toBe(false);
	} finally {
		s.stop();
	}
});

// ---------------------------------------------------------------- wiring in index.ts

function fakePi(hasUI: boolean, ui: object = {}) {
	process.env.PI_CODING_AGENT_DIR = agentDir;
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
		appendEntry: (customType: string, data: unknown) => void entries.push({ customType, data }),
		events: { on: () => {}, emit: () => {} },
	};
	const entries: { customType: string; data: any }[] = [];
	const notes: string[] = [];
	const ctx: any = { cwd: vault, hasUI, ui: { notify: (m: string) => void notes.push(m), select: async () => undefined, input: async () => undefined, confirm: async () => false, ...ui }, isIdle: () => true };
	const emit = async (name: string, event: Record<string, unknown> = {}) => {
		let last: unknown;
		for (const h of handlers.get(name) ?? []) last = (await h({ type: name, ...event }, ctx)) ?? last;
		return last;
	};
	autolearn(pi as any);
	return { emit, tools, commands, ctx, notes, entries };
}

const configure = () => fs.writeFileSync(path.join(agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault }, defaultVault: "vault", host: "laptop", autoTidy: false }));

test("wiring: lesson_search answers with the method line, and /autolearn status has an embedding line", async () => {
	seed();
	configure();
	const s = fakeServer();
	try {
		const f = fakePi(false);
		await f.emit("session_start");
		const tool = f.tools.get("lesson_search");
		const off = await tool.execute("1", { query: "codesign" });
		expect(off.content[0].text).toContain("검색 방식: 단어 검색 (이유: 임베딩 서버 주소가 설정되지 않음)");
		useServer(s.url);
		const on = await tool.execute("2", { query: "vehicle again" });
		expect(firstLine(on.content[0].text)).toContain("의미 검색");
		expect(titles(on.content[0].text)[0]).toBe("garage");
		await f.commands.get("autolearn").handler("status", f.ctx);
		expect(f.notes.at(-1)).toMatch(/embedding: 연결됨 \(http:\/\/127\.0\.0\.1:\d+ · test\/embed-1 768차원 · \d+ms\)/);
	} finally {
		s.stop();
	}
});

test("wiring: a subagent child process never gets documents embedded for it", async () => {
	seed();
	configure();
	const s = fakeServer();
	try {
		useServer(s.url);
		process.env.PI_SUBAGENT_CHILD = "1";
		const child = fakePi(false);
		await child.emit("session_start");
		const out = await child.tools.get("lesson_search").execute("1", { query: "vehicle" });
		expect(firstLine(out.content[0].text)).toContain("캐시에 없음");
		expect(s.docTitles).toEqual([]);
		delete process.env.PI_SUBAGENT_CHILD;
	} finally {
		s.stop();
	}
});

test("wiring: two extensions in one process ask the embedding question once, after the vault is settled", async () => {
	seed();
	configure();
	const asked: string[] = [];
	const ui = { select: async (title: string) => (asked.push(title), "이번 세션은 건너뛰기") };
	const a = fakePi(true, ui);
	const b = fakePi(true, ui);
	await Promise.all([a.emit("session_start"), b.emit("session_start")]);
	for (let i = 0; i < 40 && !asked.length; i++) await Bun.sleep(25);
	await Bun.sleep(100);
	expect(asked).toHaveLength(1);
	expect(asked[0]).toContain("임베딩 서버");
	// With no vault chosen, the vault question comes first and the embedding question after it is answered.
	resetEmbeddingState();
	fs.writeFileSync(path.join(agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault }, host: "laptop", autoTidy: false }));
	const order: string[] = [];
	const ui2 = { select: async (title: string) => (order.push(title.includes("vault") ? "vault" : "embedding"), title.includes("vault") ? "vault" : "이번 세션은 건너뛰기") };
	const c = fakePi(true, ui2);
	await c.emit("session_start");
	for (let i = 0; i < 40 && order.length < 2; i++) await Bun.sleep(25);
	expect(order).toEqual(["vault", "embedding"]);
});

// ---------------------------------------------------------------- time budget and errors

const MARGIN_MS = 500;

test("budget: a slow document embedding does not stretch a search past timeoutMs; the background build finishes it", async () => {
	seed(); // 4 lessons: embedded inline when the server is quick
	const s = fakeServer({ docDelayMs: 1500 });
	try {
		useServer(s.url, { timeoutMs: 600 });
		const t0 = Date.now();
		const first = await searchLessonsSemantic(dir, { query: "vehicle again" });
		expect(Date.now() - t0).toBeLessThan(600 + MARGIN_MS);
		expect(firstLine(first)).toContain("단어 검색");
		expect(firstLine(first)).toContain("시간 예산 안에 만들지 못함, 백그라운드에서 만드는 중");
		// Neither queries nor documents were put on hold: the cut-off was the search's own budget.
		expect(embeddingStatus()).toMatchObject({ state: "ok", retryAt: undefined, docRetryAt: undefined });
		await pendingBuild(dir);
		expect(s.docTitles.length).toBeGreaterThanOrEqual(4);
		const second = await searchLessonsSemantic(dir, { query: "vehicle again" });
		expect(firstLine(second)).toContain("의미 검색");
	} finally {
		s.stop();
	}
});

test("budget: a slow query answers by word search within timeoutMs and pauses the server", async () => {
	seed();
	const s = fakeServer({ queryDelayMs: 2000 });
	try {
		useServer(s.url, { timeoutMs: 500 });
		const t0 = Date.now();
		const out = await searchLessonsSemantic(dir, { query: "codesign" });
		expect(Date.now() - t0).toBeLessThan(500 + MARGIN_MS);
		expect(firstLine(out)).toContain("단어 검색");
		expect(firstLine(out)).toContain("5분 뒤 다시 시도");
	} finally {
		s.stop();
	}
});

test("errors: a failure inside the semantic part answers by word search and names the error", async () => {
	if (process.getuid?.() === 0) return; // permissions do not stop root
	seed();
	const s = fakeServer();
	const cacheDir = path.dirname(cacheBase(dir));
	try {
		useServer(s.url);
		await searchLessonsSemantic(dir, { query: "vehicle" }); // writes the cache
		const file = `${cacheBase(dir)}.json`;
		const c = JSON.parse(fs.readFileSync(file, "utf8"));
		fs.writeFileSync(file, JSON.stringify({ ...c, model: "older/model" })); // a cache for another model is deleted on read
		fs.chmodSync(cacheDir, 0o555); // ... which now fails
		const out = await searchLessonsSemantic(dir, { query: "codesign" });
		expect(firstLine(out)).toContain("단어 검색 (이유: 의미 검색 오류:");
		expect(titles(out)).toContain("signing");
	} finally {
		fs.chmodSync(cacheDir, 0o755);
		s.stop();
	}
});

test("wiring: only /autolearn status looks at the embedding server; other commands show the cached state", async () => {
	seed();
	configure();
	const s = fakeServer();
	try {
		useServer(s.url);
		const f = fakePi(false);
		await f.emit("session_start");
		const handler = f.commands.get("autolearn").handler;
		const healthCalls = () => s.log.filter((l) => l.path === "/health").length;
		await handler("min 3", f.ctx);
		await handler("auto off", f.ctx);
		expect(healthCalls()).toBe(0);
		expect(f.notes.at(-1)).toContain("embedding: ");
		await handler("status", f.ctx);
		expect(healthCalls()).toBe(1);
		expect(f.notes.at(-1)).toMatch(/embedding: 연결됨/);
	} finally {
		s.stop();
	}
});

test("semantic: topic null-like texts mean no topic on the semantic path, the word path and the empty-query listing", async () => {
	seed();
	const s = fakeServer();
	const noTopic = ["null", "", "  ", "NULL", "undefined", "None"];
	try {
		useServer(s.url);
		const q = "vehicle again";
		const all = await searchLessonsSemantic(dir, { query: q });
		expect(titles(all)).toHaveLength(4);
		for (const topic of noTopic) expect(await searchLessonsSemantic(dir, { query: q, topic })).toBe(all);
		for (const limit of ["null", "undefined"]) expect(await searchLessonsSemantic(dir, { query: q, limit })).toBe(all);
		expect(titles(await searchLessonsSemantic(dir, { query: q, topic: "ios" })).sort()).toEqual(["signing", "simulator"]);
		const list = await searchLessonsSemantic(dir, { query: "" });
		for (const topic of noTopic) expect(await searchLessonsSemantic(dir, { query: "", topic })).toBe(list);
		expect(await searchLessonsSemantic(dir, { query: "", topic: "ios" })).toContain("ios (2)");
	} finally {
		s.stop();
	}
	// word search (server off)
	fs.writeFileSync(path.join(agentDir, "embedding.json"), JSON.stringify({ mode: "off" }));
	resetEmbeddingState();
	const lexical = await searchLessonsSemantic(dir, { query: "codesign" });
	expect(titles(lexical)).toEqual(["signing"]);
	for (const topic of noTopic) expect(await searchLessonsSemantic(dir, { query: "codesign", topic })).toBe(lexical);
	expect(titles(await searchLessonsSemantic(dir, { query: "codesign", topic: "tools" }))).toEqual([]);
});

// ---------------------------------------------------------------- default limit 5 and the lesson-search probe

const manyCars = () => writeNote("cars", Array.from({ length: 12 }, (_, i) => lesson(`car ${i}`, `the automobile needs repeat checks ${i} ${"x".repeat(200)}`)));
const withLimitEnv = async (value: string | undefined, fn: () => Promise<void>) => {
	const prev = process.env.PI_CTX_LESSON_LIMIT;
	if (value === undefined) delete process.env.PI_CTX_LESSON_LIMIT;
	else process.env.PI_CTX_LESSON_LIMIT = value;
	try {
		await fn();
	} finally {
		if (prev === undefined) delete process.env.PI_CTX_LESSON_LIMIT;
		else process.env.PI_CTX_LESSON_LIMIT = prev;
	}
};

test("semantic: the default is 5 results, PI_CTX_LESSON_LIMIT=0 restores 8, an explicit limit still wins", async () => {
	manyCars();
	const s = fakeServer();
	try {
		useServer(s.url);
		await searchLessonsSemantic(dir, { query: "vehicle" });
		await pendingBuild(dir);
		await withLimitEnv(undefined, async () => {
			const out = await searchLessonsSemantic(dir, { query: "vehicle" });
			expect(titles(out)).toHaveLength(5);
			expect(firstLine(out)).toBe("검색 방식: 의미 검색 (test/embed-1) · 교훈 12개 중 5개 표시");
			expect(titles(await searchLessonsSemantic(dir, { query: "vehicle", limit: 3 }))).toHaveLength(3);
			expect(titles(await searchLessonsSemantic(dir, { query: "vehicle", limit: 8 }))).toHaveLength(8);
		});
		await withLimitEnv("0", async () => {
			expect(titles(await searchLessonsSemantic(dir, { query: "vehicle" }))).toHaveLength(8);
			expect(titles(await searchLessonsSemantic(dir, { query: "vehicle", limit: 2 }))).toHaveLength(2);
		});
	} finally {
		s.stop();
	}
});

test("wiring: every lesson_search call appends a lesson-search probe; oldDefaultChars only without a limit", async () => {
	manyCars();
	configure();
	const s = fakeServer();
	try {
		useServer(s.url);
		const f = fakePi(false);
		await f.emit("session_start");
		const tool = f.tools.get("lesson_search");
		await tool.execute("warm", { query: "vehicle" }); // starts the vector fill
		await pendingBuild(dir);
		await withLimitEnv(undefined, async () => {
			f.entries.length = 0;
			const a = await tool.execute("c1", { query: "vehicle" });
			const textA = a.content[0].text as string;
			expect(titles(textA)).toHaveLength(5);
			const old = await searchLessonsSemantic(dir, { query: "vehicle", limit: 8 });
			expect(f.entries).toHaveLength(1);
			expect(f.entries[0].customType).toBe("ctx-probe");
			expect(f.entries[0].data).toEqual({
				v: 1, item: "lesson-search", toolCallId: "c1", requestedLimit: null, returned: 5, returnedChars: textA.length, oldDefaultChars: old.length,
			});
			expect(old.length).toBeGreaterThan(textA.length);
			// a null-like limit is not given
			await tool.execute("c2", { query: "vehicle", limit: "null" });
			expect(f.entries[1].data).toMatchObject({ toolCallId: "c2", requestedLimit: null, returned: 5, oldDefaultChars: old.length });
			// an explicit limit: no old-default size
			const b = await tool.execute("c3", { query: "vehicle", limit: 3 });
			expect(f.entries[2].data).toEqual({
				v: 1, item: "lesson-search", toolCallId: "c3", requestedLimit: 3, returned: 3, returnedChars: (b.content[0].text as string).length, oldDefaultChars: null,
			});
			// word search (server off) is probed the same way
			fs.writeFileSync(path.join(agentDir, "embedding.json"), JSON.stringify({ mode: "off" }));
			resetEmbeddingState();
			const w = await tool.execute("c4", { query: "automobile" });
			expect(f.entries[3].data).toMatchObject({ toolCallId: "c4", requestedLimit: null, returned: 5, returnedChars: (w.content[0].text as string).length });
			expect(f.entries[3].data.oldDefaultChars).toBeGreaterThan(f.entries[3].data.returnedChars);
		});
		await withLimitEnv("0", async () => {
			f.entries.length = 0;
			const c = await tool.execute("c5", { query: "automobile" });
			expect(f.entries[0].data).toMatchObject({ returned: 8, returnedChars: (c.content[0].text as string).length, oldDefaultChars: (c.content[0].text as string).length });
		});
	} finally {
		s.stop();
	}
});
