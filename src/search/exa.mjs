/**
 * Exa Search API Client (`https://api.exa.ai/search`).
 *
 * - Semantic + neural web search with query-relevant highlights (`fast` or `auto`).
 * - Pure Web-standard ESM (zero Node deps; Node >= 20 and Cloudflare Workers compatible).
 */
import { clipMultiline, isJunkUrl, redactSecrets, sanitizePublicUrl, scoreSourceAuthority } from "../core/utils.mjs";

export const EXA_SEARCH_URL = "https://api.exa.ai/search";
export const EXA_UNIT_USD = {
  fast: 0.005,
  auto: 0.007,
};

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

export async function exaSearch({
  query,
  apiKey = "",
  mode = "fast",
  maxResults = 8,
  maxCharsPerResult = 2000,
  excludeDomains = null,
  timeoutMs = 6000,
  fetchImpl = fetch,
}) {
  const cleanKey = String(apiKey || "").trim();
  if (!cleanKey) {
    return { ok: false, provider: "exa", results: [], elapsed_ms: 0, cost_usd: 0, error: "missing_api_key" };
  }
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 400);
  if (!q) {
    return { ok: true, provider: "exa", results: [], elapsed_ms: 0, cost_usd: 0 };
  }

  const exaType = mode === "deep" ? "auto" : "fast";
  const limit = Math.min(20, Math.max(1, Math.trunc(Number(maxResults) || 8)));
  const maxChars = Math.min(8000, Math.max(300, Math.trunc(Number(maxCharsPerResult) || 2000)));
  const cleanedExclude = [...new Set((excludeDomains || []).map(cleanDomain).filter(Boolean))].slice(0, 50);

  const payload = {
    query: q,
    type: exaType,
    numResults: limit,
    contents: {
      highlights: { maxCharacters: maxChars },
    },
    ...(cleanedExclude.length ? { excludeDomains: cleanedExclude } : {}),
  };

  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(EXA_SEARCH_URL, {
      method: "POST",
      headers: {
        "x-api-key": cleanKey,
        "Content-Type": "application/json",
        "User-Agent": "falconet/0.1",
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      return {
        ok: false,
        provider: "exa",
        status: resp.status,
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        cost_usd: 0,
        error: redactSecrets(`HTTP ${resp.status}: ${txt.slice(0, 160)}`, [cleanKey]),
      };
    }
    const data = await resp.json();
    const rawItems = Array.isArray(data?.results) ? data.results : [];
    const results = [];
    for (const item of rawItems) {
      const safe = sanitizePublicUrl(item?.url);
      if (!safe.ok || isJunkUrl(safe.url) || isExcludedHost(safe.host, cleanedExclude)) continue;
      const highlights = Array.isArray(item?.highlights)
        ? item.highlights.map((h) => String(h || "").trim()).filter(Boolean)
        : [];
      const rawText = highlights.length ? highlights.join("\n...\n") : String(item?.text || item?.summary || "").trim();
      const text = clipMultiline(rawText, maxChars);
      if (!text) continue;
      const entry = {
        url: safe.url,
        host: safe.host,
        title: String(item?.title || safe.host).trim(),
        published_at: normalizeDate(item?.publishedDate),
        text,
        origin: "web",
        provider: "exa",
      };
      entry.authority = scoreSourceAuthority(entry);
      results.push(entry);
      if (results.length >= limit) break;
    }
    return {
      ok: true,
      provider: "exa",
      results,
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: EXA_UNIT_USD[exaType] ?? 0.005,
    };
  } catch (err) {
    return {
      ok: false,
      provider: "exa",
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
      error: err?.name === "AbortError" ? "timeout" : redactSecrets(err?.message || err, [cleanKey]),
    };
  } finally {
    clearTimeout(timer);
  }
}
