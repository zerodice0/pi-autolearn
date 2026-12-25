#!/usr/bin/env bun
/**
 * Measures how lesson_search behaves in real use. Three subcommands:
 *
 *   collect  read pi session logs (this host, `--hosts` over ssh, `--dir` folders) into events.jsonl
 *   report   operations, re-query rate and usage rate from the collected events
 *   replay   compare the word search and the semantic search on sampled old queries with a blind judge
 *
 * Run `bun scripts/search-probe.ts help` for the options. Collected data holds private queries: keep the
 * output folder outside any repository (this script refuses a folder inside this one).
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { EmbeddingApi } from "../embedding-link.ts";
import {
	type Judgement,
	type LessonRef,
	type SearchEvent,
	buildJudgePrompt,
	dedupeEvents,
	extractEvents,
	formatReport,
	formatVerdicts,
	groupsOf,
	hasQuery,
	judgeWithRetry,
	parseResults,
	pickSample,
	replayUnavailableReason,
	rng,
} from "./search-probe-core.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- arguments

interface Args {
	cmd: string;
	opts: Map<string, string[]>;
	flags: Set<string>;
}

const BOOLEAN = new Set(["no-local", "help"]);

export function parseArgs(argv: string[]): Args {
	const [cmd = "help", ...rest] = argv;
	const opts = new Map<string, string[]>();
	const flags = new Set<string>();
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (!a.startsWith("--")) throw new Error(`unexpected argument: ${a}`);
		const k = a.slice(2);
		if (BOOLEAN.has(k)) flags.add(k);
		else {
			const v = rest[++i];
			if (v === undefined) throw new Error(`--${k} needs a value`);
			opts.set(k, [...(opts.get(k) ?? []), v]);
		}
	}
	return { cmd, opts, flags };
}

const opt = (a: Args, k: string) => a.opts.get(k)?.at(-1);
const num = (a: Args, k: string, d: number) => {
	const v = opt(a, k);
	if (v === undefined) return d;
	const n = Number(v);
	if (!Number.isFinite(n)) throw new Error(`--${k} must be a number`);
	return n;
};

const HELP = `usage: bun scripts/search-probe.ts <collect|report|replay> [options]

common
  --out <dir>          data folder (default ~/.cache/search-probe-data); must be outside this repository

collect
  --hosts a,b,...      ssh hosts whose ~/.pi/agent/sessions to read (BatchMode; unreachable hosts are skipped)
  --dir [label=]<path> a sessions folder on this machine (repeatable); label names its host column
  --no-local           do not read this machine's own sessions
  --local-name <name>  host label of this machine (default "local")
  --agent-dir <dir>    this machine's agent dir (default $PI_CODING_AGENT_DIR or ~/.pi/agent)
  --remote-agent-dir <dir>  agent dir on the ssh hosts (default ~/.pi/agent there)
  --since <time>       only session files modified after then; needs an explicit offset: 2026-11-01T00:00:00Z or 2026-11-01T09:00:00+09:00
  --ssh-timeout-ms <n> per host (default 900000)   --max-mb <n>  per host download limit (default 600)

report
  --seed <n>           seed of the chance baseline (default 1)

replay
  --sample <n>         queries to judge (default 100)   --seed <n>  sampling seed (default 1)
  --judge-model <id>   REQUIRED: judge model for \`pi --model\`, as <provider/model>
  --pi-bin <path>      pi command (default pi)   --judge-timeout-ms <n>  per call (default 180000)
  --concurrency <n>    judge calls at a time (default 2)
  --config <file>      autolearn.json used to find each query's vault (default <agent-dir>/autolearn.json)
  --embedding-config <file>  embedding.json copied into the isolated agent dir (default <agent-dir>/embedding.json)
  PI_EMBEDDING_GEMMA2_DIR   provider checkout (default ../pi-embedding-gemma2 from the repo root)
  --agent-dir <dir>    the real agent dir the two files above are read from
  --judge-agent-dir <dir>  agent dir of the pi judge process, for its login (default: --agent-dir)
`;

// ---------------------------------------------------------------- files

const defaultOut = () => path.join(os.homedir(), ".cache", "search-probe-data");

function outDir(a: Args): string {
	const dir = path.resolve(opt(a, "out") ?? defaultOut());
	const rel = path.relative(repoRoot, dir);
	if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) throw new Error(`--out ${dir} is inside the repository; the data holds private queries`);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

/**
 * `--since` as epoch milliseconds. The time needs an explicit offset or Z: the local read and the remote `find` would
 * otherwise take a bare date in different time zones (UTC here, the host's local time there).
 */
