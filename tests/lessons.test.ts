import { test, expect, beforeAll, afterAll } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	DEFAULT_RULES, NOTE_WARN_BYTES, defaultVaultOf, TopicCache, auditLessons, buildPromptBlock, startTidy, finishTidy, newTidyId, reviewedKeys, discoverVaults, findingKey,
	parseConfig, parseNote, pendingFindings, prepareDirs, readTidyState, renderIndex, tidyDue, titleSimilarity,
	findingLine, stillReviewed, checkDirs, defaultSearchLimit, requestedSearchLimit, searchLessonsDetail, isExclusive, isProjectTopic, listTopics, ownTopics, planGroup, planPrefixMigration, planRename, renameTopics, projectRoot, projectTopic, readNotes, recordLesson, resolveProject, searchLessons, searchLimit, searchTopic, serializeNote,
	replacedMeta, REFERENCE_NOTICE, readTidyFile, updateTidyFile, similarLessons, lessonTokens, setProjectChoice, updateConfig, vaultChoices, rebuildIndex, updateIndex, findConflictCopies, conflictLines, conflictWarning, notesSignature,
} from "../lessons.ts";
import type { Note, RecordInput } from "../lessons.ts";
import { MEANING_PAIR_COS, closestPairs } from "../neighbors.ts";

const repo = path.resolve(import.meta.dir, "..");
const tempParent = path.join(repo, ".test-tmp");
let suiteDir: string;

beforeAll(() => {
	fs.mkdirSync(tempParent, { recursive: true });
	suiteDir = fs.mkdtempSync(path.join(repo, ".test-tmp", "lessons-"));
});

afterAll(() => {
	if (suiteDir) fs.rmSync(suiteDir, { recursive: true, force: true });
});

