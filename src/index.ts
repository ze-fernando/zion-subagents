import * as path from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type ExtensionAPI, truncateHead } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { agentsDirectory, discoverAgents, THINKING_LEVELS } from "./agents.ts";
import { formatResult, MAX_PARALLEL, resolveMode, runSteps, type Step } from "./orchestrate.ts";
import { CHILD_MARKER, runAgent } from "./runner.ts";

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

function truncated(text: string): string {
	const cut = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	return cut.truncated ? `${cut.content}\n\n[output truncated to ${DEFAULT_MAX_LINES} lines / ${DEFAULT_MAX_BYTES} bytes]` : cut.content;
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
			const details = await runSteps({
				mode,
				steps,
				agents,
				cwd,
				signal,
				run: runAgent,
				onUpdate: (text, partial) => onUpdate?.({ content: [{ type: "text", text }], details: partial }),
			});
			const failed = details.results.some((result) => result.status !== "completed");
			return {
				content: [{ type: "text", text: truncated(details.results.map(formatResult).join("\n\n")) }],
				details,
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
