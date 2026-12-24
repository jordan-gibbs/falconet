/**
 * Declarative Custom HTTP/JSON Data Sources (`src/adapters/custom_sources.mjs`).
 *
 * Lets operators wire any external or internal REST/JSON search API (FRED, USPTO,
 * company wiki, custom microservice, etc.) without editing code:
 *   1. Inline JSON array via `FALCONET_CUSTOM_SOURCES` (Node + Cloudflare Workers)
 *   2. JSON config file via `FALCONET_SOURCES_FILE`, global OS config
 *      `<appConfigDir>/sources.json`, or `<cwd>/falconet.sources.json` ONLY when
 *      `FALCONET_TRUST_WORKSPACE_SOURCES=1` is explicitly set (Node >= 20)
 *
 * Security boundaries:
 *   - `${ENV_VAR}` header placeholders resolve ONLY from non-denylisted env vars and are NEVER logged.
 *   - If ANY `${ENV_VAR}` placeholder in ANY header is blocked or missing, the entire source aborts.
 *   - Public SSRF validation (`sanitizePublicUrl`) is enforced on target, redirect, & result URLs;
 *     `allowPrivateHost: true` is honored ONLY when `FALCONET_ALLOW_PRIVATE_SOURCES=1` is also set.
 *   - Config size (128 KB) and response body size (2 MB) are strictly bounded.
 *
 * Pure Web-standard ESM (lazy Node `fs`/`path` import only in Node runtime).
 */
import { getAppConfigDir, getEnv, isCloudflareWorkerRuntime } from "../core/env.mjs";
import { clipText, isPrivateHost, redactSecrets, safeRedirectFetch, sanitizePublicUrl } from "../core/utils.mjs";

const CUSTOM_UA = "Falconet/0.1 (+https://falconet.dev)";
const MAX_CONFIG_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

const BLOCKED_ENV_NAMES = new Set([
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "PARALLEL_API_KEY",
  "KEENABLE_API_KEY",
  "EXA_API_KEY",
  "TAVILY_API_KEY",
  "BRAVE_API_KEY",
  "LINKUP_API_KEY",
  "PERPLEXITY_API_KEY",
  "SERPER_API_KEY",
  "GITHUB_TOKEN",
  "COURTLISTENER_API_TOKEN",
  "STACKEXCHANGE_KEY",
  "FALCONET_API_KEYS",
  "FALCONET_LLM_API_KEY",
  "FALCONET_DECISIONS_API_KEY",
  "LS_API_KEYS",
  "LS_LLM_API_KEY",
  "LS_DECISIONS_API_KEY",
  "OLLAMA_API_KEY",
  "NPM_TOKEN",
  "GH_TOKEN",
]);

const BLOCKED_ENV_PREFIXES = [
  "AWS_",
  "GCP_",
  "AZURE_",
  "CLOUDFLARE_",
  "GH_TOKEN",
  "GITHUB_",
];

const KEYWORD_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "check", "could",
  "current", "did", "do", "does", "find", "for", "from", "get", "give", "had", "has", "have",
  "how", "i", "if", "in", "into", "is", "it", "its", "latest", "may", "me", "might", "my",
  "of", "on", "or", "our", "out", "please", "recent", "should", "show", "tell", "than", "that",
  "the", "their", "them", "then", "there", "these", "they", "this", "those", "to", "us", "was",
  "we", "were", "what", "when", "where", "which", "who", "whom", "whose", "why", "will", "with",
  "would", "you", "your", "about",
]);

function isTruthyEnvFlag(name, envObj = null) {
  const val = getEnv(name, envObj, "").toLowerCase();
  return val === "1" || val === "true";
}

function utf8ByteLength(text) {
  return new TextEncoder().encode(String(text || "")).byteLength;
}

