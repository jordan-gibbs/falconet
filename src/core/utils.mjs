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

function parseStrictIpv4(addr) {
  const parts = String(addr || "").split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isPrivateIpv4Octets(a, b, c, _d) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved/broadcast)
  return false;
}

function expandIpv6(raw) {
  if (!raw || raw.includes("%")) return null;
  let s = raw.toLowerCase();
  if (s.includes(".")) {
    const lastColon = s.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4Part = s.slice(lastColon + 1);
    const octets = parseStrictIpv4(v4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side) => {
    if (!side) return [];
    const items = side.split(":");
    const nums = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      nums.push(parseInt(item, 16));
    }
    return nums;
  };
  if (halves.length === 1) {
    const groups = parseSide(halves[0]);
    if (!groups || groups.length !== 8) return null;
    return groups;
  }
  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isPrivateIpv6(addr) {
  if (addr.includes("%")) return true;
  const groups = expandIpv6(addr);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  // ::, ::1, and IPv4-compatible ::/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // fc00::/7 (Unique Local)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local)
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (Deprecated site-local)
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) return true;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  // 64:ff9b::/96 (NAT64 well-known embedded IPv4)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  // 64:ff9b:1::/48 (NAT64 local-use private translation prefix)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return true;
  }
  // 2002::/16 (6to4 embedded IPv4 in g1:g2)
  if (g0 === 0x2002) {
    return isPrivateIpv4Octets((g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff);
  }
  return false;
}

export function isPrivateHost(hostname) {
  const h = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!h || /\s/.test(h)) return true;

  // IPv6 literals: ONLY run IPv6 checks when hostname contains ":"
  if (h.includes(":")) {
    return isPrivateIpv6(h);
  }

  // Block single-label hostnames (no "." and no ":") including localhost, metadata, numeric IPs
  if (!h.includes(".")) return true;

  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "home.arpa" ||
    h.endsWith(".home.arpa") ||
    h === "metadata.goog" ||
    h.endsWith(".metadata.goog") ||
    h === "metadata"
  ) {
    return true;
  }

  const ipv4 = parseStrictIpv4(h);
  if (ipv4) {
    return isPrivateIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }

  // Reject non-strict numeric/octal/hex IPv4-like forms (valid DNS TLDs never start with a digit)
  const lastLabel = h.slice(h.lastIndexOf(".") + 1);
  if (/^\d/.test(lastLabel)) return true;

  return false;
}

export function sanitizePublicUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s || s.length > 2048) return { ok: false, url: "", host: "", reason: "invalid_url" };
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      return { ok: false, url: "", host: "", reason: "unsupported_protocol" };
    }
    if (u.username || u.password) {
      return { ok: false, url: "", host: "", reason: "credentials_in_url" };
    }
    if (isPrivateHost(u.hostname)) {
      return { ok: false, url: "", host: "", reason: "private_host" };
    }
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) {
      const low = k.toLowerCase();
      if (TRACKING_PARAMS.has(low) || low.startsWith("utm_")) u.searchParams.delete(k);
    }
    return {
      ok: true,
      url: u.toString(),
      host: u.hostname.replace(/\.+$/, "").replace(/^www\./i, "").toLowerCase(),
    };
  } catch {
    return { ok: false, url: "", host: "", reason: "invalid_url" };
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
  const host = safe.host.toLowerCase();
  const pathname = new URL(safe.url).pathname.toLowerCase();
  if (SEO_SCRAPER_HOSTS.some((bad) => host === bad || host.endsWith("." + bad))) return true;
  return JUNK_HOSTS.some((entry) => {
    const slash = entry.indexOf("/");
    if (slash > 0) {
      const badDomain = entry.slice(0, slash);
      const badPath = entry.slice(slash);
      return (host === badDomain || host.endsWith("." + badDomain)) && pathname.startsWith(badPath);
    }
    if (entry.endsWith(".")) {
      return host.startsWith(entry) || host.includes("." + entry);
    }
    return host === entry || host.endsWith("." + entry);
  });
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
 * Neutralize forged fence tags (including zero-width/bidi obfuscation) and wrap external content in `<untrusted-source>`.
 */
export function fenceUntrusted(text) {
  const raw = String(text || "").replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "");
  const neutralized = raw.replace(/<\s*\/?\s*untrusted-source\b[^>]*>/gi, "[fence-stripped]");
  return `<untrusted-source>\n${neutralized}\n</untrusted-source>`;
}

