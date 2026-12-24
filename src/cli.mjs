#!/usr/bin/env node
/**
 * Falconet CLI (`src/cli.mjs`).
 *
 * Commands:
 *   falconet setup [--client claude,codex|all] [--scope global|local] [--http <url>] [--npx] [--no-rules] [--dry-run] [--json]
 *   falconet install [--client claude,codex|all] [--scope global|local] [--http <url>] [--npx] [--no-rules] [--dry-run] [--json]
 *   falconet uninstall [--client claude,codex|all] [--scope global|local] [--no-rules] [--dry-run] [--json]
 *   falconet ask "<question>" [--mode auto|instant|standard|deep] [--adapters edgar,osv] [--json]
 *   falconet search "<query>" [--max 8] [--adapters openalex] [--json]
 *   falconet fetch "<url>"
 *   falconet providers [--json]
 *   falconet sources
 *   falconet doctor [--json]
 *   falconet mcp
 *   falconet serve [--port 8790]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { inspectCustomSources } from "./adapters/custom_sources.mjs";
import { parseLocalDocsDirs } from "./adapters/local_docs.mjs";
import { resolveDecisionModels } from "./core/decisions.mjs";
import { getGlobalEnvPath, loadNodeEnv, resolveRuntimeKeys } from "./core/env.mjs";
import { LLM_PROVIDER_CATALOG, resolveLlmBackend } from "./core/llm.mjs";
import { ask, fetchPage, listAdapters, search } from "./engine/pipeline.mjs";
import { startLocalHttpServer } from "./mcp/http.mjs";
import { runSetup } from "./mcp/setup.mjs";
import { detectConfiguredSearchProviders } from "./search/providers.mjs";

await loadNodeEnv();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STDIO_ENTRY = path.join(HERE, "mcp", "stdio.mjs").replace(/\\/g, "/");
const CLI_ENTRY = path.join(HERE, "cli.mjs").replace(/\\/g, "/");
const isEphemeralNpx = /(?:^|\/)_npx\//i.test(STDIO_ENTRY);

const SEARCH_PROVIDER_SPECS = [
  {
    id: "keenable",
    label: "Keenable",
    envVar: "KEENABLE_API_KEY",
    keylessOk: true,
    isConfigured: (k) => Boolean(k.keenableKey),
    notes: "Keyless /v1/search/public works out of the box; optional key raises rate limits",
  },
  {
    id: "parallel",
    label: "Parallel",
    envVar: "PARALLEL_API_KEY",
    keylessOk: false,
    isConfigured: (k) => Boolean(k.parallelKey),
    notes: "Fast multi-query /v1/search ($0.001/call, ~690ms p50)",
  },
  {
    id: "exa",
    label: "Exa",
    envVar: "EXA_API_KEY",
    keylessOk: false,
    isConfigured: (k) => Boolean(k.exaKey),
    notes: "Neural + keyword semantic search with clean text highlights",
  },
  {
    id: "tavily",
    label: "Tavily",
    envVar: "TAVILY_API_KEY",
    keylessOk: false,
    isConfigured: (k) => Boolean(k.tavilyKey),
    notes: "AI-optimized web search API",
  },
  {
    id: "brave",
    label: "Brave Search",
    envVar: "BRAVE_API_KEY",
    keylessOk: false,
    isConfigured: (k) => Boolean(k.braveKey),
    notes: "Independent Brave Web Search index",
  },
  {
    id: "linkup",
    label: "Linkup",
    envVar: "LINKUP_API_KEY",
    keylessOk: false,
    isConfigured: (k) => Boolean(k.linkupKey),
    notes: "Deep web sourcing and search results API",
  },
  {
    id: "perplexity",
    label: "Perplexity Search",
    envVar: "PERPLEXITY_API_KEY",
    keylessOk: false,
    isConfigured: (k) => Boolean(k.perplexityKey),
    notes: "Perplexity Search API ranked web snippets",
  },
  {
    id: "serper",
    label: "Serper",
    envVar: "SERPER_API_KEY",
    keylessOk: false,
    isConfigured: (k) => Boolean(k.serperKey),
    notes: "Fast Google SERP JSON results via Serper.dev",
  },
  {
    id: "searxng",
    label: "SearXNG (Self-Hosted)",
    envVar: "SEARXNG_URL",
    keylessOk: false,
    isConfigured: (k) => Boolean(k.searxngUrl),
    notes: "Self-hosted SearXNG JSON metasearch instance",
  },
];

function safeDisplayOrigin(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "") || ""}`;
  } catch {
    return "[invalid-url]";
  }
}

function isLlmProviderConfigured(id, keys) {
  if (id === "openrouter") return Boolean(keys.openrouterKey);
  if (id === "openai") return Boolean(keys.openaiKey);
  if (id === "anthropic") return Boolean(keys.anthropicKey);
  if (id === "gemini") return Boolean(keys.geminiKey);
  if (id === "ollama") return Boolean(keys.ollamaHost || keys.llmProvider === "ollama");
  if (id === "custom") return Boolean(keys.llmBaseUrl);
  return false;
}

function buildProvidersReport(keys) {
  const activeLlm = resolveLlmBackend(keys);
  const llmBackends = LLM_PROVIDER_CATALOG.map((p) => {
    const configured = isLlmProviderConfigured(p.id, keys);
    const active = Boolean(activeLlm && activeLlm.provider === p.id);
    return {
      id: p.id,
      label: p.label,
      wire: active ? activeLlm.wire : p.wire,
      envVars: p.envVars,
      defaultModel: active ? activeLlm.defaultModel : p.defaultModel,
      status: active ? "active" : configured ? "configured" : "not set",
      configured,
      active,
      notes: p.notes,
    };
  });

  const searchProviders = SEARCH_PROVIDER_SPECS.map((s) => {
    const configured = s.isConfigured(keys);
    return {
      id: s.id,
      label: s.label,
      envVar: s.envVar,
      status: configured ? "configured" : s.keylessOk ? "ready (keyless)" : "not set",
      configured: configured || s.keylessOk,
      hasKey: configured,
      keylessOk: s.keylessOk,
      notes: s.notes,
    };
  });

  const adapters = listAdapters().map((a) => {
    const hasOptKey =
      a.optionalKey === "GITHUB_TOKEN"
        ? Boolean(keys.githubToken)
        : a.optionalKey === "COURTLISTENER_API_TOKEN"
          ? Boolean(keys.courtlistenerToken)
          : a.optionalKey === "STACKEXCHANGE_KEY"
            ? Boolean(keys.stackexchangeKey)
            : false;
    return {
      ...a,
      status: a.zeroKey
        ? hasOptKey
          ? "configured (zero-key + token)"
          : "ready (zero-key)"
        : hasOptKey
          ? "configured"
          : "not set (optional)",
    };
  });

  return {
    activeLlm: activeLlm
      ? {
          provider: activeLlm.provider,
          wire: activeLlm.wire,
          model: activeLlm.defaultModel,
          endpoint: safeDisplayOrigin(activeLlm.baseUrl),
        }
      : null,
    llmBackends,
    searchProviders,
    adapters,
    searchOverride: keys.searchProviders || "",
    webStrategy: keys.webStrategy,
  };
}

const argv = process.argv.slice(2);
const cmd = (argv[0] || "help").toLowerCase();

function flagVal(name, fallback = "") {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      return String(argv[i + 1]);
    }
    if (argv[i].startsWith(prefix)) {
      return String(argv[i].slice(prefix.length));
    }
  }
  return fallback;
}
const hasFlag = (name) => argv.includes(name);
const hasOptFlag = (name) => argv.includes(name) || argv.some((a) => a.startsWith(`${name}=`));

function positionalText() {
  const out = [];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      if (["--mode", "--adapters", "--max", "--port", "--client", "--clients", "--scope", "--http"].includes(argv[i])) i++;
      continue;
    }
    out.push(argv[i]);
  }
  return out.join(" ").trim();
}

if (cmd === "setup" || cmd === "install" || cmd === "uninstall") {
  const uninstall = cmd === "uninstall";
  const dryRun = hasFlag("--dry-run");
  const jsonMode = hasFlag("--json");
  const includeRules = !hasFlag("--no-rules");
  const useNpx = hasFlag("--npx") || (isEphemeralNpx && !hasFlag("--local-path"));
  const allowInsecureHttp = hasFlag("--allow-insecure-http");
  const clientSpec = flagVal("--client", flagVal("--clients", "claude,codex"));
  const scope = flagVal("--scope", "global");
  const httpUrl = flagVal("--http", "");

  try {
    if (hasOptFlag("--http") && !httpUrl && !uninstall) {
      throw new Error("--http requires a valid http:// or https:// URL.");
    }
    const report = runSetup({
      clients: clientSpec,
      scope,
      mode: httpUrl ? "http" : "stdio",
      httpUrl,
      useNpx,
      allowInsecureHttp,
      includeRules,
      dryRun,
      uninstall,
      stdioEntry: STDIO_ENTRY,
    });
    if (jsonMode) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const title = `Falconet ${uninstall ? "Uninstall" : "Setup"}${dryRun ? " [DRY RUN]" : ""}`;
      console.log(title);
      console.log("-".repeat(title.length));
      console.log(`  Action:     ${uninstall ? "uninstall" : "install"}`);
      console.log(`  Scope:      ${report.scope}`);
      if (report.transport === "http") {
        console.log(`  Transport:  http (${report.target.url})`);
      } else {
        console.log(`  Transport:  stdio (${report.target.command} ${report.target.args.join(" ")})`);
      }
      console.log(`  Clients:    ${report.clients.join(", ")}`);
      console.log("");
      console.log("MCP Client Configs:");
      for (const item of report.changes) {
        const badge = `[${item.action}]`.padEnd(12);
        console.log(`  ${badge} ${item.client.padEnd(10)} ${item.filePath}`);
      }
      console.log("");
      console.log("Agent Routing Rules:");
      if (!includeRules) {
        console.log("  [skipped]    --no-rules flag set");
      } else if (report.ruleChanges.length === 0) {
        console.log("  [none]       no global rule file for selected clients (use --scope local for ./AGENTS.md)");
      } else {
        for (const item of report.ruleChanges) {
          const badge = `[${item.action}]`.padEnd(12);
          console.log(`  ${badge} ${item.clients.join(",").padEnd(10)} ${item.filePath}`);
        }
      }
      if (report.nextSteps.length > 0) {
        console.log("");
        console.log("Next Steps:");
        for (const step of report.nextSteps) {
          console.log(`  - ${step}`);
        }
      }
    }
  } catch (err) {
    const message = String(err?.message || err);
    if (jsonMode) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      console.error(`Error: ${message}`);
    }
    process.exit(1);
  }
} else if (cmd === "mcp") {
  await import("./mcp/stdio.mjs");
} else if (cmd === "serve") {
  const port = Number(flagVal("--port", "8790")) || 8790;
  await startLocalHttpServer({ port });
  console.log(`falconet Streamable HTTP MCP listening on http://127.0.0.1:${port}/mcp`);
} else if (cmd === "sources") {
  const keys = resolveRuntimeKeys();
  for (const a of listAdapters()) {
    console.log(`${a.slug.padEnd(18)} [${a.lane.padEnd(10)}] ${a.label}${a.zeroKey ? " (zero-key)" : ` (optional: ${a.optionalKey})`}`);
  }
  const localDirs = parseLocalDocsDirs(keys.localDocsDir);
  if (localDirs.length) {
    console.log(`local_docs         [local     ] Local Markdown/Docs BM25 (${localDirs.length} dir${localDirs.length === 1 ? "" : "s"} configured)`);
  }
  const custom = await inspectCustomSources();
  for (const s of custom.sources) {
    console.log(`custom:${s.slug.padEnd(11)} [custom    ] ${s.label} (${s.method} ${s.endpoint})`);
  }
} else if (cmd === "providers") {
  const keys = resolveRuntimeKeys();
  const report = buildProvidersReport(keys);
  if (hasFlag("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const zeroKeyCount = report.adapters.filter((a) => a.zeroKey).length;
    console.log("LLM Backends (6 supported - auto-detected or set FALCONET_LLM_PROVIDER):");
    for (const p of report.llmBackends) {
      const badge = p.active ? "[ACTIVE]    " : p.configured ? "[configured]" : "[not set]   ";
      console.log(`  ${badge} ${p.id.padEnd(11)} wire=${p.wire.padEnd(16)} model=${p.defaultModel.padEnd(21)} env=${p.envVars.join("/")}`);
    }
    console.log("");
    console.log("Web Search Providers (9 supported - set any keys or FALCONET_SEARCH_PROVIDERS):");
    for (const s of report.searchProviders) {
      const badge = s.hasKey ? "[configured]" : s.keylessOk ? "[keyless ok]" : "[not set]   ";
      console.log(`  ${badge} ${s.id.padEnd(11)} env=${s.envVar.padEnd(20)} ${s.notes}`);
    }
    if (report.searchOverride) {
      console.log(`  Active FALCONET_SEARCH_PROVIDERS override: ${report.searchOverride}`);
    }
    console.log("");
    console.log(`Structured Primary-Data Adapters (${zeroKeyCount} zero-key, ${report.adapters.length} total):`);
    for (const a of report.adapters) {
      const badge = a.zeroKey ? "[zero-key]  " : a.status === "configured" ? "[configured]" : "[optional]  ";
      console.log(`  ${badge} ${a.slug.padEnd(18)} [${a.lane.padEnd(10)}] ${a.label}`);
    }
  }
} else if (cmd === "doctor") {
  const keys = resolveRuntimeKeys();
  const report = buildProvidersReport(keys);
  const nodeVersion = process.versions?.node || "unknown";
  const nodeMajor = Number(String(nodeVersion).split(".")[0] || 0);
  const nodeOk = nodeMajor >= 20;
  const stdioReady = fs.existsSync(path.join(HERE, "mcp", "stdio.mjs"));
  const httpReady = fs.existsSync(path.join(HERE, "mcp", "http.mjs"));
  const configuredSearch = detectConfiguredSearchProviders(keys);
  const keyedSearch = report.searchProviders.filter((s) => s.hasKey).map((s) => s.id);
  const zeroKeyAdapters = report.adapters.filter((a) => a.zeroKey).length;
  const localDirs = parseLocalDocsDirs(keys.localDocsDir);
  const customInfo = await inspectCustomSources();
  const routeDecisionModel = resolveDecisionModels("routing", keys)[0];
  const filterDecisionModel = resolveDecisionModels("filter", keys)[0];
  let decisionMode = "";
  if (keys.decisionMode === "heuristic") {
    decisionMode = "Heuristic <1ms lane router + BM25/authority filter (FALCONET_DECISION_MODE=heuristic)";
  } else if (keys.decisionMode === "llm") {
    const llmDecModel =
      (keys.decisionModelExplicit && keys.decisionModel) || report.activeLlm?.model || "active-llm";
    decisionMode = `LLM decision mode (${report.activeLlm?.provider || "auto"}: ${llmDecModel})`;
  } else if (keys.decisionsUrl) {
    decisionMode = `Custom Decisions API (${safeDisplayOrigin(keys.decisionsUrl)}: ${routeDecisionModel} / ${filterDecisionModel})`;
  } else if (keys.openrouterKey) {
    decisionMode = `OpenRouter Decisions API (${routeDecisionModel} / ${filterDecisionModel})`;
  } else {
    decisionMode = "Heuristic <1ms lane router + BM25/authority filter (zero OpenRouter key needed)";
  }

  const globalEnvPath = getGlobalEnvPath();
  const npxMcpSnippet = process.platform === "win32" ? "cmd /c npx -y falconet mcp" : "npx -y falconet mcp";
  const snippets = isEphemeralNpx
    ? {
        claudeCode: `claude mcp add -s user falconet -- ${npxMcpSnippet}`,
        codexCli: `codex mcp add falconet -- ${npxMcpSnippet}`,
        localHttp: "npx -y falconet serve --port 8790",
      }
    : {
        claudeCode: `claude mcp add -s user falconet -- node "${STDIO_ENTRY}"`,
        codexCli: `codex mcp add falconet -- node "${STDIO_ENTRY}"`,
        localHttp: `node "${CLI_ENTRY}" serve --port 8790`,
      };

  if (hasFlag("--json")) {
    console.log(
      JSON.stringify(
        {
          ok: nodeOk && Boolean(report.activeLlm) && stdioReady,
          node: { version: nodeVersion, ok: nodeOk, required: ">=20.0.0" },
          globalEnvPath,
          llm: report.activeLlm,
          decisionGate: {
            openrouterEnabled: Boolean(keys.openrouterKey),
            customEndpoint: keys.decisionsUrl ? safeDisplayOrigin(keys.decisionsUrl) : null,
            configuredMode: keys.decisionMode,
            routeModel: routeDecisionModel,
            filterModel: filterDecisionModel,
            mode: decisionMode,
          },
          search: {
            active: configuredSearch,
            keyed: keyedSearch,
            webStrategy: keys.webStrategy,
            override: keys.searchProviders || null,
          },
          adapters: {
            zeroKey: zeroKeyAdapters,
            total: report.adapters.length,
            localDocsDirs: localDirs.length,
            customSources: customInfo.sources.map((s) => s.slug),
          },
          mcp: { stdioReady, httpReady, primaryTool: "fast_verified_answer" },
          installSnippets: snippets,
        },
        null,
        2
      )
    );
  } else {
    console.log("Falconet Doctor");
    console.log("---------------");
    console.log(`  Runtime:          Node v${nodeVersion} ${nodeOk ? "[PASS]" : "[FAIL: Node >= 20 required]"} (pure ESM, 0 runtime deps)`);
    if (report.activeLlm) {
      console.log(
        `  Active LLM:       ${report.activeLlm.provider} (wire=${report.activeLlm.wire}, model=${report.activeLlm.model}, endpoint=${report.activeLlm.endpoint}) [PASS]`
      );
    } else {
      console.log(
        "  Active LLM:       NONE [MISSING] - set ANY of OPENROUTER_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, OLLAMA_HOST, or FALCONET_LLM_BASE_URL"
      );
    }
    console.log(`  Decision Gate:    ${decisionMode}`);
    console.log(
      `  Search Providers: ${configuredSearch.join(", ")} (${keyedSearch.length} keyed, keyless Keenable active; strategy=${keys.webStrategy})`
    );
    console.log(`  Structured APIs:  ${zeroKeyAdapters} zero-key adapters ready (${report.adapters.length} total)`);
    if (localDirs.length || customInfo.sources.length) {
      const extras = [
        localDirs.length ? `local_docs=${localDirs.length} dir(s)` : "",
        customInfo.sources.length ? `custom_http=[${customInfo.sources.map((s) => s.slug).join(", ")}]` : "",
      ]
        .filter(Boolean)
        .join(", ");
      console.log(`  Custom Sources:   ${extras}`);
    }
    console.log(`  MCP Readiness:    stdio=${stdioReady ? "ready" : "missing"}, http=${httpReady ? "ready" : "missing"}, tool=fast_verified_answer`);
    console.log(`  Global .env: ${globalEnvPath}`);
    console.log("");
    console.log("1-Line MCP Install Snippets:");
    console.log(`  Claude Code: ${snippets.claudeCode}`);
    console.log(`  Codex CLI:   ${snippets.codexCli}`);
    console.log(`  Local HTTP:  ${snippets.localHttp}`);
    console.log("");
    console.log(`Tip: Run \`falconet providers\` to inspect all 6 LLM backends, 9 search providers, and ${zeroKeyAdapters} zero-key adapters.`);
  }
} else if (cmd === "ask") {
  const q = positionalText();
  if (!q) {
    console.error("Usage: falconet ask \"<question>\" [--mode auto|instant|standard|deep] [--adapters a,b] [--json]");
    process.exit(1);
  }
  const adapters = flagVal("--adapters", "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const res = await ask({
    question: q,
    mode: flagVal("--mode", "auto"),
    adapters,
    useL1: !hasFlag("--no-l1"),
    bypassCache: hasFlag("--no-cache"),
  });
  console.log(hasFlag("--json") ? JSON.stringify(res, null, 2) : res.formatted);
} else if (cmd === "search") {
  const q = positionalText();
  if (!q) {
    console.error("Usage: falconet search \"<query>\" [--max 8] [--adapters a,b] [--json]");
    process.exit(1);
  }
  const adapters = flagVal("--adapters", "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const res = await search({
    query: q,
    maxResults: Number(flagVal("--max", "8")) || 8,
    adapters,
  });
  console.log(hasFlag("--json") ? JSON.stringify(res, null, 2) : res.formatted);
} else if (cmd === "fetch") {
  const u = positionalText();
  if (!u) {
    console.error("Usage: falconet fetch \"<url>\"");
    process.exit(1);
  }
  const res = await fetchPage({ url: u });
  console.log(hasFlag("--json") ? JSON.stringify(res, null, 2) : `${res.title}\n${res.url}\n\n${res.text}`);
} else if (cmd === "--version" || cmd === "-v") {
  console.log("falconet v0.1.0");
  process.exit(0);
} else if (cmd === "help" || cmd === "--help" || cmd === "-h") {
  console.log(`falconet v0.1.0

Usage:
  falconet setup [options]      # Register MCP server + inject CLAUDE.md/AGENTS.md rule (alias: install)
  falconet uninstall [options]  # Remove MCP server entry + fenced routing rule
    Options: --client claude|codex|cursor|windsurf|gemini|all (default: claude,codex)
             --scope global|local (default: global)
             --http <url>    Configure remote Streamable HTTP MCP instead of local stdio
             --allow-insecure-http  Allow non-localhost http:// URL with --http
             --npx           Configure via "npx -y falconet mcp" (auto-enabled when run from npx)
             --local-path    Force absolute node path even when run from npx
             --no-rules      Skip CLAUDE.md / AGENTS.md routing rule updates
             --dry-run       Preview changes without writing files
             --json          Emit structured JSON output
  falconet ask "<question>" [--mode auto|instant|standard|deep] [--adapters edgar,osv] [--json]
  falconet search "<query>" [--max 8] [--adapters openalex] [--json]
  falconet fetch "<url>"
  falconet providers [--json]   # Show configured LLM backends, search APIs, and structured adapters
  falconet sources              # List structured primary-data adapters
  falconet doctor [--json]      # Run live environment check and print MCP install commands
  falconet mcp                  # Start stdio MCP server
  falconet serve [--port 8790]  # Start Streamable HTTP MCP server
  falconet --version            # Print version and exit
  falconet --help               # Show this usage guide`);
  process.exit(0);
} else {
  console.error(`Unknown command: ${cmd}\nRun "falconet --help" for usage.`);
  process.exit(1);
}
