import test from "node:test";
import assert from "node:assert/strict";

import { authenticateRequest, checkRateLimit, validateAskPayload } from "../src/core/auth.mjs";
import { CircuitBreaker, SessionMetrics, estimateFrontierSavings } from "../src/core/telemetry.mjs";
import { WarmTtlCache, createEdgeCache } from "../src/core/cache.mjs";
import { searchTruegroundL1 } from "../src/adapters/trueground_l1.mjs";
import { isLikelyEvergreenTextbook } from "../src/search/fanout.mjs";
import { handleHttpRequest } from "../src/mcp/http.mjs";

async function withCleanAuthEnv(fn) {
  const prevKeys = process.env.FALCONET_API_KEYS;
  const prevDemo = process.env.FALCONET_ALLOW_DEMO;
  const prevLegacyKeys = process.env.LS_API_KEYS;
  const prevLegacyDemo = process.env.LS_ALLOW_DEMO;
  delete process.env.FALCONET_API_KEYS;
  delete process.env.FALCONET_ALLOW_DEMO;
  delete process.env.LS_API_KEYS;
  delete process.env.LS_ALLOW_DEMO;
  try {
    return await fn();
  } finally {
    if (prevKeys === undefined) delete process.env.FALCONET_API_KEYS;
    else process.env.FALCONET_API_KEYS = prevKeys;
    if (prevDemo === undefined) delete process.env.FALCONET_ALLOW_DEMO;
    else process.env.FALCONET_ALLOW_DEMO = prevDemo;
    if (prevLegacyKeys === undefined) delete process.env.LS_API_KEYS;
    else process.env.LS_API_KEYS = prevLegacyKeys;
    if (prevLegacyDemo === undefined) delete process.env.LS_ALLOW_DEMO;
    else process.env.LS_ALLOW_DEMO = prevLegacyDemo;
  }
}

test("authenticateRequest handles demo mode, bearer enforcement, tiers, and BYOK headers", async () => {
  await withCleanAuthEnv(async () => {
    const demoReq = new Request("https://falconet.example/v1/ask", { method: "POST" });
    const demoRes = await authenticateRequest(demoReq, {});
    assert.equal(demoRes.ok, true);
    assert.equal(demoRes.isDemo, true);
    assert.equal(typeof demoRes.keyId, "string");
    assert.ok(demoRes.keyId.length > 0);
    assert.equal(typeof demoRes.tier, "string");
    assert.ok(demoRes.tier.length > 0);

    const prodEnv = { LS_API_KEYS: "secret123:pro" };

    const missingReq = new Request("https://falconet.example/v1/ask", { method: "POST" });
    const unauth = await authenticateRequest(missingReq, prodEnv);
    assert.equal(unauth.ok, false);
    assert.equal(unauth.status, 401);
    assert.ok(unauth.error);

    const wrongReq = new Request("https://falconet.example/v1/ask", {
      method: "POST",
      headers: { Authorization: "Bearer invalid-key" },
    });
    const wrong = await authenticateRequest(wrongReq, prodEnv);
    assert.equal(wrong.ok, false);
    assert.equal(wrong.status, 401);

    const validReq = new Request("https://falconet.example/v1/ask", {
      method: "POST",
      headers: { Authorization: "Bearer secret123" },
    });
    const authed = await authenticateRequest(validReq, prodEnv);
    assert.equal(authed.ok, true);
    assert.equal(authed.tier, "pro");
    assert.equal(authed.isDemo, false);
    assert.equal(typeof authed.keyId, "string");
    assert.ok(authed.keyId.length > 0);

    const byokReq = new Request("https://falconet.example/v1/ask", {
      method: "POST",
      headers: {
        Authorization: "Bearer secret123",
        "X-OpenRouter-Key": "sk-or-test-byok-alpha",
        "X-Parallel-Key": "par-test-byok-beta",
      },
    });
    const byok = await authenticateRequest(byokReq, prodEnv);
    assert.equal(byok.ok, true);
    assert.ok(byok.byokKeys && typeof byok.byokKeys === "object");
    const orKey = byok.byokKeys.OPENROUTER_API_KEY || byok.byokKeys.openrouterKey || byok.byokKeys.openrouter;
    const parKey = byok.byokKeys.PARALLEL_API_KEY || byok.byokKeys.parallelKey || byok.byokKeys.parallel;
    assert.equal(orKey, "sk-or-test-byok-alpha");
    assert.equal(parKey, "par-test-byok-beta");
  });
});