function mkdir(dir: string) {
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function fixture(name: string) {
	return mkdir(path.join(suiteDir, name));
}

/** A tidy run that started and succeeded: its findings (and the reviewed pairs to keep) count as reviewed. */
async function markReviewed(dirs: Awaited<ReturnType<typeof prepareDirs>>, host: string, findings: Parameters<typeof reviewedKeys>[0], now = new Date(), keep: readonly string[] = []) {
	const id = newTidyId();
	const got = await startTidy(dirs, { id, host, kind: "auto", keys: reviewedKeys(findings, keep), now });
	expect(got.ok).toBe(true);
	expect(await finishTidy(dirs, id)).toBe(true);
}

function recordEnv(name: string) {
	const vaultPath = fs.realpathSync(fixture(name));
	return { vaultPath, dir: path.join(vaultPath, "agent-lessons"), project: "alpha", host: "devbox", now: new Date(2026, 10, 25, 12) };
}

// Most tests add near-identical lessons on purpose, so they skip the similarity check; its own tests leave force out.
const add: RecordInput = {
	action: "add", topic: "git-worktree", title: "Save the workspace", body: "기존 workspace 목록을 저장한다.", description: "Worktree hygiene", force: true,
};

const specExample = [
	"---",
	"description: Herdr workspace·pane·worktree 운영과 CLI 사용에서 얻은 교훈",
	"---",
	"# herdr",
	"",
	"## worktree를 만들기 전에 기존 workspace 목록을 저장한다",
	"*2026-11-25 · my-app · laptop*",
	"",
	"- 상황: `herdr worktree create`가 저장소 기본 workspace를 암묵적으로 연다.",
	"- 교훈: 생성 전후의 workspace 목록을 비교해서 새로 열린 것만 정리한다.",
	"- 근거: 이미 열려 있던 workspace를 닫아 사용자 작업이 사라진 적이 있다.",
	"",
].join("\n");

test("note text round-trips the spec's canonical example", () => {
	const note = parseNote(specExample, "herdr");
	expect(serializeNote(note)).toBe(specExample);
	expect(note.lessons).toHaveLength(1);
	expect(parseNote(serializeNote(note), "herdr")).toEqual(note);
});

test("note round-trips intro, extra frontmatter, YAML quoting, and headings inside fences", () => {
	const text = [
		"---", 'description: "Git: 작업 순서"', "owner: team", "---", "# git", "", "공통 주의사항",
		"~~~markdown", "## 소개 코드", "~~~", "", "## 실제 교훈", "*2026-11-25 · alpha · devbox · migrated*", "",
		"````markdown", "```", "## 본문 코드", "````", "", "## 다음 교훈", "", "다음 본문", "",
	].join("\n");
	const note: Note = {
		topic: "git", description: "Git: 작업 순서", frontExtra: ["owner: team"], intro: "공통 주의사항\n~~~markdown\n## 소개 코드\n~~~",
		lessons: [
			{ title: "실제 교훈", meta: "2026-11-25 · alpha · devbox · migrated", body: "````markdown\n```\n## 본문 코드\n````" },
			{ title: "다음 교훈", meta: "", body: "다음 본문" },
		],
	};
	expect(parseNote(text, "git")).toEqual(note);
	expect(serializeNote(parseNote(text, "git"))).toBe(text);
	expect(parseNote(serializeNote(note), "git")).toEqual(note);
});

test("record: description is required only for new topics; duplicate errors show the original lesson", async () => {
	const env = recordEnv("add");
	await expect(recordLesson(env, { ...add, description: undefined })).rejects.toThrow(/description.*required/);
	expect(readNotes(env.dir)).toEqual([]);
	const result = await recordLesson(env, add);
	expect(result.path).toBe(path.join(env.dir, "topics", "git-worktree.md"));
	await expect(recordLesson(env, {
		...add, description: undefined, title: "SAVE THE WORKSPACE", body: "다른 본문",
	})).rejects.toThrow(/### git-worktree › Save the workspace\n\*2026-11-25 · alpha · devbox\*\n+기존 workspace 목록을 저장한다\./);
	await recordLesson(env, { ...add, description: undefined, title: "Another lesson" });
	expect(readNotes(env.dir)[0]).toMatchObject({
		description: add.description,
		lessons: [
			{ title: add.title, meta: "2026-11-25 · alpha · devbox", body: add.body },
			{ title: "Another lesson" },
		],
	});
});

test("record: replace updates body and date keeping project and host, delete removes the lesson, and AUTOLEARN.md is regenerated", async () => {
	const env = recordEnv("replace-delete");
	const index = path.join(env.dir, "AUTOLEARN.md");
	await recordLesson(env, add);
	expect(fs.readFileSync(index, "utf8")).toContain("| [git-worktree](topics/git-worktree.md) | 1 | 2026-11-25 | Worktree hygiene |");
	expect(fs.readFileSync(index, "utf8")).toContain(`› [${add.title}](topics/git-worktree.md#Save%20the%20workspace)`);
	fs.writeFileSync(index, "stale index");
	await recordLesson({ ...env, now: new Date(2027, 0, 2, 12), project: "beta", host: "remote" }, {
		action: "replace", topic: add.topic, title: add.title.toUpperCase(), body: "바뀐 본문", description: "Updated summary",
	});
	// The lesson keeps the project and host where it was first learned; only the date moves.
	expect(readNotes(env.dir)[0].lessons).toEqual([{ title: add.title, meta: "2027-01-02 · alpha · devbox", body: "바뀐 본문" }]);
	// The text that the replace overwrote is kept in the archive, marked 고침, apart from deletions (지움).
	const archivePath = path.join(env.dir, "archive", "git-worktree.md");
	expect(fs.readFileSync(archivePath, "utf8")).toContain(`## ${add.title}\n*2026-11-25 · alpha · devbox · 고침 2027-01-02*\n\n${add.body}\n`);
	expect(fs.readFileSync(archivePath, "utf8")).not.toContain("지움");
	const updatedIndex = fs.readFileSync(index, "utf8");
	expect(updatedIndex).toContain("Updated summary");
	expect(updatedIndex).not.toContain("stale index");
	const deleted = await recordLesson(env, { action: "delete", topic: add.topic, title: add.title });
	// The emptied topic is removed; the lesson survives in archive/.
	expect(readNotes(env.dir)).toEqual([]);
	expect(fs.existsSync(path.join(env.dir, "topics", "git-worktree.md"))).toBe(false);
	const archive = path.join(env.dir, "archive", "git-worktree.md");
	expect(deleted.message).toContain(archive);
	const archiveText = fs.readFileSync(archive, "utf8");
	expect(archiveText).toContain(`## ${add.title}\n*2027-01-02 · alpha · devbox · 지움 2026-11-25*\n\n바뀐 본문`);
	// Both versions are there: the one before the replace and the deleted one.
	expect(archiveText).toContain(`${add.body}`);
	expect(archiveText.match(/^## /gm)).toHaveLength(2);
	const finalIndex = fs.readFileSync(index, "utf8");
	expect(finalIndex).toContain("아직 기록된 교훈이 없다.");
	expect(finalIndex).not.toContain(add.title);
});

test("record: replace and delete reject missing titles", async () => {
	const env = recordEnv("missing-title");
	await recordLesson(env, add);
	for (const action of ["replace", "delete"] as const) {
		await expect(recordLesson(env, { ...add, action, title: "Missing" })).rejects.toThrow(/No lesson titled "Missing".*\n- Save the workspace/);
	}
	expect(readNotes(env.dir)[0].lessons).toHaveLength(1);
});

test("record: add refuses a lesson similar to one in any topic and lists it, unless force is given", async () => {
	const env = recordEnv("similar-add");
	const shared = {
		action: "add", topic: "mutagen", description: "Mutagen 동기화",
		title: "Mutagen 세션은 저장소마다 하나만 둔다",
		body: "mutagen sync list로 세션을 확인하고, 같은 저장소의 alpha·beta 세션이 둘이면 하나를 terminate한다. 둘이면 파일이 번갈아 덮인다.",
	} as const;
	await recordLesson(env, shared);
	await recordLesson(env, { action: "add", topic: "mutagen", title: "ignore 규칙은 vcs 기본값을 쓴다", body: "mutagen.yml의 ignore.vcs를 true로 두면 .git을 옮기지 않는다." });
	// Another project's session words it differently and picks its own topic.
	const draft: RecordInput = {
		action: "add", topic: "project-api", description: "API 서버",
		title: "개발 서버 미러가 꼬이면 중복 세션부터 본다",
		body: "API 저장소에서 mutagen sync list에 세션이 둘이면 파일이 번갈아 덮인다. 하나를 terminate한다.",
	};
	const err = await recordLesson(env, draft).then(() => undefined, (e: Error) => e.message);
	expect(err).toStartWith("Not recorded: 1 similar lesson(s) already exist.");
	expect(err).toContain(`### mutagen › ${shared.title}\n*2026-11-25 · alpha · devbox*\n\n${shared.body}`);
	expect(err).not.toContain("ignore 규칙");
	expect(fs.existsSync(path.join(env.dir, "topics", "project-api.md"))).toBe(false);
	// The same title in the same topic is reported as such, before any similarity check.
	await expect(recordLesson(env, { ...shared, force: undefined })).rejects.toThrow(/already exists in "mutagen". Use action "replace"/);
	await recordLesson(env, { ...draft, force: true });
	expect(readNotes(env.dir, "project-api")[0].lessons.map((l) => l.title)).toEqual([draft.title]);
	// An unrelated lesson needs no force.
	await recordLesson(env, { action: "add", topic: "project-api", title: "응답 시간은 p95로 본다", body: "평균은 느린 요청을 숨기므로 대시보드는 p95 지연을 기준으로 한다." });
	expect(readNotes(env.dir, "project-api")[0].lessons).toHaveLength(2);
});

test("record: replace with newTitle renames, keeps the body when it is omitted, refuses a clash, and keeps the date in a tidy turn", async () => {
	const env = recordEnv("replace-rename");
	await recordLesson(env, add);
	await recordLesson(env, { ...add, title: "Second", body: "두 번째 본문" });
	const later = { ...env, now: new Date(2027, 0, 2, 12), project: "tmp", host: "other" };
	const r = await recordLesson(later, { action: "replace", topic: add.topic, title: "save the WORKSPACE", newTitle: "Save the workspace list first" });
	expect(r.message).toContain('Replaced lesson "save the WORKSPACE" (now "Save the workspace list first")');
	expect(readNotes(env.dir)[0].lessons[0]).toEqual({ title: "Save the workspace list first", meta: "2027-01-02 · alpha · devbox", body: add.body });
	await expect(recordLesson(later, { action: "replace", topic: add.topic, title: "Second", newTitle: "save the workspace LIST first", body: "x" }))
		.rejects.toThrow(/already exists in "git-worktree"; choose another newTitle/);
	await expect(recordLesson(later, { action: "replace", topic: add.topic, title: "Second" })).rejects.toThrow(/body is required/);
	await expect(recordLesson(later, { ...add, title: "Third", newTitle: "x" })).rejects.toThrow(/"newTitle" is only for replace/);
	await expect(recordLesson(later, { action: "replace", topic: add.topic, title: "Second", newTitle: "x".repeat(81) })).rejects.toThrow(/newTitle is 81 characters/);
	await recordLesson({ ...later, keepDate: true }, { action: "replace", topic: add.topic, title: "Second", body: "합친 본문", newTitle: " null " });
	expect(readNotes(env.dir)[0].lessons[1]).toEqual({ title: "Second", meta: "2026-11-25 · alpha · devbox", body: "합친 본문" });
});

test("replacedMeta keeps project, host and markers, and rewrites a meta line without a date", () => {
	const env = { vaultPath: "/v", dir: "/v/l", project: "tmp", host: "here", now: new Date(2027, 0, 2, 12) };
	expect(replacedMeta("2026-11-25 · app · laptop · migrated", env)).toBe("2027-01-02 · app · laptop · migrated");
	expect(replacedMeta("2026-11-25 · app · laptop", { ...env, keepDate: true })).toBe("2026-11-25 · app · laptop");
	expect(replacedMeta("2026-11-25", env)).toBe("2027-01-02 · tmp · here");
	expect(replacedMeta("", env)).toBe("2027-01-02 · tmp · here");
	expect(replacedMeta("hand written", { ...env, keepDate: true })).toBe("2027-01-02 · tmp · here");
});

test("similarLessons compares content across topics and ranks the closest first", () => {
	const mk = (topic: string, title: string, body: string): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons: [{ title, meta: "", body }] });
	const notes = [
		mk("pi", "원격 접속에서 복사가 안 되면 OSC 52를 켠다", "Herdr 원격 pane에서 pi 복사가 실패하면 PI_CLIPBOARD_OSC52=1을 설정한다."),
		mk("pi-tui", "원격 pane의 복사 실패는 OSC 52 미전송 때문이다", "원격 Herdr pane은 클립보드 명령이 로컬에 닿지 않는다. PI_CLIPBOARD_OSC52=1로 OSC 52를 보낸다."),
		mk("git", "stash 대신 임시 워크트리를 쓴다", "수정 전 재현은 git worktree add로 만든 임시 워크트리에서 한다."),
	];
	const found = similarLessons(notes, { title: "Herdr에서 pi 복사 실패", body: "원격 Herdr pane에서는 PI_CLIPBOARD_OSC52=1을 켜야 복사된다." });
	expect(found.map((f) => f.topic).sort()).toEqual(["pi", "pi-tui"]);
	expect(found[0].score).toBeGreaterThanOrEqual(found[1].score);
	expect(similarLessons(notes, { title: "새 주제", body: "전혀 관계없는 내용을 적는다." })).toEqual([]);
	expect(lessonTokens("`~/.pi/agent/git` 경로를 확인한다; 세션이 둘이면")).toEqual(new Set(["agent", "git", "경로", "확인한다", "세션", "둘이면"]));
});

test("record: H2 is rejected outside a fence but allowed inside one", async () => {
	const env = recordEnv("headings");
	const fence = "```markdown\n## 코드 예시\n```";
	await expect(recordLesson(env, { ...add, body: `${fence}\n## 외부 제목` })).rejects.toThrow(/must not contain level-1\/2 headings/);
	await recordLesson(env, { ...add, body: fence });
	expect(readNotes(env.dir)[0].lessons[0].body).toBe(fence);
});

test("record: a fence left open in one body cannot hide a later lesson", async () => {
	const env = recordEnv("open-fence");
	const first = { ...add, body: "```sh\necho example" };
	// Either reject the open fence or store it without corrupting section boundaries.
	const accepted = await recordLesson(env, first).then(() => true, (error: Error) => {
		expect(error.message).toMatch(/fence|code block/i);
		return false;
	});
	const next = { ...add, title: "Next lesson" };
	await recordLesson(env, next);
	expect(readNotes(env.dir)[0].lessons.map(({ title }) => title)).toEqual(accepted ? [first.title, next.title] : [next.title]);
});

test("record: strips controls while preserving body line breaks", async () => {
	const env = recordEnv("controls");
	await recordLesson(env, { ...add, title: "Save\u0000\u202eworkspace", description: "Worktree\u0007hygiene", body: "첫\u0000째\r\n둘\u202E째" });
	const note = readNotes(env.dir)[0];
	expect(note.description).toBe("Worktree hygiene");
	expect(note.lessons[0]).toMatchObject({ title: "Save workspace", body: "첫째\n둘째" });
});

test("record: rejects title, body, and description just over their limits", async () => {
	const env = recordEnv("length");
	await expect(recordLesson(env, { ...add, title: "x".repeat(81) })).rejects.toThrow(/title.*limit is 80\./);
	await expect(recordLesson(env, { ...add, body: "가".repeat(1001) })).rejects.toThrow(/body.*limit is 1000\./);
	await expect(recordLesson(env, { ...add, description: "x".repeat(121) })).rejects.toThrow(/description.*limit is 120\./);
	expect(readNotes(env.dir)).toEqual([]);
});

test("record: warns when the note crosses 24 KiB in UTF-8 bytes", async () => {
	const env = recordEnv("size-warning");
	const body = "교".repeat(1000);
	for (let i = 0; i < 8; i++) {
		const result = await recordLesson(env, { ...add, title: `Lesson ${i}`, body });
		expect(result.warning).toBeUndefined();
		expect(fs.statSync(result.path).size).toBeLessThanOrEqual(24 * 1024);
	}
	const result = await recordLesson(env, { ...add, title: "Lesson 8", body });
	const bytes = fs.statSync(result.path).size;
	expect(bytes).toBeGreaterThan(24 * 1024);
	expect(result.warning).toContain(`${bytes} bytes`);
	expect(result.message).toContain(result.warning!);
});

test("record: concurrent adds to one topic all persist and the index reflects them", async () => {
	const env = recordEnv("concurrent");
	const titles = Array.from({ length: 16 }, (_, i) => `Concurrent ${i}`);
	await Promise.all(titles.map((title) => recordLesson(env, { ...add, title })));
	expect(readNotes(env.dir)[0].lessons.map((lesson) => lesson.title).sort()).toEqual([...titles].sort());
	expect(fs.readFileSync(path.join(env.dir, "AUTOLEARN.md"), "utf8")).toContain("| [git-worktree](topics/git-worktree.md) | 16 |");
});

function writeTopic(dir: string, topic: string, description: string, lessons: Note["lessons"]) {
	fs.writeFileSync(path.join(mkdir(path.join(dir, "topics")), `${topic}.md`), serializeNote({ topic, description, lessons, frontExtra: [], intro: "" }));
}

function lesson(title: string, body: string) {
	return { title, body, meta: "2026-11-25 · alpha · devbox" };
}

const hits = (output: string) => output.match(/^### .+ › .+$/gm) ?? [];

test("search: lessons with every word first, then partial matches; topic name and description matching, topic filter, and no-hit list", () => {
	const dir = fixture("search");
	writeTopic(dir, "git-worktree", "Isolation", [
		lesson("Atomic rename", "사용한다."), lesson("Atomic only", "백업한다."), lesson("Other", "rename 후 확인한다."),
	]);
	writeTopic(dir, "shell", "Scripts", [lesson("Atomic scripts", "rename 후 확인한다.")]);
	const both = searchLessons(dir, { query: " AtOmIc\tRENAME " });
	// Full matches first (more words in the title first), then partial ones: a title hit breaks the tie.
	expect(hits(both)).toEqual([
		"### git-worktree › Atomic rename", "### shell › Atomic scripts", "### git-worktree › Atomic only", "### git-worktree › Other",
	]);
	expect(both).toStartWith(`모든 단어 일치 2개, 일부 일치 2개 중 4개 표시\n${REFERENCE_NOTICE}\n\n### git-worktree › Atomic rename`);
	expect(both.indexOf("--- 일부 단어만 일치 ---")).toBeGreaterThan(both.indexOf("### shell › Atomic scripts"));
	expect(both.indexOf("--- 일부 단어만 일치 ---")).toBeLessThan(both.indexOf("### git-worktree › Atomic only"));
	expect(hits(searchLessons(dir, { query: "git-worktree isolation rename" }))).toEqual([
		"### git-worktree › Atomic rename", "### git-worktree › Other", "### git-worktree › Atomic only", "### shell › Atomic scripts",
	]);
	expect(searchLessons(dir, { query: "atomic" })).toStartWith(`3개 중 3개 표시\n${REFERENCE_NOTICE}\n\n`);
	expect(hits(searchLessons(dir, { query: "atomic rename", topic: " SHELL " }))).toEqual(["### shell › Atomic scripts"]);
	const noHit = searchLessons(dir, { query: "not-found" });
	expect(hits(noHit)).toEqual([]);
	expect(noHit).toContain("일치하는 교훈이 없습니다");
	expect(noHit).toContain("- git-worktree (3) — Isolation");
	expect(noHit).toContain("- shell (1) — Scripts");
});

test("search: a lesson worded differently still shows up, and a rare matched word outranks a common one", () => {
	const dir = fixture("search-partial");
	writeTopic(dir, "tools", "Shared tools", [
		...Array.from({ length: 4 }, (_, i) => lesson(`서버 점검 ${i}`, "서버 상태를 본다.")),
		lesson("Mutagen 세션은 하나만 둔다", "mutagen sync list로 세션 수를 확인한다."),
	]);
	const result = searchLessons(dir, { query: "mutagen 서버 재시작" });
	expect(result).toStartWith(`모든 단어 일치 0개, 일부 일치 5개 중 5개 표시\n${REFERENCE_NOTICE}\n\n--- 일부 단어만 일치 ---\n\n### tools › Mutagen 세션은 하나만 둔다`);
	expect(hits(result)).toHaveLength(5);
});

/** Runs `fn` with PI_CTX_LESSON_LIMIT set to `value` (unset for undefined), then restores it. */
function withLessonLimit<T>(value: string | undefined, fn: () => T): T {
	const saved = process.env.PI_CTX_LESSON_LIMIT;
	if (value === undefined) delete process.env.PI_CTX_LESSON_LIMIT;
	else process.env.PI_CTX_LESSON_LIMIT = value;
	try {
		return fn();
	} finally {
		if (saved === undefined) delete process.env.PI_CTX_LESSON_LIMIT;
		else process.env.PI_CTX_LESSON_LIMIT = saved;
	}
}

test("search: defaults to 5 hits, an explicit limit works and is clamped to 20", () => {
	const dir = fixture("search-limit");
	writeTopic(dir, "git", "Git", Array.from({ length: 24 }, (_, i) => lesson(`Match ${i}`, "짧은 본문")));
	withLessonLimit(undefined, () => {
		expect(hits(searchLessons(dir, { query: "match" }))).toHaveLength(5);
		expect(hits(searchLessons(dir, { query: "match", limit: 3 }))).toHaveLength(3);
		expect(hits(searchLessons(dir, { query: "match", limit: 8 }))).toHaveLength(8);
		expect(hits(searchLessons(dir, { query: "match", limit: 100 }))).toHaveLength(20);
		// a limit that is not a number is not given
		expect(hits(searchLessons(dir, { query: "match", limit: "null" }))).toHaveLength(5);
	});
});

test("search: PI_CTX_LESSON_LIMIT=0 restores the old default 8; other values are the default, bad values are 5", () => {
	const dir = fixture("search-limit-switch");
	writeTopic(dir, "git", "Git", Array.from({ length: 24 }, (_, i) => lesson(`Match ${i}`, "짧은 본문")));
	const count = (env: string | undefined, limit?: unknown) => withLessonLimit(env, () => hits(searchLessons(dir, { query: "match", limit })).length);
	expect(count("0")).toBe(8);
	expect(count("0", 2)).toBe(2);
	expect(count("0", "null")).toBe(8);
	expect(count("3")).toBe(3);
	expect(count("20")).toBe(20);
	// out of range or not a whole number: a typo, so the default 5
	expect(count("99")).toBe(5);
	expect(count("-3")).toBe(5);
	expect(count("2.5")).toBe(5);
	expect(count("0.5")).toBe(5);
	expect(count("abc")).toBe(5);
	expect(count("")).toBe(5);
	expect(withLessonLimit("0", defaultSearchLimit)).toBe(8);
	expect(withLessonLimit(undefined, defaultSearchLimit)).toBe(5);
});

test("search: the probe detail counts only results that survive the 8KB cap, and zero matches need no old-default render", () => {
	const dir = fixture("search-limit-cap");
	writeTopic(dir, "git", "Git", Array.from({ length: 10 }, (_, i) => lesson(`Match ${i}`, "가".repeat(1500))));
	withLessonLimit(undefined, () => {
		const d = searchLessonsDetail(dir, { query: "match" });
		expect(d.text).toContain("8KB에서 잘림");
		expect(d.returned).toBeLessThan(5);
		expect(d.returned).toBeGreaterThan(0);
		const none = searchLessonsDetail(dir, { query: "zzzz-nothing" });
		expect(none.returned).toBe(0);
		expect(none.legacyText).toBe(none.text);
	});
});

test("search: the probe detail reports the returned count and the size the old default 8 would have returned", () => {
	const dir = fixture("search-limit-probe");
	writeTopic(dir, "git", "Git", Array.from({ length: 24 }, (_, i) => lesson(`Match ${i}`, "짧은 본문")));
	withLessonLimit(undefined, () => {
		const d = searchLessonsDetail(dir, { query: "match" });
		expect(d.returned).toBe(5);
		expect(d.text).toBe(searchLessons(dir, { query: "match" }));
		// the old answer is exactly what limit 8 returns
		expect(d.legacyText).toBe(searchLessons(dir, { query: "match", limit: 8 }));
		expect(d.legacyText!.length).toBeGreaterThan(d.text.length);
		// null-like limits count as not given
		expect(searchLessonsDetail(dir, { query: "match", limit: "null" }).legacyText).toBe(d.legacyText);
		// an explicit limit has no old-default size
		const e = searchLessonsDetail(dir, { query: "match", limit: 3 });
		expect(e.returned).toBe(3);
		expect(e.legacyText).toBeNull();
		// fewer hits than the limit
		writeTopic(dir, "few", "Few", [lesson("Rare one", "b"), lesson("Rare two", "b")]);
		expect(searchLessonsDetail(dir, { query: "rare" })).toMatchObject({ returned: 2 });
		expect(searchLessonsDetail(dir, { query: "rare" }).legacyText).toBe(searchLessonsDetail(dir, { query: "rare" }).text);
		// no hit, and a title listing: nothing depends on the limit
		expect(searchLessonsDetail(dir, { query: "zzzz" }).returned).toBe(0);
		expect(searchLessonsDetail(dir, { query: "", topic: "git" }).legacyText).toBe(searchLessons(dir, { query: "", topic: "git" }));
	});
	// switch off: the default is already 8, so both sizes agree
	withLessonLimit("0", () => {
		const d = searchLessonsDetail(dir, { query: "match" });
		expect(d.returned).toBe(8);
		expect(d.legacyText).toBe(d.text);
	});
	expect(requestedSearchLimit(undefined)).toBeNull();
	expect(requestedSearchLimit("null")).toBeNull();
	expect(requestedSearchLimit(" ")).toBeNull();
	expect(requestedSearchLimit(4)).toBe(4);
	expect(requestedSearchLimit("6")).toBe(6);
});

test("search: truncates Korean text by UTF-8 bytes without splitting a character", () => {
	const dir = fixture("search-bytes");
	writeTopic(dir, "git", "Git", Array.from({ length: 8 }, (_, i) => lesson(`교훈 ${i}`, "한".repeat(1000))));
	const result = searchLessons(dir, { query: "교훈" });
	expect(result).toContain("한".repeat(1000));
	expect(result).toEndWith("… (8KB에서 잘림)");
	expect(result).not.toContain("\ufffd");
	expect(Buffer.byteLength(result)).toBeLessThanOrEqual(8192);
	expect(Buffer.byteLength(result)).toBeGreaterThanOrEqual(8190);
});

function git(cwd: string, ...args: string[]) {
	execFileSync("git", args, {
		cwd,
		stdio: "pipe",
		env: { ...process.env, HOME: suiteDir, XDG_CONFIG_HOME: suiteDir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
	});
}

test("projectRoot resolves a normal repo and its subdirectory to the repo realpath", () => {
	const main = fixture("git-root");
	git(main, "init");
	expect(projectRoot(main)).toBe(fs.realpathSync(main));
	expect(projectRoot(mkdir(path.join(main, "src", "nested")))).toBe(fs.realpathSync(main));
});

test("projectRoot resolves a linked worktree to the main repo realpath", () => {
	const main = fixture("git-main");
	const worktree = path.join(suiteDir, "git-linked");
	git(main, "init");
	git(main, "-c", "user.email=x", "-c", "user.name=x", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial");
	git(main, "worktree", "add", "--detach", worktree, "HEAD");
	expect(projectRoot(worktree)).toBe(fs.realpathSync(main));
});

test("projectRoot falls back to cwd for non-git dirs when Git discovery is stopped", () => {
	const nonGit = fixture("non-git");
	const previous = process.env.GIT_CEILING_DIRECTORIES;
	try {
		process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync(tempParent);
		const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: nonGit, encoding: "utf8", env: { ...process.env, LC_ALL: "C" },
		});
		expect(result.status).toBe(128);
		expect(result.stderr).toContain("not a git repository");
		expect(projectRoot(nonGit)).toBe(fs.realpathSync(nonGit));
	} finally {
		if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
		else process.env.GIT_CEILING_DIRECTORIES = previous;
	}
	expect(process.env.GIT_CEILING_DIRECTORIES).toBe(previous);
});

test("there are no built-in rules; a config without rules asks for every project", () => {
	const home = fs.realpathSync(fixture("no-rules-home"));
	const project = mkdir(path.join(home, "workspace", "work", "foo"));
	const vaults = { "work-docs": mkdir(path.join(home, "work-docs")), general: mkdir(path.join(home, "general")) };
	const cfg = parseConfig({});
	expect(DEFAULT_RULES).toEqual([]);
	expect(cfg.rules).toEqual([]);
	expect(resolveProject(project, cfg, vaults, home)).toEqual({ kind: "ask" });
	expect(vaultChoices(cfg, vaults)).toEqual(["general", "work-docs"]);
});

test("a configured exclusive rule routes matching projects without asking and keeps its vault exclusive", () => {
	const home = fs.realpathSync(fixture("rules-home"));
	const work = mkdir(path.join(home, "workspace", "work", "foo"));
	const other = mkdir(path.join(home, "workspace", "other"));
	const vaults = { "work-docs": mkdir(path.join(home, "work-docs")), general: mkdir(path.join(home, "general")) };
	const rules = [{ prefix: "~/workspace/work/", vault: "work-docs", folder: "lessons", exclusive: true }];
	const cfg = parseConfig({ rules });
	expect(cfg.rules).toEqual(rules);
	expect(resolveProject(work, cfg, vaults, home)).toEqual({
		kind: "on", ruled: true, vault: "work-docs", vaultPath: vaults["work-docs"], folder: "lessons", dir: path.join(vaults["work-docs"], "lessons"),
	});
	expect(vaultChoices(cfg, vaults)).toEqual(["general"]);
	expect(resolveProject(other, parseConfig({ rules, projects: { [other]: "work-docs" } }), vaults, home)).toMatchObject({
		kind: "off", ruled: false, reason: expect.stringContaining("exclusive"),
	});
});

test("unruled project resolution distinguishes opt-out, no choice, and missing vault path", () => {
	const home = fs.realpathSync(fixture("choices-home"));
	const root = mkdir(path.join(home, "workspace", "other"));
	expect(resolveProject(root, parseConfig({ projects: { [root]: false } }), {}, home)).toMatchObject({ kind: "off", ruled: false });
	expect(resolveProject(root, parseConfig({}), {}, home)).toEqual({ kind: "ask" });
	const missing = resolveProject(root, parseConfig({ projects: { [root]: "missing-vault" } }), {}, home);
	expect(missing).toMatchObject({ kind: "off", ruled: false, reason: expect.stringMatching(/missing-vault.*경로를 찾을 수 없음/) });
});

test.each(["darwin", "linux"] as const)("discoverVaults reads %s Obsidian config and applies vault overrides", (platform) => {
	const home = fixture(`discover-${platform}`);
	const auto = mkdir(path.join(home, "auto", "notes"));
	const override = mkdir(path.join(home, "override", "notes"));
	const retained = mkdir(path.join(home, "auto", "retained"));
	const file = path.join(home, platform === "darwin" ? "Library/Application Support/obsidian/obsidian.json" : ".config/obsidian/obsidian.json");
	mkdir(path.dirname(file));
	fs.writeFileSync(file, JSON.stringify({ vaults: {
		first: { path: auto }, second: { path: retained }, third: { path: path.join(home, "unavailable") },
	} }));
	const expected = { notes: fs.realpathSync(auto), retained: fs.realpathSync(retained) };
	if (platform === "linux") {
		const flatpak = mkdir(path.join(home, "auto", "flatpak"));
		const flatpakFile = path.join(home, ".var/app/md.obsidian.Obsidian/config/obsidian/obsidian.json");
		mkdir(path.dirname(flatpakFile));
		fs.writeFileSync(flatpakFile, JSON.stringify({ vaults: { extra: { path: flatpak } } }));
		Object.assign(expected, { flatpak: fs.realpathSync(flatpak) });
	}
	expect(discoverVaults(parseConfig({}), { home, platform })).toEqual(expected);
	const cfg = parseConfig({ vaults: { notes: "~/override/notes", missing: "~/not-there" } });
	expect(discoverVaults(cfg, { home, platform })).toEqual({ ...expected, notes: fs.realpathSync(override) });
});

test("config writes preserve unknown nested and top-level keys without materializing default rules", () => {
	const home = fixture("config-home");
	const file = path.join(mkdir(path.join(home, ".pi", "agent")), "autolearn.json");
	const root = path.join(home, "workspace", "chosen");
	const raw = { enabled: true, extra: { nested: [42, { value: "untouched" }] }, projects: { future: { nested: true } } };
	fs.writeFileSync(file, JSON.stringify(raw));
	const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
	expect(updateConfig(file, (cfg) => { cfg.autoContinue = true; }).rules).toEqual(DEFAULT_RULES);
	const updated = { ...raw, autoContinue: true };
	expect(read()).toEqual(updated);
	for (const choice of ["notes", false] as const) {
		expect(setProjectChoice(file, root, choice).projects[root]).toBe(choice);
		expect(read()).toEqual({ ...updated, projects: { ...raw.projects, [root]: choice } });
	}
	setProjectChoice(file, root, undefined);
	expect(read()).toEqual(updated);
});

test("prompt: this project's topics, then every cross-project topic by name, then other projects by count, within 3000 chars", () => {
	const dir = path.join(suiteDir, "prompt");
	const t = (topic: string, count: number, description = "설".repeat(120)) => ({ topic, count, description, bytes: 0 });
	const sections = (block: string) => block.split("\n\n")[1].split("\n");
	// Everything fits: full descriptions, other projects by count.
	const small = buildPromptBlock({ vault: "v", dir, projectTopic: "project-me", topics: [t("project-b", 3, "B"), t("macos", 1, "Mac"), t("project-me", 2, "Me"), t("adb", 9, "ADB"), t("project-c", 7, "C")] });
	expect(sections(small)).toEqual([
		"이 프로젝트의 주제:", "- project-me (2) — Me",
		"공통 주제:", "- adb (9) — ADB", "- macos (1) — Mac",
		"다른 프로젝트의 주제:", "- project-c (7) — C", "- project-b (3) — B",
	]);
	// Too long: every cross-project topic stays, with shorter descriptions; other projects get what is left.
	const common = Array.from({ length: 40 }, (_, i) => t(`tool-${String(i).padStart(2, "0")}`, i === 7 ? 1 : 50 - i));
	const others = Array.from({ length: 30 }, (_, i) => t(`project-p${i}`, 100 + i));
	const crowded = buildPromptBlock({ vault: "v", dir, projectTopic: "project-me", topics: [...others, ...common, t("project-me", 1)] });
	expect(crowded.length).toBeLessThanOrEqual(3000);
	const lines = sections(crowded);
	expect(lines[1]).toBe(`- project-me (1) — ${"설".repeat(120)}`);
	const shown = lines.filter((l) => /^- tool-/.test(l));
	expect(shown.map((l) => l.split(" ")[1])).toEqual(common.map((c) => c.topic));
	expect(shown.every((l) => / — 설+…$/.test(l))).toBe(true);
	expect(crowded).toContain("- tool-07 (1) — ");
	expect(crowded).toEndWith("다른 프로젝트의 주제:\n- … 외 30개 주제");
	// Far too many: names only, then the rest counted.
	const many = Array.from({ length: 299 }, (_, i) => t(`topic-${String(i).padStart(3, "0")}`, i + 2));
	const huge = buildPromptBlock({ vault: "v", dir, projectTopic: "proj-test", topics: [...many, t("proj-test", 1)] });
	expect(huge.length).toBeLessThanOrEqual(3000);
	const names = sections(huge).filter((l) => /^- topic-/.test(l));
	expect(names.length).toBeGreaterThan(50);
	expect(names).toEqual(many.slice(0, names.length).map((m) => `- ${m.topic} (${m.count})`));
	expect(huge).toEndWith(`- … 외 ${299 - names.length}개 주제`);
	// Shown topics of other projects are cut like the shared ones, and short last lines never hide a shared topic.
	const mid = buildPromptBlock({ vault: "v", dir, projectTopic: "project-me", topics: [...Array.from({ length: 20 }, (_, i) => t(`tool-${String(i).padStart(2, "0")}`, 3)), t("zz", 1, ""), t("project-big", 99), t("project-me", 1)] });
	const midLines = sections(mid);
	const cut = midLines.find((l) => l.startsWith("- tool-00"))!.split(" — ")[1];
	expect(cut).toEndWith("…");
	expect(midLines).toContain("- zz (1)");
	const other = midLines.find((l) => l.startsWith("- project-big"));
	if (other?.includes(" — ")) expect(other.split(" — ")[1].length).toBeLessThanOrEqual(cut.length);
});

test("record rejects a topic file symlink without changing the outside file", async () => {
	const env = recordEnv("link-file");
	const outside = path.join(fixture("outside-file"), "target.md");
	fs.writeFileSync(outside, "outside sentinel\n");
	const file = path.join(mkdir(path.join(env.dir, "topics")), `${add.topic}.md`);
	fs.symlinkSync(outside, file);
	await expect(recordLesson(env, add)).rejects.toThrow(/symlink/);
	expect(fs.readFileSync(outside, "utf8")).toBe("outside sentinel\n");
	expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
});

test("record rejects a topics directory symlink without writing outside", async () => {
	const env = recordEnv("link-topics");
	const outside = fixture("outside-topics");
	fs.symlinkSync(outside, path.join(mkdir(env.dir), "topics"), "dir");
	await expect(recordLesson(env, add)).rejects.toThrow(/topics is a symlink/);
	expect(fs.readdirSync(outside)).toEqual([]);
});

test("record rejects a lessons directory symlink escaping the vault without writing outside", async () => {
	const env = recordEnv("link-lessons");
	const outside = fixture("outside-lessons");
	fs.symlinkSync(outside, env.dir, "dir");
	await expect(recordLesson(env, add)).rejects.toThrow(/resolves outside the vault/);
	expect(fs.readdirSync(outside)).toEqual([]);
});

test("TopicCache sees newly created notes and refreshed counts with the same cache instance", async () => {
	const env = recordEnv("cache");
	const cache = new TopicCache();
	expect(cache.list(env.dir)).toEqual([]);
	await recordLesson(env, add);
	expect(cache.list(env.dir).map(({ topic, count }) => ({ topic, count }))).toEqual([{ topic: add.topic, count: 1 }]);
	await recordLesson(env, { ...add, title: "Second lesson", description: undefined });
	expect(cache.list(env.dir).map(({ topic, count }) => ({ topic, count }))).toEqual([{ topic: add.topic, count: 2 }]);
});

test("record refuses to rewrite a note whose existing text has an unclosed fence", async () => {
	const env = recordEnv("malformed");
	const file = path.join(mkdir(path.join(env.dir, "topics")), `${add.topic}.md`);
	const text = "---\ndescription: x\n---\n# git-worktree\n\n## Old\n*m*\n\n```sh\necho\n";
	fs.writeFileSync(file, text);
	await expect(recordLesson(env, { ...add, title: "New" })).rejects.toThrow(/unclosed code fence/);
	expect(fs.readFileSync(file, "utf8")).toBe(text);
});

test("reads skip symlinked and hard-linked notes and a symlinked topics dir", async () => {
	const env = recordEnv("read-guard");
	await recordLesson(env, add);
	const outside = path.join(fixture("read-outside"), "secret.md");
	fs.writeFileSync(outside, "---\ndescription: secret\n---\n# secret\n\n## leaked zebra\n");
	const topics = path.join(env.dir, "topics");
	fs.symlinkSync(outside, path.join(topics, "sym.md"));
	fs.linkSync(outside, path.join(topics, "hard.md"));
	expect(readNotes(env.dir).map((n) => n.topic)).toEqual([add.topic]);
	expect(searchLessons(env.dir, { query: "zebra" })).not.toContain("leaked");
	expect(new TopicCache().list(env.dir).map((t) => t.topic)).toEqual([add.topic]);

	const env2 = recordEnv("read-guard-dir");
	const outsideTopics = fixture("read-outside-topics");
	fs.copyFileSync(outside, path.join(outsideTopics, "secret.md"));
	fs.symlinkSync(outsideTopics, path.join(mkdir(env2.dir), "topics"), "dir");
	expect(readNotes(env2.dir)).toEqual([]);
	expect(new TopicCache().list(env2.dir)).toEqual([]);
});

test("checkDirs rejects a lessons folder that resolves outside the vault", () => {
	const env = recordEnv("check-dirs");
	expect(checkDirs(env.vaultPath, env.dir)).toBeUndefined();
	fs.symlinkSync(fixture("check-outside"), env.dir, "dir");
	expect(() => checkDirs(env.vaultPath, env.dir)).toThrow(/outside the vault/);
});

test("exclusive vaults are also excluded under another name for the same directory", () => {
	const cfg = parseConfig({ rules: [{ prefix: "/nowhere/", vault: "work-docs", exclusive: true }] });
	const vaults = { "work-docs": "/v/work", alias: "/v/work", other: "/v/other" };
	expect(isExclusive("alias", cfg.rules, vaults)).toBe(true);
	expect(vaultChoices(cfg, vaults)).toEqual(["other"]);
	expect(resolveProject("/p", { ...cfg, projects: { "/p": "alias" } }, vaults).kind).toBe("off");
	expect(resolveProject("/p", { ...cfg, projects: { "/p": "toString" } }, vaults).kind).toBe("off");
});

test("v1 config keys are ignored and kept on save", () => {
	const home = fs.realpathSync(fixture("legacy-home"));
	const vault = mkdir(path.join(home, "workspace/work/work-docs"));
	const project = mkdir(path.join(home, "workspace/work/some-repo"));
	const file = path.join(fixture("legacy-agent"), "autolearn.json");
	const legacy = { enabled: true, skills: false, autoContinue: false, minToolCalls: 5, lessonsDir: "~/workspace/work/work-docs/lessons" };
	fs.writeFileSync(file, JSON.stringify(legacy));
	const cfg = parseConfig(JSON.parse(fs.readFileSync(file, "utf8")));
	expect(cfg.rules).toEqual(DEFAULT_RULES);
	expect(cfg.legacyLessonsDir).toBe(legacy.lessonsDir);
	// lessonsDir does not route anything; without rules or a stored choice the project is asked.
	expect(resolveProject(project, cfg, { "work-docs": vault }, home)).toEqual({ kind: "ask" });
	setProjectChoice(file, "/elsewhere", false);
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ ...legacy, projects: { "/elsewhere": false } });
});

test("only topics/ and AUTOLEARN.md are touched; other files directly in the lessons folder are ignored", async () => {
	const env = recordEnv("custom-folder");
	mkdir(env.dir);
	const others = { "index.md": "# 목차\n\n## zebra 목차\n", "repo-a.md": "---\ndescription: zebra\n---\n# repo-a\n\n## 교훈\n\n- zebra 교훈\n" };
	for (const [name, text] of Object.entries(others)) fs.writeFileSync(path.join(env.dir, name), text);
	await recordLesson(env, { ...add, body: "zebra 본문" });
	await recordLesson(env, { ...add, action: "replace", body: "zebra 고친 본문", description: undefined });
	for (const [name, text] of Object.entries(others)) expect(fs.readFileSync(path.join(env.dir, name), "utf8")).toBe(text);
	expect(fs.readdirSync(env.dir).sort()).toEqual(["AUTOLEARN.md", "archive", "index.md", "repo-a.md", "topics"]);
	expect(readNotes(env.dir).map((n) => n.topic)).toEqual([add.topic]);
	const found = searchLessons(env.dir, { query: "zebra" });
	expect(found).toContain("1개 중 1개 표시");
	expect(found).not.toContain("repo-a");
	expect(new TopicCache().list(env.dir).map((t) => t.topic)).toEqual([add.topic]);
});

test("rebuilding the index removes the generated pre-0.7.0 INDEX.md but keeps a hand-written one", async () => {
	const env = recordEnv("legacy-index");
	mkdir(env.dir);
	const legacy = path.join(env.dir, "INDEX.md");
	fs.writeFileSync(legacy, "# 교훈 목차\n\npi-autolearn이 다시 만드는 파일이다. 직접 고치지 않는다.\n\n## [old](topics/old.md) (1)\n");
	await recordLesson(env, add);
	expect(fs.readdirSync(env.dir).sort()).toEqual(["AUTOLEARN.md", "topics"]);

	const handWritten = "# INDEX\n\n사람이 관리하는 목차\n";
	fs.writeFileSync(legacy, handWritten);
	const file = await rebuildIndex(await prepareDirs(env.vaultPath, env.dir));
	expect(file).toBe(fs.realpathSync(path.join(env.dir, "AUTOLEARN.md")));
	expect(fs.readFileSync(legacy, "utf8")).toBe(handWritten);
});

const HEADER = "# 교훈 목차\n\npi-autolearn이 다시 만드는 파일이다. 직접 고치지 않는다.\n";

test("the index is written only when its content changes", async () => {
	const env = recordEnv("index-unchanged");
	await recordLesson(env, add);
	const dirs = await prepareDirs(env.vaultPath, env.dir);
	const file = path.join(env.dir, "AUTOLEARN.md");
	const past = new Date(2026, 0, 1);
	fs.utimesSync(file, past, past);
	const r = await updateIndex(dirs);
	expect(r.written).toBe(false);
	expect(fs.statSync(file).mtime.getTime()).toBe(past.getTime());
	// A note that arrives from another host changes the index, even with an older mtime than the index.
	const note = path.join(env.dir, "topics", "herdr.md");
	fs.writeFileSync(note, "---\ndescription: d\n---\n# herdr\n\n## 다른 호스트의 교훈\n*2026-11-27 · x · other*\n\n본문\n");
	const older = new Date(2025, 0, 1);
	fs.utimesSync(note, older, older);
	expect((await updateIndex(dirs)).written).toBe(true);
	expect(fs.readFileSync(file, "utf8")).toContain("[herdr](topics/herdr.md)");
});

test("updating the index removes generated sync conflict copies of AUTOLEARN.md and INDEX.md only", async () => {
	const env = recordEnv("index-conflicts");
	await recordLesson(env, add);
	const at = (n: string) => path.join(env.dir, n);
	const generated = ["AUTOLEARN.sync-conflict-20261127-120144-QRSTUVW.md", "INDEX.sync-conflict-20261126-212121-HIJKLMN.md"];
	for (const n of generated) fs.writeFileSync(at(n), `${HEADER}\n## old\n`);
	const handWritten = "AUTOLEARN.sync-conflict-20261127-120145-QRSTUVW.md";
	fs.writeFileSync(at(handWritten), "# 손으로 쓴 메모\n");
	const other = "index.sync-conflict-20261127-120144-QRSTUVW.md";
	fs.writeFileSync(at(other), `${HEADER}\n`);
	const outside = path.join(env.vaultPath, "outside.md");
	fs.writeFileSync(outside, `${HEADER}\n`);
	const link = "AUTOLEARN.sync-conflict-20261127-120146-QRSTUVW.md";
	fs.symlinkSync(outside, at(link));
	const hard = "AUTOLEARN.sync-conflict-20261127-120147-QRSTUVW.md";
	fs.linkSync(outside, at(hard));

	const r = await updateIndex(await prepareDirs(env.vaultPath, env.dir));
	expect(r.removed.sort()).toEqual([...generated].sort());
	expect(fs.readdirSync(env.dir).sort()).toEqual(["AUTOLEARN.md", hard, handWritten, link, other, "topics"].sort());
	expect(fs.readFileSync(outside, "utf8")).toBe(`${HEADER}\n`);

	// Recording a lesson cleans them up too.
	fs.writeFileSync(at(generated[0]), `${HEADER}\n`);
	await recordLesson(env, { ...add, title: "Another lesson" });
	expect(fs.existsSync(at(generated[0]))).toBe(false);
});

test("conflict copies of notes are reported with their device and the lessons only in the copy, and never read as topics", async () => {
	const env = recordEnv("note-conflicts");
	await recordLesson(env, add);
	await recordLesson(env, { ...add, title: "Second", body: "둘째 본문" });
	await recordLesson(env, { ...add, topic: "project-app/ios", title: "iOS 교훈", body: "ios 본문", description: "iOS" });
	await recordLesson(env, { ...add, action: "delete", title: "Second", body: undefined, description: undefined });
	const topics = path.join(env.dir, "topics");
	const original = fs.readFileSync(path.join(topics, "git-worktree.md"), "utf8");
	const copy = original.replace("기존 workspace 목록을 저장한다.", "다른 본문") + "\n## Only in the copy zebra\n*2026-11-27 · x · other*\n\nzebra 본문\n";
	fs.writeFileSync(path.join(topics, "git-worktree.sync-conflict-20261127-120144-QRSTUVW.md"), copy);
	fs.writeFileSync(path.join(topics, "project-app", "ios.sync-conflict-20261127-120200-ABCDEFG.md"), fs.readFileSync(path.join(topics, "project-app", "ios.md")));
	fs.writeFileSync(path.join(topics, "gone.sync-conflict-20261127-120300-ABCDEFG.md"), "# gone\n\n## Lost\n*m*\n\nzebra\n");
	const archived = path.join(env.dir, "archive", "git-worktree.md");
	fs.writeFileSync(path.join(env.dir, "archive", "git-worktree.sync-conflict-20261127-120400-QRSTUVW.md"), fs.readFileSync(archived));

	const copies = findConflictCopies(env.dir);
	expect(copies.map((c) => [c.file, c.original, c.device, c.when, c.onlyInCopy, c.changed, c.problem])).toEqual([
		["archive/git-worktree.sync-conflict-20261127-120400-QRSTUVW.md", "archive/git-worktree.md", "QRSTUVW", "2026-11-27 12:04:00", [], 0, undefined],
		["topics/git-worktree.sync-conflict-20261127-120144-QRSTUVW.md", "topics/git-worktree.md", "QRSTUVW", "2026-11-27 12:01:44", ["Only in the copy zebra"], 1, undefined],
		["topics/gone.sync-conflict-20261127-120300-ABCDEFG.md", "topics/gone.md", "ABCDEFG", "2026-11-27 12:03:00", ["Lost"], 0, "original note is missing"],
		["topics/project-app/ios.sync-conflict-20261127-120200-ABCDEFG.md", "topics/project-app/ios.md", "ABCDEFG", "2026-11-27 12:02:00", [], 0, undefined],
	]);
	const lines = conflictLines(copies).join("\n");
	expect(lines).toContain('1 lesson(s) only in the copy: "Only in the copy zebra"; 1 lesson(s) with a different body');
	expect(lines).toContain("ios.sync-conflict-20261127-120200-ABCDEFG.md (device ABCDEFG; 2026-11-27 12:02:00; nothing that the original lacks)");
	expect(conflictWarning(env.dir)).toContain("Warning: sync conflict copies");
	expect(conflictWarning(recordEnv("no-conflicts").dir)).toBe("");

	// The copies stay out of search, topic lists and the index.
	expect(listTopics(env.dir)).toEqual(["git-worktree", "project-app/ios"]);
	expect(new TopicCache().list(env.dir).map((t) => t.topic)).toEqual(["git-worktree", "project-app/ios"]);
	expect(searchLessons(env.dir, { query: "zebra" })).toContain("일치하는 교훈이 없습니다");
	await rebuildIndex(await prepareDirs(env.vaultPath, env.dir));
	const index = fs.readFileSync(path.join(env.dir, "AUTOLEARN.md"), "utf8");
	expect(index).toContain("주제 2개 · 교훈 2개");
	expect(index).not.toContain("sync-conflict");
	// Nothing is removed or merged.
	expect(findConflictCopies(env.dir)).toHaveLength(4);
});

test("notesSignature changes when a note is replaced, even with an older mtime", () => {
	const env = recordEnv("signature");
	const topics = mkdir(path.join(env.dir, "topics"));
	const note = path.join(topics, "a.md");
	fs.writeFileSync(note, "# a\n\n## x\n*m*\n\none\n");
	const t = new Date(2026, 0, 2);
	fs.utimesSync(note, t, t);
	const before = notesSignature(env.dir);
	fs.writeFileSync(note, "# a\n\n## x\n*m*\n\ntwo\n");
	const older = new Date(2026, 0, 1);
	fs.utimesSync(note, older, older);
	expect(notesSignature(env.dir)).not.toBe(before);
	expect(notesSignature(recordEnv("signature-empty").dir)).toBe("");
});

test.each([
	["unclosed frontmatter", "---\ndescription: x\n# git-worktree\n\n## Old\n*m*\n\nbody\n"],
	["missing H1", "---\ndescription: x\n---\nhand-written preface\n\n## Old\n*m*\n\nbody\n"],
])("record refuses to rewrite a note with %s instead of dropping text", async (_name, text) => {
	const env = recordEnv(`malformed-${_name.replace(/\s/g, "-")}`);
	const file = path.join(mkdir(path.join(env.dir, "topics")), `${add.topic}.md`);
	fs.writeFileSync(file, text);
	await expect(recordLesson(env, { ...add, title: "New" })).rejects.toThrow(/before `# <topic>`/);
	expect(fs.readFileSync(file, "utf8")).toBe(text);
});

test("record refuses a FIFO note without blocking", async () => {
	const env = recordEnv("fifo");
	const file = path.join(mkdir(path.join(env.dir, "topics")), `${add.topic}.md`);
	execFileSync("mkfifo", [file]);
	await expect(recordLesson(env, add)).rejects.toThrow(/not a regular file/);
	expect(readNotes(env.dir)).toEqual([]);
});

test("move: keeps the meta line, needs a description for a new topic, refuses clashes, removes an emptied topic", async () => {
	const env = recordEnv("move");
	await recordLesson(env, add);
	await recordLesson(env, { ...add, title: "Second", description: undefined });
	const moveInput = { action: "move", topic: add.topic, title: "save THE workspace", toTopic: "herdr-worktree" } as const;
	await expect(recordLesson(env, moveInput)).rejects.toThrow(/"herdr-worktree" is new; "description" is required/);
	await expect(recordLesson(env, { ...moveInput, toTopic: undefined })).rejects.toThrow(/toTopic.*required/);
	await expect(recordLesson(env, { ...moveInput, toTopic: add.topic })).rejects.toThrow(/both the source and the destination/);
	const moved = await recordLesson({ ...env, now: new Date(2030, 0, 1) }, { ...moveInput, description: "Herdr worktrees" });
	expect(moved.message).toContain('Moved lesson "Save the workspace" from "git-worktree" to "herdr-worktree"');
	const byTopic = Object.fromEntries(readNotes(env.dir).map((n) => [n.topic, n]));
	expect(byTopic["herdr-worktree"]).toMatchObject({
		description: "Herdr worktrees",
		lessons: [{ title: add.title, meta: "2026-11-25 · alpha · devbox", body: add.body }],
	});
	expect(byTopic["git-worktree"].lessons.map((l) => l.title)).toEqual(["Second"]);
	await recordLesson(env, { ...add, title: "Second", description: undefined, topic: "herdr-worktree", body: "같은 제목" });
	await expect(recordLesson(env, { ...moveInput, title: "Second" })).rejects.toThrow(/already exists in "herdr-worktree"/);
	await recordLesson(env, { action: "delete", topic: "herdr-worktree", title: "Second" });
	await recordLesson(env, { ...moveInput, title: "Second" });
	expect(fs.existsSync(path.join(env.dir, "topics", "git-worktree.md"))).toBe(false);
	expect(readNotes(env.dir).map((n) => [n.topic, n.lessons.length])).toEqual([["herdr-worktree", 2]]);
	expect(fs.readFileSync(path.join(env.dir, "AUTOLEARN.md"), "utf8")).not.toContain("[git-worktree]");
});

test("move: opposite moves at the same time both complete", async () => {
	const env = recordEnv("move-opposite");
	await recordLesson(env, { ...add, topic: "a-topic", title: "From A" });
	await recordLesson(env, { ...add, topic: "b-topic", title: "From B" });
	await recordLesson(env, { ...add, topic: "a-topic", title: "Stay A", description: undefined });
	await recordLesson(env, { ...add, topic: "b-topic", title: "Stay B", description: undefined });
	await Promise.all([
		recordLesson(env, { action: "move", topic: "a-topic", title: "From A", toTopic: "b-topic" }),
		recordLesson(env, { action: "move", topic: "b-topic", title: "From B", toTopic: "a-topic" }),
	]);
	const titles = Object.fromEntries(readNotes(env.dir).map((n) => [n.topic, n.lessons.map((l) => l.title).sort()]));
	expect(titles).toEqual({ "a-topic": ["From B", "Stay A"], "b-topic": ["From A", "Stay B"] });
});

test("search: an empty query with a topic lists that topic's titles and dates", () => {
	const dir = fixture("search-titles");
	writeTopic(dir, "git", "Git", [lesson("First", "본문"), { title: "No date", meta: "", body: "본문" }]);
	expect(searchLessons(dir, { query: "  ", topic: "GIT" })).toBe("git (2) — Git\n- First (2026-11-25)\n- No date (날짜 없음)");
	expect(searchLessons(dir, { query: "", topic: "missing" })).toBe('주제 "missing"가 없습니다.');
});

test("AUTOLEARN.md lists topics in common and project tables plus the most recent lessons, not every title", () => {
	const note = (topic: string, description: string, dates: string[]): Note => ({
		topic, description, frontExtra: [], intro: "",
		lessons: dates.map((d, i) => ({ title: `${topic} 교훈 ${i}`, meta: `${d} · p · h`, body: "본문" })),
	});
	const notes = [
		note("herdr", "Herdr | 운영", ["2026-01-01", "2026-03-01"]),
		note("proj-app", "앱", Array.from({ length: 30 }, () => "2025-12-31")),
		note("herdr-cli", "CLI", ["2026-02-01"]),
	];
	const text = renderIndex(notes);
	expect(text).toContain("주제 3개 · 교훈 33개 · 마지막 기록 2026-03-01");
	const recent = text.split("## 최근 기록\n\n")[1].split("\n\n")[0].split("\n");
	expect(recent).toHaveLength(15);
	expect(recent.slice(0, 3)).toEqual([
		"- 2026-03-01 [herdr](topics/herdr.md) › [herdr 교훈 1](topics/herdr.md#herdr%20교훈%201)",
		"- 2026-02-01 [herdr-cli](topics/herdr-cli.md) › [herdr-cli 교훈 0](topics/herdr-cli.md#herdr-cli%20교훈%200)",
		"- 2026-01-01 [herdr](topics/herdr.md) › [herdr 교훈 0](topics/herdr.md#herdr%20교훈%200)",
	]);
	expect(text).toContain([
		"## 공통 주제 (2)", "", "| 주제 | 교훈 | 최근 | 설명 |", "| --- | ---: | --- | --- |",
		"| [herdr](topics/herdr.md) | 2 | 2026-03-01 | Herdr \\| 운영 |",
		"| [herdr-cli](topics/herdr-cli.md) | 1 | 2026-02-01 | CLI |",
	].join("\n"));
	expect(text).toContain("## 프로젝트 주제 (1)\n\n| 주제 | 교훈 | 최근 | 설명 |\n| --- | ---: | --- | --- |\n| [proj-app](topics/proj-app.md) | 30 | 2025-12-31 | 앱 |");
	// Old lessons appear only through their topic row.
	expect(text.match(/proj-app 교훈/g)?.length ?? 0).toBeLessThan(15);
});

test("audit: finds big notes, similar lessons by content even with different titles, and small stale cross-project topics", () => {
	const now = new Date(2026, 11, 1);
	const mk = (topic: string, lessons: Note["lessons"]): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons });
	const at = (title: string, date: string, body: string) => ({ title, meta: `${date} · p · h`, body });
	const big = mk("proj-big", Array.from({ length: 30 }, (_, i) => at(createHash("sha256").update(String(i)).digest("hex").slice(0, 16), "2026-11-30", "교".repeat(400))));
	const signing = at("첫 실기기 빌드가 서명에서 멈추면 재시도한다", "2026-11-30", "새 워크트리의 첫 실기기 설치는 codesign이 프로비저닝 프로필을 늦게 받아 실패하므로 같은 명령을 다시 실행한다.");
	const notes = [
		big,
		mk("ios", [
			at("새 워크트리의 첫 iOS 실기기 실행이 실패하면 한 번 더 실행한다", "2026-11-30", "새 워크트리에서 처음 실기기에 설치하면 codesign 단계가 프로비저닝 프로필을 늦게 받아 실패한다. 같은 명령을 한 번 더 실행하면 통과한다."),
			at("시뮬레이터 로그는 simctl spawn으로 본다", "2026-11-30", "xcrun simctl spawn booted log stream으로 앱 로그를 실시간으로 본다."),
			at("새 워크트리의 첫 iOS 시뮬레이터 실행은 부팅을 기다린다", "2026-11-30", "simctl bootstatus가 끝난 뒤에 앱을 설치한다."),
		]),
		mk("proj-ios", [signing]),
		mk("ssh", [at("SSH 키는 에이전트로 넘긴다", "2026-10-01", "ssh -A 대신 ForwardAgent를 호스트별로 켠다.")]),
		mk("fresh", [at("방금 만든 주제", "2026-11-25", "새 주제는 2주 동안 정리 대상에서 뺀다.")]),
		mk("proj-old", [at("프로젝트 주제는 작아도 괜찮다", "2026-01-01", "프로젝트 주제는 small 검사에서 제외한다.")]),
	];
	expect(Buffer.byteLength(serializeNote(big))).toBeGreaterThan(NOTE_WARN_BYTES);
	expect(titleSimilarity(notes[1].lessons[0].title, signing.title)).toBeLessThan(0.3);
	const findings = auditLessons(notes, now);
	expect(findings.filter((f) => f.kind === "big")).toEqual([{ kind: "big", topic: "proj-big", bytes: Buffer.byteLength(serializeNote(big)), count: 30 }]);
	const similar = findings.filter((f) => f.kind === "similar");
	// Same content under different titles is found; titles alike with different content are not.
	expect(similar).toHaveLength(1);
	expect(similar[0]).toMatchObject({ a: { topic: "ios", title: notes[1].lessons[0].title }, b: { topic: "proj-ios" } });
	expect(findings.filter((f) => f.kind === "small")).toEqual([{ kind: "small", topic: "ssh", count: 1, newest: "2026-10-01" }]);
	// A reviewed pair comes back once either lesson changes.
	const reviewed = { last: now.toISOString(), host: "h", reviewed: findings.map(findingKey) };
	expect(pendingFindings(findings, reviewed).filter((f) => f.kind === "similar")).toEqual([]);
	const edited = notes.map((n) => (n.topic === "proj-ios" ? mk("proj-ios", [{ ...signing, body: `${signing.body} 두 번째도 실패하면 Xcode에서 프로필을 내려받는다.` }]) : n));
	const again = auditLessons(edited, now).filter((f) => f.kind === "similar");
	expect(again).toHaveLength(1);
	expect(pendingFindings(again, reviewed)).toEqual(again);
	expect(titleSimilarity("같은 제목", "같은  제목!")).toBe(1);
	expect(titleSimilarity("", "x")).toBe(0);
});

