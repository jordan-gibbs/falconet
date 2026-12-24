/**
 * Zero-Cost MediaWiki Full-Article & Section-Targeted Fetcher (`src/adapters/wiki_fetch.mjs`).
 *
 * Fetches full plain-text Wikipedia articles via the official MediaWiki API ($0.000, ~180-350ms)
 * and extracts the lead plus the highest-scoring query-relevant paragraphs/sections so facts
 * buried 10,000+ chars deep inside an article are never truncated out of snippets.
 *
 * Pure Web-standard ESM (zero Node dependencies; Node >= 20 and Cloudflare Workers compatible).
 */
import { clipMultiline, fetchWithTimeout, sanitizePublicUrl } from "../core/utils.mjs";

const WIKI_UA = "falconet/0.1 (hello@falconet.dev)";
const MAX_WIKITEXT_CHARS = 250 * 1024;
const ALLOWED_WIKI_HOSTS = new Set(["en.wikipedia.org", "en.m.wikipedia.org"]);

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "could",
  "did", "do", "does", "for", "from", "had", "has", "have", "how", "i", "if", "in",
  "into", "is", "it", "its", "may", "might", "more", "most", "no", "not", "of", "on",
  "only", "or", "our", "out", "over", "should", "so", "some", "such", "than", "that",
  "the", "their", "them", "then", "there", "these", "they", "this", "those", "to",
  "up", "was", "we", "were", "what", "when", "where", "which", "who", "whom", "whose",
  "why", "will", "with", "would", "about", "after", "before", "between", "during",
  "first", "second", "third", "last", "many", "much", "name", "year", "years",
]);

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

export function isWikipediaUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return ALLOWED_WIKI_HOSTS.has(u.hostname.toLowerCase()) && u.pathname.startsWith("/wiki/");
  } catch {
    return false;
  }
}

export function extractWikipediaTitle(urlOrTitle) {
  const raw = String(urlOrTitle || "").trim();
  if (!raw) return "";
  if (isWikipediaUrl(raw)) {
    try {
      const u = new URL(raw);
      const slug = u.pathname.replace(/^\/wiki\//, "").split("#")[0];
      return decodeURIComponent(slug).replace(/_/g, " ").trim();
    } catch {
      return "";
    }
  }
  return raw.replace(/_/g, " ").trim();
}

/**
 * Given a full MediaWiki plain-text article, keeps the lead section AND ranks every
 * subsequent section/paragraph against query keywords so deep facts (tables, filmography,
 * career, bibliography, elections, coordinates, dates) surface cleanly within maxChars.
 */
export function extractRelevantWikiPassages(fullText, query = "", maxChars = 4200) {
  const clean = String(fullText || "").replace(/\r\n/g, "\n").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;

  // Split into sections while tracking current heading context
  const rawBlocks = clean.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  if (!rawBlocks.length) return clipMultiline(clean, maxChars);

  let currentHeading = "Lead";
  const chunks = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    const block = rawBlocks[i];
    if (/^={2,}\s*.+?\s*={2,}$/.test(block)) {
      currentHeading = block.replace(/^=+\s*|\s*=+$/g, "").trim();
      continue;
    }
    // Skip boilerplate trailing sections
    if (/^(See also|References|External links|Further reading|Notes|Citations|Sources)$/i.test(currentHeading)) {
      continue;
    }
    chunks.push({ idx: i, heading: currentHeading, text: block });
  }

  if (!chunks.length) return clipMultiline(clean, maxChars);

  // Always preserve lead (up to ~950 chars)
  const leadParts = [];
  let leadLen = 0;
  let startRest = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i].heading !== "Lead" || leadLen > 950) break;
    leadParts.push(chunks[i].text);
    leadLen += chunks[i].text.length + 2;
    startRest = i + 1;
  }
  const leadStr = leadParts.join("\n\n").slice(0, 1100);

  const qToks = [...new Set(tokenize(query))];
  const qNumbers = [...new Set((String(query || "").match(/\b\d{2,4}\b/g) || []))];

  const rest = chunks.slice(startRest).map((c) => {
    const hayLow = `${c.heading} ${c.text}`.toLowerCase();
    const hayToks = new Set(tokenize(hayLow));
    let score = 0;
    for (const qt of qToks) {
      if (hayToks.has(qt)) score += qt.length >= 6 ? 2.2 : 1.5;
      else if (qt.length >= 5 && hayLow.includes(qt)) score += 1.0;
    }
    for (const num of qNumbers) {
      if (hayLow.includes(num)) score += 2.8;
    }
    // Mild boost for dense factual blocks (dates, numbers, proper nouns)
    const digitHits = (c.text.match(/\b\d{4}\b/g) || []).length;
    if (digitHits > 0 && score > 0) score += Math.min(1.5, digitHits * 0.35);
    return { ...c, score };
  });

  rest.sort((a, b) => b.score - a.score || a.idx - b.idx);

  const picked = [];
  let used = leadStr.length;
  const budget = Math.max(800, maxChars);

  for (const item of rest) {
    if (picked.length > 0 && item.score <= 0) break;
    const prefix = item.heading !== "Lead" ? `[${item.heading}] ` : "";
    const formatted = `${prefix}${item.text}`;
    if (used + formatted.length + 4 > budget) {
      const remain = budget - used - 4;
      if (remain >= 240) {
        picked.push({ idx: item.idx, text: formatted.slice(0, remain) });
        used += remain + 4;
      }
      break;
    }
    picked.push({ idx: item.idx, text: formatted });
    used += formatted.length + 4;
  }

  // Re-order picked passages chronologically as they appear in the article
  picked.sort((a, b) => a.idx - b.idx);
  const out = [leadStr, ...picked.map((p) => p.text)].filter(Boolean).join("\n\n");
  return clipMultiline(out, maxChars);
}