export function parseSince(v: string): number {
	const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})$/.exec(v.trim());
	const t = m ? Date.parse(`${m[1]}T${m[2]}${m[3]}`) : NaN;
	if (!Number.isFinite(t))
		throw new Error(`--since "${v}" needs an explicit time zone, e.g. 2026-11-01T00:00:00Z or 2026-11-01T09:00:00+09:00 (a date without an offset is read in a different zone on each host)`);
	return t;
}

const agentDirOf = (a: Args) => path.resolve(opt(a, "agent-dir") ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"));

function walkJsonl(dir: string): string[] {
	const out: string[] = [];
	const rec = (d: string) => {
		let ents: fs.Dirent[];
		try {
			ents = fs.readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of ents.sort((x, y) => x.name.localeCompare(y.name))) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) rec(p);
			else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
		}
	};
	rec(dir);
	return out;
}

/** A session file can hold a search call only when it names the tool in a call or a result. */
export const MENTIONS_SEARCH = /"(toolName|name)": ?"lesson_search"/;

interface HostSummary {
	host: string;
	status: "ok" | "skipped";
	reason?: string;
	files: number;
	events: number;
}

/** Read the lesson_search events of every session file under `root`. */
function readSessionsDir(root: string, host: string, since?: number): { events: SearchEvent[]; files: number } {
	const events: SearchEvent[] = [];
	let files = 0;
	for (const f of walkJsonl(root)) {
		try {
			if (since !== undefined && fs.statSync(f).mtimeMs < since) continue;
			const text = fs.readFileSync(f, "utf8");
			if (!MENTIONS_SEARCH.test(text)) continue;
			files++;
			events.push(...extractEvents(text, { host, session: path.relative(root, f) }));
		} catch {
			// An unreadable file is left out of the counts.
		}
	}
	return { events, files };
}

// ---------------------------------------------------------------- ssh

const SSH_OPTS = ["-T", "-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no"];

/** Remote side: tar+gzip only the session files that name the tool, so unrelated sessions are never sent. */
export function remoteScript(remoteAgentDir: string | undefined, sinceMs: number | undefined): string {
	if (sinceMs !== undefined && !Number.isFinite(sinceMs)) throw new Error("--since is not a time");
	// Both GNU and BSD find read "YYYY-MM-DD HH:MM:SS +0000" (BSD find reads neither "Z" nor "@epoch"), so the time goes out in UTC.
	const since = sinceMs === undefined ? undefined : `${new Date(sinceMs).toISOString().slice(0, 19).replace("T", " ")} +0000`;
	if (remoteAgentDir !== undefined && !/^[A-Za-z0-9_./~-]+$/.test(remoteAgentDir)) throw new Error("--remote-agent-dir has characters this script does not pass to a shell");
	const base = remoteAgentDir ? (remoteAgentDir.startsWith("~/") ? `"$HOME/${remoteAgentDir.slice(2)}"` : `"${remoteAgentDir}"`) : '"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"';
	return [
		"set -u",
		`cd ${base}/sessions 2>/dev/null || { echo "no sessions folder" >&2; exit 3; }`,
		`list=$(mktemp) && trap 'rm -f "$list"' EXIT`,
		// "--null" (not -Z, which means decompress on BSD grep); "/dev/null" keeps GNU xargs from running grep on stdin when find
		// finds nothing; xargs exits 123 when some file has no match, which is not an error here.
		`find . -name '*.jsonl' ${since ? `-newermt '${since}' ` : ""}-print0 | xargs -0 grep -l --null -E '"(toolName|name)": ?"lesson_search"' /dev/null > "$list" 2>/dev/null || true`,
		`[ -s "$list" ] || exit 0`,
		`tar -czf - --null -T "$list"`,
	].join("\n");
}

