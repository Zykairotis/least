# Context Mode tools

Least can expose [Context Mode](https://github.com/mksglu/context-mode)'s tools to every client that connects
through it (ChatGPT, Claude, Codex, the `/v1` tool registry). The tools are registered as ordinary Least tools,
so permission rules, hooks, dashboard events and toolset gating apply to them like any other tool.

## Turning it on

Off by default. Enable with either:

```bash
least --context-mode
# or
LEAST_CONTEXT_MODE=1 least
```

| Setting | Flag | Env | Default |
|---|---|---|---|
| Enable | `--context-mode` | `LEAST_CONTEXT_MODE=1` | off |
| Server location | `--context-mode-server <path>` | `LEAST_CONTEXT_MODE_SERVER` | found from the Claude Code plugin registry (`~/.claude/plugins/installed_plugins.json`, honouring `CLAUDE_CONFIG_DIR`), then the newest version in the plugin cache |
| Data directory | `--context-mode-data-dir <path>` | `LEAST_CONTEXT_MODE_DATA_DIR` | Context Mode's own `~/.context-mode` |

The server location can be Context Mode's `server.mjs` or its install directory.

## Tools

| Tool | Registered when |
|---|---|
| `ctx_search`, `ctx_index`, `ctx_resume`, `ctx_stats`, `ctx_doctor` | Context Mode is on |
| `ctx_execute`, `ctx_batch` | Context Mode is on **and** `--bash full` or `--yolo` (they run arbitrary code, like `bash` in full mode) |
| `ctx_upgrade`, `ctx_purge` | never (they change the install or delete indexed data) |

Every tool takes an optional `workspace_id`. `ctx_index` `path` and `ctx_execute` `file` go through Least's path
guard, so they must stay inside the workspace and outside blocked paths.

Toolsets: `explore` gets index/search/resume/stats/doctor, `edit` gets execute/batch/index/search/resume/stats,
`review` gets search/resume/stats, `handoff` gets none. `--tool-mode minimal` registers none.

## How it works

- Least starts one Context Mode process (`node server.mjs --agent codex`) the first time a `ctx_*` tool is called,
  and shares it across all MCP sessions. If it exits, the next call starts it again. It is stopped when Least exits.
- Each call passes the Least workspace root as Context Mode's project directory, so one process serves every open
  workspace and each call is keyed to that workspace's git project.
- Each Least workspace gets its own Context Mode session id, `least:<workspace_id>`.

## Data sharing

By default Context Mode's index lives in `~/.context-mode`, keyed by git project. That is the same store Claude Code
and Codex use, so an upstream agent can `ctx_search` what a Claude Code session indexed on the same repository, and
the other way round. Set `LEAST_CONTEXT_MODE_DATA_DIR` to give Least its own separate store.

## Testing

```bash
npm run build
node scripts/context-mode-smoke.mjs
```

The smoke test uses throwaway git workspaces and a throwaway data directory, so it never touches `~/.context-mode`.
It skips itself when Context Mode is not installed.
