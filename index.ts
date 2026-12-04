/**
 * pi-autolearn v2 — records lessons as Markdown notes in an Obsidian vault.
 * Spec: docs/LESSONS.md. Pure logic lives in ./lessons.ts; this file only wires it into pi.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	auditLessons,
	buildPromptBlock,
	checkDirs,
	claimTidy,
	conflictLines,
	conflictWarning,
	findConflictCopies,
	notesSignature,
	updateIndex,
	defaultVaultOf,
	type Finding,
	findingLine,
	type Config,
	discoverVaults,
	hostName,
	loadConfig,
	matchRule,
	parseConfig,
	listTopics,
	pendingFindings,
	planGroup,
	planPrefixMigration,
	planRename,
	prepareDirs,
	renameTopics,
	type Rename,
	projectRoot,
	projectTopic,
	readNotes,
	readTidyState,
	rebuildIndex,
	recordLesson,
	type Resolution,
	resolveProject,
	searchLessons,
	setProjectChoice,
	tidyDue,
	TopicCache,
	updateConfig,
	vaultChoices,
} from "./lessons.ts";
import { COMPACT_GATE, type CompactGate, isGate } from "./gate.ts";
import { watchUpdates } from "./updates.ts";

const TOOLS = ["lesson_search", "lesson_record"];
const NONE = "이 프로젝트에서는 기록하지 않음";
const USAGE = "Usage: /autolearn [status|on|off|auto on|auto off|min <n>|compact [on|off|min <n>]|capture|vault [<name>|none|ask]|default [<name>|none]|reindex|tidy [on|off]|topic [<name>|default]|rename <from> <to>|group <prefix> <group> [<main>]|migrate-prefix]";
/** How often a session re-checks whether the lessons need tidying. */
const AUDIT_EVERY_MS = 60 * 60 * 1000;
/** A capture inside a running task resumes the task after this many lesson tool calls, even if it has not answered. */
const MID_RUN_CAPTURE_MAX_CALLS = 12;

const NUDGE = `Automated capture turn — not a user reply; the user has not responded to your previous turn. Do not treat this prompt as their answer, approval to continue, or acceptance of any pending action.

If your previous turn produced a reusable lesson (non-obvious fix, project convention, user preference, workflow that worked), first check with \`lesson_search\`, then record it with \`lesson_record\` (prefer \`replace\` when a similar lesson exists). Write it in Korean. If nothing is worth keeping, do nothing.

Then stop. Do not run other tools, resume prior work, or produce a continuation reply.`;

const COMPACT_SCOPE = `The older part of this conversation is about to be compacted into a summary, and its details will be lost. Look through the whole conversation, not only the last turn, for reusable lessons: non-obvious fixes and their causes, project conventions, user preferences, workflows that worked. Progress, next steps, IDs and other one-off facts are kept by the summary, so do not record them.

For each lesson, check with \`lesson_search\` first, then record it with \`lesson_record\` (prefer \`replace\` when a similar lesson exists). Write lessons in Korean. If nothing is worth keeping, record nothing.`;

/** Capture before a compaction of an idle session, or from `/autolearn capture`. */
const CAPTURE_IDLE = `Automated lesson capture before compaction — not a user reply; the user has not responded to your previous turn. Do not treat this prompt as their answer, approval to continue, or acceptance of any pending action.

${COMPACT_SCOPE}

Finish with one short Korean sentence that says what you recorded (or that nothing was recorded). Do not run other tools, resume prior work, or produce a continuation reply.`;

/** Capture before a compaction in the middle of a task; RESUME follows once it answers without tools. */
const CAPTURE_MID_RUN = `Automated lesson capture before compaction — inserted by an extension in the middle of your current task. It is not a user message and not a reply to the tool results above.

${COMPACT_SCOPE}

Use only \`lesson_search\` and \`lesson_record\` now; other tools are refused until the capture ends. When you are done, reply with one short line and no tool calls. You will then be told to resume the task; do not act on the tool results above until then.`;

const RESUME = `Lesson capture finished. Resume the task you paused for the capture: continue from the tool results that came before the capture prompt, as if the capture had not happened. This is not a new user instruction.`;