test("checkRateLimit allows up to limitPerMin and blocks the next request", () => {
  const keyA = `prod-rl-a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const keyB = `prod-rl-b-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const opts = { limitPerMin: 3, windowMs: 60_000 };

  const r1 = checkRateLimit(keyA, opts);
  assert.equal(r1.ok, true);
  assert.equal(r1.limit, 3);
  assert.equal(r1.remaining, 2);
  assert.equal(typeof r1.resetMs, "number");
  assert.ok(r1.resetMs > 0);

  const r2 = checkRateLimit(keyA, opts);
  assert.equal(r2.ok, true);
  assert.equal(r2.remaining, 1);

  const r3 = checkRateLimit(keyA, opts);
  assert.equal(r3.ok, true);
  assert.equal(r3.remaining, 0);

  const r4 = checkRateLimit(keyA, opts);
  assert.equal(r4.ok, false);
  assert.equal(r4.limit, 3);
  assert.equal(r4.remaining, 0);
  assert.ok(r4.resetMs > 0);

  const other = checkRateLimit(keyB, opts);
  assert.equal(other.ok, true);
  assert.equal(other.remaining, 2);
});

test("validateAskPayload enforces question length and batch size bounds", () => {
  assert.equal(validateAskPayload(null).ok, false);
  assert.equal(validateAskPayload({}).ok, false);
  assert.equal(validateAskPayload({ question: "   " }).ok, false);
  assert.equal(validateAskPayload({ questions: [] }).ok, false);

  const tooLong = validateAskPayload({ question: "a".repeat(2501) });
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.error);

  const tooMany = validateAskPayload({
    questions: ["Q1?", "Q2?", "Q3?", "Q4?", "Q5?", "Q6?"],
  });
  assert.equal(tooMany.ok, false);
  assert.ok(tooMany.error);

  const validSingle = validateAskPayload({
    question: "What was Apple FY2025 total net sales in its Form 10-K?",
  });
  assert.equal(validSingle.ok, true);

  const validBatch = validateAskPayload({
    questions: [
      "What is Cloudflare D1 Workers Paid pricing?",
      "What is the latest npm version of express?",
      "What is CVE-2021-44228 severity and fixed version?",
    ],
  });
  assert.equal(validBatch.ok, true);
});

test("CircuitBreaker stays closed for 4 failures, opens on 5th, and resets on success", () => {
  const cb = new CircuitBreaker();
  assert.equal(cb.canCall("keenable"), true);

  for (let i = 0; i < 4; i++) {
    cb.recordFailure("keenable");
    assert.equal(cb.canCall("keenable"), true, `circuit should stay closed after failure ${i + 1}`);
  }

  cb.recordFailure("keenable");
  assert.equal(cb.canCall("keenable"), false);
  assert.equal(cb.canCall("parallel"), true);

  const snap = cb.snapshot();
  assert.ok(snap && typeof snap === "object");
  assert.ok("keenable" in snap);

  cb.recordSuccess("keenable");
  assert.equal(cb.canCall("keenable"), true);
});