test("closest pairs: only lessons that are each other's closest, at or above the cosine", () => {
	// a-b are each other's closest; c's closest is b but b's is a; d is alone.
	const v = (x: number, y: number, z = 0) => [x, y, z];
	const vectors = [v(1, 0), v(0.99, 0.14), v(0.9, 0.44), v(0, 0, 1)];
	const pairs = closestPairs(vectors, 0.5);
	expect(pairs.map(({ i, j }) => [i, j])).toEqual([[0, 1]]);
	expect(pairs[0].cos).toBeCloseTo(0.99, 2);
	// Unnormalized vectors give the same pairs.
	expect(closestPairs(vectors.map((x) => x.map((y) => y * 7)), 0.5).map(({ i, j }) => [i, j])).toEqual([[0, 1]]);
	expect(closestPairs(vectors, 0.995)).toEqual([]);
	expect(closestPairs([v(1, 0)])).toEqual([]);
	expect(MEANING_PAIR_COS).toBe(0.88);
});

test("audit: with vectors, closest pairs by meaning are added to the word pairs and say so", () => {
	const now = new Date(2026, 11, 1);
	const mk = (topic: string, lessons: Note["lessons"]): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons });
	const at = (title: string, body: string) => ({ title, meta: "2026-11-30 · p · h", body });
	const notes = [
		mk("tailnet", [
			at("원격 로그인 셸이 fish인 호스트에는 명령을 sh -c로 감싼다", "fish는 bash 문법을 못 읽는다."),
			at("fish 기기에는 bash -s로 스크립트를 보낸다", "표준 입력으로 넘긴다."),
		]),
		mk("ios", [
			at("첫 실기기 빌드가 서명에서 멈추면 재시도한다", "codesign 프로비저닝 프로필 재시도 실기기"),
			at("새 워크트리의 첫 실기기 실행은 서명 때문에 다시 한다", "codesign 프로비저닝 프로필 재시도 실기기"),
		]),
		mk("misc", [at("날씨", "비가 온다.")]),
	];
	const wordsOnly = auditLessons(notes, now).filter((f) => f.kind === "similar");
	expect(wordsOnly).toHaveLength(1);
	expect(wordsOnly[0]).toMatchObject({ a: { topic: "ios" }, b: { topic: "ios" } });
	expect("meaning" in wordsOnly[0]).toBe(false);
	// The fish pair shares few words but its vectors are each other's closest; the ios pair is found both ways.
	const vectors = [[1, 0, 0, 0], [0.95, 0.31, 0, 0], [0, 0, 1, 0], [0, 0, 0.96, 0.28], [0, 1, 0, 0]];
	const both = auditLessons(notes, now, { vectors }).filter((f) => f.kind === "similar");
	expect(both.map((f) => (f.kind === "similar" ? [f.a.topic, f.b.topic, f.meaning !== undefined] : []))).toEqual([
		["ios", "ios", true],
		["tailnet", "tailnet", true],
	]);
	const fish = both[1] as Extract<typeof both[number], { kind: "similar" }>;
	expect(fish.score).toBeLessThan(0.22);
	expect(findingLine(fish)).toMatch(/^- similar \(0\.\d\d, meaning 0\.95\): `tailnet`/);
	// The key ignores the scores, so a pair reviewed by words stays reviewed when meaning finds it too.
	expect(findingKey(both[0])).toBe(findingKey(wordsOnly[0]));
	// Vectors that do not match the lessons are ignored.
	expect(auditLessons(notes, now, { vectors: vectors.slice(1) }).filter((f) => f.kind === "similar")).toEqual(wordsOnly);
});

