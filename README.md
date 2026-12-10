# zion-subagents

A [pi](https://github.com/earendil-works/pi) extension that runs role agents in isolated `pi` processes. Each call can choose the model and thinking level, so a supervisor session can apply a per-role model plan without editing agent files.

## Features

- `subagent` tool with three modes: single (`agent` + `task`), parallel (`tasks`, up to 4) and chain (`chain`, `{previous}` carries the prior output).
- Per-call `model` and `thinking` overrides; agent frontmatter provides the defaults.
- Tool allowlist per agent through the `tools` frontmatter field. An agent without `edit` and `write` cannot change files.
- Subagents cannot start further subagents.
- `/zion-agents` command lists the discovered agents.

## Install

```bash
pi install git:github.com/ze-fernando/zion-subagents
```

Or link the directory manually:

```bash
mkdir -p ~/.pi/agent/extensions
ln -s /path/to/zion-subagents ~/.pi/agent/extensions/zion-subagents
```

## Agents

Agents are Markdown files in `~/.pi/agent/agents/` (or `$PI_CODING_AGENT_DIR/agents/`). Set `ZION_AGENTS_DIR` to use another directory.

```markdown
---
name: reviewer
description: Reviews a diff and reports findings without editing files
tools: read, grep, find, ls, bash
model: anthropic/claude-sonnet-5-5
thinking: medium
---

System prompt for the agent.
```

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Name used in the tool call |
| `description` | yes | Short description |
| `tools` | no | Comma-separated tool allowlist passed to `pi --tools` |
| `model` | no | Default model; the call's `model` wins |
| `thinking` | no | Default thinking level: off, minimal, low, medium, high, xhigh, max |

Only user-level agents are loaded. Repository files cannot define agents.

## Usage

```text
Use subagent with agent=reviewer, model=openai/gpt-6-luna, thinking=medium and task="Review the diff in src/auth".
```

Parallel and chain calls take a list of `{ agent, task, model?, thinking? }` steps.

## Security

Each subagent is a full `pi` process with the tools its frontmatter allows and your user permissions. `bash` can still modify files, so keep read-only roles honest through their prompts or remove `bash` from their tools.

## License

MIT
