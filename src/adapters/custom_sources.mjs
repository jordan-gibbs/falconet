/**
 * Declarative Custom HTTP/JSON Data Sources (`src/adapters/custom_sources.mjs`).
 *
 * Lets operators wire any external or internal REST/JSON search API (FRED, USPTO,
 * company wiki, custom microservice, etc.) without editing code:
 *   1. Inline JSON array via `FALCONET_CUSTOM_SOURCES` (Node + Cloudflare Workers)
 *   2. JSON config file via `FALCONET_SOURCES_FILE`, `./falconet.sources.json`,
 *      or global OS config `<appConfigDir>/sources.json` (Node >= 20)
 *
 * Security boundaries:
 *   - `${ENV_VAR}` header placeholders resolve ONLY from env / process.env and are NEVER logged.
 *   - Public SSRF validation (`sanitizePublicUrl`) is enforced on target & result URLs unless
 *     the operator explicitly sets `allowPrivateHost: true` on that source definition.
 *   - Sources with unresolved `${ENV_VAR}` placeholders in Authorization / API-key headers are skipped safely.
 *
 * Pure Web-standard ESM (lazy Node `fs`/`path` import only in Node runtime).
 */
import { getAppConfigDir, getEnv } from "../core/env.mjs";
import { clipText, fetchWithTimeout, sanitizePublicUrl } from "../core/utils.mjs";

const CUSTOM_UA = "Falconet/0.1 (+https://falconet.dev)";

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
  const replacement = encodeForUrl ? encodeURIComponent(query) : String(query || "");
  if (typeof value === "string") {
    return value.replace(/\{\{\s*query\s*\}\}/gi, replacement);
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
  let missingSecretVar = "";

  if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
    return { headers: resolved, secrets, missingSecretVar };
  }

  for (const [headerName, rawVal] of Object.entries(rawHeaders)) {
    if (!headerName || rawVal === undefined || rawVal === null) continue;
    const strVal = String(rawVal);
    let missingInHeader = "";
    const replaced = strVal.replace(/\$\{([A-Z0-9_]+)\}/g, (_, varName) => {
      const val = getEnv(varName, envObj, "");
      if (!val) {
        missingInHeader = varName;
        return "";
      }
      secrets.push(val);
      return val;
    });
    if (missingInHeader) {
      if (/^(authorization|x-api-key|api-key|x-auth-token)$/i.test(headerName)) {
        missingSecretVar = missingInHeader;
      }
      continue;
    }
    if (replaced.trim()) {
      resolved[headerName] = replaced;
    }
  }

  return { headers: resolved, secrets, missingSecretVar };
}

function redactSecrets(text, secrets = []) {
  let out = String(text || "");
  for (const sec of secrets) {
    if (sec && sec.length >= 4) out = out.replaceAll(sec, "[REDACTED]");
  }
  return out;
}

function validateTargetUrl(rawUrl, allowPrivateHost = false) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return { ok: false, error: "empty_url" };
  if (!allowPrivateHost) {
    const safe = sanitizePublicUrl(trimmed);
    return safe.ok ? { ok: true, url: safe.url, origin: new URL(safe.url).origin } : { ok: false, error: safe.reason || "blocked_url" };
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, error: "bad_protocol" };
    return { ok: true, url: u.toString(), origin: u.origin };
  } catch {
    return { ok: false, error: "invalid_url" };
  }
}

function sanitizeResultUrl(rawUrl, sourceOrigin, allowPrivateHost = false) {
  const safe = sanitizePublicUrl(rawUrl);
  if (safe.ok) return { ok: true, url: safe.url, host: safe.host, allowPrivateUrl: false };
  if (!allowPrivateHost) return { ok: false };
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
 * Loads declarative custom HTTP source definitions from env JSON or Node config file.
 * Safe in Cloudflare Workers (skips filesystem reads automatically).
 */
export async function loadCustomSourcesConfig({ env = null, cwd = "", homeDir = undefined } = {}) {
  const inlineJson = getEnv("FALCONET_CUSTOM_SOURCES", env, "");
  if (inlineJson) {
    try {
      return { sources: parseSourcesJson(inlineJson), sourceOrigin: "env:FALCONET_CUSTOM_SOURCES" };
    } catch {
      return { sources: [], sourceOrigin: "env:FALCONET_CUSTOM_SOURCES", error: "invalid_json" };
    }
  }

  if (typeof process === "undefined" || !process.versions?.node) {
    return { sources: [], sourceOrigin: "" };
  }

  try {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const explicitFile = getEnv("FALCONET_SOURCES_FILE", env, "");
    const effectiveCwd = cwd || (() => {
      try {
        return process.cwd();
      } catch {
        return "";
      }
    })();
    const globalDir = getAppConfigDir(homeDir !== undefined ? { homeDir } : {});
    const candidates = [
      explicitFile,
      effectiveCwd ? path.join(effectiveCwd, "falconet.sources.json") : "",
      globalDir ? path.join(globalDir, "sources.json") : "",
    ].filter(Boolean);

    for (const filePath of candidates) {
      const resolved = path.resolve(filePath);
      if (!fs.existsSync(resolved)) continue;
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
        const u = new URL(s.url.replace(/\{\{\s*query\s*\}\}/gi, "q"));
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
  const { headers: resolvedHeaders, secrets, missingSecretVar } = resolveHeaderPlaceholders(source.headers, env);
  if (missingSecretVar) {
    return {
      ok: false,
      adapter: source.slug,
      results: [],
      elapsed_ms: 0,
      error: `missing_env:${missingSecretVar}`,
    };
  }

  let targetUrl = substituteQueryTemplate(source.url, query, true);
  if (source.method === "GET" && !/\{\{\s*query\s*\}\}/i.test(source.url)) {
    const sep = targetUrl.includes("?") ? "&" : "?";
    targetUrl = `${targetUrl}${sep}q=${encodeURIComponent(query)}`;
  }

  const validTarget = validateTargetUrl(targetUrl, source.allowPrivateHost);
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

    const resp = await fetchWithTimeout(validTarget.url, init, timeoutMs, fetchImpl);
    if (!resp.ok) {
      return {
        ok: false,
        adapter: source.slug,
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        error: `http_${resp.status}`,
      };
    }

    const payload = await resp.json();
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

      const safeUrl = sanitizeResultUrl(rawUrl, validTarget.origin, source.allowPrivateHost);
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
