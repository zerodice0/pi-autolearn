/**
 * Hybrid ranking for `lesson_search`: combine normalized cosine similarity and BM25.
 * Matching lessons without vectors use BM25 alone. When no vectors are available, the existing word
 * search answers instead. Vectors are cached per host outside the synced vault.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { endianness } from "node:os";
import * as path from "node:path";
import { agentDir } from "./host.ts";
import { EMBEDDING_MISSING, type EmbeddingApi, type EmbeddingInfo } from "./embedding-link.ts";
import { type LockFile, tryLockFile, withFileLockSync } from "./lockfile.ts";
import { registerOwnedVector } from "./neighbors.ts";
import { rankHybridLessons } from "./hybrid-rank.ts";
import {
	type Lesson, type Note, REFERENCE_NOTICE, type SearchAnswer, SEARCH_LEGACY_LIMIT, SEARCH_MAX_BYTES, readNotesShared, requestedSearchLimit, searchLessonsDetail, searchLimit, searchTopic, show, truncateBytes, wholeBlocks,
} from "./lessons.ts";

/** Lessons that are embedded inside a search; more than this are filled in the background. */
export const INLINE_MAX = 16;
const BUILD_BATCH = 16;
const BUILD_TIMEOUT_MS = 30_000;
const BUILD_NOTE_REFRESH_MS = 1_000;
/** The build saves again once this many times the last save's own duration has passed: a small cache is saved after almost every batch, and saving a big one stays a small share of the build. */
const BUILD_FLUSH_RATIO = 20;
const BUILD_PENDING_MAX = 4_096;
/** Less than this left of a search's time budget is not worth a document request. */
const INLINE_MIN_LEFT_MS = 250;
/** The most a search waits for the cache file lock, and only while its time budget lasts; then it answers without saving vectors. */
const INLINE_LOCK_WAIT_MS = 1000;
/** A build lock whose pid cannot be read is left alone this long: its creator may not have written the pid yet. */
const BUILD_PID_GRACE_MS = 5000;
/** A build lock whose holder has not touched it for this long is taken over. */
const BUILD_STALE_MS = 2 * 60 * 1000;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// ---------------------------------------------------------------- lesson documents and cache keys

export interface LessonDoc {
	topic: string;
	lesson: Lesson;
	title: string;
	/** The document text the server embeds: the topic name and the body. */
	text: string;
	/** sha256 of (model, doc format, title, topic, body); changes whenever the embedded content or the model does. */
	key: string;
}

const noteDocMemo = new WeakMap<Note, { model: string; docFormat: string; docs: LessonDoc[] }>();

export function lessonDocs(notes: readonly Note[], { model, docFormat }: Pick<EmbeddingInfo, "model" | "docFormat">): LessonDoc[] {
	const docs: LessonDoc[] = [];
	for (const note of notes) {
		const hit = noteDocMemo.get(note);
		if (hit?.model === model && hit.docFormat === docFormat) {
			for (const doc of hit.docs) docs.push(doc);
			continue;
		}
		const { topic, lessons } = note;
		const prepared: LessonDoc[] | undefined = Object.isFrozen(note) && Object.isFrozen(lessons) && lessons.every(Object.isFrozen) ? [] : undefined;
		for (const lesson of lessons) {
			const doc: LessonDoc = {
				topic,
				lesson,
				title: lesson.title,
				text: `${topic}\n${lesson.body}`,
				key: sha(JSON.stringify([model, docFormat, lesson.title, topic, lesson.body])),
			};
			if (prepared) prepared.push(Object.freeze(doc));
			docs.push(doc);
		}
		if (prepared) noteDocMemo.set(note, { model, docFormat, docs: prepared });
	}
	return docs;
}

// ---------------------------------------------------------------- vector cache (per host, outside the vault)

interface CacheFile {
	version: 1;
	model: string;
	dim: number;
	docFormat: string;
	/** key → base64 little-endian float32 vector */
	vectors: Record<string, string>;
}

export function cacheBase(dir: string): string {
	return path.join(agentDir(), "cache", "autolearn-embeddings", sha(dir));
}
const cacheFile = (dir: string) => `${cacheBase(dir)}.json`;

