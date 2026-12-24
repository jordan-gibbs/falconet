/**
 * Pure Web-standard Streamable HTTP MCP + REST Endpoint (`src/mcp/http.mjs`).
 *
 * Works natively as:
 *   1. A Cloudflare Worker (`export default { fetch(request, env, ctx) }`)
 *   2. A local Node HTTP server (`startLocalHttpServer({ port })`)
 *
 * Hardened with authentication + BYOK header merging, sliding-window rate limits,
 * payload validation, tiered Edge Cache (memory + KV + Cache API), session telemetry,
 * circuit-breaker visibility (`/v1/stats`), and Cloudflare Analytics Engine events.
 */
import { ask, askBatch, listAdapters, search } from "../engine/pipeline.mjs";
import { handleMcpRequest, MCP_SERVER_INFO } from "./handler.mjs";
import { authenticateRequest, checkRateLimit, validateAskPayload } from "../core/auth.mjs";
import { createEdgeCache } from "../core/cache.mjs";
import { getEnv, loadNodeEnv } from "../core/env.mjs";
import {
  defaultBreakers,
  defaultMetrics,
  estimateFrontierSavings,
  writeAnalyticsEvent,
} from "../core/telemetry.mjs";

const MAX_LOCAL_BODY_BYTES = 256 * 1024;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-API-Key, Mcp-Session-Id, X-OpenRouter-Key, X-Parallel-Key, X-Keenable-Key",
  "Access-Control-Expose-Headers":
    "Mcp-Session-Id, X-Falconet-Tokens-Saved, X-Falconet-Cogs-Usd, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset",
};

