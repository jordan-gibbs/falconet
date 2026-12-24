/**
 * Pure Web-standard MCP JSON-RPC 2.0 Handler (`src/mcp/handler.mjs`).
 *
 * Zero Node dependencies: powers both local stdio (`src/mcp/stdio.mjs`) and
 * Streamable HTTP / Cloudflare Workers (`src/mcp/http.mjs`).
 */
import { ask, askBatch, fetchPage, listAdapters, search } from "../engine/pipeline.mjs";
import { validateAskPayload } from "../core/auth.mjs";
import { getEnv } from "../core/env.mjs";
import { clipMultiline, fenceUntrusted } from "../core/utils.mjs";

const MAX_SEARCH_QUERY_CHARS = 2500;
const MIN_SEARCH_RESULTS = 1;
const MAX_SEARCH_RESULTS = 12;
const MIN_FETCH_CHARS = 500;
const MAX_FETCH_CHARS = 16000;

function isRawToolsExposed(env) {
  return ["1", "true", "yes"].includes(getEnv("FALCONET_EXPOSE_RAW_TOOLS", env, "").toLowerCase());
}

function clampInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export const MCP_SERVER_INFO = {
  name: "falconet",
  version: "0.1.0",
};

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export const PRIMARY_TOOL_DEF = {
  name: "fast_verified_answer",
  description:
    "Falconet ultra-fast verified web + primary-data answer in ONE call (~2-4s, ~500-900 token verified payload). For a single cohesive technical decision, comparison, or architecture question, pass the FULL problem context in `question` (do NOT split one problem into narrow sub-questions, because full problem context lets our verifier catch obsolete premises and paradigm shifts). Use `questions[]` ONLY for 2-5 genuinely independent lookups (e.g., 3 unrelated companies, packages, or CVEs). Fans out concurrently across configured web search APIs (Parallel, Keenable, Exa, Tavily, Brave, Linkup, Perplexity, Serper, SearXNG), optional local docs / custom HTTP sources / L1 cartridges, and 22 zero-key primary & community APIs (SEC EDGAR, Federal Register, Treasury Fiscal, USAspending, OSV CVEs, GitHub, npm/PyPI/crates/deps.dev, HuggingFace, Hacker News, Stack Exchange, OpenAlex, Crossref, arXiv, PubMed, EuropePMC, ClinicalTrials, OpenFDA, World Bank, DBnomics, Wikidata, Wikipedia), prunes noise via System-1 decision models, synthesizes via your configured fast LLM, and verifies every quote and number deterministically.",
  inputSchema: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description:
          "Single specific question needing live web facts, post-cutoff 2025-2026+ updates, or primary structured data. For a single cohesive technical decision, comparison, or architecture question, pass the FULL problem context here (do NOT split one problem into narrow sub-questions, because full problem context lets our verifier catch obsolete premises and paradigm shifts).",
      },
      questions: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 5,
        description:
          "Use ONLY for 2-5 genuinely independent lookups executed concurrently in ONE call (e.g., 3 unrelated companies, packages, or CVEs). Do NOT split a single cohesive technical decision, comparison, or architecture problem into narrow sub-questions; pass the full problem context in `question` instead.",
      },
      mode: {
        type: "string",
        enum: ["auto", "instant", "standard", "deep"],
        description: "Retrieval depth. 'auto' (default) lets a ~200ms decision model pick; 'instant' forces single-hop speed; 'deep' enables richer search + hop-2 verification.",
      },
      adapters: {
        type: "array",
        items: { type: "string" },
        description: "Optional explicit structured adapter slugs (e.g. ['edgar'], ['federal_register'], ['osv'], ['openalex']). Leave empty for automatic routing.",
      },
      bypass_cache: {
        type: "boolean",
        description: "Set true to skip the warm cache and force fresh retrieval.",
      },
    },
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

