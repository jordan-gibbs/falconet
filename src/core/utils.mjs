/**
 * Pure Web-standard utilities: URL sanitization, SSRF guard, junk/SEO filtering,
 * source authority tier ranking, text clipping, and <untrusted-source> fencing.
 */

const JUNK_HOSTS = [
  "pinterest.",
  "quora.com",
  "chegg.com",
  "coursehero.com",
  "scribd.com",
  "slideshare.net",
  "linkedin.com/jobs",
  "facebook.com/login",
  "instagram.com",
  "tiktok.com",
  "cards.keenable.ai",
];

const SEO_SCRAPER_HOSTS = [
  "iotdigitaltwinplm.com",
  "txtmix.com",
  "apprun.icu",
  "tryfounder2.com",
  "lowob.com",
  "layerz.cc",
];

const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "fbclid", "gclid", "msclkid", "igshid", "ref", "trk", "mc_cid", "mc_eid",
]);

const OFFICIAL_PRIMARY_SUFFIXES = [
  ".gov", ".mil", ".europa.eu", ".int", ".gov.uk", ".gc.ca", ".go.jp", ".gov.au",
  ".gov.sg", ".admin.ch", ".bund.de", ".gouv.fr",
  "sec.gov", "federalregister.gov", "clinicaltrials.gov", "api.fda.gov",
  "fiscaldata.treasury.gov", "usaspending.gov", "osv.dev", "deps.dev",
  "nist.gov", "ietf.org", "rfc-editor.org", "w3.org", "kubernetes.io",
  "python.org", "postgresql.org", "nodejs.org", "tc39.es", "worldbank.org",
  "db.nomics.world", "courtlistener.com", "npmjs.com", "pypi.org", "crates.io",
];

const INDEPENDENT_BENCHMARK_OR_SCHOLAR_HOSTS = [
  "artificialanalysis.ai", "lmarena.ai", "arxiv.org", "pubmed.ncbi.nlm.nih.gov",
  "europepmc.org", "openalex.org", "doi.org", "crossref.org", "openreview.net",
  "epoch.ai", "swebench.com", "livebench.ai", "wikipedia.org", "wikidata.org",
];

const SECONDARY_NEWS_OR_FORUM_HOSTS = [
  "medium.com", "substack.com", "dev.to", "reddit.com", "news.ycombinator.com",
  "forbes.com", "venturebeat.com", "zdnet.com",
];

const EM_DASH_SPACED_RE = new RegExp(" *" + String.fromCharCode(8212) + " *", "g");

export function stripEmDashes(text) {
  return String(text || "").replace(EM_DASH_SPACED_RE, " - ").replace(/ {2,}/g, " ");
}

export function clipText(raw, maxLen = 600) {
  const clean = stripEmDashes(String(raw || ""))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean || clean.length <= maxLen) return clean;
  const cut = clean.lastIndexOf(" ", Math.max(0, maxLen - 3));
  return (cut > maxLen * 0.6 ? clean.slice(0, cut) : clean.slice(0, maxLen - 3)).trimEnd() + "...";
}

export function clipMultiline(raw, maxLen = 4000) {
  const clean = stripEmDashes(String(raw || ""))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!clean || clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 3).trimEnd() + "...";
}

export function isPrivateHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (
    h === "localhost" ||
    h === "0.0.0.0" ||
    h === "::1" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  if (/^127\.|^10\.|^192\.168\.|^169\.254\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d{1,3})\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(?:fc|fd|fe80)/i.test(h)) return true;
  return false;
}

export function sanitizePublicUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s || s.length > 2048) return { ok: false, url: "", host: "" };
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, url: "", host: "" };
    if (isPrivateHost(u.hostname)) return { ok: false, url: "", host: "" };
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) {
      const low = k.toLowerCase();
      if (TRACKING_PARAMS.has(low) || low.startsWith("utm_")) u.searchParams.delete(k);
    }
    return {
      ok: true,
      url: u.toString(),
      host: u.hostname.replace(/^www\./i, "").toLowerCase(),
    };
  } catch {
    return { ok: false, url: "", host: "" };
  }
}

