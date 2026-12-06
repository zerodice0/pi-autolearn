/**
 * Scheduled tidy: one host per lessons folder runs a separate, non-interactive pi at set times to
 * tidy the lessons, so working sessions are not interrupted. Pure logic plus the systemd/launchd
 * timer files; index.ts wires it into pi. Spec: docs/LESSONS.md section 13.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// ---------------------------------------------------------------- settings

export type Depth = "light" | "normal" | "deep";

export interface DepthInfo {
	label: string;
	/** Similar pairs one run reviews at most. */
	maxPairs: number;
	/** Word score that alone makes a pair similar; undefined = the normal threshold. */
	score?: number;
	/** Also look for lessons that a newer lesson replaced. */
	stale: boolean;
	detail: string;
}

export const DEPTHS: Record<Depth, DepthInfo> = {
	light: { label: "가볍게", maxPairs: 12, stale: false, detail: "비슷한 쌍 12개까지, 큰 노트, 작은 주제" },
	normal: { label: "보통", maxPairs: 30, stale: false, detail: "비슷한 쌍 30개까지, 큰 노트, 작은 주제" },
	deep: {
		label: "깊게",
		maxPairs: 100,
		score: 0.25,
		stale: true,
		detail: "낮은 기준(0.25)의 비슷한 쌍 100개까지, 새 교훈이 대체한 옛 교훈, 큰 노트, 작은 주제",
	},
};
export const DEPTH_NAMES = Object.keys(DEPTHS) as Depth[];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

/** Scheduled tidy settings, stored in the lessons folder's `.autolearn-tidy.json` so every host sees them. */
export interface Schedule {
	/** Host that runs the tidy (`host` in autolearn.json, otherwise the short hostname). */
	owner: string;
	/** Local time, `HH:MM`. */
	time: string;
	/** Days of the week (0 = Sunday); empty = every day. */
	days: number[];
	/** `provider/model-id` for the tidy run. */
	model: string;
	thinking?: string;
	/** Model that continues the tidy when `model` fails (usage limit, rate limit, overload, auth, outage). */
	fallback?: string;
	fallbackThinking?: string;
	depth: Depth;
	/** Put the run off (an hour at a time, three times) while someone has been working in the last 30 minutes. */
	deferIfActive: boolean;
	/** The run is stopped after this many minutes. */
	maxMinutes: number;
	updated: string;
	updatedBy: string;
}

