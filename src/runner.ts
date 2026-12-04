import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentDefinition, ThinkingLevel } from "./agents.ts";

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
}

interface ContentBlock {
	type: string;
	text?: string;
}

interface StreamEvent {
	type?: string;
	message?: {
		role?: string;
		content?: ContentBlock[] | string;
		stopReason?: string;
		errorMessage?: string;
		model?: string;
	};
}

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const isVirtual = script !== undefined && (script.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(script));
	if (script && !isVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	const runtime = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(runtime)) return { command: process.execPath, args };
	return { command: "pi", args };
}

function textOf(content: ContentBlock[] | string | undefined): string {
	if (typeof content === "string") return content;
	if (!content) return "";
	return content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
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

export async function runAgent(request: RunRequest, signal: AbortSignal | undefined, onProgress: (text: string) => void): Promise<RunResult> {
	const model = request.model ?? request.agent.model;
	const thinking = request.thinking ?? request.agent.thinking;
	const result: RunResult = { agent: request.agent.name, model, thinking, status: "completed", output: "", turns: 0 };
	if (signal?.aborted) return { ...result, status: "aborted", error: "aborted before start" };

	const prompt = request.agent.systemPrompt ? writePromptFile(request.agent) : undefined;
	const depth = Number(process.env[CHILD_MARKER] ?? "0") + 1;
	const invocation = piInvocation(buildArgs(request, prompt?.file, model, thinking));
	let stopReason: string | undefined;
	let stderr = "";

	try {
		const exit = await new Promise<{ code: number | null; error?: Error; aborted: boolean }>((resolve) => {
			let buffer = "";
			let aborted = false;
			const child = spawn(invocation.command, invocation.args, {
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
				if (event.type !== "message_end" || event.message?.role !== "assistant") return;
				result.turns++;
				const text = textOf(event.message.content);
				if (text) {
					result.output = text;
					onProgress(text);
				}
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
