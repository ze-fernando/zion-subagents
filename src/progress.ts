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

export const REDACTED = "[redigido]";

const SECRET_PATTERNS: [RegExp, string][] = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
	[/\bauthorization\s*[:=][^\r\n]*/gi, `Authorization: ${REDACTED}`],
	[/\bbearer\s+[\w.~+/=-]+/gi, `Bearer ${REDACTED}`],
	[/\b(\w*(?:token|api[_-]?key|password|secret|private[_-]?key)\w*)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&"',;]+)/gi, `$1$2${REDACTED}`],
	[/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
	[/(--(?:password|passwd|token|api[_-]?key|secret|access[_-]?token)\s+)(?!-)("[^"]*"|'[^']*'|\S+)/gi, `$1${REDACTED}`],
	[/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY)\s+)(?=[\w.~+/=-]*\d)[\w.~+/=-]{8,}/g, `$1${REDACTED}`],
	[/\bgsk_[A-Za-z0-9]{20,}/g, REDACTED],
	[/\bAIza[0-9A-Za-z_-]{35}/g, REDACTED],
	[/\bglpat-[A-Za-z0-9_-]{20,}/g, REDACTED],
	[/\bnpm_[A-Za-z0-9]{20,}/g, REDACTED],
	[/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
	[/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, REDACTED],
	[/\bxox[bp]-[A-Za-z0-9-]{10,}/g, REDACTED],
	[/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
	[/\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]*/g, REDACTED],
];

export function redact(text: string): string {
	return SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);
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
		const summary = redact(summarizeArguments(event.args));
		return { kind: "tool_start", line: summary ? `${name}: ${summary}` : name };
	}
	if (event.type === "tool_execution_end") {
		const name = event.toolName ?? "tool";
		const output = clip(redact(textOf(event.result?.content)), MAX_DETAIL_LENGTH);
		return { kind: "tool_end", line: `${name} ${event.isError ? "failed" : "done"}`, detail: output || undefined };
	}
	if (event.type === "message_end" && event.message?.role === "assistant") {
		const text = redact(textOf(event.message.content));
		if (!text) return undefined;
		return { kind: "text", line: summarize(text, MAX_TEXT_LENGTH), detail: clip(text, MAX_DETAIL_LENGTH) };
	}
	return undefined;
}

export function pushLimited(items: string[], item: string): void {
	items.push(item);
	if (items.length > MAX_ACTIVITY) items.splice(0, items.length - MAX_ACTIVITY);
}
