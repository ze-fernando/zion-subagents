import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRunLog, logsDirectory } from "../src/run-log.ts";

let root: string;
const fixed = () => new Date(2026, 0, 2, 3, 4, 5);

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "zion-log-test-"));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const meta = { agent: "zion/coder", model: "p/m", cwd: "/work", task: "do\nthing" };

describe("logsDirectory", () => {
	test("should respect XDG_STATE_HOME", () => {
		expect(logsDirectory({ XDG_STATE_HOME: "/x/state" }, "/home/u")).toBe("/x/state/zion/subagents");
	});

	test("should fall back to the home directory", () => {
		expect(logsDirectory({}, "/home/u")).toBe("/home/u/.local/state/zion/subagents");
	});
});

describe("createRunLog", () => {
	test("should write header, entries and footer with private permissions", () => {
		const log = createRunLog(meta, { env: { XDG_STATE_HOME: root }, now: fixed, id: "abc12345" });
		log.write({ kind: "tool_start", line: "bash: ls" });
		log.write({ kind: "tool_end", line: "bash done", detail: "a\nb" });
		log.write({ kind: "text", line: "same", detail: "same" });
		log.finish("failed", 1234, "boom\nbad");
		const directory = path.join(root, "zion", "subagents");
		const file = path.join(directory, "20260102-030405-zion_coder-abc12345.md");
		expect(log.path).toBe(file);
		const content = fs.readFileSync(file, "utf8");
		expect(content).toContain("- agent: zion/coder");
		expect(content).toContain("- model: p/m");
		expect(content).toContain("- cwd: /work");
		expect(content).toContain("- task: do thing");
		expect(content).toContain("- 03:04:05 tool_start: bash: ls");
		expect(content).toContain("    a\n    b");
		expect(content).toContain("- status: failed");
		expect(content).toContain("- duration: 1.2s");
		expect(content).toContain("- error: boom bad");
		expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		expect(log.takeWarning()).toBeUndefined();
	});

	test("should use default model, random id and clock when options are omitted", () => {
		const previous = process.env.XDG_STATE_HOME;
		process.env.XDG_STATE_HOME = root;
		try {
			const log = createRunLog({ ...meta, model: undefined, task: "t".repeat(900) });
			log.finish("completed", 0);
			const content = fs.readFileSync(log.path as string, "utf8");
			expect(content).toContain("- model: default");
			expect(content).not.toContain("- error:");
			expect(content).toContain("…");
		} finally {
			if (previous === undefined) delete process.env.XDG_STATE_HOME;
			else process.env.XDG_STATE_HOME = previous;
		}
	});

	test("should disable itself and warn once when the directory cannot be created", () => {
		const blocker = path.join(root, "blocker");
		fs.writeFileSync(blocker, "x");
		const log = createRunLog(meta, { env: { XDG_STATE_HOME: blocker }, now: fixed, id: "id" });
		expect(log.path).toBeUndefined();
		expect(log.takeWarning()).toContain("log disabled");
		expect(log.takeWarning()).toBeUndefined();
		log.write({ kind: "text", line: "ignored" });
		log.finish("completed", 1);
		expect(log.takeWarning()).toBeUndefined();
	});

	test("should disable itself when a later write fails", () => {
		const log = createRunLog(meta, { env: { XDG_STATE_HOME: root }, now: fixed, id: "id" });
		fs.rmSync(path.join(root, "zion"), { recursive: true, force: true });
		fs.mkdirSync(path.join(root, "zion"));
		fs.writeFileSync(path.join(root, "zion", "subagents"), "x");
		log.write({ kind: "text", line: "lost" });
		expect(log.path).toBeUndefined();
		expect(log.takeWarning()).toContain("log disabled");
	});

	test("should redact secrets in entries, task and error", () => {
		const log = createRunLog({ ...meta, task: "use token=tasksecret" }, { env: { XDG_STATE_HOME: root }, now: fixed, id: "r" });
		log.write({ kind: "tool_end", line: "x password=linesecret", detail: "Bearer detailsecret" });
		log.finish("failed", 1, "api_key=errsecret");
		const content = fs.readFileSync(log.path as string, "utf8");
		for (const secret of ["tasksecret", "linesecret", "detailsecret", "errsecret"]) expect(content).not.toContain(secret);
		expect(content).toContain("[redigido]");
	});

	test("should truncate once at the size cap and still write the footer", () => {
		const log = createRunLog(meta, { env: { XDG_STATE_HOME: root }, now: fixed, id: "cap" });
		const big = "x".repeat(300000);
		for (let index = 0; index < 6; index++) log.write({ kind: "text", line: "l", detail: big });
		log.finish("completed", 1);
		const content = fs.readFileSync(log.path as string, "utf8");
		expect(content.split("[log truncado]").length - 1).toBe(1);
		expect(content).toContain("- status: completed");
		expect(fs.statSync(log.path as string).size).toBeLessThan(1024 * 1024 + 1000);
	});

	test("should delete logs older than 14 days and keep recent and non-log files", () => {
		const directory = path.join(root, "zion", "subagents");
		fs.mkdirSync(directory, { recursive: true });
		const old = path.join(directory, "old.md");
		const recent = path.join(directory, "recent.md");
		const other = path.join(directory, "old.txt");
		const stuck = path.join(directory, "stuck.md");
		for (const target of [old, recent, other]) fs.writeFileSync(target, "x");
		fs.mkdirSync(stuck);
		fs.writeFileSync(path.join(stuck, "child"), "x");
		const ancient = new Date(2025, 11, 1);
		const yesterday = new Date(2026, 0, 1);
		for (const target of [old, other, stuck]) fs.utimesSync(target, ancient, ancient);
		fs.utimesSync(recent, yesterday, yesterday);
		const log = createRunLog(meta, { env: { XDG_STATE_HOME: root }, now: fixed, id: "p" });
		expect(fs.existsSync(old)).toBe(false);
		expect(fs.existsSync(recent)).toBe(true);
		expect(fs.existsSync(other)).toBe(true);
		expect(fs.existsSync(stuck)).toBe(true);
		expect(log.path).toBeDefined();
		expect(log.takeWarning()).toBeUndefined();
	});

	test("should refuse a log directory that is a symbolic link", () => {
		const target = path.join(root, "target");
		fs.mkdirSync(target);
		fs.chmodSync(target, 0o755);
		fs.mkdirSync(path.join(root, "zion"));
		fs.symlinkSync(target, path.join(root, "zion", "subagents"));
		const log = createRunLog(meta, { env: { XDG_STATE_HOME: root }, now: fixed, id: "s" });
		expect(log.path).toBeUndefined();
		expect(log.takeWarning()).toContain("symbolic link");
		expect(fs.readdirSync(target)).toEqual([]);
		expect(fs.statSync(target).mode & 0o777).toBe(0o755);
	});

	test("should not write through a pre-existing symbolic link at the file path", () => {
		const directory = path.join(root, "zion", "subagents");
		fs.mkdirSync(directory, { recursive: true });
		const victim = path.join(root, "victim");
		fs.writeFileSync(victim, "keep");
		fs.symlinkSync(victim, path.join(directory, "20260102-030405-zion_coder-l.md"));
		const log = createRunLog(meta, { env: { XDG_STATE_HOME: root }, now: fixed, id: "l" });
		expect(log.path).toBeUndefined();
		expect(fs.readFileSync(victim, "utf8")).toBe("keep");
	});

	test("should use the provided home directory", () => {
		const log = createRunLog(meta, { env: {}, homeDirectory: root, now: fixed, id: "h" });
		expect(log.path).toBe(path.join(root, ".local", "state", "zion", "subagents", "20260102-030405-zion_coder-h.md"));
	});
});