function isBlockedEnvVar(varName) {
  const upper = String(varName || "").trim().toUpperCase();
  if (!upper) return true;
  if (BLOCKED_ENV_NAMES.has(upper)) return true;
  return BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function extractSearchKeywords(query) {
  const raw = String(query || "").trim();
  if (!raw) return "";
  const cleaned = raw
    .replace(/[?!,;:"'()[\]{}]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[._/-]+|[._/-]+$/g, ""))
    .filter((t) => t.length >= 2 && !KEYWORD_STOPWORDS.has(t.toLowerCase()));
  return cleaned.length ? cleaned.join(" ") : raw;
}

function safeSlug(raw, idx = 0) {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return cleaned.length >= 2 ? cleaned : `custom_${idx + 1}`;
}

function getByDotPath(obj, dotPath) {
  if (!obj || typeof obj !== "object") return undefined;
  const raw = String(dotPath || "").trim();
  if (!raw) return obj;
  let cur = obj;
  for (const seg of raw.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)];
    } else if (typeof cur === "object") {
      cur = cur[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

function extractItemsArray(payload, resultsPath) {
  if (resultsPath) {
    const targeted = getByDotPath(payload, resultsPath);
    return Array.isArray(targeted) ? targeted : [];
  }
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const key of ["results", "items", "hits", "data", "documents", "entries", "records", "observations"]) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  if (payload.data && typeof payload.data === "object") {
    for (const key of ["results", "items", "hits", "records"]) {
      if (Array.isArray(payload.data[key])) return payload.data[key];
    }
  }
  return [];
}

function substituteQueryTemplate(value, query, encodeForUrl = false) {
  const rawQuery = String(query || "");
  const keywords = extractSearchKeywords(rawQuery);
  const queryRep = encodeForUrl ? encodeURIComponent(rawQuery) : rawQuery;
  const kwRep = encodeForUrl ? encodeURIComponent(keywords) : keywords;
  if (typeof value === "string") {
    return value
      .replace(/\{\{\s*query\s*\}\}/gi, queryRep)
      .replace(/\{\{\s*keywords\s*\}\}/gi, kwRep);
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteQueryTemplate(item, query, encodeForUrl));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteQueryTemplate(v, query, encodeForUrl);
    }
    return out;
  }
  return value;
}

function resolveHeaderPlaceholders(rawHeaders, envObj = null) {
  const resolved = {};
  const secrets = [];

  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
    return { headers: resolved, secrets, error: "" };
  }

  for (const [headerName, rawVal] of Object.entries(rawHeaders)) {
    if (!headerName || rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal);
    let placeholderErr = "";
    const replaced = strVal.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, varName) => {
      if (placeholderErr) return "";
      if (isBlockedEnvVar(varName)) {
        placeholderErr = `blocked_env:${varName}`;
        return "";
      }
      const val = getEnv(varName, envObj, "");
      if (!val) {
        placeholderErr = `missing_env:${varName}`;
        return "";
      }
      secrets.push(val);
      return val;
    });
    if (placeholderErr) {
      return { headers: {}, secrets: [], error: placeholderErr };
    }
    if (replaced.trim()) {
      resolved[headerName] = replaced;
    }
  }

  return { headers: resolved, secrets, error: "" };
}

function validateTargetUrl(rawUrl, allowPrivateHost = false, allowPrivateEnv = false) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return { ok: false, error: "empty_url" };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "bad_protocol" };
  }
  if (isPrivateHost(parsed.hostname)) {
    if (allowPrivateHost && allowPrivateEnv) {
      return { ok: true, url: parsed.toString(), origin: parsed.origin };
    }
    return { ok: false, error: "private_host_disabled" };
  }
  const safe = sanitizePublicUrl(trimmed);
  return safe.ok
    ? { ok: true, url: safe.url, origin: new URL(safe.url).origin }
    : { ok: false, error: safe.reason || "blocked_url" };
}

async function readBoundedResponseText(resp, maxBytes = MAX_RESPONSE_BYTES) {
  const clHeader = resp.headers?.get?.("content-length");
  if (clHeader !== null && clHeader !== undefined && clHeader !== "") {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      resp.body?.cancel?.().catch(() => {});
      throw new Error("response_too_large");
    }
  }

  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const len = value?.byteLength || 0;
        totalBytes += len;
        if (totalBytes > maxBytes) {
          reader.cancel().catch(() => {});
          throw new Error("response_too_large");
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      return chunks.join("");
    } finally {
      reader.releaseLock?.();
    }
  }

  const txt = await resp.text();
  if (utf8ByteLength(txt) > maxBytes) {
    throw new Error("response_too_large");
  }
  return txt;
}

