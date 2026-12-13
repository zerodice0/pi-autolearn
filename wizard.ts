/**
 * `/autolearn schedule`: a step-by-step setup of the scheduled tidy with pi's select/input dialogs.
 * Every step can go back or cancel; current values are offered first. Saving and installing is up
 * to the caller.
 */
import {
	DEFAULT_DEPTH,
	DEFAULT_MAX_MINUTES,
	DEFAULT_TIME,
	DEPTH_NAMES,
	DEPTHS,
	type Depth,
	HOST_RE,
	MODEL_RE,
	daysLabel,
	parseDays,
	parseTime,
	type Schedule,
	scheduleLine,
	THINKING_LEVELS,
} from "./schedule.ts";

export interface WizardUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
}

export interface FolderChoice {
	label: string;
	dir: string;
}

export interface WizardInput {
	folders: FolderChoice[];
	/** Folder of the current project, offered first. */
	currentDir?: string;
	host: string;
	schedule(dir: string): Schedule | undefined;
	hosts(dir: string): string[];
	/** `provider/id` of models this host can use, and whether each reasons (has thinking levels). */
	models: { id: string; reasoning: boolean }[];
	currentModel?: string;
	/** Findings a run at each depth would show now. */
	pending(dir: string): Record<Depth, number> | Promise<Record<Depth, number>>;
}

export type WizardResult = { dir: string; schedule: Omit<Schedule, "updated" | "updatedBy"> };

type Step = "back" | "cancel" | "next" | "save" | "retry";

const BACK = "← 뒤로";
const OTHER = "직접 입력…";
/** Rough tokens a tidy run spends per finding (a search or two and a rewrite). */
const TOKENS_PER_FINDING = 3000;
const mark = (label: string, on: boolean) => (on ? `${label}  (현재)` : label);
const strip = (label: string) => label.replace(/ {2}\((현재|권장|이 기기)\)$/, "");