const tidyPrompt = (findings: Finding[]) => `Automated lesson tidy turn — not a user reply; the user has not responded to your previous turn. Do not treat this prompt as their answer, approval to continue, or acceptance of any pending action.

The lessons folder needs maintenance. Findings:
${findings.map(findingLine).join("\n")}

Fix them with \`lesson_search\` and \`lesson_record\` only:
- big: list the titles with \`lesson_search\` (empty query plus \`topic\`). Move groups of related lessons into narrower topics with action "move": \`<group>/<area>\` inside the same directory for a topic that is already in one, otherwise \`<topic>/<area>\` (give each new topic a description), and merge duplicates you find on the way. Aim for every note under 24KB.
- similar: their words or titles overlap. Read both lessons. If they say the same thing, or one is an older version of the other, \`replace\` one with a merged body that keeps every distinct fact (the newer rule wins where they conflict; give \`newTitle\` when the merged lesson needs another title), then \`delete\` the other. If they differ, leave both.
- small: if an existing broader topic clearly covers it, \`move\` its lessons there. Otherwise leave it.
Never delete a lesson whose content is not kept in another lesson; deleted lessons go to archive/. Do not rewrite lessons that need no change. Keep lessons in Korean.

Finish with one short Korean sentence that says what changed (or that nothing changed). Do not run other tools, resume prior work, or produce a continuation reply.`;

const REFUSED =
	"This tool is not available during an auto-learn capture or tidy turn, and nothing was run. Use `lesson_search` or `lesson_record`, or stop.";

const SEARCH_DESC = `Search the lesson notes (topics/*.md in the lessons folder of this project's vault).
The whitespace-separated words of \`query\` are matched case-insensitively against one lesson section and its topic's name/description. Lessons containing every word come first; lessons containing only some follow, ranked by how many and how rare the matched words are.
Returns \`topic › title\`, the meta line and the body (default 8 results, max 20, output capped at 8KB). With no match, returns the topic list.
An empty \`query\` with \`topic\` lists every title in that topic with its date.`;

const RECORD_DESC = `Record a reusable lesson in this project's vault (no user approval needed).
- add: append a lesson to topics/<topic>.md. Fails if the title already exists (case-insensitive). Also refuses, listing them, when lessons in any topic share its distinctive words (a similar title lowers the bar): then update one of them with replace, or call add again with \`force: true\` if yours is a different lesson. A new topic requires \`description\` (<=120 chars).
- replace: rewrite the body of the lesson with that title and refresh its date, keeping the project/host where it was first recorded. \`newTitle\` renames it (omit body to keep the old one); use it when a rule changed instead of adding a second lesson.
- delete: remove the lesson with that title (it is kept in archive/<topic>.md). A topic left empty is removed.
- move: move the lesson to \`toTopic\`, keeping its meta line. A new \`toTopic\` requires \`description\`. Use it to split a large topic.
topic: [a-z0-9][a-z0-9-]{0,47}, optionally <group>/<name> — cross-project topics like \`git-worktree\`, \`macos\`; project-only topics \`project-<slug>\` or its subtopics \`project-<slug>/<area>\` (see the system prompt for this project's topic).\nOmit optional arguments you do not set; never pass the text \"null\".
title <=80 chars; body <=1000 chars, Korean, 3-8 lines, self-contained (what, when, why). No progress notes, TODOs, secrets or one-off facts.`;

type State = Exclude<Resolution, { kind: "ask" }>;

