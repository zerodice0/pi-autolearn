// lesson_search with semantic ranking: partial results and word fallback, the per-host vector cache,
// who may build it, and the wiring in index.ts.
import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import autolearn from "../index.ts";
import {
	EMBEDDING_CONNECT, EMBEDDING_MISSING, type EmbeddingApi, type EmbeddingConnect,
	type EmbeddingInfo, type EmbeddingSettings, type EmbeddingStatus, type EmbedOptions,
} from "../embedding-link.ts";
import { readNotes, serializeNote, searchLessons, type Note } from "../lessons.ts";
import { rankHybridLessons } from "../hybrid-rank.ts";
import { closestPairs, NeighborCache, registerOwnedVector } from "../neighbors.ts";
import { cacheBase, cachedTidyVectors, INLINE_MAX, pendingBuild, searchLessonsSemantic, searchLessonsSemanticDetail, tidyVectors, writeVectors } from "../semantic.ts";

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
});

const lesson = (title: string, body: string) => ({ title, meta: "2026-12-01 · app · laptop", body });
const note = (topic: string, lessons: Note["lessons"]): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons });
const writeNote = (topic: string, lessons: Note["lessons"]) => {
	fs.mkdirSync(path.dirname(path.join(dir, "topics", `${topic}.md`)), { recursive: true });
	fs.writeFileSync(path.join(dir, "topics", `${topic}.md`), serializeNote(note(topic, lessons)));
};
const CONCEPTS: string[][] = [
	["car", "automobile", "vehicle"],
	["build", "compile", "assemble"],
	["fail", "error", "break"],
	["sign", "codesign", "signature"],
	["retry", "again", "repeat"],
	["vault", "notes", "obsidian"],
];
const DIM = 768;

function encode(text: string): Float32Array {
	const v = new Float32Array(DIM);
	for (const w of text.toLowerCase().split(/[^a-z가-힣0-9]+/).filter(Boolean)) {
		const c = CONCEPTS.findIndex((group) => group.includes(w));
		let h = 0;
		for (const ch of w) h = (h * 31 + ch.codePointAt(0)!) % (DIM - CONCEPTS.length);
		v[c >= 0 ? c : CONCEPTS.length + h] += c >= 0 ? 2 : 1;
	}
	const n = Math.hypot(...v) || 1;
	return v.map((x) => x / n);
}

function fakeEmbedding(opts: Partial<EmbeddingSettings> = {}) {
	const settings: EmbeddingSettings = { mode: "on", url: "http://server.example:18765", timeoutMs: 1000, ...opts };
	const info: EmbeddingInfo = { model: "test/embed-1", dim: DIM, docFormat: "title: {title} | text: {text}", queryPrompt: "SearchQuery" };
	const status: EmbeddingStatus = { state: "ok" };
	const docTitles: string[] = [];
	const docCalls: (EmbedOptions | undefined)[] = [];
	const queryCalls: (EmbedOptions | undefined)[] = [];
	let probes = 0;
	const result = (texts: string[]) => ({ info: { ...info }, vectors: texts.map((text) => encode(text).slice(0, info.dim)), ms: 1 });
	const cosine: EmbeddingApi["cosine"] = (a, b) => Array.from(a).reduce((dot, x, i) => dot + x * b[i], 0) / ((Math.hypot(...Array.from(a)) * Math.hypot(...Array.from(b))) || 1);
	const api: EmbeddingApi = {
		version: 1, provider: "test", dim: DIM, maxBatch: 64, cosine,
		settings: () => settings,
		status: () => status,
		statusLine: (st = status) => st.error ?? `연결됨 (${info.model})`,
		probe: async () => { probes++; return status; },
		embedQueries: async (texts, options) => {
			queryCalls.push(options);
			if (settings.mode === "on" && settings.url && !settings.invalid && status.state === "ok") return result(texts);
		},
		embedDocuments: async (docs, options) => {
			docCalls.push(options);
			docTitles.push(...docs.map((d) => d.title));
			return result(docs.map((d) => `${d.title} ${d.text}`));
		},
		topK: (q, vectors, k) => vectors.map((v, index) => ({ index, score: cosine(q, v) })).sort((a, b) => b.score - a.score).slice(0, k),
	};
	return { api, info, settings, status, queryCalls, docCalls, docTitles, probes: () => probes };
}

const search = (
	embedding: NonNullable<Parameters<typeof searchLessonsSemantic>[2]>["embedding"],
	q: Parameters<typeof searchLessonsSemantic>[1],
	opts: { child?: boolean } = {},
) => searchLessonsSemantic(dir, q, { ...opts, embedding });