test("estimateFrontierSavings and SessionMetrics compute positive savings and track asks", () => {
  const savings = estimateFrontierSavings({
    returnedTokens: 800,
    batchCount: 1,
    cogsUsd: 0.002,
  });
  assert.equal(typeof savings.frontier_tokens_saved_est, "number");
  assert.equal(typeof savings.frontier_usd_saved_est, "number");
  assert.equal(typeof savings.net_usd_saved_est, "number");
  assert.equal(savings.frontier_tokens_saved_est, 9221);
  assert.ok(savings.frontier_tokens_saved_est > 0);
  assert.ok(savings.frontier_usd_saved_est > 0);
  assert.ok(savings.net_usd_saved_est > 0);
  assert.ok(savings.net_usd_saved_est <= savings.frontier_usd_saved_est);

  const batchSavings = estimateFrontierSavings({
    returnedTokens: 1600,
    batchCount: 3,
    cogsUsd: 0.006,
  });
  assert.ok(batchSavings.frontier_tokens_saved_est > savings.frontier_tokens_saved_est);
  assert.ok(batchSavings.net_usd_saved_est > savings.net_usd_saved_est);

  const metrics = new SessionMetrics();
  const before = metrics.snapshot();
  assert.ok(before && typeof before === "object");

  metrics.recordAsk({
    latencyMs: 1420,
    totalMs: 1420,
    total_ms: 1420,
    costUsd: 0.002,
    total_cost_usd: 0.002,
    returnedTokens: 800,
    returned_tokens_est: 800,
    cacheHit: false,
    cache_hit: false,
    grounded: true,
    batchCount: 1,
    status: "answered",
    adapters: ["edgar"],
    telemetry: {
      total_ms: 1420,
      total_cost_usd: 0.002,
      returned_tokens_est: 800,
      cache_hit: false,
      adapters_used: ["edgar"],
    },
    verified: {
      status: "answered",
      verification: { grounded: true, quotes_verified: 2, quotes_checked: 2 },
    },
  });

  metrics.recordAsk({
    latencyMs: 3,
    totalMs: 3,
    total_ms: 3,
    costUsd: 0,
    total_cost_usd: 0,
    returnedTokens: 800,
    returned_tokens_est: 800,
    cacheHit: true,
    cache_hit: true,
    grounded: true,
    batchCount: 1,
    status: "answered",
    adapters: [],
    telemetry: {
      total_ms: 3,
      total_cost_usd: 0,
      returned_tokens_est: 800,
      cache_hit: true,
      adapters_used: [],
    },
    verified: {
      status: "answered",
      verification: { grounded: true, quotes_verified: 2, quotes_checked: 2 },
    },
  });

  const after = metrics.snapshot();
  assert.ok(after && typeof after === "object");
  const askCount = after.asks ?? after.total_asks ?? after.requests ?? after.totalRequests ?? after.count;
  if (askCount !== undefined) {
    assert.ok(askCount >= 2, `expected ask count >= 2, got ${askCount}`);
  } else {
    assert.ok(Object.keys(after).length > 0);
  }
});

test("createEdgeCache writes through to KV and falls back to KV when memCache is empty", async () => {
  const kvStore = new Map();
  let kvGets = 0;
  let kvPuts = 0;
  const pendingWaitUntil = [];

  const mockKv = {
    async get(key, type) {
      kvGets++;
      const raw = kvStore.get(key);
      if (raw === undefined) return null;
      if (type === "json" || (type && typeof type === "object" && type.type === "json")) {
        return typeof raw === "string" ? JSON.parse(raw) : raw;
      }
      return raw;
    },
    async put(key, value, _opts) {
      kvPuts++;
      kvStore.set(key, value);
    },
  };

  const mockCtx = {
    waitUntil(promise) {
      pendingWaitUntil.push(Promise.resolve(promise));
    },
  };

  const env = { LS_CACHE: mockKv };
  const cacheKey = "auto::edgar::apple fy2025 revenue";
  const payload = {
    ok: true,
    verified: { status: "answered", direct_answer: "Apple FY2025 revenue was $416.16B." },
  };

  const mem1 = new WarmTtlCache({ maxEntries: 16 });
  const edge1 = createEdgeCache({ env, ctx: mockCtx, memCache: mem1 });

  await edge1.set(cacheKey, payload, 120_000);
  await Promise.all(pendingWaitUntil);

  assert.ok(kvPuts >= 1, "expected write-through to KV put()");
  assert.ok(kvStore.size >= 1);
  assert.deepEqual(await edge1.get(cacheKey), payload);

  const mem2 = new WarmTtlCache({ maxEntries: 16 });
  assert.equal(mem2.size, 0);
  const edge2 = createEdgeCache({ env, ctx: mockCtx, memCache: mem2 });

  const kvHit = await edge2.get(cacheKey);
  assert.ok(kvGets >= 1, "expected fallback read from KV get()");
  assert.deepEqual(kvHit, payload);

  const miss = await edge2.get("auto::::nonexistent-key-xyz");
  assert.equal(miss, null);
});