export async function scheduleWizard(ui: WizardUI, w: WizardInput): Promise<WizardResult | undefined> {
	const v: {
		dir?: string;
		owner?: string;
		time?: string;
		days?: number[];
		deferIfActive?: boolean;
		model?: string;
		thinking?: string;
		/** null = chosen "none"; undefined = not asked yet (keep the saved one). */
		fallback?: string | null;
		fallbackThinking?: string;
		depth?: Depth;
		maxMinutes?: number;
	} = {};
	let prior: Schedule | undefined;
	/** Shown once in the next title after a typed value was not accepted. */
	let warn = "";
	const note = () => {
		const w = warn;
		warn = "";
		return w ? ` — ${w}` : "";
	};
	const steps: (() => Promise<Step>)[] = [
		// 1. Lessons folder.
		async () => {
			const list = [...w.folders].sort((a, b) => Number(b.dir === w.currentDir) - Number(a.dir === w.currentDir));
			if (list.length === 1) {
				v.dir = list[0].dir;
				prior = w.schedule(v.dir);
				return "next";
			}
			const labels = list.map((f) => `${f.label}${f.dir === w.currentDir ? "  (현재 프로젝트)" : ""}${w.schedule(f.dir) ? " · 예약 있음" : ""}`);
			const pick = await ui.select("autolearn 예약 정리 (1/7): 정리할 교훈 폴더", labels);
			if (pick === undefined) return "cancel";
			v.dir = list[labels.indexOf(pick)].dir;
			prior = w.schedule(v.dir);
			return "next";
		},
		// 2. Owner host.
		async () => {
			const current = v.owner ?? prior?.owner;
			const hosts = [...new Set([w.host, ...(current ? [current] : []), ...w.hosts(v.dir!)])];
			const labels = hosts.map((h) => mark(h === w.host ? `${h}  (이 기기)` : h, h === current));
			const pick = await ui.select(
				`(2/7)${note()} 정리를 맡을 기기. 그 기기에서 pi를 열면 예약 실행이 등록되고, 다른 기기는 정리 턴을 실행하지 않습니다.${current && current !== w.host ? ` 지금 담당: ${current}` : ""}`,
				[...labels, OTHER, BACK],
			);
			if (pick === undefined) return "cancel";
			if (pick === BACK) return "back";
			if (pick === OTHER) {
				const typed = await ui.input("담당 기기 이름 (autolearn.json의 host, 없으면 hostname의 첫 부분)", current ?? "");
				if (typed === undefined) return "cancel";
				if (!HOST_RE.test(typed.trim())) {
					warn = `기기 이름 "${typed.trim()}"은(는) 쓸 수 없습니다 (영문·숫자·._-)`;
					return "retry";
				}
				v.owner = typed.trim();
			} else v.owner = hosts[labels.indexOf(pick)];
			if (!HOST_RE.test(v.owner)) {
				warn = `기기 이름 "${v.owner}"은(는) 쓸 수 없습니다 (영문·숫자·._-, autolearn.json의 host로 바꿀 수 있음)`;
				v.owner = undefined;
				return "retry";
			}
			return "next";
		},
		// 3. Time and days.
		async () => {
			const current = v.time ?? prior?.time ?? DEFAULT_TIME;
			const times = [...new Set([current, "04:00", "03:00", "02:00", "05:00"])];
			const labels = times.map((t) => mark(t === DEFAULT_TIME ? `${t}  (권장)` : t, t === (v.time ?? prior?.time)));
			const pick = await ui.select(`(3/7)${note()} 실행 시각 (담당 기기의 현지 시각)`, [...labels, OTHER, BACK]);
			if (pick === undefined) return "cancel";
			if (pick === BACK) return "back";
			let time: string | undefined;
			if (pick === OTHER) {
				const typed = await ui.input("실행 시각 HH:MM", current);
				if (typed === undefined) return "cancel";
				time = parseTime(typed);
				if (!time) {
					warn = `"${typed}"은(는) 시각이 아닙니다 (HH:MM)`;
					return "retry";
				}
			} else time = times[labels.indexOf(pick)];
			v.time = time;
			const curDays = v.days ?? prior?.days ?? [];
			const dayOptions: [string, number[] | undefined][] = [
				["매일", []],
				["평일", [1, 2, 3, 4, 5]],
				["주말", [0, 6]],
				[OTHER, undefined],
			];
			const dayLabels = dayOptions.map(([l, d]) => (d ? mark(l, daysLabel(curDays) === daysLabel(d)) : l));
			const dp = await ui.select(`(3/7) ${time}에 실행할 요일`, [...dayLabels, BACK]);
			if (dp === undefined) return "cancel";
			if (dp === BACK) return "back";
			const chosen = dayOptions[dayLabels.indexOf(dp)];
			if (chosen[1]) v.days = chosen[1];
			else {
				const typed = await ui.input("요일 (예: 월,수,금)", daysLabel(curDays));
				if (typed === undefined) return "cancel";
				const days = parseDays(typed);
				if (!days) {
					warn = `"${typed}"은(는) 요일 목록이 아닙니다 (예: 월,수,금)`;
					return "retry";
				}
				v.days = days;
			}
			return "next";
		},
		// 4. Put off while working.
		async () => {
			const cur = v.deferIfActive ?? prior?.deferIfActive ?? true;
			const yes = mark("작업 중이면 1시간씩 최대 3번 미룸  (권장)", cur);
			const no = mark("미루지 않고 정한 시각에 실행", !cur);
			const pick = await ui.select("(4/7) 최근 30분 안에 이 기기의 pi 세션이나 다른 기기의 교훈 기록이 있을 때", [yes, no, BACK]);
			if (pick === undefined) return "cancel";
			if (pick === BACK) return "back";
			v.deferIfActive = pick === yes;
			return "next";
		},
		// 5. Model and thinking level.
		async () => {
			const cur = v.model ?? prior?.model ?? w.currentModel;
			const ids = [...new Set([...(cur ? [cur] : []), ...w.models.map((m) => m.id)])];
			const labels = ids.map((id) => mark(id === w.currentModel ? `${id}  (이 세션)` : id, id === (v.model ?? prior?.model)));
			const ownerNote = v.owner !== w.host ? ` 담당 기기(${v.owner})에서 쓸 수 있는지는 그 기기에서 등록할 때 확인합니다.` : "";
			const pick = await ui.select(`(5/7)${note()} 정리에 쓸 모델. 합칠지 판단하는 일이라 너무 작은 모델은 피합니다.${ownerNote}`, [...labels, OTHER, BACK]);
			if (pick === undefined) return "cancel";
			if (pick === BACK) return "back";
			if (pick === OTHER) {
				const typed = await ui.input("모델 (provider/model-id)", cur ?? "");
				if (typed === undefined) return "cancel";
				if (!MODEL_RE.test(typed.trim())) {
					warn = `"${typed.trim()}"은(는) provider/model-id 형식이 아닙니다`;
					return "retry";
				}
				v.model = typed.trim();
			} else v.model = ids[labels.indexOf(pick)];
			if (!MODEL_RE.test(v.model)) {
				warn = `모델 "${v.model}"은(는) 예약 정리에 쓸 수 없는 이름입니다`;
				v.model = undefined;
				return "retry";
			}
			const known = w.models.find((m) => m.id === v.model);
			if (known && !known.reasoning) {
				v.thinking = undefined;
				return "next";
			}
			const curT = v.thinking ?? prior?.thinking ?? "medium";
			const tl = THINKING_LEVELS.map((t) => mark(t, t === curT));
			const tp = await ui.select(`(5/7) ${v.model}의 사고 수준`, [...tl, BACK]);
			if (tp === undefined) return "cancel";
			if (tp === BACK) return "back";
			v.thinking = strip(tp);
			return "next";
		},
		// 5b. Fallback model.
		async () => {
			const none = "대체 모델 없음";
			const cur = v.fallback === undefined ? prior?.fallback : (v.fallback ?? undefined);
			const ids = w.models.map((m) => m.id).filter((id) => id !== v.model);
			if (cur && !ids.includes(cur)) ids.unshift(cur);
			const labels = ids.map((id) => mark(id, id === cur));
			const noneLabel = mark(none, !cur);
			const pick = await ui.select(
				`(5/7)${note()} 대체 모델. ${v.model}이(가) 사용량 소진·요청 한도·과부하·인증·연결 오류로 멈추면 이 모델로 이어서 정리합니다.`,
				[noneLabel, ...labels, OTHER, BACK],
			);
			if (pick === undefined) return "cancel";
			if (pick === BACK) return "back";
			if (pick === noneLabel) {
				v.fallback = null;
				v.fallbackThinking = undefined;
				return "next";
			}
			let id: string;
			if (pick === OTHER) {
				const typed = await ui.input("대체 모델 (provider/model-id)", cur ?? "");
				if (typed === undefined) return "cancel";
				id = typed.trim();
			} else id = ids[labels.indexOf(pick)];
			if (!MODEL_RE.test(id) || id === v.model) {
				warn = `대체 모델 "${id}"은(는) 쓸 수 없습니다 (provider/model-id, 주 모델과 달라야 함)`;
				return "retry";
			}
			v.fallback = id;
			const known = w.models.find((m) => m.id === id);
			if (known && !known.reasoning) {
				v.fallbackThinking = undefined;
				return "next";
			}
			const curT = v.fallbackThinking ?? (id === prior?.fallback ? prior?.fallbackThinking : undefined) ?? "medium";
			const tl = THINKING_LEVELS.map((t) => mark(t, t === curT));
			const tp = await ui.select(`(5/7) 대체 모델 ${id}의 사고 수준`, [...tl, BACK]);
			if (tp === undefined) return "cancel";
			if (tp === BACK) return "back";
			v.fallbackThinking = strip(tp);
			return "next";
		},
		// 6. Depth.
		async () => {
			const pending = await w.pending(v.dir!);
			const cur = v.depth ?? prior?.depth ?? DEFAULT_DEPTH;
			const labels = DEPTH_NAMES.map((d) => {
				const n = pending[d];
				const tokens = Math.round((n * TOKENS_PER_FINDING) / 1000);
				return mark(`${DEPTHS[d].label}${d === DEFAULT_DEPTH ? "(권장)" : ""}: ${DEPTHS[d].detail} — 지금 후보 ${n}건, 한 번에 약 ${tokens}k 토큰`, d === cur);
			});
			const pick = await ui.select("(6/7) 정리 깊이 (토큰은 대략적인 값)", [...labels, BACK]);
			if (pick === undefined) return "cancel";
			if (pick === BACK) return "back";
			v.depth = DEPTH_NAMES[labels.indexOf(pick)];
			const curM = v.maxMinutes ?? prior?.maxMinutes ?? DEFAULT_MAX_MINUTES;
			const mins = [...new Set([curM, 15, 30, 60, 90])].sort((a, b) => a - b);
			const ml = mins.map((m) => mark(`${m}분`, m === curM));
			const mp = await ui.select("(6/7) 한 번 실행의 시간 제한 (넘으면 멈춥니다)", [...ml, BACK]);
			if (mp === undefined) return "cancel";
			if (mp === BACK) return "back";
			v.maxMinutes = mins[ml.indexOf(mp)];
			return "next";
		},
		// 7. Summary.
		async () => {
			const s = result().schedule;
			const save = "저장";
			const pick = await ui.select(`(7/7) 이대로 저장할까요?\n${scheduleLine({ ...s, updated: "", updatedBy: "" })}`, [save, BACK, "취소"]);
			if (pick === undefined || pick === "취소") return "cancel";
			if (pick === BACK) return "back";
			return "save";
		},
	];
	const fallback = () => {
		const id = v.fallback === undefined ? prior?.fallback : (v.fallback ?? undefined);
		const level = v.fallback === undefined ? prior?.fallbackThinking : v.fallbackThinking;
		return id && id !== v.model ? { fallback: id, ...(level ? { fallbackThinking: level } : {}) } : {};
	};
	const result = (): WizardResult => ({
		dir: v.dir!,
		schedule: {
			owner: v.owner!,
			time: v.time!,
			days: v.days ?? [],
			model: v.model!,
			...(v.thinking ? { thinking: v.thinking } : {}),
			...fallback(),
			depth: v.depth ?? DEFAULT_DEPTH,
			deferIfActive: v.deferIfActive ?? true,
			maxMinutes: v.maxMinutes ?? DEFAULT_MAX_MINUTES,
		},
	});
	let i = 0;
	while (i >= 0 && i < steps.length) {
		const r = await steps[i]();
		if (r === "cancel") return undefined;
		if (r === "save") return result();
		if (r === "back") {
			// Step 1 skips itself when there is one folder; going back from step 2 then cancels.
			i = i === 1 && w.folders.length === 1 ? -1 : i - 1;
			continue;
		}
		if (r === "next") i++;
		// "retry" (an invalid typed value) shows the step again.
	}
	return undefined;
}