test("audit: reviewed pairs are returned but do not use up maxPairs, so later pairs come up in later runs", () => {
	const mk = (topic: string, lessons: Note["lessons"]): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons });
	// Six lessons in three pairs that share two words; each lesson also has a word of its own.
	const body = (k: number) => `pair${Math.floor(k / 2)}word shared${Math.floor(k / 2)}term own${k}word`;
	const notes = [mk("t", Array.from({ length: 6 }, (_, k) => ({ title: `제목${k}`, meta: "2026-11-30 · p · h", body: body(k) })))];
	const all = auditLessons(notes, new Date(2026, 11, 1)).filter((f) => f.kind === "similar");
	expect(all).toHaveLength(3);
	const first = auditLessons(notes, new Date(2026, 11, 1), { maxPairs: 1 }).filter((f) => f.kind === "similar");
	expect(first).toHaveLength(1);
	const reviewed = new Set(first.map(findingKey));
	const second = auditLessons(notes, new Date(2026, 11, 1), { maxPairs: 1, reviewed }).filter((f) => f.kind === "similar");
	expect(second).toHaveLength(2);
	expect(second.filter((f) => !reviewed.has(findingKey(f)))).toHaveLength(1);
	expect(pendingFindings(second, { last: "x", host: "h", reviewed: [...reviewed] })).toHaveLength(1);
});

