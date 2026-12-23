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

type RowMemo = { norm?: number; hash?: string };
const ownedRows = new WeakMap<ArrayLike<number>, RowMemo>();

/** The caller owns this vector and will only share it with readers. Never register mutable inputs. */
export function registerOwnedVector(vector: Float32Array): Float32Array {
	if (!ownedRows.has(vector)) ownedRows.set(vector, {});
	return vector;
}

function rowNorm(v: ArrayLike<number>, d: number): number {
	let s = 0;
	for (let k = 0; k < d; k++) s += v[k] * v[k];
	return Math.sqrt(s) || 1;
}

function writeUnit(v: ArrayLike<number>, norm: number, out: Float32Array, at: number, d: number): void {
	for (let k = 0; k < d; k++) out[at + k] = v[k] / norm;
}

/** The same rounded components and sum as `rowDot`, without materializing the second unit row. */
function sparseDot(a: Float32Array, b: ArrayLike<number>, norm: number | undefined, d: number): number {
	let s = 0;
	if (norm === undefined) {
		for (let k = 0; k < d; k++) s += a[k] * b[k];
	} else {
		for (let k = 0; k < d; k++) s += a[k] * Math.fround(b[k] / norm);
	}
	return s;
}

/** What `closestPairs` keeps between calls: a hash of each unit vector and its closest partner. */
export class NeighborCache {
	/** @internal */ state?: { dim: number; rows: string[]; bestJ: Int32Array; bestCos: Float64Array; order?: RowMemo[] };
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

/** Sets every entry of `match` outside one longest increasing run of its nonnegative entries to -1; returns how many. */
function keepOrdered(match: Int32Array): number {
	// tails[k]: the position ending the best run of length k + 1; before[r]: the position preceding r in its run.
	const tails: number[] = [];
	const before = new Int32Array(match.length).fill(-1);
	for (let r = 0; r < match.length; r++) {
		if (match[r] < 0) continue;
		let lo = 0;
		let hi = tails.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (match[tails[mid]] < match[r]) lo = mid + 1;
			else hi = mid;
		}
		if (lo) before[r] = tails[lo - 1];
		tails[lo] = r;
	}
	let keep = tails.at(-1) ?? -1;
	let dropped = 0;
	for (let r = match.length - 1; r >= 0; r--) {
		if (r === keep) keep = before[r];
		else if (match[r] >= 0) {
			match[r] = -1;
			dropped++;
		}
	}
	return dropped;
}

/**
 * The closest other vector of each vector: the highest cosine, the lowest index when several are equal.
 * Yields now and then so a caller can give the event loop a turn. With a `cache` from an earlier call, only
 * vectors that are new since then are compared with all the others (and the few whose closest vector went away).
 */
