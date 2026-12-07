import { describe, expect, test } from "bun:test";
import { clip, redact, REDACTED, MAX_ACTIVITY, parseEvent, pushLimited, summarize, summarizeArguments, textOf } from "../src/progress.ts";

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

describe("redact", () => {
	const cases: [string, string, string][] = [
		["authorization header", "Authorization: Basic abc123 extra", "abc123"],
		["bearer token", "curl -H 'x: Bearer abc.def-123'", "abc.def-123"],
		["token assignment", "token=supersecretvalue&x=1", "supersecretvalue"],
		["api_key assignment", "API_KEY=abcdef123", "abcdef123"],
		["password assignment", "password: hunter2", "hunter2"],
		["quoted secret", 'secret="a b c"', "a b c"],
		["json token", '{"access_token": "zzz999"}', "zzz999"],
		["openai key", "key sk-abcdefghijklmnopqrstuvwx", "sk-abcdefghijklmnopqrstuvwx"],
		["anthropic key", "sk-ant-api03-abcdefghijklmnop", "sk-ant-api03-abcdefghijklmnop"],
		["github ghp", "ghp_abcdefghijklmnopqrstuvwxyz", "ghp_abcdefghijklmnopqrstuvwxyz"],
		["github gho", "gho_abcdefghijklmnopqrstuvwxyz", "gho_abcdefghijklmnopqrstuvwxyz"],
		["github pat", "github_pat_abcdefghijklmnopqrstuv_wx", "github_pat_abcdefghijklmnopqrstuv_wx"],
		["slack bot", "xoxb-1234567890-abcdef", "xoxb-1234567890-abcdef"],
		["slack user", "xoxp-1234567890-abcdef", "xoxp-1234567890-abcdef"],
		["aws key", "id AKIAABCDEFGHIJKLMNOP end", "AKIAABCDEFGHIJKLMNOP"],
		["jwt", "t eyJhbGciOi.eyJzdWIiOjE.sig_nature-1 x", "eyJhbGciOi.eyJzdWIiOjE.sig_nature-1"],
		["pem block", "a -----BEGIN RSA PRIVATE KEY-----\nMIIB\nxyz\n-----END RSA PRIVATE KEY----- b", "MIIB"],
		["groq key", "k gsk_abcdefghijklmnopqrstuvwx1", "gsk_abcdefghijklmnopqrstuvwx1"],
		["google key", "k AIzaSyA1234567890abcdefghijklmnopqrstuv", "AIzaSyA1234567890abcdefghijklmnopqrstuv"],
		["github ghs", "ghs_abcdefghijklmnopqrstuvwxyz", "ghs_abcdefghijklmnopqrstuvwxyz"],
		["github ghu", "ghu_abcdefghijklmnopqrstuvwxyz", "ghu_abcdefghijklmnopqrstuvwxyz"],
		["github ghr", "ghr_abcdefghijklmnopqrstuvwxyz", "ghr_abcdefghijklmnopqrstuvwxyz"],
		["gitlab pat", "glpat-abcdefghijklmnopqrst", "glpat-abcdefghijklmnopqrst"],
		["npm token", "npm_abcdefghijklmnopqrstuvwxyz0123456789", "npm_abcdefghijklmnopqrstuvwxyz0123456789"],
		["url credentials", "git clone https://user:s3cretpw@example.com/repo.git", "s3cretpw"],
		["private_key assignment", "private_key=fixturevalue", "fixturevalue"],
		["password flag", "cli --password fixturevalue run", "fixturevalue"],
		["token flag", "cli --token fixturevalue", "fixturevalue"],
		["api-key flag quoted", 'cli --api-key "fixture value"', "fixture value"],
		["bare token word", "TOKEN abcd1234efgh", "abcd1234efgh"],
		["bare prefixed token word", "GITHUB_TOKEN abcd1234efgh", "abcd1234efgh"],
		["bearer without separator", "Bearer fixturevalue123", "fixturevalue123"],
		["unterminated pem", "-----BEGIN PRIVATE KEY-----\nMIIBtail", "MIIBtail"],
	];
	for (const [name, input, secret] of cases) {
		test(`should redact ${name}`, () => {
			const output = redact(input);
			expect(output).not.toContain(secret);
			expect(output).toContain(REDACTED);
		});
	}

	test("should keep harmless text", () => {
		expect(redact("ls -la /tmp")).toBe("ls -la /tmp");
	});

	test("should keep common text near secret words", () => {
		for (const text of ["the token is required", "TOKEN REQUIRED here", "--token --verbose", "see https://example.com/a@b", "use https://host:8080/path"]) {
			expect(redact(text)).toBe(text);
		}
	});

	test("should keep url scheme and host when redacting credentials", () => {
		expect(redact("https://user:pw@example.com/x")).toBe(`https://${REDACTED}@example.com/x`);
	});

	test("should redact in parsed events", () => {
		const start = parseEvent({ type: "tool_execution_start", toolName: "bash", args: { command: "curl -H 'Authorization: Bearer abc'" } }, 1);
		expect(start?.line).not.toContain("abc");
		const end = parseEvent({ type: "tool_execution_end", toolName: "bash", result: { content: "password=zzz" } }, 1);
		expect(end?.detail).not.toContain("zzz");
		const text = parseEvent({ type: "message_end", message: { role: "assistant", content: "sk-abcdefghijklmnopqrstuvwx" } }, 1);
		expect(text?.line).toBe(REDACTED);
	});
});