export const DEFAULT_TIME = "04:00";
export const DEFAULT_DEPTH: Depth = "normal";
export const DEFAULT_MAX_MINUTES = 30;
/** How many times a run is put off while someone works; the timer also fires 1, 2 and 3 hours later. */
export const DEFER_SLOTS = 3;
/** Work (a prompt on this host, or a note written on any host) this recent puts a run off. */
export const ACTIVE_WINDOW_MS = 30 * 60 * 1000;
/** Other hosts warn when the owner has not tidied for this long. */
export const OVERDUE_DAYS = 3;
export const RUNS_KEPT = 30;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** `4:00`, `04:00`, `0400` → `04:00`; undefined when not a valid time. */
export function parseTime(s: string): string | undefined {
	const m = /^(\d{1,2}):?(\d{2})$/.exec(s.trim());
	if (!m) return undefined;
	const h = Number(m[1]);
	const min = Number(m[2]);
	if (h > 23 || min > 59) return undefined;
	return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

const DAY_KO = ["일", "월", "화", "수", "목", "금", "토"];
const DAY_EN = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * `매일`/`daily` → [], `평일`/`weekdays`, `주말`/`weekend`, or a list such as `월,수,금` / `mon,wed,fri`.
 * Undefined when a word is not a day.
 */
export function parseDays(s: string): number[] | undefined {
	const t = s.trim().toLowerCase();
	if (!t || t === "매일" || t === "daily" || t === "every") return [];
	if (t === "평일" || t === "weekdays") return [1, 2, 3, 4, 5];
	if (t === "주말" || t === "weekend" || t === "weekends") return [0, 6];
	const out = new Set<number>();
	for (const w of t.split(/[\s,·/]+/).filter(Boolean)) {
		const word = w.replace(/요일$/, "");
		const i = DAY_KO.indexOf(word) >= 0 ? DAY_KO.indexOf(word) : DAY_EN.indexOf(word.slice(0, 3));
		if (i < 0) return undefined;
		out.add(i);
	}
	return [...out].sort((a, b) => a - b);
}

export function daysLabel(days: number[]): string {
	if (!days.length || days.length === 7) return "매일";
	if (days.join() === "1,2,3,4,5") return "평일";
	if (days.join() === "0,6") return "주말";
	return days.map((d) => DAY_KO[d]).join(",");
}

/**
 * The settings come from a file other hosts can write and end up in timer files and a command line,
 * so only plain names pass: `provider/model-id` and host names without spaces, quotes or controls.
 */
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9@~][A-Za-z0-9._:@/+~-]*$/;
export const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** Settings read from the tidy file; undefined when missing or unusable. */
export function parseSchedule(raw: unknown): Schedule | undefined {
	if (!isObj(raw)) return undefined;
	const owner = str(raw.owner);
	const time = typeof raw.time === "string" ? parseTime(raw.time) : undefined;
	const model = str(raw.model);
	if (!owner || !HOST_RE.test(owner) || !time || !model || !MODEL_RE.test(model)) return undefined;
	const days = Array.isArray(raw.days)
		? [...new Set(raw.days.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
		: [];
	const thinking = str(raw.thinking);
	const fallback = str(raw.fallback);
	const fallbackThinking = str(raw.fallbackThinking);
	const level = (t: string | undefined) => !!t && (THINKING_LEVELS as readonly string[]).includes(t);
	const depth = DEPTH_NAMES.includes(raw.depth as Depth) ? (raw.depth as Depth) : DEFAULT_DEPTH;
	const maxMinutes = Number.isInteger(raw.maxMinutes) && Number(raw.maxMinutes) >= 5 && Number(raw.maxMinutes) <= 240 ? Number(raw.maxMinutes) : DEFAULT_MAX_MINUTES;
	return {
		owner,
		time,
		days,
		model,
		...(level(thinking) ? { thinking } : {}),
		...(fallback && MODEL_RE.test(fallback) && fallback !== model
			? { fallback, ...(level(fallbackThinking) ? { fallbackThinking } : {}) }
			: {}),
		depth,
		deferIfActive: raw.deferIfActive !== false,
		maxMinutes,
		updated: str(raw.updated) ?? "",
		updatedBy: str(raw.updatedBy) ?? "",
	};
}

export function scheduleLine(s: Schedule): string {
	return [
		`담당 ${s.owner}`,
		`${daysLabel(s.days)} ${s.time}`,
		`모델 ${s.model}${s.thinking ? `:${s.thinking}` : ""}`,
		...(s.fallback ? [`대체 ${s.fallback}${s.fallbackThinking ? `:${s.fallbackThinking}` : ""}`] : []),
		`깊이 ${DEPTHS[s.depth].label}`,
		s.deferIfActive ? "작업 중이면 미룸" : "미루지 않음",
		`최대 ${s.maxMinutes}분`,
	].join(" · ");
}

// ---------------------------------------------------------------- run records

export type RunStatus = "ok" | "nothing" | "deferred" | "skipped" | "failed" | "timeout";

export interface RunRecord {
	at: string;
	host: string;
	status: RunStatus;
	/** Findings shown to the tidy turn. */
	findings?: number;
	/** Successful lesson_record calls by action. */
	changes?: Record<string, number>;
	reason?: string;
	/** Model that finished (or last tried) the run. */
	model?: string;
	/** Set when the run moved to the fallback model: the scheduled model and why it was left. */
	fallbackFrom?: string;
	fallbackReason?: string;
}

export function parseRuns(raw: unknown): RunRecord[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((r) => {
		if (!isObj(r) || !str(r.at) || !str(r.host) || typeof r.status !== "string") return [];
		const changes = isObj(r.changes)
			? Object.fromEntries(Object.entries(r.changes).filter((e): e is [string, number] => Number.isInteger(e[1])))
			: undefined;
		return [{
			at: str(r.at)!,
			host: str(r.host)!,
			status: r.status as RunStatus,
			...(Number.isInteger(r.findings) ? { findings: Number(r.findings) } : {}),
			...(changes ? { changes } : {}),
			...(str(r.reason) ? { reason: str(r.reason) } : {}),
			...(str(r.model) ? { model: str(r.model) } : {}),
			...(str(r.fallbackFrom) ? { fallbackFrom: str(r.fallbackFrom), fallbackReason: str(r.fallbackReason) ?? "" } : {}),
		}];
	});
}

/** Append a record and keep the newest RUNS_KEPT. */
export function withRun(runs: RunRecord[], r: RunRecord): RunRecord[] {
	return [...runs, r].slice(-RUNS_KEPT);
}

const two = (n: number) => String(n).padStart(2, "0");
const localDay = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const clock = (d: Date) => `${two(d.getHours())}:${two(d.getMinutes())}`;

/** One Korean line about a run, for the session-start notice, status and log. */
export function runSummary(r: RunRecord): string {
	const d = new Date(r.at);
	const when = `${r.host}, ${localDay(d).slice(5)} ${clock(d)}`;
	const moved = r.fallbackFrom ? ` [주 모델 ${r.fallbackFrom}: ${r.fallbackReason || "실패"} → 대체 모델 ${r.model ?? "?"}]` : "";
	if (r.status === "ok") {
		const c = r.changes ?? {};
		const parts = [
			`후보 ${r.findings ?? 0}건 검토`,
			c.replace ? `고침 ${c.replace}건` : "",
			c.delete ? `지움 ${c.delete}건` : "",
			c.move ? `옮김 ${c.move}건` : "",
			c.add ? `추가 ${c.add}건` : "",
		].filter(Boolean);
		if (parts.length === 1) parts.push("바꾼 교훈 없음");
		return `교훈 정리(${when}): ${parts.join(", ")}${moved}`;
	}
	const label: Record<RunStatus, string> = {
		ok: "",
		nothing: "정리할 교훈이 없었음",
		deferred: "작업 중이라 미룸",
		skipped: "건너뜀",
		failed: "실패",
		timeout: "시간 제한으로 중단",
	};
	return `교훈 정리(${when}): ${label[r.status]}${r.reason ? ` — ${r.reason}` : ""}${moved}`;
}

export type ErrorKind = "quota" | "rate_limit" | "overloaded" | "auth" | "outage" | "request" | "other";

export const ERROR_LABEL: Record<ErrorKind, string> = {
	quota: "사용량 소진",
	rate_limit: "요청 한도 초과",
	overloaded: "서버 과부하",
	auth: "인증 실패",
	outage: "연결·서버 오류",
	request: "요청 오류",
	other: "알 수 없는 오류",
};

/** What kind of model error ended a run, from the provider's error message. */
export function classifyError(message: string): ErrorKind {
	const m = message.toLowerCase();
	if (/insufficient_quota|usage limit|usage_limit|quota|billing|credit balance|out of credits|weekly limit/.test(m)) return "quota";
	if (/\b429\b|rate.?limit|too many requests/.test(m)) return "rate_limit";
	if (/\b529\b|\b503\b|overload|capacity|unavailable/.test(m)) return "overloaded";
	if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|authentication|invalid api key|api key|expired|not logged in|login/.test(m)) return "auth";
	if (/\b5\d\d\b|timeout|timed out|econn|enotfound|eai_again|network|socket|fetch failed|internal server error/.test(m)) return "outage";
	if (/\b400\b|\b413\b|\b422\b|invalid request|invalid_request|context length|context_length|too long|maximum context|prompt is too long/.test(m)) return "request";
	return "other";
}

/**
 * Whether the fallback model should take over. Not for a bad request: the same transcript would fail
 * the same way (it is a bug to fix, not a model to replace). Every other error is about the scheduled
 * model or its provider, which another model avoids.
 */
export const switchesToFallback = (kind: ErrorKind) => kind !== "request";

export type Decision = { run: true } | { run: false; status: RunStatus; reason: string; record: boolean };

/**
 * Whether a timer firing now should tidy. The timer fires at the set time and, when runs may be put
 * off, one, two and three hours later; a run that already finished today makes the later firings no-ops.
 */
export function decideRun(a: {
	schedule: Schedule;
	host: string;
	runs: RunRecord[];
	now: Date;
	active: boolean;
	force?: boolean;
}): Decision {
	if (a.force) return { run: true };
	if (a.schedule.owner !== a.host)
		return { run: false, status: "skipped", reason: `정리 담당 기기는 ${a.schedule.owner}입니다`, record: false };
	// Runs since the latest scheduled time belong to that firing, also when the later tries pass midnight.
	const since = (lastScheduled(a.schedule, a.now) ?? new Date(a.now.getTime() - 86_400_000)).getTime() - 60_000;
	const todays = a.runs.filter((r) => r.host === a.host && Date.parse(r.at) >= since);
	if (todays.some((r) => r.status === "ok" || r.status === "nothing" || r.status === "skipped"))
		return { run: false, status: "skipped", reason: "이번 예정 시각의 정리는 이미 끝남", record: false };
	if (a.schedule.deferIfActive && a.active) {
		const deferred = todays.filter((r) => r.status === "deferred").length;
		if (deferred >= DEFER_SLOTS)
			return { run: false, status: "skipped", reason: `작업이 ${DEFER_SLOTS}시간 넘게 이어져 오늘은 건너뜀`, record: true };
		return { run: false, status: "deferred", reason: "최근 30분 안에 작업이 있어 1시간 뒤로 미룸", record: true };
	}
	return { run: true };
}

/** Someone worked recently: a prompt in a session on this host, or a note written on any host. */
export function recentlyActive(lastPrompt: number | undefined, newestNote: number, now: number): boolean {
	return [lastPrompt ?? 0, newestNote].some((t) => t > 0 && now - t < ACTIVE_WINDOW_MS && t <= now + 60_000);
}

/** The latest scheduled time (the set time on an allowed day, not the later tries) at or before `now`. */
export function lastScheduled(s: Schedule, now: Date): Date | undefined {
	const [h, m] = s.time.split(":").map(Number);
	for (let back = 0; back <= 7; back++) {
		const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, h, m);
		if (t <= now && (!s.days.length || s.days.includes(t.getDay()))) return t;
	}
	return undefined;
}

