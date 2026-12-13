// Smoke test for the Context Mode bridge (src/contextModeOps.ts).
// Starts dist/stdio.js with Context Mode on, against throwaway git workspaces and a throwaway Context Mode data dir,
// so the shared ~/.context-mode index is never touched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadConfig } from '../dist/config.js';
import { resolveContextModeServer } from '../dist/contextModeOps.js';

const CTX = ['ctx_execute', 'ctx_batch', 'ctx_index', 'ctx_search', 'ctx_resume', 'ctx_stats', 'ctx_doctor'];

let serverPath;
try {
  serverPath = resolveContextModeServer(loadConfig(['--context-mode']));
} catch (error) {
  console.log(`context-mode smoke: skipped (${error.message})`);
  process.exit(0);
}
console.log(`context-mode smoke: using ${serverPath}`);

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'least-ctx-smoke-'));
const wsA = path.join(tmp, 'repo-a');
const wsB = path.join(tmp, 'repo-b');
const dataDir = path.join(tmp, 'ctx-data');
for (const dir of [wsA, wsB]) {
  await fs.mkdir(dir, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'notes.md'), `# ${path.basename(dir)}\n\nplaceholder\n`);
}

function cleanEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('LEAST_') || key === 'CONTEXT_MODE_DATA_DIR' || key === 'CLAUDE_PROJECT_DIR') continue;
    if (typeof value === 'string') env[key] = value;
  }
  return { ...env, LEAST_CONTEXT_MODE_DATA_DIR: dataDir, ...extra };
}

async function startLeast(args, extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/stdio.js', '--root', wsA, '--allow-root', tmp, '--tool-mode', 'full', ...args],
    cwd: process.cwd(),
    env: cleanEnv(extraEnv),
    stderr: 'ignore'
  });
  const client = new Client({ name: 'context-mode-smoke', version: '0' });
  await client.connect(transport);
  const tools = (await client.listTools()).tools.map((t) => t.name);
  return { client, tools };
}

function text(result) {
  return (result.content ?? []).map((c) => c.text ?? '').join('\n');
}

try {
  // 1. Off by default.
  {
    const { client, tools } = await startLeast(['--bash', 'full']);
    assert.equal(tools.filter((t) => t.startsWith('ctx_')).length, 0, 'ctx tools must be absent when Context Mode is off');
    await client.close();
    console.log('ok: off by default');
  }

  // 1b. yolo does not turn Context Mode on, and with it on exposes all seven tools but never upgrade/purge.
  {
    const off = await startLeast(['--yolo']);
    assert.equal(off.tools.filter((t) => t.startsWith('ctx_')).length, 0, 'yolo alone must not expose ctx tools');
    await off.client.close();
    const on = await startLeast(['--yolo', '--context-mode']);
    for (const name of CTX) assert.ok(on.tools.includes(name), `${name} missing under yolo`);
    for (const name of ['ctx_upgrade', 'ctx_purge']) assert.ok(!on.tools.includes(name), `${name} must never be exposed`);
    await on.client.close();
    console.log('ok: yolo respects the Context Mode switch');
  }

  // 2. On with bash=safe: no code-running tools, never upgrade/purge.
  {
    const { client, tools } = await startLeast(['--context-mode', '--bash', 'safe']);
    for (const name of ['ctx_index', 'ctx_search', 'ctx_resume', 'ctx_stats', 'ctx_doctor']) assert.ok(tools.includes(name), `${name} missing`);
    for (const name of ['ctx_execute', 'ctx_batch', 'ctx_upgrade', 'ctx_purge']) assert.ok(!tools.includes(name), `${name} must be hidden with bash=safe`);
    await client.close();
    console.log('ok: bash=safe hides ctx_execute and ctx_batch');
  }

  // 3. On with bash=full: all seven tools, calls routed per workspace.
  {
    const { client, tools } = await startLeast([], { LEAST_CONTEXT_MODE: '1', LEAST_BASH_MODE: 'full' });
    for (const name of CTX) assert.ok(tools.includes(name), `${name} missing with bash=full`);
    for (const name of ['ctx_upgrade', 'ctx_purge']) assert.ok(!tools.includes(name), `${name} must never be exposed`);

    const opened = await client.callTool({ name: 'open_workspace', arguments: { root: wsB } });
    const wsBId = opened.structuredContent?.workspace_id;
    assert.ok(wsBId, 'open_workspace returned no workspace_id');

    const indexed = await client.callTool({ name: 'ctx_index', arguments: { content: 'quokkazebra marker only in repo a', source: 'smoke' } });
    assert.ok(!indexed.isError, `ctx_index failed: ${text(indexed)}`);
    assert.equal(indexed.structuredContent?.context_mode_tool, 'ctx_index');

    const hitA = await client.callTool({ name: 'ctx_search', arguments: { queries: ['quokkazebra'] } });
    assert.match(text(hitA), /quokkazebra marker/, 'ctx_search in repo a should find the indexed text');

    const missB = await client.callTool({ name: 'ctx_search', arguments: { workspace_id: wsBId, queries: ['quokkazebra'] } });
    assert.ok(!missB.isError, `ctx_search in repo b failed: ${text(missB)}`);
    assert.equal(missB.structuredContent?.root, await fs.realpath(wsB), 'repo b search must run in repo b');
    assert.doesNotMatch(text(missB), /quokkazebra marker/, 'repo b must not see repo a index');

    const fileIndexed = await client.callTool({ name: 'ctx_index', arguments: { workspace_id: wsBId, path: 'notes.md' } });
    assert.ok(!fileIndexed.isError, `ctx_index path failed: ${text(fileIndexed)}`);

    const escaped = await client.callTool({ name: 'ctx_index', arguments: { path: '/etc/hostname' } });
    assert.ok(escaped.isError, 'ctx_index must refuse a path outside the workspace');

    const executed = await client.callTool({ name: 'ctx_execute', arguments: { language: 'shell', code: 'pwd' } });
    assert.ok(!executed.isError, `ctx_execute failed: ${text(executed)}`);
    assert.match(text(executed), /repo-a/, 'ctx_execute should run in the workspace root');

    const executedB = await client.callTool({ name: 'ctx_execute', arguments: { workspace_id: wsBId, language: 'shell', code: 'pwd' } });
    assert.match(text(executedB), /repo-b/, 'ctx_execute should run in the chosen workspace');

    const stats = await client.callTool({ name: 'ctx_stats', arguments: {} });
    assert.ok(!stats.isError, `ctx_stats failed: ${text(stats)}`);

    await client.close();
    console.log('ok: bash=full exposes all tools; index, search, execute are routed per workspace');
  }

  // 4. Data dir isolation: the throwaway data dir got the databases.
  const entries = await fs.readdir(dataDir).catch(() => []);
  assert.ok(entries.length > 0, 'Context Mode should have written to LEAST_CONTEXT_MODE_DATA_DIR');
  console.log('ok: LEAST_CONTEXT_MODE_DATA_DIR is honored');

  console.log('context-mode smoke: passed');
} finally {
  await fs.rm(tmp, { recursive: true, force: true });
}
