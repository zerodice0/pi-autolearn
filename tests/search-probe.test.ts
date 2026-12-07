// scripts/search-probe: event extraction from session logs, re-query and usage signals, sampling,
// the blind judge prompt and its verdict, and the collect/report commands on synthetic sessions.
import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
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
	groupOf,
	judgeWithRetry,
	parseJudge,
	parseMethod,
	parseResults,
	percentile,
	pickSample,
	reasonKey,
	requeried,
	shuffled,
	usage,
	wilson,
} from "../scripts/search-probe-core.ts";
import { MENTIONS_SEARCH, parseArgs, remoteScript } from "../scripts/search-probe.ts";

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
	expect(parseMethod(SEM(L1))).toEqual({ method: "semantic", model: "embeddinggemma" });
	expect(parseMethod(LEX("임베딩 서버를 쓸 수 없음: 꺼짐", L1))).toEqual({ method: "lexical", reason: "임베딩 서버를 쓸 수 없음: 꺼짐" });
	expect(parseMethod(OLD(L1)).method).toBe("unlabelled");
	// A reason that itself has parentheses is read to the closing one.
	expect(parseMethod("검색 방식: 단어 검색 (이유: 교훈 3개의 벡터가 아직 없음 (백그라운드에서 만드는 중))\n\nx").reason).toBe("교훈 3개의 벡터가 아직 없음 (백그라운드에서 만드는 중)");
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

test("groupOf, percentile and wilson", () => {
	expect(groupOf(mk({ method: "unlabelled" }))).toBe("before");
	expect(groupOf(mk({ method: "semantic" }))).toBe("after");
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
	expect(() => remoteScript(undefined, "1' ; x")).toThrow();
	const s = remoteScript(undefined, "2026-11-01");
	expect(s).toContain("PI_CODING_AGENT_DIR");
	expect(s).toContain("-newermt '2026-11-01'");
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