test("tidy claim: a run without vectors keeps the pairs that meaning found and were reviewed, until a lesson changes", async () => {
	const mk = (topic: string, lessons: Note["lessons"]): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons });
	const at = (title: string, body: string) => ({ title, meta: "2026-11-30 · p · h", body });
	const notes = [
		mk("tailnet", [at("원격 명령 감싸기|호스트", "로그인 셸 문법 차이 때문이다."), at("스크립트는 표준 입력으로 보낸다", "여러 줄 작업에 쓴다.")]),
		mk("misc", [at("날씨", "비가 온다.")]),
	];
	const vectors = [[1, 0], [0.95, 0.31], [0, 1]];
	const day1 = auditLessons(notes, new Date(2026, 11, 1), { vectors });
	const pairKey = findingKey(day1.find((f) => f.kind === "similar")!);
	const env = recordEnv("tidy-keep");
	const dirs = await prepareDirs(env.vaultPath, env.dir);
	await markReviewed(dirs, "h", day1);
	// Day 2 runs without vectors: the pair is not found, but its key stays reviewed.
	const day2 = auditLessons(notes, new Date(2026, 11, 2));
	expect(day2.filter((f) => f.kind === "similar")).toEqual([]);
	await markReviewed(dirs, "h", day2, new Date(2026, 11, 2), stillReviewed(notes, readTidyState(dirs.dir)!.reviewed));
	expect(readTidyState(dirs.dir)!.reviewed).toContain(pairKey);
	// Day 3 has vectors again: nothing new to review.
	expect(pendingFindings(auditLessons(notes, new Date(2026, 11, 3), { vectors }), readTidyState(dirs.dir)).filter((f) => f.kind === "similar")).toEqual([]);
	// An edited or deleted lesson drops the key; other keys are left out too.
	const edited = [mk("tailnet", [notes[0].lessons[0], at("스크립트는 표준 입력으로 보낸다", "바뀐 본문")]), notes[1]];
	expect(stillReviewed(edited, [pairKey])).toEqual([]);
	expect(stillReviewed([notes[1]], [pairKey])).toEqual([]);
	expect(stillReviewed(notes, [pairKey, "big:tailnet", "small:misc:1"])).toEqual([pairKey]);
});

test("tidy state: due once a day, claimed findings stop counting except notes still too big", async () => {
	const env = recordEnv("tidy-state");
	const dirs = await prepareDirs(env.vaultPath, env.dir);
	expect(readTidyState(dirs.dir)).toBeUndefined();
	expect(tidyDue(undefined)).toBe(true);
	const findings = [
		{ kind: "big", topic: "proj-big", bytes: 30000, count: 30 },
		{ kind: "small", topic: "ssh", count: 1, newest: "2026-10-01" },
		{ kind: "similar", a: { topic: "b", title: "y" }, b: { topic: "a", title: "x" }, score: 0.5, rev: "0123abcd" },
	] as const;
	const now = new Date(2026, 10, 25, 12);
	await markReviewed(dirs, "laptop", [...findings], now);
	const state = readTidyState(dirs.dir)!;
	expect(state).toEqual({ last: now.toISOString(), host: "laptop", reviewed: [...findings].map(findingKey).sort() });
	expect(findingKey(findings[2])).toBe(findingKey({ ...findings[2], a: findings[2].b, b: findings[2].a }));
	expect(tidyDue(state, new Date(now.getTime() + 23 * 3600_000))).toBe(false);
	expect(tidyDue(state, new Date(now.getTime() + 24 * 3600_000))).toBe(true);
	const newSmall = { kind: "small", topic: "ssh", count: 2, newest: "2026-10-02" } as const;
	expect(pendingFindings([...findings, newSmall], state)).toEqual([findings[0], newSmall]);
	fs.writeFileSync(path.join(dirs.dir, ".autolearn-tidy.json"), "not json");
	expect(readTidyState(dirs.dir)).toBeUndefined();
});