/**
 * A scheduled time more than OVERDUE_DAYS ago (after the settings were saved) has no finished run of
 * the owner since. Weekly schedules therefore warn only when a scheduled day was really missed.
 */
export function overdue(s: Schedule, runs: RunRecord[], now: Date): boolean {
	const due = lastScheduled(s, new Date(now.getTime() - OVERDUE_DAYS * 86_400_000));
	if (!due || due.getTime() < (Date.parse(s.updated) || 0)) return false;
	return !runs.some((r) => r.host === s.owner && (r.status === "ok" || r.status === "nothing") && Date.parse(r.at) >= due.getTime() - 60_000);
}

// ---------------------------------------------------------------- timers

/** A firing time: minutes after midnight and the days it fires (shifted when a later firing passes midnight). */
export interface Slot {
	hour: number;
	minute: number;
	days: number[];
}

export function slots(s: Schedule): Slot[] {
	const [h, m] = s.time.split(":").map(Number);
	const count = s.deferIfActive ? DEFER_SLOTS + 1 : 1;
	return Array.from({ length: count }, (_, k) => {
		const total = h * 60 + m + k * 60;
		const shift = Math.floor(total / 1440);
		return { hour: Math.floor(total / 60) % 24, minute: total % 60, days: s.days.map((d) => (d + shift) % 7).sort((a, b) => a - b) };
	});
}

