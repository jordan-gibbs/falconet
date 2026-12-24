/**
 * Trueground L1 Verified Cartridges Adapter (`src/adapters/trueground_l1.mjs`).
 *
 * Ultra-fast (<5ms warm, $0.000) BM25 matcher over Trueground's daily-monitored
 * live knowledge cartridges (`tree.json` + lazy-cached `bundle.json` leaves).
 *
 * Worker-compatible loading priority:
 *   (a) `env.FALCONET_L1_BUCKET` (Cloudflare R2: `tree.json` + `<rel_dir>/bundle.json`)
 *   (b) `env.FALCONET_L1_KV` (Cloudflare KV: `l1:tree` + `l1:bundle:<rel_dir>`)
 *   (c) `FALCONET_L1_BASE_URL` (HTTP fetch `<base>/tree.json` + `<base>/<rel_dir>/bundle.json`, cached in memory)
 *   (d) Local Node `fs` discovery (`TRUEGROUND_CARTRIDGES_DIR` or `./cartridges`)
 */
import { getEnv, isCloudflareWorkerRuntime } from "../core/env.mjs";
import { clipText, fetchWithTimeout, sanitizePublicUrl } from "../core/utils.mjs";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could",
  "did", "do", "does", "for", "from", "had", "has", "have", "how", "i", "if", "in",
  "into", "is", "it", "its", "may", "might", "more", "most", "my", "no", "not", "now",
  "of", "on", "only", "or", "our", "out", "over", "should", "so", "some", "such", "than",
  "that", "the", "their", "them", "then", "there", "these", "they", "this", "those", "to",
  "too", "up", "us", "very", "was", "we", "were", "what", "when", "where", "which", "who",
  "why", "will", "with", "would", "you", "your", "about", "all", "also", "any", "but",
  "get", "just", "need", "new", "still", "use", "using", "want", "good", "plan", "should",
  "current", "recent", "latest", "top", "full", "year", "report", "reported", "data",
  "revenue", "income", "net", "debt", "public", "total", "compare", "explain", "difference",
  "between", "tradeoff", "tradeoffs",
]);

function stem(tok) {
  const t = String(tok || "").toLowerCase().trim();
  if (t.length <= 3) return t;
  if (t.endsWith("ies") && t.length >= 5) return t.slice(0, -3) + "y";
  if (t.endsWith("ing") && t.length >= 6) return t.slice(0, -3);
  if (t.endsWith("ed") && t.length >= 5) return t.slice(0, -2);
  if (t.endsWith("s") && !t.endsWith("ss") && !t.endsWith("us") && !t.endsWith("is")) return t.slice(0, -1);
  return t;
}

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9._/@-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[._/-]+|[._/-]+$/g, ""))
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
    .map(stem);
}

