/**
 * What `lesson_search` and the tidy send to the embedding server, whether that server is on this
 * machine, and how to say both in the settings screen and in `/autolearn status`. Pure; no pi API.
 */

export type ServerKind = "local" | "remote" | "unset" | "unknown";

export interface ServerLocality {
	kind: ServerKind;
	/** Host of the server address, when it has one. */
	host?: string;
	/** For display: `로컬(127.0.0.1)`, `원격(example.com)`, `주소 없음`, `알 수 없음(…)`. */
	label: string;
}

/** Hosts that stay on this machine: loopback names and addresses, and the unspecified address. */
function isLoopbackHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "::" || h === "0.0.0.0") return true;
	if (/^127(?:\.\d{1,3}){3}$/.test(h)) return true;
	// IPv4-mapped loopback written in hex or dotted form.
	return /^::ffff:(?:127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(h);
}

/**
 * Local when the address is a loopback host, remote otherwise. A name that happens to resolve to this
 * machine counts as remote: the answer errs towards telling the user the lessons may leave the machine.
 */
export function serverLocality(url: string | undefined): ServerLocality {
	const text = (url ?? "").trim();
	if (!text) return { kind: "unset", label: "주소 없음" };
	let host: string;
	try {
		host = new URL(text).hostname;
	} catch {
		return { kind: "unknown", label: `알 수 없음(${text})` };
	}
	if (!host) return { kind: "unknown", label: `알 수 없음(${text})` };
	return isLoopbackHost(host) ? { kind: "local", host, label: `로컬(${host})` } : { kind: "remote", host, label: `원격(${host})` };
}

/** What is sent, one line per item. Everything else in a lesson (the meta line with date, project and host) stays here. */
export const EMBEDDING_SENT_LINES = [
	"lesson_search: 검색어 (topic은 보내지 않고 이 기기에서 걸러냄)",
	"교훈 벡터 계산: 교훈의 제목, 주제 이름, 본문 (메타 줄의 날짜·프로젝트·호스트와 다른 파일은 보내지 않음)",
	"정리: 위와 같은 교훈 내용과, 서버의 모델을 알아내려고 단어 하나(\"lesson\")",
];

export interface EmbeddingView {
	/** The embedding extension answered. */
	found: boolean;
	/** `settings().mode`. */
	mode?: "on" | "off";
	url?: string;
	/** Set when this vault must not be sent to the server: the reason. */
	vaultOff?: string;
	/** Name of the vault shown, if any. */
	vault?: string;
}

/** One line: is anything of this vault sent right now, and to what kind of server. */
export function embeddingSummary(v: EmbeddingView): string {
	const loc = serverLocality(v.url);
	if (!v.found) return "임베딩 확장 없음: 아무것도 보내지 않음";
	const where = v.vault ? `vault ${v.vault}` : "이 vault";
	if (v.vaultOff) return `${where}: 꺼짐, 보내지 않음 (서버: ${loc.label})`;
	if (v.mode === "off") return `${where}: 임베딩 검색이 꺼져 있어 보내지 않음 (서버: ${loc.label})`;
	if (loc.kind === "unset") return `${where}: 켜짐, 서버 주소가 없어 아직 보내지 않음`;
	return `${where}: 켜짐, 서버(${loc.label})로 보냄`;
}

/** Lines for `/autolearn status`. */
export function embeddingStatusLines(v: EmbeddingView): string[] {
	const loc = serverLocality(v.url);
	const warn = loc.kind === "remote" ? " — 교훈 내용이 이 기기 밖으로 나갈 수 있음" : loc.kind === "unknown" ? " — 로컬인지 확인할 수 없음" : "";
	return [`embedding send: ${embeddingSummary(v)}${warn}`, ...(v.vaultOff ? [`embedding off: ${v.vaultOff}`] : []), `embedding scope: ${EMBEDDING_SENT_LINES.join(" / ")}`];
}