const LITTLE_ENDIAN = endianness() === "LE";
const toB64 = (v: Float32Array) => {
	const buf = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
	return (LITTLE_ENDIAN ? buf : Buffer.from(buf).swap32()).toString("base64");
};
const fromB64 = (s: string, dim: number, previous?: Float32Array): Float32Array | undefined => {
	const buf = Buffer.from(s, "base64");
	if (buf.length !== dim * 4) return undefined;
	if (!LITTLE_ENDIAN) buf.swap32();
	if (previous && buf.equals(Buffer.from(previous.buffer, previous.byteOffset, previous.byteLength))) return previous;
	const out = new Float32Array(dim);
	new Uint8Array(out.buffer).set(buf);
	return registerOwnedVector(out);
};

const fits = (c: CacheFile, info: EmbeddingInfo) => c.version === 1 && c.model === info.model && c.dim === info.dim && c.docFormat === info.docFormat;

function readCacheFile(file: string): CacheFile | undefined {
	try {
		const c = JSON.parse(fs.readFileSync(file, "utf8"));
		return c && typeof c === "object" && c.vectors && typeof c.vectors === "object" && !Array.isArray(c.vectors) ? (c as CacheFile) : undefined;
	} catch {
		return undefined;
	}
}

/** Decoded vectors of the last few cache files, so a search does not decode the same file again. */
const decoded = new Map<string, { stamp: string; model: string; dim: number; docFormat: string; vectors: Map<string, Float32Array> }>();
const DECODED_MAX = 3;
/** A file written this recently is not kept decoded: a rewrite in the same clock tick could keep its stamp. */
const DECODED_SETTLE_MS = 2000;

