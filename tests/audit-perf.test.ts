// Audit and read speed-ups keep the old answers: word pairs by index, closest vectors by tiles and by
// reuse after an edit, time-sliced audits, the parse cache of notes and the decoded vector cache.
import { test, expect, beforeAll, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	NOTE_WARN_BYTES, SIMILAR_SCORE, SIMILAR_WEAK_SCORE, SimilarityModel, WordPairCache, auditLessons, auditLessonsAsync,
	findingKey, noteCacheBytesHeld, parseNote, readNotes, serializeNote, type Lesson, type Note,
} from "../lessons.ts";
import { NeighborCache, closestPairs, closestPairsAsync, loadNeighbors, saveNeighbors } from "../neighbors.ts";
import { readVectorCache, writeVectors } from "../semantic.ts";

const repo = path.resolve(import.meta.dir, "..");
let suite: string;
const saved = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => {
	fs.mkdirSync(path.join(repo, ".test-tmp"), { recursive: true });
	suite = fs.mkdtempSync(path.join(repo, ".test-tmp", "audit-perf-"));
	process.env.PI_CODING_AGENT_DIR = path.join(suite, "agent");
});
afterAll(() => {
	if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved;
	fs.rmSync(suite, { recursive: true, force: true });
});

function rng(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The comparison as it was before the speed-ups: every pair, a sequential sum, the lowest index wins a tie. */
function referencePairs(vectors: ArrayLike<number>[], min = 0.88) {
	const unit = vectors.map((v) => {
		let s = 0;
		for (let k = 0; k < v.length; k++) s += v[k] * v[k];
		const n = Math.sqrt(s) || 1;
		return Float32Array.from(v, (x) => x / n);
	});
	const best = unit.map(() => ({ j: -1, cos: -Infinity }));
	for (let i = 0; i < unit.length; i++)
		for (let j = i + 1; j < unit.length; j++) {
			const a = unit[i], b = unit[j];
			const len = Math.min(a.length, b.length);
			let dot = 0;
			for (let k = 0; k < len; k++) dot += a[k] * b[k];
			if (dot > best[i].cos) best[i] = { j, cos: dot };
			if (dot > best[j].cos) best[j] = { j: i, cos: dot };
		}
	const out: { i: number; j: number; cos: number }[] = [];
	for (let i = 0; i < unit.length; i++) {
		const { j, cos } = best[i];
		if (j > i && best[j].j === i && cos >= min) out.push({ i, j, cos });
	}
	return out;
}

/** Clusters of near-identical vectors, so pairs, ties and exact duplicates all occur. */
function vectorSet(n: number, dim: number, seed: number): Float32Array[] {
	const r = rng(seed);
	const rand = () => Float32Array.from({ length: dim }, () => r() * 2 - 1);
	const out: Float32Array[] = [];
	while (out.length < n) {
		const base = rand();
		const size = 1 + Math.floor(r() * 3);
		for (let k = 0; k < size && out.length < n; k++) out.push(k === 0 ? base : r() < 0.3 ? Float32Array.from(base) : Float32Array.from(base, (x) => x + (r() - 0.5) * 0.2));
	}
	return out;
}

test("closestPairs: tiles give the same pairs and cosines as the plain pairwise comparison", () => {
	for (const [n, dim] of [[1, 8], [2, 8], [33, 16], [70, 24], [97, 7]] as const) {
		const v = vectorSet(n, dim, n * 31 + dim);
		expect(closestPairs(v, 0.5)).toEqual(referencePairs(v, 0.5));
		expect(closestPairs(v, -1)).toEqual(referencePairs(v, -1));
	}
	// Vectors of unequal length are compared over the shorter one.
	const mixed = [[1, 0, 0, 5], [1, 0.1, 0], [0, 1, 0], [0.9, 0.1, 0, 0, 7]];
	expect(closestPairs(mixed, 0)).toEqual(referencePairs(mixed, 0));
	expect(closestPairs([])).toEqual([]);
});

test("closestPairs with a NeighborCache: after edits, deletes, adds and moves the pairs equal a fresh comparison", () => {
	const r = rng(7);
	const dim = 16;
	let vecs = vectorSet(120, dim, 99);
	const cache = new NeighborCache();
	const check = () => {
		expect(closestPairs(vecs, 0.5, cache)).toEqual(referencePairs(vecs, 0.5));
		// A second call without change reuses everything and says the same.
		expect(closestPairs(vecs, 0.5, cache)).toEqual(referencePairs(vecs, 0.5));
	};
	check();
	for (let round = 0; round < 40; round++) {
		const kind = round % 5;
		const at = Math.floor(r() * vecs.length);
		if (kind === 0) vecs = vecs.map((v, i) => (i === at ? Float32Array.from({ length: dim }, () => r() * 2 - 1) : v)); // replaced
		else if (kind === 1) vecs = vecs.filter((_, i) => i !== at); // deleted: the vectors that had it as closest are compared again
		else if (kind === 2) {
			// An exact copy of some vector's closest partner, placed before it: rows are matched by content, so the order changes and the comparison starts over.
			const x = cache.state!.bestJ[at];
			const pos = Math.floor(r() * (x + 1));
			vecs = [...vecs.slice(0, pos), Float32Array.from(vecs[x]), ...vecs.slice(pos)];
		}
		else if (kind === 3) vecs = [...vecs, Float32Array.from({ length: dim }, () => r() * 2 - 1)]; // appended
		else {
			// Two lessons swap places: the order changed, so everything is compared again.
			const b = (at + 1) % vecs.length;
			vecs = vecs.map((v, i) => (i === at ? vecs[b] : i === b ? vecs[at] : v));
		}
		check();
	}
	// Many changes at once also fall back to a full comparison.
	vecs = vectorSet(120, dim, 5);
	check();
});

test("closestPairs with a NeighborCache: a new vector as close as the kept closest one but with a lower index takes over", () => {
	const cache = new NeighborCache();
	closestPairs([[1, 0], [0.6, 0.8], [-1, 0.1]], 0, cache);
	const next = [[1, 0], [0.6, -0.8], [0.6, 0.8], [-1, 0.1]];
	expect(closestPairs(next, 0, cache)).toEqual(referencePairs(next, 0));
	const fresh = new NeighborCache();
	closestPairs(next, 0, fresh);
	expect(cache.state!.bestJ[0]).toBe(1);
	expect(Array.from(cache.state!.bestJ)).toEqual(Array.from(fresh.state!.bestJ));
});

test("persisted neighbors keep the same pairs and cosines across additions, edits and deletions", () => {
	const file = path.join(suite, "neighbors-roundtrip.json");
	const v = [[1, 0], [0.99, 0.1], [0, 1], [-0.1, 0.99], [-1, 0], [-0.99, 0.1]];
	const appended = [...v, [0.995, 0.01]];
	const edited = appended.map((row, i) => i === 1 ? [0.02, 1] : row);
	const deleted = edited.slice(1);
	const cache = new NeighborCache();
	closestPairs(v, -1, cache);
	saveNeighbors(file, cache);
	const stamp = new Date("2000-01-01T00:00:00Z");
	fs.utimesSync(file, stamp, stamp);
	const unchanged = loadNeighbors(file);
	expect(closestPairs(v, -1, unchanged)).toEqual(referencePairs(v, -1));
	saveNeighbors(file, unchanged);
	expect(fs.statSync(file).mtimeMs).toBe(stamp.getTime());
	for (const vectors of [appended, edited, deleted]) {
		const loaded = loadNeighbors(file);
		expect(loaded.state).toBeDefined();
		expect(closestPairs(vectors, -1, loaded)).toEqual(referencePairs(vectors, -1));
		saveNeighbors(file, loaded);
	}
	const singleton = new NeighborCache();
	closestPairs([v[0]], -1, singleton);
	saveNeighbors(file, singleton);
	expect(loadNeighbors(file).state!.bestCos[0]).toBe(-Infinity);
});

test("unusable neighbor files do not affect the result of a fresh comparison", () => {
	const file = path.join(suite, "neighbors-invalid.json");
	const v = vectorSet(44, 9, 27);
	const want = referencePairs(v, -1);
	const cache = new NeighborCache();
	closestPairs(v, -1, cache);
	saveNeighbors(file, cache);
	const data = fs.readFileSync(file, "utf8");
	const valid = JSON.parse(data);
	for (const broken of [
		data.slice(0, -1),
		JSON.stringify({ ...valid, rows: valid.rows.slice(1) }),
		JSON.stringify({ ...valid, bestJ: [v.length, ...valid.bestJ.slice(1)] }),
	]) {
		fs.writeFileSync(file, broken);
		const loaded = loadNeighbors(file);
		expect(loaded.state).toBeUndefined();
		expect(closestPairs(v, -1, loaded)).toEqual(want);
	}
	// Individually valid entries for another dimension must never be used.
	fs.writeFileSync(file, JSON.stringify({ ...valid, dim: valid.dim + 1, bestJ: v.map(() => -1), bestCos: v.map(() => null) }));
	expect(closestPairs(v, -1, loadNeighbors(file))).toEqual(want);
});

test("closestPairsAsync answers like closestPairs and lets other callbacks run meanwhile", async () => {
	const v = vectorSet(150, 32, 3);
	let turns = 0;
	let stop = false;
	const spin = () => {
		turns++;
		if (!stop) setImmediate(spin);
	};
	setImmediate(spin);
	const got = await closestPairsAsync(v, 0.5, undefined, 0);
	stop = true;
	expect(got).toEqual(referencePairs(v, 0.5));
	expect(turns).toBeGreaterThan(5);
});

const words = Array.from({ length: 400 }, (_, i) => (i % 3 === 0 ? `단어${"가나다라마바사"[i % 7]}${"하거너더러"[i % 5]}` : `word${i.toString(36)}x`));
function lessons(n: number, seed: number): Lesson[] {
	const r = rng(seed);
	const zipf = () => words[Math.floor(words.length * r() ** 2.2)];
	const out: Lesson[] = [];
	for (let i = 0; i < n; i++) {
		if (i > 5 && r() < 0.15) {
			const src = out[Math.floor(r() * out.length)];
			const w = src.body.split(" ");
			w[Math.floor(r() * w.length)] = zipf();
			out.push({ title: `${src.title} 보강`, meta: "2026-01-02 · p · h", body: w.join(" ") });
		} else out.push({ title: `${Array.from({ length: 3 }, zipf).join(" ")} ${i}`, meta: "2026-01-02 · p · h", body: Array.from({ length: 20 + Math.floor(r() * 30) }, zipf).join(" ") });
	}
	return out;
}
const noteOf = (topic: string, ls: Lesson[]): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons: ls });

