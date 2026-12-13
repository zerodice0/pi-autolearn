/**
 * Detection and masking of values that look like credentials. One list of patterns serves two callers:
 * `redact` masks everything that looks like a secret (the search probe's collected logs), and `findSecrets`
 * names the kinds of secret in text that is about to be recorded. `findSecrets` is more lenient, so an
 * ordinary lesson passes: it lets through commit hashes and UUIDs, long hyphenated slugs, placeholders
 * (`<token>`, `$TOKEN`, `xxxx`), references to environment variables and a bare mention of a key header.
 */

export const REDACTED = "[REDACTED]";

const KEY_NAMES = "(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|authorization|credential|private[_-]?key)";

interface Rule {
	/** Short English name of the kind, shown when a lesson is refused. */
	kind: string;
	re: RegExp;
	to: string;
	/** For `findSecrets`: true when this match is harmless (a hash, a placeholder, an example). */
	harmless?: (m: RegExpExecArray) => boolean;
}

const WORDS_OF_PLACEHOLDER = /(?:your|my[-_]|example|sample|dummy|fake|placeholder|changeme|change-me|redacted|replace|insert|todo|<|xxxx)/i;

/** A value that stands for a secret instead of being one: `<token>`, `${TOKEN}`, `$TOKEN`, `xxxx`, `****`, `GITHUB_TOKEN`, `process.env.X`. */
function placeholder(raw: string): boolean {
	const v = raw.replace(/^["'`]+|["'`]+$/g, "");
	if (!v) return true;
	if (/^[<{[($%]|^%.*%$|\.\.\.|…|\*{3,}|[()]/.test(v)) return true;
	if (/^(.)\1*$/.test(v)) return true;
	if (/^(?:x|X|\*|•|\.|-|_|0)+$/.test(v)) return true;
	if (WORDS_OF_PLACEHOLDER.test(v)) return true;
	if (/(?:process\.env|environ|getenv|keychain|\.env\b)/i.test(v)) return true;
	// An environment variable's name, not its value.
	if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v) || /^[A-Z][A-Z_]*$/.test(v)) return true;
	return false;
}

/** A value after a secret-sounding name that has the look of a real one: a digit or a symbol in it, or a long mixed-case run. */
function looksReal(v: string): boolean {
	if (placeholder(v)) return false;
	if (/\d/.test(v) || /[!@#$%^&*+/=~]/.test(v)) return true;
	return v.length >= 20 && /[a-z]/.test(v) && /[A-Z]/.test(v);
}

/** A hash or an identifier rather than a key: md5/sha1/sha256/sha512 in hex, a UUID, or a hyphenated slug made of short words. */
function hashOrIdentifier(run: string): boolean {
	const bare = run.replace(/-/g, "");
	if (/^[0-9a-fA-F]+$/.test(bare) && [32, 40, 64, 128].includes(bare.length)) return true;
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(run)) return true;
	const parts = run.split(/[-_]/);
	return parts.length >= 4 && parts.every((p) => p.length <= 16);
}

const RULES: Rule[] = [
	{
		kind: "private key block",
		re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
		to: REDACTED,
		// A line that only names the header has no key material after it.
		harmless: (m) => m[0].replace(/-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/g, "").replace(/\s/g, "").length < 40,
	},
	{ kind: "bearer token", re: /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, to: `Bearer ${REDACTED}`, harmless: (m) => placeholder(m[0].replace(/^Bearer\s+/i, "")) },
	{ kind: "api key", re: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, to: REDACTED, harmless: (m) => placeholder(m[0].slice(3)) || !/\d/.test(m[0]) },
	{ kind: "github token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, to: REDACTED, harmless: (m) => placeholder(m[0].slice(4)) },
	{ kind: "github token", re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, to: REDACTED, harmless: (m) => placeholder(m[0].slice(11)) },
	{ kind: "slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, to: REDACTED, harmless: (m) => placeholder(m[0].slice(5)) },
	{ kind: "aws access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, to: REDACTED, harmless: (m) => placeholder(m[0].slice(4)) || m[0].endsWith("EXAMPLE") },
	{ kind: "google api key", re: /\bAIza[0-9A-Za-z_-]{30,}/g, to: REDACTED, harmless: (m) => placeholder(m[0].slice(4)) },
	{ kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, to: REDACTED },
	// user:password@ in a URL
	{
		kind: "url password",
		re: /(:\/\/[^\s\/:@"'\\]+:)[^\s\/@"'\\]+@/g,
		to: `$1${REDACTED}@`,
		harmless: (m) => !looksReal(m[0].slice(m[1].length, -1)),
	},
	// name=value, name: value, "name":"value" (also with escaped quotes) for a name that says it is a secret
	{
		kind: "secret value",
		re: new RegExp(`(${KEY_NAMES}[\\w-]*(?:\\\\*["'])?\\s*[:=]\\s*(?:\\\\*["'])?)[^\\s"'\\\\,;&]{6,}`, "gi"),
		to: `$1${REDACTED}`,
		harmless: (m) => !looksReal(m[0].slice(m[1].length)),
	},
	// a long unbroken run of letters and digits that mixes both is most likely a key or hash
	{
		kind: "long random string",
		re: /\b(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/g,
		to: REDACTED,
		harmless: (m) => hashOrIdentifier(m[0]),
	},
];

/**
 * A conservative mask for text that may carry a credential: well-known token shapes, private key blocks, Bearer
 * tokens, URL passwords, values after secret-sounding names and long letter-and-digit runs. It is a best effort,
 * not a guarantee: the collected files must still be treated as private.
 */
export function redact(text: string): string {
	let out = text;
	for (const r of RULES) out = out.replace(r.re, r.to);
	return out;
}

/**
 * The kinds of secret `text` appears to hold (empty when none), without the values. Commit hashes, UUIDs,
 * slugs, placeholders and environment variable names are not secrets, so a lesson that explains where a key is kept passes.
 */
export function findSecrets(text: string): string[] {
	const kinds = new Set<string>();
	for (const r of RULES) for (const m of text.matchAll(r.re)) if (!r.harmless?.(m)) kinds.add(r.kind);
	return [...kinds];
}
