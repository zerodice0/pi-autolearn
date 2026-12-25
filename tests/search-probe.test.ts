// scripts/search-probe: event extraction from session logs, re-query and usage signals, sampling,
// the blind judge prompt and its verdict, and the collect/report commands on synthetic sessions.
import { test, expect } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type SearchEvent,
	buildJudgePrompt,
	controlUsage,
	dedupeEvents,
	distinctivePhrases,
	extractEvents,
	formatReport,
	formatVerdicts,
	groupsOf,
	judgeWithRetry,
	parseJudge,
	parseMethod,
	parseResults,
	percentile,
	pickSample,
	redact,
	reasonKey,
	replayUnavailableReason,
	requeried,
	shuffled,
	usage,
	wilson,
} from "../scripts/search-probe-core.ts";
import { searchTopic, serializeNote } from "../lessons.ts";
import { MENTIONS_SEARCH, parseArgs, parseSince, remoteScript } from "../scripts/search-probe.ts";

const script = path.resolve(import.meta.dir, "..", "scripts", "search-probe.ts");

// ---------------------------------------------------------------- synthetic sessions

const t = (sec: number, msec = 0) => new Date(Date.UTC(2026, 11, 1, 0, 0, sec, msec)).toISOString();
const line = (o: object) => JSON.stringify(o);
const header = (cwd = "/work/app") => line({ type: "session", version: 3, id: "s1", timestamp: t(0), cwd });
const user = (sec: number, text = "go") => line({ type: "message", id: `u${sec}`, timestamp: t(sec), message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (sec: number, content: object[]) => line({ type: "message", id: `a${sec}`, timestamp: t(sec), message: { role: "assistant", content } });
const call = (id: string, args: object, name = "lesson_search") => ({ type: "toolCall", id, name, arguments: args });
const text = (s: string) => ({ type: "text", text: s });
const result = (sec: number, id: string, body: string, extra: object = {}, msec = 0) =>
	line({ type: "message", id: `r${id}`, timestamp: t(sec, msec), message: { role: "toolResult", toolCallId: id, toolName: "lesson_search", content: [{ type: "text", text: body }], isError: false, ...extra } });

const lesson = (topic: string, title: string, body: string) => `### ${topic} › ${title}\n*2026-11-01 · app · host*\n\n${body}`;
const SEM = (...ls: string[]) => `검색 방식: 의미 검색 (embeddinggemma) · 교훈 9개 중 ${ls.length}개 표시\n\n${ls.join("\n\n")}`;
const LEX = (reason: string, ...ls: string[]) => `검색 방식: 단어 검색 (이유: ${reason})\n\n${ls.length}개 중 ${ls.length}개 표시\n\n${ls.join("\n\n")}`;
const OLD = (...ls: string[]) => `${ls.length}개 중 ${ls.length}개 표시\n\n${ls.join("\n\n")}`;

const L1 = lesson("git", "머지 전에 rebase를 먼저 한다", "- 규칙: `git rebase origin/main` 으로 먼저 맞춘다.");
const L2 = lesson("adb", "adb 입력은 느리다", "- 사실: 입력 주입은 느리다.");

const session = (...lines: string[]) => lines.join("\n");

// ---------------------------------------------------------------- parsing an answer

test("parseMethod reads the first line: semantic, lexical with reason, unlabelled", () => {
	const semantic = { method: "semantic", model: "embeddinggemma" };
	expect(parseMethod(SEM(L1))).toEqual(semantic);
	expect(parseMethod(SEM(L1).replace("의미 검색 (", "의미 검색 + 단어 점수 ("))).toEqual(semantic);
	expect(parseMethod(LEX("임베딩 서버를 쓸 수 없음: 꺼짐", L1))).toEqual({ method: "lexical", reason: "임베딩 서버를 쓸 수 없음: 꺼짐" });
	expect(parseMethod(OLD(L1)).method).toBe("unlabelled");
	// A reason that itself has parentheses is read to the closing one.
	expect(parseMethod("검색 방식: 단어 검색 (이유: 교훈 3개의 벡터가 아직 없음 (백그라운드에서 만드는 중))\n\nx").reason).toBe("교훈 3개의 벡터가 아직 없음 (백그라운드에서 만드는 중)");
});

test("replay excludes partial semantic answers without changing their log classification", () => {
	const reason = "벡터가 없는 2개는 단어 일치로 비교";
	const hybrid = SEM(L1).replace("의미 검색 (", "의미 검색 + 단어 점수 (");
	const partial = hybrid.replace("1개 표시\n", `1개 표시 · ${reason}\n`);
	expect(replayUnavailableReason(partial)).toBe(reason);
	expect(parseMethod(partial)).toEqual({ method: "semantic", model: "embeddinggemma" });
	expect(replayUnavailableReason(`${hybrid}\n · ${reason}`)).toBeUndefined();
	const fallback = LEX("임베딩 검색이 꺼져 있음", L1);
	expect(replayUnavailableReason(fallback)).toBe("검색 방식: 단어 검색 (이유: 임베딩 검색이 꺼져 있음)");
});

test("reasonKey groups equal causes", () => {
	expect(reasonKey("교훈 3개의 벡터가 아직 없음 (백그라운드에서 만드는 중)")).toBe("교훈 N개의 벡터가 아직 없음");
	expect(reasonKey("교훈 12개의 벡터가 아직 없음 (다른 세션이 만드는 중)")).toBe("교훈 N개의 벡터가 아직 없음");
	expect(reasonKey("임베딩 서버를 쓸 수 없음: 연결 거부")).toBe("임베딩 서버를 쓸 수 없음");
});

test("parseResults gives topic, title and body in order; a no-match answer has none", () => {
	const r = parseResults(OLD(L1, L2));
	expect(r.map((x) => [x.topic, x.title])).toEqual([["git", "머지 전에 rebase를 먼저 한다"], ["adb", "adb 입력은 느리다"]]);
	expect(r[0].body).toBe("- 규칙: `git rebase origin/main` 으로 먼저 맞춘다.");
	expect(parseResults("일치하는 교훈이 없습니다 (topic: null). 주제 목록:\n- adb (3) — x")).toEqual([]);
	// The divider between full and partial matches is not part of a body.
	const partial = parseResults(`모든 단어 일치 1개, 일부 일치 1개 중 2개 표시\n\n${L1}\n\n--- 일부 단어만 일치 ---\n\n${L2}`);
	expect(partial[0].body.endsWith("맞춘다.")).toBe(true);
	expect(partial).toHaveLength(2);
});

// ---------------------------------------------------------------- extraction

test("extractEvents pairs calls with results and reads method, latency, topic, limit, cwd", () => {
	const log = session(
		header("/work/app"),
		user(1),
		assistant(2, [text("looking"), call("c1", { query: "머지 순서", topic: "git", limit: 5 })]),
		result(3, "c1", SEM(L1), { durationMs: 42 }),
		assistant(4, [call("c2", { query: "adb", topic: "null", limit: null })]),
		// No timestamp-independent duration: the latency is the timestamp difference.
		result(5, "c2", OLD(L2), {}, 250),
		assistant(6, [call("c3", { query: "lost" })]), // never answered: dropped
	);
	const ev = extractEvents(log, { host: "h1", session: "x/s1.jsonl" });
	expect(ev.map((e) => e.callId)).toEqual(["c1", "c2"]);
	const [a, b] = ev;
	expect(a).toMatchObject({ host: "h1", session: "x/s1.jsonl", cwd: "/work/app", query: "머지 순서", topic: "git", limit: 5, method: "semantic", model: "embeddinggemma", latencyMs: 42, isError: false });
	expect(a.results.map((r) => r.title)).toEqual(["머지 전에 rebase를 먼저 한다"]);
	expect(b).toMatchObject({ method: "unlabelled", latencyMs: 1250, nullTopic: true });
	expect(b.topic).toBeUndefined();
	expect(b.limit).toBeUndefined();
});

test("extractEvents keeps the lexical reason", () => {
	const log = session(header(), assistant(1, [call("c1", { query: "q" })]), result(2, "c1", LEX("임베딩 검색이 꺼져 있음", L1)));
	const [e] = extractEvents(log, { host: "h", session: "s" });
	expect(e).toMatchObject({ method: "lexical", reason: "임베딩 검색이 꺼져 있음" });
});

test("the window runs from the next assistant message to the next user message", () => {
	const log = session(
		header(),
		user(1),
		assistant(2, [call("c1", { query: "q1" }), call("p1", { query: "parallel" }), call("other", { command: "ls" }, "bash")]),
		result(3, "c1", OLD(L1)),
		result(3, "p1", OLD(L2)),
		assistant(4, [text("I will use the rebase rule"), call("w1", { command: "git rebase origin/main" }, "bash")]),
		assistant(5, [call("c2", { query: "q2" })]),
		result(6, "c2", OLD(L2)),
		user(7, "thanks"),
		assistant(8, [text("after the user spoke")]),
	);
	const ev = extractEvents(log, { host: "h", session: "s" });
	const first = ev.find((e) => e.callId === "c1")!;
	expect(first.next.map((n) => [n.msg, n.kind, n.name ?? ""])).toEqual([
		[1, "text", ""],
		[1, "toolCall", "bash"],
		[2, "toolCall", "lesson_search"],
	]);
	// The parallel call in the same message is not a later search; the call in message 5 is.
	expect(first.laterSearches).toBe(1);
	expect(requeried(first)).toBe(true);
	// The last search is followed by nothing before the user message.
	const last = ev.find((e) => e.callId === "c2")!;
	expect(last.next).toEqual([]);
	expect(requeried(last)).toBe(false);
	// A parallel sibling does not count the other as a re-query.
	expect(ev.find((e) => e.callId === "p1")!.laterSearches).toBe(1);
});

test("a call after the user message starts a new window; thinking and system entries are ignored", () => {
	const log = session(
		header(),
		line({ type: "message", id: "sys", timestamp: t(0), message: { role: "system", content: "tools: lesson_search ..." } }),
		assistant(1, [{ type: "thinking", thinking: "머지 전에 rebase를 먼저 한다" }, call("c1", { query: "q" })]),
		result(2, "c1", OLD(L1)),
		assistant(3, [{ type: "thinking", thinking: "머지 전에 rebase를 먼저 한다" }, text("done")]),
	);
	const [e] = extractEvents(log, { host: "h", session: "s" });
	expect(e.next.map((n) => n.kind)).toEqual(["text"]);
	expect(usage(e).used).toBe(false);
});

test("extractEvents survives broken lines and long items are cut", () => {
	const big = "x".repeat(10_000);
	const log = session(header(), "{not json", assistant(1, [call("c1", { query: "q" })]), result(2, "c1", OLD(L1)), assistant(3, [text(big)]));
	const [e] = extractEvents(log, { host: "h", session: "s" });
	expect(e.next[0].text.length).toBe(4000);
});

test("dedupeEvents drops the calls a forked session repeats", () => {
	const log = session(header(), assistant(1, [call("c1", { query: "q" })]), result(2, "c1", OLD(L1)));
	const a = extractEvents(log, { host: "h", session: "s1" });
	const b = extractEvents(log, { host: "h", session: "s2" });
	const c = extractEvents(log, { host: "other", session: "s3" });
	const { kept, dropped } = dedupeEvents([...a, ...b, ...c]);
	expect(dropped).toBe(1);
	expect(kept.map((e) => e.session)).toEqual(["s1", "s3"]);
	// The same call id with another time or query (ids restart per session) is another call.
	const other = extractEvents(session(header(), assistant(5, [call("c1", { query: "q" })]), result(6, "c1", OLD(L1))), { host: "h", session: "s4" });
	const other2 = extractEvents(session(header(), assistant(1, [call("c1", { query: "q2" })]), result(2, "c1", OLD(L1))), { host: "h", session: "s5" });
	expect(dedupeEvents([...a, ...other, ...other2]).dropped).toBe(0);
});

test("redact masks token shapes, secret-named values and keys but keeps ordinary text", () => {
	const fake = {
		sk: `sk-${"a1".repeat(15)}`,
		gh: `ghp_${"A1".repeat(15)}`,
		aws: `AKIA${"ABCD1234".repeat(2)}`,
		jwt: `eyJ${"abcdefgh"}.eyJ${"abcdefgh"}.${"sig12345"}`,
		long: `${"Ab3".repeat(14)}`,
	};
	const text = JSON.stringify({
		command: `curl -H "Authorization: Bearer ${fake.jwt}" https://u:hunter22@host/x?api_key=${fake.sk} && echo ${fake.gh} ${fake.aws} ${fake.long}`,
		env: { DB_PASSWORD: "correct-horse", note: "token: abcdef123456" },
		file: "-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----",
	});
	const out = redact(text);
	for (const v of [...Object.values(fake), "hunter22", "correct-horse", "abcdef123456", "MIIEabc"]) expect(out).not.toContain(v);
	expect(out).toContain("[REDACTED]");
	expect(out).toContain("https://u:[REDACTED]@host");
	const plain = "git rebase origin/main; 규칙대로 머지 전에 rebase를 먼저 한다 /Users/x/project/src/index.ts";
	expect(redact(plain)).toBe(plain);
	// The collected window is redacted before it is cut and stored.
	const log = session(header(), assistant(1, [call("c1", { query: "q" })]), result(2, "c1", OLD(L1)), assistant(3, [call("c2", { command: `export API_KEY=${fake.sk}` }, "bash")]));
	const [e] = extractEvents(log, { host: "h", session: "s" });
	expect(JSON.stringify(e)).not.toContain(fake.sk);
	expect(e.next[0].text).toContain("[REDACTED]");
});

test("MENTIONS_SEARCH needs a call or a result of the tool, not the tool list", () => {
	expect(MENTIONS_SEARCH.test('{"type":"toolCall","name":"lesson_search"}')).toBe(true);
	expect(MENTIONS_SEARCH.test('{"toolName": "lesson_search"}')).toBe(true);
	expect(MENTIONS_SEARCH.test("- lesson_search: Search recorded lessons")).toBe(false);
});

// ---------------------------------------------------------------- signals

const mk = (over: Partial<SearchEvent>): SearchEvent => ({
	host: "h", session: "s", cwd: "/w", ts: t(1), callId: "c", query: "q", method: "unlabelled", isError: false, results: [], laterSearches: 0, next: [], ...over,
});

test("usage: a title or a distinctive phrase in later text or tool arguments counts", () => {
	const results = parseResults(OLD(L1, L2));
	const byTitle = mk({ results, next: [{ msg: 1, kind: "text", text: "규칙대로 머지 전에 rebase를 먼저 한다 를 따른다" }] });
	expect(usage(byTitle)).toEqual({ used: true, byTitle: true });
	const byPhrase = mk({ results, next: [{ msg: 1, kind: "toolCall", name: "bash", text: '{"command":"git rebase origin/main"}' }] });
	expect(usage(byPhrase)).toEqual({ used: true, byTitle: false });
	expect(usage(mk({ results, next: [{ msg: 1, kind: "text", text: "unrelated" }] })).used).toBe(false);
});

test("usage ignores other lesson_search calls and phrases that are only the query", () => {
	const results = parseResults(OLD(L1));
	const e = mk({ results, query: "git rebase origin/main", next: [{ msg: 1, kind: "toolCall", name: "lesson_search", text: '{"query":"머지 전에 rebase를 먼저 한다"}' }, { msg: 1, kind: "text", text: "git rebase origin/main" }] });
	expect(usage(e).used).toBe(false);
});

test("distinctivePhrases takes code spans and quotes of 10 to 80 characters", () => {
	expect(distinctivePhrases("`short` and `git rebase origin/main` and 「사용자는 오래 기다리기를 원하지 않는다」")).toEqual(["git rebase origin/main", "사용자는 오래 기다리기를 원하지 않는다"]);
});

test("controlUsage pairs each call with another call's answer", () => {
	const a = mk({ callId: "a", results: parseResults(OLD(L1)), next: [{ msg: 1, kind: "text", text: "git rebase origin/main" }] });
	const b = mk({ callId: "b", results: parseResults(OLD(L2)), next: [] });
	const c1 = controlUsage([a, b], 1);
	expect(c1.n).toBe(2);
	// a is paired with b's answer (no phrase), b with a's answer (empty window): neither is used.
	expect(c1.used).toBe(0);
	expect(controlUsage([a], 1)).toEqual({ used: 0, n: 0 });
});

test("groupsOf splits per host at the first labelled answer and leaves errors and no-vault answers out", () => {
	const old = mk({ callId: "1", ts: t(1) });
	const first = mk({ callId: "2", ts: t(10), method: "semantic" });
	const emptyQueryList = mk({ callId: "3", ts: t(20), query: "" });
	const noVault = mk({ callId: "4", ts: t(30), noVault: true });
	const err = mk({ callId: "5", ts: t(40), isError: true });
	const lateOld = mk({ callId: "6", ts: t(50) });
	const noTime = mk({ callId: "7", ts: "" });
	const otherHostOld = mk({ callId: "8", host: "h2", ts: t(60) });
	const otherHostOlder = mk({ callId: "9", host: "h2", ts: t(5) });
	const g = groupsOf([old, first, emptyQueryList, noVault, err, lateOld, noTime, otherHostOld, otherHostOlder]);
	expect([old, first, emptyQueryList, noVault, err, lateOld, noTime].map(g)).toEqual(["before", "after", "after", "other", "other", "after", "other"]);
	// A host with no labelled answer is all "before", even when it comes after another host's switch.
	expect([otherHostOld, otherHostOlder].map(g)).toEqual(["before", "before"]);
	// A labelled error does not set the switch time.
	const g2 = groupsOf([mk({ ts: t(1) }), mk({ ts: t(2), method: "semantic", isError: true })]);
	expect(g2(mk({ ts: t(3) }))).toBe("before");
});

test("extractEvents flags the no-vault answer, reads a lexical reason with a newline and keeps errors as unlabelled", () => {
	const log = session(
		header(),
		assistant(1, [call("c1", { query: "x" })]),
		result(2, "c1", "아직 기록된 교훈이 없습니다."),
		assistant(3, [call("c2", { query: "y" })]),
		result(4, "c2", `검색 방식: 단어 검색 (이유: 서버 오류:\n연결 거부)\n\n${OLD(L1)}`),
		assistant(5, [call("c3", { query: "z" })]),
		result(6, "c3", "boom", { isError: true }),
	);
	const [nv, lex, err] = extractEvents(log, { host: "h", session: "s" });
	expect([nv.noVault, nv.method]).toEqual([true, "unlabelled"]);
	expect([lex.method, lex.reason, lex.results.length, lex.noVault]).toEqual(["lexical", "서버 오류:\n연결 거부", 1, undefined]);
	expect([err.isError, err.method, err.noVault]).toEqual([true, "unlabelled", undefined]);
	expect(groupsOf([nv, lex, err])(lex)).toBe("after");
	expect(groupsOf([nv, lex, err])(nv)).toBe("other");
	expect(groupsOf([nv, lex, err])(err)).toBe("other");
});

test("the topic reads like lesson_search: nil is a topic, null/none/undefined are not", () => {
	const log = (topic: string) => session(header(), assistant(1, [call("c1", { query: "q", topic })]), result(2, "c1", OLD(L1)));
	const ev = (topic: string) => extractEvents(log(topic), { host: "h", session: "s" })[0];
	for (const tp of ["null", "None", " UNDEFINED "]) expect([ev(tp).topic, ev(tp).nullTopic]).toEqual([undefined, true]);
	expect([ev("nil").topic, ev("nil").nullTopic]).toEqual(["nil", undefined]);
	expect(searchTopic("nil")).toBe("nil");
	expect([ev("Git").topic, ev("").nullTopic]).toEqual(["git", undefined]);
});

test("percentile and wilson", () => {
	expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
	expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
	expect(percentile([], 50)).toBeUndefined();
	const w = wilson(50, 100);
	expect(w.lo).toBeGreaterThan(0.4);
	expect(w.hi).toBeLessThan(0.6);
	expect(wilson(0, 0)).toEqual({ lo: 0, hi: 0 });
});

test("formatReport states the signal limits, event counts per side and the fallback reasons", () => {
	const lex = mk({ callId: "1", method: "lexical", reason: "임베딩 서버를 쓸 수 없음: 연결 거부", latencyMs: 5, results: parseResults(OLD(L1)) });
	const sem = mk({ callId: "2", method: "semantic", model: "m", latencyMs: 120, results: parseResults(OLD(L2)), laterSearches: 1 });
	const old1 = mk({ callId: "3", host: "h2", latencyMs: 3, results: parseResults(OLD(L1)), laterSearches: 1 });
	const old2 = mk({ callId: "4", host: "h2", latencyMs: 4, nullTopic: true });
	const text = formatReport([lex, sem, old1, old2], { skippedHosts: ["gone (timed out)"] });
	expect(text).toContain("hosts skipped: gone (timed out)");
	expect(text).toContain("WEAK signal");
	expect(text).toContain("before 0.14.0 = 2, after = 2");
	expect(text).toContain("optimistic");
	expect(text).toContain("fallback reason: 임베딩 서버를 쓸 수 없음: 1");
	expect(text).toContain("latency semantic: p50 120 ms");
	expect(text).toContain('topic passed as the text "null"');
	expect(text).toContain("[h2] 2 calls");
});

// ---------------------------------------------------------------- sampling

test("pickSample is repeatable, changes with the seed and counts skips and duplicates", () => {
	const events = Array.from({ length: 30 }, (_, i) => mk({ callId: `c${i}`, query: `q${i % 25}`, cwd: i % 3 === 0 ? "/gone" : "/ok" }));
	const accept = (e: SearchEvent) => (e.cwd === "/gone" ? "no vault" : undefined);
	const a = pickSample(events, 10, 7, accept);
	const b = pickSample([...events].reverse(), 10, 7, accept);
	expect(a.picked.map((e) => e.callId)).toEqual(b.picked.map((e) => e.callId));
	expect(a.picked).toHaveLength(10);
	expect(a.picked.every((e) => e.cwd === "/ok")).toBe(true);
	expect(pickSample(events, 10, 8, accept).picked.map((e) => e.callId)).not.toEqual(a.picked.map((e) => e.callId));
	const all = pickSample(events, 100, 7, accept);
	expect(all.skipped.get("no vault")).toBe(10);
	expect(all.skipped.get("duplicate query")).toBeGreaterThan(0);
	expect(shuffled([1, 2, 3, 4, 5], 3)).toEqual(shuffled([1, 2, 3, 4, 5], 3));
});

// ---------------------------------------------------------------- judge

test("the judge prompt hides the method, randomises the order and maps the verdict back", () => {
	const lex = parseResults(OLD(L1));
	const sem = parseResults(OLD(L2));
	const plain = buildJudgePrompt({ query: "머지 순서", topic: "git" }, lex, sem, false);
	const swapped = buildJudgePrompt({ query: "머지 순서", topic: "git" }, lex, sem, true);
	expect(plain.aIs).toBe("lexical");
	expect(swapped.aIs).toBe("semantic");
	const listA = (p: string) => p.slice(p.indexOf("List A:"), p.indexOf("List B:"));
	expect(listA(plain.prompt)).toContain("머지 전에 rebase를 먼저 한다");
	expect(listA(swapped.prompt)).toContain("adb 입력은 느리다");
	for (const p of [plain.prompt, swapped.prompt]) {
		expect(p).toContain("Query: 머지 순서");
		expect(p).toContain("Topic filter: git");
		expect(p).not.toMatch(/semantic|lexical|embedding|word search/i);
		expect(p).toContain("both_miss");
	}
	expect(buildJudgePrompt({ query: "q" }, [], sem, false).prompt).toContain("(no results)");

	expect(parseJudge('{"verdict":"A","reason":"fits"}', "lexical")).toEqual({ verdict: "lexical", reason: "fits" });
	expect(parseJudge('{"verdict":"A","reason":"fits"}', "semantic")).toEqual({ verdict: "semantic", reason: "fits" });
	expect(parseJudge('```json\n{"verdict": "B", "reason": "better\\nlines"}\n```', "lexical")).toEqual({ verdict: "semantic", reason: "better lines" });
	expect(parseJudge('{"verdict":"tie","reason":"same"}', "lexical")?.verdict).toBe("tie");
	expect(parseJudge('Verdict: {"verdict":"both_miss","reason":"none"}', "lexical")?.verdict).toBe("both-miss");
	expect(parseJudge("no json", "lexical")).toBeUndefined();
	expect(parseJudge('{"verdict":"C"}', "lexical")).toBeUndefined();
});

test("judgeWithRetry retries once on a failure or an unreadable answer, then gives up", async () => {
	const c = buildJudgePrompt({ query: "q" }, parseResults(OLD(L1)), parseResults(OLD(L2)), false);
	let calls = 0;
	const flaky = await judgeWithRetry(c, async () => {
		if (++calls === 1) throw new Error("timeout");
		return '{"verdict":"B","reason":"ok"}';
	});
	expect(flaky).toEqual({ judged: { verdict: "semantic", reason: "ok" }, attempts: 2 });
	calls = 0;
	const garbled = await judgeWithRetry(c, async () => (++calls === 1 ? "hmm" : '{"verdict":"tie","reason":"r"}'));
	expect(garbled.judged?.verdict).toBe("tie");
	calls = 0;
	const dead = await judgeWithRetry(c, async () => {
		calls++;
		throw new Error("down");
	});
	expect(calls).toBe(2);
	expect(dead).toMatchObject({ attempts: 2, error: "down" });
	expect(dead.judged).toBeUndefined();
});

test("formatVerdicts counts verdicts with a confidence interval and leaves identical lists out", () => {
	const text = formatVerdicts([
		{ verdict: "semantic", reason: "" },
		{ verdict: "semantic", reason: "" },
		{ verdict: "lexical", reason: "" },
		{ verdict: "tie", reason: "" },
		{ verdict: "both-miss", reason: "" },
		{ verdict: "identical", reason: "" },
	]);
	expect(text).toContain("judged 5; identical lists (not judged) 1");
	expect(text).toContain("semantic better: 40.0% (2/5, 95% CI");
	expect(text).toContain("both miss:       20.0% (1/5");
});

// ---------------------------------------------------------------- command line

test("parseArgs reads repeated options and flags; remoteScript refuses shell characters", () => {
	const a = parseArgs(["collect", "--hosts", "a,b", "--dir", "x=/p", "--dir", "/q", "--no-local"]);
	expect(a.cmd).toBe("collect");
	expect(a.opts.get("dir")).toEqual(["x=/p", "/q"]);
	expect(a.flags.has("no-local")).toBe(true);
	expect(() => parseArgs(["collect", "--hosts"])).toThrow();
	expect(() => remoteScript("/x; rm -rf /", undefined)).toThrow();
	expect(() => remoteScript(undefined, Number.NaN)).toThrow();
	const s = remoteScript(undefined, Date.UTC(2026, 10, 1, 0, 0, 0));
	expect(s).toContain("PI_CODING_AGENT_DIR");
	expect(s).toContain("-newermt '2026-11-01 00:00:00 +0000'");
	expect(s).toContain("grep -l --null -E");
	expect(s).not.toContain("-lZE");
	expect(s).toContain("/dev/null");
	expect(remoteScript("~/.pi/agent", undefined)).toContain('"$HOME/.pi/agent"');
});

test("collect then report on synthetic session folders, and the output folder may not be inside the repo", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-test-"));
	try {
		const sessions = path.join(root, "sessions", "--work-app--");
		fs.mkdirSync(sessions, { recursive: true });
		fs.writeFileSync(
			path.join(sessions, "a.jsonl"),
			session(
				header("/work/app"),
				user(1),
				assistant(2, [call("c1", { query: "머지 순서" })]),
				result(3, "c1", OLD(L1), { durationMs: 7 }),
				assistant(4, [call("c2", { query: "다시" })]),
				result(5, "c2", SEM(L2), { durationMs: 90 }),
				user(6),
			),
		);
		fs.writeFileSync(path.join(sessions, "unrelated.jsonl"), session(header(), user(1)));
		const out = path.join(root, "out");
		const run = (...args: string[]) => spawnSync("bun", [script, ...args], { encoding: "utf8" });
		const c = run("collect", "--out", out, "--no-local", "--dir", `box=${path.join(root, "sessions")}`);
		expect(c.status).toBe(0);
		expect(c.stdout).toContain("box: 2 calls from 1 session files");
		const events = fs.readFileSync(path.join(out, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		expect(events.map((e: SearchEvent) => [e.host, e.method, e.latencyMs, e.laterSearches])).toEqual([["box", "unlabelled", 7, 1], ["box", "semantic", 90, 0]]);
		expect(events[0].session).toBe(path.join("--work-app--", "a.jsonl"));
		const r = run("report", "--out", out);
		expect(r.status).toBe(0);
		expect(r.stdout).toContain("2 calls in 1 sessions on 1 hosts");
		expect(r.stdout).toContain("before 0.14.0 = 1, after = 1");
		const inside = run("collect", "--out", path.join(path.dirname(script), "..", ".test-tmp", "probe-out"), "--no-local");
		expect(inside.status).toBe(1);
		expect(inside.stderr).toContain("inside the repository");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("parseSince needs an explicit offset and the remote script sends it in UTC", () => {
	expect(parseSince("2026-11-01T00:00:00Z")).toBe(Date.UTC(2026, 10, 1));
	expect(parseSince("2026-11-01T09:00:00+09:00")).toBe(Date.UTC(2026, 10, 1));
	expect(parseSince("2026-11-01T00:00-05:00")).toBe(Date.UTC(2026, 10, 1, 5));
	for (const bare of ["2026-11-01", "2026-11-01T12:00:00", "2026-11-01 00:00:00Z", "yesterday", "2026-13-01T00:00:00Z", "1' ; x"]) expect(() => parseSince(bare)).toThrow(/explicit time zone/);
	expect(remoteScript(undefined, parseSince("2026-11-01T09:00:00+09:00"))).toContain("-newermt '2026-11-01 00:00:00 +0000'");
});

// ---------------------------------------------------------------- the remote script, run for real

const fakeAgentDir = (root: string, files: Record<string, string>, mtimes: Record<string, Date> = {}) => {
	const agent = path.join(root, "agent");
	for (const [name, body] of Object.entries(files)) {
		const f = path.join(agent, "sessions", name);
		fs.mkdirSync(path.dirname(f), { recursive: true });
		fs.writeFileSync(f, body);
		if (mtimes[name]) fs.utimesSync(f, mtimes[name], mtimes[name]);
	}
	fs.mkdirSync(path.join(agent, "sessions"), { recursive: true });
	return agent;
};

/** Run the script text that ssh would feed to `bash -s`, with the given agent dir; returns exit status and the tar listing. */
const runRemote = (agent: string, since?: number) => {
	const r = spawnSync("bash", ["-s"], { input: remoteScript(undefined, since), env: { ...process.env, PI_CODING_AGENT_DIR: agent } });
	let listing: string[] = [];
	if (r.stdout.length) {
		const l = spawnSync("tar", ["-tzf", "-"], { input: r.stdout, encoding: "utf8" });
		listing = l.stdout.split("\n").filter(Boolean).map((x) => x.replace(/^\.\//, "")).sort();
	}
	return { status: r.status, listing, stderr: r.stderr.toString() };
};

test("the remote script sends only matching files, and sends nothing, with exit 0, when nothing matches or find is empty", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-remote-"));
	try {
		const hit = session(header(), assistant(1, [call("c1", { query: "q" })]), result(2, "c1", OLD(L1)));
		const toolList = line({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "tools: lesson_search" }] } });
		// No session file at all: find is empty (GNU xargs would run grep on stdin without the /dev/null guard).
		const empty = runRemote(fakeAgentDir(path.join(root, "a"), {}));
		expect([empty.status, empty.listing, empty.stderr]).toEqual([0, [], ""]);
		// Files, none naming the tool.
		const none = runRemote(fakeAgentDir(path.join(root, "b"), { "--p--/x.jsonl": session(header(), user(1)), "--p--/y.jsonl": toolList }));
		expect([none.status, none.listing]).toEqual([0, []]);
		// A mix, with a path holding a space.
		const mixed = runRemote(fakeAgentDir(path.join(root, "c"), { "--p--/hit.jsonl": hit, "--p q--/hit 2.jsonl": hit, "--p--/miss.jsonl": session(header()) }));
		expect([mixed.status, mixed.listing.filter((x) => x.endsWith(".jsonl"))]).toEqual([0, ["--p q--/hit 2.jsonl", "--p--/hit.jsonl"]]);
		// --since: only files modified after it.
		const old = new Date(Date.UTC(2026, 9, 1));
		const fresh = new Date(Date.UTC(2026, 10, 15));
		const since = runRemote(fakeAgentDir(path.join(root, "d"), { "old.jsonl": hit, "new.jsonl": hit }, { "old.jsonl": old, "new.jsonl": fresh }), parseSince("2026-11-01T00:00:00Z"));
		expect([since.status, since.listing]).toEqual([0, ["new.jsonl"]]);
		// A host with no sessions folder still fails clearly.
		const missing = spawnSync("bash", ["-s"], { input: remoteScript(undefined, undefined), env: { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "nowhere") }, encoding: "utf8" });
		expect(missing.status).toBe(3);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

const fakeSsh = (dir: string, body: string) => {
	const bin = path.join(dir, "bin");
	fs.mkdirSync(bin, { recursive: true });
	fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return bin;
};

test("collect over a fake ssh that runs the script locally: a host with no matches reports 0 calls, not skipped; the scratch folder is gone", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-ssh-"));
	try {
		const hit = session(header(), assistant(1, [call("c1", { query: "q" })]), result(2, "c1", OLD(L1)));
		const bin = fakeSsh(root, "exec bash -s");
		const out = path.join(root, "out");
		const run = (agent: string) =>
			spawnSync("bun", [script, "collect", "--out", out, "--no-local", "--hosts", "box"], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PI_CODING_AGENT_DIR: agent } });
		const none = run(fakeAgentDir(path.join(root, "a"), {}));
		expect(none.status).toBe(0);
		expect(none.stdout).toContain("box: 0 calls from 0 session files");
		expect(none.stdout).not.toContain("SKIPPED");
		const some = run(fakeAgentDir(path.join(root, "b"), { "--p--/hit.jsonl": hit }));
		expect(some.stdout).toContain("box: 1 calls from 1 session files");
		expect(fs.existsSync(path.join(out, "tmp-sessions"))).toBe(false);
		expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("search-probe-"))).toEqual([]);
		// --since without an offset is refused before anything is read.
		const bare = spawnSync("bun", [script, "collect", "--out", out, "--no-local", "--since", "2026-11-01"], { encoding: "utf8" });
		expect(bare.status).toBe(1);
		expect(bare.stderr).toContain("explicit time zone");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("SIGTERM during a download removes the unpacked-sessions folder and stops with 143", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-sig-"));
	try {
		const bin = fakeSsh(root, "exec sleep 60");
		const out = path.join(root, "out");
		// A stale scratch folder from an earlier killed run is cleared at the start.
		fs.mkdirSync(path.join(out, "tmp-sessions", "host-stale"), { recursive: true });
		const child = spawn("bun", [script, "collect", "--out", out, "--no-local", "--hosts", "box"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: "ignore" });
		const exited = new Promise<number | null>((res) => child.on("close", (code) => res(code)));
		const deadline = Date.now() + 15_000;
		const hostDir = () => (fs.existsSync(path.join(out, "tmp-sessions")) ? fs.readdirSync(path.join(out, "tmp-sessions")).filter((n) => n.startsWith("host-") && n !== "host-stale") : []);
		while (!hostDir().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
		expect(hostDir().length).toBe(1);
		expect(fs.existsSync(path.join(out, "tmp-sessions", "host-stale"))).toBe(false);
		child.kill("SIGTERM");
		expect(await exited).toBe(143);
		expect(fs.existsSync(path.join(out, "tmp-sessions"))).toBe(false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}, 30_000);

test("replay needs --judge-model and has no default model", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-judge-"));
	try {
		const r = spawnSync("bun", [script, "replay", "--out", path.join(root, "out")], { encoding: "utf8" });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("--judge-model");
		expect(fs.existsSync(path.join(root, "out"))).toBe(false);
		const help = spawnSync("bun", [script, "help"], { encoding: "utf8" }).stdout;
		expect(help).toContain("REQUIRED");
		expect(help).not.toContain("claude-sonnet");
		expect(fs.readFileSync(script, "utf8")).not.toContain("claude-sonnet");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("replay loads a checkout's API with the isolated agent dir, or reports word-search-only replay", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-provider-"));
	try {
		const agent = path.join(root, "agent");
		const vault = path.join(root, "vault");
		const topics = path.join(vault, "agent-lessons", "topics");
		const out = path.join(root, "out");
		const provider = path.join(root, "provider");
		for (const dir of [agent, topics, out, provider]) fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(agent, "autolearn.json"), line({ vaults: { vault }, defaultVault: "vault" }));
		fs.writeFileSync(path.join(topics, "tools.md"), serializeNote({
			topic: "tools", description: "Tools", frontExtra: [], intro: "",
			lessons: [{ title: "car", meta: "2026-12-01 · sample · device", body: "check the car" }],
		}));
		const log = session(header(vault), assistant(1, [call("one", { query: "car" })]), result(2, "one", OLD(L1)));
		const events = extractEvents(log, { host: "fixture", session: "fixture" });
		fs.writeFileSync(path.join(out, "events.jsonl"), events.map(line).join("\n"));
		const run = () => spawnSync("bun", [script, "replay", "--out", out, "--agent-dir", agent, "--judge-model", "fixture/mock"], {
			encoding: "utf8", env: { ...process.env, HOME: root, PI_EMBEDDING_GEMMA2_DIR: provider },
		});
		const apiFile = path.join(provider, "api.ts");
		const expectWordSearchOnly = (result: ReturnType<typeof run>, reason: string) => {
			expect(result.stderr).toBe("");
			expect(result.status).toBe(0);
			expect(result.stdout).toContain(`pi-embedding-gemma2 ${reason} (checked ${apiFile}); replay will use word search only`);
			expect(result.stdout).toContain("sampled 1; semantic answered for 0");
			expect(result.stdout).toContain("임베딩 확장");
		};
		expectWordSearchOnly(run(), "not found");
		fs.writeFileSync(apiFile, 'throw new Error("fixture import failed");');
		expectWordSearchOnly(run(), "could not load: fixture import failed");

		fs.writeFileSync(path.join(agent, "embedding.json"), line({ mode: "on" }));
		fs.writeFileSync(apiFile, `
			import { writeFileSync } from "node:fs";
			export function createEmbeddingApi({ agentDir }) {
				writeFileSync(agentDir + "/fixture.txt", agentDir);
				const vector = Float32Array.of(1);
				const info = { model: "fixture/mock", dim: 1, docFormat: "sample", queryPrompt: "sample" };
				const result = { info, vectors: [vector], ms: 1 };
				return { settings: () => ({ timeoutMs: 1000 }), embedQueries: async () => result,
					embedDocuments: async () => result, topK: () => [{ index: 0, score: 1 }] };
			}
		`);
		const available = run();
		expect(available.stderr).toBe("");
		expect(available.status).toBe(0);
		expect(available.stdout).toContain("sampled 1; semantic answered for 1");
		expect(available.stdout).toContain("identical"); // same title, so no judge subprocess
		const isolated = path.join(out, "replay-agent");
		expect(fs.readFileSync(path.join(isolated, "fixture.txt"), "utf8")).toBe(isolated);
		expect(fs.existsSync(path.join(agent, "fixture.txt"))).toBe(false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("formatVerdicts prints the list-A pick rate and says the intervals are optimistic", () => {
	const j = (verdict: any, aIs: any) => ({ verdict, reason: "", aIs });
	const text = formatVerdicts([j("semantic", "semantic"), j("lexical", "semantic"), j("semantic", "semantic"), j("tie", "lexical"), j("both-miss", "lexical"), { verdict: "identical" as const, reason: "" }]);
	expect(text).toContain("judge picked list A (position-bias check, about 50% expected): 66.7% (2/3");
	expect(text).toContain("optimistic");
	// With no judgement that names its list A there is no such line.
	expect(formatVerdicts([{ verdict: "tie", reason: "" }])).not.toContain("list A");
});
