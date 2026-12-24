/**
 * Serper Google SERP (`https://google.serper.dev/search`) & Self-Hosted SearXNG Client.
 *
 * - `serperSearch`: Ultra-fast Google SERP JSON (~$0.001/req) parsing answerBox + organic results.
 * - `searxngSearch`: Zero-cost self-hosted metasearch (allows localhost/private SearXNG base URL
 *   while still enforcing `sanitizePublicUrl` on every returned web result).
 * - Pure Web-standard ESM (zero Node deps; Node >= 20 and Cloudflare Workers compatible).
 */
import { clipMultiline, isJunkUrl, redactSecrets, sanitizePublicUrl, scoreSourceAuthority } from "../core/utils.mjs";

export const SERPER_SEARCH_URL = "https://google.serper.dev/search";
export const SERPER_UNIT_USD = 0.001;

function cleanDomain(raw) {
  const v = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/^www\./, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v) ? v : null;
}

function isExcludedHost(host, excludeList) {
  if (!host || !excludeList?.length) return false;
  const h = String(host).toLowerCase();
  return excludeList.some((d) => h === d || h.endsWith("." + d));
}

function normalizeDate(val) {
  if (!val) return "";
  if (typeof val === "number" && Number.isFinite(val)) {
    try {
      const ms = val > 1e12 ? val : val * 1000;
      return new Date(ms).toISOString().slice(0, 10);
    } catch {
      return "";
    }
  }
  const s = String(val).trim();
  if (!s) return "";
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  if (!/\bago\b/i.test(s)) {
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) {
      try {
        return new Date(parsed).toISOString().slice(0, 10);
      } catch {}
    }
  }
  return "";
}

function sanitizeSearxngBaseUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s || s.length > 512) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/+$/, "").replace(/\/search$/i, "");
  } catch {
    return null;
  }
}

