// Child process for the cross-process write test: records `count` lessons into one topic.
// Usage: bun tests/fixtures/record-worker.ts <vaultPath> <dir> <topic> <prefix> <count>
import { recordLesson } from "../../lessons.ts";

const [vaultPath, dir, topic, prefix, count] = process.argv.slice(2);
const env = { vaultPath, dir, project: "race", host: prefix };
for (let i = 0; i < Number(count); i++)
	await recordLesson(env, { action: "add", topic, title: `${prefix} ${i}`, body: `${prefix}가 기록한 ${i}번째 교훈이다.` });