export default function autolearn(pi: ExtensionAPI) {
	// One line above the editor when the checkout moved past the code this process loaded.
	watchUpdates(pi, "pi-autolearn");
	const configPath = () => path.join(getAgentDir(), "autolearn.json");
	const cache = new TopicCache();
	let cfg: Config = parseConfig({});
	let root = process.cwd();
	let state: State = { kind: "off", ruled: false, reason: "세션이 시작되지 않음" };
	let asking = false;
	/** Bumped on session shutdown so a vault prompt from an old session is ignored. */
	let generation = 0;
	/** Why lessons are off for this session when the project has no stored choice. */
	let sessionOff: string | undefined;
	/** Tool calls in the current run, outside automated turns (decides the autoContinue capture). */
	let toolCalls = 0;
	/** Tool calls outside automated turns since the last capture (decides a capture before compaction). */
	let sinceCapture = 0;
	/**
	 * The automated turn that is running: an autoContinue capture, a tidy run, or a capture before a
	 * compaction. Only the lesson tools are allowed then.
	 */
	let capturing: false | "nudge" | "tidy" | "compact" = false;
	/** The compaction capture interrupts a running task, which resumes once the capture answers without tools. */
	let midRun = false;
	/** Lesson tool calls made by the current mid-run capture. */
	let captureCalls = 0;
	/** A capture turn was requested from agent_settled and has not started; the settle that requested it must not end it. */
	let armed = false;
	/** A compaction capture has finished: the next compaction on the gate is the one it ran for and goes ahead. */
	let captured = false;
	let hasUI = false;
	let notify: (message: string, level: "info" | "warning") => void = () => {};
	/** Team members (subagent children) exit when their run ends; they never get a compaction capture. */
	const child = process.env.PI_SUBAGENT_CHILD === "1";
	let lastAudit = 0;
	/** notesSignature of the lessons folder when this session last brought its index up to date. */
	let indexedSignature: string | undefined;

	/** End the automated turn. A capture (not a tidy run) restarts the count for the next compaction capture. */
	const finishCapture = () => {
		if (capturing === "nudge" || capturing === "compact") sinceCapture = 0;
		if (capturing === "compact") captured = true;
		capturing = false;
		midRun = false;
		captureCalls = 0;
	};

	const text = (t: string) => [{ type: "text" as const, text: t }];
	const on = () => (state.kind === "on" ? state : undefined);
	const offReason = () => (state.kind === "off" ? state.reason : "");
	/** The lessons tool target, after checking the folder still resolves inside the vault. */
	const target = () => {
		const s = on();
		if (!s) throw new Error(`Lessons are off for this project: ${offReason()}`);
		return { ...s, read: checkDirs(s.vaultPath, s.dir)?.dir };
	};

	const syncActiveTools = () => {
		const before = pi.getActiveTools();
		const active = new Set(before);
		for (const t of TOOLS) state.kind === "on" ? active.add(t) : active.delete(t);
		if (active.size !== before.length || TOOLS.some((t) => active.has(t) !== before.includes(t)))
			pi.setActiveTools([...active]);
	};

	/** Re-read config and recompute the project's vault. Returns true when the user should be asked. */
	const refresh = (): boolean => {
		try {
			cfg = loadConfig(configPath());
		} catch (e) {
			state = { kind: "off", ruled: false, reason: `설정 파일을 읽을 수 없음: ${e instanceof Error ? e.message : String(e)}` };
			syncActiveTools();
			return false;
		}
		const resolved = resolveProject(root, cfg, discoverVaults(cfg));
		state =
			resolved.kind === "ask"
				? { kind: "off", ruled: false, reason: sessionOff ?? "vault를 고르지 않음 (/autolearn vault <name>)" }
				: resolved;
		syncActiveTools();
		return resolved.kind === "ask";
	};
	const setDefault = (value: string | false) => {
		updateConfig(configPath(), (raw) => void (raw.defaultVault = value));
		sessionOff = undefined;
		refresh();
	};
	const choose = (value: string | false | undefined) => {
		setProjectChoice(configPath(), root, value);
		sessionOff = undefined;
		refresh();
	};

	/**
	 * Ask for a vault. At startup (`project: false`) the pick becomes `defaultVault`, used by every
	 * project without a rule or stored choice, so the question comes once per host. `/autolearn vault ask`
	 * (`project: true`) stores the pick for this project only.
	 */
	const ask = async (ctx: ExtensionContext, project = false) => {
		if (asking) return;
		asking = true;
		const gen = generation;
		try {
			const choices = vaultChoices(cfg, discoverVaults(cfg));
			if (!choices.length) {
				sessionOff = "고를 수 있는 vault가 없음 (Obsidian 목록과 설정의 vaults 확인)";
				refresh();
				return;
			}
			const title = project
				? `autolearn: ${root} 의 교훈을 기록할 vault`
				: "autolearn: 교훈을 기록할 기본 vault (규칙이 없는 모든 프로젝트에 쓰고, 다시 묻지 않습니다)";
			const picked = await ctx.ui.select(title, [...choices, NONE]);
			// The session may have ended, or the choice may have been set elsewhere, while the dialog was open.
			if (gen !== generation || (!refresh() && !project)) return;
			if (picked === undefined) {
				sessionOff = "vault 선택을 취소함 (이번 세션만 꺼짐)";
				refresh();
				return;
			}
			if (picked === NONE || project) choose(picked === NONE ? false : picked);
			else setDefault(picked);
			const s = on();
			if (s)
				ctx.ui.notify(
					project
						? `autolearn: 이 프로젝트는 ${s.vault} vault의 ${s.folder}에 기록합니다.`
						: `autolearn: 기본 vault를 ${s.vault}(으)로 저장했습니다. 프로젝트별로 바꾸려면 /autolearn vault <name>, 기본값은 /autolearn default <name>.`,
					"info",
				);
		} catch (e) {
			if (gen === generation) ctx.ui.notify(`autolearn: ${e instanceof Error ? e.message : String(e)}`, "error");
		} finally {
			asking = false;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		root = projectRoot(ctx.cwd);
		hasUI = ctx.hasUI;
		notify = (message, level) => {
			if (ctx.hasUI) ctx.ui.notify(message, level);
		};
		capturing = false;
		midRun = false;
		armed = false;
		captured = false;
		toolCalls = 0;
		sinceCapture = 0;
		captureCalls = 0;
		sessionOff = ctx.hasUI ? undefined : "UI가 없어 vault를 묻지 못함";
		indexedSignature = undefined;
		// Do not block startup on the prompt; tools stay inactive until a vault is chosen.
		if (refresh() && ctx.hasUI) void ask(ctx);
		void syncFolder(true);
	});

	/**
	 * Bring this host's AUTOLEARN.md up to date with notes that other hosts recorded, and remove sync
	 * conflict copies of the index. At session start, also report conflict copies of notes.
	 */
	const syncFolder = async (atStart: boolean) => {
		try {
			const s = on();
			const dirs = s && checkDirs(s.vaultPath, s.dir);
			if (!dirs || !fs.existsSync(dirs.topics)) return;
			const signature = notesSignature(dirs.dir);
			const changed = signature !== indexedSignature;
			indexedSignature = signature;
			if (changed || atStart) {
				const r = await updateIndex(dirs);
				if (r.removed.length) notify(`autolearn: 생성 파일 ${r.removed.length}개를 지웠습니다 (${r.removed.join(", ")}).`, "info");
			}
			if (!atStart) return;
			const copies = findConflictCopies(dirs.dir);
			if (copies.length)
				notify(
					`autolearn: 교훈 폴더에 동기화 충돌 사본 ${copies.length}개가 있습니다. 사본에만 있는 교훈은 검색되지 않으므로 원본에 직접 합치세요.\n${conflictLines(copies).join("\n")}`,
					"warning",
				);
		} catch (e) {
			notify(`autolearn: 교훈 폴더를 확인하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`, "warning");
		}
	};
	pi.on("session_shutdown", () => {
		generation++;
	});

	pi.registerTool({
		name: "lesson_search",
		label: "Lesson Search",
		description: SEARCH_DESC,
		promptSnippet: "Search recorded lessons in the vault before related work",
		defaultActive: false,
		parameters: Type.Object({
			query: Type.String({ description: "space-separated words; lessons with every word come first" }),
			topic: Type.Optional(Type.String({ description: "limit to one topic" })),
			limit: Type.Optional(Type.Number({ description: "max results (default 8, max 20)" })),
		}),
		async execute(_id, p) {
			const t = target();
			const result = t.read ? searchLessons(t.read, p) : "아직 기록된 교훈이 없습니다.";
			return { content: text(result), details: { vault: t.vault } };
		},
	});

	pi.registerTool({
		name: "lesson_record",
		label: "Lesson Record",
		description: RECORD_DESC,
		promptSnippet: "Record, replace, or delete a reusable lesson in the vault",
		defaultActive: false,
		parameters: Type.Object({
			action: Type.Union([Type.Literal("add"), Type.Literal("replace"), Type.Literal("delete"), Type.Literal("move")]),
			topic: Type.String({ description: "topic name, e.g. git-worktree, project-<slug> or project-<slug>/<area>" }),
			title: Type.String({ description: "lesson title (<=80 chars, unique in the topic)" }),
			body: Type.Optional(Type.String({ description: "lesson body in Korean (<=1000 chars); required for add, and for replace unless newTitle is given" })),
			description: Type.Optional(Type.String({ description: "topic description (<=120 chars); required for a new topic (for move: of toTopic)" })),
			toTopic: Type.Optional(Type.String({ description: "destination topic for move" })),
			newTitle: Type.Optional(Type.String({ description: "replace only: new title for the lesson (<=80 chars)" })),
			force: Type.Optional(Type.Boolean({ description: "add only: record although similar lessons were listed, after checking that yours is different" })),
		}),
		async execute(_id, p) {
			const s = target();
			const r = await recordLesson(
				// A tidy turn merges lessons it did not learn now, so replaced lessons keep their dates.
				{ vaultPath: s.vaultPath, dir: s.dir, project: path.basename(root), host: hostName(cfg), keepDate: capturing === "tidy" },
				p,
			);
			let conflicts = "";
			try {
				const dirs = checkDirs(s.vaultPath, s.dir);
				if (dirs) conflicts = conflictWarning(dirs.dir);
			} catch {}
			return { content: text(r.message + conflicts), details: { path: r.path, warning: r.warning, conflicts: !!conflicts } };
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		// A user prompt starts a new run: reset the capture counter here rather than on the low-level agent_start,
		// which also fires for retries and continuations. Re-sync tools in case the session restored another loadout.
		if (!capturing) toolCalls = 0;
		syncActiveTools();
		const sections = event.systemPromptOptions.sections;
		delete sections.autolearn;
		if (!on()) return;
		let s: ReturnType<typeof target>;
		try {
			s = target();
		} catch (e) {
			ctx.ui.notify(`autolearn: ${e instanceof Error ? e.message : String(e)}`, "warning");
			return;
		}
		// Notes recorded on another host may have arrived since the last check.
		void syncFolder(false);
		const topics = s.read ? cache.list(s.read) : [];
		sections.autolearn = buildPromptBlock({
			vault: s.vault,
			dir: s.dir,
			topics,
			projectTopic: projectTopic(root, cfg.projectTopics, topics.map((t) => t.topic)),
		});
	});

	// Auto-continue capture turn (off by default; skipped without UI since print mode only prints the last reply).
	pi.on("tool_execution_end", () => {
		if (capturing === "compact") captureCalls++;
		if (capturing) return;
		toolCalls++;
		sinceCapture++;
	});
	pi.on("tool_call", (event) => {
		if (capturing && !TOOLS.includes(event.toolName)) return { block: true, reason: REFUSED };
	});
	pi.on("agent_before_settle", async (event, ctx) => {
		if (!on() || capturing || !ctx.hasUI || event.outcome !== "completed") return;
		if (cfg.autoContinue && toolCalls >= cfg.minToolCalls) {
			capturing = "nudge";
			return {
				entries: [...event.entries, { type: "custom_message", customType: "autolearn-nudge", content: NUDGE, display: false }],
				continue: true,
			};
		}
		if (!cfg.autoTidy || Date.now() - lastAudit < AUDIT_EVERY_MS) return;
		lastAudit = Date.now();
		try {
			const findings = await dueFindings();
			if (!findings) return;
			capturing = "tidy";
			ctx.ui.notify(`autolearn: 교훈 ${findings.length}건을 정리하는 턴을 실행합니다.`, "info");
			return {
				entries: [...event.entries, { type: "custom_message", customType: "autolearn-tidy", content: tidyPrompt(findings), display: false }],
				continue: true,
			};
		} catch (e) {
			capturing = false;
			ctx.ui.notify(`autolearn: 교훈 정리를 확인하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`, "warning");
		}
	});
	pi.on("agent_start", () => {
		armed = false;
	});
	pi.on("agent_settled", () => {
		toolCalls = 0;
		// A compactor's settle handler may have requested a capture turn just before this one ran.
		if (!armed) finishCapture();
	});

	// Capture before compaction. A compactor (handoff.ts, pi-team) asks on the gate before it compacts;
	// a due capture defers that compaction by one capture turn, and the compactor asks again afterwards.
	const compactCaptureDue = () =>
		cfg.compactCapture && !!on() && hasUI && !child && sinceCapture >= cfg.compactMinToolCalls;
	pi.events.on(COMPACT_GATE, (data) => {
		if (!isGate(data)) return;
		const gate: CompactGate = data;
		// At settle, an automated turn that has started is over: the run that just settled was that turn.
		if (gate.phase === "settled" && capturing && !armed) finishCapture();
		if (capturing) {
			// Compact after the running capture or tidy turn, not in the middle of it.
			gate.defer = true;
			gate.reason ??= "autolearn: an automated lesson turn is running";
			return;
		}
		if (captured) {
			// The task may have made several tool calls since the capture; this compaction already had its capture.
			captured = false;
			return;
		}
		if (!compactCaptureDue()) return;
		capturing = "compact";
		captureCalls = 0;
		gate.defer = true;
		gate.reason ??= "autolearn: lesson capture before compaction";
		const message = { type: "custom_message" as const, customType: "autolearn-compact-capture", display: false };
		if (gate.phase === "turn_end") {
			midRun = true;
			gate.entries = [...(Array.isArray(gate.entries) ? gate.entries : []), { ...message, content: CAPTURE_MID_RUN }];
		} else {
			armed = true;
			pi.sendMessage({ customType: message.customType, content: CAPTURE_IDLE, display: false }, { triggerTurn: true });
		}
		notify("autolearn: 압축하기 전에 교훈을 캡처하는 턴을 실행합니다.", "info");
	});
	// A mid-run capture ends when it answers without tools (or after too many calls); the task then resumes.
	pi.on("turn_end", (event) => {
		if (capturing !== "compact" || !midRun || event.outcome !== "completed") return;
		if (event.toolResults.length && captureCalls < MID_RUN_CAPTURE_MAX_CALLS) return;
		finishCapture();
		return {
			entries: [...event.entries, { type: "custom_message", customType: "autolearn-resume", content: RESUME, display: false }],
			continue: true,
		};
	});

	/**
	 * Findings for an automatic tidy run, or undefined when none is due. Claims the run (shared with
	 * other sessions and hosts through the vault) before returning, so it starts at most once a day.
	 */
	const dueFindings = async (force = false): Promise<Finding[] | undefined> => {
		const s = on();
		const read = s && checkDirs(s.vaultPath, s.dir)?.dir;
		if (!s || !read) return undefined;
		const state = readTidyState(read);
		if (!force && !tidyDue(state)) return undefined;
		const all = auditLessons(readNotes(read));
		const findings = force ? all : pendingFindings(all, state);
		if (!findings.length) return undefined;
		await claimTidy(await prepareDirs(s.vaultPath, s.dir), hostName(cfg), all);
		return findings;
	};

	/** This project's topic, keeping a legacy `proj-<slug>` name while only that one exists in the vault. */
	const currentTopic = (): string => {
		const s = on();
		const read = s && checkDirs(s.vaultPath, s.dir)?.dir;
		return projectTopic(root, cfg.projectTopics, read ? cache.list(read).map((t) => t.topic) : []);
	};

	const status = (): string => {
		const lines = [`project: ${root}`];
		const s = on();
		if (s) {
			const read = checkDirs(s.vaultPath, s.dir)?.dir;
			const topics = read ? cache.list(read) : [];
			lines.push(
				`vault: ${s.vault} (${s.vaultPath})${s.ruled ? " [rule]" : ""}`,
				`lessons folder: ${s.dir}`,
				`project topic: ${currentTopic()}${cfg.projectTopics[root] ? " [projectTopics]" : ""}`,
				`topics: ${topics.length} · lessons: ${topics.reduce((n, t) => n + t.count, 0)}`,
			);
		} else lines.push(`off: ${offReason()}`);
		lines.push(`default vault: ${defaultVaultOf(cfg) ?? "(없음, 새 프로젝트마다 물음)"}`);
		lines.push(`enabled: ${cfg.enabled} · autoContinue: ${cfg.autoContinue} · minToolCalls: ${cfg.minToolCalls} · autoTidy: ${cfg.autoTidy}`);
		lines.push(
			`compactCapture: ${cfg.compactCapture} · compactMinToolCalls: ${cfg.compactMinToolCalls} · tool calls since last capture: ${sinceCapture}`,
		);
		const read = s && checkDirs(s.vaultPath, s.dir)?.dir;
		const tidy = read ? readTidyState(read) : undefined;
		if (read) lines.push(`last tidy: ${tidy ? `${tidy.last} (${tidy.host})` : "never"}`);
		const copies = read ? findConflictCopies(read) : [];
		if (copies.length) lines.push(`sync conflict copies (merge by hand):`, ...conflictLines(copies));
		if (cfg.legacyLessonsDir) lines.push("v1 설정 `lessonsDir`는 쓰지 않습니다. rules/projects로 vault를 정합니다.");
		return lines.join("\n");
	};

	pi.registerCommand("autolearn", {
		description: USAGE.replace("Usage: ", ""),
		handler: async (args, ctx) => {
			const input = (args ?? "").trim();
			const verb = input.split(/\s+/)[0] || "status";
			// Keep the rest verbatim: vault names may contain spaces.
			const arg = input.slice(verb.length).trim();
			const set = (key: string, value: unknown) => updateConfig(configPath(), (raw) => void (raw[key] = value));
			root = projectRoot(ctx.cwd);
			try {
				refresh();
				if (verb === "status" && !arg) {
					// just report
				} else if ((verb === "on" || verb === "off") && !arg) {
					set("enabled", verb === "on");
					refresh();
				} else if (verb === "auto" && (arg === "on" || arg === "off")) {
					set("autoContinue", arg === "on");
					refresh();
				} else if (verb === "min" && /^\d+$/.test(arg) && Number.isSafeInteger(Number(arg))) {
					set("minToolCalls", Number(arg));
					refresh();
				} else if (verb === "compact" && (arg === "on" || arg === "off")) {
					set("compactCapture", arg === "on");
					refresh();
				} else if (verb === "compact" && /^min \d+$/.test(arg) && Number.isSafeInteger(Number(arg.slice(4)))) {
					set("compactMinToolCalls", Number(arg.slice(4)));
					refresh();
				} else if (verb === "capture" && !arg) {
					if (!on()) {
						ctx.ui.notify(`교훈 기능이 꺼져 있습니다: ${offReason()}`, "warning");
						return;
					}
					if (!ctx.isIdle() || capturing) {
						ctx.ui.notify("에이전트가 작업 중입니다. 끝난 뒤에 다시 실행하세요.", "warning");
						return;
					}
					// The same capture a compaction gets; run it before a manual /compact.
					capturing = "compact";
					pi.sendMessage({ customType: "autolearn-compact-capture", content: CAPTURE_IDLE, display: false }, { triggerTurn: true });
					return;
				} else if (verb === "vault") {
					// Vault names may contain spaces, so the whole rest of the line is the name.
					if (matchRule(root, cfg.rules)) {
						ctx.ui.notify("이 프로젝트의 vault는 규칙(rules)으로 정해져 있어 바꿀 수 없습니다.", "warning");
						return;
					}
					const choices = vaultChoices(cfg, discoverVaults(cfg));
					if (!arg) {
						ctx.ui.notify(`vault 선택지: ${choices.join(", ") || "(없음)"} · none · ask`, "info");
						return;
					}
					if (arg === "none") choose(false);
					else if (arg === "ask") {
						choose(undefined);
						if (ctx.hasUI && cfg.enabled) await ask(ctx, true);
					} else if (choices.includes(arg)) choose(arg);
					else {
						ctx.ui.notify(`알 수 없는 vault "${arg}". 선택지: ${choices.join(", ") || "(없음)"}`, "warning");
						return;
					}
				} else if (verb === "topic") {
					if (!arg) {
						ctx.ui.notify(`이 프로젝트의 주제: ${currentTopic()}`, "info");
						return;
					}
					const name = arg.toLowerCase();
					if (name !== "default" && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(name)) {
						ctx.ui.notify(`주제 이름은 [a-z0-9][a-z0-9-]{0,47} 형식이어야 합니다: ${arg}`, "warning");
						return;
					}
					updateConfig(configPath(), (raw) => {
						const map = raw.projectTopics && typeof raw.projectTopics === "object" && !Array.isArray(raw.projectTopics) ? (raw.projectTopics as Record<string, unknown>) : {};
						if (name === "default") delete map[root];
						else map[root] = name;
						raw.projectTopics = map;
					});
					refresh();
				} else if (verb === "rename" || verb === "group" || verb === "migrate-prefix") {
					const s = on();
					if (!s) {
						ctx.ui.notify(`교훈 기능이 꺼져 있습니다: ${offReason()}`, "warning");
						return;
					}
					const dirs = await prepareDirs(s.vaultPath, s.dir);
					const names = listTopics(dirs.dir);
					const words = arg.split(/\s+/).filter(Boolean);
					let plan: Rename[];
					if (verb === "rename" && words.length === 2) plan = planRename(names, words[0], words[1]);
					else if (verb === "group" && (words.length === 2 || words.length === 3)) plan = planGroup(names, words[0], words[1], words[2]);
					else if (verb === "migrate-prefix" && !words.length) plan = planPrefixMigration(names);
					else {
						ctx.ui.notify(USAGE, "warning");
						return;
					}
					if (!plan.length) {
						ctx.ui.notify("바꿀 주제가 없습니다.", "info");
						return;
					}
					const done = await renameTopics(dirs, plan);
					ctx.ui.notify(`주제 ${done.length}개의 이름을 바꿨습니다.\n${done.join("\n")}`, "info");
					return;
				} else if (verb === "default") {
					const choices = vaultChoices(cfg, discoverVaults(cfg));
					if (!arg) {
						const d = defaultVaultOf(cfg);
						const how = cfg.defaultVault === false ? " (none: 매번 묻기)" : !cfg.defaultVault && d ? " (저장된 프로젝트 선택에서 추정)" : "";
						ctx.ui.notify(`기본 vault: ${d ?? "(없음)"}${how} · 선택지: ${choices.join(", ") || "(없음)"} · none`, "info");
						return;
					}
					if (arg === "none") setDefault(false);
					else if (choices.includes(arg)) setDefault(arg);
					else {
						ctx.ui.notify(`알 수 없는 vault "${arg}". 선택지: ${choices.join(", ") || "(없음)"}`, "warning");
						return;
					}
				} else if (verb === "tidy" && (arg === "on" || arg === "off")) {
					set("autoTidy", arg === "on");
					refresh();
				} else if (verb === "tidy" && !arg) {
					if (!on()) {
						ctx.ui.notify(`교훈 기능이 꺼져 있습니다: ${offReason()}`, "warning");
						return;
					}
					if (!ctx.isIdle() || capturing) {
						ctx.ui.notify("에이전트가 작업 중입니다. 끝난 뒤에 다시 실행하세요.", "warning");
						return;
					}
					const findings = await dueFindings(true);
					if (!findings) {
						ctx.ui.notify("정리할 교훈이 없습니다.", "info");
						return;
					}
					capturing = "tidy";
					ctx.ui.notify(`autolearn: 교훈 ${findings.length}건을 정리하는 턴을 실행합니다.`, "info");
					pi.sendMessage({ customType: "autolearn-tidy", content: tidyPrompt(findings), display: false }, { triggerTurn: true });
					return;
				} else if (verb === "reindex" && !arg) {
					const s = on();
					if (!s) {
						ctx.ui.notify(`교훈 기능이 꺼져 있습니다: ${offReason()}`, "warning");
						return;
					}
					const file = await rebuildIndex(await prepareDirs(s.vaultPath, s.dir));
					ctx.ui.notify(`목차를 다시 만들었습니다: ${file}`, "info");
					return;
				} else {
					ctx.ui.notify(USAGE, "warning");
					return;
				}
				ctx.ui.notify(status(), "info");
			} catch (e) {
				ctx.ui.notify(`autolearn: ${e instanceof Error ? e.message : String(e)}`, "error");
			}
		},
	});
}