export async function serperSearch({
  query,
  apiKey = "",
  maxResults = 8,
  maxCharsPerResult = 2000,
  excludeDomains = null,
  timeoutMs = 5000,
  fetchImpl = fetch,
}) {
  const cleanKey = String(apiKey || "").trim();
  if (!cleanKey) {
    return { ok: false, provider: "serper", results: [], elapsed_ms: 0, cost_usd: 0, error: "missing_api_key" };
  }
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 400);
  if (!q) {
    return { ok: true, provider: "serper", results: [], elapsed_ms: 0, cost_usd: 0 };
  }

  const limit = Math.min(20, Math.max(1, Math.trunc(Number(maxResults) || 8)));
  const maxChars = Math.min(8000, Math.max(300, Math.trunc(Number(maxCharsPerResult) || 2000)));
  const cleanedExclude = [...new Set((excludeDomains || []).map(cleanDomain).filter(Boolean))];

  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(SERPER_SEARCH_URL, {
      method: "POST",
      headers: {
        "X-API-KEY": cleanKey,
        "Content-Type": "application/json",
        "User-Agent": "falconet/0.1",
      },
      body: JSON.stringify({ q, num: limit }),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      return {
        ok: false,
        provider: "serper",
        status: resp.status,
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        cost_usd: 0,
        error: redactSecrets(`HTTP ${resp.status}: ${txt.slice(0, 160)}`, [cleanKey]),
      };
    }
    const data = await resp.json();
    const results = [];
    const seenUrls = new Set();

    const ab = data?.answerBox;
    if (ab && typeof ab === "object") {
      const safe = sanitizePublicUrl(ab.link || ab.url);
      if (safe.ok && !isJunkUrl(safe.url) && !isExcludedHost(safe.host, cleanedExclude)) {
        const abParts = [];
        const answerStr = String(ab.answer || "").trim();
        const snippetStr = String(ab.snippet || "").trim();
        if (answerStr) abParts.push(answerStr);
        if (snippetStr && snippetStr !== answerStr) abParts.push(snippetStr);
        if (!abParts.length && Array.isArray(ab.snippetHighlighted)) {
          const hl = ab.snippetHighlighted.map((s) => String(s || "").trim()).filter(Boolean).join(" ");
          if (hl) abParts.push(hl);
        }
        const text = clipMultiline(abParts.join(" - "), maxChars);
        if (text) {
          const entry = {
            url: safe.url,
            host: safe.host,
            title: String(ab.title || safe.host).trim(),
            published_at: normalizeDate(ab.date),
            text,
            origin: "web",
            provider: "serper",
          };
          entry.authority = scoreSourceAuthority(entry);
          results.push(entry);
          seenUrls.add(safe.url);
        }
      }
    }

    const organic = Array.isArray(data?.organic) ? data.organic : [];
    for (const item of organic) {
      if (results.length >= limit) break;
      const safe = sanitizePublicUrl(item?.link || item?.url);
      if (!safe.ok || isJunkUrl(safe.url) || isExcludedHost(safe.host, cleanedExclude)) continue;
      if (seenUrls.has(safe.url)) continue;
      const text = clipMultiline(String(item?.snippet || "").trim(), maxChars);
      if (!text) continue;
      const entry = {
        url: safe.url,
        host: safe.host,
        title: String(item?.title || safe.host).trim(),
        published_at: normalizeDate(item?.date),
        text,
        origin: "web",
        provider: "serper",
      };
      entry.authority = scoreSourceAuthority(entry);
      results.push(entry);
      seenUrls.add(safe.url);
    }

    return {
      ok: true,
      provider: "serper",
      results,
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: SERPER_UNIT_USD,
    };
  } catch (err) {
    return {
      ok: false,
      provider: "serper",
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
      error: err?.name === "AbortError" ? "timeout" : redactSecrets(err?.message || err, [cleanKey]),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function searxngSearch({
  query,
  baseUrl = "",
  searxngUrl = "",
  maxResults = 8,
  maxCharsPerResult = 2000,
  excludeDomains = null,
  timeoutMs = 5500,
  fetchImpl = fetch,
}) {
  const cleanBase = sanitizeSearxngBaseUrl(baseUrl || searxngUrl);
  if (!cleanBase) {
    return { ok: false, provider: "searxng", results: [], elapsed_ms: 0, cost_usd: 0, error: "missing_searxng_url" };
  }
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 400);
  if (!q) {
    return { ok: true, provider: "searxng", results: [], elapsed_ms: 0, cost_usd: 0 };
  }

  const limit = Math.min(20, Math.max(1, Math.trunc(Number(maxResults) || 8)));
  const maxChars = Math.min(8000, Math.max(300, Math.trunc(Number(maxCharsPerResult) || 2000)));
  const cleanedExclude = [...new Set((excludeDomains || []).map(cleanDomain).filter(Boolean))];

  const params = new URLSearchParams({ q, format: "json" });
  const endpoint = `${cleanBase}/search?${params.toString()}`;

  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(endpoint, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "falconet/0.1",
      },
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      return {
        ok: false,
        provider: "searxng",
        status: resp.status,
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        cost_usd: 0,
        error: redactSecrets(`HTTP ${resp.status}: ${txt.slice(0, 160)}`, []),
      };
    }
    const data = await resp.json();
    const rawItems = Array.isArray(data?.results) ? data.results : [];
    const results = [];
    for (const item of rawItems) {
      if (results.length >= limit) break;
      const safe = sanitizePublicUrl(item?.url);
      if (!safe.ok || isJunkUrl(safe.url) || isExcludedHost(safe.host, cleanedExclude)) continue;
      const text = clipMultiline(String(item?.content || item?.snippet || "").trim(), maxChars);
      if (!text) continue;
      const entry = {
        url: safe.url,
        host: safe.host,
        title: String(item?.title || safe.host).trim(),
        published_at: normalizeDate(item?.publishedDate || item?.pubdate),
        text,
        origin: "web",
        provider: "searxng",
      };
      entry.authority = scoreSourceAuthority(entry);
      results.push(entry);
    }
    return {
      ok: true,
      provider: "searxng",
      results,
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
    };
  } catch (err) {
    return {
      ok: false,
      provider: "searxng",
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
      error: err?.name === "AbortError" ? "timeout" : redactSecrets(err?.message || err, []),
    };
  } finally {
    clearTimeout(timer);
  }
}
