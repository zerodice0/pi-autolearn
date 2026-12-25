// Tokenizer from zerodice0/pi-session-search:lexical.ts (MIT).
const HANGUL = "\\u3131-\\u318e\\uac00-\\ud7a3";
const WORD = /[\p{L}\p{N}_]+(?:[.\-/:@#\\][\p{L}\p{N}_]+)*/gu;
const PUNCT = /[.\-/:@#\\]/;
const RUN = new RegExp(`[${HANGUL}]+|[^${HANGUL}]+`, "gu");
const IS_HANGUL = new RegExp(`^[${HANGUL}]`, "u");
const MAX_TOKEN = 80;

/** Keep identifiers whole alongside their parts, and split Hangul into overlapping syllable pairs. */
function tokenize(text: string): string[] {
	const out: string[] = [];
	const push = (t: string) => {
		if (t.length > 0 && t.length <= MAX_TOKEN) out.push(t);
	};
	for (const m of text.normalize("NFKC").toLowerCase().matchAll(WORD)) {
		const word = m[0];
		const parts = word.split(PUNCT);
		if (parts.length > 1) push(word);
		for (const part of parts) {
			for (const run of part.match(RUN) ?? []) {
				if (IS_HANGUL.test(run)) {
					if (run.length === 1) push(run);
					for (let i = 0; i + 2 <= run.length; i++) push(run.slice(i, i + 2));
					continue;
				}
				if (run.includes("_")) {
					push(run);
					for (const piece of run.split("_")) if (piece.length > 1 || /\d/.test(piece)) push(piece);
				} else if (run.length > 1 || /\d/.test(run)) push(run);
			}
		}
	}
	return out;
}

const BM25_WEIGHT = 0.5;
const TITLE_WEIGHT = 3;
const K1 = 1.2;
const B = 0.75;

type RankDocument = { readonly title: string; readonly text: string };
type DocumentTerms = { title: string; text: string; tf: Map<string, number>; length: number };
// Search documents are reused by the note cache. Unused notes and their token tables can be collected.
const memo = new WeakMap<RankDocument, DocumentTerms>();

function documentTerms(doc: RankDocument): DocumentTerms {
	const hit = memo.get(doc);
	const { title, text } = doc;
	if (hit?.title === title && hit.text === text) return hit;
	const bodyTerms = tokenize(text);
	const titleTerms = tokenize(title);
	const tf = new Map<string, number>();
	for (const term of bodyTerms) tf.set(term, (tf.get(term) ?? 0) + 1);
	for (const term of titleTerms) tf.set(term, (tf.get(term) ?? 0) + TITLE_WEIGHT);
	const entry = { title, text, tf, length: bodyTerms.length + TITLE_WEIGHT * titleTerms.length };
	memo.set(doc, entry);
	return entry;
}

/**
 * Rank the scoped documents by the evaluated min-max fusion. `text` is topic + newline + body;
 * the query and document vectors are L2-normalized, with undefined marking a missing document vector.
 * Results are input indices (ties keep input order). Unembedded documents need a word match to appear.
 */
export function rankHybridLessons(
	query: string,
	docs: readonly RankDocument[],
	queryVector: Float32Array,
	vectors: readonly (Float32Array | undefined)[],
): number[] {
	const n = docs.length;
	const queryTerms = new Set(tokenize(query));
	const word = new Float64Array(n);
	if (queryTerms.size && n) {
		const terms = docs.map(documentTerms);
		let total = 0;
		for (const t of terms) total += t.length;
		const average = total / n;
		const lengthNorm = Float64Array.from(terms, (t) => K1 * (1 - B + B * t.length / average));
		const matches = new Uint32Array(n);
		const frequencies = new Uint32Array(n);
		// Accumulate in query-token order, exactly as in the evaluation.
		for (const term of queryTerms) {
			let df = 0;
			for (let i = 0; i < n; i++) {
				const tf = terms[i].tf.get(term);
				if (!tf) continue;
				matches[df] = i;
				frequencies[df++] = tf;
			}
			if (!df) continue;
			const idf = Math.log1p((n - df + 0.5) / (df + 0.5));
			for (let j = 0; j < df; j++) {
				const i = matches[j];
				const tf = frequencies[j];
				word[i] += idf * tf * (K1 + 1) / (tf + lengthNorm[i]);
			}
		}
	}

	const meaning = new Float32Array(n);
	const ranked: number[] = [];
	let minMeaning = Infinity, maxMeaning = -Infinity;
	let minWord = Infinity, maxWord = -Infinity;
	for (let i = 0; i < n; i++) {
		const w = word[i];
		if (w < minWord) minWord = w;
		if (w > maxWord) maxWord = w;
		const vector = vectors[i];
		if (!vector) {
			if (w > 0) ranked.push(i);
			continue;
		}
		ranked.push(i);
		let dot = 0;
		for (let j = 0; j < queryVector.length; j++) dot += queryVector[j] * vector[j];
		const s = Math.fround(dot);
		meaning[i] = s;
		if (s < minMeaning) minMeaning = s;
		if (s > maxMeaning) maxMeaning = s;
	}
	const wordSpan = maxWord - minWord || 1;
	// The evaluation normalizes the semantic scores in float32 and BM25 scores in float64.
	const meaningSpan = Math.fround(maxMeaning - minMeaning) || 1;
	for (const i of ranked) {
		const w = (word[i] - minWord) / wordSpan;
		if (vectors[i]) {
			const s = Math.fround(Math.fround(meaning[i] - minMeaning) / meaningSpan);
			word[i] = Math.fround((1 - BM25_WEIGHT) * s) + BM25_WEIGHT * w;
		} else {
			word[i] = w;
		}
	}
	return ranked.sort((a, b) => word[b] - word[a]);
}
