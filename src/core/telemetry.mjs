/**
 * Pure Web-standard Telemetry, Circuit Breakers, Honest Frontier Savings Estimator,
 * and Cloudflare Analytics Engine Writer (`src/core/telemetry.mjs`).
 *
 * Compatible with Node >= 20 and Cloudflare Workers (zero npm deps).
 */

import { redactSecrets } from "./utils.mjs";

// Measured full-session Claude Opus 5.5 benchmarks on naive-hard20:
//   - Baseline web_10:             22,449 total agent tokens ($0.1072/q)
//   - Integrated Opus + Falconet:  13,228 total agent tokens ($0.0803/q; ~800 payload + ~12,428 caller overhead)
//   - Measured integrated savings:  9,221 tokens/query (41.1%)
export const DEFAULT_BASELINE_TOKENS_PER_QUERY = 22449;
export const DEFAULT_CALLER_OVERHEAD_TOKENS_PER_QUERY = 12428;
export const DEFAULT_BASELINE_USD_PER_QUERY = 0.1072;

const MAX_TRACKED_ADAPTERS = 100;

function normalizeBreakerError(reason) {
  const raw = String(reason || "").trim();
  if (!raw) return "";
  let clean = redactSecrets(raw)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|pk|rk|ghp|gho|AIza|tvly|bsa|exa|lkp|pplx|srp|par)[_-]?[A-Za-z0-9._-]{8,}\b/g, "[REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const httpMatch = clean.match(/\bHTTP[\s_-]*(\d{3})\b/i);
  if (httpMatch) {
    return `HTTP ${httpMatch[1]}`;
  }
  if (/^(?:\{|<\s*[a-z!]|\[(?!REDACTED\]))/i.test(clean)) {
    return "upstream_error";
  }
  clean = clean.replace(/\s*(?:\{[\s\S]*|<\s*[a-z!][\s\S]*|\[(?!REDACTED\])[\s\S]*)$/i, "").trim();
  if (!clean) return "upstream_error";
  return clean.slice(0, 120);
}

/**
 * Per-provider circuit breaker:
 * Opens for `cooldownMs` (default 60s) after `failureThreshold` (default 5) consecutive failures.
 */
export class CircuitBreaker {
  constructor({ failureThreshold = 5, cooldownMs = 60_000 } = {}) {
    this.failureThreshold = Math.max(1, Number(failureThreshold || 5));
    this.cooldownMs = Math.max(1000, Number(cooldownMs || 60_000));
    this.providers = new Map();
  }

  _getOrInit(provider) {
    const key = String(provider || "").trim().toLowerCase();
    if (!key) return null;
    let entry = this.providers.get(key);
    if (!entry) {
      entry = {
        failures: 0,
        openUntil: 0,
        trips: 0,
        lastError: "",
        lastFailureAt: 0,
        lastSuccessAt: 0,
      };
      this.providers.set(key, entry);
    }
    return entry;
  }

  canCall(provider, nowMs = Date.now()) {
    const key = String(provider || "").trim().toLowerCase();
    if (!key) return true;
    const entry = this.providers.get(key);
    if (!entry) return true;
    if (entry.openUntil > nowMs) return false;
    return true;
  }

  recordSuccess(provider, nowMs = Date.now()) {
    const entry = this._getOrInit(provider);
    if (!entry) return;
    entry.failures = 0;
    entry.openUntil = 0;
    entry.lastError = "";
    entry.lastSuccessAt = nowMs;
  }

  recordFailure(provider, reason = "", nowMs = Date.now()) {
    const entry = this._getOrInit(provider);
    if (!entry) return;
    entry.failures += 1;
    entry.lastFailureAt = nowMs;
    if (reason) entry.lastError = normalizeBreakerError(reason);
    if (entry.failures >= this.failureThreshold) {
      entry.openUntil = nowMs + this.cooldownMs;
      entry.trips += 1;
    }
  }

  snapshot(nowMs = Date.now()) {
    const out = {};
    for (const [name, entry] of this.providers.entries()) {
      const isOpen = entry.openUntil > nowMs;
      const isHalfOpen = !isOpen && entry.openUntil > 0;
      out[name] = {
        state: isOpen ? "open" : isHalfOpen ? "half_open" : "closed",
        failures: entry.failures,
        trips: entry.trips,
        cooldown_remaining_ms: isOpen ? entry.openUntil - nowMs : 0,
        last_error: normalizeBreakerError(entry.lastError),
      };
    }
    return out;
  }

  reset() {
    this.providers.clear();
  }
}

export const defaultBreakers = new CircuitBreaker({
  failureThreshold: 5,
  cooldownMs: 60_000,
});

/**
 * Computes conservative integrated-agent savings against the recorded Opus 5.5 `web_10` baseline
 * (22,449 total tokens, $0.1072/query) accounting for measured caller-agent overhead
 * (12,428 non-payload tokens/query -> 13,228 total integrated tokens = 9,221 tokens / 41.1% saved at ~800 payload tokens).
 */
export function estimateFrontierSavings({
  returnedTokens = 800,
  batchCount = 1,
  baselineTokensPerQuery = DEFAULT_BASELINE_TOKENS_PER_QUERY,
  callerOverheadTokensPerQuery = DEFAULT_CALLER_OVERHEAD_TOKENS_PER_QUERY,
  baselineUsdPerQuery = DEFAULT_BASELINE_USD_PER_QUERY,
  cogsUsd = 0,
} = {}) {
  const count = Math.max(1, Number(batchCount || 1));
  const returned = Math.max(0, Number(returnedTokens || 0));
  const baseTokens = Math.max(1, Number(baselineTokensPerQuery || DEFAULT_BASELINE_TOKENS_PER_QUERY)) * count;
  const callerOverhead = Math.max(0, Number(callerOverheadTokensPerQuery ?? DEFAULT_CALLER_OVERHEAD_TOKENS_PER_QUERY)) * count;
  const baseUsd = Math.max(0, Number(baselineUsdPerQuery || DEFAULT_BASELINE_USD_PER_QUERY)) * count;
  const cogs = Math.max(0, Number(cogsUsd || 0));

  const integratedTokens = callerOverhead + returned;
  const tokensSaved = Math.max(0, Math.round(baseTokens - integratedTokens));
  const savedRatio = tokensSaved / baseTokens;
  const frontierUsdSaved = baseUsd * savedRatio;
  const netUsdSaved = frontierUsdSaved - cogs;

  return {
    frontier_tokens_saved_est: tokensSaved,
    frontier_usd_saved_est: Number(frontierUsdSaved.toFixed(6)),
    net_usd_saved_est: Number(netUsdSaved.toFixed(6)),
  };
}

/**
 * In-memory per-isolate session metrics collector.
 */
export class SessionMetrics {
  constructor() {
    this.reset();
  }

  reset() {
    this.startedAt = Date.now();
    this.requests = 0;
    this.cacheHits = 0;
    this.totalCogsUsd = 0;
    this.totalFrontierTokensSaved = 0;
    this.totalFrontierUsdSaved = 0;
    this.totalWallMs = 0;
    this.byAdapter = new Map();
  }

  recordAsk(result) {
    if (!result || typeof result !== "object") return null;
    const tel = result.telemetry && typeof result.telemetry === "object" ? result.telemetry : {};

    this.requests += 1;

    const isBatch = Boolean(result.batch && Array.isArray(result.items));
    const batchCount = isBatch
      ? Math.max(1, result.items.length)
      : Math.max(1, Number(tel.count || 1));

    const isCacheHit = Boolean(
      tel.cache_hit || (isBatch && result.items.length > 0 && result.items.every((it) => it?.telemetry?.cache_hit))
    );
    if (isCacheHit) this.cacheHits += 1;

    const cogs = Math.max(0, Number(tel.total_cost_usd || 0));
    const wallMs = Math.max(0, Number(tel.total_ms || 0));
    this.totalCogsUsd += cogs;
    this.totalWallMs += wallMs;

    const returnedTokens =
      tel.returned_tokens_est !== undefined && tel.returned_tokens_est !== null
        ? Number(tel.returned_tokens_est)
        : 800 * batchCount;

    const savings =
      tel.savings && typeof tel.savings.frontier_tokens_saved_est === "number"
        ? tel.savings
        : estimateFrontierSavings({
            returnedTokens,
            batchCount,
            cogsUsd: cogs,
          });

    this.totalFrontierTokensSaved += Math.max(0, Number(savings.frontier_tokens_saved_est || 0));
    this.totalFrontierUsdSaved += Math.max(0, Number(savings.frontier_usd_saved_est || 0));

    const adaptersUsed = Array.isArray(tel.adapters_used) ? tel.adapters_used : [];
    const seen = new Set();
    for (const rawSlug of adaptersUsed) {
      const slug = String(rawSlug || "").trim();
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      if (this.byAdapter.has(slug)) {
        this.byAdapter.set(slug, this.byAdapter.get(slug) + 1);
      } else if (this.byAdapter.size < MAX_TRACKED_ADAPTERS) {
        this.byAdapter.set(slug, 1);
      }
    }

    return savings;
  }

  snapshot() {
    return {
      requests: this.requests,
      cache_hits: this.cacheHits,
      cache_hit_rate: this.requests > 0 ? Number((this.cacheHits / this.requests).toFixed(4)) : 0,
      total_cogs_usd: Number(this.totalCogsUsd.toFixed(6)),
      total_frontier_tokens_saved: Math.round(this.totalFrontierTokensSaved),
      total_frontier_usd_saved: Number(this.totalFrontierUsdSaved.toFixed(6)),
      avg_wall_ms: this.requests > 0 ? Math.round(this.totalWallMs / this.requests) : 0,
      by_adapter: Object.fromEntries(this.byAdapter.entries()),
      uptime_ms: Math.max(0, Date.now() - this.startedAt),
    };
  }
}

export const defaultMetrics = new SessionMetrics();

/**
 * Safely writes a structured event to Cloudflare Workers Analytics Engine (`env.FALCONET_ANALYTICS`),
 * or cleanly no-ops when unbound. Never throws.
 */
export function writeAnalyticsEvent(env, event = {}) {
  const analytics = env && typeof env === "object" ? (env.FALCONET_ANALYTICS || env.LS_ANALYTICS) : null;
  if (!analytics || typeof analytics.writeDataPoint !== "function") {
    return false;
  }
  try {
    const indexKey = String(event.keyId || event.tier || "anon").slice(0, 96);
    const adapters = Array.isArray(event.adapters) ? event.adapters.join(",") : String(event.adapters || "");
    analytics.writeDataPoint({
      indexes: [indexKey],
      blobs: [
        String(event.endpoint || "unknown").slice(0, 64),
        String(event.status || "ok").slice(0, 32),
        String(event.mode || "auto").slice(0, 32),
        String(event.tier || "demo").slice(0, 32),
        adapters.slice(0, 256),
        event.cacheHit ? "hit" : "miss",
      ],
      doubles: [
        Number(event.wallMs || 0),
        Number(event.cogsUsd || 0),
        Number(event.returnedTokens || 0),
        Number(event.tokensSaved || 0),
        Number(event.usdSaved || 0),
        event.cacheHit ? 1 : 0,
      ],
    });
    return true;
  } catch {
    return false;
  }
}
