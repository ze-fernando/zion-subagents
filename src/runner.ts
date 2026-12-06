import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentDefinition, ThinkingLevel } from "./agents.ts";
import { parseEvent, type ProgressEntry, pushLimited, type StreamEvent, textOf } from "./progress.ts";
import { createRunLog, type RunLog } from "./run-log.ts";

export const CHILD_MARKER = "ZION_SUBAGENT_DEPTH";

export interface RunRequest {
	agent: AgentDefinition;
	task: string;
	cwd: string;
	model?: string;
	thinking?: ThinkingLevel;
}

export interface RunResult {
	agent: string;
	model?: string;
	thinking?: ThinkingLevel;
	status: "completed" | "failed" | "aborted";
	output: string;
	error?: string;
	turns: number;
	activity: string[];
	logPath?: string;
	logWarning?: string;
}

export interface ProgressUpdate {
	line: string;
	activity: string[];
	logPath?: string;
}

export interface RunnerDependencies {
	spawn: typeof spawn;
	createLog: (meta: { agent: string; model?: string; cwd: string; task: string }) => RunLog;
	now: () => number;
}

const defaultDependencies: RunnerDependencies = { spawn, createLog: createRunLog, now: Date.now };

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const isVirtual = script !== undefined && (script.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(script));
	if (script && !isVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	const runtime = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(runtime)) return { command: process.execPath, args };
	return { command: "pi", args };
}

function writePromptFile(agent: AgentDefinition): { directory: string; file: string } {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zion-subagent-"));
	const file = path.join(directory, `${agent.name.replace(/[^\w.-]/g, "_")}.md`);
	fs.writeFileSync(file, agent.systemPrompt, { encoding: "utf8", mode: 0o600 });
	return { directory, file };
}

function buildArgs(request: RunRequest, promptFile: string | undefined, model: string | undefined, thinking: ThinkingLevel | undefined): string[] {
	const args = ["--mode", "json", "-p", "--no-session"];
	if (model) args.push("--model", model);
	if (thinking) args.push("--thinking", thinking);
	if (request.agent.tools.length > 0) args.push("--tools", request.agent.tools.join(","));
	if (promptFile) args.push("--append-system-prompt", promptFile);
	args.push(`Task: ${request.task}`);
	return args;
}

export async function runAgent(
	request: RunRequest,
	signal: AbortSignal | undefined,
	onProgress: (update: ProgressUpdate) => void,
	dependencies: RunnerDependencies = defaultDependencies,
): Promise<RunResult> {
	const model = request.model ?? request.agent.model;
	const thinking = request.thinking ?? request.agent.thinking;
	const result: RunResult = { agent: request.agent.name, model, thinking, status: "completed", output: "", turns: 0, activity: [] };
	if (signal?.aborted) return { ...result, status: "aborted", error: "aborted before start" };

	const startedAt = dependencies.now();
	const log = dependencies.createLog({ agent: request.agent.name, model, cwd: request.cwd, task: request.task });
	const emit = (line: string) => {
		try {
			onProgress({ line: `${request.agent.name} · ${line}`, activity: [...result.activity], logPath: log.path });
		} catch {
			void 0;
		}
	};
	const flushWarning = () => {
		const warning = log.takeWarning();
		if (!warning) return;
		result.logWarning = warning;
		pushLimited(result.activity, warning);
		emit(warning);
	};
	flushWarning();
	if (log.path) emit(`log: ${log.path}`);

	const outcome = await execute(request, signal, model, thinking, result, dependencies, (entry) => {
		pushLimited(result.activity, entry.line);
		log.write(entry);
		emit(entry.line);
		flushWarning();
	});
	const final: RunResult = { ...outcome, activity: result.activity };
	log.finish(final.status, dependencies.now() - startedAt, final.error);
	flushWarning();
	final.logPath = log.path;
	final.logWarning = result.logWarning;
	return final;
}

async function execute(
	request: RunRequest,
	signal: AbortSignal | undefined,
	model: string | undefined,
	thinking: ThinkingLevel | undefined,
	result: RunResult,
	dependencies: RunnerDependencies,
	onEntry: (entry: ProgressEntry) => void,
): Promise<RunResult> {
	const prompt = request.agent.systemPrompt ? writePromptFile(request.agent) : undefined;
	const depth = Number(process.env[CHILD_MARKER] ?? "0") + 1;
	const invocation = piInvocation(buildArgs(request, prompt?.file, model, thinking));
	let stopReason: string | undefined;
	let stderr = "";
	let turnStarts = 0;

	try {
		const exit = await new Promise<{ code: number | null; error?: Error; aborted: boolean }>((resolve) => {
			let buffer = "";
			let aborted = false;
			const child = dependencies.spawn(invocation.command, invocation.args, {
				cwd: request.cwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, [CHILD_MARKER]: String(depth) },
			});
			const handleLine = (line: string) => {
				if (!line.trim()) return;
				let event: StreamEvent;
				try {
					event = JSON.parse(line) as StreamEvent;
				} catch {
					return;
				}
				if (event.type === "turn_start") turnStarts++;
				const entry = parseEvent(event, turnStarts);
				if (entry) onEntry(entry);
				if (event.type !== "message_end" || event.message?.role !== "assistant") return;
				result.turns++;
				const text = textOf(event.message.content);
				if (text) result.output = text;
				if (event.message.model && !result.model) result.model = event.message.model;
				stopReason = event.message.stopReason;
				if (event.message.errorMessage) result.error = event.message.errorMessage;
			};
			const abort = () => {
				aborted = true;
				child.kill("SIGTERM");
				setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 5000).unref();
			};
			signal?.addEventListener("abort", abort, { once: true });
			child.stdout.on("data", (chunk: Buffer) => {
				const lines = (buffer + chunk.toString()).split("\n");
				buffer = lines.pop() ?? "";
				lines.forEach(handleLine);
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderr = (stderr + chunk.toString()).slice(-8000);
			});
			child.on("error", (error) => resolve({ code: null, error, aborted }));
			child.on("close", (code) => {
				handleLine(buffer);
				signal?.removeEventListener("abort", abort);
				resolve({ code, aborted });
			});
		});

		if (exit.aborted || stopReason === "aborted") return { ...result, status: "aborted", error: result.error ?? "aborted" };
		if (exit.error) return { ...result, status: "failed", error: `spawn failed: ${exit.error.message}` };
		if (exit.code !== 0 || stopReason === "error") {
			return { ...result, status: "failed", error: result.error ?? (stderr.trim() || `exit code ${exit.code}`) };
		}
		return result;
	} finally {
		if (prompt) fs.rmSync(prompt.directory, { recursive: true, force: true });
	}
}
