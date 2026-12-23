import type { AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext, ToolCallEventResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { useOmp } from "./host.ts";
import autolearn from "./index.ts";

/** Recognize only literal lesson commands, without asking a shell to parse or expand them. */
export function onlyLessonCommands(command: string): boolean {
	if (command.includes("\0")) return false;
	const name = /(?:lesson_search|lesson_record)(?=$|[ \t\n;]|&&)/y;
	const spaces = /[ \t]*/y;
	const whitespace = /[ \t\n]*/y;
	const word = /(?:'[^']*'|"(?:\\[^\r\n]|[^"\\$`])*"|\\[^\r\n]|[^ \t\r\n'"\\$`|><&();#*?[\]{}~!])+/y;
	const heredoc = /<<[ \t]*(?:'([^'\r\n]+)'|"([^"\\$`\r\n]+)")[ \t]*\n/y;
	let i = 0;
	for (;;) {
		whitespace.lastIndex = i;
		whitespace.test(command);
		name.lastIndex = whitespace.lastIndex;
		if (!name.test(command)) return false;
		i = name.lastIndex;
		for (;;) {
			spaces.lastIndex = i;
			spaces.test(command);
			const next = spaces.lastIndex;
			if (next === command.length) return true;
			const c = command[next];
			if (c === ";" || c === "\n" || command.startsWith("&&", next)) {
				const and = c === "&";
				i = next + (and ? 2 : 1);
				whitespace.lastIndex = i;
				whitespace.test(command);
				if (whitespace.lastIndex === command.length) return !and;
				break;
			}
			if (next === i) return false;
			if (c === "<") {
				heredoc.lastIndex = next;
				const match = heredoc.exec(command);
				const delimiter = match?.[1] ?? match?.[2];
				if (!delimiter) return false;
				let start = heredoc.lastIndex;
				for (;;) {
					const newline = command.indexOf("\n", start);
					const end = newline === -1 ? command.length : newline;
					if (end - start === delimiter.length && command.startsWith(delimiter, start)) {
						i = end;
						break;
					}
					if (newline === -1) return false;
					start = newline + 1;
				}
				continue;
			}
			word.lastIndex = next;
			if (!word.test(command)) return false;
			i = word.lastIndex;
		}
	}
}

type OmpEvents = {
	before_agent_start: { systemPrompt: string[] };
	agent_end: { messages: readonly { role: string; stopReason?: string }[] };
	tool_call: { toolName: string; input: { command?: unknown } };
};

type OmpAPI = Pick<ExtensionAPI, "events" | "getActiveTools" | "setActiveTools" | "registerCommand" | "sendMessage"> & {
	on<K extends string>(event: K, handler: (event: K extends keyof OmpEvents ? OmpEvents[K] : unknown, ctx: ExtensionContext) => unknown): void;
	registerTool(tool: ToolDefinition & { approval: "read" | "write" }): void;
};

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

export default function (omp: OmpAPI) {
	useOmp();
	let section: string | undefined;
	let stopSeen = false;
	const beforeSettle: Handler[] = [];
	const settled: Handler[] = [];
	const settle = async (ctx: ExtensionContext, aborted: boolean) => {
		for (const handler of settled) await handler({ type: "agent_settled", aborted }, ctx);
	};

	const adapted = {
		events: omp.events,
		getActiveTools: omp.getActiveTools.bind(omp),
		setActiveTools: omp.setActiveTools.bind(omp),
		registerCommand: omp.registerCommand.bind(omp),
		sendMessage: omp.sendMessage.bind(omp),
		registerTool(tool: ToolDefinition) {
			omp.registerTool({ ...tool, approval: tool.name === "lesson_search" ? "read" : "write" });
		},
		on(name: string, handler: Handler) {
			if (name === "agent_before_settle") beforeSettle.push(handler);
			else if (name === "agent_settled") settled.push(handler);
			else if (name === "before_agent_start") {
				omp.on(name, async (event, ctx) => {
					const sections = { autolearn: section };
					await handler({ ...event, systemPromptOptions: { sections } }, ctx);
					section = sections.autolearn;
					if (section) return { systemPrompt: [...event.systemPrompt, section] };
				});
			} else if (name === "session_start") {
				const start = (_event: unknown, ctx: ExtensionContext) => {
					section = undefined;
					stopSeen = false;
					return handler({ type: "session_start" }, ctx);
				};
				for (const event of ["session_start", "session_switch", "session_branch"]) omp.on(event, start);
			} else if (name === "tool_call") {
				omp.on(name, async (event, ctx) => {
					const result = (await handler(event, ctx)) as ToolCallEventResult | undefined;
					if (result?.block && event.toolName === "bash" && typeof event.input.command === "string" && onlyLessonCommands(event.input.command)) return;
					return result;
				});
			} else omp.on(name, handler);
		},
	};
	autolearn(adapted as unknown as ExtensionAPI, { omp: true });

	const invalidate = () => { section = undefined; };
	omp.on("session_clear", invalidate);
	omp.on("session_compact", invalidate);
	omp.on("session_stop", async (_event, ctx) => {
		stopSeen = true;
		const event = { type: "agent_before_settle", entries: [] as NonNullable<AgentBeforeSettleEventResult["entries"]>, outcome: "completed", continue: false };
		for (const handler of beforeSettle) {
			const result = (await handler(event, ctx)) as AgentBeforeSettleEventResult | undefined;
			if (result?.entries) event.entries = result.entries;
			if (result?.continue) event.continue = true;
		}
		const last = event.entries.at(-1);
		if (event.continue && last?.type === "custom_message" && typeof last.content === "string") {
			return { continue: true, additionalContext: last.content };
		}
		await settle(ctx, false);
	});
	omp.on("agent_end", async (event, ctx) => {
		const hadStop = stopSeen;
		stopSeen = false;
		if (hadStop) return;
		const reason = event.messages.findLast((message) => message.role === "assistant")?.stopReason;
		if (reason === "aborted" || reason === "error") await settle(ctx, true);
	});
}