test("SimilarityModel.scoredPairs: the pairs and scores of the pairwise loop, for every floor", () => {
	const model = new SimilarityModel(lessons(160, 11));
	for (const floor of [SIMILAR_WEAK_SCORE, SIMILAR_SCORE, 0.25, 0.5, 0.9, 0]) {
		const want: { i: number; j: number; score: number }[] = [];
		for (let i = 0; i < 160; i++)
			for (let j = i + 1; j < 160; j++) {
				const score = model.score(i, j);
				if (score >= floor) want.push({ i, j, score });
			}
		const g = model.scoredPairs(floor);
		let r = g.next();
		while (!r.done) r = g.next();
		expect(r.value).toEqual(want);
	}
});

test("auditLessons: same findings as the pairwise word loop, with and without a shared WordPairCache, and async", async () => {
	const all = lessons(180, 21);
	const notes = [noteOf("a", all.slice(0, 60)), noteOf("b", all.slice(60, 120)), noteOf("project-c/x", all.slice(120))];
	const flat = notes.flatMap((n) => n.lessons);
	const vectors = vectorSet(flat.length, 12, 4);
	for (const score of [undefined, 0.25, 0.4]) {
		// What the loop over all pairs reports as similar.
		const model = new SimilarityModel(flat);
		const pairs: [number, number][] = [];
		for (let i = 0; i < flat.length; i++) for (let j = i + 1; j < flat.length; j++) if (model.similar(i, j, score) !== undefined) pairs.push([i, j]);
		const found = auditLessons(notes, new Date(2026, 5, 1), { maxPairs: 100000, score }).filter((f) => f.kind === "similar");
		const titleOf = (k: number) => flat[k].title;
		expect(found.map((f) => (f.kind === "similar" ? [f.a.title, f.b.title].sort() : [])).sort()).toEqual(pairs.map(([i, j]) => [titleOf(i), titleOf(j)].sort()).sort());
		const base = auditLessons(notes, new Date(2026, 5, 1), { maxPairs: 7, score, vectors });
		const words = new WordPairCache();
		const cached = [auditLessons(notes, new Date(2026, 5, 1), { maxPairs: 7, score, vectors, words }), auditLessons(notes, new Date(2026, 5, 1), { maxPairs: 7, score, vectors, words })];
		expect(cached[0]).toEqual(base);
		expect(cached[1]).toEqual(base);
		expect(await auditLessonsAsync(notes, new Date(2026, 5, 1), { maxPairs: 7, score, vectors, neighbors: new NeighborCache() }, 0)).toEqual(base);
	}
	// A cache filled for other lessons is not reused (an edit changes the idf weights, so the scores).
	const words = new WordPairCache();
	auditLessons(notes, new Date(2026, 5, 1), { words });
	const edited = notes.map((n, i) => (i === 0 ? noteOf(n.topic, [{ ...n.lessons[0], body: `${n.lessons[0].body} ${words_[0]}` }, ...n.lessons.slice(1)]) : n));
	expect(auditLessons(edited, new Date(2026, 5, 1), { words })).toEqual(auditLessons(edited, new Date(2026, 5, 1)));
	// A cache built at a stricter floor does not serve a laxer score.
	const strict = new WordPairCache();
	auditLessons(notes, new Date(2026, 5, 1), { score: 0.9, words: strict });
	expect(auditLessons(notes, new Date(2026, 5, 1), { words: strict })).toEqual(auditLessons(notes, new Date(2026, 5, 1)));
});
const words_ = ["zzzedit"];