/** ssh children still running, so a signal can stop them. */
const liveChildren = new Set<ReturnType<typeof spawn>>();

function fetchHost(host: string, script: string, dest: string, timeoutMs: number, maxBytes: number): Promise<{ ok: true; bytes: number } | { ok: false; reason: string }> {
	return new Promise((resolve) => {
		const out = fs.createWriteStream(dest);
		const child = spawn("ssh", [...SSH_OPTS.filter((o) => o !== "-n"), "--", host, "bash -s"], { stdio: ["pipe", "pipe", "pipe"] });
		liveChildren.add(child);
		let bytes = 0;
		let err = "";
		let failure = "";
		const stop = (why: string) => {
			failure ||= why;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(() => stop(`timed out after ${timeoutMs} ms`), timeoutMs);
		child.stdout.on("data", (b: Buffer) => {
			bytes += b.length;
			if (bytes > maxBytes) stop(`download exceeded ${Math.round(maxBytes / 1e6)} MB`);
			else out.write(b);
		});
		child.stderr.on("data", (b: Buffer) => {
			if (err.length < 400) err += b.toString();
		});
		child.stdin.on("error", () => {});
		child.stdin.end(script);
		child.on("error", (e) => stop(`cannot run ssh: ${e.message}`));
		child.on("close", (code) => {
			liveChildren.delete(child);
			clearTimeout(timer);
			out.end(() => {
				if (failure) resolve({ ok: false, reason: failure });
				else if (code !== 0) resolve({ ok: false, reason: `ssh failed (exit ${code}): ${err.trim().split("\n")[0] ?? ""}`.trim() });
				else resolve({ ok: true, bytes });
			});
		});
	});
}

async function collectRemote(host: string, a: Args, scratch: string, since?: number): Promise<{ events: SearchEvent[]; summary: HostSummary }> {
	const tmp = fs.mkdtempSync(path.join(scratch, "host-"));
	const skip = (reason: string) => ({ events: [], summary: { host, status: "skipped" as const, reason, files: 0, events: 0 } });
	try {
		const archive = path.join(tmp, "sessions.tgz");
		const r = await fetchHost(host, remoteScript(opt(a, "remote-agent-dir"), since), archive, num(a, "ssh-timeout-ms", 900_000), num(a, "max-mb", 600) * 1e6);
		if (!r.ok) return skip(r.reason);
		const root = path.join(tmp, "sessions");
		fs.mkdirSync(root);
		if (r.bytes > 0) execFileSync("tar", ["-xzf", archive, "-C", root], { stdio: ["ignore", "ignore", "pipe"] });
		const { events, files } = readSessionsDir(root, host);
		return { events, summary: { host, status: "ok", files, events: events.length } };
	} catch (e: any) {
		return skip(`extract failed: ${String(e?.message ?? e).split("\n")[0]}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- collect

/** Where downloaded sessions are unpacked: inside the data folder (private, 0700), cleared at the start and the end of collect and on SIGINT/SIGTERM. */
const SCRATCH = "tmp-sessions";

async function collect(a: Args): Promise<void> {
	const since = opt(a, "since") ? parseSince(opt(a, "since")!) : undefined;
	const out = outDir(a);
	const scratch = path.join(out, SCRATCH);
	const clean = () => fs.rmSync(scratch, { recursive: true, force: true });
	const onSignal = (sig: NodeJS.Signals) => {
		for (const c of liveChildren) c.kill("SIGKILL");
		clean();
		process.exit(sig === "SIGINT" ? 130 : 143);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	clean();
	fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
	try {
		await collectInto(a, out, scratch, since);
	} finally {
		clean();
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

async function collectInto(a: Args, out: string, scratch: string, since: number | undefined): Promise<void> {
	const all: SearchEvent[] = [];
	const summaries: HostSummary[] = [];
	const add = (host: string, events: SearchEvent[], files: number) => {
		all.push(...events);
		summaries.push({ host, status: "ok", files, events: events.length });
	};
	if (!a.flags.has("no-local")) {
		const sessions = path.join(agentDirOf(a), "sessions");
		if (fs.existsSync(sessions)) {
			const r = readSessionsDir(sessions, opt(a, "local-name") ?? "local", since);
			add(opt(a, "local-name") ?? "local", r.events, r.files);
		} else summaries.push({ host: opt(a, "local-name") ?? "local", status: "skipped", reason: `${sessions} does not exist`, files: 0, events: 0 });
	}
	for (const d of a.opts.get("dir") ?? []) {
		const eq = d.indexOf("=");
		const [label, p] = eq > 0 ? [d.slice(0, eq), d.slice(eq + 1)] : [path.basename(path.resolve(d)), d];
		const r = readSessionsDir(path.resolve(p), label, since);
		add(label, r.events, r.files);
	}
	const hosts = (opt(a, "hosts") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
	for (const host of hosts) {
		process.stderr.write(`collecting from ${host} ...\n`);
		const r = await collectRemote(host, a, scratch, since);
		all.push(...r.events);
		summaries.push(r.summary);
		if (r.summary.status === "skipped") process.stderr.write(`  skipped ${host}: ${r.summary.reason}\n`);
	}
	const { kept, dropped } = dedupeEvents(all);
	const stamp = (e: SearchEvent) => Date.parse(e.ts) || 0;
	kept.sort((x, y) => x.host.localeCompare(y.host) || stamp(x) - stamp(y) || x.callId.localeCompare(y.callId));
	fs.writeFileSync(path.join(out, "events.jsonl"), kept.map((e) => JSON.stringify(e)).join("\n") + (kept.length ? "\n" : ""), { mode: 0o600 });
	fs.writeFileSync(path.join(out, "hosts.json"), `${JSON.stringify({ collectedAt: new Date().toISOString(), duplicatesDropped: dropped, hosts: summaries }, null, 1)}\n`, { mode: 0o600 });
	for (const s of summaries) console.log(`${s.host}: ${s.status === "ok" ? `${s.events} calls from ${s.files} session files` : `SKIPPED (${s.reason})`}`);
	console.log(`wrote ${kept.length} events to ${path.join(out, "events.jsonl")} (${dropped} repeated calls dropped)`);
}

// ---------------------------------------------------------------- report

function loadEvents(out: string): SearchEvent[] {
	const file = path.join(out, "events.jsonl");
	if (!fs.existsSync(file)) throw new Error(`${file} not found; run collect first`);
	return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SearchEvent);
}

function skippedHosts(out: string): string[] {
	try {
		const j = JSON.parse(fs.readFileSync(path.join(out, "hosts.json"), "utf8"));
		return (j.hosts as HostSummary[]).filter((h) => h.status === "skipped").map((h) => `${h.host} (${h.reason})`);
	} catch {
		return [];
	}
}

function report(a: Args): void {
	const out = outDir(a);
	const text = formatReport(loadEvents(out), { skippedHosts: skippedHosts(out), seed: num(a, "seed", 1) });
	fs.writeFileSync(path.join(out, "report.txt"), `${text}\n`, { mode: 0o600 });
	console.log(text);
}

// ---------------------------------------------------------------- replay

const PI_FLAGS = ["--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp", "--no-themes"];

/** One judge call through the pi CLI in print mode; rejects on a non-zero exit or after `timeoutMs`. */
function runPi(bin: string, model: string, prompt: string, cwd: string, agentDir: string, timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, [...PI_FLAGS, "--model", model, "-p", prompt], { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
		child.stderr.on("data", (b: Buffer) => (stderr = (stderr + b.toString()).slice(-400)));
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (timedOut) reject(new Error(`judge timed out after ${timeoutMs} ms`));
			else if (code !== 0) reject(new Error(`pi exited ${code}: ${stderr.trim().split("\n").at(-1) ?? ""}`));
			else resolve(stdout);
		});
	});
}

async function pool<T, R>(items: T[], size: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.max(1, size) }, async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await fn(items[i], i);
			}
		}),
	);
	return out;
}

const sameTitles = (x: LessonRef[], y: LessonRef[]) => x.length === y.length && x.every((l, i) => l.topic === y[i].topic && l.title === y[i].title);

async function loadReplayEmbedding(agentDir: string): Promise<EmbeddingApi | undefined> {
	const apiFile = path.resolve(process.env.PI_EMBEDDING_GEMMA2_DIR || path.join(repoRoot, "../pi-embedding-gemma2"), "api.ts");
	let reason = "not found";
	if (fs.existsSync(apiFile)) {
		try {
			const { createEmbeddingApi } = await import(pathToFileURL(apiFile).href);
			return createEmbeddingApi({ agentDir });
		} catch (error) {
			reason = `could not load: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	console.log(`pi-embedding-gemma2 ${reason} (checked ${apiFile}); replay will use word search only (no semantic comparisons).`);
	return undefined;
}

async function replay(a: Args): Promise<void> {
	const model = opt(a, "judge-model");
	if (!model) throw new Error("replay needs --judge-model <provider/model> (there is no default: the judge costs tokens, so name it)");
	const out = outDir(a);
	const realAgent = agentDirOf(a);
	const n = num(a, "sample", 100);
	const seed = num(a, "seed", 1);
	const piBin = opt(a, "pi-bin") ?? "pi";
	const judgeTimeout = num(a, "judge-timeout-ms", 180_000);
	// The judge only reads pi's auth and model settings, so it runs against the real agent dir (a no-session print run).
	const judgeAgent = path.resolve(opt(a, "judge-agent-dir") ?? realAgent);
	const configFile = path.resolve(opt(a, "config") ?? path.join(realAgent, "autolearn.json"));
	const embeddingFile = path.resolve(opt(a, "embedding-config") ?? path.join(realAgent, "embedding.json"));

	// Everything the search code may write (vector cache, embedding state) goes to an isolated agent dir;
	// the real config files are only read.
	const isolated = path.join(out, "replay-agent");
	fs.mkdirSync(isolated, { recursive: true, mode: 0o700 });
	const embedding = await loadReplayEmbedding(isolated);
	if (embedding) fs.copyFileSync(embeddingFile, path.join(isolated, "embedding.json"));
	process.env.PI_CODING_AGENT_DIR = isolated;
	delete process.env.PI_SUBAGENT_CHILD;
	const lessons = await import("../lessons.ts");
	const semantic = await import("../semantic.ts");

	const cfg = lessons.loadConfig(configFile);
	const vaults = lessons.discoverVaults(cfg);
	const resolved = new Map<string, string | { dir: string }>();
	const vaultOf = (e: SearchEvent): string | { dir: string } => {
		const hit = resolved.get(e.cwd);
		if (hit) return hit;
		let r: string | { dir: string };
		if (!e.cwd) r = "session has no cwd";
		else {
			const root = lessons.projectRoot(e.cwd);
			const res = lessons.resolveProject(root, cfg, vaults);
			if (res.kind === "ask") r = "no vault rule or choice for the project";
			else if (res.kind === "off") r = "project off or vault not found on this host";
			// Without a rule or a stored choice a project gets the default vault; for a project that is not on this host that is only a guess.
			else if (!res.ruled && !lessons.projectEntry(cfg.projects, root) && !fs.existsSync(e.cwd)) r = "project not on this host and no rule or choice (only the default vault would apply)";
			else {
				const dir = lessons.checkDirs(res.vaultPath, res.dir)?.dir;
				// Replay sends the vault's lessons to the embedding server; a vault switched off there is left out.
				const off = dir && embedding ? lessons.embeddingOffReasonForDir(cfg, vaults, dir) : undefined;
				r = off ? "embedding is switched off for the vault" : dir && lessons.readNotes(dir).length ? { dir } : "vault folder has no lessons";
			}
		}
		resolved.set(e.cwd, r);
		return r;
	};

	const all = loadEvents(out);
	const group = groupsOf(all);
	const pool0 = all.filter((e) => group(e) === "before" && hasQuery(e) && !e.isError);
	const accept = (e: SearchEvent) => {
		const v = vaultOf(e);
		return typeof v === "string" ? v : undefined;
	};
	const { picked, skipped } = pickSample(pool0, n, seed, accept);

	// Build each vault's vector cache first so the semantic path answers by meaning.
	const dirs = [...new Set(picked.map((e) => (vaultOf(e) as { dir: string }).dir))];
	for (const dir of embedding ? dirs : []) {
		const deadline = Date.now() + 15 * 60_000;
		for (;;) {
			const r = await semantic.searchLessonsSemantic(dir, { query: "warm up the vector cache" }, { embedding });
			const why = replayUnavailableReason(r);
			if (why === undefined) break;
			if (Date.now() > deadline || !/벡터|시간|바뀜|읽는 중/.test(why)) throw new Error(`the semantic search is not available for a vault: ${why}`);
			await semantic.pendingBuild(dir);
			await new Promise((r) => setTimeout(r, 2000));
		}
	}

	const flip = rng(seed + 1);
	interface Item {
		e: SearchEvent;
		lexical: LessonRef[];
		semanticList: LessonRef[];
		swap: boolean;
	}
	const items: Item[] = [];
	const unavailable = new Map<string, number>();
	for (const e of picked) {
		const dir = (vaultOf(e) as { dir: string }).dir;
		const q = { query: e.query, topic: e.topic, limit: e.limit };
		const sem = await semantic.searchLessonsSemantic(dir, q, { embedding });
		const swap = flip() < 0.5;
		const why = replayUnavailableReason(sem);
		if (why !== undefined) {
			const key = why.replace(/\d+/g, "N");
			unavailable.set(key, (unavailable.get(key) ?? 0) + 1);
			continue;
		}
		items.push({ e, lexical: parseResults(lessons.searchLessons(dir, q)), semanticList: parseResults(sem), swap });
	}

	const judged = await pool(items, num(a, "concurrency", 2), async (it, i): Promise<Judgement & Record<string, unknown>> => {
		const base = {
			host: it.e.host,
			session: it.e.session,
			callId: it.e.callId,
			query: it.e.query,
			topic: it.e.topic,
			limit: it.e.limit,
			lexicalTitles: it.lexical.map((l) => `${l.topic} › ${l.title}`),
			semanticTitles: it.semanticList.map((l) => `${l.topic} › ${l.title}`),
			judgeModel: model,
		};
		if (sameTitles(it.lexical, it.semanticList)) return { ...base, verdict: "identical", reason: "both methods returned the same lessons in the same order" };
		const c = buildJudgePrompt({ query: it.e.query, topic: it.e.topic, limit: it.e.limit }, it.lexical, it.semanticList, it.swap);
		const r = await judgeWithRetry(c, (p) => runPi(piBin, model, p, isolated, judgeAgent, judgeTimeout));
		process.stderr.write(`judged ${i + 1}/${items.length}\n`);
		if (!r.judged) return { ...base, aIs: c.aIs, verdict: "error" as never, reason: r.error ?? "", attempts: r.attempts };
		return { ...base, aIs: c.aIs, verdict: r.judged.verdict, reason: r.judged.reason, attempts: r.attempts };
	});
	fs.writeFileSync(path.join(out, "judgements.jsonl"), judged.map((j) => JSON.stringify(j)).join("\n") + (judged.length ? "\n" : ""), { mode: 0o600 });

	const failed = judged.filter((j) => (j.verdict as string) === "error");
	const good = judged.filter((j) => (j.verdict as string) !== "error");
	const lines = [
		`replay: ${pool0.length} pre-0.14.0 queries with a query; sample ${n}, seed ${seed}; judge ${model}`,
		`sampled ${picked.length}; semantic answered for ${items.length}; judge failed for ${failed.length}`,
		...[...skipped].map(([why, c]) => `  skipped before sampling counted: ${why}: ${c}`),
		...[...unavailable].map(([why, c]) => `  semantic search unavailable: ${why}: ${c}`),
		formatVerdicts(good),
		"",
		"example reasons:",
	];
	for (const v of ["semantic", "lexical", "tie", "both-miss"]) {
		for (const j of good.filter((x) => x.verdict === v).slice(0, 3)) lines.push(`  [${v}] ${(j as any).query} -> ${j.reason}`);
	}
	const text = lines.join("\n");
	fs.writeFileSync(path.join(out, "replay-summary.txt"), `${text}\n`, { mode: 0o600 });
	console.log(text);
}

// ---------------------------------------------------------------- main

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a.cmd === "collect") await collect(a);
	else if (a.cmd === "report") report(a);
	else if (a.cmd === "replay") await replay(a);
	else console.log(HELP);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((e) => {
		console.error(`search-probe: ${e?.message ?? e}`);
		process.exit(1);
	});
}