test("group topics: record, search, list, move from a flat note, archive and prune inside a group directory", async () => {
	const env = recordEnv("groups");
	await recordLesson(env, { ...add, topic: "proj-app-device", title: "Flat", description: "Old flat topic" });
	await recordLesson(env, { ...add, topic: "proj-app/ios", title: "Sign", description: "iOS 서명" });
	expect(fs.existsSync(path.join(env.dir, "topics", "proj-app", "ios.md"))).toBe(true);
	const cache = new TopicCache();
	expect(cache.list(env.dir).map((t) => t.topic)).toEqual(["proj-app-device", "proj-app/ios"]);
	await recordLesson(env, { ...add, topic: "proj-app/i18n", title: "Keys", description: "번역" });
	// A new file inside an existing group directory is seen without a topics/ mtime change.
	expect(cache.list(env.dir).map((t) => t.topic)).toEqual(["proj-app-device", "proj-app/i18n", "proj-app/ios"]);
	await recordLesson(env, { action: "move", topic: "proj-app-device", title: "Flat", toTopic: "proj-app/device", description: "기기" });
	expect(fs.existsSync(path.join(env.dir, "topics", "proj-app-device.md"))).toBe(false);
	expect(readNotes(env.dir).map((n) => n.topic)).toEqual(["proj-app/device", "proj-app/i18n", "proj-app/ios"]);
	expect(hits(searchLessons(env.dir, { query: "workspace", topic: "proj-app" }))).toHaveLength(3);
	expect(searchLessons(env.dir, { query: "", topic: "proj-app" })).toContain("proj-app/ios (1) — iOS 서명\n- Sign (2026-11-25)");
	expect(fs.readFileSync(path.join(env.dir, "AUTOLEARN.md"), "utf8")).toContain("| [proj-app/ios](topics/proj-app/ios.md) | 1 |");
	for (const [topic, title] of [["proj-app/device", "Flat"], ["proj-app/i18n", "Keys"], ["proj-app/ios", "Sign"]])
		await recordLesson(env, { action: "delete", topic, title });
	expect(fs.existsSync(path.join(env.dir, "topics", "proj-app"))).toBe(false);
	expect(fs.readFileSync(path.join(env.dir, "archive", "proj-app", "ios.md"), "utf8")).toContain("## Sign");
	await expect(recordLesson(env, { ...add, topic: "a/b/c" })).rejects.toThrow(/Invalid topic/);
	await expect(recordLesson(env, { ...add, topic: "../x" })).rejects.toThrow(/Invalid topic/);
});

test("group topics: a symlinked group directory is skipped on read and refused on write", async () => {
	const env = recordEnv("group-symlink");
	await recordLesson(env, add);
	const outside = fixture("group-outside");
	fs.writeFileSync(path.join(outside, "x.md"), "---\ndescription: d\n---\n# g/x\n\n## leaked zebra\n");
	fs.symlinkSync(outside, path.join(env.dir, "topics", "g"), "dir");
	expect(readNotes(env.dir).map((n) => n.topic)).toEqual([add.topic]);
	expect(searchLessons(env.dir, { query: "zebra" })).not.toContain("leaked");
	await expect(recordLesson(env, { ...add, topic: "g/x", title: "New" })).rejects.toThrow(/symlink|not a directory/);
	expect(fs.readFileSync(path.join(outside, "x.md"), "utf8")).toContain("leaked zebra");
});

test("the text \"null\" for description or toTopic counts as absent, and a stored null description reads as empty", async () => {
	const env = recordEnv("null-args");
	await recordLesson(env, add);
	await recordLesson(env, { ...add, title: "Other", description: "null" });
	await recordLesson(env, { ...add, action: "replace", description: " NULL " });
	expect(readNotes(env.dir)[0].description).toBe(add.description);
	await expect(recordLesson(env, { ...add, topic: "fresh", description: "null" })).rejects.toThrow(/description.*required/);
	await expect(recordLesson(env, { action: "move", topic: add.topic, title: add.title, toTopic: "null" })).rejects.toThrow(/toTopic.*required/);
	expect(parseNote("---\ndescription: null\n---\n# x\n", "x").description).toBe("");
});

test("reserved topic names: null, none and undefined (any case, also as a group) are refused when a note is created, but an existing note of that name can be moved away or removed", async () => {
	const env = recordEnv("reserved");
	await recordLesson(env, add);
	for (const name of ["none", "NULL", " Undefined ", "none/general", "null/x"]) {
		await expect(recordLesson(env, { ...add, topic: name, title: "New", description: "d" })).rejects.toThrow(/reserved/);
		// A flat toTopic of that name already counts as absent ("toTopic is required"); a group of that name reaches the check.
		await expect(recordLesson(env, { action: "move", topic: add.topic, title: add.title, toTopic: name, description: "d" })).rejects.toThrow(name.includes("/") ? /reserved/ : /toTopic.*required/);
	}
	const names = [add.topic, "proj-a", "proj-a-ios"];
	expect(() => planRename(names, add.topic, "none")).toThrow(/reserved/);
	expect(() => planRename(names, "proj-a", "Undefined")).toThrow(/reserved/);
	expect(() => planGroup(names, "proj-a", "null")).toThrow(/reserved/);
	// Only the whole name or the group is reserved: a member called "none" inside a group is searched as "project-a/none".
	expect(planGroup(names, "proj-a", "project-a", "none")[0].to).toBe("project-a/none");
	expect(fs.existsSync(path.join(env.dir, "topics", "none.md"))).toBe(false);
	// Similar but different names stay valid.
	expect(planRename(names, add.topic, "nonexistent")).toEqual([{ from: add.topic, to: "nonexistent" }]);
	await recordLesson(env, { ...add, topic: "none-of-it", title: "Fine", description: "d" });
	await recordLesson(env, { ...add, topic: "nil", title: "Nil is a topic", description: "d" });
	// A note an older version created as topics/none.md is still reachable for clean-up.
	const legacy = path.join(env.dir, "topics", "none.md");
	fs.writeFileSync(legacy, fs.readFileSync(path.join(env.dir, "topics", "nil.md"), "utf8").replace("# nil", "# none"));
	await recordLesson(env, { ...add, action: "replace", topic: "none", title: "Nil is a topic", body: "- rule: x\n- why: y\n- how to apply: z" });
	expect(planRename(["none"], "none", "kept")).toEqual([{ from: "none", to: "kept" }]);
	await recordLesson(env, { action: "move", topic: "none", title: "Nil is a topic", toTopic: "kept", description: "d" });
	expect(fs.existsSync(legacy)).toBe(false);
	await recordLesson(env, { action: "delete", topic: "kept", title: "Nil is a topic" });
});

test("project topic: projectTopics overrides project-<slug>; the prompt puts the project's subtopics first and points to them", () => {
	const cfg = parseConfig({ projectTopics: { "/w/photo_app_v2": "Photo-App", "/w/bad": "a/b", "/w/empty": "", "/w/none": "None", "/w/null": "null" } });
	// A reserved name would make every lesson recorded for the project fail, so the setting is ignored.
	expect(cfg.projectTopics).toEqual({ "/w/photo_app_v2": "photo-app" });
	expect(projectTopic("/w/photo_app_v2", cfg.projectTopics)).toBe("photo-app");
	expect(projectTopic("/w/photo_app_v2")).toBe("project-photo-app-v2");
	// While only the legacy name exists, it is kept; once the new name exists, the new one wins.
	expect(projectTopic("/w/photo_app_v2", {}, ["proj-photo-app-v2-device", "herdr"])).toBe("proj-photo-app-v2");
	expect(projectTopic("/w/photo_app_v2", {}, ["proj-photo-app-v2", "project-photo-app-v2/ios"])).toBe("project-photo-app-v2");
	expect(projectTopic("/w/" + "a".repeat(60))).toBe("project-" + "a".repeat(40));
	const t = (topic: string, count = 1) => ({ topic, description: `${topic} 설명`, count, bytes: 0 });
	const topics = [t("herdr", 50), t("photo-app/ios"), t("photo-app/device"), t("photo-app-legacy"), t("photo-apps")];
	expect(ownTopics(topics, "photo-app").map((x) => x.topic)).toEqual(["photo-app-legacy", "photo-app/device", "photo-app/ios"]);
	const block = buildPromptBlock({ vault: "v", dir: "/d", topics, projectTopic: "photo-app" });
	expect(block).toContain("이 프로젝트에만 쓰이면 `photo-app` 하위 주제 가운데 내용에 맞는 것을 쓰고, 맞는 것이 없으면 `photo-app/<영역>`을 새로 만든다.");
	expect(block).toContain("여러 프로젝트가 쓰는 도구·서비스의 교훈은 공통 주제 가운데 맞는 주제에 기록하고");
	expect(block.split("\n\n")[1].split("\n")).toEqual([
		"이 프로젝트의 주제:",
		"- photo-app-legacy (1) — photo-app-legacy 설명",
		"- photo-app/device (1) — photo-app/device 설명",
		"- photo-app/ios (1) — photo-app/ios 설명",
		"공통 주제:",
		"- herdr (50) — herdr 설명",
		"- photo-apps (1) — photo-apps 설명",
	]);
	const single = buildPromptBlock({ vault: "v", dir: "/d", topics: [t("herdr")], projectTopic: "proj-x" });
	expect(single).toContain("이 프로젝트에만 쓰이면 `proj-x`을 쓰고, 이 주제가 커지면 `proj-x/<영역>` 하위 주제로 나눈다.");
});

test("project topics: project-* and legacy proj-* both count as project topics in AUTOLEARN.md and tidy", () => {
	expect(["project-a", "project-a/ios", "proj-b", "proj-b/x", "projector", "herdr"].map(isProjectTopic)).toEqual([true, true, true, true, false, false]);
	const mk = (topic: string): Note => ({ topic, description: "d", frontExtra: [], intro: "", lessons: [{ title: `${topic} t`, meta: "2026-01-01 · p · h", body: "b" }] });
	const text = renderIndex([mk("project-a"), mk("proj-b"), mk("herdr")]);
	expect(text).toContain("## 공통 주제 (1)");
	expect(text).toContain("## 프로젝트 주제 (2)");
	const small = auditLessons([mk("project-a"), mk("proj-b"), mk("herdr")], new Date(2026, 5, 1)).filter((f) => f.kind === "small");
	expect(small.map((f) => (f as { topic: string }).topic)).toEqual(["herdr"]);
});

test("rename: plans for a topic, a group, gathering a prefix into a group, and the proj- → project- migration", () => {
	const names = ["proj-app", "proj-app-device", "proj-app-device-ios", "proj-app/old", "proj-other", "herdr"];
	expect(planRename(names, "herdr", "herdr/general")).toEqual([{ from: "herdr", to: "herdr/general" }]);
	expect(planRename(names, "proj-app", "x")).toEqual([{ from: "proj-app", to: "x" }]);
	expect(planRename(["g/a", "g/b"], "g", "h")).toEqual([{ from: "g/a", to: "h/a" }, { from: "g/b", to: "h/b" }]);
	expect(() => planRename(["g/a"], "g", "h/x")).toThrow(/group name/);
	expect(() => planRename(names, "missing", "x")).toThrow(/does not exist/);
	expect(planGroup(names, "proj-app", "project-app")).toEqual([
		{ from: "proj-app", to: "project-app/general" },
		{ from: "proj-app-device", to: "project-app/device" },
		{ from: "proj-app-device-ios", to: "project-app/device-ios" },
	]);
	expect(planGroup(names, "proj-app", "project-app", "overview")[0].to).toBe("project-app/overview");
	expect(planPrefixMigration(names)).toEqual([
		{ from: "proj-app", to: "project-app" },
		{ from: "proj-app-device", to: "project-app-device" },
		{ from: "proj-app-device-ios", to: "project-app-device-ios" },
		{ from: "proj-app/old", to: "project-app/old" },
		{ from: "proj-other", to: "project-other" },
	]);
	expect(() => planPrefixMigration([`proj-${"a".repeat(43)}`])).toThrow(/longer than 48/);
});

