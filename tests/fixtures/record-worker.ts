// Child process for the cross-process write tests.
// Usage: bun tests/fixtures/record-worker.ts <vaultPath> <dir> <topic> <prefix> <count> [mode] [toTopic]
// Modes: add (default; force, so the duplicate check does not reject the similar texts), churn
// (add, replace, delete the even ones), move (add, then move to <toTopic>), similar (add without force).
import { recordLesson } from "../../lessons.ts";

const [vaultPath, dir, topic, prefix, count, mode = "add", toTopic] = process.argv.slice(2);
const env = { vaultPath, dir, project: "race", host: prefix };
const description = "Race topic";
for (let i = 0; i < Number(count); i++) {
	const title = `${prefix} ${i}`;
	const body = `${prefix}가 기록한 ${i}번째 교훈이다.`;
	if (mode === "similar") {
		// The same text under a title of its own: the second process must see the first one's lesson.
		await recordLesson(env, { action: "add", topic, title: `Shared ${prefix}`, body: "동시에 같은 교훈을 기록하는 두 프로세스 중 하나만 성공해야 한다.", description });
		continue;
	}
	await recordLesson(env, { action: "add", topic, title, body, description, force: true });
	if (mode === "churn") {
		await recordLesson(env, { action: "replace", topic, title, body: `${body} 고친 본문` });
		if (i % 2 === 0) await recordLesson(env, { action: "delete", topic, title });
	} else if (mode === "move") {
		await recordLesson(env, { action: "move", topic, title, toTopic });
	}
}
