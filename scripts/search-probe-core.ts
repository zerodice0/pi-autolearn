/**
 * Pure parts of the lesson_search probe: pulling search events out of pi session logs, the usage
 * metrics over them, sampling, and the blind judge prompt and verdict. No file, network or process
 * access happens here; `search-probe.ts` does the I/O.
 */
import { searchTopic } from "../lessons.ts";

// ---------------------------------------------------------------- types

export type Method = "semantic" | "lexical" | "unlabelled";

export interface LessonRef {
	topic: string;
	title: string;
	/** Body text, at most `MAX_BODY_KEPT` characters. */
	body: string;
}

/** One assistant text block or tool call that followed a search before the next user message. */
export interface NextItem {
	/** 1 for the first assistant message after the one that made the search call, 2 for the next one, ... */
	msg: number;
	kind: "text" | "toolCall";
	/** Tool name for a tool call. */
	name?: string;
	/** The text, or the JSON of a tool call's arguments, cut to `MAX_ITEM_CHARS`. */
	text: string;
}

export interface SearchEvent {
	host: string;
	/** Session file path relative to the sessions directory. */
	session: string;
	cwd: string;
	/** ISO time of the assistant entry that made the call. */
	ts: string;
	callId: string;
	query: string;
	topic?: string;
	/** The call passed the text "null" (or similar) as the topic. Before the fix the tool took that as a topic of that name (no results); now it means no topic. */
	nullTopic?: true;
	limit?: number;
	/** `unlabelled`: the answer has no `검색 방식:` first line (written before 0.14.0, an empty query, a no-vault answer or an error). */
	method: Method;
	/** The answer is the text a session without a vault gets, `NO_VAULT_TEXT`. */
	noVault?: true;
	/** Embedding model of a semantic answer. */
	model?: string;
	/** Why the word search ran, as written in the first line. */
	reason?: string;
	/** Tool run time in ms: the tool result's own duration when it has one, else the timestamp difference. */
	latencyMs?: number;
	isError: boolean;
	results: LessonRef[];
	/** Number of lesson_search calls in `next` (counted before any trimming). */
	laterSearches: number;
	next: NextItem[];
}

/** What lesson_search answers when the project has no vault (index.ts), from 0.14.0 on and without a method line. */
export const NO_VAULT_TEXT = "아직 기록된 교훈이 없습니다.";
export const MAX_BODY_KEPT = 1000;
export const MAX_ITEM_CHARS = 4000;
export const MAX_NEXT_ITEMS = 200;

// ---------------------------------------------------------------- reading answers

const SEMANTIC_HEAD = /^검색 방식: 의미 검색 \((.*?)\)/;
/** The reason may hold a newline (a server message), so it runs to the first ")" that ends the line before the blank line. */
const LEXICAL_HEAD = /^검색 방식: 단어 검색 \(이유: ([\s\S]*?)\)(?:\n\n|\s*$)/;

export function parseMethod(text: string): { method: Method; model?: string; reason?: string } {
	const first = text.split("\n", 1)[0] ?? "";
	const s = SEMANTIC_HEAD.exec(first);
	if (s) return { method: "semantic", model: s[1] };
	const l = LEXICAL_HEAD.exec(text);
	if (l) return { method: "lexical", reason: l[1] };
	return { method: "unlabelled" };
}

