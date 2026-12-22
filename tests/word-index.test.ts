import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Lesson, type Note, type SimilarLesson, SimilarityModel, readNotesShared, serializeNote, similarLessons } from "../lessons.ts";

function referenceSimilar(notes: readonly Note[], draft: Pick<Lesson, "title" | "body">, limit = 3): SimilarLesson[] {
	const all = notes.flatMap((n) => n.lessons.map((lesson) => ({ topic: n.topic, lesson })));
	// Fresh inputs keep the reference independent of identity-based reuse.
	const model = new SimilarityModel([...all.map(({ lesson }) => ({ ...lesson })), { ...draft }]);
	const out: SimilarLesson[] = [];
	all.forEach((x, i) => {
		const score = model.similar(i, all.length);
		if (score !== undefined) out.push({ ...x, score });
	});
	return out.sort((p, q) => q.score - p.score).slice(0, limit);
}

function noteOf(topic: string, lessons: Lesson[]): Note {
	const note = { topic, description: "Words", frontExtra: [], intro: "", lessons };
	if (lessons.every(Object.isFrozen)) {
		Object.freeze(note.lessons);
		Object.freeze(note.frontExtra);
		Object.freeze(note);
	}
	return note;
}

test("similarLessons agrees exactly with a fresh model as the corpus changes", () => {
	let seed = 0x1032af94;
	const pick = (n: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor((seed / 2 ** 32) * n);
	};
	const vocabulary = ["renderer", "pipeline", "layout", "worker", "cache", "canvas", "변경한", "설정에서", "속도를", "높인다", "linux", "darwin"];
	const words = (n: number) => Array.from({ length: n }, () => vocabulary[pick(vocabulary.length)]).join(" ");
	const lesson = (): Lesson => ({ title: words(1 + pick(3)), meta: "", body: words(pick(14)) });
	const vaults = ["first", "second"].map((name) => ({
		name,
		stable: Array.from({ length: 14 }, (): Lesson => Object.freeze(lesson())),
		mutable: lesson(),
		mixed: Array.from({ length: 7 }, () => lesson()),
	}));
	const limits = [undefined, 1, 12, 0, -1];
	let active = 0;
	let reversed = false;
	for (let round = 0; round < 60; round++) {
		const operation = round % 10;
		if (operation === 6) active = 1 - active;
		const { name, stable, mutable, mixed } = vaults[active];
		let match: Lesson | undefined;
		switch (operation) {
			case 0:
				match = Object.freeze(lesson());
				stable.push(match);
				break;
			case 1: {
				const i = pick(stable.length);
				match = Object.freeze({ ...stable[i], body: words(4 + pick(8)) });
				stable[i] = match;
				break;
			}
			case 2:
				stable.splice(pick(stable.length), 1);
				break;
			case 3:
				stable.reverse();
				reversed = !reversed;
				break;
			case 6:
				match = mutable;
				break;
			case 7:
				mutable.body = `${words(3 + pick(12))} change${round}`;
				match = mutable;
				break;
			case 8:
				match = stable[pick(stable.length)];
				mixed[pick(mixed.length)] = match;
				break;
		}
		const notes = operation === 9 ? [] : [noteOf(`${name}-stable`, [...stable]), noteOf(`${name}-mixed`, [mutable, ...mixed])];
		if (reversed) notes.reverse();
		const source = match ?? stable[pick(stable.length)];
		const draft = {
			title: source.title,
			body: match ? match.body : pick(3) === 0 ? words(pick(9)) : `${source.body.split(" ").reverse().join(" ")} ${words(pick(4))}`,
		};
		const limit = match ? 12 : limits[pick(limits.length)];
		expect(similarLessons(notes, draft, limit)).toEqual(referenceSimilar(notes, draft, limit));
	}
});

test("readNotesShared reuses note and lesson identities for an unchanged file", () => {
	const parent = path.resolve(import.meta.dir, "..", ".test-tmp");
	fs.mkdirSync(parent, { recursive: true });
	const dir = fs.mkdtempSync(path.join(parent, "word-index-"));
	try {
		const topics = path.join(dir, "topics");
		fs.mkdirSync(topics);
		const file = path.join(topics, "search.md");
		fs.writeFileSync(file, serializeNote(noteOf("search", [{ title: "Search", meta: "", body: "Find shared words" }])));
		const settled = Date.now() + 2200;
		const clock = spyOn(Date, "now").mockReturnValue(settled);
		try {
			const [first] = readNotesShared(dir);
			const [second] = readNotesShared(dir);
			expect(second).toBe(first);
			expect(second.lessons[0]).toBe(first.lessons[0]);
		} finally {
			clock.mockRestore();
			fs.rmSync(file);
			readNotesShared(dir);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