test("auditLessons: frozen word candidates stay exact across a sequence of edits and depths", () => {
	const random = rng(98123);
	const pick = (n: number) => Math.floor(random() * n);
	const frozenNote = (topic: string, ls: Lesson[]): Note => {
		const note = noteOf(topic, ls);
		Object.freeze(note.frontExtra);
		Object.freeze(note.lessons);
		return Object.freeze(note);
	};
	const corpus = (seed: number) => {
		const ls = lessons(100, seed).map((lesson) => Object.freeze(lesson));
		return Array.from({ length: 10 }, (_, i) => frozenNote(`topic-${i}`, ls.slice(i * 10, i * 10 + 10)));
	};
	let notes = corpus(91);
	const cache = new WordPairCache();
	const now = new Date(2026, 5, 1);
	let reviewed = new Set<string>();
	for (let step = 0; step < 300; step++) {
		const at = pick(notes.length);
		const from = notes[at];
		const copy = from.lessons.slice();
		const i = pick(copy.length);
		const other = (at + 1 + pick(notes.length - 1)) % notes.length;
		const word = words[pick(words.length)];
		switch (step % 12) {
			case 0:
				copy.push(Object.freeze({ title: `${word} ${step}`, meta: "", body: `${copy[i]?.body ?? ""} ${word}` }));
				break;
			case 1:
			case 2:
			case 7:
			case 10:
				if (copy[i]) copy[i] = Object.freeze({ ...copy[i], body: step % 2 ? `${copy[i].body} ${word}` : copy[i].body.replace(/\S+/, word) });
				break;
			case 3:
				copy.splice(i, 1);
				break;
			case 4:
				if (copy[i]) notes[other] = frozenNote(notes[other].topic, [...notes[other].lessons, ...copy.splice(i, 1)]);
				break;
			case 5:
				copy.reverse();
				break;
			case 6:
				notes.reverse();
				expect(auditLessons(notes, now, { words: cache })).toEqual(auditLessons(notes, now));
				notes.reverse();
				break;
			case 8:
				if (copy[i]) copy.push(copy[i]); // A second occurrence counts again toward df.
				break;
			case 9:
				notes = corpus(pick(10_000)); // Another vault, or a bulk rewrite.
				break;
			case 11:
				// An on-disk edit reparses all the lesson objects, not just the changed one.
				for (let j = 0; j < copy.length; j++) copy[j] = Object.freeze({ ...copy[j], meta: j === i ? "2026-05-31" : copy[j].meta });
				break;
		}
		if (notes[at] === from) notes[at] = frozenNote(from.topic, copy);
		const score = step % 7 === 0 ? 0.25 : step % 17 === 0 ? 0.18 : undefined;
		const opts = step % 3 === 0 ? { maxPairs: 10_000, score, meaningPairs: [{ i: 1, j: 2, cos: 0.9 }] } :
			step % 5 === 0 ? { maxPairs: 1, score, reviewed } : { score };
		const expected = auditLessons(notes, now, opts);
		expect(auditLessons(notes, now, { ...opts, words: cache })).toEqual(expected);
		reviewed = new Set(expected.filter((finding) => finding.kind === "similar").slice(0, 4).map(findingKey));
	}
});