function sanitizeResultUrl(rawUrl, sourceOrigin, effectiveAllowPrivate = false) {
  const safe = sanitizePublicUrl(rawUrl);
  if (safe.ok) return { ok: true, url: safe.url, host: safe.host, allowPrivateUrl: false };
  if (!effectiveAllowPrivate) return { ok: false };
  try {
    const u = new URL(String(rawUrl || "").trim());
    if ((u.protocol === "http:" || u.protocol === "https:") && u.origin === sourceOrigin) {
      return {
        ok: true,
        url: u.toString(),
        host: u.hostname.toLowerCase(),
        allowPrivateUrl: true,
      };
    }
  } catch {}
  return { ok: false };
}

function normalizeSourceDef(raw, idx = 0) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawUrl = String(raw.url || "").trim();
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null;

  const slug = safeSlug(raw.slug || raw.id || raw.name, idx);
  const label = String(raw.label || raw.name || slug).trim().slice(0, 80);
  const method = String(raw.method || "GET").trim().toUpperCase() === "POST" ? "POST" : "GET";
  const matchKeywords = Array.isArray(raw.matchKeywords || raw.keywords)
    ? (raw.matchKeywords || raw.keywords).map((s) => String(s || "").trim().toLowerCase()).filter((s) => s.length >= 2)
    : [];
  const alwaysRun = Boolean(raw.alwaysRun);
  const allowPrivateHost = Boolean(raw.allowPrivateHost);
  const maxResults = Math.min(10, Math.max(1, Number(raw.maxResults || 5) || 5));
  const authority = Math.min(5, Math.max(1, Number(raw.authority || 3.6) || 3.6));
  const resultsPath = String(raw.resultsPath || "").trim();
  const fields = raw.fields && typeof raw.fields === "object" ? raw.fields : {};

  return {
    slug,
    label,
    url: rawUrl,
    method,
    headers: raw.headers && typeof raw.headers === "object" ? raw.headers : {},
    body: raw.body ?? null,
    resultsPath,
    fields: {
      title: String(fields.title || "title"),
      url: String(fields.url || "url"),
      text: String(fields.text || "text"),
      date: String(fields.date || "date"),
    },
    matchKeywords,
    alwaysRun,
    allowPrivateHost,
    maxResults,
    authority,
  };
}

function parseSourcesJson(rawText) {
  const parsed = JSON.parse(String(rawText || "").replace(/^\uFEFF/, ""));
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.sources) ? parsed.sources : [];
  const out = [];
  const seen = new Set();
  list.forEach((entry, idx) => {
    const norm = normalizeSourceDef(entry, idx);
    if (!norm || seen.has(norm.slug)) return;
    seen.add(norm.slug);
    out.push(norm);
  });
  return out;
}

/**
 * Loads declarative custom HTTP source definitions from env JSON or trusted Node config file.
 * Safe in Cloudflare Workers (skips filesystem reads automatically).
 * Does NOT auto-load `<cwd>/falconet.sources.json` unless `FALCONET_TRUST_WORKSPACE_SOURCES=1`.
 */
