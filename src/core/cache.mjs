/**
 * Pure Web-standard Warm TTL + Edge Cache (`src/core/cache.mjs`).
 *
 * Normalized query + mode LRU cache returning warm hits in <1ms (Node) / <10ms (Worker) at $0.000.
 * Volatility-aware TTL: pricing/versions/news/markets -> 15 min, standard -> 4 hours, stable -> 24 hours.
 *
 * `createEdgeCache()` layers the in-isolate LRU (`WarmTtlCache`) in front of:
 *   - Cloudflare KV (`env.FALCONET_CACHE` or legacy `env.LS_CACHE`), when bound
 *   - Cloudflare Workers Cache API (`globalThis.caches.default`), when available
 */

export function normalizeCacheKey(query, mode = "auto", adapters = []) {
  const q = String(query || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._/-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const aKey = [...new Set((adapters || []).map((x) => String(x).toLowerCase()))].sort().join(",");
  return `${String(mode || "auto").toLowerCase()}::${aKey}::${q}`;
}

export function inferTtlMs(query, recencyCritical = true) {
  const q = String(query || "");
  if (/\b(today|right\s+now|live|current\s+price|stock\s+price|score|weather|outage|debt\s+to\s+the\s+penny)\b/i.test(q)) {
    return 15 * 60 * 1000; // 15 min
  }
  if (recencyCritical || /\b(latest|2026|2027|pricing|price|release|version|cve|rule|deadline)\b/i.test(q)) {
    return 4 * 60 * 60 * 1000; // 4 hours
  }
  return 24 * 60 * 60 * 1000; // 24 hours
}

export class WarmTtlCache {
  constructor({ maxEntries = 500 } = {}) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get(key, nowMs = Date.now()) {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= nowMs) {
      this.map.delete(key);
      return null;
    }
    // Refresh LRU position
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key, value, ttlMs = 4 * 60 * 60 * 1000, nowMs = Date.now()) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, expiresAt: nowMs + Math.max(1000, ttlMs), storedAt: nowMs });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

export const defaultCache = new WarmTtlCache({ maxEntries: 500 });

function buildCacheApiUrl(namespace, key) {
  const ns = encodeURIComponent(String(namespace || "falconet-v1"));
  return `https://cache.falconet.dev/${ns}/${encodeURIComponent(String(key || ""))}`;
}

function fnv1a32(str, seed, reverse = false) {
  let h = seed >>> 0;
  if (reverse) {
    for (let i = str.length - 1; i >= 0; i--) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  } else {
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function utf8ByteLength(str) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).length;
  }
  return str.length;
}

function clipPrefixSafe(str, maxChars = 180, maxBytes = 460) {
  let prefix = str.slice(0, maxChars);
  // Avoid cutting in the middle of a UTF-16 surrogate pair
  if (prefix.length > 0) {
    const lastCode = prefix.charCodeAt(prefix.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      prefix = prefix.slice(0, -1);
    }
  }
  while (prefix.length > 0 && utf8ByteLength(prefix) > maxBytes) {
    prefix = prefix.slice(0, -1);
    if (prefix.length > 0) {
      const lastCode = prefix.charCodeAt(prefix.length - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        prefix = prefix.slice(0, -1);
      }
    }
  }
  return prefix;
}

export function safeKvKey(key) {
  const s = String(key || "");
  if (s.length <= 200 && utf8ByteLength(s) <= 480) return s;
  const h1 = fnv1a32(s, 0x811c9dc5, false);
  const h2 = fnv1a32(`${s.length}:${s}`, 0x9e3779b9, true);
  const prefix = clipPrefixSafe(s, 180, 460);
  return `${prefix}#${h1}${h2}`;
}

/**
 * Creates a tiered Edge Cache combining in-isolate WarmTtlCache (<1ms) with
 * Cloudflare KV (`env.FALCONET_CACHE`) and/or Cloudflare Cache API (`globalThis.caches.default`).
 * Never throws on cache read/write errors.
 */
export function createEdgeCache({ env = null, ctx = null, memCache = defaultCache, namespace = "falconet-v1" } = {}) {
  const rawKv = env && typeof env === "object" ? (env.FALCONET_CACHE || env.LS_CACHE) : null;
  const kv = rawKv && typeof rawKv.get === "function" ? rawKv : null;
  const edgeCaches =
    typeof globalThis !== "undefined" &&
    globalThis.caches &&
    globalThis.caches.default &&
    typeof globalThis.caches.default.match === "function"
      ? globalThis.caches.default
      : null;

  return {
    async get(key) {
      const k = String(key || "");
      if (!k) return null;

      // Tier 1: In-isolate memory cache (<1ms)
      try {
        if (memCache && typeof memCache.get === "function") {
          const memHit = memCache.get(k);
          if (memHit !== null && memHit !== undefined) return memHit;
        }
      } catch {}

      // Tier 2a: Cloudflare KV binding (`env.LS_CACHE`)
      if (kv) {
        try {
          const kvHit = await kv.get(safeKvKey(k), "json");
          if (kvHit !== null && kvHit !== undefined) {
            try {
              memCache?.set?.(k, kvHit, 15 * 60 * 1000);
            } catch {}
            return kvHit;
          }
        } catch {}
      }

      // Tier 2b: Cloudflare Workers Cache API (`globalThis.caches.default`)
      if (edgeCaches) {
        try {
          const cacheReq = new Request(buildCacheApiUrl(namespace, k), { method: "GET" });
          const matched = await edgeCaches.match(cacheReq);
          if (matched && matched.ok) {
            const parsed = await matched.json();
            if (parsed !== null && parsed !== undefined) {
              try {
                memCache?.set?.(k, parsed, 15 * 60 * 1000);
              } catch {}
              return parsed;
            }
          }
        } catch {}
      }

      return null;
    },

    set(key, value, ttlMs = 4 * 60 * 60 * 1000) {
      const k = String(key || "");
      if (!k || value === undefined) return;
      const effectiveTtlMs = Math.max(1000, Number(ttlMs || 4 * 60 * 60 * 1000));

      // Tier 1: Synchronous in-isolate write
      try {
        memCache?.set?.(k, value, effectiveTtlMs);
      } catch {}

      // Tier 2: Asynchronous edge persistence (KV and/or Cache API)
      if (!kv && !edgeCaches) return;

      const writeTask = (async () => {
        let serialized = "";
        try {
          serialized = JSON.stringify(value);
        } catch {
          return;
        }

        if (kv && typeof kv.put === "function") {
          try {
            // Cloudflare KV requires minimum expirationTtl of 60 seconds
            const expirationTtl = Math.max(60, Math.round(effectiveTtlMs / 1000));
            await kv.put(safeKvKey(k), serialized, { expirationTtl });
          } catch {}
        }

        if (edgeCaches && typeof edgeCaches.put === "function") {
          try {
            const maxAge = Math.max(1, Math.round(effectiveTtlMs / 1000));
            const cacheReq = new Request(buildCacheApiUrl(namespace, k), { method: "GET" });
            const cacheResp = new Response(serialized, {
              status: 200,
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": `public, max-age=${maxAge}`,
              },
            });
            await edgeCaches.put(cacheReq, cacheResp);
          } catch {}
        }
      })().catch(() => {});

      if (ctx && typeof ctx.waitUntil === "function") {
        try {
          ctx.waitUntil(writeTask);
        } catch {}
      }
    },
  };
}
