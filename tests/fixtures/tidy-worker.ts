// Child process for the tidy file test: appends `count` entries to `runs` of `.autolearn-tidy.json`.
// Usage: bun tests/fixtures/tidy-worker.ts <vaultPath> <dir> <prefix> <count>
import { prepareDirs, updateTidyFile } from "../../lessons.ts";

const [vaultPath, dir, prefix, count] = process.argv.slice(2);
const dirs = await prepareDirs(vaultPath, dir);
for (let i = 0; i < Number(count); i++)
	await updateTidyFile(dirs, (raw) => {
		raw.runs = [...(Array.isArray(raw.runs) ? raw.runs : []), `${prefix}-${i}`];
	});