/** The reason without numbers, parenthesised details and the server's own message, so equal causes group together. */
export function reasonKey(reason: string): string {
	return reason.replace(/\s*\(.*$/s, "").replace(/:.*$/s, "").replace(/\d+/g, "N").trim() || "(empty)";
}

const HEADER = /^### (.+?) › (.+)$/;

/** The lessons an answer shows, in order. An answer with no match (or a topic listing) has none. */
export function parseResults(text: string): LessonRef[] {
	const out: LessonRef[] = [];
	let cur: { topic: string; title: string; lines: string[] } | undefined;
	const close = () => {
		if (!cur) return;
		const lines = cur.lines;
		// The line after the header is the italic metadata line.
		if (lines[0]?.startsWith("*") && lines[0].endsWith("*")) lines.shift();
		const body = lines.join("\n").replace(/^\n+/, "").replace(/\n*--- 일부 단어만 일치 ---\s*$/, "").trim();
		out.push({ topic: cur.topic, title: cur.title, body: body.slice(0, MAX_BODY_KEPT) });
	};
	for (const line of text.split("\n")) {
		const h = HEADER.exec(line);
		if (h) {
			close();
			cur = { topic: h[1], title: h[2].trim(), lines: [] };
		} else if (cur) cur.lines.push(line);
	}
	close();
	return out;
}

// ---------------------------------------------------------------- reading session logs

type Json = Record<string, any>;

const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const asString = (v: unknown) => (typeof v === "string" ? v : undefined);

const resultText = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((c) => (isObj(c) && c.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
};

interface Turn {
	role: "user" | "assistant" | "toolResult";
	ts: string;
	/** assistant: its text blocks and tool calls. */
	items: { kind: "text" | "toolCall"; id?: string; name?: string; text: string; args?: Json }[];
	/** toolResult */
	callId?: string;
	toolName?: string;
	text?: string;
	isError?: boolean;
	durationMs?: number;
}

function toTurn(entry: Json): Turn | undefined {
	const m = entry.message;
	if (entry.type !== "message" || !isObj(m)) return undefined;
	const ts = asString(entry.timestamp) ?? "";
	if (m.role === "user") return { role: "user", ts, items: [] };
	if (m.role === "toolResult")
		return {
			role: "toolResult",
			ts,
			items: [],
			callId: asString(m.toolCallId),
			toolName: asString(m.toolName),
			text: resultText(m.content),
			isError: m.isError === true,
			durationMs: typeof m.durationMs === "number" && Number.isFinite(m.durationMs) ? m.durationMs : undefined,
		};
	if (m.role !== "assistant") return undefined;
	const items: Turn["items"] = [];
	if (typeof m.content === "string") items.push({ kind: "text", text: m.content });
	else if (Array.isArray(m.content))
		for (const c of m.content) {
			if (!isObj(c)) continue;
			if (c.type === "text" && typeof c.text === "string") items.push({ kind: "text", text: c.text });
			else if (c.type === "toolCall" && typeof c.name === "string")
				items.push({ kind: "toolCall", id: asString(c.id), name: c.name, text: safeJson(c.arguments), args: isObj(c.arguments) ? c.arguments : {} });
		}
	return { role: "assistant", ts, items };
}

// ---------------------------------------------------------------- redaction

export const REDACTED = "[REDACTED]";

const KEY_NAMES = "(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|authorization|credential|private[_-]?key)";
const SECRET_PATTERNS: [RegExp, string][] = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
	[/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, `Bearer ${REDACTED}`],
	[/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, REDACTED],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
	[/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
	[/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
	[/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
	// user:password@ in a URL
	[/(:\/\/[^\s\/:@"'\\]+:)[^\s\/@"'\\]+@/g, `$1${REDACTED}@`],
	// name=value, name: value, "name":"value" (also with escaped quotes) for a name that says it is a secret
	[new RegExp(`(${KEY_NAMES}[\\w-]*(?:\\\\*["'])?\\s*[:=]\\s*(?:\\\\*["'])?)[^\\s"'\\\\,;&]{6,}`, "gi"), `$1${REDACTED}`],
	// a long unbroken run of letters and digits that mixes both is most likely a key or hash
	[/\b(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/g, REDACTED],
];

/**
 * A conservative mask for text that may carry a credential: well-known token shapes, private key blocks, Bearer
 * tokens, URL passwords, values after secret-sounding names and long letter-and-digit runs. It is a best effort,
 * not a guarantee: the collected files must still be treated as private.
 */
export function redact(text: string): string {
	let out = text;
	for (const [re, to] of SECRET_PATTERNS) out = out.replace(re, to);
	return out;
}

function safeJson(v: unknown): string {
	try {
		return JSON.stringify(v ?? {}) ?? "{}";
	} catch {
		return "{}";
	}
}

const ms = (iso: string) => {
	const t = Date.parse(iso);
	return Number.isFinite(t) ? t : undefined;
};

/**
 * The lesson_search events of one session log (JSONL text). Each call is paired with its tool result by
 * call id; calls without a result are dropped. The window after a call is every assistant text block and
 * tool call from the next assistant message up to the next user message.
 */
export function extractEvents(jsonl: string, meta: { host: string; session: string }): SearchEvent[] {
	let cwd = "";
	const turns: Turn[] = [];
	for (const line of jsonl.split("\n")) {
		if (!line.trim()) continue;
		let e: unknown;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isObj(e)) continue;
		if (e.type === "session") {
			cwd = asString(e.cwd) ?? cwd;
			continue;
		}
		const t = toTurn(e);
		if (t) turns.push(t);
	}
	const events: SearchEvent[] = [];
	turns.forEach((turn, i) => {
		if (turn.role !== "assistant") return;
		for (const c of turn.items) {
			if (c.kind !== "toolCall" || c.name !== "lesson_search" || !c.id) continue;
			const resIdx = turns.findIndex((t, j) => j > i && t.role === "toolResult" && t.callId === c.id);
			if (resIdx < 0) continue;
			const res = turns[resIdx];
			const text = res.text ?? "";
			const a = c.args ?? {};
			const m = parseMethod(text);
			const t0 = ms(turn.ts);
			const t1 = ms(res.ts);
			const latency = res.durationMs ?? (t0 !== undefined && t1 !== undefined && t1 >= t0 ? t1 - t0 : undefined);
			const next: NextItem[] = [];
			let laterSearches = 0;
			let msg = 0;
			for (let j = i + 1; j < turns.length && turns[j].role !== "user"; j++) {
				if (turns[j].role !== "assistant") continue;
				msg++;
				for (const it of turns[j].items) {
					if (it.kind === "toolCall" && it.name === "lesson_search") laterSearches++;
					if (next.length < MAX_NEXT_ITEMS)
						next.push({ msg, kind: it.kind, ...(it.name ? { name: it.name } : {}), text: redact(it.text).slice(0, MAX_ITEM_CHARS) });
				}
			}
			events.push({
				host: meta.host,
				session: meta.session,
				cwd,
				ts: turn.ts,
				callId: c.id,
				query: typeof a.query === "string" ? a.query : "",
				...(searchTopic(a.topic) !== undefined ? { topic: searchTopic(a.topic) } : {}),
				...(typeof a.topic === "string" && a.topic.trim() !== "" && searchTopic(a.topic) === undefined ? { nullTopic: true as const } : {}),
				...(typeof a.limit === "number" && Number.isFinite(a.limit) ? { limit: a.limit } : {}),
				method: m.method,
				...(m.model !== undefined ? { model: m.model } : {}),
				...(m.reason !== undefined ? { reason: m.reason } : {}),
				...(latency !== undefined ? { latencyMs: latency } : {}),
				...(text.trim() === NO_VAULT_TEXT ? { noVault: true as const } : {}),
				isError: res.isError === true,
				results: parseResults(text),
				laterSearches,
				next,
			});
		}
	});
	return events;
}

/** Drop repeated calls (a forked session repeats the calls of the session it forked from): same host, call id, time and query. */
export function dedupeEvents(events: SearchEvent[]): { kept: SearchEvent[]; dropped: number } {
	const seen = new Set<string>();
	const kept: SearchEvent[] = [];
	for (const e of events) {
		const k = JSON.stringify([e.host, e.callId, e.ts, e.query]);
		if (seen.has(k)) continue;
		seen.add(k);
		kept.push(e);
	}
	return { kept, dropped: events.length - kept.length };
}

// ---------------------------------------------------------------- numbers

/** Nearest-rank percentile of `xs` (p in 0..100); undefined for no values. */
export function percentile(xs: number[], p: number): number | undefined {
	if (!xs.length) return undefined;
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** Wilson score interval for `k` successes in `n` trials (95% by default). */
export function wilson(k: number, n: number, z = 1.96): { lo: number; hi: number } {
	if (n === 0) return { lo: 0, hi: 0 };
	const p = k / n;
	const d = 1 + (z * z) / n;
	const c = p + (z * z) / (2 * n);
	const w = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
	return { lo: Math.max(0, (c - w) / d), hi: Math.min(1, (c + w) / d) };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
export const share = (k: number, n: number) => (n ? `${pct(k / n)} (${k}/${n})` : "-");
export const shareCi = (k: number, n: number) => {
	if (!n) return "-";
	const { lo, hi } = wilson(k, n);
	return `${pct(k / n)} (${k}/${n}, 95% CI ${pct(lo)}–${pct(hi)})`;
};

/** Seeded generator (mulberry32) so a sample can be repeated. */
export function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export function shuffled<T>(xs: readonly T[], seed: number): T[] {
	const r = rng(seed);
	const a = [...xs];
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(r() * (i + 1));
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a;
}

// ---------------------------------------------------------------- signals

/** An event with a query: the empty-query call only lists titles and is left out of the signals. */
export const hasQuery = (e: SearchEvent) => e.query.trim() !== "";

export type Group = "before" | "after" | "other";

/**
 * Which side of the 0.14.0 change each event is on. Answers before 0.14.0 carry no method line and every labelled
 * answer is from 0.14.0 or later, but an unlabelled answer is not always old: a no-vault answer, a tool error and an
 * empty-query title list are unlabelled after 0.14.0 too. So:
 * - an error, a no-vault answer, or an event with no readable time is "other" and left out of both sides;
 * - otherwise a host's events before its first labelled answer are "before" and the rest "after" (a host that
 *   upgraded at some point splits there; a host with no labelled answer is all "before").
 */
export function groupsOf(events: SearchEvent[]): (e: SearchEvent) => Group {
	const firstLabelled = new Map<string, number>();
	for (const e of events) {
		const t = ms(e.ts);
		if (e.method === "unlabelled" || e.isError || t === undefined) continue;
		firstLabelled.set(e.host, Math.min(firstLabelled.get(e.host) ?? Infinity, t));
	}
	return (e) => {
		const t = ms(e.ts);
		if (e.isError || e.noVault || t === undefined) return "other";
		return t < (firstLabelled.get(e.host) ?? Infinity) ? "before" : "after";
	};
}

/** Another lesson_search came from a later assistant message before the next user message. */
export const requeried = (e: SearchEvent) => e.laterSearches > 0;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

const PHRASE_MIN = 10;
const PHRASE_MAX = 80;

/** Distinctive phrases of a lesson body: code spans and 「quoted」 text of at least `PHRASE_MIN` characters. */
export function distinctivePhrases(body: string): string[] {
	const out = new Set<string>();
	for (const m of body.matchAll(/`([^`\n]+)`|「([^」\n]+)」/g)) {
		const p = norm(m[1] ?? m[2]);
		if (p.length >= PHRASE_MIN && p.length <= PHRASE_MAX) out.add(p);
	}
	return [...out];
}

/** The text a later use would show up in: assistant text and tool arguments, except other lesson searches. */
export function laterHaystack(e: SearchEvent): string {
	return norm(e.next.filter((n) => n.name !== "lesson_search").map((n) => n.text).join("\n"));
}

export interface Usage {
	/** A returned lesson's title or distinctive phrase shows up later. */
	used: boolean;
	/** A returned lesson's full title shows up later (the stricter signal). */
	byTitle: boolean;
}

/** Is a lesson of `results` used in the window of `e`? `results` may come from another event (a control). */
export function usage(e: SearchEvent, results: LessonRef[] = e.results): Usage {
	const hay = laterHaystack(e);
	const q = norm(e.query);
	let used = false;
	let byTitle = false;
	for (const l of results) {
		const title = norm(l.title);
		if (title && hay.includes(title)) {
			used = byTitle = true;
			break;
		}
		if (!used && distinctivePhrases(l.body).some((p) => !q.includes(p) && hay.includes(p))) used = true;
	}
	return { used, byTitle };
}

// ---------------------------------------------------------------- report

const lat = (xs: SearchEvent[]) => {
	const v = xs.map((e) => e.latencyMs).filter((x): x is number => x !== undefined);
	return v.length ? `p50 ${percentile(v, 50)} ms, p95 ${percentile(v, 95)} ms (n=${v.length})` : "no latency data";
};

function methodSection(es: SearchEvent[]): string[] {
	const n = es.length;
	const count = (m: Method) => es.filter((e) => e.method === m).length;
	const lines = [
		`  calls ${n}; semantic ${share(count("semantic"), n)}, lexical (labelled) ${share(count("lexical"), n)}, unlabelled/pre-0.14 ${share(count("unlabelled"), n)}`,
		`  empty answers (no lesson shown): ${share(es.filter((e) => !e.results.length).length, n)}; tool errors: ${es.filter((e) => e.isError).length}; no-vault answers: ${es.filter((e) => e.noVault).length}`,
	];
	const reasons = new Map<string, number>();
	for (const e of es) if (e.method === "lexical") reasons.set(reasonKey(e.reason ?? ""), (reasons.get(reasonKey(e.reason ?? "")) ?? 0) + 1);
	if (reasons.size) for (const [r, c] of [...reasons].sort((a, b) => b[1] - a[1])) lines.push(`    fallback reason: ${r}: ${c}`);
	const nt = es.filter((e) => e.nullTopic);
	if (nt.length) lines.push(`  topic passed as the text "null": ${share(nt.length, n)}; of those, empty answers ${share(nt.filter((e) => !e.results.length).length, nt.length)}`);
	lines.push(`  latency semantic: ${lat(es.filter((e) => e.method === "semantic"))}`);
	lines.push(`  latency lexical (labelled): ${lat(es.filter((e) => e.method === "lexical"))}`);
	lines.push(`  latency unlabelled/pre-0.14 (word search): ${lat(es.filter((e) => e.method === "unlabelled"))}`);
	return lines;
}

/** A shifted pairing: each event with the results of another event, for a chance baseline of `usage`. */
export function controlUsage(events: SearchEvent[], seed: number): { used: number; n: number } {
	const withResults = events.filter((e) => e.results.length);
	if (withResults.length < 2) return { used: 0, n: 0 };
	const order = shuffled(withResults, seed);
	let used = 0;
	let n = 0;
	order.forEach((e, i) => {
		const other = order[(i + 1) % order.length];
		if (other === e || other.callId === e.callId) return;
		n++;
		if (usage(e, other.results).used) used++;
	});
	return { used, n };
}

/** The whole text report: operations per host and overall, re-query rate, usage rate. */
export function formatReport(events: SearchEvent[], opts: { skippedHosts?: string[]; seed?: number } = {}): string {
	const out: string[] = [];
	const hosts = [...new Set(events.map((e) => e.host))].sort();
	const sessions = (es: SearchEvent[]) => new Set(es.map((e) => `${e.host}\u0000${e.session}`)).size;
	out.push("lesson_search probe report", "");
	out.push(`events: ${events.length} calls in ${sessions(events)} sessions on ${hosts.length} hosts`);
	if (opts.skippedHosts?.length) out.push(`hosts skipped: ${opts.skippedHosts.join("; ")}`);
	out.push("", "(a) operations", "");
	for (const h of hosts) {
		const es = events.filter((e) => e.host === h);
		out.push(`[${h}] ${es.length} calls in ${sessions(es)} sessions`, ...methodSection(es), "");
	}
	out.push(`[all hosts] ${events.length} calls`, ...methodSection(events), "");

	const q = events.filter(hasQuery);
	const group = groupsOf(events);
	const before = q.filter((e) => group(e) === "before");
	const after = q.filter((e) => group(e) === "after");
	const other = q.filter((e) => group(e) === "other");
	out.push("(b) re-query rate (WEAK signal)", "");
	out.push(
		"  A call counts as re-queried when another lesson_search follows from a later assistant message before the next user message.",
		"  A re-query may mean the first answer missed, but also a second topic or a deliberate follow-up; a missing re-query does not mean the answer helped.",
		`  events with a query: before 0.14.0 = ${before.length}, after = ${after.length}; left out as "other" (tool errors, no-vault answers, no readable time): ${other.length}; empty-query title listings left out`,
		"  Before and after are split per host at the time of that host's first labelled answer (a host with none counts as before).",
		"  The 95% intervals (Wilson) assume independent calls, but calls cluster by session and project, so they are optimistic: treat them as a lower bound on the real uncertainty.",
	);
	const rq = (es: SearchEvent[]) => shareCi(es.filter(requeried).length, es.length);
	out.push(`  before: ${rq(before)}`, `  after:  ${rq(after)}`);
	for (const m of ["semantic", "lexical"] as const) {
		const es = after.filter((e) => e.method === m);
		out.push(`  after, ${m}: ${rq(es)}`);
	}
	out.push("");

	out.push("(c) usage rate (WEAK signal)", "");
	out.push(
		"  A call counts as used when a returned lesson's title, or a distinctive phrase of its body (a code span or 「quote」 of 10-80 characters not in the query),",
		"  appears in assistant text or tool arguments before the next user message (other lesson_search calls excluded). Text is cut per item, so late phrases in long tool arguments are missed.",
		"  The phrase check also fires by chance (shared commands, paths): the chance baseline pairs each call with another call's answer.",
	);
	const withRes = (es: SearchEvent[]) => es.filter((e) => e.results.length);
	for (const [label, es] of [["before", before], ["after", after]] as const) {
		const r = withRes(es);
		const u = r.map((e) => usage(e));
		const ctl = controlUsage(r, opts.seed ?? 1);
		out.push(
			`  ${label}: events with a result = ${r.length}; used (title or phrase) ${shareCi(u.filter((x) => x.used).length, r.length)}; used by title ${shareCi(u.filter((x) => x.byTitle).length, r.length)}; chance baseline ${shareCi(ctl.used, ctl.n)}`,
		);
	}
	for (const m of ["semantic", "lexical"] as const) {
		const r = withRes(after.filter((e) => e.method === m));
		out.push(`  after, ${m}: events with a result = ${r.length}; used ${shareCi(r.filter((e) => usage(e).used).length, r.length)}`);
	}
	return out.join("\n");
}

// ---------------------------------------------------------------- replay: sample, judge prompt, verdict

export interface Query {
	query: string;
	topic?: string;
	limit?: number;
}

export type Verdict = "lexical" | "semantic" | "tie" | "both-miss";

/**
 * A repeatable sample: the events are put in a fixed order, shuffled with `seed`, and walked until
 * `n` were accepted. `accept` returns undefined to take an event or a skip reason, which is counted.
 * An event repeating an earlier accepted query (same query, topic, limit and cwd) is skipped as a duplicate.
 */
export function pickSample(
	events: SearchEvent[],
	n: number,
	seed: number,
	accept: (e: SearchEvent) => string | undefined,
): { picked: SearchEvent[]; skipped: Map<string, number> } {
	const sorted = [...events].sort((a, b) => `${a.host}|${a.session}|${a.callId}`.localeCompare(`${b.host}|${b.session}|${b.callId}`));
	const picked: SearchEvent[] = [];
	const skipped = new Map<string, number>();
	const seen = new Set<string>();
	for (const e of shuffled(sorted, seed)) {
		if (picked.length >= n) break;
		const key = JSON.stringify([e.query, e.topic ?? null, e.limit ?? null, e.cwd]);
		const why = seen.has(key) ? "duplicate query" : accept(e);
		if (why) {
			skipped.set(why, (skipped.get(why) ?? 0) + 1);
			continue;
		}
		seen.add(key);
		picked.push(e);
	}
	return { picked, skipped };
}

const BODY_SHOWN = 300;

/** Titles and short bodies of an answer, ready for the judge. */
export function judgeList(results: LessonRef[]): string {
	if (!results.length) return "(no results)";
	return results
		.map((r, i) => {
			const body = r.body.replace(/\s+/g, " ").trim();
			return `${i + 1}. [${r.topic}] ${r.title}\n   ${body.length > BODY_SHOWN ? `${body.slice(0, BODY_SHOWN)}…` : body}`;
		})
		.join("\n");
}

export interface JudgeCase {
	query: Query;
	/** Which method's list is shown as list A. */
	aIs: "lexical" | "semantic";
	prompt: string;
}

/** The blind comparison prompt. `swap` puts the semantic list first. */
export function buildJudgePrompt(q: Query, lexical: LessonRef[], semantic: LessonRef[], swap: boolean): JudgeCase {
	const a = swap ? semantic : lexical;
	const b = swap ? lexical : semantic;
	const prompt = [
		"You compare two result lists from a search over short engineering lessons (notes an agent wrote for itself).",
		"An agent issued the search query below while working. Decide which list better serves that query: which one puts lessons the agent would want for this query higher and shows fewer irrelevant ones.",
		"The lists come from two unnamed methods, in random order. Do not guess which is which.",
		"",
		`Query: ${q.query}`,
		q.topic ? `Topic filter: ${q.topic}` : "Topic filter: none",
		"",
		"List A:",
		judgeList(a),
		"",
		"List B:",
		judgeList(b),
		"",
		'Answer with one JSON object and nothing else: {"verdict": "A" | "B" | "tie" | "both_miss", "reason": "<one line>"}',
		'"tie": both lists serve the query about equally well. "both_miss": neither list has a lesson that fits the query.',
	].join("\n");
	return { query: q, aIs: swap ? "semantic" : "lexical", prompt };
}

export interface Judged {
	verdict: Verdict;
	reason: string;
}

/** Read the judge's answer (it may wrap the JSON in text or a code fence) and map A/B back to the methods. */
export function parseJudge(text: string, aIs: "lexical" | "semantic"): Judged | undefined {
	for (const m of text.matchAll(/\{[^{}]*\}/g)) {
		let j: unknown;
		try {
			j = JSON.parse(m[0]);
		} catch {
			continue;
		}
		if (!isObj(j) || typeof j.verdict !== "string") continue;
		const v = j.verdict.trim().toLowerCase().replace(/[\s-]+/g, "_");
		const reason = typeof j.reason === "string" ? j.reason.replace(/\s+/g, " ").trim() : "";
		const other = aIs === "lexical" ? "semantic" : "lexical";
		if (v === "a") return { verdict: aIs, reason };
		if (v === "b") return { verdict: other, reason };
		if (v === "tie") return { verdict: "tie", reason };
		if (v === "both_miss" || v === "bothmiss") return { verdict: "both-miss", reason };
	}
	return undefined;
}

export interface Judgement {
	verdict: Verdict | "identical";
	reason: string;
	/** Which method's list was shown as list A. */
	aIs?: "lexical" | "semantic";
}

/** Counts, shares and 95% intervals of the judged verdicts (identical lists are counted apart). */
export function formatVerdicts(js: Judgement[]): string {
	const judged = js.filter((j) => j.verdict !== "identical");
	const n = judged.length;
	const c = (v: Verdict) => judged.filter((j) => j.verdict === v).length;
	const lines = [
		`judged ${n}; identical lists (not judged) ${js.length - n}`,
		`  semantic better: ${shareCi(c("semantic"), n)}`,
		`  lexical better:  ${shareCi(c("lexical"), n)}`,
		`  tie:             ${shareCi(c("tie"), n)}`,
		`  both miss:       ${shareCi(c("both-miss"), n)}`,
	];
	const decided = c("semantic") + c("lexical");
	if (decided) lines.push(`  among decided (semantic vs lexical): semantic ${shareCi(c("semantic"), decided)}`);
	// Position-bias check: with the order random, a judge with no position preference picks list A about half of the time.
	const picked = judged.filter((j) => j.aIs && (j.verdict === "semantic" || j.verdict === "lexical"));
	if (picked.length) lines.push(`  judge picked list A (position-bias check, about 50% expected): ${shareCi(picked.filter((j) => j.verdict === j.aIs).length, picked.length)}`);
	lines.push("  The intervals assume independent queries; queries cluster by project and session, so they are optimistic.");
	return lines.join("\n");
}

export interface Judging {
	judged?: Judged;
	attempts: number;
	/** Why the last attempt failed, when none gave a verdict. */
	error?: string;
}

/** Ask the judge (`run` returns its raw answer), once more when the call fails or the answer cannot be read. */
export async function judgeWithRetry(
	c: JudgeCase,
	run: (prompt: string) => Promise<string>,
	retries = 1,
): Promise<Judging> {
	let error = "";
	for (let attempt = 1; attempt <= retries + 1; attempt++) {
		try {
			const judged = parseJudge(await run(c.prompt), c.aIs);
			if (judged) return { judged, attempts: attempt };
			error = "answer has no readable verdict";
		} catch (e: any) {
			error = String(e?.message ?? e);
		}
	}
	return { attempts: retries + 1, error };
}