export function canonicalUrlKey(rawUrl) {
  const safe = sanitizePublicUrl(rawUrl);
  if (!safe.ok) return "";
  try {
    const u = new URL(safe.url);
    const host = u.hostname.replace(/^www\./i, "").toLowerCase();
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${host}${pathname}${u.search}`.toLowerCase();
  } catch {
    return safe.url.toLowerCase();
  }
}

// Top 20 benchmark/eval hosting domains (passed directly to Parallel & Keenable `exclude_domains`)
export const BENCHMARK_EXCLUDE_DOMAINS = [
  "huggingface.co",
  "datasets-server.huggingface.co",
  "artificialanalysis.ai",
  "benchmarks.wiki",
  "kaggle.com",
  "qwak.ai",
  "pipeshub.com",
  "evals.report",
  "benchlm.ai",
  "llm-stats.com",
  "vals.ai",
  "opencompass.org.cn",
  "paperswithcode.com",
  "sealqa.github.io",
  "confident-ai.com",
  "promptfoo.dev",
  "specstream.ai",
  "hasura.io",
  "perplexity.ai",
  "chatgpt.com",
];

const EXTRA_LEAK_HOSTS = [
  "claude.ai",
  "poe.com",
  "you.com",
  "t3.chat",
  "arena.lmsys.org",
  "lmarena.ai",
  "scale.com",
  "braintrust.dev",
  "galileo.ai",
  "arize.com",
  "helicone.ai",
];

const BENCHMARK_LEAK_RE =
  /simpleqa|simple[_-]?qa|simple-evals|frames[_-]?benchmark|frames[_-]?all|wikipedia_frames|llamastack\/frames|frames\s+question\s+\d+|microevals?|deepsearchqa|browsecomp|sealqa|seal[_-]?0|benchmark[_-]?predictions|evalap|huggingface\.co\/datasets|datasets-server\.huggingface/i;

/**
 * Strict anti-contamination guard used during public benchmark evaluation:
 * blocks dataset viewers, eval mirrors, shared-chat answer links, and pages containing benchmark Q&A pairs.
 */
export function isBenchmarkLeakItem(item) {
  if (!item) return false;
  const rawUrl = String(item.url || "");
  const safe = sanitizePublicUrl(rawUrl);
  const host = String(item.host || safe.host || "").toLowerCase();
  const allBlockedHosts = [...BENCHMARK_EXCLUDE_DOMAINS, ...EXTRA_LEAK_HOSTS];
  if (host && allBlockedHosts.some((bad) => host === bad || host.endsWith("." + bad))) {
    return true;
  }
  const urlAndTitle = `${rawUrl} ${String(item.title || "")}`;
  if (BENCHMARK_LEAK_RE.test(urlAndTitle)) return true;
  const headText = String(item.text || "").slice(0, 600);
  if (BENCHMARK_LEAK_RE.test(headText)) return true;
  return false;
}

export function isJunkUrl(rawUrl) {
  const safe = sanitizePublicUrl(rawUrl);
  if (!safe.ok) return true;
  const full = `${safe.host}${new URL(safe.url).pathname}`.toLowerCase();
  if (SEO_SCRAPER_HOSTS.some((bad) => safe.host === bad || safe.host.endsWith("." + bad))) return true;
  return JUNK_HOSTS.some((bad) => full.includes(bad));
}

function hostMatches(host, suffix) {
  if (!host || !suffix) return false;
  if (suffix.startsWith(".")) return host.endsWith(suffix) || host === suffix.slice(1);
  return host === suffix || host.endsWith("." + suffix);
}

/**
 * Authority ranking for evidence ordering:
 *   4 = structured_api / official_primary (gov, standards, registries, official docs)
 *   3 = scholarly_or_benchmark (OpenAlex, arXiv, PubMed, independent benchmarks, Wikipedia)
 *   2 = general_primary_or_vendor (vendor docs/blogs, GitHub, tech sites)
 *   1 = secondary_commentary (forums, aggregators, blogs)
 */
export function scoreSourceAuthority(source) {
  if (!source) return 1;
  if (source.origin === "structured") return 4.5;
  const safe = sanitizePublicUrl(source.url || "");
  if (!safe.ok) return 1;
  const host = safe.host;
  const path = new URL(safe.url).pathname.toLowerCase();
  if (OFFICIAL_PRIMARY_SUFFIXES.some((s) => hostMatches(host, s))) return 4;
  if (host.startsWith("docs.") || host.startsWith("developer.") || host.startsWith("developers.")) return 3.6;
  if (INDEPENDENT_BENCHMARK_OR_SCHOLAR_HOSTS.some((s) => hostMatches(host, s))) return 3.2;
  if (host === "github.com" || host === "huggingface.co") return 3.0;
  if (path.includes("/docs/") || path.includes("/api-reference") || path.includes("/changelog")) return 2.8;
  if (SECONDARY_NEWS_OR_FORUM_HOSTS.some((s) => hostMatches(host, s))) return 1.2;
  return 2.0;
}

/**
 * Neutralize forged fence tags and wrap external web/API-derived content in `<untrusted-source>`.
 */
export function fenceUntrusted(text) {
  const raw = String(text || "");
  const neutralized = raw.replace(/<\/?untrusted-source\b[^>]*>/gi, "[fence-stripped]");
  return `<untrusted-source>\n${neutralized}\n</untrusted-source>`;
}

export function estimateTokens(text) {
  return Math.ceil(String(text || "").length / 4);
}

export function todayUtcIso() {
  return new Date().toISOString().slice(0, 10);
}

export function parseJsonObject(text) {
  const s = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      const parsed = JSON.parse(fence[1].trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  const first = s.indexOf("{");
  const last = s.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(s.slice(first, last + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

export async function fetchWithTimeout(url, init = {}, timeoutMs = 6000, fetchImpl = fetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}
