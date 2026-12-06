import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { AgentDefinition } from "../src/agents.ts";
import type { ProgressEntry } from "../src/progress.ts";
import type { RunLog } from "../src/run-log.ts";
import { type ProgressUpdate, type RunnerDependencies, runAgent } from "../src/runner.ts";

const agent = (overrides: Partial<AgentDefinition> = {}): AgentDefinition => ({
	name: "zion-coder",
	description: "",
	tools: ["read", "bash"],
	model: "p/default",
	thinking: "low",
	systemPrompt: "be good",
	filePath: "",
	...overrides,
});

interface FakeScript {
	stdout?: string[];
	stderr?: string;
	code?: number;
	error?: Error;
	hang?: boolean;
}

function fakeLog(options: { warnings?: string[]; path?: string } = {}) {
	const entries: ProgressEntry[] = [];
	const finished: { status: string; durationMs: number; error?: string }[] = [];
	const warnings = [...(options.warnings ?? [])];
	const log: RunLog = {
		path: "path" in options ? options.path : "/logs/run.md",
		write: (entry) => entries.push(entry),
		finish: (status, durationMs, error) => finished.push({ status, durationMs, error }),
		takeWarning: () => warnings.shift(),
	};
	return { log, entries, finished };
}

function setup(script: FakeScript, logOptions: { warnings?: string[]; path?: string } = {}) {
	const fake = fakeLog(logOptions);
	const calls: { command: string; args: string[] }[] = [];
	const kills: string[] = [];
	let clock = 1000;
	const dependencies: RunnerDependencies = {
		spawn: ((command: string, args: string[]) => {
			calls.push({ command, args });
			const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; exitCode: number | null; kill: (signal: string) => void };
			child.stdout = new EventEmitter();
			child.stderr = new EventEmitter();
			child.exitCode = null;
			child.kill = (signal) => {
				kills.push(signal);
				child.exitCode = 1;
				child.emit("close", null);
			};
			queueMicrotask(() => {
				if (script.error) return child.emit("error", script.error);
				if (script.stderr) child.stderr.emit("data", Buffer.from(script.stderr));
				for (const chunk of script.stdout ?? []) child.stdout.emit("data", Buffer.from(chunk));
				if (!script.hang) child.emit("close", script.code ?? 0);
			});
			return child;
		}) as unknown as RunnerDependencies["spawn"],
		createLog: () => fake.log,
		now: () => (clock += 500),
	};
	return { dependencies, fake, calls, kills };
}

const line = (event: object) => `${JSON.stringify(event)}\n`;
const assistant = (content: unknown, extra: object = {}) => line({ type: "message_end", message: { role: "assistant", content, model: "p/actual", ...extra } });
const request = (overrides: object = {}) => ({ agent: agent(), task: "do it", cwd: process.cwd(), ...overrides });

