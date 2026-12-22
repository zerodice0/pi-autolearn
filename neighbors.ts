/**
 * Closest lessons by embedding vector: which two lessons are each other's nearest, computed exactly, and
 * the table of nearest partners kept in memory and on disk so a later audit compares only changed vectors.
 */
import { hash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";

/**
 * Cosine at which two lessons that are each other's closest lesson count as similar. Measured on two
 * vaults (1,041 and 624 lessons): related lessons of one topic often reach 0.86-0.9, lessons merged away
 * by hand were 0.82-0.99 from their partner, and the closest partner by cosine was the merged one for
 * 43 of 47. At 0.88 with the closest-pair condition about 35 pairs per vault were found, including
 * same-rule pairs that share few words, and none of the pairs a tidy had flagged by words and kept.
 */
export const MEANING_PAIR_COS = 0.88;

type MeaningPair = { i: number; j: number; cos: number };

/** What `closestPairs` keeps between calls: a hash of each unit vector and its closest partner. */
export class NeighborCache {
	/** @internal */ state?: { dim: number; rows: string[]; bestJ: Int32Array; bestCos: Float64Array };
	/** @internal */ dirty = false;
}

/** The table saved in `file`, or an empty one when it is missing or malformed (everything is then compared again). Never throws. */
export function loadNeighbors(file: string): NeighborCache {
	const cache = new NeighborCache();
	try {
		if (!fs.constants.O_NOFOLLOW && !fs.lstatSync(file).isFile()) return cache;
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		let raw: unknown;
		try {
			const st = fs.fstatSync(fd);
			if (!st.isFile() || st.nlink !== 1) return cache;
			raw = JSON.parse(fs.readFileSync(fd, "utf8"));
		} finally {
			fs.closeSync(fd);
		}
		if (!raw || typeof raw !== "object") return cache;
		const { version, dim, rows, bestJ, bestCos } = raw as Record<string, unknown>;
		if (version !== 1 || typeof dim !== "number" || !Number.isInteger(dim) || dim <= 0 ||
			!Array.isArray(rows) || !Array.isArray(bestJ) || !Array.isArray(bestCos) || rows.length !== bestJ.length || rows.length !== bestCos.length) return cache;
		const js = new Int32Array(rows.length);
		const cos = new Float64Array(rows.length);
		for (let i = 0; i < rows.length; i++) {
			const j = bestJ[i];
			if (typeof rows[i] !== "string" || !Number.isInteger(j) || j < -1 || j >= rows.length || j === i ||
				(j >= 0 && !Number.isFinite(bestCos[i]))) return cache;
			js[i] = j;
			cos[i] = j < 0 ? -Infinity : bestCos[i];
		}
		cache.state = { dim, rows, bestJ: js, bestCos: cos };
	} catch {}
	return cache;
}

/** Save the table if it changed since it was loaded or saved. It holds no lesson text. Never throws: no answer depends on the file. */
export function saveNeighbors(file: string, cache: NeighborCache): void {
	const state = cache.state;
	if (!cache.dirty || !state?.dim) return;
	let tmp: string | undefined;
	try {
		const st = fs.lstatSync(file, { throwIfNoEntry: false });
		if (st && (!st.isFile() || st.nlink !== 1)) return;
		const name = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
		const fd = fs.openSync(name, "wx", 0o600);
		tmp = name;
		try {
			const { dim, rows, bestJ, bestCos } = state;
			fs.writeFileSync(fd, JSON.stringify({ version: 1, dim, rows, bestJ: Array.from(bestJ), bestCos: Array.from(bestCos) }));
		} finally {
			fs.closeSync(fd);
		}
		// The last rename wins; row hashes validate either table, so no lock is needed.
		fs.renameSync(tmp, file);
		cache.dirty = false;
	} catch {
		if (tmp) {
			try { fs.unlinkSync(tmp); } catch {}
		}
	}
}

/**
 * Dot product of two rows of `u`, summed in index order. Every comparison in this file sums in this
 * order (the tiled kernel below too, one chain per pair), so a pair has one value however it was reached.
 */
function rowDot(u: Float32Array, a: number, b: number, d: number): number {
	let s = 0;
	for (let k = 0; k < d; k++) s += u[a + k] * u[b + k];
	return s;
}

/** The four dot products of rows `a0`, `a1` with rows `b0`, `b1`: each is `rowDot` of its pair, with the row loads shared. */
function dot2x2(u: Float32Array, a0: number, a1: number, b0: number, b1: number, d: number, out: Float64Array): void {
	let s00 = 0, s01 = 0, s10 = 0, s11 = 0;
	for (let k = 0; k < d; k++) {
		const x0 = u[a0 + k], x1 = u[a1 + k], y0 = u[b0 + k], y1 = u[b1 + k];
		s00 += x0 * y0;
		s01 += x0 * y1;
		s10 += x1 * y0;
		s11 += x1 * y1;
	}
	out[0] = s00;
	out[1] = s01;
	out[2] = s10;
	out[3] = s11;
}

/**
 * The closest other vector of each vector: the highest cosine, the lowest index when several are equal.
 * Yields now and then so a caller can give the event loop a turn. With a `cache` from an earlier call, only
 * vectors that are new since then are compared with all the others (and the few whose closest vector went away).
 */
function* closestSteps(vectors: ArrayLike<number>[], cache?: NeighborCache): Generator<void, { bestJ: Int32Array; bestCos: Float64Array }, void> {
	const n = vectors.length;
	const d = vectors[0]?.length ?? 0;
	if (!n || vectors.some((v) => v.length !== d)) {
		const bestJ = new Int32Array(n).fill(-1);
		const bestCos = new Float64Array(n).fill(-Infinity);
		if (!n) return { bestJ, bestCos };
		// Vectors of unequal length are compared over the shorter one's length.
		const unit = vectors.map((v) => {
			let s = 0;
			for (let k = 0; k < v.length; k++) s += v[k] * v[k];
			const norm = Math.sqrt(s) || 1;
			return Float32Array.from(v, (x) => x / norm);
		});
		for (let i = 0; i < n; i++) {
			for (let j = i + 1; j < n; j++) {
				const a = unit[i];
				const b = unit[j];
				const len = Math.min(a.length, b.length);
				let dot = 0;
				for (let k = 0; k < len; k++) dot += a[k] * b[k];
				if (dot > bestCos[i]) (bestJ[i] = j), (bestCos[i] = dot);
				if (dot > bestCos[j]) (bestJ[j] = i), (bestCos[j] = dot);
			}
			yield;
		}
		if (cache) cache.state = undefined;
		return { bestJ, bestCos };
	}
	const unit = new Float32Array(n * d);
	for (let i = 0; i < n; i++) {
		const v = vectors[i];
		let s = 0;
		for (let k = 0; k < d; k++) s += v[k] * v[k];
		const norm = Math.sqrt(s) || 1;
		for (let k = 0; k < d; k++) unit[i * d + k] = v[k] / norm;
		if (i % 256 === 255) yield;
	}
	const prev = cache?.state;
	let rows: string[] | undefined;
	if (cache) {
		const bytes = new Uint8Array(unit.buffer);
		const width = d * Float32Array.BYTES_PER_ELEMENT;
		const sameSize = prev?.dim === d && prev.rows.length === n ? prev : undefined;
		if (!sameSize) rows = [];
		for (let i = 0; i < n; i++) {
			const row = hash("sha256", bytes.subarray(i * width, (i + 1) * width), "base64").slice(0, 22);
			if (!rows && sameSize && row !== sameSize.rows[i]) rows = sameSize.rows.slice(0, i);
			rows?.push(row);
			if (i % 512 === 511) yield;
		}
		if (sameSize && !rows) return sameSize;
	}
	const bestJ = new Int32Array(n).fill(-1);
	const bestCos = new Float64Array(n).fill(-Infinity);
	const full = function* (): Generator<void, void, void> {
		const consider = (i: number, j: number, dot: number) => {
			if (dot > bestCos[i] || (dot === bestCos[i] && j < bestJ[i])) (bestJ[i] = j), (bestCos[i] = dot);
			if (dot > bestCos[j] || (dot === bestCos[j] && i < bestJ[j])) (bestJ[j] = i), (bestCos[j] = dot);
		};
		// Tiles of rows, so the rows of a tile stay in the processor's cache while the other tile passes by.
		const T = 32;
		const out = new Float64Array(4);
		for (let i0 = 0; i0 < n; i0 += T) {
			const i1 = Math.min(i0 + T, n);
			for (let j0 = i0; j0 < n; j0 += T) {
				const j1 = Math.min(j0 + T, n);
				if (j0 === i0) {
					for (let i = i0; i < i1; i++) for (let j = i + 1; j < j1; j++) consider(i, j, rowDot(unit, i * d, j * d, d));
				} else {
					let i = i0;
					for (; i + 1 < i1; i += 2) {
						let j = j0;
						for (; j + 1 < j1; j += 2) {
							dot2x2(unit, i * d, (i + 1) * d, j * d, (j + 1) * d, d, out);
							consider(i, j, out[0]);
							consider(i, j + 1, out[1]);
							consider(i + 1, j, out[2]);
							consider(i + 1, j + 1, out[3]);
						}
						for (; j < j1; j++) {
							consider(i, j, rowDot(unit, i * d, j * d, d));
							consider(i + 1, j, rowDot(unit, (i + 1) * d, j * d, d));
						}
					}
					for (; i < i1; i++) for (let j = j0; j < j1; j++) consider(i, j, rowDot(unit, i * d, j * d, d));
				}
				yield;
			}
		}
	};
	// A move can change which equal cosine wins, so only reuse rows that stayed in order.
	let match: Int32Array | undefined;
	if (rows && prev && prev.dim === d && prev.rows.length) {
		const old = new Map<string, number[]>();
		for (let i = prev.rows.length - 1; i >= 0; i--) {
			const row = prev.rows[i];
			const q = old.get(row);
			if (q) q.push(i);
			else old.set(row, [i]);
		}
		const m = new Int32Array(n).fill(-1);
		let last = -1;
		let changed = 0;
		let ordered = true;
		for (let r = 0; r < n; r++) {
			const o = old.get(rows[r])?.pop();
			if (o === undefined) changed++;
			else {
				m[r] = o;
				if (o < last) ordered = false;
				last = o;
			}
		}
		if (ordered && changed <= n / 4) match = m;
	}
	if (!match || !prev) yield* full();
	else {
		const fresh = new Int32Array(prev.rows.length).fill(-1);
		const isNew: number[] = [];
		const dirty: number[] = [];
		for (let r = 0; r < n; r++) if (match[r] >= 0) fresh[match[r]] = r;
		for (let r = 0; r < n; r++) {
			if (match[r] < 0) isNew.push(r);
			else {
				const pj = prev.bestJ[match[r]];
				if (pj < 0) continue;
				if (fresh[pj] >= 0) (bestJ[r] = fresh[pj]), (bestCos[r] = prev.bestCos[match[r]]);
				else dirty.push(r);
			}
		}
		const redo = new Uint8Array(n);
		for (const r of isNew) redo[r] = 1;
		for (const r of dirty) redo[r] = 1;
		for (const k of isNew) {
			for (let i = 0; i < n; i++) {
				if (i === k) continue;
				const dot = rowDot(unit, k * d, i * d, d);
				if (dot > bestCos[k]) (bestJ[k] = i), (bestCos[k] = dot);
				// A row that is not recomputed below takes the new vector if it is closer (or as close, with the lower index).
				if (!redo[i] && (dot > bestCos[i] || (dot === bestCos[i] && k < bestJ[i]))) (bestJ[i] = k), (bestCos[i] = dot);
			}
			yield;
		}
		for (const r of dirty) {
			for (let i = 0; i < n; i++) {
				if (i === r) continue;
				const dot = rowDot(unit, r * d, i * d, d);
				if (dot > bestCos[r]) (bestJ[r] = i), (bestCos[r] = dot);
			}
			yield;
		}
	}
	if (cache && rows) {
		cache.state = { dim: d, rows, bestJ, bestCos };
		cache.dirty = true;
	}
	return { bestJ, bestCos };
}

export function* closestPairSteps(vectors: ArrayLike<number>[], min: number, cache?: NeighborCache): Generator<void, MeaningPair[], void> {
	const { bestJ, bestCos } = yield* closestSteps(vectors, cache);
	const out: MeaningPair[] = [];
	for (let i = 0; i < vectors.length; i++) {
		const j = bestJ[i];
		if (j > i && bestJ[j] === i && bestCos[i] >= min) out.push({ i, j, cos: bestCos[i] });
	}
	return out;
}

/** Run a generator to its end. */
export function finish<T>(g: Generator<void, T, void>): T {
	for (;;) {
		const r = g.next();
		if (r.done) return r.value;
	}
}

/** Run a generator to its end, giving the event loop a turn whenever it has worked for `sliceMs`. */
export async function finishInSlices<T>(g: Generator<void, T, void>, sliceMs: number): Promise<T> {
	let since = performance.now();
	for (;;) {
		const r = g.next();
		if (r.done) return r.value;
		if (performance.now() - since >= sliceMs) {
			await setImmediate();
			since = performance.now();
		}
	}
}

/** The most one stretch of similarity work may run before the event loop gets a turn. */
export const AUDIT_SLICE_MS = 8;

/** Pairs (i < j) whose lessons are each other's closest by cosine, at or above `min`. */
export function closestPairs(vectors: ArrayLike<number>[], min = MEANING_PAIR_COS, cache?: NeighborCache): MeaningPair[] {
	return finish(closestPairSteps(vectors, min, cache));
}

/** `closestPairs` that gives the event loop a turn every few milliseconds instead of holding it for the whole comparison. */
export function closestPairsAsync(vectors: ArrayLike<number>[], min = MEANING_PAIR_COS, cache?: NeighborCache, sliceMs = AUDIT_SLICE_MS): Promise<MeaningPair[]> {
	return finishInSlices(closestPairSteps(vectors, min, cache), sliceMs);
}