export interface TimerSpec {
	/** File-safe name, also the systemd unit name. */
	name: string;
	description: string;
	argv: string[];
	cwd: string;
	/** Environment of the run: PATH, and PI_CODING_AGENT_DIR when it is not the default. */
	env: Record<string, string>;
	/** Written into the timer file so a later session can tell which folder and pi config the timer is for. */
	marker: TimerMarker;
	log: string;
	slots: Slot[];
	maxMinutes: number;
}

export const TIMER_PREFIX = "pi-autolearn-tidy-";

export interface TimerMarker {
	dir: string;
	agentDir: string;
}
const MARKER = "pi-autolearn-timer ";

/**
 * `pi-autolearn-tidy-<vault>-<folder>-<hash>`: a readable slug (anything but `[a-z0-9]` folded to `-`)
 * and a short hash of the folder path, so folders whose names fold alike get different timers.
 */
export function timerName(vault: string, folder: string, dir: string): string {
	const slug = `${vault}-${folder}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "lessons";
	return `${TIMER_PREFIX}${slug}-${createHash("sha1").update(dir).digest("hex").slice(0, 8)}`;
}

export type TimerKind = "systemd" | "launchd";

export function timerKind(platform: NodeJS.Platform = process.platform): TimerKind | undefined {
	if (platform === "darwin") return "launchd";
	if (platform === "linux") return "systemd";
	return undefined;
}

/** Values that would end a line or a string in a timer file are refused rather than escaped. */
const plain = (a: string) => {
	if (/[\u0000-\u001f\u007f]/.test(a)) throw new Error(`control character in timer value: ${JSON.stringify(a)}`);
	return a;
};
/** systemd quoting for ExecStart: double quotes, with `\`, `"`, `%` and `$` escaped. */
const sq = (a: string) => `"${plain(a).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
/** Environment= does not expand `$`, only specifiers. */
const sqEnv = (a: string) => `"${plain(a).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
const spec = (a: string) => plain(a).replace(/%/g, "%%");
const SYSTEMD_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function systemdUnits(t: TimerSpec): { service: string; timer: string } {
	const service = [
		`# ${MARKER}${plain(JSON.stringify(t.marker))}`,
		"[Unit]",
		`Description=${spec(t.description)}`,
		"",
		"[Service]",
		"Type=oneshot",
		`WorkingDirectory=${spec(t.cwd)}`,
		...Object.entries(t.env).map(([k, v]) => `Environment=${sqEnv(`${k}=${v}`)}`),
		`ExecStart=${t.argv.map(sq).join(" ")}`,
		`StandardOutput=append:${spec(t.log)}`,
		`StandardError=append:${spec(t.log)}`,
		`TimeoutStartSec=${t.maxMinutes + 10}min`,
		"Nice=10",
		"",
	].join("\n");
	const calendars = t.slots.map(
		(s) => `OnCalendar=${s.days.length ? `${s.days.map((d) => SYSTEMD_DAYS[d]).join(",")} ` : ""}*-*-* ${two(s.hour)}:${two(s.minute)}:00`,
	);
	const timer = ["[Unit]", `Description=${spec(t.description)}`, "", "[Timer]", ...calendars, "Persistent=true", "", "[Install]", "WantedBy=timers.target", ""].join(
		"\n",
	);
	return { service, timer };
}

const xml = (s: string) => plain(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const launchdLabel = (name: string) => `dev.pi-autolearn.${name.replace(/^pi-autolearn-/, "")}`;
const LAUNCHD_PREFIX = "dev.pi-autolearn.tidy-";

export function launchdPlist(t: TimerSpec): string {
	const intervals = t.slots.flatMap((s) =>
		(s.days.length ? s.days : [undefined]).map(
			(d) =>
				`\t\t<dict>${d === undefined ? "" : `<key>Weekday</key><integer>${d}</integer>`}<key>Hour</key><integer>${s.hour}</integer><key>Minute</key><integer>${s.minute}</integer></dict>`,
		),
	);
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		`<!-- ${MARKER}${plain(JSON.stringify(t.marker)).replace(/--/g, "\\u002d\\u002d")} -->`,
		'<plist version="1.0">',
		"<dict>",
		`\t<key>Label</key><string>${xml(launchdLabel(t.name))}</string>`,
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		...t.argv.map((a) => `\t\t<string>${xml(a)}</string>`),
		"\t</array>",
		`\t<key>WorkingDirectory</key><string>${xml(t.cwd)}</string>`,
		`\t<key>EnvironmentVariables</key><dict>${Object.entries(t.env).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join("")}</dict>`,
		`\t<key>StandardOutPath</key><string>${xml(t.log)}</string>`,
		`\t<key>StandardErrorPath</key><string>${xml(t.log)}</string>`,
		"\t<key>StartCalendarInterval</key>",
		"\t<array>",
		...intervals,
		"\t</array>",
		"\t<key>ProcessType</key><string>Background</string>",
		"\t<key>LowPriorityIO</key><true/>",
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

/** Timer files this host would write for `t`, with their contents. */
export function timerFiles(kind: TimerKind, t: TimerSpec, home = os.homedir()): { file: string; content: string }[] {
	if (kind === "launchd") return [{ file: path.join(home, "Library/LaunchAgents", `${launchdLabel(t.name)}.plist`), content: launchdPlist(t) }];
	const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "systemd/user");
	const u = systemdUnits(t);
	return [
		{ file: path.join(dir, `${t.name}.service`), content: u.service },
		{ file: path.join(dir, `${t.name}.timer`), content: u.timer },
	];
}

/** Files of an installed timer by name (whether or not they match current settings). */
export function installedTimerFiles(kind: TimerKind, name: string, home = os.homedir()): string[] {
	const files =
		kind === "launchd"
			? [path.join(home, "Library/LaunchAgents", `${launchdLabel(name)}.plist`)]
			: ["service", "timer"].map((ext) => path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "systemd/user", `${name}.${ext}`));
	return files.filter((f) => fs.existsSync(f));
}

/** The folder and pi config an installed timer was written for, or undefined (no marker, unreadable). */
export function timerMarker(kind: TimerKind, name: string, home = os.homedir()): TimerMarker | undefined {
	const file = installedTimerFiles(kind, name, home).find((f) => f.endsWith(".service") || f.endsWith(".plist"));
	try {
		const line = fs.readFileSync(file!, "utf8").split("\n").find((l) => l.includes(MARKER));
		const json = line?.slice(line.indexOf(MARKER) + MARKER.length).replace(/ -->$/, "");
		const m = json ? JSON.parse(json) : undefined;
		return isObj(m) && typeof m.dir === "string" && typeof m.agentDir === "string" ? { dir: m.dir, agentDir: m.agentDir } : undefined;
	} catch {
		return undefined;
	}
}

/** Names of the scheduled-tidy timers installed on this host. */
export function installedTimers(kind: TimerKind, home = os.homedir()): string[] {
	try {
		if (kind === "launchd")
			return fs
				.readdirSync(path.join(home, "Library/LaunchAgents"))
				.filter((f) => f.startsWith(LAUNCHD_PREFIX) && f.endsWith(".plist"))
				.map((f) => `pi-autolearn-${f.slice("dev.pi-autolearn.".length, -".plist".length)}`);
		return fs
			.readdirSync(path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "systemd/user"))
			.filter((f) => f.startsWith(TIMER_PREFIX) && f.endsWith(".timer"))
			.map((f) => f.slice(0, -".timer".length));
	} catch {
		return [];
	}
}

