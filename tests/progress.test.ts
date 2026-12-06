import { describe, expect, test } from "bun:test";
import { clip, MAX_ACTIVITY, parseEvent, pushLimited, summarize, summarizeArguments, textOf } from "../src/progress.ts";

describe("textOf", () => {
	test("should return strings as they are", () => {
		expect(textOf("hello")).toBe("hello");
	});

	test("should return empty text when content is missing", () => {
		expect(textOf(undefined)).toBe("");
	});

	test("should join only text blocks", () => {
		expect(textOf([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("a\nb");
	});
});

describe("summarize and clip", () => {
	test("should collapse whitespace and keep short text", () => {
		expect(summarize("  a \n b  ", 10)).toBe("a b");
	});

	test("should truncate long text with an ellipsis within the limit", () => {
		const result = summarize("x".repeat(100), 80);
		expect(result.length).toBe(80);
		expect(result.endsWith("…")).toBe(true);
	});

	test("should clip only when above the limit", () => {
		expect(clip("abc", 3)).toBe("abc");
		expect(clip("abcd", 3)).toBe("abc…");
	});
});

describe("summarizeArguments", () => {
	test("should return empty text for non-object arguments", () => {
		expect(summarizeArguments(undefined)).toBe("");
		expect(summarizeArguments(null)).toBe("");
		expect(summarizeArguments("x")).toBe("");
	});

	test("should prefer the command and truncate it to 80 characters", () => {
		expect(summarizeArguments({ path: "/a", command: "rtk git status" })).toBe("rtk git status");
		expect(summarizeArguments({ command: "y".repeat(200) }).length).toBe(80);
	});

	test("should use the path when there is no command", () => {
		expect(summarizeArguments({ path: "/a/b.ts", limit: 3 })).toBe("/a/b.ts");
	});

	test("should return empty text when no known key holds a string", () => {
		expect(summarizeArguments({ limit: 3, command: 4 })).toBe("");
	});
});

describe("parseEvent", () => {
	test("should describe turn start", () => {
		expect(parseEvent({ type: "turn_start" }, 2)).toEqual({ kind: "turn", line: "turn 2" });
	});

	test("should describe tool start with summarized arguments", () => {
		expect(parseEvent({ type: "tool_execution_start", toolName: "bash", args: { command: "rtk git status" } }, 1)).toEqual({
			kind: "tool_start",
			line: "bash: rtk git status",
		});
	});

	test("should describe tool start without arguments or name", () => {
		expect(parseEvent({ type: "tool_execution_start" }, 1)).toEqual({ kind: "tool_start", line: "tool" });
	});

	test("should describe tool end with truncated output", () => {
		const entry = parseEvent(
			{ type: "tool_execution_end", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "o".repeat(3000) }] } },
			1,
		);
		expect(entry?.line).toBe("bash done");
		expect(entry?.detail?.length).toBe(2001);
	});

	test("should describe failed tool end without output or name", () => {
		expect(parseEvent({ type: "tool_execution_end", isError: true }, 1)).toEqual({ kind: "tool_end", line: "tool failed", detail: undefined });
	});

	test("should summarize assistant text", () => {
		const entry = parseEvent({ type: "message_end", message: { role: "assistant", content: "done\nwith lines" } }, 1);
		expect(entry).toEqual({ kind: "text", line: "done with lines", detail: "done\nwith lines" });
	});

	test("should ignore assistant messages without text", () => {
		expect(parseEvent({ type: "message_end", message: { role: "assistant", content: [] } }, 1)).toBeUndefined();
	});

	test("should ignore messages from other roles", () => {
		expect(parseEvent({ type: "message_end", message: { role: "user", content: "x" } }, 1)).toBeUndefined();
		expect(parseEvent({ type: "message_end" }, 1)).toBeUndefined();
	});

	test("should ignore unknown events", () => {
		expect(parseEvent({ type: "agent_settled" }, 1)).toBeUndefined();
		expect(parseEvent({}, 1)).toBeUndefined();
	});
});

describe("pushLimited", () => {
	test("should keep only the latest entries", () => {
		const items: string[] = [];
		for (let index = 0; index < MAX_ACTIVITY + 5; index++) pushLimited(items, String(index));
		expect(items.length).toBe(MAX_ACTIVITY);
		expect(items[0]).toBe("5");
		expect(items.at(-1)).toBe(String(MAX_ACTIVITY + 4));
	});
});
