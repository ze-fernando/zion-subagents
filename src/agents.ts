import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface AgentDefinition {
	name: string;
	description: string;
	tools: string[];
	model?: string;
	thinking?: ThinkingLevel;
	systemPrompt: string;
	filePath: string;
}

export function agentsDirectory(): string {
	if (process.env.ZION_AGENTS_DIR) return path.resolve(process.env.ZION_AGENTS_DIR);
	const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
	return path.join(agentDir, "agents");
}

function parseFrontmatter(raw: string): { fields: Record<string, string>; body: string } {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!match) return { fields: {}, body: raw };
	const fields: Record<string, string> = {};
	for (const line of match[1].split(/\r?\n/)) {
		const separator = line.indexOf(":");
		if (separator <= 0) continue;
		const key = line.slice(0, separator).trim();
		const value = line.slice(separator + 1).trim().replace(/^["']|["']$/g, "");
		if (key) fields[key] = value;
	}
	return { fields, body: match[2] };
}

function parseTools(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.replace(/^\[|\]$/g, "")
		.split(",")
		.map((tool) => tool.trim().replace(/^["']|["']$/g, ""))
		.filter((tool) => tool.length > 0);
}

function parseThinking(value: string | undefined): ThinkingLevel | undefined {
	return THINKING_LEVELS.find((level) => level === value);
}

function readAgent(filePath: string): AgentDefinition | undefined {
	const { fields, body } = parseFrontmatter(fs.readFileSync(filePath, "utf8"));
	if (!fields.name || !fields.description) return undefined;
	return {
		name: fields.name,
		description: fields.description,
		tools: parseTools(fields.tools),
		model: fields.model || undefined,
		thinking: parseThinking(fields.thinking),
		systemPrompt: body.trim(),
		filePath,
	};
}

export function discoverAgents(): AgentDefinition[] {
	const directory = agentsDirectory();
	if (!fs.existsSync(directory)) return [];
	return fs
		.readdirSync(directory)
		.filter((entry) => entry.endsWith(".md"))
		.map((entry) => path.join(directory, entry))
		.filter((filePath) => fs.statSync(filePath).isFile())
		.map(readAgent)
		.filter((agent): agent is AgentDefinition => agent !== undefined)
		.sort((left, right) => left.name.localeCompare(right.name));
}
