import type { AgentDefinition, ThinkingLevel } from "./agents.ts";
import { agentsDirectory } from "./agents.ts";
import type { ProgressUpdate, RunRequest, RunResult } from "./runner.ts";

export const MAX_PARALLEL = 4;

export interface Step {
	agent: string;
	task: string;
	model?: string;
	thinking?: ThinkingLevel;
}

export interface AgentProgress {
	agent: string;
	line: string;
	activity: string[];
	logPath?: string;
}

export type Mode = "single" | "parallel" | "chain";

export interface ToolDetails {
	mode: Mode;
	results: RunResult[];
	progress: AgentProgress[];
}

export interface RunStepsInput {
	mode: Mode;
	steps: Step[];
	agents: AgentDefinition[];
	cwd: string;
	signal: AbortSignal | undefined;
	onUpdate: ((text: string, details: ToolDetails) => void) | undefined;
	run: (request: RunRequest, signal: AbortSignal | undefined, onProgress: (update: ProgressUpdate) => void) => Promise<RunResult>;
}

export function formatResult(result: RunResult): string {
	const header = `## ${result.agent} [${result.status}]${result.model ? ` model=${result.model}` : ""}${result.thinking ? ` thinking=${result.thinking}` : ""}`;
	const body = result.output || "(no output)";
	const lines = [header];
	if (result.error) lines.push(`error: ${result.error}`);
	if (result.logPath) lines.push(`log: ${result.logPath}`);
	if (result.logWarning) lines.push(`warning: ${result.logWarning}`);
	return `${lines.join("\n")}\n\n${body}`;
}

export function resolveMode(params: { agent?: string; task?: string; tasks?: Step[]; chain?: Step[] }): Mode {
	const modes = [params.agent !== undefined || params.task !== undefined, params.tasks !== undefined, params.chain !== undefined];
	if (modes.filter(Boolean).length !== 1) throw new Error("Use exactly one mode: agent+task, tasks or chain.");
	if (params.tasks) return "parallel";
	if (params.chain) return "chain";
	if (!params.agent || !params.task) throw new Error("Single mode requires both agent and task.");
	return "single";
}

export function findAgent(agents: AgentDefinition[], name: string): AgentDefinition {
	const agent = agents.find((candidate) => candidate.name === name);
	if (agent) return agent;
	const available = agents.map((candidate) => candidate.name).join(", ") || "none";
	throw new Error(`Unknown agent "${name}". Available in ${agentsDirectory()}: ${available}.`);
}

export async function runSteps(input: RunStepsInput): Promise<ToolDetails> {
	const { mode, steps, agents, cwd, signal, onUpdate, run } = input;
	if (mode === "parallel" && steps.length > MAX_PARALLEL) throw new Error(`Parallel mode accepts at most ${MAX_PARALLEL} tasks.`);
	steps.forEach((step) => findAgent(agents, step.agent));

	const results: RunResult[] = [];
	const progress = new Map<number, AgentProgress>();
	const report = () => {
		const entries = [...progress.entries()].sort(([left], [right]) => left - right).map(([, entry]) => entry);
		onUpdate?.(entries.map((entry) => entry.line).join("\n"), { mode, results: [...results], progress: entries });
	};
	const runStep = (index: number, step: Step, task: string) =>
		run({ agent: findAgent(agents, step.agent), task, cwd, model: step.model, thinking: step.thinking }, signal, (update) => {
			progress.set(index, { agent: step.agent, line: update.line, activity: update.activity, logPath: update.logPath });
			report();
		});

	if (mode === "parallel") {
		results.push(...(await Promise.all(steps.map((step, index) => runStep(index, step, step.task)))));
	} else {
		let previous = "";
		for (const [index, step] of steps.entries()) {
			const result = await runStep(index, step, step.task.replaceAll("{previous}", previous));
			results.push(result);
			if (result.status !== "completed") break;
			previous = result.output;
		}
	}
	return { mode, results, progress: [...progress.entries()].sort(([left], [right]) => left - right).map(([, entry]) => entry) };
}