function* closestSteps(vectors: ArrayLike<number>[], cache?: NeighborCache): Generator<void, { bestJ: Int32Array; bestCos: Float64Array }, void> {
	const n = vectors.length;
	const d = vectors[0]?.length ?? 0;
	const prev = cache?.state;
	const comparable = prev && prev.dim === d ? prev : undefined;
	const sameSize = comparable?.rows.length === n ? comparable : undefined;
	const previousOrder = sameSize?.order;
	if (previousOrder && n) {
		let i = 0;
		while (i < n && ownedRows.get(vectors[i]) === previousOrder[i]) i++;
		if (i === n) return sameSize;
	}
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
	let unit: Float32Array | undefined;
	// Keep this call's snapshot of unregistered inputs; it must not outlive the call.
	let volatileRows: (Float32Array | undefined)[] | undefined;
	let rows: string[] | undefined;
	// The memo objects identify rows without keeping the vectors (or their backing buffers) alive.
	let order: RowMemo[] | undefined;
	if (cache) {
		order = [];
		if (!comparable) unit = new Float32Array(n * d);
		if (!sameSize) rows = [];
		const width = d * Float32Array.BYTES_PER_ELEMENT;
		let scratch: Float32Array | undefined;
		for (let i = 0; i < n; i++) {
			const v = vectors[i];
			const memo = ownedRows.get(v);
			if (memo) order?.push(memo);
			else order = undefined;
			let row = memo?.hash;
			if (unit || row === undefined) {
				const norm = memo?.norm ?? rowNorm(v, d);
				const at = unit ? i * d : 0;
				const target = unit ?? (memo ? scratch ??= new Float32Array(d) : new Float32Array(d));
				writeUnit(v, norm, target, at, d);
				if (!unit && !memo) (volatileRows ??= [])[i] = target;
				if (row === undefined) {
					row = hash("sha256", new Uint8Array(target.buffer, at * Float32Array.BYTES_PER_ELEMENT, width), "base64").slice(0, 22);
					if (memo) (memo.norm = norm), (memo.hash = row);
				}
			}
			if (!rows && sameSize && row !== sameSize.rows[i]) rows = sameSize.rows.slice(0, i);
			rows?.push(row);
			if (i % 256 === 255) yield;
		}
		if (sameSize && !rows) {
			sameSize.order = order;
			return sameSize;
		}
	}
	const bestJ = new Int32Array(n).fill(-1);
	const bestCos = new Float64Array(n).fill(-Infinity);
	const full = function* (): Generator<void, void, void> {
		let matrix = unit;
		if (!matrix) {
			matrix = new Float32Array(n * d);
			for (let i = 0; i < n; i++) {
				const normalized = volatileRows?.[i];
				if (normalized) matrix.set(normalized, i * d);
				else {
					const v = vectors[i];
					writeUnit(v, ownedRows.get(v)?.norm ?? rowNorm(v, d), matrix, i * d, d);
				}
				if (i % 256 === 255) yield;
			}
		}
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
					for (let i = i0; i < i1; i++) for (let j = i + 1; j < j1; j++) consider(i, j, rowDot(matrix, i * d, j * d, d));
				} else {
					let i = i0;
					for (; i + 1 < i1; i += 2) {
						let j = j0;
						for (; j + 1 < j1; j += 2) {
							dot2x2(matrix, i * d, (i + 1) * d, j * d, (j + 1) * d, d, out);
							consider(i, j, out[0]);
							consider(i, j + 1, out[1]);
							consider(i + 1, j, out[2]);
							consider(i + 1, j + 1, out[3]);
						}
						for (; j < j1; j++) {
							consider(i, j, rowDot(matrix, i * d, j * d, d));
							consider(i + 1, j, rowDot(matrix, (i + 1) * d, j * d, d));
						}
					}
					for (; i < i1; i++) for (let j = j0; j < j1; j++) consider(i, j, rowDot(matrix, i * d, j * d, d));
				}
				yield;
			}
		}
	};
	// A move can change which equal cosine wins, so a row that moved past others counts as removed and added again.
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
		if (!ordered) changed += keepOrdered(m);
		if (changed <= n / 4) match = m;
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
		if (isNew.length || dirty.length) {
			const scratch = new Float32Array(d);
			for (const group of [isNew, dirty]) {
				for (const r of group) {
					const normalized = volatileRows?.[r];
					const v = vectors[r];
					if (!normalized) writeUnit(v, ownedRows.get(v)!.norm!, scratch, 0, d);
					const a = normalized ?? scratch;
					for (let i = 0; i < n; i++) {
						if (i === r) continue;
						const b = volatileRows?.[i];
						const w = vectors[i];
						const dot = b ? sparseDot(a, b, undefined, d) : sparseDot(a, w, ownedRows.get(w)!.norm!, d);
						if (dot > bestCos[r]) (bestJ[r] = i), (bestCos[r] = dot);
						// Kept rows consider new candidates, preferring the lower index on a tie.
						if (group === isNew && !redo[i] && (dot > bestCos[i] || (dot === bestCos[i] && r < bestJ[i]))) (bestJ[i] = r), (bestCos[i] = dot);
					}
					yield;
				}
			}
		}
	}
	if (cache && rows) {
		cache.state = { dim: d, rows, bestJ, bestCos, order };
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