function jsonResp(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function emptyResp(status = 204, extraHeaders = {}) {
  return new Response(null, {
    status,
    headers: {
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function resolveSessionId(request) {
  const existing = request.headers.get("mcp-session-id")?.trim();
  if (existing && existing.length <= 128) return existing;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `fn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function mergeEffectiveEnv(env, byokKeys) {
  if (!byokKeys?.openrouterKey && !byokKeys?.parallelKey && !byokKeys?.keenableKey) {
    return env;
  }
  const merged = env && typeof env === "object" ? { ...env } : {};
  if (byokKeys.openrouterKey) merged.OPENROUTER_API_KEY = byokKeys.openrouterKey;
  if (byokKeys.parallelKey) merged.PARALLEL_API_KEY = byokKeys.parallelKey;
  if (byokKeys.keenableKey) {
    merged.KEENABLE_API_KEY = byokKeys.keenableKey;
    merged.FALCONET_KEENABLE_MODE = "auto";
  }
  return merged;
}

function resolveRateLimitPerMin(auth, env) {
  if (auth.isDemo || auth.tier === "demo") {
    return Math.max(1, Number(getEnv("FALCONET_DEMO_RATE_LIMIT", env, "12")) || 12);
  }
  if (auth.tier === "enterprise") {
    return Math.max(1, Number(getEnv("FALCONET_ENTERPRISE_RATE_LIMIT", env, "300")) || 300);
  }
  if (auth.tier === "pro") {
    return Math.max(1, Number(getEnv("FALCONET_PRO_RATE_LIMIT", env, "120")) || 120);
  }
  if (auth.tier === "byok") {
    return Math.max(1, Number(getEnv("FALCONET_BYOK_RATE_LIMIT", env, "60")) || 60);
  }
  return Math.max(1, Number(getEnv("FALCONET_RATE_LIMIT", env, "60")) || 60);
}

function extractMcpToolTelemetry(reqMsg, respMsg) {
  if (!reqMsg || reqMsg.method !== "tools/call" || !respMsg || !respMsg.result || respMsg.result.isError) {
    return null;
  }
  const rawName = String(reqMsg.params?.name || "").trim();
  const isAskTool = rawName === "fast_verified_answer" || rawName === "ask" || rawName === "answer";
  const meta = respMsg.result._meta && typeof respMsg.result._meta === "object" ? respMsg.result._meta : null;
  const text = String(respMsg.result.content?.[0]?.text || "");

  const parseNum = (re) => {
    const m = text.match(re);
    if (!m) return null;
    const n = Number(String(m[1]).replace(/,/g, ""));
    return Number.isFinite(n) ? n : null;
  };

  const cogsUsd =
    meta?.total_cost_usd !== undefined
      ? Number(meta.total_cost_usd)
      : meta?.cogs_usd !== undefined
        ? Number(meta.cogs_usd)
        : parseNum(/\bcogs=\$?([0-9.]+)/i);

  const wallMs =
    meta?.total_ms !== undefined ? Number(meta.total_ms) : parseNum(/\bwall=([0-9]+)ms/i);

  const returnedTokens =
    meta?.returned_tokens_est !== undefined
      ? Number(meta.returned_tokens_est)
      : parseNum(/\breturned_tok~([0-9,]+)/i);

  const batchCount =
    meta?.count !== undefined
      ? Math.max(1, Number(meta.count))
      : meta?.batch_count !== undefined
        ? Math.max(1, Number(meta.batch_count))
        : Math.max(1, parseNum(/\bbatch=([0-9]+)/i) || 1);

  const cacheHit =
    meta?.cache_hit !== undefined ? Boolean(meta.cache_hit) : /\bcache=hit\b/i.test(text);

  let adaptersUsed = [];
  if (Array.isArray(meta?.adapters_used)) {
    adaptersUsed = meta.adapters_used;
  } else {
    const mStruct = text.match(/\bstructured=([a-z0-9_,-]+)/i);
    if (mStruct && mStruct[1] && mStruct[1].toLowerCase() !== "none") {
      adaptersUsed = mStruct[1].split(",").map((s) => s.trim()).filter(Boolean);
    }
  }

  if (cogsUsd === null && returnedTokens === null && !isAskTool) {
    return null;
  }

  const safeCogs = Math.max(0, Number(cogsUsd || 0));
  const safeWall = Math.max(0, Number(wallMs || 0));
  const safeReturned = returnedTokens !== null ? Math.max(0, returnedTokens) : 800 * batchCount;

  const savings = isAskTool
    ? meta?.savings && typeof meta.savings.frontier_tokens_saved_est === "number"
      ? meta.savings
      : estimateFrontierSavings({
          returnedTokens: safeReturned,
          batchCount,
          cogsUsd: safeCogs,
        })
    : null;

  return {
    isAskTool,
    alreadyRecorded: Boolean(meta?._metrics_recorded),
    mode: String(reqMsg.params?.arguments?.mode || meta?.mode || "auto"),
    syntheticResult: {
      ok: true,
      telemetry: {
        cache_hit: cacheHit,
        total_ms: safeWall,
        total_cost_usd: safeCogs,
        returned_tokens_est: safeReturned,
        count: batchCount,
        adapters_used: adaptersUsed,
        ...(savings ? { savings } : {}),
      },
    },
    cogsUsd: safeCogs,
    wallMs: safeWall,
    returnedTokens: safeReturned,
    cacheHit,
    adaptersUsed,
    savings,
  };
}

export async function handleHttpRequest(request, env = null, ctx = null) {
  if (request.method === "OPTIONS") {
    return emptyResp(204);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  // Public operational & discovery routes
  if (request.method === "GET" && (path === "/health" || path === "/")) {
    return jsonResp({
      ok: true,
      service: MCP_SERVER_INFO.name,
      version: MCP_SERVER_INFO.version,
      adapters: listAdapters().length,
      endpoints: ["/mcp", "/v1/mcp", "/v1/ask", "/v1/search", "/v1/sources", "/v1/stats", "/health"],
    });
  }

  if (request.method === "GET" && path === "/v1/sources") {
    return jsonResp({ ok: true, adapters: listAdapters() });
  }

  if (request.method === "GET" && path === "/v1/stats") {
    return jsonResp({
      ok: true,
      metrics: defaultMetrics.snapshot(),
      breakers: defaultBreakers.snapshot(),
    });
  }

  // Streamable HTTP MCP transport lifecycle methods
  if (request.method === "GET" && (path === "/mcp" || path === "/v1/mcp")) {
    return jsonResp(
      {
        ok: false,
        error: "method_not_allowed",
        message: "Server-initiated SSE streams are disabled; use POST for MCP JSON-RPC requests or DELETE to close a session.",
      },
      405,
      { Allow: "POST, DELETE, OPTIONS" }
    );
  }

  if (request.method === "DELETE" && (path === "/mcp" || path === "/v1/mcp")) {
    const sid = request.headers.get("mcp-session-id")?.trim();
    return emptyResp(204, sid ? { "Mcp-Session-Id": sid } : {});
  }

  const isMcpPost = request.method === "POST" && (path === "/mcp" || path === "/v1/mcp");
  const isAskPost = request.method === "POST" && path === "/v1/ask";
  const isSearchPost = request.method === "POST" && path === "/v1/search";

  if (!isMcpPost && !isAskPost && !isSearchPost) {
    return jsonResp({ ok: false, error: "not_found" }, 404);
  }

  // Authenticate & extract optional BYOK keys
  const auth = await authenticateRequest(request, env);
  if (!auth.ok) {
    const status = auth.status || 401;
    const payload = isMcpPost
      ? {
          ok: false,
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: auth.error || "unauthorized" },
        }
      : { ok: false, error: auth.error || "unauthorized" };
    return jsonResp(payload, status);
  }

  // Sliding-window rate limit per caller keyId
  const limitPerMin = resolveRateLimitPerMin(auth, env);
  const rl = checkRateLimit(auth.keyId, { limitPerMin });
  const rateHeaders = {
    "X-RateLimit-Limit": String(rl.limit),
    "X-RateLimit-Remaining": String(rl.remaining),
    "X-RateLimit-Reset": String(Math.ceil(rl.resetMs / 1000)),
  };

  if (!rl.ok) {
    const retryAfterSec = String(Math.max(1, Math.ceil(rl.resetMs / 1000)));
    const payload = isMcpPost
      ? {
          ok: false,
          jsonrpc: "2.0",
          id: null,
          error: { code: -32029, message: "rate_limit_exceeded" },
        }
      : { ok: false, error: "rate_limit_exceeded", retry_after_ms: rl.resetMs };
    return jsonResp(payload, 429, { ...rateHeaders, "Retry-After": retryAfterSec });
  }

  // Merge BYOK headers into a fresh env copy without mutating `env`
  const effectiveEnv = mergeEffectiveEnv(env, auth.byokKeys);
  const edgeCache = createEdgeCache({ env: effectiveEnv, ctx });

  // Streamable HTTP MCP JSON-RPC 2.0
  if (isMcpPost) {
    const sessionId = resolveSessionId(request);
    const mcpHeaders = { ...rateHeaders, "Mcp-Session-Id": sessionId };

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResp(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } },
        400,
        mcpHeaders
      );
    }

    let tokensSavedTotal = 0;
    let hasTokensSaved = false;
    let cogsUsdTotal = 0;
    let hasCogsUsd = false;

    const processMcpItem = async (item) => {
      if (item && typeof item === "object" && item.method === "tools/call") {
        const rawName = String(item.params?.name || "").trim();
        if (rawName === "fast_verified_answer" || rawName === "ask" || rawName === "answer") {
          const valid = validateAskPayload(item.params?.arguments);
          if (!valid.ok) {
            return {
              jsonrpc: "2.0",
              id: item.id ?? null,
              result: { content: [{ type: "text", text: `Error: ${valid.error}` }], isError: true },
            };
          }
        }
      }

      const res = await handleMcpRequest(item, { env: effectiveEnv, ctx, cache: edgeCache });
      const extracted = extractMcpToolTelemetry(item, res);
      if (extracted) {
        if (extracted.isAskTool && !extracted.alreadyRecorded) {
          defaultMetrics.recordAsk(extracted.syntheticResult);
        }
        if (extracted.savings) {
          tokensSavedTotal += extracted.savings.frontier_tokens_saved_est;
          hasTokensSaved = true;
        }
        cogsUsdTotal += extracted.cogsUsd;
        hasCogsUsd = true;

        writeAnalyticsEvent(env, {
          endpoint: path,
          keyId: auth.keyId,
          tier: auth.tier,
          mode: extracted.mode,
          status: "ok",
          cacheHit: extracted.cacheHit,
          wallMs: extracted.wallMs,
          cogsUsd: extracted.cogsUsd,
          returnedTokens: extracted.returnedTokens,
          tokensSaved: extracted.savings?.frontier_tokens_saved_est || 0,
          usdSaved: extracted.savings?.frontier_usd_saved_est || 0,
          adapters: extracted.adaptersUsed,
        });
      }
      return res;
    };

    if (Array.isArray(body)) {
      const outs = [];
      for (const item of body) {
        const res = await processMcpItem(item);
        if (res) outs.push(res);
      }
      if (hasTokensSaved) mcpHeaders["X-Falconet-Tokens-Saved"] = String(Math.round(tokensSavedTotal));
      if (hasCogsUsd) mcpHeaders["X-Falconet-Cogs-Usd"] = cogsUsdTotal.toFixed(6);
      return outs.length ? jsonResp(outs, 200, mcpHeaders) : emptyResp(202, mcpHeaders);
    }

    const res = await processMcpItem(body);
    if (hasTokensSaved) mcpHeaders["X-Falconet-Tokens-Saved"] = String(Math.round(tokensSavedTotal));
    if (hasCogsUsd) mcpHeaders["X-Falconet-Cogs-Usd"] = cogsUsdTotal.toFixed(6);
    return res ? jsonResp(res, 200, mcpHeaders) : emptyResp(202, mcpHeaders);
  }

  // REST `/v1/ask`
  if (isAskPost) {
    const body = await request.json().catch(() => null);
    const valid = validateAskPayload(body);
    if (!valid.ok) {
      return jsonResp({ ok: false, error: valid.error }, 400, rateHeaders);
    }

    const res =
      Array.isArray(body.questions) && body.questions.length > 1
        ? await askBatch({
            questions: body.questions,
            mode: body.mode || "auto",
            adapters: Array.isArray(body.adapters) ? body.adapters : [],
            bypassCache: Boolean(body.bypass_cache),
            env: effectiveEnv,
            ctx,
            cache: edgeCache,
          })
        : await ask({
            question: (Array.isArray(body.questions) && body.questions[0]) || body.question || body.query || "",
            mode: body.mode || "auto",
            adapters: Array.isArray(body.adapters) ? body.adapters : [],
            bypassCache: Boolean(body.bypass_cache),
            env: effectiveEnv,
            ctx,
            cache: edgeCache,
          });

    const extraHeaders = { ...rateHeaders };
    if (res?.ok) {
      const tel = res.telemetry || {};
      const batchCount = res.batch && Array.isArray(res.items) ? res.items.length : Number(tel.count || 1);
      const savings = !tel._metrics_recorded
        ? defaultMetrics.recordAsk(res)
        : tel.savings ||
          estimateFrontierSavings({
            returnedTokens: tel.returned_tokens_est ?? 800 * batchCount,
            batchCount,
            cogsUsd: tel.total_cost_usd || 0,
          });

      if (savings) {
        extraHeaders["X-Falconet-Tokens-Saved"] = String(Math.round(savings.frontier_tokens_saved_est));
      }
      extraHeaders["X-Falconet-Cogs-Usd"] = Number(tel.total_cost_usd || 0).toFixed(6);

      writeAnalyticsEvent(env, {
        endpoint: "/v1/ask",
        keyId: auth.keyId,
        tier: auth.tier,
        mode: res.mode || body.mode || "auto",
        status: res.verified?.status || (res.batch ? "batch" : "answered"),
        cacheHit: Boolean(tel.cache_hit),
        wallMs: tel.total_ms || 0,
        cogsUsd: tel.total_cost_usd || 0,
        returnedTokens: tel.returned_tokens_est || 0,
        tokensSaved: savings?.frontier_tokens_saved_est || 0,
        usdSaved: savings?.frontier_usd_saved_est || 0,
        adapters: tel.adapters_used || [],
      });
    }

    return jsonResp(res, res?.ok ? 200 : 400, extraHeaders);
  }

  // REST `/v1/search`
  const body = await request.json().catch(() => null);
  const queryPayload = body && typeof body === "object" ? { question: body.query ?? body.question } : null;
  const valid = validateAskPayload(queryPayload);
  if (!valid.ok) {
    return jsonResp({ ok: false, error: valid.error.replace(/^question/, "query") }, 400, rateHeaders);
  }

  const res = await search({
    query: body.query || body.question || "",
    maxResults: Math.min(12, Math.max(1, Number(body.max_results || 8))),
    adapters: Array.isArray(body.adapters) ? body.adapters : [],
    env: effectiveEnv,
    ctx,
  });

  const extraHeaders = { ...rateHeaders };
  if (res?.ok) {
    const tel = res.telemetry || {};
    extraHeaders["X-Falconet-Cogs-Usd"] = Number(tel.total_cost_usd || 0).toFixed(6);
    writeAnalyticsEvent(env, {
      endpoint: "/v1/search",
      keyId: auth.keyId,
      tier: auth.tier,
      mode: "search",
      status: "ok",
      cacheHit: false,
      wallMs: tel.total_ms || 0,
      cogsUsd: tel.total_cost_usd || 0,
      returnedTokens: 0,
      tokensSaved: 0,
      usdSaved: 0,
      adapters: tel.adapters_used || [],
    });
  }

  return jsonResp(res, res?.ok ? 200 : 400, extraHeaders);
}

// Cloudflare Worker export
export default {
  async fetch(request, env, ctx) {
    return handleHttpRequest(request, env, ctx);
  },
};

// Local Node HTTP server helper
export async function startLocalHttpServer({ port = 8790, host = "127.0.0.1", env = null } = {}) {
  await loadNodeEnv();
  const http = await import("node:http");
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      let byteCount = 0;
      let tooLarge = false;
      for await (const c of req) {
        byteCount += c.length;
        if (byteCount > MAX_LOCAL_BODY_BYTES) {
          tooLarge = true;
          break;
        }
        chunks.push(c);
      }
      if (tooLarge) {
        res.statusCode = 413;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "payload_too_large" }));
        return;
      }
      const rawBody = Buffer.concat(chunks);
      const fullUrl = `http://${req.headers.host || `${host}:${port}`}${req.url || "/"}`;
      const webReq = new Request(fullUrl, {
        method: req.method,
        headers: req.headers,
        body: req.method !== "GET" && req.method !== "HEAD" && rawBody.length ? rawBody : undefined,
      });
      const webResp = await handleHttpRequest(webReq, env, null);
      res.statusCode = webResp.status;
      webResp.headers.forEach((v, k) => res.setHeader(k, v));
      const outBuf = Buffer.from(await webResp.arrayBuffer());
      res.end(outBuf);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
    }
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  return server;
}