describe("runAgent", () => {
	test("should stream progress, write the log and return the final answer", async () => {
		const { dependencies, fake, calls } = setup({
			stdout: [
				line({ type: "turn_start" }),
				line({ type: "tool_execution_start", toolName: "bash", args: { command: "rtk git status" } }),
				"not json\n",
				"\n",
				line({ type: "tool_execution_end", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "clean" }] } }),
				line({ type: "unknown_event" }),
				assistant([{ type: "text", text: "all done" }], { stopReason: "stop" }),
			],
		});
		const updates: ProgressUpdate[] = [];
		const result = await runAgent(request({ model: "p/override", thinking: "high" }), undefined, (update) => updates.push(update), dependencies);
		expect(result.status).toBe("completed");
		expect(result.output).toBe("all done");
		expect(result.turns).toBe(1);
		expect(result.logPath).toBe("/logs/run.md");
		expect(result.model).toBe("p/override");
		expect(result.activity).toEqual(["turn 1", "bash: rtk git status", "bash done", "all done"]);
		expect(updates.map((update) => update.line)).toEqual([
			"zion-coder · log: /logs/run.md",
			"zion-coder · turn 1",
			"zion-coder · bash: rtk git status",
			"zion-coder · bash done",
			"zion-coder · all done",
		]);
		expect(fake.entries.length).toBe(4);
		expect(fake.finished).toEqual([{ status: "completed", durationMs: 500, error: undefined }]);
		expect(calls[0].args).toContain("--model");
		expect(calls[0].args).toContain("p/override");
		expect(calls[0].args).toContain("--tools");
		expect(calls[0].args).toContain("--append-system-prompt");
	});

	test("should fill the model from the stream and skip optional arguments", async () => {
		const { dependencies, calls } = setup({ stdout: [assistant("hi")] });
		const result = await runAgent(request({ agent: agent({ model: undefined, thinking: undefined, tools: [], systemPrompt: "" }) }), undefined, () => {}, dependencies);
		expect(result.model).toBe("p/actual");
		expect(calls[0].args).not.toContain("--tools");
		expect(calls[0].args).not.toContain("--model");
		expect(calls[0].args).not.toContain("--append-system-prompt");
	});

	test("should survive an onProgress callback that throws", async () => {
		const { dependencies } = setup({ stdout: [assistant("x"), assistant("final")] });
		const result = await runAgent(
			request(),
			undefined,
			() => {
				throw new Error("ui broke");
			},
			dependencies,
		);
		expect(result.status).toBe("completed");
		expect(result.output).toBe("final");
		expect(result.turns).toBe(2);
	});

	test("should handle a final line without trailing newline and empty assistant text", async () => {
		const { dependencies } = setup({ stdout: [assistant(""), assistant("tail").trimEnd()] });
		const result = await runAgent(request(), undefined, () => {}, dependencies);
		expect(result.output).toBe("tail");
		expect(result.turns).toBe(2);
	});

	test("should report log warnings in progress and the result", async () => {
		const { dependencies } = setup({ stdout: [assistant("x")] }, { warnings: ["log disabled: nope"], path: undefined });
		const updates: ProgressUpdate[] = [];
		const result = await runAgent(request(), undefined, (update) => updates.push(update), dependencies);
		expect(result.status).toBe("completed");
		expect(result.logWarning).toBe("log disabled: nope");
		expect(result.logPath).toBeUndefined();
		expect(updates[0].line).toBe("zion-coder · log disabled: nope");
		expect(result.activity).toContain("log disabled: nope");
	});

	test("should flag a warning raised while writing entries", async () => {
		const { dependencies, fake } = setup({ stdout: [assistant("x")] });
		const original = fake.log.write;
		fake.log.write = (entry) => {
			original(entry);
			fake.log.takeWarning = () => "log disabled: late";
		};
		const result = await runAgent(request(), undefined, () => {}, dependencies);
		expect(result.logWarning).toBe("log disabled: late");
	});

	test("should fail with stderr when the process exits non-zero", async () => {
		const { dependencies, fake } = setup({ stderr: "kaboom\n", code: 2 });
		const result = await runAgent(request(), undefined, () => {}, dependencies);
		expect(result.status).toBe("failed");
		expect(result.error).toBe("kaboom");
		expect(fake.finished[0].status).toBe("failed");
		expect(fake.finished[0].error).toBe("kaboom");
	});

	test("should fail with the exit code when stderr is empty", async () => {
		const { dependencies } = setup({ code: 3 });
		const result = await runAgent(request(), undefined, () => {}, dependencies);
		expect(result.error).toBe("exit code 3");
	});

	test("should fail with the stream error message", async () => {
		const { dependencies } = setup({ stdout: [assistant("x", { stopReason: "error", errorMessage: "provider down" })] });
		const result = await runAgent(request(), undefined, () => {}, dependencies);
		expect(result.status).toBe("failed");
		expect(result.error).toBe("provider down");
	});

	test("should fail when spawning fails", async () => {
		const { dependencies } = setup({ error: new Error("ENOENT") });
		const result = await runAgent(request(), undefined, () => {}, dependencies);
		expect(result.status).toBe("failed");
		expect(result.error).toBe("spawn failed: ENOENT");
	});

	test("should abort when the stream reports an aborted stop reason", async () => {
		const { dependencies } = setup({ stdout: [assistant("x", { stopReason: "aborted" })] });
		const result = await runAgent(request(), undefined, () => {}, dependencies);
		expect(result.status).toBe("aborted");
		expect(result.error).toBe("aborted");
	});

	test("should not start when the signal is already aborted", async () => {
		const { dependencies, calls } = setup({});
		const controller = new AbortController();
		controller.abort();
		const result = await runAgent(request(), controller.signal, () => {}, dependencies);
		expect(result.status).toBe("aborted");
		expect(result.error).toBe("aborted before start");
		expect(calls.length).toBe(0);
	});

	test("should kill the child when aborted while running", async () => {
		const { dependencies, kills } = setup({ hang: true });
		const controller = new AbortController();
		const pending = runAgent(request(), controller.signal, () => {}, dependencies);
		await new Promise((resolve) => setTimeout(resolve, 5));
		controller.abort();
		const result = await pending;
		expect(result.status).toBe("aborted");
		expect(kills).toEqual(["SIGTERM"]);
	});

	test("should use real defaults when no dependencies are given", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await runAgent(request(), controller.signal, () => {});
		expect(result.status).toBe("aborted");
	});

	test("should fall back to the pi binary when running from a virtual script under a runtime", async () => {
		const { dependencies, calls } = setup({ stdout: [assistant("x")] });
		const argv = process.argv[1];
		process.argv[1] = "/$bunfs/root/pi";
		try {
			await runAgent(request(), undefined, () => {}, dependencies);
		} finally {
			process.argv[1] = argv;
		}
		expect(calls[0].command).toBe("pi");
	});

	test("should reuse the executable when it is not node or bun", async () => {
		const { dependencies, calls } = setup({ stdout: [assistant("x")] });
		const argv = process.argv[1];
		const execPath = process.execPath;
		process.argv[1] = "/$bunfs/root/pi";
		process.execPath = "/opt/pi/pi-bin";
		try {
			await runAgent(request(), undefined, () => {}, dependencies);
		} finally {
			process.argv[1] = argv;
			process.execPath = execPath;
		}
		expect(calls[0].command).toBe("/opt/pi/pi-bin");
		expect(calls[0].args[0]).toBe("--mode");
	});

	test("should escalate to SIGKILL when the child ignores SIGTERM", async () => {
		const { dependencies, kills } = setup({ hang: true });
		const originalSetTimeout = globalThis.setTimeout;
		let pendingKill: (() => void) | undefined;
		globalThis.setTimeout = ((callback: () => void, delay?: number) => {
			if (delay !== 5000) return originalSetTimeout(callback, delay);
			pendingKill = callback;
			return { unref() {} };
		}) as unknown as typeof setTimeout;
		try {
			const controller = new AbortController();
			const pending = runAgent(request(), controller.signal, () => {}, dependencies);
			await new Promise((resolve) => originalSetTimeout(resolve, 5));
			controller.abort();
			await pending;
			pendingKill?.();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
		}
		expect(kills).toEqual(["SIGTERM"]);
	});
});
