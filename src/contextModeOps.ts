/**
 * Context Mode bridge.
 *
 * Exposes the Context Mode MCP server's tools (ctx_execute, ctx_search, ...) as native Least tools, so every
 * upstream client (ChatGPT, Claude, Codex, the /v1 registry) sees them through Least's own wrapper: permission
 * rules, hooks, dashboard events and toolset gating all apply.
 *
 * One Context Mode child process is shared by every Least session. It is started with `--agent codex`, which
 * makes Context Mode take the project directory from each call's `codex/sandbox-state-meta.sandboxCwd` meta, so
 * one child serves every open Least workspace and keys each call to that workspace's git project.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import type { LeastConfig } from "./config.js";
import { LeastError, type PathGuard, type Workspace } from "./guard.js";
import { redactSensitiveText, redactStructured } from "./redact.js";

export const CONTEXT_MODE_PLUGIN_KEY = "context-mode@context-mode";
const SANDBOX_STATE_META = "codex/sandbox-state-meta";
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const EXECUTE_MAX_TIMEOUT_MS = 600_000;
const EXECUTE_GRACE_MS = 30_000;

/** Tools that run arbitrary code: exposed only when Least's own bash would allow arbitrary commands. */
export const CONTEXT_MODE_EXEC_TOOLS = new Set(["ctx_execute", "ctx_batch"]);

/** Context Mode tools Least exposes. ctx_upgrade and ctx_purge are deliberately left out. */
export const CONTEXT_MODE_TOOL_NAMES = new Set([
  "ctx_execute",
  "ctx_batch",
  "ctx_index",
  "ctx_search",
  "ctx_resume",
  "ctx_stats",
  "ctx_doctor"
]);

const READ_ONLY_CTX_TOOLS = new Set(["ctx_search", "ctx_resume", "ctx_stats", "ctx_doctor"]);

const TOOLSET_CTX_TOOLS: Partial<Record<LeastConfig["toolset"], Set<string>>> = {
  explore: new Set(["ctx_index", "ctx_search", "ctx_resume", "ctx_stats", "ctx_doctor"]),
  edit: new Set(["ctx_execute", "ctx_batch", "ctx_index", "ctx_search", "ctx_resume", "ctx_stats"]),
  review: new Set(["ctx_search", "ctx_resume", "ctx_stats"])
};

/** Whether a ctx_* tool should be registered for this Least configuration. */
export function contextModeToolAllowed(config: LeastConfig, name: string): boolean {
  if (!config.contextMode.enabled || !CONTEXT_MODE_TOOL_NAMES.has(name)) return false;
  if (config.yoloMode) return true;
  if (CONTEXT_MODE_EXEC_TOOLS.has(name) && config.bashMode !== "full") return false;
  if (config.toolMode === "minimal") return false;
  if (config.toolset === "full" || config.toolset === "standard") return true;
  return TOOLSET_CTX_TOOLS[config.toolset]?.has(name) ?? false;
}