test("auditLessons: a shared word cache never remembers mutable content", () => {
	const a = { title: "apple banana", body: "orange lemon", meta: "" };
	const b = Object.freeze({ ...a });
	const note = noteOf("fruit", [a, b]);
	Object.freeze(note.lessons);
	Object.freeze(note.frontExtra);
	Object.freeze(note);
	const words = new WordPairCache();
	const now = new Date(2026, 5, 1);
	expect(auditLessons([note], now, { words })).toEqual(auditLessons([note], now));
	a.title = "kiwi mango";
	a.body = "cherry plum";
	expect(auditLessons([note], now, { words })).toEqual(auditLessons([note], now));
});

test("auditLessonsAsync keeps the event loop turning during a long audit", async () => {
	const ls = lessons(700, 5);
	const notes = [noteOf("a", ls)];
	let turns = 0;
	let stop = false;
	const spin = () => {
		turns++;
		if (!stop) setImmediate(spin);
	};
	setImmediate(spin);
	const got = await auditLessonsAsync(notes, new Date(2026, 5, 1), { vectors: vectorSet(700, 32, 8) }, 1);
	stop = true;
	expect(turns).toBeGreaterThan(5);
	expect(got).toEqual(auditLessons(notes, new Date(2026, 5, 1), { vectors: vectorSet(700, 32, 8) }));
});

