/**
 * Unified Search Provider Registry & Concurrent Multi-Provider Runner (`src/search/providers.mjs`).
 *
 * Supports native, zero-dependency BYOK integration across 9 search backends:
 *   parallel, keenable (always available keyless via /public), serper, searxng,
 *   brave, perplexity, exa, linkup, tavily.
 *
 * Pure Web-standard ESM (zero Node deps; Node >= 20 and Cloudflare Workers compatible).
 */
import { defaultBreakers } from "../core/telemetry.mjs";
import { braveSearch } from "./brave.mjs";
import { exaSearch } from "./exa.mjs";
import { linkupSearch } from "./linkup.mjs";
import { perplexitySearch } from "./perplexity.mjs";
import { searxngSearch, serperSearch } from "./serper.mjs";
import { tavilySearch } from "./tavily.mjs";

export const SEARCH_PROVIDER_CATALOG = [
  {
    slug: "parallel",
    label: "Parallel AI Search",
    envKey: "PARALLEL_API_KEY",
    costHint: "$0.001/req (fast)",
    supportsMultiQuery: true,
    supportsKeyless: false,
  },
  {
    slug: "keenable",
    label: "Keenable Search",
    envKey: "KEENABLE_API_KEY",
    costHint: "$0 keyless / $0.004/req",
    supportsMultiQuery: false,
    supportsKeyless: true,
  },
  {
    slug: "serper",
    label: "Serper Google SERP",
    envKey: "SERPER_API_KEY",
    costHint: "$0.001/req",
    supportsMultiQuery: false,
    supportsKeyless: false,
  },
  {
    slug: "searxng",
    label: "SearXNG (Self-Hosted)",
    envKey: "SEARXNG_URL",
    costHint: "$0 (self-hosted)",
    supportsMultiQuery: false,
    supportsKeyless: false,
  },
  {
    slug: "brave",
    label: "Brave Web Search",
    envKey: "BRAVE_API_KEY",
    costHint: "$0.003/req",
    supportsMultiQuery: false,
    supportsKeyless: false,
  },
  {
    slug: "perplexity",
    label: "Perplexity Search API",
    envKey: "PERPLEXITY_API_KEY",
    costHint: "$0.005/req",
    supportsMultiQuery: true,
    supportsKeyless: false,
  },
  {
    slug: "exa",
    label: "Exa Neural Search",
    envKey: "EXA_API_KEY",
    costHint: "$0.005-$0.007/req",
    supportsMultiQuery: false,
    supportsKeyless: false,
  },
  {
    slug: "linkup",
    label: "Linkup Search",
    envKey: "LINKUP_API_KEY",
    costHint: "$0.005-$0.05/req",
    supportsMultiQuery: false,
    supportsKeyless: false,
  },
  {
    slug: "tavily",
    label: "Tavily Search",
    envKey: "TAVILY_API_KEY",
    costHint: "$0.008-$0.016/req",
    supportsMultiQuery: false,
    supportsKeyless: false,
  },
];

const ALL_PROVIDER_SLUGS = new Set(SEARCH_PROVIDER_CATALOG.map((p) => p.slug));
const EXTRA_PROVIDER_SLUGS = new Set(
  SEARCH_PROVIDER_CATALOG.map((p) => p.slug).filter((s) => s !== "parallel" && s !== "keenable")
);

