/**
 * Pure Web-standard Streamable HTTP MCP + REST Endpoint (`src/mcp/http.mjs`).
 *
 * Works natively as:
 *   1. A Cloudflare Worker (`export default { fetch(request, env, ctx) }`)
 *   2. A local Node HTTP server (`startLocalHttpServer({ port })`)
 *
 * Hardened with authentication + strict BYOK isolation, sliding-window rate limits,
 * streaming body caps, JSON-RPC batch bounds, CORS & DNS-rebinding protection,
 * tiered Edge Cache (memory + KV + Cache API), structured session telemetry,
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
const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_JSONRPC_BATCH = 5;
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const BASE_CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-API-Key, Mcp-Session-Id, X-OpenRouter-Key, X-Parallel-Key, X-Keenable-Key",
  "Access-Control-Expose-Headers":
    "Mcp-Session-Id, X-Falconet-Tokens-Saved, X-Falconet-Cogs-Usd, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset",
};

function parseAllowedCorsOrigins(env) {
  const raw = getEnv("FALCONET_CORS_ORIGIN", env, "").trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildCorsHeaders(request, env, { isLocal = false } = {}) {
  const headers = { ...BASE_CORS_HEADERS };
  const allowed = parseAllowedCorsOrigins(env);
  if (allowed.length === 0) {
    return headers;
  }
  const reqOrigin = request?.headers?.get?.("origin")?.trim() || "";
  if (allowed.includes("*")) {
    headers["Access-Control-Allow-Origin"] = "*";
    return headers;
  }
  if (reqOrigin && allowed.includes(reqOrigin)) {
    headers["Access-Control-Allow-Origin"] = reqOrigin;
    headers.Vary = "Origin";
  } else if (!reqOrigin && !isLocal && allowed.length === 1) {
    headers["Access-Control-Allow-Origin"] = allowed[0];
    headers.Vary = "Origin";
  } else {
    headers.Vary = "Origin";
  }
  return headers;
}

function isAllowedLocalHostHeader(rawHost) {
  const h = String(rawHost || "").trim();
  if (!h) return false;
  const m = h.match(/^(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i);
  if (!m) return false;
  if (m[2] !== undefined) {
    const p = Number(m[2]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
  }
  return true;
}

function isAllowedLocalOrigin(rawOrigin, hostHeader, env) {
  const origin = String(rawOrigin || "").trim();
  if (!origin) return true;
  if (origin.toLowerCase() === `http://${String(hostHeader || "").trim().toLowerCase()}`) {
    return true;
  }
  const allowed = parseAllowedCorsOrigins(env);
  if (allowed.includes("*")) return true;
  return allowed.includes(origin);
}

function jsonResp(data, status = 200, extraHeaders = {}, corsHeaders = BASE_CORS_HEADERS) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function emptyResp(status = 204, extraHeaders = {}, corsHeaders = BASE_CORS_HEADERS) {
  return new Response(null, {
    status,
    headers: {
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function parseValidSessionId(request) {
  const existing = request?.headers?.get?.("mcp-session-id")?.trim() || "";
  return existing && SESSION_ID_RE.test(existing) ? existing : "";
}

function resolveSessionId(request) {
  const existing = parseValidSessionId(request);
  if (existing) return existing;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `fn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function hasConfiguredAuthStore(env) {
  if (getEnv("FALCONET_API_KEYS", env, "")) return true;
  if (env && typeof env === "object" && (env.FALCONET_KEYS || env.LS_KEYS)) return true;
  return false;
}

function mergeEffectiveEnv(env, auth) {
  if (auth?.tier === "byok") {
    return {
      __strictByok: true,
      OPENROUTER_API_KEY: auth.byokKeys?.openrouterKey || "",
      PARALLEL_API_KEY: auth.byokKeys?.parallelKey || "",
      KEENABLE_API_KEY: auth.byokKeys?.keenableKey || "",
      FALCONET_LLM_PROVIDER: "openrouter",
      FALCONET_WEB_STRATEGY: "smart",
      FALCONET_KEENABLE_MODE: "auto",
    };
  }
  const byokKeys = auth?.byokKeys;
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

async function readJsonBodyWithLimit(request, maxBytes = MAX_JSON_BODY_BYTES) {
  const contentLengthRaw = request?.headers?.get?.("content-length");
  if (contentLengthRaw !== null && contentLengthRaw !== undefined) {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { ok: false, status: 413, error: "payload_too_large" };
    }
  }

  let rawText = "";
  try {
    if (request?.body && typeof request.body.getReader === "function") {
      const reader = request.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: false });
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              try {
                await reader.cancel();
              } catch {}
              return { ok: false, status: 413, error: "payload_too_large" };
            }
            rawText += decoder.decode(value, { stream: true });
          }
        }
        rawText += decoder.decode();
      } finally {
        try {
          reader.releaseLock();
        } catch {}
      }
    } else {
      rawText = await request.text();
      const byteLen = new TextEncoder().encode(rawText).byteLength;
      if (byteLen > maxBytes) {
        return { ok: false, status: 413, error: "payload_too_large" };
      }
    }
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }

  try {
    const data = JSON.parse(rawText);
    return { ok: true, data };
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }
}

function extractMcpToolTelemetry(reqMsg, respMsg) {
  if (!reqMsg || reqMsg.method !== "tools/call" || !respMsg || !respMsg.result || respMsg.result.isError) {
    return null;
  }
  const meta = respMsg.result._meta && typeof respMsg.result._meta === "object" ? respMsg.result._meta : null;
  if (!meta) {
    return null;
  }

  const rawName = String(reqMsg.params?.name || "").trim();
  const isAskTool = rawName === "fast_verified_answer" || rawName === "ask" || rawName === "answer";

  const cogsRaw =
    meta.total_cost_usd !== undefined
      ? Number(meta.total_cost_usd)
      : meta.cogs_usd !== undefined
        ? Number(meta.cogs_usd)
        : null;

  const wallRaw =
    meta.total_ms !== undefined
      ? Number(meta.total_ms)
      : meta.wall_ms !== undefined
        ? Number(meta.wall_ms)
        : 0;

  const returnedRaw =
    meta.returned_tokens_est !== undefined && Number.isFinite(Number(meta.returned_tokens_est))
      ? Number(meta.returned_tokens_est)
      : null;

  const batchCountRaw =
    meta.count !== undefined
      ? Number(meta.count)
      : meta.batch_count !== undefined
        ? Number(meta.batch_count)
        : 1;
  const batchCount = Math.max(1, Number.isFinite(batchCountRaw) ? Math.trunc(batchCountRaw) : 1);

  const cacheHit = Boolean(meta.cache_hit);
  const adaptersUsed = Array.isArray(meta.adapters_used)
    ? meta.adapters_used.map((s) => String(s || "").trim()).filter(Boolean)
    : [];

  if (cogsRaw === null && returnedRaw === null && !isAskTool) {
    return null;
  }

  const safeCogs = cogsRaw !== null && Number.isFinite(cogsRaw) ? Math.max(0, cogsRaw) : 0;
  const safeWall = Number.isFinite(wallRaw) ? Math.max(0, wallRaw) : 0;
  const safeReturned = returnedRaw !== null ? Math.max(0, returnedRaw) : 800 * batchCount;

  let savings = null;
  if (isAskTool) {
    if (meta.savings && typeof meta.savings.frontier_tokens_saved_est === "number") {
      savings = meta.savings;
    } else {
      const computed = estimateFrontierSavings({
        returnedTokens: safeReturned,
        batchCount,
        cogsUsd: safeCogs,
      });
      if (meta.tokens_saved_est !== undefined && Number.isFinite(Number(meta.tokens_saved_est))) {
        savings = {
          ...computed,
          frontier_tokens_saved_est: Math.max(0, Math.round(Number(meta.tokens_saved_est))),
        };
      } else {
        savings = computed;
      }
    }
  }

  return {
    isAskTool,
    alreadyRecorded: Boolean(meta._metrics_recorded),
    mode: String(meta.mode || reqMsg.params?.arguments?.mode || "auto"),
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

export async function handleHttpRequest(request, env = null, ctx = null, opts = {}) {
  const corsHeaders = buildCorsHeaders(request, env, { isLocal: Boolean(opts?.isLocal) });
  const json = (data, status = 200, extraHeaders = {}) => jsonResp(data, status, extraHeaders, corsHeaders);
  const empty = (status = 204, extraHeaders = {}) => emptyResp(status, extraHeaders, corsHeaders);

  if (request.method === "OPTIONS") {
    return empty(204);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  // Public operational & discovery routes
  if (request.method === "GET" && (path === "/health" || path === "/")) {
    return json({
      ok: true,
      service: MCP_SERVER_INFO.name,
      version: MCP_SERVER_INFO.version,
      adapters: listAdapters().length,
      endpoints: ["/mcp", "/v1/mcp", "/v1/ask", "/v1/search", "/v1/sources", "/v1/stats", "/health"],
    });
  }

  if (request.method === "GET" && path === "/v1/sources") {
    return json({ ok: true, adapters: listAdapters() });
  }

  if (request.method === "GET" && path === "/v1/stats") {
    const publicStats = ["1", "true", "yes"].includes(getEnv("FALCONET_PUBLIC_STATS", env, "").toLowerCase());
    if (hasConfiguredAuthStore(env) && !publicStats) {
      const statsAuth = await authenticateRequest(request, env, { socketIp: opts?.socketIp });
      if (!statsAuth.ok || statsAuth.tier === "byok" || statsAuth.isDemo) {
        return json({ ok: false, error: statsAuth.error || "unauthorized" }, statsAuth.status || 401);
      }
    }
    return json({
      ok: true,
      metrics: defaultMetrics.snapshot(),
      breakers: defaultBreakers.snapshot(),
    });
  }

  // Streamable HTTP MCP transport lifecycle methods
  if (request.method === "GET" && (path === "/mcp" || path === "/v1/mcp")) {
    return json(
      {
        ok: false,
        error: "method_not_allowed",
        message: "Server-initiated SSE streams are disabled; use POST for MCP JSON-RPC requests or DELETE to close a session.",
      },
      405,
      { Allow: "POST, DELETE, OPTIONS" }
    );
  }

  const isMcpDelete = request.method === "DELETE" && (path === "/mcp" || path === "/v1/mcp");
  const isMcpPost = request.method === "POST" && (path === "/mcp" || path === "/v1/mcp");
  const isAskPost = request.method === "POST" && path === "/v1/ask";
  const isSearchPost = request.method === "POST" && path === "/v1/search";
  const isMcpRoute = isMcpPost || isMcpDelete;

  if (!isMcpDelete && !isMcpPost && !isAskPost && !isSearchPost) {
    return json({ ok: false, error: "not_found" }, 404);
  }

  // Authenticate & extract optional BYOK keys
  const auth = await authenticateRequest(request, env, { socketIp: opts?.socketIp });
  if (!auth.ok) {
    const status = auth.status || 401;
    const payload = isMcpRoute
      ? {
          ok: false,
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: auth.error || "unauthorized" },
        }
      : { ok: false, error: auth.error || "unauthorized" };
    return json(payload, status);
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
    const payload = isMcpRoute
      ? {
          ok: false,
          jsonrpc: "2.0",
          id: null,
          error: { code: -32029, message: "rate_limit_exceeded" },
        }
      : { ok: false, error: "rate_limit_exceeded", retry_after_ms: rl.resetMs };
    return json(payload, 429, { ...rateHeaders, "Retry-After": retryAfterSec });
  }

  if (isMcpDelete) {
    const sid = parseValidSessionId(request);
    return empty(204, { ...rateHeaders, ...(sid ? { "Mcp-Session-Id": sid } : {}) });
  }

  // Isolate strict BYOK callers from server credentials, private sources, and shared cache
  const effectiveEnv = mergeEffectiveEnv(env, auth);
  const edgeCache = auth.tier === "byok" ? null : createEdgeCache({ env: effectiveEnv, ctx });

  // Streamable HTTP MCP JSON-RPC 2.0
  if (isMcpPost) {
    const sessionId = resolveSessionId(request);
    const mcpHeaders = { ...rateHeaders, "Mcp-Session-Id": sessionId };

    const parsedBody = await readJsonBodyWithLimit(request, MAX_JSON_BODY_BYTES);
    if (!parsedBody.ok) {
      if (parsedBody.status === 413) {
        return json(
          { ok: false, jsonrpc: "2.0", id: null, error: { code: -32600, message: "payload_too_large" } },
          413,
          mcpHeaders
        );
      }
      return json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } },
        400,
        mcpHeaders
      );
    }
    const body = parsedBody.data;

    let tokensSavedTotal = 0;
    let hasTokensSaved = false;
    let cogsUsdTotal = 0;
    let hasCogsUsd = false;

    const processMcpItem = async (item) => {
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
      if (body.length === 0) {
        return json(
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
          400,
          mcpHeaders
        );
      }
      if (body.length > MAX_JSONRPC_BATCH) {
        return json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: `Batch size exceeds limit of ${MAX_JSONRPC_BATCH}` },
          },
          400,
          mcpHeaders
        );
      }

      // Charge rate limit per batch item beyond the first already charged above
      for (let i = 1; i < body.length; i++) {
        const itemRl = checkRateLimit(auth.keyId, { limitPerMin });
        mcpHeaders["X-RateLimit-Limit"] = String(itemRl.limit);
        mcpHeaders["X-RateLimit-Remaining"] = String(itemRl.remaining);
        mcpHeaders["X-RateLimit-Reset"] = String(Math.ceil(itemRl.resetMs / 1000));
        if (!itemRl.ok) {
          const retryAfterSec = String(Math.max(1, Math.ceil(itemRl.resetMs / 1000)));
          return json(
            {
              ok: false,
              jsonrpc: "2.0",
              id: null,
              error: { code: -32029, message: "rate_limit_exceeded" },
            },
            429,
            { ...mcpHeaders, "Retry-After": retryAfterSec }
          );
        }
      }

      const outs = [];
      for (const item of body) {
        const res = await processMcpItem(item);
        if (res) outs.push(res);
      }
      if (hasTokensSaved) mcpHeaders["X-Falconet-Tokens-Saved"] = String(Math.round(tokensSavedTotal));
      if (hasCogsUsd) mcpHeaders["X-Falconet-Cogs-Usd"] = cogsUsdTotal.toFixed(6);
      return outs.length ? json(outs, 200, mcpHeaders) : empty(202, mcpHeaders);
    }

    const res = await processMcpItem(body);
    if (hasTokensSaved) mcpHeaders["X-Falconet-Tokens-Saved"] = String(Math.round(tokensSavedTotal));
    if (hasCogsUsd) mcpHeaders["X-Falconet-Cogs-Usd"] = cogsUsdTotal.toFixed(6);
    return res ? json(res, 200, mcpHeaders) : empty(202, mcpHeaders);
  }

  // REST `/v1/ask`
  if (isAskPost) {
    const parsedBody = await readJsonBodyWithLimit(request, MAX_JSON_BODY_BYTES);
    if (!parsedBody.ok && parsedBody.status === 413) {
      return json({ ok: false, error: "payload_too_large" }, 413, rateHeaders);
    }
    const body = parsedBody.ok ? parsedBody.data : null;
    const valid = validateAskPayload(body);
    if (!valid.ok) {
      return json({ ok: false, error: valid.error }, 400, rateHeaders);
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

    return json(res, res?.ok ? 200 : 400, extraHeaders);
  }

  // REST `/v1/search`
  const parsedBody = await readJsonBodyWithLimit(request, MAX_JSON_BODY_BYTES);
  if (!parsedBody.ok && parsedBody.status === 413) {
    return json({ ok: false, error: "payload_too_large" }, 413, rateHeaders);
  }
  const body = parsedBody.ok ? parsedBody.data : null;
  const queryPayload = body && typeof body === "object" ? { question: body.query ?? body.question } : null;
  const valid = validateAskPayload(queryPayload);
  if (!valid.ok) {
    return json({ ok: false, error: valid.error.replace(/^question/, "query") }, 400, rateHeaders);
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

  return json(res, res?.ok ? 200 : 400, extraHeaders);
}

// Cloudflare Worker export
export default {
  async fetch(request, env, ctx) {
    return handleHttpRequest(request, env, ctx);
  },
};

// Local Node HTTP server helper
export async function startLocalHttpServer({ port = 8790, host = "127.0.0.1", env = null } = {}) {
  if (
    typeof process === "undefined" ||
    !process.versions?.node ||
    globalThis.navigator?.userAgent === "Cloudflare-Workers"
  ) {
    throw new Error("startLocalHttpServer requires Node.js");
  }
  await loadNodeEnv();
  const http = await import("node:http");
  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = String(req.headers.host || "").trim();
      if (!isAllowedLocalHostHeader(hostHeader)) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "forbidden_host" }));
        return;
      }

      if (req.headers.origin && !isAllowedLocalOrigin(req.headers.origin, hostHeader, env)) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "forbidden_origin" }));
        return;
      }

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
        res.setHeader("Connection", "close");
        res.end(JSON.stringify({ ok: false, error: "payload_too_large" }), () => {
          req.destroy();
        });
        return;
      }
      const rawBody = Buffer.concat(chunks);
      const fullUrl = `http://${hostHeader}${req.url || "/"}`;
      const webReq = new Request(fullUrl, {
        method: req.method,
        headers: req.headers,
        body: req.method !== "GET" && req.method !== "HEAD" && rawBody.length ? rawBody : undefined,
      });
      const socketIp = req.socket?.remoteAddress || "127.0.0.1";
      const webResp = await handleHttpRequest(webReq, env, null, { socketIp, isLocal: true });
      res.statusCode = webResp.status;
      webResp.headers.forEach((v, k) => res.setHeader(k, v));
      const outBuf = Buffer.from(await webResp.arrayBuffer());
      res.end(outBuf);
    } catch {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ ok: false, error: "internal_server_error" }));
      }
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  await new Promise((resolve) => server.listen(port, host, resolve));
  return server;
}
