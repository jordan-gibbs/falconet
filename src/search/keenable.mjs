/**
 * Keenable Web Search + Fetch Client (`https://api.keenable.ai/v1`).
 *
 * - Returns ranked web results with query-chosen clean markdown snippets inline (~250-650ms).
 * - Always sends `disable_cards: true` (cards.keenable.ai URLs expire after 1 day).
 * - Works authenticated (`X-API-Key`, $0.004/req, 100k free/mo) OR keyless via `/public` endpoints.
 * - Pure Web-standard ESM (zero Node deps).
 */
import { clipMultiline, isJunkUrl, redactSecrets, sanitizePublicUrl, scoreSourceAuthority } from "../core/utils.mjs";

export const KEENABLE_BASE_URL = "https://api.keenable.ai/v1";
export const KEENABLE_USD_PER_CREDIT = 0.004;

function isExcludedHost(host, excludeList) {
  if (!host || !excludeList?.length) return false;
  const h = String(host).toLowerCase();
  return excludeList.some((d) => h === d || h.endsWith("." + d));
}

function normalizeDate(val) {
  if (!val) return "";
  if (typeof val === "string") return val.slice(0, 10);
  if (typeof val === "number" && Number.isFinite(val)) {
    try {
      return new Date(val * 1000).toISOString().slice(0, 10);
    } catch {}
  }
  return "";
}

function cleanHost(raw) {
  const v = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/^www\./, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v) ? v : null;
}

export async function keenableSearch({
  query,
  apiKey = "",
  preferKeyless = false,
  mode = "realtime",
  maxResults = 8,
  snippetMaxLength = 1800,
  publishedAfter = "",
  includeDomains = null,
  excludeDomains = null,
  timeoutMs = 5500,
  fetchImpl = fetch,
}) {
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!q) return { ok: true, provider: "keenable", results: [], elapsed_ms: 0, cost_usd: 0 };

  const cleanKey = String(apiKey || "").trim();
  const hasKey = Boolean(cleanKey);
  const cleanedExclude = [...new Set((excludeDomains || []).map(cleanHost).filter(Boolean))].slice(0, 100);
  const runOnce = async (useAuth) => {
    const endpoint = useAuth ? `${KEENABLE_BASE_URL}/search` : `${KEENABLE_BASE_URL}/search/public`;
    const headers = {
      "Content-Type": "application/json",
      "X-Keenable-Title": "falconet",
      "User-Agent": "falconet/0.1",
    };
    if (useAuth) headers["X-API-Key"] = cleanKey;

    const body = {
      query: q,
      max_results: Math.min(50, Math.max(1, Math.trunc(maxResults))),
    };

    if (useAuth) {
      body.mode = mode === "pro" ? "pro" : "realtime";
      body.snippet_max_length = Math.min(10_000, Math.max(180, Math.trunc(snippetMaxLength)));
      body.disable_cards = true;
      if (publishedAfter && /^\d{4}-\d{2}-\d{2}$/.test(publishedAfter)) {
        body.published_after = publishedAfter;
      }
      if (cleanedExclude.length) body.exclude_domains = cleanedExclude;
      const sites = (includeDomains || []).map(cleanHost).filter(Boolean);
      if (sites.length === 1) body.site = sites[0];
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      return { resp, useAuth };
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  };

  const t0 = performance.now();
  try {
    const startAuth = hasKey && !preferKeyless;
    let { resp, useAuth } = await runOnce(startAuth);
    // Automatic graceful fallback in BOTH directions:
    // - auth 401/402/403/429 -> keyless /public
    // - preferKeyless 429/5xx when apiKey is available -> authenticated /search
    if (!resp.ok && startAuth && [401, 402, 403, 429].includes(resp.status)) {
      ({ resp, useAuth } = await runOnce(false));
    } else if (!resp.ok && !startAuth && hasKey && (resp.status === 429 || resp.status >= 500)) {
      ({ resp, useAuth } = await runOnce(true));
    }
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      return {
        ok: false,
        provider: "keenable",
        status: resp.status,
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        cost_usd: 0,
        error: redactSecrets(`HTTP ${resp.status}: ${txt.slice(0, 140)}`, [cleanKey]),
      };
    }
    const data = await resp.json();
    const rawItems = Array.isArray(data?.results) ? data.results : [];
    const results = [];
    for (const item of rawItems) {
      const safe = sanitizePublicUrl(item?.url);
      if (!safe.ok || isJunkUrl(safe.url) || isExcludedHost(safe.host, cleanedExclude)) continue;
      const rawText = String(item?.snippet || item?.description || "").trim();
      if (!rawText) continue;
      const entry = {
        url: safe.url,
        host: safe.host,
        title: String(item?.title || safe.host).trim(),
        published_at: normalizeDate(item?.published_at),
        text: clipMultiline(rawText, snippetMaxLength),
        origin: "web",
        provider: "keenable",
      };
      entry.authority = scoreSourceAuthority(entry);
      results.push(entry);
    }
    const credits = Number(data?.usage?.credits ?? (useAuth ? 1 : 0));
    return {
      ok: true,
      provider: "keenable",
      keyless: !useAuth,
      results,
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: useAuth ? credits * KEENABLE_USD_PER_CREDIT : 0,
    };
  } catch (err) {
    return {
      ok: false,
      provider: "keenable",
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
      error: err?.name === "AbortError" ? "timeout" : redactSecrets(err?.message || err, [cleanKey]),
    };
  }
}

