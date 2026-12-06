import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clip, redact, type ProgressEntry } from "./progress.ts";

const MAX_TASK_LENGTH = 500;
const ID_LENGTH = 8;
const MAX_LOG_BYTES = 1024 * 1024;
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const TRUNCATED_LINE = "[log truncado]\n";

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
	const head = `- ${time} ${entry.kind}: ${redact(entry.line)}\n`;
	if (!entry.detail || entry.detail === entry.line) return head;
	const body = redact(entry.detail)
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");
	return `${head}${body}\n`;
}

function pruneOldLogs(directory: string, nowMs: number): void {
	for (const name of fs.readdirSync(directory)) {
		if (!name.endsWith(".md")) continue;
		try {
			const target = path.join(directory, name);
			if (nowMs - fs.lstatSync(target).mtimeMs > RETENTION_MS) fs.unlinkSync(target);
		} catch {
			void 0;
		}
	}
}

export function createRunLog(meta: RunLogMeta, options: RunLogOptions = {}): RunLog {
	const now = options.now ?? (() => new Date());
	const id = options.id ?? randomUUID().slice(0, ID_LENGTH);
	const safeAgent = meta.agent.replace(/[^\w.-]/g, "_");
	let file = "";
	let active = true;
	let truncated = false;
	let written = 0;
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
	const append = (text: string): void => {
		fs.appendFileSync(file, text, { encoding: "utf8", mode: 0o600 });
		written += Buffer.byteLength(text);
	};

	guarded(() => {
		const directory = logsDirectory(options.env ?? process.env, options.homeDirectory ?? os.homedir());
		file = path.join(directory, `${stamp(now())}-${safeAgent}-${id}.md`);
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		if (fs.lstatSync(directory).isSymbolicLink()) throw new Error("log directory is a symbolic link");
		fs.chmodSync(directory, 0o700);
		pruneOldLogs(directory, now().getTime());
		const header = [
			`# ${meta.agent}`,
			"",
			`- agent: ${meta.agent}`,
			`- model: ${meta.model ?? "default"}`,
			`- cwd: ${meta.cwd}`,
			`- started: ${now().toISOString()}`,
			`- task: ${clip(redact(meta.task).replace(/\s+/g, " ").trim(), MAX_TASK_LENGTH)}`,
			"",
			"## events",
			"",
			"",
		].join("\n");
		fs.writeFileSync(file, header, { encoding: "utf8", mode: 0o600, flag: "wx" });
		written += Buffer.byteLength(header);
	});

	return {
		get path() {
			return active ? file : undefined;
		},
		write(entry) {
			guarded(() => {
				if (truncated) return;
				const text = formatEntry(entry, clock(now()));
				if (written + Buffer.byteLength(text) > MAX_LOG_BYTES) {
					truncated = true;
					append(TRUNCATED_LINE);
					return;
				}
				append(text);
			});
		},
		finish(status, durationMs, error) {
			guarded(() => {
				const lines = ["", "## result", "", `- status: ${status}`, `- duration: ${(durationMs / 1000).toFixed(1)}s`];
				if (error) lines.push(`- error: ${clip(redact(error).replace(/\s+/g, " "), MAX_TASK_LENGTH)}`);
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