const files = (root: string): string[] => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => path.join(d.parentPath, d.name)).sort();
const firstLine = (s: string) => s.split("\n")[0];
const titles = (s: string) => [...s.matchAll(/^### \S+ › (.+)$/gm)].map((m) => m[1]);

const seed = () => {
	writeNote("ios", [lesson("signing", "codesign fails on the first build, retry"), lesson("simulator", "the vault notes folder syncs")]);
	writeNote("tools", [lesson("garage", "the automobile needs repeat checks"), lesson("misc", "unrelated words about weather")]);
};

test("semantic: a query without shared words still ranks by meaning", async () => {
	seed();
	const s = fakeEmbedding();
	const q = { query: "vehicle again" };
	// No lesson has the words "vehicle" or "again": the word search finds nothing.
	expect(searchLessons(dir, q)).toContain("일치하는 교훈이 없습니다");
	const out = await search(s.api, q);
	expect(firstLine(out)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 4개 중 4개 표시");
	expect(titles(out)[0]).toBe("garage");
	expect(titles(out)).toHaveLength(4);
	expect(titles(await search(s.api, { query: "vehicle again", limit: 2 }))).toHaveLength(2);
	// topic scope
	const scoped = await search(s.api, { query: "vehicle again", topic: "ios" });
	expect(titles(scoped).sort()).toEqual(["signing", "simulator"]);
	expect(firstLine(scoped)).toContain("교훈 2개 중 2개");
	// an unknown topic has nothing to rank: word search answers and says why
	expect(firstLine(await search(s.api, { query: "vehicle", topic: "nope" }))).toContain("이유: 검색할 교훈이 없음");
});

test("ranking: an exact port and file name outrank similar identifiers and a closer vector", () => {
	const docs = [
		{ title: "network setup", text: "tools\nconfiguration guide" },
		{ title: "127.0.0.1:18765 settings.toml", text: "tools\nconfiguration guide" },
		{ title: "127.0.0.1/18765 settings:toml", text: "tools\nconfiguration guide" },
	];
	const q = Float32Array.of(1, 0);
	const vectors = [Float32Array.of(0, 1), Float32Array.of(0.99, Math.sqrt(1 - 0.99 ** 2)), q];
	expect(rankHybridLessons("unshared", docs, q, vectors)).toEqual([2, 1, 0]);
	expect(rankHybridLessons("127.0.0.1:18765 settings.toml", docs, q, vectors)).toEqual([1, 2, 0]);
});

test("ranking: when both score spans are zero, ties preserve the input order", () => {
	const docs = [
		{ title: "car repair", text: "tools\nservice" },
		{ title: "car maintenance", text: "tools\ninspection" },
		{ title: "car checks", text: "tools\ntesting" },
	];
	const q = Float32Array.of(1, 0);
	expect(rankHybridLessons("car", docs, q, [q, q, q])).toEqual([0, 1, 2]);
});

test("semantic: uncached matches use only the word score; uncached non-matches are absent", async () => {
	const cached = [lesson("handbook", "vehicle service"), lesson("notes", "weather")];
	writeNote("tools", cached);
	const s = fakeEmbedding();
	const q = { query: "car", limit: 4 };
	await search(s.api, q);
	writeNote("tools", [...cached, lesson("car instructions", "weather"), lesson("unmatched", "rain")]);
	const out = await search(s.api, q, { child: true });
	expect(firstLine(out)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 4개 중 3개 표시 · 벡터가 없는 2개는 단어 일치로 비교");
	expect(titles(out)).toEqual(["car instructions", "handbook", "notes"]);
});

test("semantic: both rankings respect topic group scope", async () => {
	const outside = lesson("outside vector", "automobile maintenance");
	writeNote("other", [outside]);
	writeNote("repair/ios", [lesson("cached", "automobile")]);
	const s = fakeEmbedding();
	await search(s.api, { query: "car" });
	writeNote("other", [outside, lesson("car repair", "vehicle")]);
	writeNote("repair/linux", [lesson("in scope", "car")]);
	const out = await search(s.api, { query: "car", topic: " REPAIR ", limit: 2 }, { child: true });
	expect(firstLine(out)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 2개 중 2개 표시 · 벡터가 없는 1개는 단어 일치로 비교");
	expect(titles(out)).toEqual(["in scope", "cached"]);
});

test("semantic: the 8KB cap counts only whole results in a partial answer; empty queries still list topics", async () => {
	const body = `car ${"가".repeat(900)}`;
	writeNote("big", Array.from({ length: 20 }, (_, i) => lesson(`l${i}`, `${body} ${i}`)));
	const s = fakeEmbedding();
	await search(s.api, { query: "car" }); // 20 > 16: starts the fill
	await pendingBuild(dir);
	writeNote("extra", [lesson("car instructions", body)]);
	const out = await searchLessonsSemanticDetail(dir, { query: "car", limit: 20 }, { embedding: s.api, child: true });
	expect(firstLine(out.text)).toContain("교훈 21개 중 20개 표시 · 벡터가 없는 1개는 단어 일치로 비교");
	expect(titles(out.text)[0]).toBe("car instructions");
	expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(8 * 1024);
	expect(out.text).toContain("8KB에서 잘림");
	expect(out.returned).toBe(2);
	// An empty query lists titles exactly like searchLessons, with no method line.
	expect(await search(s.api, { query: "", topic: "big" })).toBe(searchLessons(dir, { query: "", topic: "big" }));
	expect(await search(s.api, { query: "  " })).toBe(searchLessons(dir, { query: "  " }));
});

test("fallback: no provider, off, unset, invalid, unreachable and loading share the word-search path", async () => {
	seed();
	const q = { query: "codesign" };
	const lexical = searchLessons(dir, q);
	const check = async (api: EmbeddingApi | undefined, reason: string) => {
		const out = await search(api, q);
		expect(firstLine(out)).toBe(`검색 방식: 단어 검색 (이유: ${reason})`);
		expect(out.split("\n").slice(2).join("\n")).toBe(lexical);
	};
	const unset = fakeEmbedding({ url: "" });
	await check(undefined, EMBEDDING_MISSING);
	await check(fakeEmbedding({ mode: "off" }).api, "임베딩 검색이 꺼져 있음");
	await check(unset.api, "임베딩 서버 주소가 설정되지 않음");
	// An unset provider still sees the first search and can offer setup.
	expect(unset.queryCalls).toEqual([{ deadlineMs: 1000 }]);
	await check(fakeEmbedding({ invalid: "invalid JSON" }).api, "임베딩 설정 파일을 쓸 수 없음: invalid JSON");
	const failed = fakeEmbedding();
	Object.assign(failed.status, { state: "unreachable", error: "연결할 수 없음" });
	await check(failed.api, "임베딩 서버를 쓸 수 없음: 연결할 수 없음");
	Object.assign(failed.status, { state: "loading", error: "서버가 모델을 읽는 중" });
	await check(failed.api, "임베딩 서버를 쓸 수 없음: 서버가 모델을 읽는 중");
});

test("cache: a version-1 cache written before the provider migration is reused without embedding documents", async () => {
	const l = lesson("garage", "the automobile needs checks");
	writeNote("tools", [l]);
	const { api, info, docCalls } = fakeEmbedding();
	const key = createHash("sha256").update(JSON.stringify([info.model, info.docFormat, l.title, "tools", l.body])).digest("hex");
	const vaultKey = createHash("sha256").update(dir).digest("hex");
	const file = path.join(agentDir, "cache", "autolearn-embeddings", `${vaultKey}.json`);
	const vector = Buffer.alloc(768 * 4);
	vector.writeFloatLE(1, 0);
	const old = JSON.stringify({ version: 1, model: info.model, dim: 768, docFormat: info.docFormat, vectors: { [key]: vector.toString("base64") } });
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, old);
	const out = await search(api, { query: "vehicle" });
	expect(firstLine(out)).toContain("의미 검색");
	expect(titles(out)).toEqual(["garage"]);
	expect(docCalls).toHaveLength(0);
	expect(fs.readFileSync(file, "utf8")).toBe(old);
});

test("cache: only changed lessons are embedded again; the cache lives outside the vault", async () => {
	seed();
	const before = files(vault);
	const s = fakeEmbedding();
	await search(s.api, { query: "vehicle" });
	expect(s.docTitles.sort()).toEqual(["garage", "misc", "signing", "simulator"]);
	expect(fs.existsSync(`${cacheBase(dir)}.json`)).toBe(true);
	expect(cacheBase(dir).startsWith(path.join(agentDir, "cache", "autolearn-embeddings"))).toBe(true);
	s.docTitles.length = 0;
	await search(s.api, { query: "build" });
	expect(s.docTitles).toEqual([]);
	// One body changes, one lesson is added, one is deleted: two are embedded.
	writeNote("tools", [lesson("garage", "the automobile needs repeat checks, and more"), lesson("fresh", "a new car lesson")]);
	await search(s.api, { query: "build" });
	expect(s.docTitles.sort()).toEqual(["fresh", "garage"]);
	s.docTitles.length = 0;
	await search(s.api, { query: "build" });
	expect(s.docTitles).toEqual([]);
	// Moving a lesson to another topic changes its key too.
	writeNote("ios", [lesson("signing", "codesign fails on the first build, retry")]);
	writeNote("tools", [lesson("garage", "the automobile needs repeat checks, and more"), lesson("fresh", "a new car lesson"), lesson("simulator", "the vault notes folder syncs")]);
	await search(s.api, { query: "build" });
	expect(s.docTitles).toEqual(["simulator"]);
	expect(files(vault).filter((f) => !f.startsWith(path.join(dir, "topics")))).toEqual(before.filter((f) => !f.startsWith(path.join(dir, "topics"))));
});

test("cache: a changed model, dimension or document format drops the cache and every lesson is embedded again", async () => {
	seed();
	const s = fakeEmbedding();
	await search(s.api, { query: "vehicle" });
	const file = `${cacheBase(dir)}.json`;
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ model: "test/embed-1", dim: 768, docFormat: "title: {title} | text: {text}" });
	s.docTitles.length = 0;
	s.info.model = "test/embed-2";
	await search(s.api, { query: "vehicle" });
	expect(s.docTitles).toHaveLength(4);
	expect(JSON.parse(fs.readFileSync(file, "utf8")).model).toBe("test/embed-2");
	s.docTitles.length = 0;
	s.info.docFormat = "other: {title} {text}";
	await search(s.api, { query: "vehicle" });
	expect(s.docTitles).toHaveLength(4);
	expect(JSON.parse(fs.readFileSync(file, "utf8")).docFormat).toBe("other: {title} {text}");
	s.docTitles.length = 0;
	s.info.dim = 512;
	await search(s.api, { query: "vehicle" });
	expect(s.docTitles).toHaveLength(4);
	expect(JSON.parse(fs.readFileSync(file, "utf8")).dim).toBe(512);
});

test("cache: many missing lessons get a partial answer while the cache fills in the background", async () => {
	const cached = lesson("garage", "automobile controls");
	writeNote("many", [cached]);
	const s = fakeEmbedding();
	await search(s.api, { query: "car" });
	s.docTitles.length = 0;
	writeNote("many", [cached, ...Array.from({ length: INLINE_MAX + 5 }, (_, i) => lesson(`item ${i}`, `${i === 0 ? "car" : "weather"} number ${i}`))]);
	const first = await search(s.api, { query: "car", limit: 5 });
	expect(firstLine(first)).toBe(`검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 ${INLINE_MAX + 6}개 중 2개 표시 · 벡터가 없는 ${INLINE_MAX + 5}개는 단어 일치로 비교`);
	expect(titles(first)).toEqual(["item 0", "garage"]);
	await pendingBuild(dir);
	expect(pendingBuild(dir)).toBeUndefined();
	expect(s.docTitles).toHaveLength(INLINE_MAX + 5);
	expect(fs.existsSync(`${cacheBase(dir)}.build.lock`)).toBe(false);
	s.docTitles.length = 0;
	expect(firstLine(await search(s.api, { query: "car" }))).toContain("의미 검색");
	expect(s.docTitles).toEqual([]);
	// Stale vectors are dropped by the next build: delete half of the lessons, add many new ones.
	writeNote("many", Array.from({ length: INLINE_MAX + 2 }, (_, i) => lesson(`new ${i}`, `automobile ${i}`)));
	await search(s.api, { query: "car" });
	await pendingBuild(dir);
	expect(Object.keys(JSON.parse(fs.readFileSync(`${cacheBase(dir)}.json`, "utf8")).vectors)).toHaveLength(INLINE_MAX + 2);
});

test("cache: a build saves completed batches when the server stops answering and resumes with the rest", async () => {
	const lessonTitles = Array.from({ length: 2 * INLINE_MAX + 3 }, (_, i) => `item ${i}`);
	writeNote("many", lessonTitles.map((title, i) => lesson(title, `car ${i}`)));
	const s = fakeEmbedding();
	const docs = s.api.embedDocuments;
	let unanswered: string[] | undefined;
	s.api.embedDocuments = async (...args) => {
		if (!unanswered && s.docCalls.length === 1) {
			unanswered = args[0].map((d) => d.title);
			return undefined;
		}
		return docs(...args);
	};
	await search(s.api, { query: "car" });
	await pendingBuild(dir);
	expect(unanswered).toEqual(lessonTitles.slice(INLINE_MAX, 2 * INLINE_MAX));
	expect(s.docTitles).toEqual(lessonTitles.slice(0, INLINE_MAX));
	expect(Object.keys(JSON.parse(fs.readFileSync(`${cacheBase(dir)}.json`, "utf8")).vectors)).toHaveLength(INLINE_MAX);

	const resumed = fakeEmbedding();
	await search(resumed.api, { query: "car" });
	await pendingBuild(dir);
	expect(resumed.docTitles).toEqual(lessonTitles.slice(INLINE_MAX));
});

test("cache: a blocked build saves completed vectors without sending another batch", async () => {
	const lessonTitles = Array.from({ length: INLINE_MAX + 3 }, (_, i) => `item ${i}`);
	writeNote("many", lessonTitles.map((title, i) => lesson(title, `car ${i}`)));
	const s = fakeEmbedding();
	const docs = s.api.embedDocuments;
	let blocked = false;
	s.api.embedDocuments = async (...args) => {
		const result = await docs(...args);
		blocked = true;
		return result;
	};
	await searchLessonsSemantic(dir, { query: "car" }, { embedding: s.api, blocked: () => blocked ? "꺼져 있음" : undefined });
	await pendingBuild(dir);
	expect(s.docTitles).toEqual(lessonTitles.slice(0, INLINE_MAX));
	expect(Object.keys(JSON.parse(fs.readFileSync(`${cacheBase(dir)}.json`, "utf8")).vectors)).toHaveLength(INLINE_MAX);
});

test("cache: one session per host builds; a live lock keeps others out and a dead one is taken over", async () => {
	writeNote("many", Array.from({ length: INLINE_MAX + 3 }, (_, i) => lesson(`item ${i}`, `car number ${i}`)));
	const s = fakeEmbedding();
	const lock = `${cacheBase(dir)}.build.lock`;
	fs.mkdirSync(path.dirname(lock), { recursive: true });
	fs.writeFileSync(lock, `${process.pid}\n`); // held by a live process (this one stands in for another session)
	const held = await search(s.api, { query: "car" });
	expect(firstLine(held)).toContain("다른 세션이 만드는 중");
	expect(pendingBuild(dir)).toBeUndefined();
	expect(s.docTitles).toEqual([]);
	fs.writeFileSync(lock, "999999\n"); // its holder is gone
	const taken = await search(s.api, { query: "car" });
	expect(firstLine(taken)).toContain("백그라운드에서 만드는 중");
	await pendingBuild(dir);
	expect(s.docTitles).toHaveLength(INLINE_MAX + 3);
	// A lock nobody touched for minutes is stale even if the pid is alive.
	fs.writeFileSync(lock, `${process.pid}\n`);
	const old = new Date(Date.now() - 10 * 60_000);
	fs.utimesSync(lock, old, old);
	writeNote("many", Array.from({ length: INLINE_MAX + 3 }, (_, i) => lesson(`other ${i}`, `car other ${i}`)));
	await search(s.api, { query: "car" });
	await pendingBuild(dir);
	expect(s.docTitles).toHaveLength(2 * (INLINE_MAX + 3));
});

test("cache: a build lock whose pid cannot be read yet is left alone for a short while, then taken over", async () => {
	writeNote("many", Array.from({ length: INLINE_MAX + 3 }, (_, i) => lesson(`item ${i}`, `car number ${i}`)));
	const s = fakeEmbedding();
	const lock = `${cacheBase(dir)}.build.lock`;
	fs.mkdirSync(path.dirname(lock), { recursive: true });
	fs.writeFileSync(lock, ""); // just created by another session, pid not written yet
	const fresh = await search(s.api, { query: "car" });
	expect(firstLine(fresh)).toContain("다른 세션이 만드는 중");
	expect(pendingBuild(dir)).toBeUndefined();
	expect(fs.readFileSync(lock, "utf8")).toBe("");
	const old = new Date(Date.now() - 30_000);
	fs.utimesSync(lock, old, old); // nobody filled it in for a long time
	expect(firstLine(await search(s.api, { query: "car" }))).toContain("백그라운드에서 만드는 중");
	await pendingBuild(dir);
	expect(s.docTitles).toHaveLength(INLINE_MAX + 3);
});

const MARGIN_MS = 500;

test("budget: a busy cache lock is not waited for once the budget is spent, and never past it; the vectors are saved later", async () => {
	seed();
	const s = fakeEmbedding();
	const first = await search(s.api, { query: "car" }); // warms the server info; vectors are saved
	expect(firstLine(first)).toContain("의미 검색");
	const lock = `${cacheBase(dir)}.json.lock`;
	fs.writeFileSync(lock, `${process.pid}\n`); // a fresh lock held by another session
	const t0 = Date.now();
	expect(() => writeVectors(dir, s.info, new Map([["k", new Float32Array(768)]]), undefined, 0)).toThrow();
	expect(Date.now() - t0).toBeLessThan(100);
	expect(fs.readFileSync(lock, "utf8")).toBe(`${process.pid}\n`);
	// A search with an uncached lesson waits for that lock at most for what is left of its budget, then answers.
	writeNote("extra", [lesson("fresh", "a new automobile lesson")]);
	const t1 = Date.now();
	const second = await search(s.api, { query: "car" });
	expect(firstLine(second)).toContain("의미 검색");
	expect(Date.now() - t1).toBeLessThan(1000 + MARGIN_MS);
	fs.rmSync(lock);
	const vectors = JSON.parse(fs.readFileSync(`${cacheBase(dir)}.json`, "utf8")).vectors;
	expect(Object.keys(vectors)).toHaveLength(4); // the new lesson was not saved; the next search does
});

test("budget: while this process builds the vault, a search uses existing vectors instead of embedding inline", async () => {
	const cached = lesson("one", "automobile alone");
	writeNote("few", [cached]);
	const s = fakeEmbedding({ timeoutMs: 5000 });
	await search(s.api, { query: "car" });
	s.docCalls.length = 0;
	writeNote("many", Array.from({ length: INLINE_MAX + 4 }, (_, i) => lesson(`item ${i}`, `car number ${i}`)));
	writeNote("few", [cached, lesson("two", "vehicle alone")]);
	const gate = Promise.withResolvers<void>();
	const docs = s.api.embedDocuments;
	s.api.embedDocuments = async (...args) => {
		if (args[1]?.deadlineMs === undefined) await gate.promise;
		return docs(...args);
	};
	try {
		const first = await search(s.api, { query: "car", topic: "many" });
		expect(firstLine(first)).toContain("백그라운드에서 만드는 중");
		expect(pendingBuild(dir)).toBeDefined();
		const second = await search(s.api, { query: "car", topic: "few", limit: 2 });
		expect(firstLine(second)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 2개 중 1개 표시 · 벡터가 없는 1개는 단어 일치로 비교");
		expect(titles(second)).toEqual(["one"]);
	} finally {
		gate.resolve();
		await pendingBuild(dir);
	}
	expect(s.docCalls).toEqual([{ timeoutMs: 30_000, batch: 16 }, { timeoutMs: 30_000, batch: 16 }]);
});

test("child: a subagent child uses cached vectors and never embeds documents or writes the cache", async () => {
	seed();
	const s = fakeEmbedding();
	const cold = await search(s.api, { query: "codesign" }, { child: true });
	expect(firstLine(cold)).toBe("검색 방식: 단어 검색 (이유: 교훈 4개의 벡터가 캐시에 없음 (하위 에이전트는 벡터를 만들지 않음))");
	expect(cold.split("\n").slice(2).join("\n")).toBe(searchLessons(dir, { query: "codesign" }));
	expect(s.docTitles).toEqual([]);
	expect(fs.existsSync(`${cacheBase(dir)}.json`)).toBe(false);
	// A parent session fills the cache; the child then ranks by meaning without a document request.
	await search(s.api, { query: "vehicle" });
	const docRequests = s.docCalls.length;
	const warm = await search(s.api, { query: "vehicle" }, { child: true });
	expect(firstLine(warm)).toContain("의미 검색");
	expect(s.docCalls).toHaveLength(docRequests);
	// A lesson changed after that: the child keeps ranking cached lessons and does not touch the cache.
	const cacheBefore = fs.readFileSync(`${cacheBase(dir)}.json`, "utf8");
	writeNote("tools", [lesson("garage", "changed body"), lesson("misc", "unrelated words about weather")]);
	const changed = await search(s.api, { query: "vehicle", limit: 4 }, { child: true });
	expect(firstLine(changed)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 4개 중 3개 표시 · 벡터가 없는 1개는 단어 일치로 비교");
	expect(titles(changed).sort()).toEqual(["misc", "signing", "simulator"]);
	expect(fs.readFileSync(`${cacheBase(dir)}.json`, "utf8")).toBe(cacheBefore);
	// Many missing: the child does not start a build either.
	writeNote("many", Array.from({ length: INLINE_MAX + 3 }, (_, i) => lesson(`item ${i}`, `car ${i}`)));
	await search(s.api, { query: "vehicle" }, { child: true });
	expect(pendingBuild(dir)).toBeUndefined();
	expect(fs.existsSync(`${cacheBase(dir)}.build.lock`)).toBe(false);
});

test("neighbors: owned rows keep the exact pairs through repeated calls and edits", () => {
	let seed = 2327;
	const random = () => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 2 ** 32;
	const row = () => registerOwnedVector(Float32Array.from({ length: 11 }, () => random() * 2 - 1));
	const vectors = Array.from({ length: 30 }, row);
	for (let i = 0; i < vectors.length; i += 2) vectors[i + 1] = registerOwnedVector(vectors[i].slice());
	const cache = new NeighborCache();
	const edits = [
		(at: number) => { vectors[at] = row(); },
		(at: number) => { vectors.splice(at, 0, registerOwnedVector(vectors[at].slice())); },
		(at: number) => { vectors.splice(at, 1); },
		(at: number, other: number) => { [vectors[at], vectors[other]] = [vectors[other], vectors[at]]; },
	];
	for (let round = 0; round < 48; round++) {
		const min = round % 3 === 0 ? -1 : 0.88;
		const expected = closestPairs(vectors, min);
		expect(closestPairs(vectors, min, cache)).toEqual(expected);
		expect(closestPairs(vectors.slice(), min, cache)).toEqual(expected);
		const at = Math.floor(random() * vectors.length);
		const other = Math.floor(random() * vectors.length);
		edits[round < edits.length ? round : Math.floor(random() * edits.length)](at, other);
	}
});

test("neighbors: a changed unregistered row is not mistaken for an unchanged input", () => {
	const vectors = [
		registerOwnedVector(Float32Array.of(1, 0)),
		Float32Array.of(1, 0),
		registerOwnedVector(Float32Array.of(0, 1)),
		registerOwnedVector(Float32Array.of(-1, 0)),
	];
	const cache = new NeighborCache();
	expect(closestPairs(vectors, 0.88, cache)).toEqual([{ i: 0, j: 1, cos: 1 }]);
	vectors[1].set([0, 1]);
	expect(closestPairs(vectors, 0.88, cache)).toEqual([{ i: 1, j: 2, cos: 1 }]);
});

// ---------------------------------------------------------------- wiring in index.ts

function fakePi(hasUI: boolean, provider: () => EmbeddingApi | undefined, ui: object = {}, options?: Parameters<typeof autolearn>[1]) {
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
		events: { on: () => {}, emit: (channel: string, req: EmbeddingConnect) => {
			if (channel !== EMBEDDING_CONNECT || req.want !== 1) return;
			const api = provider();
			if (api) req.reply(api);
		} },
	};
	const entries: { customType: string; data: any }[] = [];
	const notes: string[] = [];
	const ctx: any = { cwd: vault, hasUI, ui: { notify: (m: string) => void notes.push(m), select: async () => undefined, input: async () => undefined, confirm: async () => false, ...ui }, isIdle: () => true };
	const emit = async (name: string, event: Record<string, unknown> = {}) => {
		let last: unknown;
		for (const h of handlers.get(name) ?? []) last = (await h({ type: name, ...event }, ctx)) ?? last;
		return last;
	};
	// This fake implements only the extension hooks exercised here.
	autolearn(pi as unknown as Parameters<typeof autolearn>[0], options);
	return { emit, tools, commands, ctx, notes, entries };
}

const configure = () => fs.writeFileSync(path.join(agentDir, "autolearn.json"), JSON.stringify({ vaults: { vault }, defaultVault: "vault", host: "laptop", autoTidy: false }));

test("wiring: lesson_search answers with the method line, and /autolearn status has an embedding line", async () => {
	seed();
	configure();
	const s = fakeEmbedding();
	let provider: EmbeddingApi | undefined;
	const f = fakePi(false, () => provider);
	await f.emit("session_start");
	const tool = f.tools.get("lesson_search");
	const off = await tool.execute("1", { query: "codesign" });
	expect(firstLine(off.content[0].text)).toBe(`검색 방식: 단어 검색 (이유: ${EMBEDDING_MISSING})`);
	await f.commands.get("autolearn").handler("status", f.ctx);
	expect(f.notes.at(-1)).toContain(`embedding: ${EMBEDDING_MISSING}`);
	provider = s.api;
	const on = await tool.execute("2", { query: "vehicle again" });
	expect(firstLine(on.content[0].text)).toContain("의미 검색");
	expect(titles(on.content[0].text)[0]).toBe("garage");
	await f.commands.get("autolearn").handler("status", f.ctx);
	expect(f.notes.at(-1)).toContain("embedding: 연결됨 (test/embed-1)");
});

test("wiring: a background build asks the current bus before each batch and stops on reload", async () => {
	writeNote("many", Array.from({ length: INLINE_MAX + 3 }, (_, i) => lesson(`item ${i}`, `car ${i}`)));
	configure();
	const s = fakeEmbedding();
	const gate = Promise.withResolvers<void>();
	const docs = s.api.embedDocuments;
	s.api.embedDocuments = async (...args) => {
		await gate.promise;
		return docs(...args);
	};
	let stale = false;
	const f = fakePi(false, () => {
		if (stale) throw new Error("extension unloaded");
		return s.api;
	});
	await f.emit("session_start");
	try {
		const out = await f.tools.get("lesson_search").execute("1", { query: "car" });
		expect(firstLine(out.content[0].text)).toContain("백그라운드에서 만드는 중");
	} finally {
		stale = true;
		gate.resolve();
		await pendingBuild(dir);
	}
	expect(s.docCalls).toHaveLength(1);
	expect(s.docTitles).toHaveLength(INLINE_MAX);
	expect(fs.existsSync(`${cacheBase(dir)}.build.lock`)).toBe(false);
	const next = fakeEmbedding();
	const reloaded = fakePi(false, () => next.api);
	await reloaded.emit("session_start");
	const out = await reloaded.tools.get("lesson_search").execute("2", { query: "car" });
	expect(firstLine(out.content[0].text)).toContain("의미 검색");
	expect(next.docTitles).toEqual(["item 16", "item 17", "item 18"]);
});

test("wiring: only status probes the provider; other commands display cached status", async () => {
	seed();
	configure();
	const s = fakeEmbedding();
	const f = fakePi(false, () => s.api);
	await f.emit("session_start");
	const handler = f.commands.get("autolearn").handler;
	await handler("min 3", f.ctx);
	await handler("auto off", f.ctx);
	expect(s.probes()).toBe(0);
	expect(f.notes.at(-1)).toContain("embedding: 연결됨 (test/embed-1)");
	await handler("status", f.ctx);
	expect(s.probes()).toBe(1);
});

test("wiring: a pi child returns partial results without starting a build; an omp child fills the cache in the background", async () => {
	seed();
	configure();
	const s = fakeEmbedding();
	await search(s.api, { query: "vehicle" });
	s.docCalls.length = 0;
	const q = { query: "vehicle", limit: 2 };
	writeNote("extra", [lesson("vehicle tuning", "new instructions")]);
	let piResult: string;
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		const child = fakePi(false, () => s.api);
		await child.emit("session_start");
		piResult = (await child.tools.get("lesson_search").execute("1", q)).content[0].text;
	} finally {
		delete process.env.PI_SUBAGENT_CHILD;
	}
	expect(firstLine(piResult)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 5개 중 2개 표시 · 벡터가 없는 1개는 단어 일치로 비교");
	expect(titles(piResult)).toEqual(["vehicle tuning", "garage"]);
	expect(pendingBuild(dir)).toBeUndefined();
	expect(s.docCalls).toEqual([]);

	const gate = Promise.withResolvers<void>();
	const docs = s.api.embedDocuments;
	s.api.embedDocuments = async (...args) => {
		if (args[1]?.deadlineMs === undefined) await gate.promise;
		return docs(...args);
	};
	const child = fakePi(false, () => s.api, {}, { omp: true });
	child.ctx.agent = { kind: "sub" };
	await child.emit("session_start");
	try {
		const out = await child.tools.get("lesson_search").execute("2", q);
		expect(out.content[0].text).toBe(piResult);
		expect(pendingBuild(dir)).toBeDefined();
	} finally {
		gate.resolve();
		await pendingBuild(dir);
	}
	expect(s.docCalls).toEqual([{ timeoutMs: 30_000, batch: 16 }]);
	const warm = await child.tools.get("lesson_search").execute("3", q);
	expect(firstLine(warm.content[0].text)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 5개 중 2개 표시");
});

// ---------------------------------------------------------------- time budget and errors

test("budget: a failed inline embedding returns partial results and hands off to a background batch", async () => {
	seed();
	const s = fakeEmbedding({ timeoutMs: 600 });
	await search(s.api, { query: "vehicle" });
	s.queryCalls.length = 0;
	s.docCalls.length = 0;
	writeNote("extra", [lesson("vehicle tuning", "new instructions")]);
	const docs = s.api.embedDocuments;
	const deadlines: number[] = [];
	s.api.embedDocuments = async (items, opts) => {
		if (opts?.deadlineMs !== undefined) {
			deadlines.push(opts.deadlineMs);
			return undefined;
		}
		return docs(items, opts);
	};
	const out = await search(s.api, { query: "vehicle", limit: 2 });
	expect(firstLine(out)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 5개 중 2개 표시 · 벡터가 없는 1개는 단어 일치로 비교");
	expect(titles(out)).toEqual(["vehicle tuning", "garage"]);
	expect(s.queryCalls).toEqual([{ deadlineMs: 600 }]);
	expect(deadlines).toHaveLength(1);
	expect(deadlines[0]).toBeGreaterThanOrEqual(250);
	expect(deadlines[0]).toBeLessThanOrEqual(600);
	await pendingBuild(dir);
	expect(s.docCalls).toEqual([{ timeoutMs: 30_000, batch: 16 }]);
	expect(firstLine(await search(s.api, { query: "vehicle" }))).toContain("의미 검색");
});

test("budget: when no inline time remains, a partial answer leaves document embedding to the background", async () => {
	writeNote("tools", [lesson("garage", "automobile")]);
	const s = fakeEmbedding();
	await search(s.api, { query: "vehicle" });
	s.settings.timeoutMs = 249;
	s.docCalls.length = 0;
	writeNote("extra", [lesson("vehicle tuning", "new instructions")]);
	const out = await search(s.api, { query: "vehicle", limit: 2 });
	await pendingBuild(dir);
	expect(firstLine(out)).toContain("벡터가 없는 1개는 단어 일치로 비교");
	expect(titles(out)).toEqual(["vehicle tuning", "garage"]);
	expect(s.docCalls).toEqual([{ timeoutMs: 30_000, batch: 16 }]);
});

test("errors: document backoff leaves a partial answer without starting another batch", async () => {
	writeNote("tools", [lesson("garage", "automobile")]);
	const s = fakeEmbedding();
	await search(s.api, { query: "vehicle" });
	writeNote("extra", [lesson("vehicle tuning", "new instructions")]);
	const deadlines: (EmbedOptions | undefined)[] = [];
	s.api.embedDocuments = async (_items, opts) => {
		deadlines.push(opts);
		s.status.docRetryAt = Date.now() + 30_000;
		return undefined;
	};
	const q = { query: "vehicle", limit: 2 };
	const out = await search(s.api, q);
	expect(firstLine(out)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 2개 중 2개 표시 · 벡터가 없는 1개는 단어 일치로 비교");
	expect(titles(out)).toEqual(["vehicle tuning", "garage"]);
	expect(pendingBuild(dir)).toBeUndefined();
	expect(deadlines).toEqual([{ deadlineMs: expect.any(Number) }]);
	const cold = await search(s.api, { ...q, topic: "extra" });
	expect(firstLine(cold)).toContain("단어 검색 (이유: 교훈 벡터를 만들지 못함:");
});

test("errors: a failure inside the semantic part answers by word search and names the error", async () => {
	if (process.getuid?.() === 0) return; // permissions do not stop root
	seed();
	const s = fakeEmbedding();
	const cacheDir = path.dirname(cacheBase(dir));
	try {
		await search(s.api, { query: "vehicle" }); // writes the cache
		const file = `${cacheBase(dir)}.json`;
		const c = JSON.parse(fs.readFileSync(file, "utf8"));
		fs.writeFileSync(file, JSON.stringify({ ...c, model: "older/model" })); // a cache for another model is deleted on read
		fs.chmodSync(cacheDir, 0o555); // ... which now fails
		const out = await search(s.api, { query: "codesign" });
		expect(firstLine(out)).toContain("단어 검색 (이유: 의미 검색 오류:");
		expect(titles(out)).toContain("signing");
	} finally {
		fs.chmodSync(cacheDir, 0o755);
	}
});


test("semantic: topic null-like texts mean no topic on the semantic path, the word path and the empty-query listing", async () => {
	seed();
	const s = fakeEmbedding();
	const noTopic = ["null", "", "  ", "NULL", "undefined", "None"];
	const q = "vehicle again";
	const all = await search(s.api, { query: q });
	expect(titles(all)).toHaveLength(4);
	for (const topic of noTopic) expect(await search(s.api, { query: q, topic })).toBe(all);
	for (const limit of ["null", "undefined"]) expect(await search(s.api, { query: q, limit })).toBe(all);
	expect(titles(await search(s.api, { query: q, topic: "ios" })).sort()).toEqual(["signing", "simulator"]);
	const list = await search(s.api, { query: "" });
	for (const topic of noTopic) expect(await search(s.api, { query: "", topic })).toBe(list);
	expect(await search(s.api, { query: "", topic: "ios" })).toContain("ios (2)");
	// word search (server off)
	s.settings.mode = "off";
	const lexical = await search(s.api, { query: "codesign" });
	expect(titles(lexical)).toEqual(["signing"]);
	for (const topic of noTopic) expect(await search(s.api, { query: "codesign", topic })).toBe(lexical);
	expect(titles(await search(s.api, { query: "codesign", topic: "tools" }))).toEqual([]);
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

test("semantic: the legacy answer uses the same merged order at its own limit", async () => {
	const cached = Array.from({ length: 9 }, (_, i) => lesson(`car ${i}`, "automobile"));
	writeNote("cars", cached);
	const s = fakeEmbedding();
	const q = { query: "car" };
	await search(s.api, q);
	writeNote("cars", [...cached, lesson("car new", "car tuning")]);
	const opts = { embedding: s.api, child: true };
	const old = await search(s.api, { ...q, limit: 8 }, { child: true });
	expect(titles(old)[0]).toBe("car new");
	await withLimitEnv(undefined, async () => {
		const out = await searchLessonsSemanticDetail(dir, q, opts);
		expect(titles(out.text)).toEqual(titles(old).slice(0, 5));
		expect(out.returned).toBe(5);
		expect(out.legacyText).toBe(old);
	});
	await withLimitEnv("10", async () => {
		const out = await searchLessonsSemanticDetail(dir, q, opts);
		expect(out.returned).toBe(10);
		expect(out.legacyText).toBe(old);
	});
});

test("semantic: the default is 5 results, PI_CTX_LESSON_LIMIT=0 restores 8, an explicit limit still wins", async () => {
	manyCars();
	const s = fakeEmbedding();
	await search(s.api, { query: "vehicle" });
	await pendingBuild(dir);
	await withLimitEnv(undefined, async () => {
		const out = await search(s.api, { query: "vehicle" });
		expect(titles(out)).toHaveLength(5);
		expect(firstLine(out)).toBe("검색 방식: 의미 검색 + 단어 점수 (test/embed-1) · 교훈 12개 중 5개 표시");
		expect(titles(await search(s.api, { query: "vehicle", limit: 3 }))).toHaveLength(3);
		expect(titles(await search(s.api, { query: "vehicle", limit: 8 }))).toHaveLength(8);
	});
	await withLimitEnv("0", async () => {
		expect(titles(await search(s.api, { query: "vehicle" }))).toHaveLength(8);
		expect(titles(await search(s.api, { query: "vehicle", limit: 2 }))).toHaveLength(2);
	});
});

test("wiring: every lesson_search call appends a lesson-search probe; oldDefaultChars only without a limit", async () => {
	manyCars();
	configure();
	const s = fakeEmbedding();
	const f = fakePi(false, () => s.api);
	await f.emit("session_start");
	const tool = f.tools.get("lesson_search");
	await tool.execute("warm", { query: "vehicle" }); // starts the vector fill
	await pendingBuild(dir);
	await withLimitEnv(undefined, async () => {
		f.entries.length = 0;
		const a = await tool.execute("c1", { query: "vehicle" });
		const textA = a.content[0].text as string;
		expect(titles(textA)).toHaveLength(5);
		const old = await search(s.api, { query: "vehicle", limit: 8 });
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
		s.settings.mode = "off";
		const w = await tool.execute("c4", { query: "automobile" });
		expect(f.entries[3].data).toMatchObject({ toolCallId: "c4", requestedLimit: null, returned: 5, returnedChars: (w.content[0].text as string).length });
		expect(f.entries[3].data.oldDefaultChars).toBeGreaterThan(f.entries[3].data.returnedChars);
	});
	await withLimitEnv("0", async () => {
		f.entries.length = 0;
		const c = await tool.execute("c5", { query: "automobile" });
		expect(f.entries[0].data).toMatchObject({ returned: 8, returnedChars: (c.content[0].text as string).length, oldDefaultChars: (c.content[0].text as string).length });
	});
});

test("tidy: a scheduled run embeds missing lessons and saves them; a session uses the cache or starts the build", async () => {
	seed();
	const fake = fakeEmbedding();
	const notes = readNotes(dir);
	// A session does not wait: the missing lessons start the background build and the tidy uses words.
	const quick = await tidyVectors(dir, notes, { embedding: () => fake.api, wait: false });
	expect("reason" in quick && quick.reason).toBe("교훈 4개의 벡터가 아직 없음");
	await pendingBuild(dir);
	expect(fake.docTitles).toHaveLength(4);
	// Now everything is cached: no document is embedded again, the order follows the notes.
	const cached = await tidyVectors(dir, notes, { embedding: () => fake.api, wait: false });
	expect(fake.docTitles).toHaveLength(4);
	if (!("vectors" in cached)) throw new Error(cached.reason);
	expect(cached.vectors.map((v) => Array.from(v))).toEqual(notes.flatMap((n) => n.lessons.map((l) => Array.from(encode(`${l.title} ${n.topic}\n${l.body}`)))));
	expect(cachedTidyVectors(dir, notes, fake.info)?.length).toBe(4);
	expect(cachedTidyVectors(dir, notes, undefined)).toBeUndefined();
	// A scheduled run embeds a new lesson right away and saves it.
	writeNote("misc", [lesson("brand new", "the car will break")]);
	const more = readNotes(dir);
	expect(cachedTidyVectors(dir, more, fake.info)).toBeUndefined();
	const waited = await tidyVectors(dir, more, { embedding: () => fake.api, wait: true });
	expect("vectors" in waited && waited.vectors.length).toBe(5);
	expect(fake.docTitles.slice(4)).toEqual(["brand new"]);
	expect(cachedTidyVectors(dir, more, fake.info)?.length).toBe(5);
});

test("tidy: without a provider, or with the server off, the tidy says why and uses words", async () => {
	seed();
	const notes = readNotes(dir);
	expect(await tidyVectors(dir, notes, { embedding: () => undefined, wait: true })).toEqual({ reason: EMBEDDING_MISSING });
	const off = fakeEmbedding({ mode: "off" });
	const r = await tidyVectors(dir, notes, { embedding: () => off.api, wait: true });
	expect("reason" in r).toBe(true);
	expect(off.docTitles).toEqual([]);
});

/** The fake provider as a newer one: it has `serverInfo`, which answers like the real one (`undefined` without a usable address). */
function withServerInfo(fake: ReturnType<typeof fakeEmbedding>) {
	const infoCalls: ({ deadlineMs?: number } | undefined)[] = [];
	const api: EmbeddingApi = {
		...fake.api,
		serverInfo: async (options) => {
			infoCalls.push(options);
			if (fake.settings.mode === "on" && fake.settings.url && !fake.settings.invalid && fake.status.state === "ok") return { ...fake.info };
		},
	};
	return { api, infoCalls };
}

test("tidy: a provider with serverInfo and no address gives no vectors and never asks the address question", async () => {
	seed();
	const fake = fakeEmbedding({ url: "" });
	const { api, infoCalls } = withServerInfo(fake);
	const notes = readNotes(dir);
	for (const wait of [false, true]) {
		const r = await tidyVectors(dir, notes, { embedding: () => api, wait });
		expect("reason" in r && r.reason).toBe(api.statusLine());
	}
	expect(infoCalls.length).toBe(2);
	// embedQueries is what opens the first-use question: it must not be called, and nothing is embedded or saved.
	expect(fake.queryCalls).toEqual([]);
	expect(fake.docCalls).toEqual([]);
	expect(pendingBuild(dir)).toBeUndefined();
	expect(fs.existsSync(`${cacheBase(dir)}.json`)).toBe(false);
});

test("tidy: a provider with serverInfo keys the cache from it, without a query", async () => {
	seed();
	const fake = fakeEmbedding();
	const { api, infoCalls } = withServerInfo(fake);
	const notes = readNotes(dir);
	const waited = await tidyVectors(dir, notes, { embedding: () => api, wait: true });
	expect("vectors" in waited && waited.vectors.length).toBe(4);
	expect(infoCalls.length).toBe(1);
	expect(fake.queryCalls).toEqual([]);
	expect(fake.docTitles).toHaveLength(4);
	// The same cache answers a later tidy that does not wait.
	const cached = await tidyVectors(dir, notes, { embedding: () => api, wait: false });
	expect("vectors" in cached && cached.vectors.length).toBe(4);
	expect(fake.docTitles).toHaveLength(4);
	expect(fake.queryCalls).toEqual([]);
	// A session that does not wait starts the background build with the info from serverInfo.
	fs.rmSync(`${cacheBase(dir)}.json`, { force: true });
	const quick = await tidyVectors(dir, notes, { embedding: () => api, wait: false });
	expect("reason" in quick && quick.reason).toBe("교훈 4개의 벡터가 아직 없음");
	await pendingBuild(dir);
	expect(fake.docTitles).toHaveLength(8);
	expect(fake.queryCalls).toEqual([]);
});

test("tidy: a provider with serverInfo that cannot answer says why; a child still does not call it", async () => {
	seed();
	const fake = fakeEmbedding();
	fake.status.state = "unreachable";
	fake.status.error = "서버에 연결할 수 없음";
	const { api, infoCalls } = withServerInfo(fake);
	const notes = readNotes(dir);
	expect(await tidyVectors(dir, notes, { embedding: () => api, wait: true })).toEqual({ reason: "서버에 연결할 수 없음" });
	expect(fake.queryCalls).toEqual([]);
	const child = await tidyVectors(dir, notes, { embedding: () => api, wait: true, child: true });
	expect("reason" in child).toBe(true);
	expect(infoCalls.length).toBe(1);
});

test("tidy: an older provider without serverInfo is still probed with a one-word query", async () => {
	seed();
	const fake = fakeEmbedding();
	expect("serverInfo" in fake.api).toBe(false);
	const notes = readNotes(dir);
	const r = await tidyVectors(dir, notes, { embedding: () => fake.api, wait: true });
	expect("vectors" in r && r.vectors.length).toBe(4);
	expect(fake.queryCalls.length).toBe(1);
});

test("search: with a provider that has serverInfo the query is still embedded and ranks by meaning", async () => {
	seed();
	const fake = fakeEmbedding();
	const { api, infoCalls } = withServerInfo(fake);
	const first = await search(() => api, { query: "automobile" });
	await pendingBuild(dir);
	const second = await search(() => api, { query: "automobile" });
	expect(first).toContain("검색 방식: ");
	expect(second).toContain("검색 방식: 의미 검색");
	expect(fake.queryCalls.length).toBe(2);
	expect(infoCalls).toEqual([]);
});

test("tidy: a subagent child uses cached vectors only and never embeds or writes the cache", async () => {
	seed();
	const fake = fakeEmbedding();
	fake.status.info = fake.info;
	const notes = readNotes(dir);
	expect(await tidyVectors(dir, notes, { embedding: () => fake.api, wait: true, child: true })).toEqual({ reason: "하위 에이전트는 캐시에 있는 벡터만 씀" });
	expect(fake.docTitles).toEqual([]);
	expect(fake.queryCalls).toEqual([]);
	expect(fs.existsSync(`${cacheBase(dir)}.json`)).toBe(false);
	await tidyVectors(dir, notes, { embedding: () => fake.api, wait: true });
	const before = fs.readFileSync(`${cacheBase(dir)}.json`, "utf8");
	const r = await tidyVectors(dir, notes, { embedding: () => fake.api, wait: true, child: true });
	expect("vectors" in r && r.vectors.length).toBe(4);
	expect(fs.readFileSync(`${cacheBase(dir)}.json`, "utf8")).toBe(before);
});
