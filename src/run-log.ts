import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clip, type ProgressEntry } from "./progress.ts";

const MAX_TASK_LENGTH = 500;
const ID_LENGTH = 8;

export interface RunLogMeta {
	agent: string;
	model?: string;
	cwd: string;
	task: string;
}

export interface RunLogOptions {
	env?: Record<string, string | undefined>;
	homeDirectory?: string;
	now?: () => Date;
	id?: string;
}

export interface RunLog {
	readonly path: string | undefined;
	write(entry: ProgressEntry): void;
	finish(status: string, durationMs: number, error?: string): void;
	takeWarning(): string | undefined;
}

const pad = (value: number): string => String(value).padStart(2, "0");

function stamp(date: Date): string {
	const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
	return `${day}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function clock(date: Date): string {
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function logsDirectory(env: Record<string, string | undefined>, homeDirectory: string): string {
	const base = env.XDG_STATE_HOME ? path.resolve(env.XDG_STATE_HOME) : path.join(homeDirectory, ".local", "state");
	return path.join(base, "zion", "subagents");
}

function formatEntry(entry: ProgressEntry, time: string): string {
	const head = `- ${time} ${entry.kind}: ${entry.line}\n`;
	if (!entry.detail || entry.detail === entry.line) return head;
	const body = entry.detail
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");
	return `${head}${body}\n`;
}

export function createRunLog(meta: RunLogMeta, options: RunLogOptions = {}): RunLog {
	const now = options.now ?? (() => new Date());
	const directory = logsDirectory(options.env ?? process.env, options.homeDirectory ?? os.homedir());
	const id = options.id ?? randomUUID().slice(0, ID_LENGTH);
	const safeAgent = meta.agent.replace(/[^\w.-]/g, "_");
	const file = path.join(directory, `${stamp(now())}-${safeAgent}-${id}.md`);
	let active = true;
	let warning: string | undefined;

	const guarded = (action: () => void): void => {
		if (!active) return;
		try {
			action();
		} catch (error) {
			active = false;
			warning = `log disabled: ${(error as Error).message}`;
		}
	};
	const append = (text: string): void => fs.appendFileSync(file, text, { encoding: "utf8", mode: 0o600 });

	guarded(() => {
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		fs.chmodSync(directory, 0o700);
		const header = [
			`# ${meta.agent}`,
			"",
			`- agent: ${meta.agent}`,
			`- model: ${meta.model ?? "default"}`,
			`- cwd: ${meta.cwd}`,
			`- started: ${now().toISOString()}`,
			`- task: ${clip(meta.task.replace(/\s+/g, " ").trim(), MAX_TASK_LENGTH)}`,
			"",
			"## events",
			"",
			"",
		].join("\n");
		append(header);
		fs.chmodSync(file, 0o600);
	});

	return {
		get path() {
			return active ? file : undefined;
		},
		write(entry) {
			guarded(() => append(formatEntry(entry, clock(now()))));
		},
		finish(status, durationMs, error) {
			guarded(() => {
				const lines = ["", "## result", "", `- status: ${status}`, `- duration: ${(durationMs / 1000).toFixed(1)}s`];
				if (error) lines.push(`- error: ${clip(error.replace(/\s+/g, " "), MAX_TASK_LENGTH)}`);
				append(`${lines.join("\n")}\n`);
			});
		},
		takeWarning() {
			const current = warning;
			warning = undefined;
			return current;
		},
	};
}