export async function loadCustomSourcesConfig({ env = null, cwd = "", homeDir = undefined } = {}) {
  const inlineJson = getEnv("FALCONET_CUSTOM_SOURCES", env, "");
  if (inlineJson) {
    if (utf8ByteLength(inlineJson) > MAX_CONFIG_BYTES) {
      return { sources: [], sourceOrigin: "env:FALCONET_CUSTOM_SOURCES", error: "config_too_large" };
    }
    try {
      return { sources: parseSourcesJson(inlineJson), sourceOrigin: "env:FALCONET_CUSTOM_SOURCES" };
    } catch {
      return { sources: [], sourceOrigin: "env:FALCONET_CUSTOM_SOURCES", error: "invalid_json" };
    }
  }

  if (isCloudflareWorkerRuntime() || typeof process === "undefined" || !process.versions?.node) {
    return { sources: [], sourceOrigin: "" };
  }

  try {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const explicitFile = getEnv("FALCONET_SOURCES_FILE", env, "");
    const trustWorkspace = isTruthyEnvFlag("FALCONET_TRUST_WORKSPACE_SOURCES", env);
    const effectiveCwd = cwd || (() => {
      try {
        return process.cwd();
      } catch {
        return "";
      }
    })();
    const globalDir = getAppConfigDir({
      ...(homeDir !== undefined ? { homeDir } : {}),
      ...(env ? { env } : {}),
    });
    const candidates = [
      explicitFile,
      trustWorkspace && effectiveCwd ? path.join(effectiveCwd, "falconet.sources.json") : "",
      globalDir ? path.join(globalDir, "sources.json") : "",
    ].filter(Boolean);

    for (const filePath of candidates) {
      const resolved = path.resolve(filePath);
      if (!fs.existsSync(resolved)) continue;
      const st = fs.statSync(resolved);
      if (!st.isFile()) continue;
      if (st.size > MAX_CONFIG_BYTES) {
        return { sources: [], sourceOrigin: resolved, error: "config_too_large" };
      }
      const raw = fs.readFileSync(resolved, "utf8");
      return { sources: parseSourcesJson(raw), sourceOrigin: resolved };
    }
  } catch {
    return { sources: [], sourceOrigin: "", error: "load_failed" };
  }

  return { sources: [], sourceOrigin: "" };
}

/**
 * Returns secret-redacted metadata for configured custom HTTP sources (`doctor` / `sources`).
 */
export async function inspectCustomSources({ env = null, cwd = "", homeDir = undefined } = {}) {
  const loaded = await loadCustomSourcesConfig({ env, cwd, homeDir });
  return {
    sourceOrigin: loaded.sourceOrigin || "",
    error: loaded.error || null,
    sources: loaded.sources.map((s) => {
      let hostDisplay = "";
      try {
        const u = new URL(s.url.replace(/\{\{\s*(?:query|keywords)\s*\}\}/gi, "q"));
        hostDisplay = `${u.protocol}//${u.host}`;
      } catch {
        hostDisplay = "[invalid-url]";
      }
      return {
        slug: s.slug,
        label: s.label,
        method: s.method,
        endpoint: hostDisplay,
        alwaysRun: s.alwaysRun,
        allowPrivateHost: s.allowPrivateHost,
        matchKeywords: s.matchKeywords,
      };
    }),
  };
}

function shouldRunCustomSource(source, query, explicitSlugs = []) {
  const explicit = new Set((explicitSlugs || []).map((s) => String(s || "").trim().toLowerCase()));
  if (explicit.has(source.slug)) return true;
  if (explicit.size > 0) return false;
  if (source.alwaysRun) return true;
  if (!source.matchKeywords.length) return false;
  const qLow = String(query || "").toLowerCase();
  return source.matchKeywords.some((kw) => qLow.includes(kw));
}

