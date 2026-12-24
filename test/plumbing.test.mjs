import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import {
  APP_SLUG,
  getAppConfigDir,
  getGlobalEnvPath,
  loadNodeEnv,
} from "../src/core/env.mjs";
import {
  RULE_START_MARKER,
  RULE_END_MARKER,
  buildAgentRoutingRule,
  upsertFencedRuleFile,
  runSetup,
} from "../src/mcp/setup.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli.mjs");
const STDIO_ENTRY = path.join(REPO_ROOT, "src", "mcp", "stdio.mjs");

function normPath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function extractTomlSection(tomlText, headerRegex) {
  const match = headerRegex.exec(tomlText);
  if (!match) return "";
  const start = match.index;
  const rest = tomlText.slice(start + match[0].length);
  const nextHeader = /\r?\n\[[^\]]+\]/.exec(rest);
  return nextHeader ? tomlText.slice(start, start + match[0].length + nextHeader.index) : tomlText.slice(start);
}

function parseMcpFrames(buf) {
  const frames = [];
  let rest = buf;
  while (rest.length > 0) {
    const head = rest.subarray(0, Math.min(rest.length, 64)).toString("utf8");
    if (/^Content-Length:/i.test(head)) {
      const sepIdx = rest.indexOf("\r\n\r\n");
      if (sepIdx === -1) break;
      const header = rest.subarray(0, sepIdx).toString("utf8");
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        rest = rest.subarray(sepIdx + 4);
        continue;
      }
      const len = Number(m[1]);
      const total = sepIdx + 4 + len;
      if (rest.length < total) break;
      const body = rest.subarray(sepIdx + 4, total).toString("utf8");
      rest = rest.subarray(total);
      frames.push({ framing: "content-length", msg: JSON.parse(body) });
    } else {
      const nlIdx = rest.indexOf("\n");
      if (nlIdx === -1) break;
      const line = rest.subarray(0, nlIdx).toString("utf8").trim();
      rest = rest.subarray(nlIdx + 1);
      if (!line) continue;
      frames.push({ framing: "ndjson", msg: JSON.parse(line) });
    }
  }
  return { frames, rest };
}

test("LF shebang hygiene: CLI and stdio MCP entrypoints start with LF shebang and contain no CRLF", () => {
  for (const filePath of [CLI_ENTRY, STDIO_ENTRY]) {
    const raw = fs.readFileSync(filePath);
    const text = raw.toString("utf8");
    const rel = path.relative(REPO_ROOT, filePath);
    assert.ok(
      text.startsWith("#!/usr/bin/env node\n"),
      `${rel} must start with '#!/usr/bin/env node\\n'`
    );
    assert.equal(
      raw.includes(Buffer.from("\r\n")),
      false,
      `${rel} must use pure LF line endings (no \\r\\n)`
    );
  }
});

