/**
 * Parallel AI `/v1/search` Client (`https://api.parallel.ai/v1/search`).
 *
 * - `fast` / `turbo` modes: $0.001/call ($1 per 1k requests), ~690ms p50 live latency.
 * - Accepts up to 5 orthogonal `search_queries` plus a natural-language `objective` in ONE request!
 * - Pure Web-standard ESM (zero Node deps).
 */
import { clipMultiline, isJunkUrl, redactSecrets, sanitizePublicUrl, scoreSourceAuthority } from "../core/utils.mjs";

export const PARALLEL_SEARCH_URL = "https://api.parallel.ai/v1/search";
export const PARALLEL_UNIT_USD = {
  turbo: 0.001,
  fast: 0.001,
  basic: 0.005,
  advanced: 0.005,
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

export async function parallelSearch({
  queries,
  objective = "",
  apiKey = "",
  mode = "fast",
  maxResults = 8,
  maxCharsPerResult = 2200,
  afterDate = "",
  includeDomains = null,
  excludeDomains = null,
  timeoutMs = 7500,
  fetchImpl = fetch,
}) {
  const cleanKey = String(apiKey || "").trim();
  if (!cleanKey) {
    return { ok: false, provider: "parallel", results: [], elapsed_ms: 0, cost_usd: 0, error: "missing_api_key" };
  }
  const cleanQueries = (Array.isArray(queries) ? queries : [queries])
    .map((q) => String(q || "").replace(/\s+/g, " ").trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 5);
  if (!cleanQueries.length) {
    return { ok: true, provider: "parallel", results: [], elapsed_ms: 0, cost_usd: 0 };
  }

  const safeMode = ["turbo", "fast", "basic", "advanced"].includes(mode) ? mode : "fast";
  const cleanedExclude = [...new Set((excludeDomains || []).map(cleanDomain).filter(Boolean))];
  const adv = {
    max_results: Math.min(20, Math.max(1, Math.trunc(maxResults))),
    excerpt_settings: { max_chars_per_result: Math.min(8000, Math.max(300, Math.trunc(maxCharsPerResult))) },
  };
  const spol = {};
  if (afterDate && /^\d{4}-\d{2}-\d{2}$/.test(afterDate)) spol.after_date = afterDate;
  if (includeDomains?.length) spol.include_domains = includeDomains.slice(0, 20);
  if (cleanedExclude.length) spol.exclude_domains = cleanedExclude.slice(0, 20);
  if (Object.keys(spol).length) adv.source_policy = spol;

  const payload = {
    mode: safeMode,
    search_queries: cleanQueries,
    advanced_settings: adv,
  };
  if (objective) payload.objective = String(objective).slice(0, 600);

  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(PARALLEL_SEARCH_URL, {
      method: "POST",
      headers: {
        "x-api-key": cleanKey,
        "Content-Type": "application/json",
        "User-Agent": "falconet/0.1",
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      return {
        ok: false,
        provider: "parallel",
        status: resp.status,
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        cost_usd: 0,
        error: redactSecrets(`HTTP ${resp.status}: ${txt.slice(0, 160)}`, [cleanKey]),
      };
    }
    const data = await resp.json();
    const results = [];
    for (const item of data?.results || []) {
      const safe = sanitizePublicUrl(item?.url);
      if (!safe.ok || isJunkUrl(safe.url) || isExcludedHost(safe.host, cleanedExclude)) continue;
      const rawExcerpts = Array.isArray(item?.excerpts)
        ? item.excerpts
        : item?.excerpts
          ? [item.excerpts]
          : [];
      const text = clipMultiline(rawExcerpts.map((e) => String(e || "").trim()).filter(Boolean).join("\n...\n"), maxCharsPerResult);
      if (!text) continue;
      const entry = {
        url: safe.url,
        host: safe.host,
        title: String(item?.title || safe.host).trim(),
        published_at: String(item?.publish_date || "").slice(0, 10),
        text,
        origin: "web",
        provider: `parallel-${safeMode}`,
      };
      entry.authority = scoreSourceAuthority(entry);
      results.push(entry);
    }
    return {
      ok: true,
      provider: `parallel-${safeMode}`,
      search_id: String(data?.search_id || ""),
      results,
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: PARALLEL_UNIT_USD[safeMode] ?? 0.001,
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      provider: `parallel-${safeMode}`,
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
      error: err?.name === "AbortError" ? "timeout" : redactSecrets(err?.message || err, [cleanKey]),
    };
  }
}