function expandHome(p: string): string {
  return p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function compareVersions(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

function serverFileIn(dir: string): string | undefined {
  const file = path.join(dir, "server.mjs");
  return fs.existsSync(file) ? file : undefined;
}

/**
 * Find Context Mode's server.mjs: explicit setting first, then the Claude Code plugin registry, then the newest
 * version in the Claude Code plugin cache.
 */
export function resolveContextModeServer(config: LeastConfig, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = config.contextMode.serverPath;
  if (explicit) {
    const resolved = path.resolve(expandHome(explicit));
    const file = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? serverFileIn(resolved) : resolved;
    if (file && fs.existsSync(file)) return file;
    throw new LeastError(`Context Mode server not found at ${explicit}. Set LEAST_CONTEXT_MODE_SERVER to its server.mjs or install directory.`);
  }

  const configDirs = [env.CLAUDE_CONFIG_DIR, path.join(os.homedir(), ".claude")].filter((d): d is string => Boolean(d));
  for (const configDir of configDirs) {
    try {
      const registry = JSON.parse(fs.readFileSync(path.join(configDir, "plugins", "installed_plugins.json"), "utf8"));
      const entries: Array<{ installPath?: string; lastUpdated?: string; version?: string }> =
        registry?.plugins?.[CONTEXT_MODE_PLUGIN_KEY] ?? registry?.[CONTEXT_MODE_PLUGIN_KEY] ?? [];
      const sorted = [...entries].sort((a, b) => compareVersions(b.version ?? "", a.version ?? ""));
      for (const entry of sorted) {
        const file = entry.installPath ? serverFileIn(entry.installPath) : undefined;
        if (file) return file;
      }
    } catch {
      // Registry missing or unreadable: fall through to the cache scan.
    }
    const cacheDir = path.join(configDir, "plugins", "cache", "context-mode", "context-mode");
    try {
      const versions = fs.readdirSync(cacheDir).sort((a, b) => compareVersions(b, a));
      for (const version of versions) {
        const file = serverFileIn(path.join(cacheDir, version));
        if (file) return file;
      }
    } catch {
      // No cache directory.
    }
  }
  throw new LeastError(
    "Context Mode is not installed for Claude Code. Install the context-mode plugin, or set LEAST_CONTEXT_MODE_SERVER to its server.mjs."
  );
}

interface CtxCallResult {
  content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** One shared Context Mode child process, started on first use and restarted if it exits. */
class ContextModeBridge {
  private client: Client | undefined;
  private connecting: Promise<Client> | undefined;
  private childPid: number | undefined;
  private serverPath: string | undefined;
  private exitHookInstalled = false;

  constructor(private readonly config: LeastConfig) {}

  private async connect(): Promise<Client> {
    const serverPath = resolveContextModeServer(this.config);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === "string") env[key] = value;
    }
    // Least picks the project per call; a CLAUDE_PROJECT_DIR inherited from a parent Claude Code session must not leak in.
    delete env.CLAUDE_PROJECT_DIR;
    if (this.config.contextMode.dataDir) env.CONTEXT_MODE_DATA_DIR = path.resolve(expandHome(this.config.contextMode.dataDir));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath, "--agent", "codex"],
      cwd: this.config.defaultRoot,
      env,
      stderr: "ignore"
    });
    const client = new Client({ name: "least-context-mode", version: "1.0.0" });
    transport.onclose = () => {
      if (this.client === client) {
        this.client = undefined;
        this.childPid = undefined;
      }
    };
    await client.connect(transport);
    this.client = client;
    this.childPid = transport.pid ?? undefined;
    this.serverPath = serverPath;
    this.installExitHook();
    return client;
  }

  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    process.once("exit", () => {
      if (this.childPid) {
        try {
          process.kill(this.childPid);
        } catch {
          // Already gone.
        }
      }
    });
  }

  async getClient(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= this.connect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  status(): { running: boolean; pid?: number; serverPath?: string } {
    return { running: Boolean(this.client), pid: this.childPid, serverPath: this.serverPath };
  }

  async call(tool: string, args: Record<string, unknown>, workspace: Workspace, timeoutMs: number): Promise<CtxCallResult> {
    const params = {
      name: tool,
      arguments: args,
      _meta: {
        [SANDBOX_STATE_META]: { sandboxCwd: workspace.root },
        sessionId: `least:${workspace.id}`
      }
    };
    const run = async () => (await this.getClient()).callTool(params, undefined, { timeout: timeoutMs }) as Promise<CtxCallResult>;
    try {
      return await run();
    } catch (error) {
      // The child may have exited between calls; restart it once and retry.
      if (!this.client) return run();
      throw error;
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.childPid = undefined;
    await client?.close().catch(() => {});
  }
}

let bridge: ContextModeBridge | undefined;

function getBridge(config: LeastConfig): ContextModeBridge {
  bridge ??= new ContextModeBridge(config);
  return bridge;
}

/** Stop the shared Context Mode child (used by tests and shutdown paths). */
export async function closeContextModeBridge(): Promise<void> {
  await bridge?.close();
  bridge = undefined;
}

export function contextModeStatus(): { running: boolean; pid?: number; serverPath?: string } {
  return bridge?.status() ?? { running: false };
}

function toLeastResult(tool: string, workspace: Workspace, raw: CtxCallResult): Record<string, unknown> {
  const content = (raw.content ?? []).map((item) =>
    item.type === "text" && typeof item.text === "string" ? { ...item, text: redactSensitiveText(item.text) } : item
  );
  return {
    content: content.length ? content : [{ type: "text", text: `${tool}: no output.` }],
    structuredContent: redactStructured({
      workspace_id: workspace.id,
      root: workspace.root,
      context_mode_tool: tool,
      ...(raw.structuredContent ?? {})
    }),
    ...(raw.isError ? { isError: true } : {})
  };
}

type RegisterFn = (
  name: string,
  options: Record<string, unknown>,
  handler: (args: Record<string, unknown>) => Promise<any>
) => void;

interface CtxToolSpec {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  prepare?: (args: Record<string, unknown>, workspace: Workspace) => Record<string, unknown>;
  timeoutMs?: (args: Record<string, unknown>) => number;
}

const workspaceIdField = z.string().optional().describe("Workspace id from open_workspace. Omit to use default workspace.");

function stripLeastArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === "workspace_id" || value === undefined) continue;
    out[key] = value;
  }
  return out;
}