function cleanRelDir(relDir) {
  return String(relDir || "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("/");
}

// Per-source-key caches (pure data only, never holding request-scoped I/O handles)
const indexCache = new Map();
const indexLoadPromises = new Map();
const bundleCache = new Map();
const MAX_BUNDLE_CACHE = 128;

export function clearL1Cache() {
  indexCache.clear();
  indexLoadPromises.clear();
  bundleCache.clear();
}

function putBundleCache(cacheKey, parsed) {
  if (bundleCache.has(cacheKey)) bundleCache.delete(cacheKey);
  bundleCache.set(cacheKey, parsed);
  while (bundleCache.size > MAX_BUNDLE_CACHE) {
    const oldest = bundleCache.keys().next().value;
    bundleCache.delete(oldest);
  }
}

function buildBm25Index(tree, meta) {
  const nodes = Array.isArray(tree?.nodes) ? tree.nodes.filter((n) => n?.path && n.status !== "disabled") : [];
  if (!nodes.length) return null;

  // Build in-memory IDF + per-node weighted token frequency map (<5ms once)
  const df = new Map();
  const docs = nodes.map((n) => {
    const titleToks = tokenize(`${n.title || ""} ${String(n.path || "").replace(/\//g, " ")}`);
    const hintToks = tokenize(`${(n.scope_hints || []).join(" ")} ${n.routing_summary || ""}`);
    const tf = new Map();
    for (const t of titleToks) tf.set(t, (tf.get(t) || 0) + 3.0);
    for (const t of hintToks) tf.set(t, (tf.get(t) || 0) + 1.0);
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);

    const antiPhrases = String(n.anti_scope || "")
      .split(/[,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length >= 4);

    return { node: n, tf, len: Math.max(1, titleToks.length * 3 + hintToks.length), antiPhrases };
  });

  const N = Math.max(1, docs.length);
  const avgdl = docs.reduce((s, d) => s + d.len, 0) / N;
  const idf = new Map();
  for (const [tok, count] of df.entries()) {
    idf.set(tok, Math.log(1 + (N - count + 0.5) / (count + 0.5)));
  }

  return { ...meta, docs, idf, avgdl, nodeCount: N };
}

async function parseR2Json(obj) {
  if (!obj) return null;
  if (typeof obj.json === "function") return await obj.json();
  if (typeof obj.text === "function") return JSON.parse(await obj.text());
  if (typeof obj === "string") return JSON.parse(obj);
  if (typeof obj === "object") return obj;
  return null;
}

async function resolveCartridgesDir(overrideDir = "", env = null) {
  if (isCloudflareWorkerRuntime() || typeof process === "undefined" || !process.versions?.node) return "";
  try {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const url = await import("node:url");
    const here = path.dirname(url.fileURLToPath(import.meta.url));
    const candidates = [
      overrideDir,
      getEnv("TRUEGROUND_CARTRIDGES_DIR", env, ""),
      path.resolve(here, "../../cartridges"),
    ].filter(Boolean);
    for (const dir of candidates) {
      if (fs.existsSync(path.join(dir, "tree.json"))) return dir;
    }
  } catch {}
  return "";
}

async function getOrLoadIndex(sourceKey, loadFn) {
  if (indexCache.has(sourceKey)) return indexCache.get(sourceKey);
  if (indexLoadPromises.has(sourceKey)) return indexLoadPromises.get(sourceKey);

  const promise = (async () => {
    try {
      const idx = await loadFn();
      if (idx) indexCache.set(sourceKey, idx);
      return idx;
    } catch {
      return null;
    } finally {
      indexLoadPromises.delete(sourceKey);
    }
  })();

  indexLoadPromises.set(sourceKey, promise);
  return promise;
}

async function loadL1Index({ cartridgesDir = "", env = null, fetchImpl = fetch } = {}) {
  // Explicit local override takes priority for backward compatibility
  if (cartridgesDir) {
    const dir = await resolveCartridgesDir(cartridgesDir, env);
    if (!dir) return null;
    return getOrLoadIndex(`fs:${dir}`, async () => {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const tree = JSON.parse(fs.readFileSync(path.join(dir, "tree.json"), "utf8"));
      return buildBm25Index(tree, { sourceType: "fs", sourceKey: `fs:${dir}`, dir });
    });
  }

  // (a) Cloudflare R2 (`env.FALCONET_L1_BUCKET` or legacy `env.LS_L1_BUCKET`)
  const r2Bucket = env && typeof env === "object" ? (env.FALCONET_L1_BUCKET || env.LS_L1_BUCKET) : null;
  if (r2Bucket && typeof r2Bucket.get === "function") {
    const r2Key = "r2:FALCONET_L1_BUCKET";
    const idx = await getOrLoadIndex(r2Key, async () => {
      const obj = await r2Bucket.get("tree.json");
      const tree = await parseR2Json(obj);
      return buildBm25Index(tree, { sourceType: "r2", sourceKey: r2Key });
    });
    if (idx) return idx;
  }

  // (b) Cloudflare KV (`env.FALCONET_L1_KV` or legacy `env.LS_L1_KV`)
  const l1Kv = env && typeof env === "object" ? (env.FALCONET_L1_KV || env.LS_L1_KV) : null;
  if (l1Kv && typeof l1Kv.get === "function") {
    const kvKey = "kv:FALCONET_L1_KV";
    const idx = await getOrLoadIndex(kvKey, async () => {
      const tree = await l1Kv.get("l1:tree", "json");
      return buildBm25Index(tree, { sourceType: "kv", sourceKey: kvKey });
    });
    if (idx) return idx;
  }

  // (c) HTTP base URL (`FALCONET_L1_BASE_URL` / `LS_L1_BASE_URL` / `TRUEGROUND_L1_BASE_URL`)
  const rawBaseUrl = getEnv("FALCONET_L1_BASE_URL", env, "") || getEnv("TRUEGROUND_L1_BASE_URL", env, "");
  if (rawBaseUrl) {
    const baseUrl = rawBaseUrl.replace(/\/+$/, "");
    if (/^https?:\/\//i.test(baseUrl)) {
      const httpKey = `http:${baseUrl}`;
      const idx = await getOrLoadIndex(httpKey, async () => {
        const resp = await fetchWithTimeout(
          `${baseUrl}/tree.json`,
          { method: "GET", headers: { Accept: "application/json" } },
          4000,
          fetchImpl
        );
        if (!resp.ok) return null;
        const tree = await resp.json();
        return buildBm25Index(tree, { sourceType: "http", sourceKey: httpKey, baseUrl });
      });
      if (idx) return idx;
    }
  }

  // (d) Local Node filesystem discovery
  const dir = await resolveCartridgesDir("", env);
  if (!dir) return null;
  return getOrLoadIndex(`fs:${dir}`, async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const tree = JSON.parse(fs.readFileSync(path.join(dir, "tree.json"), "utf8"));
    return buildBm25Index(tree, { sourceType: "fs", sourceKey: `fs:${dir}`, dir });
  });
}