/**
 * Clean lightweight wikitext markup into plain readable text for infoboxes & table cells.
 */
function stripWikiMarkup(raw) {
  return String(raw || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<ref[^>]*\/>/gi, "")
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, "")
    .replace(/<br\s*\/?>/gi, "; ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\[\[(?:[^\]|]+\|)?([^\]]+)\]\]/g, "$1")
    .replace(/\{\{(?:nowrap|small|lang\|[^|]+\||sortname\|)([^}]+)\}\}/gi, (_, inner) => inner.replace(/\|/g, " "))
    .replace(/\{\{birth date and age\|(\d{4})\|(\d{1,2})\|(\d{1,2})[^}]*\}\}/gi, "$1-$2-$3")
    .replace(/\{\{birth date\|(\d{4})\|(\d{1,2})\|(\d{1,2})[^}]*\}\}/gi, "$1-$2-$3")
    .replace(/\{\{death date and age\|(\d{4})\|(\d{1,2})\|(\d{1,2})[^}]*\}\}/gi, "$1-$2-$3")
    .replace(/\{\{[^{}]*\}\}/g, " ")
    .replace(/'''?/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/\u2014/g, " - ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extracts compact Infobox key=value pairs AND top query-matching wikitable rows
 * directly from raw MediaWiki wikitext (zero extra HTTP calls; rides inside the same API request!).
 */
export function extractWikiInfoboxAndTables(wikitext, query = "", maxChars = 1600) {
  const src = String(wikitext || "").slice(0, MAX_WIKITEXT_CHARS);
  if (!src) return "";
  const parts = [];
  let used = 0;

  // 1. Compact Infobox extraction (first {{Infobox ...}} block)
  const ibStart = src.search(/\{\{\s*Infobox\b/i);
  if (ibStart >= 0) {
    let depth = 0;
    let end = -1;
    const scanCap = Math.min(src.length, ibStart + 9000);
    for (let i = ibStart; i < scanCap - 1; i++) {
      if (src[i] === "{" && src[i + 1] === "{") { depth++; i++; }
      else if (src[i] === "}" && src[i + 1] === "}") { depth--; i++; if (depth === 0) { end = i + 1; break; } }
    }
    if (end > ibStart) {
      const ibRaw = src.slice(ibStart, end);
      const kvLines = [];
      for (const line of ibRaw.split(/\n/)) {
        const m = line.match(/^\s*\|\s*([a-zA-Z0-9_ -]{2,32})\s*=\s*(.+)$/);
        if (!m) continue;
        const k = m[1].trim();
        if (/^(image|caption|alt|signature|logo|map|pushpin|module|footnotes|embed|website_alt)$/i.test(k)) continue;
        const v = stripWikiMarkup(m[2]).slice(0, 140);
        if (v && v.length >= 1) kvLines.push(`${k}: ${v}`);
        if (kvLines.length >= 18) break;
      }
      if (kvLines.length) {
        const ibStr = `[Infobox] ${kvLines.join(" | ")}`.slice(0, 850);
        parts.push(ibStr);
        used += ibStr.length + 2;
      }
    }
  }

  // 2. Query-matching Wikitable rows ({| ... |})
  const qToks = [...new Set(tokenize(query))];
  const qNums = [...new Set((String(query || "").match(/\b\d{2,4}\b/g) || []))];
  const tables = src.match(/\{\|[\s\S]*?\|\}/g) || [];
  if (tables.length && used < maxChars - 200) {
    const scoredTables = [];
    for (const tbl of tables.slice(0, 12)) {
      if (tbl.length > 45_000) continue;
      const rows = tbl.split(/\n\|-/).slice(0, 80);
      const parsedRows = [];
      for (const r of rows) {
        const cells = r
          .split(/\n[!|]|\|\||!!/)
          .map((c) => {
            // Strip cell styling attributes before single pipe (e.g. `style="..." | value`)
            const pipeIdx = c.indexOf("|");
            const cleaned = pipeIdx > 0 && /style=|class=|rowspan=|colspan=|align=|scope=/i.test(c.slice(0, pipeIdx))
              ? c.slice(pipeIdx + 1)
              : c;
            return stripWikiMarkup(cleaned);
          })
          .filter((c) => c && !/^(class=|style=|wikitable)/i.test(c));
        if (cells.length >= 2) parsedRows.push(cells.slice(0, 8).join(" | "));
      }
      if (parsedRows.length < 2) continue;
      const headerRow = parsedRows[0];
      const rankedRows = parsedRows.slice(1).map((rowStr, idx) => {
        const low = rowStr.toLowerCase();
        let sc = 0;
        for (const t of qToks) if (low.includes(t)) sc += 2;
        for (const n of qNums) if (low.includes(n)) sc += 3;
        return { idx, rowStr, sc };
      });
      const totalScore = rankedRows.reduce((a, x) => a + x.sc, 0) + (qToks.some((t) => headerRow.toLowerCase().includes(t)) ? 4 : 0);
      if (totalScore > 0 || scoredTables.length === 0) {
        rankedRows.sort((a, b) => b.sc - a.sc || a.idx - b.idx);
        const topRows = rankedRows.slice(0, 10).sort((a, b) => a.idx - b.idx).map((x) => x.rowStr);
        scoredTables.push({ score: totalScore, text: `[Table: ${headerRow}]\n${topRows.join("\n")}` });
      }
    }
    scoredTables.sort((a, b) => b.score - a.score);
    for (const st of scoredTables.slice(0, 2)) {
      const remain = maxChars - used - 2;
      if (remain < 180) break;
      const chunk = st.text.slice(0, remain);
      parts.push(chunk);
      used += chunk.length + 2;
    }
  }

  return parts.join("\n\n").slice(0, maxChars);
}

/**
 * Fetch a specific Wikipedia article (by URL or exact title) and extract query-relevant sections
 * PLUS structured Infobox fields and matching Wikitable rows (all in ONE zero-cost MediaWiki call!).
 */
export async function fetchWikipediaSections({
  urlOrTitle,
  query = "",
  maxChars = 4200,
  includeTables = true,
  timeoutMs = 4500,
  fetchImpl = fetch,
}) {
  const t0 = performance.now();
  const title = extractWikipediaTitle(urlOrTitle);
  if (!title) {
    return { ok: false, url: "", text: "", elapsed_ms: 0, cost_usd: 0, error: "empty_title" };
  }

  try {
    const props = includeTables ? "extracts|info|revisions" : "extracts|info";
    const extraParams = includeTables ? "&rvprop=content&rvslots=main" : "";
    const apiUrl =
      `https://en.wikipedia.org/w/api.php?action=query&prop=${props}&explaintext=1&redirects=1&inprop=url${extraParams}` +
      `&titles=${encodeURIComponent(title)}&format=json`;
    const resp = await fetchWithTimeout(
      apiUrl,
      { headers: { Accept: "application/json", "User-Agent": WIKI_UA } },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return { ok: false, url: "", text: "", elapsed_ms: Math.round(performance.now() - t0), cost_usd: 0, error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const pages = Object.values(data?.query?.pages || {});
    const page = pages.find((p) => p && !p.missing && p.extract);
    if (!page) {
      return { ok: false, url: "", text: "", elapsed_ms: Math.round(performance.now() - t0), cost_usd: 0, error: "page_not_found" };
    }

    const fallbackUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(String(page.title || title).replace(/ /g, "_"))}`;
    const safeUrl = sanitizePublicUrl(page.fullurl || fallbackUrl);
    const finalSafe = safeUrl.ok ? safeUrl : sanitizePublicUrl(fallbackUrl);
    if (!finalSafe.ok) {
      return { ok: false, url: "", text: "", elapsed_ms: Math.round(performance.now() - t0), cost_usd: 0, error: "invalid_url" };
    }
    const wikitext = includeTables ? String(page.revisions?.[0]?.slots?.main?.["*"] || "").slice(0, MAX_WIKITEXT_CHARS) : "";
    const structuredBlock = wikitext ? extractWikiInfoboxAndTables(wikitext, query || title, Math.min(1600, Math.floor(maxChars * 0.38))) : "";
    const proseBudget = structuredBlock ? Math.max(1200, maxChars - structuredBlock.length - 4) : maxChars;
    const selectedProse = extractRelevantWikiPassages(page.extract, query || title, proseBudget);
    const selected = [structuredBlock, selectedProse].filter(Boolean).join("\n\n");
    return {
      ok: Boolean(selected),
      url: finalSafe.url,
      host: finalSafe.host || "en.wikipedia.org",
      title: `Wikipedia (Full): ${page.title || title}`,
      published_at: "",
      text: clipMultiline(selected, maxChars),
      origin: "structured",
      provider: "wikipedia-full",
      authority: 4.35,
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
    };
  } catch (err) {
    return {
      ok: false,
      url: "",
      text: "",
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
      error: err?.name === "AbortError" ? "timeout" : String(err?.message || err),
    };
  }
}

/**
 * Search Wikipedia and immediately fetch query-matched full sections for the top hits ($0.000).
 */
export async function searchAndFetchWikipedia({
  query,
  matchQuery = "",
  maxPages = 2,
  maxCharsPerPage = 3200,
  timeoutMs = 4500,
  fetchImpl = fetch,
}) {
  const t0 = performance.now();
  const q = String(query || "").replace(/\s+/g, " ").trim().slice(0, 180);
  if (!q) return { ok: true, results: [], elapsed_ms: 0, cost_usd: 0 };

  try {
    const sResp = await fetchWithTimeout(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=${Math.min(4, Math.max(1, maxPages))}&format=json`,
      { headers: { Accept: "application/json", "User-Agent": WIKI_UA } },
      timeoutMs,
      fetchImpl
    );
    if (!sResp.ok) {
      return { ok: false, results: [], elapsed_ms: Math.round(performance.now() - t0), cost_usd: 0, error: `HTTP ${sResp.status}` };
    }
    const hits = ((await sResp.json())?.query?.search || []).slice(0, maxPages);
    if (!hits.length) return { ok: true, results: [], elapsed_ms: Math.round(performance.now() - t0), cost_usd: 0 };

    const titles = hits.map((h) => h.title).join("|");
    const exResp = await fetchWithTimeout(
      `https://en.wikipedia.org/w/api.php?action=query&prop=extracts|info|revisions&explaintext=1&redirects=1&inprop=url&rvprop=content&rvslots=main&titles=${encodeURIComponent(titles)}&format=json`,
      { headers: { Accept: "application/json", "User-Agent": WIKI_UA } },
      timeoutMs,
      fetchImpl
    );
    if (!exResp.ok) {
      return { ok: false, results: [], elapsed_ms: Math.round(performance.now() - t0), cost_usd: 0, error: `HTTP ${exResp.status}` };
    }
    const pages = Object.values((await exResp.json())?.query?.pages || {}).filter((p) => p && !p.missing && p.extract);
    const rankQ = matchQuery || q;
    const results = [];
    for (const p of pages) {
      const fallbackUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(String(p.title || "").replace(/ /g, "_"))}`;
      const safePrimary = sanitizePublicUrl(p.fullurl || fallbackUrl);
      const finalSafe = safePrimary.ok ? safePrimary : sanitizePublicUrl(fallbackUrl);
      if (!finalSafe.ok) continue;
      const wt = String(p.revisions?.[0]?.slots?.main?.["*"] || "").slice(0, MAX_WIKITEXT_CHARS);
      const structuredBlock = wt ? extractWikiInfoboxAndTables(wt, rankQ, Math.min(1300, Math.floor(maxCharsPerPage * 0.38))) : "";
      const proseBudget = structuredBlock ? Math.max(1000, maxCharsPerPage - structuredBlock.length - 4) : maxCharsPerPage;
      const selected = [structuredBlock, extractRelevantWikiPassages(p.extract, rankQ, proseBudget)].filter(Boolean).join("\n\n");
      results.push({
        url: finalSafe.url,
        host: finalSafe.host || "en.wikipedia.org",
        title: `Wikipedia (Full): ${p.title || ""}`,
        published_at: "",
        text: clipMultiline(selected, maxCharsPerPage),
        origin: "structured",
        provider: "wikipedia-full",
        authority: 4.35,
      });
    }

    return { ok: true, results, elapsed_ms: Math.round(performance.now() - t0), cost_usd: 0 };
  } catch (err) {
    return {
      ok: false,
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      cost_usd: 0,
      error: err?.name === "AbortError" ? "timeout" : String(err?.message || err),
    };
  }
}