test("rename: rewrites notes under new names with the H1 updated, moves archives, and refuses collisions without changes", async () => {
	const env = recordEnv("rename");
	for (const topic of ["proj-app", "proj-app-device", "proj-app-i18n"]) await recordLesson(env, { ...add, topic, description: `${topic} 설명` });
	await recordLesson(env, { ...add, topic: "proj-app-i18n", title: "Gone", description: undefined });
	await recordLesson(env, { action: "delete", topic: "proj-app-i18n", title: "Gone" });
	await recordLesson(env, { ...add, topic: "project-app/i18n", description: "겹치는 주제" });
	const dirs = await prepareDirs(env.vaultPath, env.dir);
	const before = listTopics(dirs.dir);
	await expect(renameTopics(dirs, planGroup(before, "proj-app", "project-app"))).rejects.toThrow(/"project-app\/i18n" already exists; nothing was renamed/);
	expect(listTopics(dirs.dir)).toEqual(before);
	await recordLesson(env, { action: "delete", topic: "project-app/i18n", title: add.title });
	const done = await renameTopics(dirs, planGroup(listTopics(dirs.dir), "proj-app", "project-app"));
	expect([...done].sort()).toEqual(["proj-app → project-app/general", "proj-app-device → project-app/device", "proj-app-i18n → project-app/i18n"]);
	expect(listTopics(dirs.dir)).toEqual(["project-app/device", "project-app/general", "project-app/i18n"]);
	const text = fs.readFileSync(path.join(env.dir, "topics", "project-app", "device.md"), "utf8");
	expect(text).toContain("description: proj-app-device 설명\n---\n# project-app/device\n");
	expect(text).toContain(`## ${add.title}\n*2026-11-25 · alpha · devbox*`);
	// Both archives (the one deleted under the old name and the one under the new name) end up in one file.
	const merged = fs.readFileSync(path.join(env.dir, "archive", "project-app", "i18n.md"), "utf8");
	expect(merged.match(/^## /gm)).toHaveLength(2);
	expect(merged).toContain("## Gone");
	expect(fs.existsSync(path.join(env.dir, "archive", "proj-app-i18n.md"))).toBe(false);
	expect(fs.readFileSync(path.join(env.dir, "AUTOLEARN.md"), "utf8")).toContain("| [project-app/general](topics/project-app/general.md) | 1 |");
	await renameTopics(dirs, planRename(listTopics(dirs.dir), "project-app", "project-web"));
	expect(listTopics(dirs.dir)).toEqual(["project-web/device", "project-web/general", "project-web/i18n"]);
	expect(fs.existsSync(path.join(env.dir, "topics", "project-app"))).toBe(false);
});

test("default vault: used for projects without a rule or choice, inferred from one agreed choice, and false keeps asking", () => {
	const vaults = { notes: "/v/notes", other: "/v/other", "work-docs": "/v/work" };
	const rules = [{ prefix: "/w/work/", vault: "work-docs", folder: "lessons", exclusive: true }];
	const on = (r: ReturnType<typeof resolveProject>) => (r.kind === "on" ? r.vault : r.kind);
	const cfg = parseConfig({ defaultVault: "notes", rules, projects: { "/p/off": false, "/p/other": "other" } });
	expect(on(resolveProject("/p/new", cfg, vaults))).toBe("notes");
	expect(on(resolveProject("/p/other", cfg, vaults))).toBe("other");
	expect(on(resolveProject("/p/off", cfg, vaults))).toBe("off");
	expect(on(resolveProject("/w/work/repo", cfg, vaults))).toBe("work-docs");
	// Configs from before defaultVault: one vault shared by every stored choice is the default.
	const legacy = parseConfig({ projects: { "/a": "notes", "/b": "notes", "/c": false } });
	expect(defaultVaultOf(legacy)).toBe("notes");
	expect(on(resolveProject("/p/new", legacy, vaults))).toBe("notes");
	expect(defaultVaultOf(parseConfig({ projects: { "/a": "notes", "/b": "other" } }))).toBeUndefined();
	expect(resolveProject("/p/new", parseConfig({ projects: { "/a": "notes", "/b": "other" } }), vaults)).toEqual({ kind: "ask" });
	// false means "no default": ask for every new project even if the stored choices agree.
	const asking = parseConfig({ defaultVault: false, projects: { "/a": "notes" } });
	expect(defaultVaultOf(asking)).toBeUndefined();
	expect(resolveProject("/p/new", asking, vaults)).toEqual({ kind: "ask" });
	// An exclusive vault cannot be the default for unruled projects.
	expect(resolveProject("/p/new", parseConfig({ defaultVault: "work-docs", rules }), vaults)).toMatchObject({ kind: "off" });
});

const worker = path.join(import.meta.dir, "fixtures", "record-worker.ts");

/** Run `workers` copies of the record worker, each with its own HOME and PI_CODING_AGENT_DIR. */
async function runWorkers(env: ReturnType<typeof recordEnv>, topic: string, mode: string, workers: number, each: number, toTopic = "") {
	const procs = Array.from({ length: workers }, (_, k) => {
		const home = mkdir(path.join(env.vaultPath, "..", `home-${path.basename(env.vaultPath)}-${k}`));
		return Bun.spawn([process.execPath, worker, env.vaultPath, env.dir, topic, `w${k}`, String(each), mode, toTopic], {
			stderr: "pipe",
			env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: path.join(home, "agent") },
		});
	});
	const out = await Promise.all(procs.map(async (p) => ({ code: await p.exited, err: await new Response(p.stderr).text() })));
	for (const o of out) expect(o.err).toBe("");
	expect(out.map((o) => o.code)).toEqual(Array(workers).fill(0));
}

test("record: concurrent processes writing one topic keep every lesson, whatever their HOME and agent dir", async () => {
	const env = recordEnv("record-cross-process");
	await recordLesson(env, add);
	const workers = 4;
	const each = 10;
	await runWorkers(env, add.topic, "add", workers, each);
	const titles = readNotes(env.dir, add.topic)[0].lessons.map((l) => l.title);
	expect(titles).toHaveLength(workers * each + 1);
	expect(new Set(titles).size).toBe(titles.length);
	// The index was rebuilt under the same lock, so it matches the final notes.
	expect(fs.readFileSync(path.join(env.dir, "AUTOLEARN.md"), "utf8")).toBe(renderIndex(readNotes(env.dir)));
	// No lock is left behind.
	expect(fs.readdirSync(env.dir).sort()).toEqual(["AUTOLEARN.md", "topics"]);
}, 60_000);

test("record: concurrent replace and delete keep every deleted lesson and every overwritten body in the archive", async () => {
	const env = recordEnv("record-cross-process-churn");
	await recordLesson(env, add);
	const workers = 3;
	const each = 6;
	await runWorkers(env, add.topic, "churn", workers, each);
	// Each worker adds `each` lessons, replaces each once and deletes the even ones.
	const left = readNotes(env.dir, add.topic)[0].lessons;
	expect(left).toHaveLength(1 + (workers * each) / 2);
	expect(left.filter((l) => l.title !== add.title).every((l) => l.body.endsWith("고친 본문"))).toBe(true);
	const archive = fs.readFileSync(path.join(env.dir, "archive", `${add.topic}.md`), "utf8");
	expect(archive.match(/지움 \d{4}-\d{2}-\d{2}\*$/gm)).toHaveLength((workers * each) / 2);
	const before = archive.match(/고침 \d{4}-\d{2}-\d{2}\*$/gm) ?? [];
	expect(before).toHaveLength(workers * each);
	for (let k = 0; k < workers; k++) for (let i = 0; i < each; i++) expect(archive).toContain(`w${k}가 기록한 ${i}번째 교훈이다.`);
	expect(fs.readFileSync(path.join(env.dir, "AUTOLEARN.md"), "utf8")).toBe(renderIndex(readNotes(env.dir)));
}, 60_000);

test("record: concurrent moves between two topics and adds from other processes lose no lesson", async () => {
	const env = recordEnv("record-cross-process-move");
	await recordLesson(env, add);
	const workers = 3;
	const each = 5;
	// Every worker adds to `git-worktree` and moves each lesson to `other-topic` (which `add` creates once).
	await recordLesson(env, { ...add, topic: "other-topic", title: "Seed", description: "Other" });
	await runWorkers(env, add.topic, "move", workers, each, "other-topic");
	const titles = readNotes(env.dir).flatMap((n) => n.lessons.map((l) => l.title));
	expect(titles).toHaveLength(workers * each + 2);
	expect(new Set(titles).size).toBe(titles.length);
	expect(readNotes(env.dir, "other-topic")[0].lessons).toHaveLength(workers * each + 1);
}, 60_000);

test("record: a similar lesson added by two processes at once is accepted once, not twice", async () => {
	const env = recordEnv("record-cross-process-similar");
	await recordLesson(env, add);
	const results = await Promise.all(
		Array.from({ length: 2 }, (_, k) =>
			Bun.spawn([process.execPath, worker, env.vaultPath, env.dir, "second-topic", `s${k}`, "1", "similar"], { stderr: "pipe" }).exited,
		),
	);
	// The duplicate check and the write happen under one lock: exactly one of them wins.
	expect(results.slice().sort()).toEqual([0, 1]);
	expect(readNotes(env.dir, "second-topic")[0].lessons).toHaveLength(1);
}, 60_000);

const NO_TOPIC = ["null", "", "  ", "NULL", "undefined", "None", " Null\n"];

test("search: a missing topic and the texts null, undefined, none or blank all mean no topic", () => {
	const dir = fixture("search-no-topic");
	writeTopic(dir, "git", "Git", [lesson("First", "shared word"), { title: "Second", meta: "2026-11-26 · app · host", body: "shared word" }]);
	writeTopic(dir, "shell", "Shell", [lesson("Third", "shared word")]);
	const all = searchLessons(dir, { query: "shared" });
	expect(hits(all)).toHaveLength(3);
	for (const topic of NO_TOPIC) expect(searchLessons(dir, { query: "shared", topic })).toBe(all);
	expect(searchLessons(dir, { query: "shared", topic: undefined })).toBe(all);
	expect(hits(searchLessons(dir, { query: "shared", topic: "git" }))).toHaveLength(2);
	expect(hits(searchLessons(dir, { query: "shared", topic: " SHELL " }))).toEqual(["### shell › Third"]);
	// an empty query lists the titles with a topic; without one it behaves as it does without a topic
	const none = searchLessons(dir, { query: "" });
	for (const topic of NO_TOPIC) expect(searchLessons(dir, { query: "", topic })).toBe(none);
	expect(searchLessons(dir, { query: "", topic: "git" })).toStartWith("git (2)");
	expect(searchLessons(dir, { query: "", topic: "nope" })).toBe('주제 "nope"가 없습니다.');
});

test("search: topic and limit normalisation", () => {
	expect(searchTopic(" Git ")).toBe("git");
	for (const t of [undefined, null, 5, ...NO_TOPIC]) expect(searchTopic(t)).toBeUndefined();
	withLessonLimit(undefined, () => {
		expect(searchLimit(undefined)).toBe(5);
		for (const l of ["null", "", "  ", "undefined", null, NaN, Infinity, {}]) expect(searchLimit(l)).toBe(5);
	});
	withLessonLimit("0", () => {
		expect(searchLimit(undefined)).toBe(8);
		for (const l of ["null", "", "  ", "undefined", null, NaN, Infinity, {}]) expect(searchLimit(l)).toBe(8);
	});
	expect(searchLimit(3)).toBe(3);
	expect(searchLimit("3")).toBe(3);
	expect(searchLimit(100)).toBe(20);
	expect(searchLimit(0)).toBe(1);
});

// ---------------------------------------------------------------- rename safety, archive, action, tidy file, permissions

/** Two topics `proj-a` and `proj-b` (each with an archive entry) in a fresh folder. */
async function twoTopics(name: string) {
	const env = recordEnv(name);
	for (const topic of ["proj-a", "proj-b"]) {
		await recordLesson(env, { ...add, topic, description: `${topic} 설명` });
		await recordLesson(env, { ...add, topic, title: "Gone", description: undefined });
		await recordLesson(env, { action: "delete", topic, title: "Gone" });
	}
	return { env, dirs: await prepareDirs(env.vaultPath, env.dir) };
}

/** Every file under `dir` with its content, to compare before and after a refused call. */
function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (d: string) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const f = path.join(d, e.name);
			if (e.isDirectory()) walk(f);
			else out[path.relative(dir, f)] = e.isSymbolicLink() ? `-> ${fs.readlinkSync(f)}` : fs.readFileSync(f, "utf8");
		}
	};
	walk(dir);
	return out;
}

test("rename: a problem in the second entry (symlinked target group) refuses the whole batch before the first change", async () => {
	const { env, dirs } = await twoTopics("rename-sym-group");
	const outside = mkdir(path.join(env.vaultPath, "outside"));
	fs.symlinkSync(outside, path.join(env.dir, "topics", "project-x"));
	const before = snapshot(env.dir);
	await expect(renameTopics(dirs, [{ from: "proj-a", to: "project-y/a" }, { from: "proj-b", to: "project-x/b" }])).rejects.toThrow(/project-x is not a directory/);
	expect(snapshot(env.dir)).toEqual(before);
	expect(fs.readdirSync(outside)).toEqual([]);
});

test("rename: duplicate sources, a bad or unlisted target and symlinks in the archive refuse before any change", async () => {
	const { env, dirs } = await twoTopics("rename-preflight");
	const before = snapshot(env.dir);
	const refused = async (plan: { from: string; to: string }[], re: RegExp) => {
		await expect(renameTopics(dirs, plan)).rejects.toThrow(re);
		expect(snapshot(env.dir)).toEqual(before);
	};
	await refused([{ from: "proj-a", to: "project-a" }, { from: "proj-a", to: "project-c" }], /named twice as a source/);
	await refused([{ from: "proj-a", to: "project-a" }, { from: "proj-b", to: "Project-B" }], /Invalid topic|exactly/);
	await refused([{ from: "proj-a", to: "project-a" }, { from: "proj-b", to: "null" }], /reserved/);
	// A symlink at the target path is not a listed topic, but it is not free either.
	fs.symlinkSync(path.join(env.vaultPath, "nowhere.md"), path.join(env.dir, "topics", "project-b.md"));
	before["topics/project-b.md"] = `-> ${path.join(env.vaultPath, "nowhere.md")}`;
	await refused([{ from: "proj-a", to: "project-a" }, { from: "proj-b", to: "project-b" }], /already exists and is not a usable note/);
	fs.rmSync(path.join(env.dir, "topics", "project-b.md"));
	delete before["topics/project-b.md"];
	// A hard-linked old archive is refused, as is a symlinked archive file or directory.
	const archive = path.join(env.dir, "archive");
	fs.linkSync(path.join(archive, "proj-b.md"), path.join(env.vaultPath, "elsewhere.md"));
	await refused([{ from: "proj-a", to: "project-a" }, { from: "proj-b", to: "project-b" }], /hard links/);
	fs.rmSync(path.join(env.vaultPath, "elsewhere.md"));
	fs.rmSync(path.join(archive, "proj-b.md"));
	fs.symlinkSync(path.join(env.vaultPath, "elsewhere.md"), path.join(archive, "proj-b.md"));
	fs.writeFileSync(path.join(env.vaultPath, "elsewhere.md"), "x");
	const withLink = snapshot(env.dir);
	await expect(renameTopics(dirs, [{ from: "proj-a", to: "project-a" }, { from: "proj-b", to: "project-b" }])).rejects.toThrow(/symlink/);
	expect(snapshot(env.dir)).toEqual(withLink);
	fs.rmSync(path.join(archive, "proj-b.md"));
	fs.renameSync(archive, path.join(env.vaultPath, "real-archive"));
	fs.symlinkSync(path.join(env.vaultPath, "real-archive"), archive);
	await expect(renameTopics(dirs, [{ from: "proj-a", to: "project-a" }])).rejects.toThrow(/is not a directory/);
	expect(listTopics(dirs.dir)).toEqual(["proj-a", "proj-b"]);
	expect(fs.readdirSync(path.join(env.vaultPath, "real-archive"))).toEqual(["proj-a.md"]);
});