export const TOOL_DEFINITIONS = [
  PRIMARY_TOOL_DEF,
  {
    name: "fast_wide_search",
    description:
      "FALLBACK ONLY: Do NOT call this unless fast_verified_answer returned status=partial or not_found and you specifically need raw passages. Returns ranked excerpts from Keenable + Parallel + 22 structured APIs.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Search query or topic." },
        max_results: { type: "integer", minimum: 1, maximum: 12, description: "Max vetted results to return (default 8)." },
        adapters: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit structured adapter slugs.",
        },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "fast_fetch_page",
    description:
      "FALLBACK ONLY: Do NOT call this unless fast_verified_answer missed a specific URL's body text. Fetches a single public URL into clean Markdown via Keenable /v1/fetch.",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", description: "Public HTTP/HTTPS URL to fetch." },
        max_chars: { type: "integer", minimum: 500, maximum: 16000, description: "Max characters to return (default 6000)." },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

const TOOL_ALIASES = {
  ask: "fast_verified_answer",
  answer: "fast_verified_answer",
  search: "fast_wide_search",
  fetch: "fast_fetch_page",
};

export async function handleMcpRequest(msg, { env = null, ctx = null, cache = undefined, fetchImpl = fetch } = {}) {
  if (!msg || typeof msg !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } };
  }

  const { id, method, params } = msg;

  // Notifications have no id and need no response
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: MCP_SERVER_INFO,
        instructions:
          "Use fast_verified_answer ONCE for any question needing live web facts, post-cutoff 2025-2026+ changes, pricing, releases, SEC filings, federal regulations, CVEs, clinical trials, FDA labels, scholarly papers, or macro stats. For a single cohesive technical decision, comparison, or architecture question, pass the FULL problem context in question (do NOT split one problem into narrow sub-questions, because full problem context lets our verifier catch obsolete premises and paradigm shifts). Use questions[] ONLY for 2-5 genuinely independent lookups (e.g., 3 unrelated companies, packages, or CVEs). It runs wide multi-index retrieval, decision-model noise filtering, adaptive follow-up fetches, and verbatim quote verification internally and returns a complete ~600-token verified packet. When status=answered and complete=yes, answer the user directly without extra search or fetch calls.",
      },
    };
  }

  if (method === "tools/list") {
    const exposeRaw = isRawToolsExposed(env);
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: exposeRaw ? TOOL_DEFINITIONS : [PRIMARY_TOOL_DEF] },
    };
  }

  if (method === "tools/call") {
    const rawName = String(params?.name || "").trim();
    const toolName = TOOL_ALIASES[rawName] || rawName;
    const rawArgs = params?.arguments;
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};

    try {
      if (toolName === "fast_verified_answer") {
        const valid = validateAskPayload(rawArgs === undefined ? {} : rawArgs);
        if (!valid.ok) {
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: `Error: ${valid.error}` }], isError: true },
          };
        }
        const hasBatch = Array.isArray(args.questions) && args.questions.filter(Boolean).length > 1;
        const cacheOpt = cache !== undefined ? { cache } : {};
        const res = hasBatch
          ? await askBatch({
              questions: args.questions,
              mode: String(args.mode || "auto"),
              adapters: Array.isArray(args.adapters) ? args.adapters : [],
              bypassCache: Boolean(args.bypass_cache),
              env,
              ctx,
              ...cacheOpt,
              fetchImpl,
            })
          : await ask({
              question: String(
                (Array.isArray(args.questions) && args.questions[0]) || args.question || args.query || ""
              ),
              mode: String(args.mode || "auto"),
              adapters: Array.isArray(args.adapters) ? args.adapters : [],
              bypassCache: Boolean(args.bypass_cache),
              env,
              ctx,
              ...cacheOpt,
              fetchImpl,
            });
        if (!res.ok) {
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: `Error: ${res.error || "ask_failed"}` }], isError: true },
          };
        }
        const totalCost = Number(res.telemetry?.total_cost_usd ?? 0);
        const totalMs = Number(res.telemetry?.total_ms ?? 0);
        const count = Number(res.telemetry?.count ?? (res.batch && Array.isArray(res.items) ? res.items.length : 1));
        const cacheHit = Boolean(
          res.telemetry?.cache_hit ||
            (res.batch && Array.isArray(res.items) && res.items.length > 0 && res.items.every((it) => it?.telemetry?.cache_hit))
        );
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: res.formatted }],
            _meta: {
              tokens_saved_est: Number(res.telemetry?.frontier_tokens_saved_est ?? 0),
              cogs_usd: totalCost,
              total_cost_usd: totalCost,
              wall_ms: totalMs,
              total_ms: totalMs,
              returned_tokens_est: Number(res.telemetry?.returned_tokens_est ?? 0),
              adapters_used: Array.isArray(res.telemetry?.adapters_used) ? res.telemetry.adapters_used : [],
              count,
              cache_hit: cacheHit,
              mode: String(res.mode || args.mode || "auto"),
              _metrics_recorded: Boolean(res.telemetry?._metrics_recorded),
            },
          },
        };
      }

      if (toolName === "fast_wide_search") {
        if (!isRawToolsExposed(env)) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: "Tool disabled (set FALCONET_EXPOSE_RAW_TOOLS=1 to enable raw fallback tools)",
            },
          };
        }
        const rawQuery = args.query !== undefined ? args.query : args.question;
        const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
        if (!query) {
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "Error: query is required" }], isError: true },
          };
        }
        if (query.length > MAX_SEARCH_QUERY_CHARS) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Error: query exceeds maximum length of ${MAX_SEARCH_QUERY_CHARS} characters` }],
              isError: true,
            },
          };
        }
        const maxResults = clampInt(args.max_results, 8, MIN_SEARCH_RESULTS, MAX_SEARCH_RESULTS);
        const res = await search({
          query,
          maxResults,
          adapters: Array.isArray(args.adapters) ? args.adapters : [],
          env,
          fetchImpl,
        });
        if (!res.ok) {
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: `Error: ${res.error || "search_failed"}` }], isError: true },
          };
        }
        const totalCost = Number(res.telemetry?.total_cost_usd ?? 0);
        const totalMs = Number(res.telemetry?.total_ms ?? 0);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: res.formatted }],
            _meta: {
              cogs_usd: totalCost,
              total_cost_usd: totalCost,
              wall_ms: totalMs,
              total_ms: totalMs,
              hits: Array.isArray(res.results) ? res.results.length : 0,
              adapters_used: Array.isArray(res.telemetry?.adapters_used) ? res.telemetry.adapters_used : [],
              mode: "search",
            },
          },
        };
      }

      if (toolName === "fast_fetch_page") {
        if (!isRawToolsExposed(env)) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32601,
              message: "Tool disabled (set FALCONET_EXPOSE_RAW_TOOLS=1 to enable raw fallback tools)",
            },
          };
        }
        const maxChars = clampInt(args.max_chars, 6000, MIN_FETCH_CHARS, MAX_FETCH_CHARS);
        const res = await fetchPage({
          url: String(args.url || ""),
          maxChars,
          env,
          fetchImpl,
        });
        if (!res.ok) {
          return {
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: `Fetch failed: ${res.error || "empty_content"}` }], isError: true },
          };
        }
        const text = `[falconet-fetch | url=${res.url} | ms=${res.elapsed_ms}]\n${fenceUntrusted(`Title: ${res.title}\n${clipMultiline(res.text, maxChars)}`)}`;
        const totalCost = Number(res.cost_usd ?? 0);
        const totalMs = Number(res.elapsed_ms ?? 0);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
            _meta: {
              cogs_usd: totalCost,
              total_cost_usd: totalCost,
              wall_ms: totalMs,
              total_ms: totalMs,
              mode: "fetch",
            },
          },
        };
      }

      if (toolName === "list_sources") {
        const list = listAdapters().map((a) => `- ${a.slug} (${a.lane}): ${a.label}`).join("\n");
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: list }] } };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${rawName}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `Tool error: ${String(err?.message || err)}` }], isError: true },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}
