/**
 * `/autolearn setup`: a menu of every persistent setting with its current value. Picking one edits it
 * and returns to the menu. Input is checked the way `parseConfig` and the `/autolearn` commands check
 * it; a rejected value shows a message and keeps the item open. Every change is saved at once.
 */
import * as fs from "node:fs";
import {
	type Config,
	FOLDER_RE,
	type Raw,
	type Rule,
	NO_TOPIC_NAMES,
	SEGMENT_RE,
	defaultVaultOf,
	embeddingOffReason,
	expandHome,
	hostName,
	loadConfig,
	matchRule,
	matchingRules,
	normalizePath,
	projectEntry,
	ruleIssues,
	setEmbeddingVault,
	setProjectChoice,
	updateConfig,
	vaultChoices,
} from "./lessons.ts";
import { EMBEDDING_SENT_LINES, serverLocality } from "./embedding-policy.ts";
import { HOST_RE } from "./schedule.ts";

export interface SetupUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	notify?(message: string, level?: "info" | "warning" | "error"): void;
}

export interface SetupEnv {
	/** `autolearn.json`. */
	file: string;
	/** The current project's root (the key of its stored vault choice and topic). */
	root: string;
	/** Vault name → directory, from the config and Obsidian. */
	vaults(cfg: Config): Record<string, string>;
	/** This project's topic as the session resolves it. */
	projectTopic(): string;
	/** The topic the project gets without a stored name (what `/autolearn topic default` returns to). */
	defaultTopic(): string;
	/** Called after a change was saved, so the session re-reads the config. */
	changed(): void;
	/** Open the scheduled tidy wizard. */
	schedule(): Promise<void>;
	/** The embedding provider as it is now: whether it answered, its mode and server address. Without it the screen reports no provider. */
	embedding?(): { found: boolean; mode?: "on" | "off"; url?: string };
}

/** `back` returns to the menu; `cancel` (dialog dismissed) leaves the setup. */
type Result = "back" | "cancel";

const BACK = "← 뒤로";
/** Returned by the input helpers for "go back" and "use the default"; symbols cannot collide with a typed value. */
const GO_BACK = Symbol("back");
const USE_DEFAULT = Symbol("default");
const CLOSE = "닫기";
const RESERVED_VAULTS = new Set(["none", "ask"]);
const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const onOff = (b: boolean) => (b ? "켜짐" : "꺼짐");
const mark = (label: string, current: boolean) => (current ? `${label}  (현재)` : label);