async function loadBundle(idx, relDir, { env = null, fetchImpl = fetch } = {}) {
  const safeRel = cleanRelDir(relDir);
  if (!safeRel) return null;

  const cacheKey = `${idx.sourceKey}::${safeRel}`;
  if (bundleCache.has(cacheKey)) {
    const hit = bundleCache.get(cacheKey);
    // Refresh LRU order
    bundleCache.delete(cacheKey);
    bundleCache.set(cacheKey, hit);
    return hit;
  }

  try {
    let parsed = null;
    if (idx.sourceType === "r2") {
      const r2Bucket = env?.FALCONET_L1_BUCKET || env?.LS_L1_BUCKET;
      if (!r2Bucket || typeof r2Bucket.get !== "function") return null;
      const obj = await r2Bucket.get(`${safeRel}/bundle.json`);
      parsed = await parseR2Json(obj);
    } else if (idx.sourceType === "kv") {
      const l1Kv = env?.FALCONET_L1_KV || env?.LS_L1_KV;
      if (!l1Kv || typeof l1Kv.get !== "function") return null;
      parsed = await l1Kv.get(`l1:bundle:${safeRel}`, "json");
    } else if (idx.sourceType === "http") {
      const resp = await fetchWithTimeout(
        `${idx.baseUrl}/${safeRel}/bundle.json`,
        { method: "GET", headers: { Accept: "application/json" } },
        4000,
        fetchImpl
      );
      if (!resp.ok) return null;
      parsed = await resp.json();
    } else if (idx.sourceType === "fs") {
      if (isCloudflareWorkerRuntime() || typeof process === "undefined" || !process.versions?.node) return null;
      const fs = await import("node:fs");
      const path = await import("node:path");
      const fp = path.join(idx.dir, safeRel, "bundle.json");
      if (!fs.existsSync(fp)) return null;
      parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    }

    if (parsed && typeof parsed === "object") {
      putBundleCache(cacheKey, parsed);
      return parsed;
    }
  } catch {}
  return null;
}

function scoreTokensOverlap(qTokSet, text, idf) {
  const toks = new Set(tokenize(text));
  let score = 0;
  let hits = 0;
  for (const qt of qTokSet) {
    if (toks.has(qt)) {
      hits++;
      score += idf ? (idf.get(qt) || 1.5) : 1.5;
    }
  }
  return { score, hits };
}