export async function keenableFetch({
  url,
  apiKey = "",
  maxChars = 6000,
  timeoutMs = 7000,
  fetchImpl = fetch,
}) {
  const safe = sanitizePublicUrl(url);
  if (!safe.ok) return { ok: false, url: "", text: "", error: "invalid_url", elapsed_ms: 0, cost_usd: 0 };

  const cleanKey = String(apiKey || "").trim();
  const hasKey = Boolean(cleanKey);
  const doFetch = async (useAuth) => {
    const endpoint = `${KEENABLE_BASE_URL}/fetch${useAuth ? "" : "/public"}?url=${encodeURIComponent(safe.url)}`;
    const headers = {
      "X-Keenable-Title": "falconet",
      "User-Agent": "falconet/0.1",
    };
    if (useAuth) headers["X-API-Key"] = cleanKey;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(endpoint, { method: "GET", headers, signal: ctrl.signal });
      clearTimeout(timer);
      return { resp, useAuth };
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  };

  const t0 = performance.now();
  try {
    let { resp, useAuth } = await doFetch(hasKey);
    if (!resp.ok && hasKey && [401, 402, 403, 429].includes(resp.status)) {
      ({ resp, useAuth } = await doFetch(false));
    }
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      return {
        ok: false,
        url: safe.url,
        text: "",
        elapsed_ms: Math.round(performance.now() - t0),
        cost_usd: 0,
        error: redactSecrets(`HTTP ${resp.status}: ${txt.slice(0, 140)}`, [cleanKey]),
      };
    }
    const data = await resp.json();
    const content = clipMultiline(data?.content || "", maxChars);
    return {
      ok: Boolean(content),
      url: safe.url,
      host: safe.host,
      title: String(data?.title || safe.host).trim(),
      published_at: normalizeDate(data?.published_at),
      text: content,
      origin: "web",
      provider: "keenable-fetch",
      authority: scoreSourceAuthority({ url: safe.url, origin: "web" }),
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: useAuth ? KEENABLE_USD_PER_CREDIT : 0,
    };
  } catch (err) {
    return {
      ok: false,
      url: safe.url,
      text: "",
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
      error: err?.name === "AbortError" ? "timeout" : redactSecrets(err?.message || err, [cleanKey]),
    };
  }
}