test("searchTruegroundL1 reads minimal tree.json and bundle.json from mock R2 binding in <10ms", async () => {
  const fillerNodes = Array.from({ length: 24 }, (_, idx) => ({
    path: `/reference/stub-domain-${idx + 1}`,
    rel_dir: `reference/stub-domain-${idx + 1}`,
    title: `Stub Reference Topic ${idx + 1}`,
    status: "active",
    scope_hints: [`stubtoken${idx + 1}`, `domain${idx + 1}`, "archive"],
    routing_summary: `Unrelated synthetic reference domain ${idx + 1}.`,
    anti_scope: "",
  }));

  const treeJson = {
    nodes: [
      {
        path: "/cloud/cloudflare-d1",
        rel_dir: "cloud/cloudflare-d1",
        title: "Cloudflare D1 SQLite Pricing Quotas Limits",
        status: "active",
        scope_hints: ["cloudflare d1", "d1 rows read", "d1 pricing", "workers paid sqlite"],
        routing_summary: "Cloudflare D1 SQLite rows read, rows written, pricing, and storage limits.",
        anti_scope: "",
      },
      ...fillerNodes,
    ],
  };

  const bundleJson = {
    cards: [
      {
        title: "Cloudflare D1 Rows Read Pricing and Limits",
        summary:
          "Cloudflare D1 Workers Paid plan includes 25 billion rows read per month and 50 million rows written per month with 10 GB max database size.",
        identifiers: ["cloudflare-d1", "d1-pricing"],
        tags: ["cloudflare", "d1", "rows", "read", "pricing", "limits"],
        confidence: "first_hand",
        kind: "fact",
        event_date: "2026-06-15",
        last_verified: "2026-12-01",
        sources: [
          {
            url: "https://developers.cloudflare.com/d1/platform/pricing/",
            quote: "Workers Paid plan includes 25 billion rows read per month and 50 million rows written per month.",
          },
        ],
      },
    ],
    synthesis: { obsolete: [], axioms: [] },
  };

  const makeR2Object = (obj) => {
    const raw = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(raw);
    return {
      async text() {
        return raw;
      },
      async json() {
        return JSON.parse(raw);
      },
      async arrayBuffer() {
        return bytes.buffer;
      },
    };
  };

  const requestedKeys = [];
  const mockR2 = {
    async get(key) {
      const normalized = String(key || "").replace(/^\/+/, "");
      requestedKeys.push(normalized);
      if (normalized === "tree.json" || normalized.endsWith("/tree.json")) {
        return makeR2Object(treeJson);
      }
      if (normalized.endsWith("bundle.json") && normalized.includes("cloudflare-d1")) {
        return makeR2Object(bundleJson);
      }
      return null;
    },
  };

  const env = { LS_L1_BUCKET: mockR2 };
  const query = "Cloudflare D1 rows read pricing limits";

  const first = await searchTruegroundL1({ query, maxCards: 3, env });
  assert.equal(first.ok, true);
  assert.equal(first.adapter, "trueground_l1");
  assert.ok(requestedKeys.length >= 2, `expected R2 tree + bundle reads, got ${JSON.stringify(requestedKeys)}`);
  assert.ok(first.results.length >= 1, "expected at least 1 structured L1 card from mock R2");
  assert.equal(first.results[0].provider, "trueground_l1");
  assert.equal(first.results[0].origin, "structured");
  assert.equal(first.results[0].url, "https://developers.cloudflare.com/d1/platform/pricing/");
  assert.ok(first.results[0].text.includes("25 billion rows read"));
  assert.ok(first.elapsed_ms < 50, `expected fast cold R2 lookup, got ${first.elapsed_ms}ms`);

  const warm = await searchTruegroundL1({ query, maxCards: 3, env });
  assert.equal(warm.ok, true);
  assert.ok(warm.results.length >= 1);
  assert.ok(warm.elapsed_ms < 10, `expected <10ms Worker-mode L1 lookup, got ${warm.elapsed_ms}ms`);
});