export async function searchTruegroundL1({ query, cartridgesDir = "", maxCards = 6, env = null, fetchImpl = fetch } = {}) {
  const t0 = performance.now();
  const idx = await loadL1Index({ cartridgesDir, env, fetchImpl });
  if (!idx) {
    return {
      ok: true,
      adapter: "trueground_l1",
      results: [],
      elapsed_ms: 0,
      skipped: "no_l1_source",
    };
  }

  const qRaw = String(query || "").trim();
  const qLow = qRaw.toLowerCase();
  const qToks = [...new Set(tokenize(qRaw))];
  if (qToks.length < 2) {
    return { ok: true, adapter: "trueground_l1", source: idx.sourceType, results: [], elapsed_ms: 0 };
  }

  const k1 = 1.2;
  const b = 0.75;
  const scoredLeaves = [];
  for (const d of idx.docs) {
    if (d.antiPhrases.some((p) => qLow.includes(p))) continue;
    let bm25 = 0;
    let uniqueHits = 0;
    for (const qt of qToks) {
      const f = d.tf.get(qt) || 0;
      if (f <= 0) continue;
      uniqueHits++;
      const w = idx.idf.get(qt) || 1.0;
      bm25 += w * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / idx.avgdl)));
    }
    if (uniqueHits >= 2 && bm25 >= 9.0) {
      scoredLeaves.push({ node: d.node, score: bm25, uniqueHits });
    }
  }

  scoredLeaves.sort((a, b) => b.score - a.score);
  const topLeaves = scoredLeaves.slice(0, 2);
  if (!topLeaves.length) {
    return {
      ok: true,
      adapter: "trueground_l1",
      source: idx.sourceType,
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
    };
  }

  const qTokSet = new Set(qToks);
  const scoredItems = [];

  for (const leaf of topLeaves) {
    const bundle = await loadBundle(idx, leaf.node.rel_dir, { env, fetchImpl });
    if (!bundle) continue;
    const leafPath = leaf.node.path;

    // 1. Score active cards
    for (const c of Array.isArray(bundle.cards) ? bundle.cards : []) {
      if (!c?.summary && !c?.rendered) continue;
      const hay = `${c.title || ""} ${c.summary || ""} ${(c.identifiers || []).join(" ")} ${(c.tags || []).join(" ")}`;
      const { score, hits } = scoreTokensOverlap(qTokSet, hay, idx.idf);
      if (hits < 2 || score < 3.2) continue;
      const src = Array.isArray(c.sources) && c.sources[0] ? c.sources[0] : null;
      const safe = src?.url ? sanitizePublicUrl(src.url) : { ok: false, url: "", host: "" };
      if (!safe.ok) continue;
      const quotePart = src?.quote ? ` Quote: "${clipText(src.quote, 220)}"` : "";
      scoredItems.push({
        score: score + (c.confidence === "first_hand" ? 1.5 : 0) + (c.kind === "deprecation" ? 1.2 : 0),
        item: {
          url: safe.url,
          host: safe.host,
          title: `[Trueground L1 ${leafPath}] ${c.title || safe.host}`,
          published_at: String(c.event_date || c.last_verified || "").slice(0, 10),
          text: clipText(`${c.summary || c.rendered}${quotePart}`, 1100),
          origin: "structured",
          provider: "trueground_l1",
          authority: 4.9,
        },
      });
    }

    // 2. Score synthesis obsolete_premises and axioms (goldmine for traps & paradigm shifts)
    const syn = bundle.synthesis || {};
    const synBuckets = [
      ...(Array.isArray(syn.obsolete) ? syn.obsolete : []).map((x) => ({ kind: "obsolete", x })),
      ...(Array.isArray(syn.axioms) ? syn.axioms : []).map((x) => ({ kind: "axiom", x })),
    ];
    for (const { kind, x } of synBuckets) {
      if (!x || typeof x !== "object") continue;
      const hay = `${x.title || ""} ${x.statement || ""} ${x.obsolete_belief || ""} ${x.replacement_truth || ""}`;
      const { score, hits } = scoreTokensOverlap(qTokSet, hay, idx.idf);
      if (hits < 2 || score < 3.2) continue;
      const rawUrl = x.source_url || x.sources?.[0]?.url || "";
      const safe = sanitizePublicUrl(rawUrl);
      const url = safe.ok ? safe.url : `https://trueground.dev/cartridges${leafPath}`;
      const host = safe.ok ? safe.host : "trueground.dev";
      const txt =
        kind === "obsolete"
          ? `OBSOLETE PREMISE: ${x.obsolete_belief || x.title || ""} -> REALITY NOW: ${x.replacement_truth || x.statement || ""}`
          : `VERIFIED AXIOM (${leafPath}): ${x.title || ""} - ${x.statement || ""}`;
      scoredItems.push({
        score: score + (kind === "obsolete" ? 3.2 : 2.2),
        item: {
          url,
          host,
          title: `[Trueground L1 ${leafPath}] ${x.title || kind}`,
          published_at: String(x.verified_at || leaf.node.last_successful_fetch_at || "").slice(0, 10),
          text: clipText(txt, 1100),
          origin: "structured",
          provider: "trueground_l1",
          authority: 4.95,
        },
      });
    }
  }

  scoredItems.sort((a, b) => b.score - a.score);
  const picked = [];
  const seenText = new Set();
  for (const s of scoredItems) {
    const key = s.item.text.slice(0, 80).toLowerCase();
    if (seenText.has(key)) continue;
    seenText.add(key);
    picked.push(s.item);
    if (picked.length >= maxCards) break;
  }

  return {
    ok: true,
    adapter: "trueground_l1",
    source: idx.sourceType,
    leaves: topLeaves.map((l) => l.node.path),
    results: picked,
    elapsed_ms: Math.round(performance.now() - t0),
  };
}