test("auditLessons: big notes are still reported and the order of findings is unchanged", () => {
	const big = { title: "큰 교훈", meta: "2026-01-02 · p · h", body: "x ".repeat(NOTE_WARN_BYTES) };
	const found = auditLessons([noteOf("big", [big])], new Date(2026, 5, 1));
	expect(found.map((f) => f.kind)).toEqual(["big", "small"]);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("readNotes: the caller's copy of a cached note is its own, a changed or replaced file is read afresh", async () => {
	const dir = path.join(suite, "vault", "lessons");
	fs.mkdirSync(path.join(dir, "topics"), { recursive: true });
	const file = path.join(dir, "topics", "pi.md");
	const text = serializeNote(noteOf("pi", [{ title: "하나", meta: "2026-01-02 · p · h", body: "본문 하나" }]));
	fs.writeFileSync(file, text);
	await sleep(2200); // a note changed a moment ago is not cached yet
	const first = readNotes(dir);
	expect(first[0].lessons[0].body).toBe("본문 하나");
	expect(noteCacheBytesHeld()).toBeGreaterThan(0);
	// Editing what was returned does not reach the next reader.
	first[0].lessons[0].body = "바뀜";
	first[0].lessons.push({ title: "x", meta: "", body: "" });
	first[0].frontExtra.push("tags: x");
	const second = readNotes(dir);
	expect(second[0].lessons).toEqual([{ title: "하나", meta: "2026-01-02 · p · h", body: "본문 하나" }]);
	expect(second[0].frontExtra).toEqual([]);
	expect(second[0]).toEqual(parseNote(text, "pi"));
	// The same size, another text.
	fs.writeFileSync(file, text.replace("본문 하나", "본문 둘둘"));
	expect(readNotes(dir)[0].lessons[0].body).toBe("본문 둘둘");
	// Back to the cached text later: still right.
	await sleep(2200);
	fs.writeFileSync(file, text);
	expect(readNotes(dir)[0].lessons[0].body).toBe("본문 하나");
	await sleep(2200);
	expect(readNotes(dir)).toHaveLength(1);
	// A symlink or a hard link put in the file's place is refused, even though the path was cached.
	const outside = path.join(suite, "outside.md");
	fs.writeFileSync(outside, text.replace("본문 하나", "밖의 글"));
	fs.rmSync(file);
	fs.symlinkSync(outside, file);
	expect(readNotes(dir)).toEqual([]);
	fs.rmSync(file);
	fs.linkSync(outside, file);
	expect(readNotes(dir)).toEqual([]);
	// A removed note is gone from the next listing.
	fs.rmSync(file);
	fs.rmSync(outside);
	expect(readNotes(dir)).toEqual([]);
}, 20_000);

test("readVectorCache: a decoded file is reused until it is rewritten, a model change still drops it, the map is the caller's", async () => {
	const dir = path.join(suite, "vault2", "lessons");
	const info = { model: "m", dim: 3, docFormat: "f", queryPrompt: "" } as any;
	writeVectors(dir, info, new Map([["a", Float32Array.of(1, 2, 3)], ["b", Float32Array.of(4, 5, 6)]]));
	await sleep(2200);
	const first = readVectorCache(dir, info, true);
	expect([...first.keys()].sort()).toEqual(["a", "b"]);
	first.set("zz", Float32Array.of(0, 0, 0));
	first.delete("a");
	const again = readVectorCache(dir, info, true);
	expect([...again.keys()].sort()).toEqual(["a", "b"]);
	expect(Array.from(again.get("b")!)).toEqual([4, 5, 6]);
	// Rewritten by another session: the new content is read.
	writeVectors(dir, info, new Map([["c", Float32Array.of(7, 8, 9)]]));
	expect([...readVectorCache(dir, info, true).keys()].sort()).toEqual(["a", "b", "c"]);
	// A server with another model: nothing of the old vectors comes back, and the file goes unless read-only.
	const other = { ...info, model: "m2" };
	expect(readVectorCache(dir, other, true).size).toBe(0);
	expect(readVectorCache(dir, info, true).size).toBe(3);
	expect(readVectorCache(dir, other).size).toBe(0);
	expect(readVectorCache(dir, info, true).size).toBe(0);
}, 20_000);