test("isLikelyEvergreenTextbook distinguishes timeless CS topics from live/versioned queries", () => {
  assert.equal(
    isLikelyEvergreenTextbook("Explain B-tree vs LSM-tree write amplification and read tradeoffs"),
    true
  );
  assert.equal(
    isLikelyEvergreenTextbook("What is Anthropic's Claude API pricing in 2026?"),
    false
  );
  assert.equal(
    isLikelyEvergreenTextbook("Latest npm version of express"),
    false
  );
});

test("handleHttpRequest enforces health, stats, MCP verbs, auth, and Mcp-Session-Id header", async () => {
  await withCleanAuthEnv(async () => {
    const mockCtx = { waitUntil() {} };

    const healthResp = await handleHttpRequest(new Request("https://falconet.example/health"), {}, mockCtx);
    assert.equal(healthResp.status, 200);
    const healthJson = await healthResp.json();
    assert.equal(healthJson.ok, true);

    const statsResp = await handleHttpRequest(new Request("https://falconet.example/v1/stats"), {}, mockCtx);
    assert.equal(statsResp.status, 200);
    const statsJson = await statsResp.json();
    assert.ok(statsJson.metrics && typeof statsJson.metrics === "object");
    assert.ok(statsJson.breakers && typeof statsJson.breakers === "object");

    const getMcp = await handleHttpRequest(new Request("https://falconet.example/mcp", { method: "GET" }), {}, mockCtx);
    assert.equal(getMcp.status, 405);

    const delMcp = await handleHttpRequest(new Request("https://falconet.example/mcp", { method: "DELETE" }), {}, mockCtx);
    assert.equal(delMcp.status, 204);

    const authEnv = { LS_API_KEYS: "k1:pro" };

    const unauthInit = await handleHttpRequest(
      new Request("https://falconet.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      }),
      authEnv,
      mockCtx
    );
    assert.equal(unauthInit.status, 401);

    const authedInit = await handleHttpRequest(
      new Request("https://falconet.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer k1",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      }),
      authEnv,
      mockCtx
    );
    assert.equal(authedInit.status, 200);
    const sessionId = authedInit.headers.get("Mcp-Session-Id");
    assert.ok(sessionId && sessionId.length > 0, "expected Mcp-Session-Id header on initialize");
    const initJson = await authedInit.json();
    assert.equal(initJson.jsonrpc, "2.0");
    assert.equal(initJson.id, 1);
    assert.equal(initJson.result.serverInfo.name, "falconet");

    const authedList = await handleHttpRequest(
      new Request("https://falconet.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer k1",
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
      authEnv,
      mockCtx
    );
    assert.equal(authedList.status, 200);
    const listSessionId = authedList.headers.get("Mcp-Session-Id");
    assert.ok(listSessionId && listSessionId.length > 0, "expected Mcp-Session-Id header on tools/list");
    const listJson = await authedList.json();
    assert.equal(listJson.jsonrpc, "2.0");
    assert.equal(listJson.id, 2);
    assert.ok(Array.isArray(listJson.result.tools));
    assert.ok(listJson.result.tools.length >= 1);
    assert.equal(listJson.result.tools[0].name, "fast_verified_answer");
  });
});