/** The timer is installed with exactly these settings. */
export function timerCurrent(kind: TimerKind, t: TimerSpec, home = os.homedir()): boolean {
	return timerFiles(kind, t, home).every(({ file, content }) => {
		try {
			return fs.readFileSync(file, "utf8") === content;
		} catch {
			return false;
		}
	});
}

type Run = (cmd: string, args: string[]) => string;
const exec: Run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Write and enable the timer. Returns warnings (for example a systemd user without lingering). */
export function installTimer(kind: TimerKind, t: TimerSpec, run: Run = exec, home = os.homedir()): string[] {
	const warnings: string[] = [];
	fs.mkdirSync(path.dirname(t.log), { recursive: true });
	for (const { file, content } of timerFiles(kind, t, home)) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	}
	if (kind === "systemd") {
		run("systemctl", ["--user", "daemon-reload"]);
		run("systemctl", ["--user", "enable", "--now", `${t.name}.timer`]);
		try {
			if (/Linger=no/.test(run("loginctl", ["show-user", os.userInfo().username, "-p", "Linger"])))
				warnings.push(`로그아웃한 동안에는 타이머가 돌지 않습니다. 켜려면: loginctl enable-linger ${os.userInfo().username}`);
		} catch {}
	} else {
		const plist = timerFiles(kind, t, home)[0].file;
		const domain = `gui/${os.userInfo().uid}`;
		try {
			run("launchctl", ["bootout", `${domain}/${launchdLabel(t.name)}`]);
		} catch {}
		try {
			run("launchctl", ["bootstrap", domain, plist]);
		} catch {
			// Right after bootout, bootstrap sometimes fails with "5: Input/output error"; one retry is enough.
			pause(1000);
			run("launchctl", ["bootstrap", domain, plist]);
		}
	}
	return warnings;
}

/** Disable and remove the timer. Returns true when there was one. */
export function uninstallTimer(kind: TimerKind, name: string, run: Run = exec, home = os.homedir()): boolean {
	const files = installedTimerFiles(kind, name, home);
	if (!files.length) return false;
	try {
		if (kind === "systemd") run("systemctl", ["--user", "disable", "--now", `${name}.timer`]);
		else run("launchctl", ["bootout", `gui/${os.userInfo().uid}/${launchdLabel(name)}`]);
	} catch {}
	for (const f of files) fs.rmSync(f, { force: true });
	if (kind === "systemd")
		try {
			run("systemctl", ["--user", "daemon-reload"]);
		} catch {}
	return true;
}

/** The next time the timer fires after `now` (local time). */
export function nextFiring(fired: Slot[], now: Date): Date | undefined {
	let best: Date | undefined;
	for (let day = 0; day <= 7; day++)
		for (const s of fired) {
			const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, s.hour, s.minute);
			if (t <= now || (s.days.length && !s.days.includes(t.getDay()))) continue;
			if (!best || t < best) best = t;
		}
	return best;
}

/** `MM-DD HH:MM` in local time. */
export function shortTime(d: Date): string {
	return `${localDay(d).slice(5)} ${clock(d)}`;
}