const stampOf = (file: string): { stamp: string; settled: boolean } | undefined => {
	try {
		const st = fs.statSync(file, { bigint: true });
		return { stamp: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`, settled: Date.now() - Number(st.ctimeNs / 1_000_000n) > DECODED_SETTLE_MS };
	} catch {
		return undefined;
	}
};

/** The caller owns its map, but the vectors are shared and must not be changed. */
export function readVectorCache(dir: string, info: EmbeddingInfo, readOnly = false): Map<string, Float32Array> {
	return new Map(readSharedVectorCache(dir, info, readOnly));
}

/**
 * The cached vectors by key. A cache written for another model, dimension or document format is
 * dropped (deleted unless `readOnly`), so nothing built with the old setup is ever compared with a new query.
 */
function readSharedVectorCache(dir: string, info: EmbeddingInfo, readOnly = false): ReadonlyMap<string, Float32Array> {
	const file = cacheFile(dir);
	const seen = stampOf(file);
	const hit = decoded.get(file);
	const compatible = hit && hit.model === info.model && hit.dim === info.dim && hit.docFormat === info.docFormat ? hit : undefined;
	if (compatible && seen?.stamp === compatible.stamp) {
		decoded.delete(file);
		decoded.set(file, compatible);
		return compatible.vectors;
	}
	if (hit && seen?.stamp !== hit.stamp) decoded.delete(file);
	const c = readCacheFile(file);
	const out = new Map<string, Float32Array>();
	if (!c) return out;
	if (!fits(c, info)) {
		if (!readOnly) fs.rmSync(file, { force: true });
		return out;
	}
	for (const [k, v] of Object.entries(c.vectors)) {
		const vec = typeof v === "string" ? fromB64(v, info.dim, compatible?.vectors.get(k)) : undefined;
		if (vec) out.set(k, vec);
	}
	// The stamp was taken before the read: a file replaced meanwhile only makes the next call read again.
	if (seen?.settled) {
		decoded.delete(file);
		decoded.set(file, { stamp: seen.stamp, model: info.model, dim: info.dim, docFormat: info.docFormat, vectors: out });
		for (const k of decoded.keys()) {
			if (decoded.size <= DECODED_MAX) break;
			decoded.delete(k);
		}
	}
	return out;
}

/**
 * Add vectors to the cache file (merged with what another session wrote meanwhile). With `keep`, entries
 * whose key is not in it are dropped, which removes vectors of lessons that changed or were deleted.
 */
export function writeVectors(dir: string, info: EmbeddingInfo, added: Map<string, Float32Array>, keep?: Set<string>, waitMs?: number): void {
	const file = cacheFile(dir);
	const save = () => {
		const old = readCacheFile(file);
		const current = old && fits(old, info) ? old.vectors : undefined;
		const vectors: Record<string, string> = current ?? {};
		let changed = !current;
		for (const [k, v] of added) {
			if (keep && !keep.has(k)) continue;
			const encoded = toB64(v);
			if (vectors[k] === encoded) continue;
			vectors[k] = encoded;
			changed = true;
		}
		if (keep) {
			for (const k of Object.keys(vectors)) {
				if (keep.has(k)) continue;
				delete vectors[k];
				changed = true;
			}
		}
		if (!changed) return;
		const next: CacheFile = { version: 1, model: info.model, dim: info.dim, docFormat: info.docFormat, vectors };
		const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
		try {
			fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
			fs.renameSync(tmp, file);
		} catch (e) {
			fs.rmSync(tmp, { force: true });
			throw e;
		}
	};
	if (waitMs === undefined || waitMs > 0) return withFileLockSync(`${file}.lock`, save, { waitMs });
	// No time to wait: one try, and no sleeping when the lock is busy.
	const lock = tryLockFile(`${file}.lock`, (i) => i.ageMs > 10_000);
	if (!lock) throw new Error(`${file}.lock is busy`);
	try {
		save();
	} finally {
		lock.release();
	}
}

// ---------------------------------------------------------------- one builder per host and vault

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e: any) {
		return e?.code === "EPERM";
	}
};

/** Take the right to build this vault's cache, or return undefined when another session holds it. */
function tryBuildLock(dir: string): LockFile | undefined {
	// The holder is gone, or has made no progress for a long time: the lock is taken over.
	try {
		return tryLockFile(`${cacheBase(dir)}.build.lock`, ({ pid, ageMs }) => (pid === undefined ? ageMs > BUILD_PID_GRACE_MS : !(alive(pid) && ageMs < BUILD_STALE_MS)));
	} catch {
		return undefined;
	}
}

const building = new Map<string, Promise<void>>();

/** Why nothing of this lessons folder may be sent to the embedding server right now, or undefined. Asked again before every request. */
export type Blocked = () => string | undefined;

/** The background build for this vault in this process, if one runs. */
export const pendingBuild = (dir: string) => building.get(dir);

/**
 * Start filling the vault's cache in the background: lessons without a vector are embedded in small
 * batches and saved periodically and on exit. Returns false when this process already builds it or
 * another session on this host holds the build lock. Never throws.
 */
function startBuild(dir: string, first: EmbeddingInfo, getEmbedding: () => EmbeddingApi | undefined, blocked?: Blocked): boolean {
	if (building.has(dir) || blocked?.()) return false;
	const lock = tryBuildLock(dir);
	if (!lock) return false;
	const run = (async () => {
		let info = first;
		const pending = new Map<string, Float32Array>();
		const flush = (keep?: Set<string>) => {
			try {
				writeVectors(dir, info, pending, keep);
			} finally {
				// Do not retry a failed write on exit.
				pending.clear();
			}
		};
		const loadHave = () => readSharedVectorCache(dir, info);
		const keep = new Set<string>();
		const todo: LessonDoc[] = [];
		let next = 0;
		let lastRead = 0;
		let lastSave = 0;
		let saveMs = 0;
		try {
			let have = loadHave();
			for (;;) {
				if (next === todo.length || Date.now() - lastRead >= BUILD_NOTE_REFRESH_MS) {
					keep.clear();
					todo.length = 0;
					next = 0;
					for (const doc of lessonDocs(readNotesShared(dir), info)) {
						if (keep.has(doc.key)) continue;
						keep.add(doc.key);
						if (!have.has(doc.key) && !pending.has(doc.key)) todo.push(doc);
					}
					lastRead = Date.now();
					if (!todo.length) {
						flush(keep);
						return;
					}
				}
				if (pending.size && (pending.size >= BUILD_PENDING_MAX || Date.now() - lastSave >= BUILD_FLUSH_RATIO * saveMs)) {
					const from = Date.now();
					flush();
					have = loadHave();
					lastSave = Date.now();
					saveMs = lastSave - from;
					continue;
				}
				const batch: LessonDoc[] = [];
				while (next < todo.length && batch.length < BUILD_BATCH) {
					const doc = todo[next++];
					// Another session may have saved this key before the last flush.
					if (!have.has(doc.key)) batch.push(doc);
				}
				if (!batch.length) continue;
				// The vault may have been switched off since the last batch: nothing more is sent then.
				if (blocked?.()) return;
				// The event bus of an unloaded extension no longer answers after /reload.
				const r = await getEmbedding()?.embedDocuments(batch.map((d) => ({ title: d.title, text: d.text })), { timeoutMs: BUILD_TIMEOUT_MS, batch: BUILD_BATCH });
				if (!r) return;
				if (r.info.model !== info.model || r.info.dim !== info.dim || r.info.docFormat !== info.docFormat) {
					pending.clear();
					info = r.info;
					have = loadHave();
					next = todo.length;
					continue;
				}
				for (let i = 0; i < batch.length; i++) pending.set(batch[i].key, r.vectors[i]);
				lock.touch();
			}
		} finally {
			if (pending.size) flush();
		}
	})()
		.finally(() => {
			try {
				lock.release();
			} finally {
				building.delete(dir);
			}
		})
		.catch(() => {});
	building.set(dir, run);
	return true;
}

// ---------------------------------------------------------------- tidy

/** What `tidyVectors` found: one read-only vector per lesson of `notes`, or why there are none. */
export type TidyVectors = { vectors: Float32Array[] } | { reason: string };

/** `tidyVectors` from the cache alone; undefined unless every lesson has a vector. Do not mutate the rows. */
export function cachedTidyVectors(dir: string, notes: readonly Note[], info: EmbeddingInfo | undefined): Float32Array[] | undefined {
	if (!info) return undefined;
	try {
		const vectors = readSharedVectorCache(dir, info, true);
		const out: Float32Array[] = [];
		for (const { key } of lessonDocs(notes, info)) {
			const vector = vectors.get(key);
			if (!vector) return undefined;
			out.push(vector);
		}
		return out;
	} catch {
		return undefined;
	}
}

function prepareVectors(docs: LessonDoc[], cache: ReadonlyMap<string, Float32Array>) {
	const vectors: Float32Array[] = [];
	const missing: LessonDoc[] = [];
	for (const doc of docs) {
		const vector = cache.get(doc.key);
		if (vector) vectors.push(vector);
		else missing.push(doc);
	}
	return { vectors, missing };
}

/**
 * Lesson vectors for the tidy's similar-pair check, in the order of `notes` and their lessons.
 * `wait`: embed lessons missing from the cache now and save them (the scheduled run has time);
 * otherwise a missing lesson starts the background build and this tidy uses the word score alone.
 * `child`: a subagent child; uses cached vectors only, without contacting the server or writing anything.
 * Never throws.
 */
export async function tidyVectors(
	dir: string,
	notes: readonly Note[],
	opts: { embedding: () => EmbeddingApi | undefined; wait: boolean; child?: boolean; blocked?: Blocked },
): Promise<TidyVectors> {
	try {
		const off = opts.blocked?.();
		if (off) return { reason: off };
		const api = opts.embedding();
		if (!api) return { reason: EMBEDDING_MISSING };
		// A subagent child never writes the cache: it uses vectors that are already there, or none.
		if (opts.child) {
			const cached = cachedTidyVectors(dir, notes, api.status().info);
			return cached ? { vectors: cached } : { reason: "하위 에이전트는 캐시에 있는 벡터만 씀" };
		}
		// The server's model and document format key the cache. A provider with `serverInfo` answers without
		// embedding anything and, unlike a query, never opens the first-use address question during a tidy:
		// no answer then means no vectors. An older provider lacks the method, so it is asked with a
		// one-word query as before. The method's absence is told apart from its returning `undefined`.
		let info: EmbeddingInfo | undefined;
		if (typeof api.serverInfo === "function") {
			info = await api.serverInfo();
		} else {
			info = (await api.embedQueries(["lesson"]))?.info;
		}
		if (!info) return { reason: api.statusLine() };
		const docs = lessonDocs(notes, info);
		const cached = readSharedVectorCache(dir, info);
		const { vectors, missing } = prepareVectors(docs, cached);
		if (missing.length && !opts.wait) {
			startBuild(dir, info, opts.embedding, opts.blocked);
			return { reason: `교훈 ${missing.length}개의 벡터가 아직 없음` };
		}
		if (missing.length) {
			const off2 = opts.blocked?.();
			if (off2) return { reason: off2 };
			const r = await api.embedDocuments(missing.map((d) => ({ title: d.title, text: d.text })), { timeoutMs: BUILD_TIMEOUT_MS, batch: BUILD_BATCH });
			if (!r) return { reason: api.statusLine() };
			if (r.info.model !== info.model || r.info.dim !== info.dim || r.info.docFormat !== info.docFormat) return { reason: "서버의 모델이 도중에 바뀜" };
			const added = new Map(missing.map((d, i) => [d.key, r.vectors[i]] as const));
			try {
				writeVectors(dir, info, added);
			} catch {
				// The vectors are in hand; the next search or build saves them.
			}
			return { vectors: docs.map((d) => added.get(d.key) ?? cached.get(d.key)!) };
		}
		return { vectors };
	} catch (e: any) {
		return { reason: `오류: ${e?.message ?? e}` };
	}
}

// ---------------------------------------------------------------- search

interface SemanticOptions {
	child?: boolean;
	/** omp subagents share the long-lived process and may start the background build. */
	buildInChild?: boolean;
	/** Pass a lookup so the background build can reconnect for each batch. */
	embedding?: EmbeddingApi | (() => EmbeddingApi | undefined);
	/** The vault's embedding use is switched off: nothing is sent, and the word search answers. */
	blocked?: Blocked;
}

const lexicalHead = (reason: string) => `검색 방식: 단어 검색 (이유: ${reason})`;

/**
 * `searchLessons`, but ranked by embedding similarity and BM25 when vectors are available.
 * The first line of the answer says which method ran, and why the word search ran when it did.
 * An empty query lists titles exactly as `searchLessons` does. Subagent searches never embed lessons
 * inline; `buildInChild` lets them start the background build.
 *
 * The query embedding and any inline lesson embeddings share one `timeoutMs` budget. If some lessons
 * still lack vectors, they are scored by BM25 alone and shown only when they have a word match.
 * With no vectors or an error in semantic search, it answers by words and names the reason.
 */
export async function searchLessonsSemantic(
	dir: string,
	q: { query: string; topic?: unknown; limit?: unknown },
	opts: SemanticOptions = {},
): Promise<string> {
	return (await searchLessonsSemanticDetail(dir, q, opts)).text;
}

/** `searchLessonsSemantic` with the result count and the answer the old default limit would have given (see `SearchAnswer`). */
export async function searchLessonsSemanticDetail(
	dir: string,
	q: { query: string; topic?: unknown; limit?: unknown },
	opts: SemanticOptions = {},
): Promise<SearchAnswer> {
	if (!q.query.trim()) return searchLessonsDetail(dir, q);
	const lexical = (reason: string): SearchAnswer => {
		const r = searchLessonsDetail(dir, q);
		const withHead = (t: string) => truncateBytes(`${lexicalHead(reason)}\n\n${t}`, SEARCH_MAX_BYTES);
		return { text: withHead(r.text), returned: r.returned, legacyText: r.legacyText === null ? null : withHead(r.legacyText) };
	};
	try {
		const off = opts.blocked?.();
		if (off) return lexical(off);
		return await semanticAnswer(dir, q, opts, lexical);
	} catch (e: any) {
		return lexical(`의미 검색 오류: ${e?.message ?? e}`);
	}
}

async function semanticAnswer(
	dir: string,
	q: { query: string; topic?: unknown; limit?: unknown },
	opts: SemanticOptions,
	lexical: (reason: string) => SearchAnswer,
): Promise<SearchAnswer> {
	const t0 = Date.now();
	const source = opts.embedding;
	const getEmbedding = typeof source === "function" ? source : () => source;
	const api = getEmbedding();
	if (!api) return lexical(EMBEDDING_MISSING);
	const { timeoutMs } = api.settings();
	// The provider may offer setup on the first search, even if no server address is set yet.
	const query = await api.embedQueries([q.query], { deadlineMs: timeoutMs });
	if (!query) {
		const { mode, url, invalid } = api.settings();
		if (invalid) return lexical(`임베딩 설정 파일을 쓸 수 없음: ${invalid}`);
		if (mode !== "on") return lexical("임베딩 검색이 꺼져 있음");
		if (!url) return lexical("임베딩 서버 주소가 설정되지 않음");
		return lexical(`임베딩 서버를 쓸 수 없음: ${api.statusLine()}`);
	}

	const scoped = lessonDocs(readNotesShared(dir, searchTopic(q.topic)), query.info);
	if (!scoped.length) return lexical("검색할 교훈이 없음");
	const cached = readSharedVectorCache(dir, query.info, !!opts.child);
	const vectors = scoped.map((d) => cached.get(d.key));
	const missing: LessonDoc[] = [];
	for (let i = 0; i < vectors.length; i++) if (!vectors[i]) missing.push(scoped[i]);
	let missingCount = missing.length;
	if (missing.length) {
		const off = opts.blocked?.();
		if (off) return lexical(off);
		const background = (why = "") => {
			const started = startBuild(dir, query.info, getEmbedding, opts.blocked);
			if (missingCount < scoped.length) return undefined;
			const progress = started || pendingBuild(dir) ? "백그라운드에서 만드는 중" : "다른 세션이 만드는 중";
			return `교훈 ${missing.length}개의 벡터가 아직 없음 (${why ? `${why}, ` : ""}${progress})`;
		};
		let fallback: string | undefined;
		if (opts.child) {
			if (opts.buildInChild) startBuild(dir, query.info, getEmbedding, opts.blocked);
			if (missingCount === scoped.length) fallback = `교훈 ${missingCount}개의 벡터가 캐시에 없음 (하위 에이전트는 벡터를 만들지 않음)`;
		} else {
			const left = timeoutMs - (Date.now() - t0);
			// If this process already builds the vault, let that build embed the lessons.
			if (missing.length > INLINE_MAX || pendingBuild(dir)) {
				fallback = background();
			} else if (left < INLINE_MIN_LEFT_MS) {
				fallback = background("이 검색의 시간 예산을 다 씀");
			} else {
				const r = await api.embedDocuments(missing.map((d) => ({ title: d.title, text: d.text })), { deadlineMs: left });
				if (!r) {
					const st = api.status();
					// Server paused: nothing to start now. Otherwise the background build takes over.
					if (st.retryAt || st.docRetryAt || st.state === "unreachable" || st.state === "invalid") {
						if (missingCount === scoped.length) fallback = `교훈 벡터를 만들지 못함: ${api.statusLine(st)}`;
					} else {
						fallback = background("시간 예산 안에 만들지 못함");
					}
				} else {
					if (r.info.model !== query.info.model || r.info.dim !== query.info.dim || r.info.docFormat !== query.info.docFormat) return lexical("서버의 모델이 도중에 바뀜");
					const added = new Map(missing.map((d, i) => [d.key, r.vectors[i]] as const));
					for (let i = 0; i < vectors.length; i++) if (!vectors[i]) vectors[i] = added.get(scoped[i].key);
					missingCount = 0;
					try {
						// Wait for the cache lock only as long as this search's budget lasts, never past it.
						const budgetLeft = timeoutMs - (Date.now() - t0);
						writeVectors(dir, query.info, added, undefined, Math.min(INLINE_LOCK_WAIT_MS, budgetLeft));
					} catch {
						// The answer does not depend on the cache file; the next search or the background build writes the vectors.
					}
				}
			}
		}
		if (fallback) return lexical(fallback);
	}
	const limit = searchLimit(q.limit);
	const noLimit = requestedSearchLimit(q.limit) === null;
	const ranked = rankHybridLessons(q.query, scoped, query.vectors[0], vectors);
	const suffix = missingCount ? ` · 벡터가 없는 ${missingCount}개는 단어 일치로 비교` : "";
	const render = (n: number): { text: string; returned: number } => {
		const shown = Math.min(n, ranked.length);
		const head = `검색 방식: 의미 검색 + 단어 점수 (${query.info.model}) · 교훈 ${scoped.length}개 중 ${shown}개 표시${suffix}`;
		const blocks: string[] = [];
		for (let i = 0; i < shown; i++) {
			const doc = scoped[ranked[i]];
			blocks.push(show(doc.topic, doc.lesson));
		}
		const text = truncateBytes(`${head}\n${REFERENCE_NOTICE}\n\n${blocks.join("\n\n")}`, SEARCH_MAX_BYTES);
		return { text, returned: wholeBlocks(blocks, text) };
	};
	const { text, returned } = render(limit);
	// If both limits show every result, there is no second render.
	const sameAsOld = limit === SEARCH_LEGACY_LIMIT || ranked.length <= Math.min(limit, SEARCH_LEGACY_LIMIT);
	return { text, returned, legacyText: noLimit ? (sameAsOld ? text : render(SEARCH_LEGACY_LIMIT).text) : null };
}