export function parseSearchProvidersList(raw) {
  if (Array.isArray(raw)) {
    return [
      ...new Set(
        raw
          .map((s) => String(s || "").trim().toLowerCase())
          .filter((s) => ALL_PROVIDER_SLUGS.has(s))
      ),
    ];
  }
  const str = String(raw || "").trim();
  if (!str) return [];
  return [
    ...new Set(
      str
        .split(/[,\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => ALL_PROVIDER_SLUGS.has(s))
    ),
  ];
}

export function isSearchProviderConfigured(slug, keys = {}) {
  const k = keys || {};
  switch (slug) {
    case "parallel":
      return Boolean(String(k.parallelKey || "").trim());
    case "keenable":
      return true;
    case "serper":
      return Boolean(String(k.serperKey || "").trim());
    case "searxng":
      return Boolean(String(k.searxngUrl || "").trim());
    case "brave":
      return Boolean(String(k.braveKey || "").trim());
    case "perplexity":
      return Boolean(String(k.perplexityKey || "").trim());
    case "exa":
      return Boolean(String(k.exaKey || "").trim());
    case "linkup":
      return Boolean(String(k.linkupKey || "").trim());
    case "tavily":
      return Boolean(String(k.tavilyKey || "").trim());
    default:
      return false;
  }
}

/**
 * Returns the ordered list of active search provider slugs based on explicit
 * `keys.searchProviders` (when set) OR auto-discovered configured keys in optimal
 * speed/cost order: parallel, keenable, serper, searxng, brave, perplexity, exa, linkup, tavily.
 */
export function detectConfiguredSearchProviders(keys = {}) {
  const explicit = parseSearchProvidersList(keys?.searchProviders);
  if (explicit.length > 0) {
    return explicit.filter((slug) => isSearchProviderConfigured(slug, keys));
  }
  return SEARCH_PROVIDER_CATALOG.map((p) => p.slug).filter((slug) => isSearchProviderConfigured(slug, keys));
}

async function dispatchExtraProvider({
  slug,
  primaryQuery,
  cleanQueries,
  keys,
  mode,
  maxResults,
  excludeDomains,
  timeoutMs,
  fetchImpl,
}) {
  switch (slug) {
    case "exa":
      return exaSearch({
        query: primaryQuery,
        apiKey: keys?.exaKey || "",
        mode,
        maxResults,
        excludeDomains,
        timeoutMs,
        fetchImpl,
      });
    case "tavily":
      return tavilySearch({
        query: primaryQuery,
        apiKey: keys?.tavilyKey || "",
        mode,
        maxResults,
        excludeDomains,
        timeoutMs,
        fetchImpl,
      });
    case "brave":
      return braveSearch({
        query: primaryQuery,
        apiKey: keys?.braveKey || "",
        maxResults,
        excludeDomains,
        timeoutMs,
        fetchImpl,
      });
    case "linkup":
      return linkupSearch({
        query: primaryQuery,
        apiKey: keys?.linkupKey || "",
        mode,
        maxResults,
        excludeDomains,
        timeoutMs,
        fetchImpl,
      });
    case "perplexity":
      return perplexitySearch({
        queries: cleanQueries.slice(0, 3),
        apiKey: keys?.perplexityKey || "",
        maxResults,
        excludeDomains,
        timeoutMs,
        fetchImpl,
      });
    case "serper":
      return serperSearch({
        query: primaryQuery,
        apiKey: keys?.serperKey || "",
        maxResults,
        excludeDomains,
        timeoutMs,
        fetchImpl,
      });
    case "searxng":
      return searxngSearch({
        query: primaryQuery,
        baseUrl: keys?.searxngUrl || "",
        maxResults,
        excludeDomains,
        timeoutMs,
        fetchImpl,
      });
    default:
      return {
        ok: false,
        provider: slug,
        results: [],
        elapsed_ms: 0,
        cost_usd: 0,
        error: "unknown_provider",
      };
  }
}

/**
 * Runs configured BYOK search providers beyond Parallel & Keenable concurrently
 * with `defaultBreakers` circuit-breaker tracking.
 *
 * When `keys.searchProviders` is explicitly specified, all listed extra providers run.
 * Otherwise, auto-discovered extra providers are capped (2 in auto/standard, 3 in deep)
 * in optimal speed/cost order so users with many keys do not needlessly bill all of them.
 */
export async function runExtraSearchProviders({
  queries,
  objective = "",
  keys = {},
  mode = "auto",
  maxResults = 8,
  excludeDomains = null,
  timeoutMs = 5000,
  maxProviders = null,
  providers = null,
  breakers = defaultBreakers,
  fetchImpl = fetch,
} = {}) {
  const cleanQueries = (Array.isArray(queries) ? queries : [queries])
    .map((q) => String(q || "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const primaryQuery = cleanQueries[0] || String(objective || "").replace(/\s+/g, " ").trim();
  if (!primaryQuery) {
    return { results: [], stats: [], cost_usd: 0 };
  }
  const effectiveQueries = cleanQueries.length ? cleanQueries : [primaryQuery];

  let selected = [];
  if (Array.isArray(providers)) {
    selected = [
      ...new Set(
        providers
          .map((s) => String(s || "").trim().toLowerCase())
          .filter((s) => EXTRA_PROVIDER_SLUGS.has(s))
      ),
    ];
    if (Number(maxProviders) > 0) {
      selected = selected.slice(0, Math.trunc(Number(maxProviders)));
    }
  } else {
    const explicitList = parseSearchProvidersList(keys?.searchProviders);
    if (explicitList.length > 0) {
      selected = explicitList.filter((s) => EXTRA_PROVIDER_SLUGS.has(s));
      if (Number(maxProviders) > 0) {
        selected = selected.slice(0, Math.trunc(Number(maxProviders)));
      }
    } else {
      const autoExtra = detectConfiguredSearchProviders(keys).filter((s) => EXTRA_PROVIDER_SLUGS.has(s));
      const cap = Number(maxProviders) > 0 ? Math.trunc(Number(maxProviders)) : mode === "deep" ? 3 : 2;
      selected = autoExtra.slice(0, cap);
    }
  }

  if (!selected.length) {
    return { results: [], stats: [], cost_usd: 0 };
  }

  const runs = await Promise.all(
    selected.map(async (slug) => {
      if (breakers && !breakers.canCall(slug)) {
        return {
          results: [],
          stat: {
            provider: slug,
            ok: false,
            hits: 0,
            ms: 0,
            cost_usd: 0,
            skipped: "circuit_open",
            error: "circuit_open",
          },
        };
      }
      try {
        const res = await dispatchExtraProvider({
          slug,
          primaryQuery,
          cleanQueries: effectiveQueries,
          keys,
          mode,
          maxResults,
          excludeDomains,
          timeoutMs,
          fetchImpl,
        });
        const isConfigMissing = res.error === "missing_api_key" || res.error === "missing_searxng_url";
        if (breakers && !isConfigMissing) {
          if (res.ok) breakers.recordSuccess(slug);
          else breakers.recordFailure(slug, res.error || `http_${res.status || "err"}`);
        }
        return {
          results: Array.isArray(res.results) ? res.results : [],
          stat: {
            provider: slug,
            ok: Boolean(res.ok),
            hits: (res.results || []).length,
            ms: res.elapsed_ms || 0,
            cost_usd: Number(res.cost_usd || 0),
            ...(res.status ? { status: res.status } : {}),
            ...(res.error ? { error: res.error } : {}),
          },
        };
      } catch (err) {
        const errMsg = String(err?.message || err);
        if (breakers) breakers.recordFailure(slug, errMsg);
        return {
          results: [],
          stat: {
            provider: slug,
            ok: false,
            hits: 0,
            ms: 0,
            cost_usd: 0,
            error: errMsg,
          },
        };
      }
    })
  );

  const results = runs.flatMap((r) => r.results);
  const stats = runs.map((r) => r.stat);
  const cost_usd = Number(runs.reduce((sum, r) => sum + Number(r.stat.cost_usd || 0), 0).toFixed(6));

  return { results, stats, cost_usd };
}
