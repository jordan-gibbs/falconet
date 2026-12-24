/**
 * Zero-Key Developer Community Structured Adapters (`src/adapters/community.mjs`):
 *   - Hacker News (Algolia HN Search API - zero-key, stories + discussions)
 *   - Stack Exchange / Stack Overflow (v2.3 API - zero-key, optional STACKEXCHANGE_KEY)
 *
 * Pure Web-standard ESM (zero Node dependencies; Node >= 20 and Cloudflare Workers compatible).
 */
import { clipText, fetchWithTimeout, sanitizePublicUrl } from "../core/utils.mjs";

const COMMUNITY_UA = "Falconet/0.1 (+https://falconet.dev)";

function stripHtmlAndEntities(raw) {
  return String(raw || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 126 ? String.fromCharCode(code) : " ";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 126 ? String.fromCharCode(code) : " ";
    })
    .replace(/\s+/g, " ")
    .trim();
}

function cleanCommunityQuery(query) {
  return String(query || "")
    .replace(/\b(?:hacker\s*news|hn\b|stack\s*overflow|stackexchange|what\s+do\s+developers\s+say|developer\s+consensus)\b/gi, " ")
    .replace(/[?!]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

/**
 * Hacker News (Algolia HN Search API - zero-key).
 * Returns top relevant stories with points, comment count, publication date, and excerpt.
 */
export async function searchHackerNews({ query, maxResults = 5, timeoutMs = 3000, fetchImpl = fetch }) {
  const t0 = performance.now();
  const cleanQ = cleanCommunityQuery(query) || String(query || "").trim().slice(0, 180);
  if (!cleanQ) return { ok: true, adapter: "hackernews", results: [], elapsed_ms: 0 };

  try {
    const limit = Math.min(8, Math.max(1, Number(maxResults || 5)));
    const url =
      `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(cleanQ)}` +
      `&tags=story&hitsPerPage=${limit}`;
    const resp = await fetchWithTimeout(
      url,
      { headers: { Accept: "application/json", "User-Agent": COMMUNITY_UA } },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return {
        ok: false,
        adapter: "hackernews",
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        error: `http_${resp.status}`,
      };
    }

    const data = await resp.json();
    const hits = Array.isArray(data?.hits) ? data.hits : [];
    const results = [];

    for (const h of hits) {
      if (results.length >= limit) break;
      const objectId = String(h?.objectID || "").trim();
      const hnThreadUrl = objectId ? `https://news.ycombinator.com/item?id=${encodeURIComponent(objectId)}` : "";
      const candidateUrl = h?.url || hnThreadUrl;
      const safe = sanitizePublicUrl(candidateUrl);
      const finalSafe = safe.ok ? safe : sanitizePublicUrl(hnThreadUrl);
      if (!finalSafe.ok) continue;

      const title = clipText(stripHtmlAndEntities(h?.title || h?.story_title || "Hacker News Story"), 140);
      const points = Number(h?.points || 0);
      const comments = Number(h?.num_comments || 0);
      const author = String(h?.author || "").trim();
      const publishedAt = String(h?.created_at || "").slice(0, 10);
      const storyText = stripHtmlAndEntities(h?.story_text || "");
      const meta = [
        `HN story`,
        points ? `${points} points` : "",
        comments ? `${comments} comments` : "",
        author ? `by ${author}` : "",
        publishedAt ? `(${publishedAt})` : "",
        hnThreadUrl && finalSafe.url !== hnThreadUrl ? `Discussion: ${hnThreadUrl}` : "",
      ]
        .filter(Boolean)
        .join(" | ");

      const text = clipText(storyText ? `${title}. ${meta}. ${storyText}` : `${title}. ${meta}.`, 900);
      results.push({
        url: finalSafe.url,
        host: finalSafe.host,
        title,
        text,
        published_at: publishedAt,
        provider: "hackernews",
        origin: "structured",
        authority: 2.8,
      });
    }

    return { ok: true, adapter: "hackernews", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return {
      ok: false,
      adapter: "hackernews",
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      error: String(err?.message || err),
    };
  }
}

/**
 * Stack Exchange / Stack Overflow v2.3 Search API (zero-key; optional STACKEXCHANGE_KEY boosts daily quota).
 * Returns top answered/high-signal developer Q&A threads.
 */
export async function searchStackExchange({
  query,
  stackexchangeKey = "",
  site = "stackoverflow",
  maxResults = 5,
  timeoutMs = 3200,
  fetchImpl = fetch,
}) {
  const t0 = performance.now();
  const cleanQ = cleanCommunityQuery(query) || String(query || "").trim().slice(0, 180);
  if (!cleanQ) return { ok: true, adapter: "stackexchange", results: [], elapsed_ms: 0 };

  const key = String(stackexchangeKey || "").trim();
  const redactKey = (msg) => (key ? String(msg || "").replaceAll(key, "[REDACTED]") : String(msg || ""));

  try {
    const limit = Math.min(8, Math.max(1, Number(maxResults || 5)));
    const safeSite = /^[a-z0-9.-]{2,40}$/i.test(String(site || "")) ? String(site).toLowerCase() : "stackoverflow";
    const params = new URLSearchParams({
      order: "desc",
      sort: "relevance",
      site: safeSite,
      pagesize: String(limit),
      answers: "1",
      q: cleanQ,
    });
    if (key) params.set("key", key);

    const url = `https://api.stackexchange.com/2.3/search/advanced?${params.toString()}`;
    const resp = await fetchWithTimeout(
      url,
      { headers: { Accept: "application/json", "User-Agent": COMMUNITY_UA } },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return {
        ok: false,
        adapter: "stackexchange",
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        error: `http_${resp.status}`,
      };
    }

    const data = await resp.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    const results = [];

    for (const it of items) {
      if (results.length >= limit) break;
      const safe = sanitizePublicUrl(it?.link || "");
      if (!safe.ok) continue;

      const title = clipText(stripHtmlAndEntities(it?.title || "Stack Overflow Question"), 150);
      const score = Number(it?.score || 0);
      const answerCount = Number(it?.answer_count || 0);
      const isAnswered = Boolean(it?.is_answered);
      const hasAccepted = Boolean(it?.accepted_answer_id);
      const tags = Array.isArray(it?.tags) ? it.tags.slice(0, 5).join(", ") : "";
      const lastAct = Number(it?.last_activity_date || it?.creation_date || 0);
      const publishedAt = lastAct > 0 ? new Date(lastAct * 1000).toISOString().slice(0, 10) : "";
      const bodySnippet = stripHtmlAndEntities(it?.body || it?.body_markdown || "").slice(0, 480);

      const meta = [
        `Stack Overflow`,
        `score=${score}`,
        `answers=${answerCount}`,
        hasAccepted ? "accepted_answer=yes" : isAnswered ? "answered=yes" : "",
        tags ? `tags=[${tags}]` : "",
        publishedAt ? `updated=${publishedAt}` : "",
      ]
        .filter(Boolean)
        .join(" | ");

      const text = clipText(bodySnippet ? `${title}. ${meta}. ${bodySnippet}` : `${title}. ${meta}.`, 950);
      results.push({
        url: safe.url,
        host: safe.host,
        title,
        text,
        published_at: publishedAt,
        provider: "stackexchange",
        origin: "structured",
        authority: 3.0,
      });
    }

    return { ok: true, adapter: "stackexchange", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return {
      ok: false,
      adapter: "stackexchange",
      results: [],
      elapsed_ms: Math.round(performance.now() - t0),
      error: redactKey(err?.message || err),
    };
  }
}
