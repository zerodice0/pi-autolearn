// server/install.sh: argument checks and the service files it renders (a dry run: no virtualenv, no model).
import { test, expect, beforeAll, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const repo = path.resolve(import.meta.dir, "..");
const script = path.join(repo, "server", "install.sh");
let suiteDir: string;
let n = 0;

beforeAll(() => {
	fs.mkdirSync(path.join(repo, ".test-tmp"), { recursive: true });
	suiteDir = fs.mkdtempSync(path.join(repo, ".test-tmp", "install-"));
});
afterAll(() => {
	if (suiteDir) fs.rmSync(suiteDir, { recursive: true, force: true });
});

function install(args: string[], os?: "Linux") {
	const units = path.join(suiteDir, `units-${++n}`);
	let PATH = process.env.PATH ?? "";
	if (os) {
		const stub = path.join(suiteDir, `stub-${n}`);
		fs.mkdirSync(stub);
		fs.writeFileSync(path.join(stub, "uname"), `#!/bin/sh\necho ${os}\n`, { mode: 0o755 });
		PATH = `${stub}:${PATH}`;
	}
	const r = Bun.spawnSync(["bash", script, "--skip-venv", "--units-dir", units, ...args], { env: { ...process.env, PATH } });
	return { code: r.exitCode, err: r.stderr.toString(), units };
}
const read = (units: string, name: string) => fs.readFileSync(path.join(units, name), "utf8");

test("install: the chosen model is written into the launchd agent", () => {
	if (process.platform !== "darwin") return; // the macOS branch is picked by the real uname
	const r = install(["--model", "acme/embed-small_v2.1", "--dir", "/opt/eg"]);
	expect(r.code).toBe(0);
	const plist = read(r.units, "dev.pi-autolearn.eg-embed.plist");
	expect(plist).toContain("<key>EG_MODEL</key>\n\t\t<string>acme/embed-small_v2.1</string>");
	expect(plist).not.toContain("@");
	expect(read(install([]).units, "dev.pi-autolearn.eg-embed.plist")).toContain("<string>google/embeddinggemma-2</string>");
});

test("install: the chosen model is written into the systemd service (Linux branch, stubbed uname)", () => {
	const r = install(["--model", "acme/embed-small_v2.1", "--dir", "/opt/eg"], "Linux");
	expect(r.code).toBe(0);
	const service = read(r.units, "eg-embed.service");
	expect(service).toContain("Environment=EG_MODEL=acme/embed-small_v2.1 EG_THREADS=4");
	expect(service).toContain("ExecStart=/opt/eg/.venv/bin/python /opt/eg/eg_embed_server.py");
	expect(service).not.toContain("@");
	expect(read(install([], "Linux").units, "eg-embed.service")).toContain("EG_MODEL=google/embeddinggemma-2 ");
});

test("install: a model id with unsafe characters, or a relative --dir, is refused before anything is written", () => {
	for (const model of ["bad model", "a;b", "$(x)", "a\"b", "-flag", "a&b"]) {
		const r = install(["--model", model], "Linux");
		expect(r.code).toBe(1);
		expect(r.err).toContain("--model");
		expect(fs.existsSync(r.units)).toBe(false);
	}
	for (const dir of ["relative/dir", "~/x", "./x"]) {
		const r = install(["--dir", dir], "Linux");
		expect(r.code).toBe(1);
		expect(r.err).toContain("--dir must be an absolute path");
		expect(fs.existsSync(r.units)).toBe(false);
	}
});