async function runSingleCustomSource(source, { query, env = null, timeoutMs = 3500, fetchImpl = fetch }) {
  const t0 = performance.now();
  const { headers: resolvedHeaders, secrets, error: headerError } = resolveHeaderPlaceholders(source.headers, env);
  if (headerError) {
    return {
      ok: false,
      adapter: source.slug,
      results: [],
      elapsed_ms: 0,
      error: headerError,
    };
  }

  let targetUrl = substituteQueryTemplate(source.url, query, true);
  if (source.method === "GET" && !/\{\{\s*(?:query|keywords)\s*\}\}/i.test(source.url)) {
    const sep = targetUrl.includes("?") ? "&" : "?";
    targetUrl = `${targetUrl}${sep}q=${encodeURIComponent(query)}`;
  }

  const allowPrivateEnv = isTruthyEnvFlag("FALCONET_ALLOW_PRIVATE_SOURCES", env);
  const effectiveAllowPrivate = Boolean(source.allowPrivateHost && allowPrivateEnv);
  const validTarget = validateTargetUrl(targetUrl, source.allowPrivateHost, allowPrivateEnv);
  if (!validTarget.ok) {
    return {
      ok: false,
      adapter: source.slug,
      results: [],
      elapsed_ms: 0,
      error: `blocked_target:${validTarget.error}`,
    };
  }

  try {
    const reqHeaders = {
      Accept: "application/json",
      "User-Agent": CUSTOM_UA,
      ...resolvedHeaders,
    };
    const init = { method: source.method, headers: reqHeaders };
    if (source.method === "POST") {
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
        reqHeaders["Content-Type"] = "application/json";
      }
      const bodyPayload = source.body !== null ? substituteQueryTemplate(source.body, query, false) : { query };
      init.body = typeof bodyPayload === "string" ? bodyPayload : JSON.stringify(bodyPayload);
    }

    const resp = await safeRedirectFetch(validTarget.url, init, {
      allowPrivateHost: effectiveAllowPrivate,
      maxRedirects: MAX_REDIRECTS,
      timeoutMs,
      fetchImpl,
    });
    if (!resp.ok) {
      resp.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        adapter: source.slug,
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        error: `http_${resp.status}`,
      };
    }

    const rawBody = await readBoundedResponseText(resp, MAX_RESPONSE_BYTES);
    const payload = JSON.parse(rawBody);
    const rawItems = extractItemsArray(payload, source.resultsPath);
    const results = [];

    for (const item of rawItems) {
      if (results.length >= source.maxResults) break;
      if (!item || typeof item !== "object") continue;

      const rawTitle = getByDotPath(item, source.fields.title) || item.title || item.name || source.label;
      const rawUrl = getByDotPath(item, source.fields.url) || item.url || item.link || item.html_url || validTarget.url;
      const rawText =
        getByDotPath(item, source.fields.text) ||
        item.text ||
        item.snippet ||
        item.content ||
        item.summary ||
        item.description ||
        "";
      const rawDate = getByDotPath(item, source.fields.date) || item.date || item.published_at || item.updated_at || "";

      const safeUrl = sanitizeResultUrl(rawUrl, validTarget.origin, effectiveAllowPrivate);
      if (!safeUrl.ok) continue;

      const text = clipText(typeof rawText === "string" ? rawText : JSON.stringify(rawText), 1000);
      if (!text) continue;

      results.push({
        url: safeUrl.url,
        host: safeUrl.host,
        allowPrivateUrl: safeUrl.allowPrivateUrl,
        title: clipText(String(rawTitle || source.label), 140),
        text,
        published_at: String(rawDate || "").slice(0, 10),
        provider: `custom:${source.slug}`,
        origin: "structured",
        authority: source.authority,
      });
    }

    return { ok: true, adapter: source.slug, results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return {
      ok: false,
      adapter: source.slug,
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      error: redactSecrets(err?.message || err, secrets),
    };
  }
}

/**
 * Executes all matching declarative custom HTTP sources concurrently.
 */
export async function searchCustomSources({
  query,
  explicitSlugs = [],
  env = null,
  cwd = "",
  homeDir = undefined,
  timeoutMs = 3500,
  fetchImpl = fetch,
} = {}) {
  const loaded = await loadCustomSourcesConfig({ env, cwd, homeDir });
  if (!loaded.sources.length) {
    return { ok: true, results: [], stats: [], configuredCount: 0 };
  }

  const matched = loaded.sources.filter((s) => shouldRunCustomSource(s, query, explicitSlugs)).slice(0, 4);
  if (!matched.length) {
    return { ok: true, results: [], stats: [], configuredCount: loaded.sources.length };
  }

  const runs = await Promise.all(
    matched.map((s) => runSingleCustomSource(s, { query, env, timeoutMs, fetchImpl }))
  );

  const results = [];
  const stats = [];
  for (const r of runs) {
    stats.push({
      adapter: `custom:${r.adapter}`,
      ok: Boolean(r.ok),
      hits: (r.results || []).length,
      elapsed_ms: r.elapsed_ms || 0,
      ...(r.error ? { error: r.error } : {}),
    });
    for (const item of r.results || []) results.push(item);
  }

  return { ok: true, results, stats, configuredCount: loaded.sources.length };
}
