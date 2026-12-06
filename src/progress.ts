export const MAX_ARGUMENT_LENGTH = 80;
export const MAX_TEXT_LENGTH = 120;
export const MAX_DETAIL_LENGTH = 2000;
export const MAX_ACTIVITY = 50;

const ARGUMENT_KEYS = ["command", "path", "file_path", "pattern", "query", "url"];

export interface ContentBlock {
	type: string;
	text?: string;
}

export interface StreamEvent {
	type?: string;
	toolName?: string;
	args?: unknown;
	isError?: boolean;
	result?: { content?: ContentBlock[] | string };
	message?: {
		role?: string;
		content?: ContentBlock[] | string;
		stopReason?: string;
		errorMessage?: string;
		model?: string;
	};
}

export interface ProgressEntry {
	kind: "turn" | "tool_start" | "tool_end" | "text";
	line: string;
	detail?: string;
}

export function textOf(content: ContentBlock[] | string | undefined): string {
	if (typeof content === "string") return content;
	if (!content) return "";
	return content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

export function summarize(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function summarizeArguments(args: unknown): string {
	if (typeof args !== "object" || args === null) return "";
	const record = args as Record<string, unknown>;
	const key = ARGUMENT_KEYS.find((candidate) => typeof record[candidate] === "string");
	return key === undefined ? "" : summarize(record[key] as string, MAX_ARGUMENT_LENGTH);
}

export function parseEvent(event: StreamEvent, turn: number): ProgressEntry | undefined {
	if (event.type === "turn_start") return { kind: "turn", line: `turn ${turn}` };
	if (event.type === "tool_execution_start") {
		const name = event.toolName ?? "tool";
		const summary = summarizeArguments(event.args);
		return { kind: "tool_start", line: summary ? `${name}: ${summary}` : name };
	}
	if (event.type === "tool_execution_end") {
		const name = event.toolName ?? "tool";
		const output = clip(textOf(event.result?.content), MAX_DETAIL_LENGTH);
		return { kind: "tool_end", line: `${name} ${event.isError ? "failed" : "done"}`, detail: output || undefined };
	}
	if (event.type === "message_end" && event.message?.role === "assistant") {
		const text = textOf(event.message.content);
		if (!text) return undefined;
		return { kind: "text", line: summarize(text, MAX_TEXT_LENGTH), detail: clip(text, MAX_DETAIL_LENGTH) };
	}
	return undefined;
}

export function pushLimited(items: string[], item: string): void {
	items.push(item);
	if (items.length > MAX_ACTIVITY) items.splice(0, items.length - MAX_ACTIVITY);
}