function toolSpecs(config: LeastConfig, guard: PathGuard): CtxToolSpec[] {
  const specs: CtxToolSpec[] = [
    {
      name: "ctx_execute",
      title: "Context Mode Execute",
      description:
        "Context Mode: run code (shell, javascript, typescript, python, powershell) in a sandboxed subprocess in the workspace and return only what it prints. Write code that prints the answer, not raw data. Set intent when output may be large: matching sections come back and the full output is indexed for ctx_search. Set file to a workspace file to expose it as CTX_FILE.",
      inputSchema: {
        workspace_id: workspaceIdField,
        language: z.string().describe("Runtime: shell, powershell, javascript, typescript, python, or another runtime on PATH."),
        code: z.string().min(1).describe("Code to run. Print only the answer."),
        file: z.string().optional().describe("Workspace file passed to the code as CTX_FILE."),
        intent: z.string().optional().describe("What you are looking for in the output; enables indexing and section matching."),
        timeoutMs: z.number().int().min(1).max(EXECUTE_MAX_TIMEOUT_MS).optional().describe("Timeout in ms. Default and max: 600000."),
        background: z.boolean().optional().describe("Run in the background."),
        summary: z.boolean().optional().describe("Return a summary instead of matched sections.")
      },
      prepare: (args, workspace) =>
        typeof args.file === "string" && args.file ? { ...args, file: guard.resolve(workspace, args.file).absPath } : args,
      timeoutMs: (args) => (typeof args.timeoutMs === "number" ? args.timeoutMs : EXECUTE_MAX_TIMEOUT_MS) + EXECUTE_GRACE_MS
    },
    {
      name: "ctx_batch",
      title: "Context Mode Batch",
      description:
        "Context Mode: run several shell commands in the workspace, then answer several search queries over their combined output in one call. Returns only the matching sections.",
      inputSchema: {
        workspace_id: workspaceIdField,
        commands: z.array(z.string().min(1)).min(1).describe("Shell commands to run."),
        queries: z.array(z.string().min(1)).min(1).describe("Questions to answer from the combined output.")
      },
      timeoutMs: () => EXECUTE_MAX_TIMEOUT_MS + EXECUTE_GRACE_MS
    },
    {
      name: "ctx_index",
      title: "Context Mode Index",
      description:
        "Context Mode: store a workspace file or folder (gitignore respected), raw text, or a URL (fetched as Markdown) so it can be searched later with ctx_search instead of being read again. Returns the source label and chunk count.",
      inputSchema: {
        workspace_id: workspaceIdField,
        path: z.string().optional().describe("Workspace file or folder to index."),
        content: z.string().optional().describe("Raw text to index."),
        url: z.string().optional().describe("URL to fetch and index."),
        source: z.string().optional().describe("Label for the indexed source.")
      },
      prepare: (args, workspace) => {
        if (args.path === undefined && args.content === undefined && args.url === undefined) {
          throw new LeastError("ctx_index needs one of path, content or url.");
        }
        return typeof args.path === "string" && args.path ? { ...args, path: guard.resolve(workspace, args.path).absPath } : args;
      }
    },
    {
      name: "ctx_search",
      title: "Context Mode Search",
      description:
        "Context Mode: search content stored with ctx_index and earlier sandbox output for this project, shared with Claude Code and Codex sessions on the same repository. Pass several queries at once. Scope defaults to the current worktree.",
      inputSchema: {
        workspace_id: workspaceIdField,
        queries: z.array(z.string()).min(1).describe("Search queries."),
        scope: z.enum(["session", "worktree", "project"]).optional().describe("Search scope. Default: worktree."),
        source: z.string().optional().describe("Only search this source label."),
        offset: z.number().int().min(0).optional().describe("Result offset for paging."),
        sort: z.enum(["relevance", "timeline"]).optional().describe("Sort order. Default: relevance."),
        after: z.number().int().min(0).optional().describe("With sort=timeline, page after this position.")
      }
    },
    {
      name: "ctx_resume",
      title: "Context Mode Resume",
      description:
        "Context Mode: return a short summary of this workspace's Context Mode session (last task, files changed, open errors, search terms). Pass seq to read one full row.",
      inputSchema: {
        workspace_id: workspaceIdField,
        session: z.string().optional().describe("Session id. Default: this Least workspace's session."),
        seq: z.number().int().min(1).optional().describe("Row number to read in full.")
      }
    },
    {
      name: "ctx_stats",
      title: "Context Mode Stats",
      description: "Context Mode: report how many bytes Context Mode kept out of the conversation, per session, project and tool.",
      inputSchema: { workspace_id: workspaceIdField }
    },
    {
      name: "ctx_doctor",
      title: "Context Mode Doctor",
      description: "Context Mode: check the Context Mode install, database and index used by Least, and report each failing check with its fix.",
      inputSchema: { workspace_id: workspaceIdField }
    }
  ];
  return specs.filter((spec) => contextModeToolAllowed(config, spec.name));
}

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, openWorldHint: false, destructiveHint: false };
const EXEC_ANNOTATIONS = { readOnlyHint: false, openWorldHint: true, destructiveHint: true, idempotentHint: false };
const INDEX_ANNOTATIONS = { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false };

