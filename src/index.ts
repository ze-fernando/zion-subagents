import * as path from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type ExtensionAPI, truncateHead } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { type AgentDefinition, agentsDirectory, discoverAgents, THINKING_LEVELS, type ThinkingLevel } from "./agents.ts";
import { CHILD_MARKER, type RunResult, runAgent } from "./runner.ts";

const MAX_PARALLEL = 4;
const MAX_DEPTH = 1;

const thinkingSchema = StringEnum(THINKING_LEVELS, { description: "Thinking level override for this call" });
const modelSchema = Type.String({ description: "Model override for this call, e.g. provider/model-id" });

const stepSchema = Type.Object({
	agent: Type.String({ description: "Agent name" }),
	task: Type.String({ description: "Task for the agent. In chain mode, {previous} is replaced by the prior step output" }),
	model: Type.Optional(modelSchema),
	thinking: Type.Optional(thinkingSchema),
});

const parametersSchema = Type.Object({
	agent: Type.Optional(Type.String({ description: "Agent name for single mode" })),
	task: Type.Optional(Type.String({ description: "Task for single mode" })),
	model: Type.Optional(modelSchema),
	thinking: Type.Optional(thinkingSchema),
	tasks: Type.Optional(Type.Array(stepSchema, { description: `Parallel mode, up to ${MAX_PARALLEL} steps` })),
	chain: Type.Optional(Type.Array(stepSchema, { description: "Sequential mode; stops at the first failed step" })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agents, relative to the session cwd" })),
});

interface Step {
	agent: string;
	task: string;
	model?: string;
	thinking?: ThinkingLevel;
}

interface ToolDetails {
	mode: "single" | "parallel" | "chain";
	results: RunResult[];
}

function formatResult(result: RunResult): string {
	const header = `## ${result.agent} [${result.status}]${result.model ? ` model=${result.model}` : ""}${result.thinking ? ` thinking=${result.thinking}` : ""}`;
	const body = result.output || "(no output)";
	return result.error ? `${header}\nerror: ${result.error}\n\n${body}` : `${header}\n\n${body}`;
}

function truncated(text: string): string {
	const cut = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	return cut.truncated ? `${cut.content}\n\n[output truncated to ${DEFAULT_MAX_LINES} lines / ${DEFAULT_MAX_BYTES} bytes]` : cut.content;
}

function resolveMode(params: { agent?: string; task?: string; tasks?: Step[]; chain?: Step[] }): ToolDetails["mode"] {
	const modes = [params.agent !== undefined || params.task !== undefined, params.tasks !== undefined, params.chain !== undefined];
	if (modes.filter(Boolean).length !== 1) throw new Error("Use exactly one mode: agent+task, tasks or chain.");
	if (params.tasks) return "parallel";
	if (params.chain) return "chain";
	if (!params.agent || !params.task) throw new Error("Single mode requires both agent and task.");
	return "single";
}

function findAgent(agents: AgentDefinition[], name: string): AgentDefinition {
	const agent = agents.find((candidate) => candidate.name === name);
	if (agent) return agent;
	const available = agents.map((candidate) => candidate.name).join(", ") || "none";
	throw new Error(`Unknown agent "${name}". Available in ${agentsDirectory()}: ${available}.`);
}

export default function (pi: ExtensionAPI) {
	if (Number(process.env[CHILD_MARKER] ?? "0") >= MAX_DEPTH) return;

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Run Zion role agents in isolated pi processes and return their final answers.",
			`Agents are Markdown files in ${agentsDirectory()} with name, description, tools, model and thinking in the frontmatter.`,
			"model and thinking parameters override the agent defaults for this call.",
			`Modes: single (agent + task), parallel (tasks, max ${MAX_PARALLEL}) or chain (sequential, {previous} carries the prior output).`,
		].join(" "),
		promptSnippet: "Delegate a task to a Zion role agent (coder, reviewer, secops, perf, designer) in an isolated context",
		promptGuidelines: [
			"Use subagent to delegate approved work to Zion role agents; pass model and thinking from the approved plan when they were chosen.",
			"Give each subagent call a self-contained task with objective, scope, files, constraints, acceptance criteria and expected evidence.",
		],
		parameters: parametersSchema,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const mode = resolveMode(params);
			const agents = discoverAgents();
			const cwd = path.resolve(ctx.cwd, params.cwd ?? ".");
			const steps: Step[] = params.chain ?? params.tasks ?? [{ agent: params.agent ?? "", task: params.task ?? "", model: params.model, thinking: params.thinking }];
			if (mode === "parallel" && steps.length > MAX_PARALLEL) throw new Error(`Parallel mode accepts at most ${MAX_PARALLEL} tasks.`);
			steps.forEach((step) => findAgent(agents, step.agent));

			const results: RunResult[] = [];
			const report = (running: string) =>
				onUpdate?.({ content: [{ type: "text", text: running }], details: { mode, results: [...results] } satisfies ToolDetails });
			const runStep = (step: Step, task: string) =>
				runAgent({ agent: findAgent(agents, step.agent), task, cwd, model: step.model, thinking: step.thinking }, signal, (text) =>
					report(`${step.agent}: ${text.slice(-400)}`),
				);

			if (mode === "parallel") {
				results.push(...(await Promise.all(steps.map((step) => runStep(step, step.task)))));
			} else {
				let previous = "";
				for (const step of steps) {
					const result = await runStep(step, step.task.replaceAll("{previous}", previous));
					results.push(result);
					if (result.status !== "completed") break;
					previous = result.output;
				}
			}

			const failed = results.some((result) => result.status !== "completed");
			return {
				content: [{ type: "text", text: truncated(results.map(formatResult).join("\n\n")) }],
				details: { mode, results } satisfies ToolDetails,
				isError: failed,
			};
		},
	});

	pi.registerCommand("zion-agents", {
		description: "List Zion role agents available to the subagent tool",
		handler: async (_args, ctx) => {
			const agents = discoverAgents();
			const lines = agents.map((agent) => `${agent.name} — tools: ${agent.tools.join(",") || "default"}${agent.model ? `, model: ${agent.model}` : ""}`);
			ctx.ui.notify(lines.length ? lines.join("\n") : `No agents in ${agentsDirectory()}`, "info");
		},
	});
}