export async function autolearnSetup(ui: SetupUI, env: SetupEnv): Promise<void> {
	/** Shown once in the next menu title: what the last action did, or why it was rejected. */
	let note = "";
	const save = (mutate: (raw: Raw) => void) => {
		updateConfig(env.file, mutate);
		env.changed();
	};

	// ---- generic items
	const boolItem = async (key: string, label: string, cur: boolean): Promise<Result> => {
		const on = "켜짐";
		const off = "꺼짐";
		const pick = await ui.select(`${label}`, [mark(on, cur), mark(off, !cur), BACK]);
		if (pick === undefined) return "cancel";
		if (pick === BACK) return "back";
		const value = pick.startsWith(on);
		save((raw) => void (raw[key] = value));
		note = `${label}: ${onOff(value)}`;
		return "back";
	};

	const intItem = async (key: string, label: string, cur: number): Promise<Result> => {
		let warn = "";
		for (;;) {
			const typed = await ui.input(`${label} (0 이상의 정수, 비우면 돌아감)${warn}`, String(cur));
			if (typed === undefined) return "cancel";
			if (!typed.trim()) return "back";
			const s = typed.trim();
			if (!/^\d+$/.test(s) || !Number.isSafeInteger(Number(s))) {
				warn = ` — "${s}"은(는) 0 이상의 정수가 아닙니다`;
				continue;
			}
			save((raw) => void (raw[key] = Number(s)));
			note = `${label}: ${s}`;
			return "back";
		}
	};

	/** A text value with a default: change it, reset it, or go back. `check` returns the value to store or a message. */
	const textItem = async (
		key: string,
		label: string,
		cur: string | undefined,
		fallback: string,
		check: (s: string) => { value: string } | { error: string } | { reset: true },
		store: (raw: Raw, value: string | undefined) => void = (raw, v) => (v === undefined ? delete raw[key] : void (raw[key] = v)),
	): Promise<Result> => {
		const change = "바꾸기";
		const reset = `기본값으로 되돌리기 (${fallback})`;
		const pick = await ui.select(`${label}: ${cur ?? `${fallback} (기본값)`}`, [change, reset, BACK]);
		if (pick === undefined) return "cancel";
		if (pick === BACK) return "back";
		if (pick === reset) {
			save((raw) => store(raw, undefined));
			note = `${label}: 기본값(${fallback})`;
			return "back";
		}
		let warn = "";
		for (;;) {
			const typed = await ui.input(`${label}${warn}`, cur ?? "");
			if (typed === undefined) return "cancel";
			if (!typed.trim()) return "back";
			const r = check(typed.trim());
			if ("error" in r) {
				warn = ` — ${r.error}`;
				continue;
			}
			if ("reset" in r) {
				save((raw) => store(raw, undefined));
				note = `${label}: 기본값(${fallback})`;
				return "back";
			}
			save((raw) => store(raw, r.value));
			note = `${label}: ${r.value}`;
			return "back";
		}
	};

	// ---- vaults
	const vaultNameError = (name: string, cfg: Config): string | undefined => {
		if (!name) return "이름이 비어 있습니다";
		if (/[\x00-\x1f]/.test(name)) return "이름에 제어 문자를 쓸 수 없습니다";
		if (RESERVED_VAULTS.has(name)) return `"${name}"은(는) 예약된 이름입니다`;
		if (Object.hasOwn(cfg.vaults, name)) return `"${name}" vault가 이미 있습니다`;
		return undefined;
	};
	const vaultPathError = (p: string): string | undefined => {
		if (!p) return "경로가 비어 있습니다";
		const abs = expandHome(p);
		if (!abs.startsWith("/")) return "경로는 /로 시작하는 절대 경로이거나 ~로 시작해야 합니다";
		try {
			return fs.statSync(abs).isDirectory() ? undefined : `${p}은(는) 디렉터리가 아닙니다`;
		} catch {
			return `${p} 경로를 찾을 수 없습니다`;
		}
	};
	const inputPath = async (label: string, cur: string): Promise<string | undefined | typeof GO_BACK> => {
		let warn = "";
		for (;;) {
			const typed = await ui.input(`${label}${warn} (비우면 돌아감)`, cur);
			if (typed === undefined) return undefined;
			if (!typed.trim()) return GO_BACK;
			const err = vaultPathError(typed.trim());
			if (!err) return typed.trim();
			warn = ` — ${err}`;
		}
	};
	const setVault = (name: string, p: string | undefined) =>
		save((raw) => {
			const vaults = isObj(raw.vaults) ? raw.vaults : {};
			if (p === undefined) delete vaults[name];
			else vaults[name] = p;
			raw.vaults = vaults;
		});
	const vaultUses = (cfg: Config, name: string) => [
		...cfg.rules.filter((r) => r.vault === name).map((r) => `규칙 ${r.prefix}`),
		...(cfg.defaultVault === name ? ["기본 vault"] : []),
		...Object.entries(cfg.projects).filter(([, v]) => v === name).map(([k]) => `프로젝트 ${k}`),
	];
	const vaultsItem = async (): Promise<Result> => {
		let local = "";
		for (;;) {
			const cfg = loadConfig(env.file);
			const names = Object.keys(cfg.vaults);
			const found = Object.keys(env.vaults(cfg)).filter((n) => !names.includes(n));
			const add = "+ vault 추가";
			const labels = names.map((n) => `${n} → ${cfg.vaults[n]}`);
			const pick = await ui.select(
				`vaults${local}${found.length ? `\nObsidian에서 찾은 vault(설정 없이도 쓸 수 있음): ${found.join(", ")}` : ""}`,
				[...labels, add, BACK],
			);
			local = "";
			if (pick === undefined) return "cancel";
			if (pick === BACK) return "back";
			if (pick === add) {
				let warn = "";
				let name: string | undefined;
				for (;;) {
					const typed = await ui.input(`새 vault 이름${warn} (비우면 돌아감)`);
					if (typed === undefined) return "cancel";
					if (!typed.trim()) break;
					const err = vaultNameError(typed.trim(), cfg);
					if (!err) {
						name = typed.trim();
						break;
					}
					warn = ` — ${err}`;
				}
				if (!name) continue;
				const p = await inputPath(`${name}의 경로`, "");
				if (p === undefined) return "cancel";
				if (p === GO_BACK) continue;
				setVault(name, p);
				local = ` — ${name} vault를 추가했습니다`;
				continue;
			}
			const name = names[labels.indexOf(pick)];
			const change = "경로 바꾸기";
			const remove = "삭제";
			const act = await ui.select(`${name} → ${cfg.vaults[name]}`, [change, remove, BACK]);
			if (act === undefined) return "cancel";
			if (act === change) {
				const p = await inputPath(`${name}의 새 경로`, cfg.vaults[name]);
				if (p === undefined) return "cancel";
				if (p === GO_BACK) continue;
				setVault(name, p);
				local = ` — ${name}의 경로를 바꿨습니다`;
			} else if (act === remove) {
				const uses = vaultUses(cfg, name);
				const sure = await ui.select(`${name}을(를) 설정에서 지울까요?${uses.length ? ` 아직 쓰는 곳: ${uses.join(", ")}` : ""} (vault 폴더는 지우지 않습니다)`, ["지우기", "취소"]);
				if (sure === undefined) return "cancel";
				if (sure === "지우기") {
					setVault(name, undefined);
					local = ` — ${name}을(를) 지웠습니다`;
				}
			}
		}
	};

	// ---- rules
	const ruleLine = (r: Rule) => `${r.prefix} → ${r.vault}${r.folder ? `/${r.folder}` : ""}${r.exclusive ? " · exclusive" : ""}`;
	/** What `parseConfig` keeps of a raw rule: an object with a non-empty prefix and vault. */
	const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
	const isRule = (x: unknown): x is Raw => isObj(x) && !!text(x.prefix) && !!text(x.vault);
	/**
	 * Change `autolearn.json`'s rules inside the config lock, on the file as it is now: the rule is found
	 * by its position among the rules `parseConfig` keeps and by the prefix it had when it was shown, and
	 * is refused when another session moved or changed it meanwhile. Only the fields `apply` sets are
	 * touched; keys the menu does not know and entries `parseConfig` drops stay in the file.
	 */
	const editRules = (change: (rules: unknown[]) => void) =>
		save((raw) => {
			if (raw.rules !== undefined && !Array.isArray(raw.rules)) throw new Error("autolearn.json의 rules가 배열이 아닙니다");
			const rules = Array.isArray(raw.rules) ? raw.rules : [];
			change(rules);
			raw.rules = rules;
		});
	const locateRule = (rules: unknown[], index: number, prefix: string): number => {
		let seen = -1;
		for (let at = 0; at < rules.length; at++) {
			if (!isRule(rules[at])) continue;
			if (++seen === index) {
				if (text((rules[at] as Raw).prefix) === prefix) return at;
				break;
			}
		}
		throw new Error(`규칙 "${prefix}"이(가) 그 사이에 바뀌었거나 옮겨져 적용하지 않았습니다. 다시 열어 주세요`);
	};
	const addRule = (rule: Rule) =>
		editRules((rules) => void rules.push({ prefix: rule.prefix, vault: rule.vault, ...(rule.folder ? { folder: rule.folder } : {}), ...(rule.exclusive ? { exclusive: true } : {}) }));
	const changeRule = (index: number, was: Rule, apply: (entry: Raw) => void) =>
		editRules((rules) => apply(rules[locateRule(rules, index, was.prefix)] as Raw));
	const removeRule = (index: number, was: Rule) => editRules((rules) => void rules.splice(locateRule(rules, index, was.prefix), 1));
	/** Run an edit; the result is the line to show: what was done, or why it was refused (the menu stays open). */
	const attempt = (edit: () => void, done: string): string => {
		try {
			edit();
			return ` — ${done}`;
		} catch (e) {
			return ` — ${e instanceof Error ? e.message : String(e)}`;
		}
	};
	const prefixError = (p: string, rules: Rule[], except?: number): string | undefined => {
		if (!p.startsWith("/") && p !== "~" && !p.startsWith("~/")) return "접두 경로는 /로 시작하는 절대 경로이거나 ~로 시작해야 합니다";
		// `~/work`, `/home/me/work/` and a symlink to it are the same prefix.
		const same = rules.findIndex((r, i) => i !== except && (r.prefix.startsWith("/") || r.prefix.startsWith("~")) && normalizePath(r.prefix) === normalizePath(p));
		if (same >= 0) return `접두 경로 ${p} 규칙이 이미 있습니다 (규칙 #${same + 1} ${rules[same].prefix}과 같은 곳)`;
		return undefined;
	};
	const askPrefix = async (cur: string, rules: Rule[], except?: number): Promise<string | undefined | typeof GO_BACK> => {
		let warn = "";
		for (;;) {
			const typed = await ui.input(`규칙의 접두 경로 (이 아래 프로젝트에 적용)${warn} (비우면 돌아감)`, cur);
			if (typed === undefined) return undefined;
			if (!typed.trim()) return GO_BACK;
			const err = prefixError(typed.trim(), rules, except);
			if (!err) return typed.trim();
			warn = ` — ${err}`;
		}
	};
	const askRuleVault = async (cfg: Config, cur: string | undefined): Promise<string | undefined | typeof GO_BACK> => {
		const known = Object.keys(env.vaults(cfg)).sort();
		const typedOption = "직접 입력…";
		const pick = await ui.select("규칙의 vault", [...known.map((n) => mark(n, n === cur)), typedOption, BACK]);
		if (pick === undefined) return undefined;
		if (pick === BACK) return GO_BACK;
		if (pick !== typedOption) return known[known.map((n) => mark(n, n === cur)).indexOf(pick)];
		const typed = await ui.input("vault 이름", cur ?? "");
		if (typed === undefined) return undefined;
		return typed.trim() || GO_BACK;
	};
	const askRuleFolder = async (cur: string | undefined): Promise<string | undefined | typeof GO_BACK | typeof USE_DEFAULT> => {
		let warn = "";
		for (;;) {
			const typed = await ui.input(`규칙의 교훈 폴더${warn} (비우면 기본 폴더, "-"는 돌아감)`, cur ?? "");
			if (typed === undefined) return undefined;
			const s = typed.trim();
			if (s === "-") return GO_BACK;
			if (!s) return USE_DEFAULT;
			if (FOLDER_RE.test(s)) return s;
			warn = ` — 폴더 이름 "${s}"은(는) 쓸 수 없습니다 (영문·숫자·._-)`;
		}
	};
	const askExclusive = async (cur: boolean): Promise<boolean | undefined | typeof GO_BACK> => {
		const yes = "exclusive: 이 규칙에 걸린 프로젝트만 이 vault를 씀";
		const no = "exclusive 아님";
		const pick = await ui.select("이 규칙의 vault를 다른 프로젝트는 쓰지 못하게 할까요?", [mark(yes, cur), mark(no, !cur), BACK]);
		if (pick === undefined) return undefined;
		if (pick === BACK) return GO_BACK;
		return pick.startsWith("exclusive:");
	};
	/** The rule that applies to this project now, and what the order of the rules hides. */
	const rulesNote = (cfg: Config): string => {
		const vaults = env.vaults(cfg);
		const matches = matchingRules(env.root, cfg.rules);
		const lines = [
			matches.length
				? `현재 프로젝트에는 규칙 #${matches[0].index + 1}(${matches[0].rule.prefix})이 적용됩니다${matches.length > 1 ? ` (${matches.slice(1).map((m) => `#${m.index + 1}`).join(", ")}도 맞지만 가려짐)` : ""}`
				: "현재 프로젝트에 적용되는 규칙은 없습니다",
			...ruleIssues(cfg.rules, vaults).map((i) => `${i.kind === "overlap" ? "참고" : "경고"}: ${i.message}`),
		];
		return `\n${lines.join("\n")}`;
	};
	const rulesItem = async (): Promise<Result> => {
		let local = "";
		for (;;) {
			const cfg = loadConfig(env.file);
			const rules = cfg.rules;
			const add = "+ 규칙 추가";
			const pick = await ui.select(`rules${local} (위에서부터 처음 맞는 규칙을 씁니다)${rulesNote(cfg)}`, [...rules.map(ruleLine), add, BACK]);
			local = "";
			if (pick === undefined) return "cancel";
			if (pick === BACK) return "back";
			if (pick === add) {
				const prefix = await askPrefix("", rules);
				if (prefix === undefined) return "cancel";
				if (prefix === GO_BACK) continue;
				const vault = await askRuleVault(cfg, undefined);
				if (vault === undefined) return "cancel";
				if (vault === GO_BACK) continue;
				const folder = await askRuleFolder(undefined);
				if (folder === undefined) return "cancel";
				if (folder === GO_BACK) continue;
				const exclusive = await askExclusive(false);
				if (exclusive === undefined) return "cancel";
				if (exclusive === GO_BACK) continue;
				local = attempt(() => addRule({ prefix, vault, ...(folder !== USE_DEFAULT ? { folder } : {}), exclusive }), "규칙을 추가했습니다");
				continue;
			}
			const i = rules.map(ruleLine).indexOf(pick);
			const r = rules[i];
			const actions = ["접두 경로", "vault", "폴더", "exclusive", "삭제", BACK];
			const act = await ui.select(ruleLine(r), actions);
			if (act === undefined) return "cancel";
			if (act === BACK) continue;
			let apply: (entry: Raw) => void;
			if (act === actions[0]) {
				const v = await askPrefix(r.prefix, rules, i);
				if (v === undefined) return "cancel";
				if (v === GO_BACK) continue;
				apply = (e) => void (e.prefix = v);
			} else if (act === actions[1]) {
				const v = await askRuleVault(cfg, r.vault);
				if (v === undefined) return "cancel";
				if (v === GO_BACK) continue;
				apply = (e) => void (e.vault = v);
			} else if (act === actions[2]) {
				const v = await askRuleFolder(r.folder);
				if (v === undefined) return "cancel";
				if (v === GO_BACK) continue;
				apply = (e) => (v === USE_DEFAULT ? void delete e.folder : void (e.folder = v));
			} else if (act === actions[3]) {
				const v = await askExclusive(!!r.exclusive);
				if (v === undefined) return "cancel";
				if (v === GO_BACK) continue;
				apply = (e) => (v ? void (e.exclusive = true) : void delete e.exclusive);
			} else {
				const sure = await ui.select(`규칙 "${ruleLine(r)}"을(를) 지울까요?`, ["지우기", "취소"]);
				if (sure === undefined) return "cancel";
				if (sure === "지우기") {
					local = attempt(() => removeRule(i, r), "규칙을 지웠습니다");
				}
				continue;
			}
			local = attempt(() => changeRule(i, r, apply), "규칙을 바꿨습니다");
		}
	};

	// ---- vault choices
	const projectVaultItem = async (cfg: Config): Promise<Result> => {
		const rule = matchRule(env.root, cfg.rules);
		if (rule) {
			note = `이 프로젝트의 vault는 규칙(${ruleLine(rule)})으로 정해져 있어 바꿀 수 없습니다`;
			return "back";
		}
		const choices = vaultChoices(cfg, env.vaults(cfg));
		const stored = projectEntry(cfg.projects, env.root)?.value;
		const none = "기록하지 않음";
		const clear = "저장된 선택 지우기 (기본 vault를 따름)";
		const labels = choices.map((n) => mark(n, n === stored));
		const pick = await ui.select(`이 프로젝트(${env.root})의 vault`, [...labels, mark(none, stored === false), clear, BACK]);
		if (pick === undefined) return "cancel";
		if (pick === BACK) return "back";
		const value = pick === clear ? undefined : pick.startsWith(none) ? false : choices[labels.indexOf(pick)];
		setProjectChoice(env.file, env.root, value);
		env.changed();
		note = `이 프로젝트의 vault: ${value === undefined ? "기본 vault를 따름" : value === false ? none : value}`;
		return "back";
	};
	const defaultVaultItem = async (cfg: Config): Promise<Result> => {
		const choices = vaultChoices(cfg, env.vaults(cfg));
		const labels = choices.map((n) => mark(n, n === cfg.defaultVault));
		const ask = "매번 묻기 (none)";
		const unset = "설정 지우기";
		const pick = await ui.select("규칙도 저장된 선택도 없는 프로젝트가 쓸 기본 vault", [...labels, mark(ask, cfg.defaultVault === false), unset, BACK]);
		if (pick === undefined) return "cancel";
		if (pick === BACK) return "back";
		const value = pick === unset ? undefined : pick.startsWith("매번 묻기") ? false : choices[labels.indexOf(pick)];
		save((raw) => (value === undefined ? delete raw.defaultVault : void (raw.defaultVault = value)));
		note = `기본 vault: ${value === undefined ? "설정 없음" : value === false ? "매번 묻기" : value}`;
		return "back";
	};

	// ---- embedding use per vault
	const embeddingServer = () => env.embedding?.() ?? { found: false };
	const embeddingItem = async (): Promise<Result> => {
		let local = "";
		for (;;) {
			const cfg = loadConfig(env.file);
			const vaults = env.vaults(cfg);
			const names = Object.keys(vaults).sort();
			const server = embeddingServer();
			const loc = serverLocality(server.url);
			const labels = names.map((n) => {
				const why = embeddingOffReason(cfg, vaults, n);
				return why ? `${n}: 꺼짐 (보내지 않음)` : `${n}: 켜짐`;
			});
			const head = [
				`임베딩 전송${local}`,
				"보내는 내용:",
				...EMBEDDING_SENT_LINES.map((l) => `  - ${l}`),
				server.found
					? `서버: ${loc.label}${server.mode === "off" ? " · 임베딩 검색 꺼짐(/embedding setup)" : ""}${loc.kind === "remote" ? " — 켜진 vault의 교훈 내용이 이 기기 밖으로 나갑니다" : ""}`
					: "임베딩 확장(pi-embedding-gemma2)이 없어 지금은 아무것도 보내지 않습니다",
				"vault를 고르면 켜거나 끕니다. 꺼진 vault는 검색, 정리, 예약 정리, 백그라운드 벡터 계산에서 서버로 보내지 않고 단어 검색을 씁니다. 같은 폴더의 다른 이름도 함께 꺼집니다.",
			].join("\n");
			local = "";
			if (!names.length) {
				ui.notify?.("autolearn: 고를 수 있는 vault가 없습니다", "warning");
				return "back";
			}
			const pick = await ui.select(head, [...labels, BACK]);
			if (pick === undefined) return "cancel";
			if (pick === BACK) return "back";
			const name = names[labels.indexOf(pick)];
			const why = embeddingOffReason(cfg, vaults, name);
			if (!why) {
				local = attempt(() => void save2(() => setEmbeddingVault(env.file, name, false)), `${name}: 임베딩 전송을 껐습니다`);
			} else if (cfg.embeddingVaults[name] === false) {
				local = attempt(() => void save2(() => setEmbeddingVault(env.file, name, true)), `${name}: 임베딩 전송을 켰습니다`);
				// Another name or a directory key may still keep it off.
				const after = embeddingOffReason(loadConfig(env.file), vaults, name);
				if (after) local += ` (아직 꺼져 있음: ${after})`;
			} else local = ` — ${why}. autolearn.json의 embeddingVaults에서 그 항목을 고치세요`;
		}
	};
	/** Run a config change that saved itself, then tell the session. */
	const save2 = (change: () => unknown) => {
		change();
		env.changed();
	};

	// ---- menu
	for (;;) {
		let cfg: Config;
		try {
			cfg = loadConfig(env.file);
		} catch (e) {
			ui.notify?.(`autolearn: 설정 파일을 읽을 수 없습니다: ${e instanceof Error ? e.message : String(e)}`, "error");
			return;
		}
		const rule = matchRule(env.root, cfg.rules);
		const stored = projectEntry(cfg.projects, env.root)?.value;
		const projectVault = rule
			? `규칙: ${rule.vault}`
			: stored === false
				? "기록하지 않음"
				: typeof stored === "string"
					? stored
					: `기본 vault 따름 (${defaultVaultOf(cfg) ?? "없음"})`;
		const ruleProblems = ruleIssues(cfg.rules, env.vaults(cfg)).filter((i) => i.kind !== "overlap").length;
		const embVaults = env.vaults(cfg);
		const embOff = Object.keys(embVaults).filter((n) => embeddingOffReason(cfg, embVaults, n)).length;
		const embServer = embeddingServer();
		const items: [string, () => Promise<Result>][] = [
			[`enabled: ${onOff(cfg.enabled)}`, () => boolItem("enabled", "enabled (교훈 기능)", cfg.enabled)],
			[`autoContinue: ${onOff(cfg.autoContinue)}`, () => boolItem("autoContinue", "autoContinue (긴 실행이 끝나면 캡처 턴)", cfg.autoContinue)],
			[`autoTidy: ${onOff(cfg.autoTidy)}`, () => boolItem("autoTidy", "autoTidy (필요할 때 자동 정리 턴)", cfg.autoTidy)],
			[`minToolCalls: ${cfg.minToolCalls}`, () => intItem("minToolCalls", "minToolCalls (autoContinue 캡처에 필요한 도구 호출 수)", cfg.minToolCalls)],
			[`compactCapture: ${onOff(cfg.compactCapture)}`, () => boolItem("compactCapture", "compactCapture (압축 직전 캡처)", cfg.compactCapture)],
			[
				`compactMinToolCalls: ${cfg.compactMinToolCalls}`,
				() => intItem("compactMinToolCalls", "compactMinToolCalls (압축 직전 캡처에 필요한 도구 호출 수)", cfg.compactMinToolCalls),
			],
			[
				`host: ${cfg.host ?? `${hostName(cfg)} (자동)`}`,
				() =>
					textItem("host", "host (이 기기의 이름)", cfg.host, hostName({ ...cfg, host: undefined }), (s) =>
						HOST_RE.test(s) ? { value: s } : { error: `기기 이름 "${s}"은(는) 쓸 수 없습니다 (영문·숫자·._-)` },
					),
			],
			[
				`folder: ${cfg.folder}`,
				() =>
					textItem(
						"folder",
						"folder (vault 안의 교훈 폴더)",
						cfg.folder,
						"agent-lessons",
						(s) => (FOLDER_RE.test(s) ? { value: s } : { error: `폴더 이름 "${s}"은(는) 쓸 수 없습니다 (영문·숫자·._-)` }),
					),
			],
			[`vaults: ${Object.keys(cfg.vaults).length}개`, vaultsItem],
			[
				`rules: ${cfg.rules.length}개${ruleProblems ? ` · 경고 ${ruleProblems}` : ""}`,
				rulesItem,
			],
			[`이 프로젝트의 vault: ${projectVault}`, () => projectVaultItem(cfg)],
			[`defaultVault: ${cfg.defaultVault === false ? "매번 묻기" : (cfg.defaultVault ?? defaultVaultOf(cfg) ?? "없음")}`, () => defaultVaultItem(cfg)],
			[
				`이 프로젝트의 주제: ${env.projectTopic()}${projectEntry(cfg.projectTopics, env.root) ? "" : " (기본)"}`,
				() =>
					textItem(
						"projectTopics",
						"이 프로젝트의 주제",
						projectEntry(cfg.projectTopics, env.root)?.value,
						env.defaultTopic(),
						(s) => {
							const name = s.toLowerCase();
							// "default" resets, as in `/autolearn topic default`.
							if (name === "default") return { reset: true };
							if (NO_TOPIC_NAMES.has(name)) return { error: `null, none, undefined는 예약된 주제 이름입니다: ${s}` };
							return SEGMENT_RE.test(name) ? { value: name } : { error: `주제 이름은 [a-z0-9][a-z0-9-]{0,47} 형식이어야 합니다: ${s}` };
						},
						// The store hook only runs inside `save`, which locks and rewrites the file itself.
						(raw, v) => {
							const map = isObj(raw.projectTopics) ? raw.projectTopics : {};
							const want = normalizePath(env.root);
							for (const k of Object.keys(map)) if (k === env.root || normalizePath(k) === want) delete map[k];
							if (v !== undefined) map[env.root] = v;
							raw.projectTopics = map;
						},
					),
			],
			[
				`임베딩 전송: ${embServer.found ? `서버 ${serverLocality(embServer.url).label}` : "임베딩 확장 없음"} · 꺼진 vault ${embOff}개`,
				embeddingItem,
			],
			["예약 정리: 열기", async () => (await env.schedule(), "back")],
		];
		const pick = await ui.select(`autolearn 설정${note ? ` — ${note}` : ""}\n임베딩 검색은 /embedding setup에서 설정하세요.`, [...items.map(([l]) => l), CLOSE]);
		note = "";
		if (pick === undefined || pick === CLOSE) return;
		const item = items[items.findIndex(([l]) => l === pick)];
		try {
			if ((await item[1]()) === "cancel") return;
		} catch (e) {
			note = `저장하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`;
		}
	}
}