test("Cross-OS config paths and loadNodeEnv precedence work across win32, darwin, and linux", async () => {
  assert.equal(APP_SLUG, "falconet");

  const winDir = getAppConfigDir({
    platform: "win32",
    env: { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" },
    homeDir: "C:\\Users\\demo",
  });
  assert.equal(normPath(winDir), `C:/Users/demo/AppData/Roaming/${APP_SLUG}`);

  const winEnvPath = getGlobalEnvPath({
    platform: "win32",
    env: { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" },
    homeDir: "C:\\Users\\demo",
  });
  assert.equal(normPath(winEnvPath), `C:/Users/demo/AppData/Roaming/${APP_SLUG}/.env`);

  const macDir = getAppConfigDir({
    platform: "darwin",
    env: {},
    homeDir: "/Users/demo",
  });
  assert.equal(normPath(macDir), `/Users/demo/.config/${APP_SLUG}`);

  const linuxDefaultDir = getAppConfigDir({
    platform: "linux",
    env: {},
    homeDir: "/home/demo",
  });
  assert.equal(normPath(linuxDefaultDir), `/home/demo/.config/${APP_SLUG}`);

  const linuxXdgDir = getAppConfigDir({
    platform: "linux",
    env: { XDG_CONFIG_HOME: "/srv/xdg-config" },
    homeDir: "/home/demo",
  });
  assert.equal(normPath(linuxXdgDir), `/srv/xdg-config/${APP_SLUG}`);

  const linuxEnvPath = getGlobalEnvPath({
    platform: "linux",
    env: { XDG_CONFIG_HOME: "/srv/xdg-config" },
    homeDir: "/home/demo",
  });
  assert.equal(normPath(linuxEnvPath), `/srv/xdg-config/${APP_SLUG}/.env`);

  // Verify loadNodeEnv loads extraPaths without overriding existing process.env keys
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ls-plumb-"));
  const testKeyA = "LS_PLUMB_ENV_A";
  const testKeyB = "LS_PLUMB_ENV_B";
  const prevA = process.env[testKeyA];
  const prevB = process.env[testKeyB];
  try {
    const extraEnvFile = path.join(tmpDir, "custom.env");
    fs.writeFileSync(extraEnvFile, `${testKeyA}=loaded_from_file\n${testKeyB}=file_should_not_override\n`, "utf8");
    delete process.env[testKeyA];
    process.env[testKeyB] = "kept_from_process_env";

    await loadNodeEnv([extraEnvFile], { forceReload: true });

    assert.equal(process.env[testKeyA], "loaded_from_file");
    assert.equal(process.env[testKeyB], "kept_from_process_env");
  } finally {
    if (prevA === undefined) delete process.env[testKeyA];
    else process.env[testKeyA] = prevA;
    if (prevB === undefined) delete process.env[testKeyB];
    else process.env[testKeyB] = prevB;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Stdio MCP handles concurrent newline frames, LSP Content-Length framing, and clean EOF exit", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ls-plumb-"));
  const child = spawn(process.execPath, [STDIO_ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: tmpDir,
    env: {
      ...process.env,
      FALCONET_EXPOSE_RAW_TOOLS: "0",
    },
  });

  let stdoutBuf = Buffer.alloc(0);
  let stderrText = "";
  const byId = new Map();
  const waiters = [];

  function notifyWaiters() {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].check()) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve();
      }
    }
  }

  function waitForCondition(check, timeoutMs, label) {
    if (check()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}. stderr=${stderrText}`));
      }, timeoutMs);
      waiters.push({ check, resolve, timer });
    });
  }

  child.stdout.on("data", (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    const parsed = parseMcpFrames(stdoutBuf);
    stdoutBuf = parsed.rest;
    for (const f of parsed.frames) {
      if (f.msg && f.msg.id !== undefined && f.msg.id !== null) {
        byId.set(f.msg.id, f);
      }
    }
    notifyWaiters();
  });

  child.stderr.on("data", (chunk) => {
    stderrText += chunk.toString("utf8");
  });

  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  try {
    // 1. Send initialize + ping + tools/list back-to-back in ONE write chunk (newline-delimited)
    const ndjsonChunk =
      [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      ].join("\n") + "\n";

    child.stdin.write(ndjsonChunk);

    await waitForCondition(
      () => byId.has(1) && byId.has(2) && byId.has(3),
      5000,
      "3 concurrent newline-delimited JSON-RPC responses"
    );

    const initResp = byId.get(1).msg;
    assert.equal(initResp.jsonrpc, "2.0");
    assert.equal(initResp.result.serverInfo.name, "falconet");

    const pingResp = byId.get(2).msg;
    assert.equal(pingResp.jsonrpc, "2.0");
    assert.deepEqual(pingResp.result, {});

    const toolsResp = byId.get(3).msg;
    assert.equal(toolsResp.jsonrpc, "2.0");
    assert.ok(Array.isArray(toolsResp.result.tools));
    assert.equal(toolsResp.result.tools[0].name, "fast_verified_answer");

    // 2. Send an LSP Content-Length framed ping
    const lspBody = JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" });
    const lspFrame = `Content-Length: ${Buffer.byteLength(lspBody, "utf8")}\r\n\r\n${lspBody}`;
    child.stdin.write(lspFrame);

    await waitForCondition(() => byId.has(4), 3000, "LSP Content-Length ping response");

    const lspFrameRec = byId.get(4);
    assert.equal(lspFrameRec.framing, "content-length");
    const lspResp = lspFrameRec.msg;
    assert.equal(lspResp.jsonrpc, "2.0");
    assert.equal(lspResp.id, 4);
    assert.deepEqual(lspResp.result, {});

    // 3. Close stdin (EOF) and assert clean exit code 0 within 3 seconds
    child.stdin.end();

    const exited = await Promise.race([
      exitPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`stdio.mjs did not exit within 3000ms after stdin EOF. stderr=${stderrText}`)), 3000)
      ),
    ]);

    assert.equal(exited.code, 0, `expected exit code 0 on EOF, got code=${exited.code} signal=${exited.signal}`);
    assert.equal(exited.signal, null);
  } finally {
    if (child.exitCode === null && !child.killed) {
      child.kill();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Setup, remote HTTP mode, idempotency, fenced rules, and non-destructive uninstall", async () => {
  assert.equal(typeof RULE_START_MARKER, "string");
  assert.ok(RULE_START_MARKER.length > 0);
  assert.equal(typeof RULE_END_MARKER, "string");
  assert.ok(RULE_END_MARKER.length > 0);

  const routingRule = buildAgentRoutingRule();
  assert.equal(typeof routingRule, "string");
  assert.ok(routingRule.includes("fast_verified_answer"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ls-plumb-"));
  const cwd = path.join(tmpDir, "workspace");
  const homeDir = path.join(tmpDir, "home");

  try {
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    // Direct upsertFencedRuleFile dryRun + upsert + idempotency + uninstall check
    const standaloneRuleFile = path.join(tmpDir, "STANDALONE.md");
    await upsertFencedRuleFile(standaloneRuleFile, routingRule, { dryRun: true });
    assert.equal(fs.existsSync(standaloneRuleFile), false, "dryRun must not create rule file");

    fs.writeFileSync(standaloneRuleFile, "# Header\n\nKeep top notes.\n", "utf8");
    await upsertFencedRuleFile(standaloneRuleFile, routingRule, { dryRun: false });
    const afterFirstRule = fs.readFileSync(standaloneRuleFile, "utf8");
    assert.ok(afterFirstRule.includes("Keep top notes."));
    assert.equal(countOccurrences(afterFirstRule, RULE_START_MARKER), 1);
    assert.equal(countOccurrences(afterFirstRule, RULE_END_MARKER), 1);

    await upsertFencedRuleFile(standaloneRuleFile, routingRule, { dryRun: false });
    const afterSecondRule = fs.readFileSync(standaloneRuleFile, "utf8");
    assert.equal(countOccurrences(afterSecondRule, RULE_START_MARKER), 1);
    assert.equal(countOccurrences(afterSecondRule, RULE_END_MARKER), 1);

    await upsertFencedRuleFile(standaloneRuleFile, routingRule, { uninstall: true });
    const afterUninstallRule = fs.readFileSync(standaloneRuleFile, "utf8");
    assert.ok(afterUninstallRule.includes("Keep top notes."));
    assert.equal(countOccurrences(afterUninstallRule, RULE_START_MARKER), 0);
    assert.equal(countOccurrences(afterUninstallRule, RULE_END_MARKER), 0);

    // Seed pre-existing user notes and other MCP servers in isolated workspace + homeDir
    const claudeMcpPath = path.join(cwd, ".mcp.json");
    const codexTomlPath = path.join(cwd, ".codex", "config.toml");
    const cursorMcpPath = path.join(cwd, ".cursor", "mcp.json");
    const geminiSettingsPath = path.join(cwd, ".gemini", "settings.json");
    const windsurfLocalPath = path.join(cwd, ".windsurf", "mcp.json");
    const claudeMdPath = path.join(cwd, "CLAUDE.md");
    const agentsMdPath = path.join(cwd, "AGENTS.md");

    fs.writeFileSync(
      claudeMcpPath,
      JSON.stringify({ mcpServers: { "other-server": { command: "node", args: ["other.mjs"] } } }, null, 2) + "\n",
      "utf8"
    );
    fs.mkdirSync(path.dirname(codexTomlPath), { recursive: true });
    fs.writeFileSync(
      codexTomlPath,
      'model = "gpt-5.4"\n\n[mcp_servers.other-server]\ncommand = "node"\nargs = ["other.mjs"]\n',
      "utf8"
    );
    fs.mkdirSync(path.dirname(cursorMcpPath), { recursive: true });
    fs.writeFileSync(
      cursorMcpPath,
      JSON.stringify({ mcpServers: { "other-cursor": { command: "node", args: ["cursor-other.mjs"] } } }, null, 2) + "\n",
      "utf8"
    );
    fs.mkdirSync(path.dirname(geminiSettingsPath), { recursive: true });
    fs.writeFileSync(
      geminiSettingsPath,
      JSON.stringify({ theme: "Default", mcpServers: { "other-gemini": { command: "node", args: ["gemini-other.mjs"] } } }, null, 2) + "\n",
      "utf8"
    );
    fs.mkdirSync(path.dirname(windsurfLocalPath), { recursive: true });
    fs.writeFileSync(
      windsurfLocalPath,
      JSON.stringify({ mcpServers: { "other-windsurf": { command: "node", args: ["windsurf-other.mjs"] } } }, null, 2) + "\n",
      "utf8"
    );
    fs.writeFileSync(claudeMdPath, "# Project Claude Notes\n\nKeep existing Claude instructions intact.\n", "utf8");
    fs.writeFileSync(agentsMdPath, "# Project Agent Notes\n\nKeep existing Agents instructions intact.\n", "utf8");

    const baseOpts = {
      clients: ["claude", "codex", "cursor", "windsurf", "gemini"],
      scope: "local",
      includeRules: true,
      cwd,
      homeDir,
      stdioEntry: STDIO_ENTRY,
    };

    // 1. First runSetup (local stdio)
    await runSetup(baseOpts);

    const claude1 = JSON.parse(fs.readFileSync(claudeMcpPath, "utf8"));
    assert.ok(claude1.mcpServers["other-server"]);
    assert.ok(claude1.mcpServers["falconet"]);
    assert.ok(claude1.mcpServers["falconet"].command);

    const cursor1 = JSON.parse(fs.readFileSync(cursorMcpPath, "utf8"));
    assert.ok(cursor1.mcpServers["other-cursor"]);
    assert.ok(cursor1.mcpServers["falconet"]);

    const gemini1 = JSON.parse(fs.readFileSync(geminiSettingsPath, "utf8"));
    assert.equal(gemini1.theme, "Default");
    assert.ok(gemini1.mcpServers["other-gemini"]);
    assert.ok(gemini1.mcpServers["falconet"]);

    const windsurf1 = JSON.parse(fs.readFileSync(windsurfLocalPath, "utf8"));
    assert.ok(windsurf1.mcpServers["other-windsurf"]);
    assert.ok(windsurf1.mcpServers["falconet"]);

    const codex1 = fs.readFileSync(codexTomlPath, "utf8");
    const codexSectionRe = /\[mcp_servers\.(?:"falconet"|'falconet'|falconet)\]/g;
    assert.equal((codex1.match(codexSectionRe) || []).length, 1);
    assert.ok(codex1.includes('model = "gpt-5.4"'));
    assert.ok(codex1.includes("[mcp_servers.other-server]"));

    const claudeMd1 = fs.readFileSync(claudeMdPath, "utf8");
    assert.ok(claudeMd1.includes("Keep existing Claude instructions intact."));
    assert.equal(countOccurrences(claudeMd1, RULE_START_MARKER), 1);
    assert.equal(countOccurrences(claudeMd1, RULE_END_MARKER), 1);
    assert.ok(claudeMd1.includes("fast_verified_answer"));

    const agentsMd1 = fs.readFileSync(agentsMdPath, "utf8");
    assert.ok(agentsMd1.includes("Keep existing Agents instructions intact."));
    assert.equal(countOccurrences(agentsMd1, RULE_START_MARKER), 1);
    assert.equal(countOccurrences(agentsMd1, RULE_END_MARKER), 1);
    assert.ok(agentsMd1.includes("fast_verified_answer"));

    // 2. Re-run runSetup a second time and assert idempotency (no duplicates)
    await runSetup(baseOpts);

    assert.deepEqual(JSON.parse(fs.readFileSync(claudeMcpPath, "utf8")), claude1);
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorMcpPath, "utf8")), cursor1);
    assert.deepEqual(JSON.parse(fs.readFileSync(geminiSettingsPath, "utf8")), gemini1);
    assert.deepEqual(JSON.parse(fs.readFileSync(windsurfLocalPath, "utf8")), windsurf1);

    const codex2 = fs.readFileSync(codexTomlPath, "utf8");
    assert.equal((codex2.match(codexSectionRe) || []).length, 1, "Codex TOML must not duplicate falconet section");
    assert.equal(countOccurrences(codex2, "[mcp_servers.other-server]"), 1);

    const claudeMd2 = fs.readFileSync(claudeMdPath, "utf8");
    assert.equal(countOccurrences(claudeMd2, RULE_START_MARKER), 1, "CLAUDE.md must not duplicate fenced rule block");
    assert.equal(countOccurrences(claudeMd2, RULE_END_MARKER), 1);

    const agentsMd2 = fs.readFileSync(agentsMdPath, "utf8");
    assert.equal(countOccurrences(agentsMd2, RULE_START_MARKER), 1, "AGENTS.md must not duplicate fenced rule block");
    assert.equal(countOccurrences(agentsMd2, RULE_END_MARKER), 1);

    // 3. Remote Streamable HTTP mode
    const remoteUrl = "https://demo.example/mcp";
    await runSetup({ ...baseOpts, httpUrl: remoteUrl });

    for (const [label, filePath] of [
      ["claude", claudeMcpPath],
      ["cursor", cursorMcpPath],
      ["gemini", geminiSettingsPath],
      ["windsurf", windsurfLocalPath],
    ]) {
      const cfg = JSON.parse(fs.readFileSync(filePath, "utf8"));
      const entry = cfg.mcpServers["falconet"];
      assert.ok(entry, `${label} config must contain falconet entry in HTTP mode`);
      const directUrl = entry.url || entry.httpUrl || entry.serverUrl;
      assert.ok(
        directUrl === remoteUrl || JSON.stringify(entry).includes(remoteUrl),
        `${label} HTTP config must reference ${remoteUrl}`
      );
    }

    const codexHttp = fs.readFileSync(codexTomlPath, "utf8");
    assert.equal((codexHttp.match(codexSectionRe) || []).length, 1);
    const codexLsSection = extractTomlSection(
      codexHttp,
      /\[mcp_servers\.(?:"falconet"|'falconet'|falconet)\]/
    );
    assert.ok(
      codexLsSection.includes(remoteUrl),
      `Codex TOML falconet section must contain ${remoteUrl}`
    );
    assert.ok(codexHttp.includes("[mcp_servers.other-server]"));

    // 4. Uninstall cleanly while preserving pre-existing user notes and other MCP servers
    await runSetup({ ...baseOpts, uninstall: true });

    const claudeAfter = JSON.parse(fs.readFileSync(claudeMcpPath, "utf8"));
    assert.equal(claudeAfter.mcpServers["falconet"], undefined);
    assert.deepEqual(claudeAfter.mcpServers["other-server"], { command: "node", args: ["other.mjs"] });

    const cursorAfter = JSON.parse(fs.readFileSync(cursorMcpPath, "utf8"));
    assert.equal(cursorAfter.mcpServers["falconet"], undefined);
    assert.deepEqual(cursorAfter.mcpServers["other-cursor"], { command: "node", args: ["cursor-other.mjs"] });

    const geminiAfter = JSON.parse(fs.readFileSync(geminiSettingsPath, "utf8"));
    assert.equal(geminiAfter.theme, "Default");
    assert.equal(geminiAfter.mcpServers["falconet"], undefined);
    assert.deepEqual(geminiAfter.mcpServers["other-gemini"], { command: "node", args: ["gemini-other.mjs"] });

    const windsurfAfter = JSON.parse(fs.readFileSync(windsurfLocalPath, "utf8"));
    assert.equal(windsurfAfter.mcpServers["falconet"], undefined);
    assert.deepEqual(windsurfAfter.mcpServers["other-windsurf"], { command: "node", args: ["windsurf-other.mjs"] });

    const codexAfter = fs.readFileSync(codexTomlPath, "utf8");
    assert.equal((codexAfter.match(codexSectionRe) || []).length, 0, "Codex TOML must remove falconet section");
    assert.ok(codexAfter.includes('model = "gpt-5.4"'));
    assert.ok(codexAfter.includes("[mcp_servers.other-server]"));
    assert.ok(codexAfter.includes('args = ["other.mjs"]'));

    const claudeMdAfter = fs.readFileSync(claudeMdPath, "utf8");
    assert.equal(countOccurrences(claudeMdAfter, RULE_START_MARKER), 0);
    assert.equal(countOccurrences(claudeMdAfter, RULE_END_MARKER), 0);
    assert.ok(claudeMdAfter.includes("Keep existing Claude instructions intact."));

    const agentsMdAfter = fs.readFileSync(agentsMdPath, "utf8");
    assert.equal(countOccurrences(agentsMdAfter, RULE_START_MARKER), 0);
    assert.equal(countOccurrences(agentsMdAfter, RULE_END_MARKER), 0);
    assert.ok(agentsMdAfter.includes("Keep existing Agents instructions intact."));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