test("rename: merging archives refuses an old archive without a lesson and an unclosed fence, and keeps the old archive", async () => {
	const { env, dirs } = await twoTopics("rename-archive-merge");
	const archive = path.join(env.dir, "archive");
	fs.writeFileSync(path.join(archive, "project-a.md"), "# project-a 보관함\n\n## Older\n*meta*\n\n본문\n");
	// The old archive only has a heading: appending would drop it silently.
	fs.writeFileSync(path.join(archive, "proj-a.md"), "# proj-a 보관함\n\n손으로 쓴 메모\n");
	let before = snapshot(env.dir);
	await expect(renameTopics(dirs, [{ from: "proj-a", to: "project-a" }])).rejects.toThrow(/no lesson/);
	expect(snapshot(env.dir)).toEqual(before);
	// An unclosed fence in either file would hide the lessons that follow it.
	fs.writeFileSync(path.join(archive, "proj-a.md"), "# proj-a 보관함\n\n## Gone\n*m*\n\n```\n코드\n");
	before = snapshot(env.dir);
	await expect(renameTopics(dirs, [{ from: "proj-a", to: "project-a" }, { from: "proj-b", to: "project-b" }])).rejects.toThrow(/unclosed code fence/);
	expect(snapshot(env.dir)).toEqual(before);
	fs.writeFileSync(path.join(archive, "proj-a.md"), "# proj-a 보관함\n\n## Gone\n*m*\n\n본문\n");
	fs.writeFileSync(path.join(archive, "project-a.md"), "# project-a 보관함\n\n## Older\n*meta*\n\n```\n코드\n");
	before = snapshot(env.dir);
	await expect(renameTopics(dirs, [{ from: "proj-a", to: "project-a" }])).rejects.toThrow(/unclosed code fence/);
	expect(snapshot(env.dir)).toEqual(before);
	// A `## ` line inside a fence of the old archive's heading text is not a lesson start.
	fs.writeFileSync(path.join(archive, "project-a.md"), "# project-a 보관함\n\n## Older\n*meta*\n\n본문\n");
	fs.writeFileSync(path.join(archive, "proj-a.md"), "# proj-a 보관함\n\n```\n## not a lesson\n```\n\n## Gone\n*m*\n\n본문\n");
	await renameTopics(dirs, [{ from: "proj-a", to: "project-a" }]);
	const merged = fs.readFileSync(path.join(archive, "project-a.md"), "utf8");
	expect(merged).toBe("# project-a 보관함\n\n## Older\n*meta*\n\n본문\n\n## Gone\n*m*\n\n본문\n");
	expect(fs.existsSync(path.join(archive, "proj-a.md"))).toBe(false);
	// Normal case kept: an old archive with no archive at the new name is just moved, even when it has no lesson.
	fs.writeFileSync(path.join(archive, "proj-b.md"), "# proj-b 보관함\n\n메모\n");
	await renameTopics(dirs, [{ from: "proj-b", to: "project-b" }]);
	expect(fs.readFileSync(path.join(archive, "project-b.md"), "utf8")).toBe("# proj-b 보관함\n\n메모\n");
});

test("archive: a delete or replace does not append to an archive with an unclosed fence, and changes nothing", async () => {
	const env = recordEnv("archive-corrupt");
	await recordLesson(env, add);
	await recordLesson(env, { ...add, title: "Second", body: "둘째 본문" });
	const archive = path.join(env.dir, "archive", `${add.topic}.md`);
	fs.mkdirSync(path.dirname(archive), { recursive: true });
	const bad = "# git-worktree 보관함\n\n## Old\n*m*\n\n```\n열린 펜스\n";
	fs.writeFileSync(archive, bad);
	const before = snapshot(env.dir);
	await expect(recordLesson(env, { action: "delete", topic: add.topic, title: "Second" })).rejects.toThrow(/unclosed code fence/);
	await expect(recordLesson(env, { action: "replace", topic: add.topic, title: "Second", body: "바뀐 본문" })).rejects.toThrow(/unclosed code fence/);
	expect(snapshot(env.dir)).toEqual(before);
	// A healthy archive (fences closed, even a heading-like line inside one) still grows as before.
	fs.writeFileSync(archive, "# git-worktree 보관함\n\n## Old\n*m*\n\n```\n## inside\n```\n");
	await recordLesson(env, { action: "delete", topic: add.topic, title: "Second" });
	expect(fs.readFileSync(archive, "utf8")).toContain("## Second\n*2026-11-25 · alpha · devbox · 지움 2026-11-25*");
});

test("record: an unknown action is refused and never acts as a delete", async () => {
	const env = recordEnv("record-bad-action");
	await recordLesson(env, add);
	const before = snapshot(env.dir);
	for (const action of ["remove", "DELETE", "", "Delete ", undefined, 3]) {
		await expect(recordLesson(env, { action: action as never, topic: add.topic, title: add.title })).rejects.toThrow(/Invalid action/);
	}
	expect(snapshot(env.dir)).toEqual(before);
	expect(readNotes(env.dir, add.topic)[0].lessons).toHaveLength(1);
});

test("tidy file: concurrent processes with different HOME keep every update, under the folder lock", async () => {
	const env = recordEnv("tidy-cross-process");
	await recordLesson(env, add);
	const tidyWorker = path.join(import.meta.dir, "fixtures", "tidy-worker.ts");
	const workers = 4;
	const each = 8;
	const procs = Array.from({ length: workers }, (_, k) => {
		const home = mkdir(path.join(env.vaultPath, "..", `tidy-home-${path.basename(env.vaultPath)}-${k}`));
		return Bun.spawn([process.execPath, tidyWorker, env.vaultPath, env.dir, `w${k}`, String(each)], {
			stderr: "pipe",
			env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: path.join(home, "agent") },
		});
	});
	const out = await Promise.all(procs.map(async (p) => ({ code: await p.exited, err: await new Response(p.stderr).text() })));
	for (const o of out) expect(o.err).toBe("");
	expect(out.map((o) => o.code)).toEqual(Array(workers).fill(0));
	const runs = readTidyFile(env.dir).runs as string[];
	expect(runs).toHaveLength(workers * each);
	expect(new Set(runs).size).toBe(workers * each);
	expect(fs.readdirSync(env.dir).sort()).toEqual([".autolearn-tidy.json", "AUTOLEARN.md", "topics"]);
}, 60_000);

test("tidy file: an unreadable file is left alone and no lock stays behind", async () => {
	const env = recordEnv("tidy-bad-json");
	await recordLesson(env, add);
	const dirs = await prepareDirs(env.vaultPath, env.dir);
	fs.writeFileSync(path.join(env.dir, ".autolearn-tidy.json"), "{not json");
	await expect(updateTidyFile(dirs, (raw) => void (raw.x = 1))).rejects.toThrow(/JSON/);
	expect(fs.readFileSync(path.join(env.dir, ".autolearn-tidy.json"), "utf8")).toBe("{not json");
	expect(fs.existsSync(path.join(env.dir, ".autolearn-locks"))).toBe(false);
});

test("writes keep the permission bits of the file they replace and refuse a hard-linked file, the index included", async () => {
	const env = recordEnv("write-perms");
	await recordLesson(env, add);
	const dirs = await prepareDirs(env.vaultPath, env.dir);
	const note = path.join(env.dir, "topics", `${add.topic}.md`);
	const index = path.join(env.dir, "AUTOLEARN.md");
	fs.chmodSync(note, 0o600);
	fs.chmodSync(index, 0o600);
	await recordLesson(env, { ...add, title: "Another", body: "다른 본문" });
	await updateTidyFile(dirs, (raw) => void (raw.a = 1));
	await updateTidyFile(dirs, (raw) => void (raw.b = 1));
	const mode = (f: string) => fs.statSync(f).mode & 0o777;
	expect(mode(note)).toBe(0o600);
	expect(mode(index)).toBe(0o600);
	expect(mode(path.join(env.dir, ".autolearn-tidy.json"))).toBe(0o666 & ~process.umask());
	fs.chmodSync(path.join(env.dir, ".autolearn-tidy.json"), 0o640);
	await updateTidyFile(dirs, (raw) => void (raw.c = 1));
	expect(mode(path.join(env.dir, ".autolearn-tidy.json"))).toBe(0o640);
	// The index is a regular file with two links: the next rebuild must neither write through nor replace it.
	const other = path.join(env.vaultPath, "outside-copy.md");
	fs.linkSync(index, other);
	const copy = fs.readFileSync(other, "utf8");
	await recordLesson(env, { ...add, title: "Third", body: "셋째 본문" });
	const res = await recordLesson(env, { ...add, title: "Fourth", body: "넷째 본문" });
	expect(res.message).toContain("hard links");
	expect(fs.readFileSync(other, "utf8")).toBe(copy);
	expect(fs.readFileSync(index, "utf8")).toBe(copy);
	await expect(rebuildIndex(dirs)).rejects.toThrow(/hard links/);
});

const modeOf = (f: string) => fs.statSync(f).mode & 0o777;

test("rename: a 0600 note moves as 0600, and an existing archive and its permissions are kept when archives merge", async () => {
	const { env, dirs } = await twoTopics("rename-private");
	const topics = path.join(env.dir, "topics");
	fs.chmodSync(path.join(topics, "proj-a.md"), 0o600);
	fs.chmodSync(path.join(env.dir, "archive", "proj-a.md"), 0o600);
	const target = path.join(env.dir, "archive", "project-b.md");
	fs.writeFileSync(target, "# project-b 보관함\n\n## Older\n*m*\n\n본문\n");
	fs.chmodSync(target, 0o640);
	await renameTopics(dirs, [{ from: "proj-a", to: "project-a/main" }, { from: "proj-b", to: "project-b" }]);
	expect(modeOf(path.join(topics, "project-a", "main.md"))).toBe(0o600);
	expect(modeOf(path.join(env.dir, "archive", "project-a", "main.md"))).toBe(0o600);
	// proj-b's archive was merged into the existing one, which keeps its own permission bits.
	expect(modeOf(path.join(env.dir, "archive", "project-b.md"))).toBe(0o640);
	expect(fs.readFileSync(path.join(env.dir, "archive", "project-b.md"), "utf8")).toContain("## Gone");
});

test("move, delete and replace: new notes, archives and the index are never more open than the note they come from", async () => {
	const env = recordEnv("private-derived");
	await recordLesson(env, add);
	await recordLesson(env, { ...add, title: "Second", body: "둘째 본문" });
	await recordLesson(env, { ...add, title: "Third", body: "셋째 본문" });
	const note = path.join(env.dir, "topics", `${add.topic}.md`);
	fs.chmodSync(note, 0o600);
	// move to a new topic: the new note is private as well.
	await recordLesson(env, { action: "move", topic: add.topic, title: "Third", toTopic: "other-topic", description: "Other" });
	expect(modeOf(path.join(env.dir, "topics", "other-topic.md"))).toBe(0o600);
	// move into an existing, wider topic: it now holds private text, so it is narrowed to the private note's bits.
	fs.chmodSync(path.join(env.dir, "topics", "other-topic.md"), 0o644);
	await recordLesson(env, { action: "move", topic: add.topic, title: "Second", toTopic: "other-topic" });
	expect(modeOf(path.join(env.dir, "topics", "other-topic.md"))).toBe(0o600);
	// the first archive file of a replace is private; an existing wider one is narrowed when it receives private text,
	// and an existing narrower one keeps its bits.
	await recordLesson(env, { action: "replace", topic: add.topic, title: add.title, body: "바뀐 본문" });
	const archive = path.join(env.dir, "archive", `${add.topic}.md`);
	expect(modeOf(archive)).toBe(0o600);
	fs.chmodSync(archive, 0o640);
	await recordLesson(env, { action: "delete", topic: add.topic, title: add.title });
	expect(modeOf(archive)).toBe(0o600);
	// A skipped hard link must not affect the permissions of the index.
	const ignored = path.join(env.vaultPath, "unrelated.md");
	fs.writeFileSync(ignored, "unrelated");
	fs.chmodSync(ignored, 0o400);
	fs.linkSync(ignored, path.join(env.dir, "topics", "ignored.md"));
	fs.chmodSync(path.join(env.dir, "topics", "other-topic.md"), 0o644);
	fs.rmSync(path.join(env.dir, "AUTOLEARN.md"));
	await rebuildIndex(await prepareDirs(env.vaultPath, env.dir));
	expect(modeOf(path.join(env.dir, "AUTOLEARN.md"))).toBe(0o644 & ~process.umask());
	fs.chmodSync(path.join(env.dir, "topics", "other-topic.md"), 0o600);
	fs.rmSync(path.join(env.dir, "AUTOLEARN.md"));
	await rebuildIndex(await prepareDirs(env.vaultPath, env.dir));
	expect(modeOf(path.join(env.dir, "AUTOLEARN.md"))).toBe(0o600);
});

test("rename: an archive folder that cannot be inspected (0600) stops the batch before the first change", async () => {
	if (process.getuid?.() === 0) return; // root ignores permissions
	const { env, dirs } = await twoTopics("rename-archive-noperm");
	const archive = path.join(env.dir, "archive");
	const before = snapshot(env.dir);
	fs.chmodSync(archive, 0o600);
	try {
		await expect(renameTopics(dirs, [{ from: "proj-a", to: "project-a" }, { from: "proj-b", to: "project-b" }])).rejects.toThrow(/EACCES|permission/i);
	} finally {
		fs.chmodSync(archive, 0o755);
	}
	expect(snapshot(env.dir)).toEqual(before);
	expect(listTopics(dirs.dir)).toEqual(["proj-a", "proj-b"]);
	expect(fs.readFileSync(path.join(env.dir, "AUTOLEARN.md"), "utf8")).toContain("proj-a");
});

test("rename: a symlinked archive group of the source or of the target refuses the batch without changes", async () => {
	const env = recordEnv("rename-archive-group-symlink");
	for (const topic of ["proj-g/a", "proj-h/b"]) {
		await recordLesson(env, { ...add, topic, description: `${topic} 설명` });
		await recordLesson(env, { ...add, topic, title: "Gone", description: undefined });
		await recordLesson(env, { action: "delete", topic, title: "Gone" });
	}
	const dirs = await prepareDirs(env.vaultPath, env.dir);
	const archive = path.join(env.dir, "archive");
	const outside = mkdir(path.join(env.vaultPath, "outside"));
	// Source group: archive/proj-g points elsewhere.
	fs.renameSync(path.join(archive, "proj-g"), path.join(env.vaultPath, "moved-group"));
	fs.symlinkSync(path.join(env.vaultPath, "moved-group"), path.join(archive, "proj-g"));
	let before = snapshot(env.dir);
	await expect(renameTopics(dirs, [{ from: "proj-h/b", to: "project-h/b" }, { from: "proj-g/a", to: "project-g/a" }])).rejects.toThrow(/proj-g is not a directory/);
	expect(snapshot(env.dir)).toEqual(before);
	expect(fs.readdirSync(path.join(env.vaultPath, "moved-group"))).toEqual(["a.md"]);
	fs.rmSync(path.join(archive, "proj-g"));
	fs.renameSync(path.join(env.vaultPath, "moved-group"), path.join(archive, "proj-g"));
	// Target group: archive/project-g points outside the folder.
	fs.symlinkSync(outside, path.join(archive, "project-g"));
	before = snapshot(env.dir);
	await expect(renameTopics(dirs, [{ from: "proj-h/b", to: "project-h/b" }, { from: "proj-g/a", to: "project-g/a" }])).rejects.toThrow(/project-g is not a directory/);
	expect(snapshot(env.dir)).toEqual(before);
	expect(fs.readdirSync(outside)).toEqual([]);
});