export function redactSecrets(text, secrets = []) {
  let out = String(text ?? "");
  if (!out) return "";
  const list = (Array.isArray(secrets) ? secrets : secrets ? [secrets] : [])
    .map((v) => String(v || "").trim())
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of list) {
    out = out.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  out = out.replace(/([?&](?:key|api[_-]?key|token|secret)=)[^&\s"']+/gi, "$1[REDACTED]");
  return out;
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
  for (const match of s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const candidate = String(match[1] || "").trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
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

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-goog-api-key",
  "cookie",
]);

function cloneHeadersForRedirect(inputHeaders, { stripSensitive = false, stripBodyHeaders = false } = {}) {
  if (!inputHeaders) return undefined;
  const shouldDrop = (name) => {
    const low = String(name || "").toLowerCase();
    if (stripSensitive && SENSITIVE_REDIRECT_HEADERS.has(low)) return true;
    if (stripBodyHeaders && (low === "content-type" || low === "content-length")) return true;
    return false;
  };
  if (inputHeaders instanceof Headers) {
    const out = new Headers();
    inputHeaders.forEach((val, key) => {
      if (!shouldDrop(key)) out.append(key, val);
    });
    return out;
  }
  if (Array.isArray(inputHeaders)) {
    return inputHeaders.filter(([k]) => !shouldDrop(k));
  }
  const out = {};
  for (const [k, v] of Object.entries(inputHeaders)) {
    if (!shouldDrop(k)) out[k] = v;
  }
  return out;
}

function validateRedirectTarget(rawUrl, allowPrivateHost) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("Blocked URL: invalid_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Blocked URL: unsupported_protocol");
  }
  if (!allowPrivateHost) {
    const safe = sanitizePublicUrl(parsed.toString());
    if (!safe.ok) {
      throw new Error(`Blocked URL: ${safe.reason || "private_host"}`);
    }
  }
  return parsed;
}

export async function safeRedirectFetch(
  url,
  options = {},
  { timeoutMs = 4000, fetchImpl = fetch, allowPrivateHost = false, maxRedirects = 3 } = {}
) {
  const maxHops = Math.max(0, Number(maxRedirects ?? 3));
  const deadline = Date.now() + Math.max(200, Number(timeoutMs || 4000));

  let currentParsed = validateRedirectTarget(url, allowPrivateHost);
  let currentInit = {
    ...options,
    headers: cloneHeadersForRedirect(options?.headers),
    redirect: "manual",
  };

  for (let hop = 0; hop <= maxHops; hop++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const err = new Error("Request timeout");
      err.name = "AbortError";
      throw err;
    }

    const resp = await fetchWithTimeout(
      currentParsed.toString(),
      currentInit,
      Math.max(100, remainingMs),
      fetchImpl
    );

    if (!REDIRECT_STATUSES.has(resp.status)) {
      return resp;
    }

    const location = resp.headers?.get?.("location");
    if (!location) {
      return resp;
    }

    try {
      resp.body?.cancel?.()?.catch?.(() => {});
    } catch {}

    if (hop >= maxHops) {
      throw new Error(`Too many redirects (max ${maxHops})`);
    }

    let nextRaw;
    try {
      nextRaw = new URL(location, currentParsed).toString();
    } catch {
      throw new Error("Blocked redirect: invalid_location");
    }
    const nextParsed = validateRedirectTarget(nextRaw, allowPrivateHost);
    const crossOrigin = nextParsed.origin !== currentParsed.origin;

    const prevMethod = String(currentInit.method || "GET").toUpperCase();
    const switchToGet =
      resp.status === 303 || ((resp.status === 301 || resp.status === 302) && prevMethod === "POST");

    const nextInit = {
      ...currentInit,
      headers: cloneHeadersForRedirect(currentInit.headers, {
        stripSensitive: crossOrigin,
        stripBodyHeaders: switchToGet,
      }),
      redirect: "manual",
    };
    if (switchToGet) {
      nextInit.method = "GET";
      delete nextInit.body;
    }

    currentParsed = nextParsed;
    currentInit = nextInit;
  }

  throw new Error(`Too many redirects (max ${maxHops})`);
}