/** Register the allowed ctx_* tools through Least's normal tool registration path. */
export function registerContextModeTools(
  config: LeastConfig,
  guard: PathGuard,
  getWorkspace: (id?: string) => Workspace,
  register: RegisterFn
): void {
  if (!config.contextMode.enabled) return;
  for (const spec of toolSpecs(config, guard)) {
    register(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: READ_ONLY_CTX_TOOLS.has(spec.name)
          ? READ_ONLY_ANNOTATIONS
          : CONTEXT_MODE_EXEC_TOOLS.has(spec.name)
            ? EXEC_ANNOTATIONS
            : INDEX_ANNOTATIONS,
        _meta: {
          "openai/toolInvocation/invoking": `Running ${spec.name}...`,
          "openai/toolInvocation/invoked": `${spec.name} finished`
        }
      },
      async (args) => {
        const workspace = getWorkspace(typeof args.workspace_id === "string" ? args.workspace_id : undefined);
        const prepared = spec.prepare ? spec.prepare(args, workspace) : args;
        const timeoutMs = spec.timeoutMs ? spec.timeoutMs(prepared) : DEFAULT_CALL_TIMEOUT_MS;
        const raw = await getBridge(config).call(spec.name, stripLeastArgs(prepared), workspace, timeoutMs);
        return toLeastResult(spec.name, workspace, raw);
      }
    );
  }
}
