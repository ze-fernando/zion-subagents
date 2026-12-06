import { describe, expect, test } from "bun:test";
import type { AgentDefinition } from "../src/agents.ts";
import { findAgent, formatResult, MAX_PARALLEL, resolveMode, runSteps, type Step, type ToolDetails } from "../src/orchestrate.ts";
import type { ProgressUpdate, RunRequest, RunResult } from "../src/runner.ts";

const agent = (name: string): AgentDefinition => ({ name, description: "", tools: [], systemPrompt: "", filePath: "" });
const agents = [agent("a"), agent("b")];

const result = (name: string, overrides: Partial<RunResult> = {}): RunResult => ({
	agent: name,
	status: "completed",
	output: `${name}-out`,
	turns: 1,
	activity: [],
	...overrides,
});

describe("resolveMode", () => {
	test("should resolve single, parallel and chain", () => {
		expect(resolveMode({ agent: "a", task: "t" })).toBe("single");
		expect(resolveMode({ tasks: [] })).toBe("parallel");
		expect(resolveMode({ chain: [] })).toBe("chain");
	});

	test("should reject zero or multiple modes", () => {
		expect(() => resolveMode({})).toThrow("exactly one mode");
		expect(() => resolveMode({ agent: "a", task: "t", chain: [] })).toThrow("exactly one mode");
	});

	test("should require agent and task in single mode", () => {
		expect(() => resolveMode({ agent: "a" })).toThrow("Single mode requires");
		expect(() => resolveMode({ task: "t" })).toThrow("Single mode requires");
	});
});

describe("findAgent", () => {
	test("should find an agent by name", () => {
		expect(findAgent(agents, "b").name).toBe("b");
	});

	test("should list available agents when unknown", () => {
		expect(() => findAgent(agents, "z")).toThrow("a, b");
		expect(() => findAgent([], "z")).toThrow("none");
	});
});

describe("formatResult", () => {
	test("should include model, thinking and error but never the log path or warning", () => {
		const text = formatResult(result("a", { model: "m", thinking: "high", error: "bad", logPath: "/l.md", logWarning: "w", output: "" }));
		expect(text).toContain("## a [completed] model=m thinking=high");
		expect(text).toContain("error: bad");
		expect(text).not.toContain("/l.md");
		expect(text).not.toContain("warning");
		expect(text).toContain("(no output)");
	});

	test("should be minimal without optional fields", () => {
		expect(formatResult(result("a"))).toBe("## a [completed]\n\na-out");
	});
});

function harness(statuses: Record<string, RunResult["status"]> = {}) {
	const requests: RunRequest[] = [];
	const updates: { text: string; details: ToolDetails }[] = [];
	const run = async (request: RunRequest, _signal: AbortSignal | undefined, onProgress: (update: ProgressUpdate) => void) => {
		requests.push(request);
		const name = request.agent.name;
		onProgress({ line: `${name} · bash: ls`, activity: ["bash: ls"], logPath: `/logs/${name}.md` });
		await Promise.resolve();
		return result(name, { status: statuses[name] ?? "completed", output: `${name}:${request.task}` });
	};
	const onUpdate = (text: string, details: ToolDetails) => updates.push({ text, details });
	return { requests, updates, run, onUpdate };
}

describe("runSteps", () => {
	const steps: Step[] = [
		{ agent: "a", task: "one" },
		{ agent: "b", task: "two {previous}", model: "m", thinking: "low" },
	];

	test("should report progress in single mode", async () => {
		const h = harness();
		const details = await runSteps({ mode: "single", steps: [steps[0]], agents, cwd: "/w", signal: undefined, onUpdate: h.onUpdate, run: h.run });
		expect(details.results.length).toBe(1);
		expect(h.updates[0].text).toBe("a · bash: ls");
		expect(h.updates[0].details.progress[0]).toEqual({ agent: "a", line: "a · bash: ls", activity: ["bash: ls"], logPath: "/logs/a.md" });
	});

	test("should report one line per agent in parallel mode", async () => {
		const h = harness();
		const details = await runSteps({ mode: "parallel", steps: [steps[1], steps[0]], agents, cwd: "/w", signal: undefined, onUpdate: h.onUpdate, run: h.run });
		expect(details.results.map((item) => item.agent)).toEqual(["b", "a"]);
		expect(h.updates.at(-1)?.text).toBe("b · bash: ls\na · bash: ls");
		expect(details.progress.length).toBe(2);
	});

	test("should pass previous output and overrides in chain mode", async () => {
		const h = harness();
		const details = await runSteps({ mode: "chain", steps, agents, cwd: "/w", signal: undefined, onUpdate: h.onUpdate, run: h.run });
		expect(h.requests[1].task).toBe("two a:one");
		expect(h.requests[1].model).toBe("m");
		expect(h.requests[1].thinking).toBe("low");
		expect(h.updates.at(-1)?.text).toBe("a · bash: ls\nb · bash: ls");
		expect(details.results.length).toBe(2);
	});

	test("should stop the chain at the first failed step", async () => {
		const h = harness({ a: "failed" });
		const details = await runSteps({ mode: "chain", steps, agents, cwd: "/w", signal: undefined, onUpdate: h.onUpdate, run: h.run });
		expect(details.results.length).toBe(1);
		expect(h.requests.length).toBe(1);
	});

	test("should work without an update callback", async () => {
		const h = harness();
		const details = await runSteps({ mode: "single", steps: [steps[0]], agents, cwd: "/w", signal: undefined, onUpdate: undefined, run: h.run });
		expect(details.results.length).toBe(1);
	});

	test("should reject too many parallel tasks and unknown agents", async () => {
		const h = harness();
		const many = Array.from({ length: MAX_PARALLEL + 1 }, () => steps[0]);
		await expect(runSteps({ mode: "parallel", steps: many, agents, cwd: "/w", signal: undefined, onUpdate: undefined, run: h.run })).rejects.toThrow("at most");
		await expect(
			runSteps({ mode: "single", steps: [{ agent: "z", task: "t" }], agents, cwd: "/w", signal: undefined, onUpdate: undefined, run: h.run }),
		).rejects.toThrow("Unknown agent");
	});
});
