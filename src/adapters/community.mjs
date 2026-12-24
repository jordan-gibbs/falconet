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
    .replace(/\b(?:hacker\s*news|show\s+hn|ask\s+hn|hn|stack\s*overflow|stackexchange|what\s+do\s+developers\s+say|developer\s+consensus)\b/gi, " ")
    .replace(/[?!,;:"'()[\]{}]+/g, " ")
    .replace(/\b(?:what|did|does|do|how|to|fix|discussions?|threads?|say|said|about|on|in|for|the|a|an|of|is|are|with|from|using|best|why|when|where)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

function buildFallbackTechnicalQuery(cleanQ) {
  const seen = new Set();
  const tokens = [];
  for (const raw of String(cleanQ || "").split(/\s+/)) {
    const tok = raw.replace(/^[._/-]+|[._/-]+$/g, "");
    if (tok.length < 2) continue;
    const low = tok.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    const hasTechShape = /[A-Z][a-z]|[A-Z]{2,}|\d|[._/-]/.test(tok);
    tokens.push({ tok, weight: tok.length + (hasTechShape ? 3 : 0) });
  }
  tokens.sort((a, b) => b.weight - a.weight || b.tok.length - a.tok.length);
  return tokens.slice(0, 4).map((t) => t.tok).join(" ").trim();
}

function parseHackerNewsStories(hits, limit) {
  const items = [];
  for (const h of hits) {
    if (items.length >= limit) break;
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
    items.push({
      objectId,
      hasStoryText: Boolean(storyText),
      result: {
        url: finalSafe.url,
        host: finalSafe.host,
        title,
        text,
        published_at: publishedAt,
        provider: "hackernews",
        origin: "structured",
        authority: 2.8,
      },
    });
  }
  return items;
}

function parseHackerNewsComments(hits, maxComments = 4) {
  const comments = [];
  for (const c of hits) {
    if (comments.length >= maxComments) break;
    const commentText = stripHtmlAndEntities(c?.comment_text || "");
    if (!commentText) continue;
    const objectId = String(c?.objectID || "").trim();
    const storyId = String(c?.story_id || "").trim();
    const commentUrl = objectId
      ? `https://news.ycombinator.com/item?id=${encodeURIComponent(objectId)}`
      : storyId
        ? `https://news.ycombinator.com/item?id=${encodeURIComponent(storyId)}`
        : "";
    const safe = sanitizePublicUrl(commentUrl);
    if (!safe.ok) continue;

    const storyTitle = stripHtmlAndEntities(c?.story_title || "");
    const author = String(c?.author || "").trim();
    const publishedAt = String(c?.created_at || "").slice(0, 10);
    const title = clipText(storyTitle ? `HN Comment on: ${storyTitle}` : "Hacker News Comment", 140);
    const meta = [
      `HN comment`,
      author ? `by ${author}` : "",
      publishedAt ? `(${publishedAt})` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    comments.push({
      storyId,
      author,
      commentText,
      result: {
        url: safe.url,
        host: safe.host,
        title,
        text: clipText(`${title}. ${meta}. ${commentText}`, 900),
        published_at: publishedAt,
        provider: "hackernews",
        origin: "structured",
        authority: 2.7,
      },
    });
  }
  return comments;
}

/**
 * Hacker News (Algolia HN Search API - zero-key).
 * Returns top relevant stories with points, comment count, publication date, and excerpt,
 * plus matching `tags=comment` developer discussion quotes when stories lack `story_text`.
 */
export async function searchHackerNews({ query, maxResults = 5, timeoutMs = 3000, fetchImpl = fetch }) {
  const t0 = performance.now();
  const cleanQ = cleanCommunityQuery(query) || String(query || "").trim().slice(0, 180);
  if (!cleanQ) return { ok: true, adapter: "hackernews", results: [], elapsed_ms: 0 };

  const fetchAlgolia = async (qStr, tags, perPage) => {
    const url =
      `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(qStr)}` +
      `&tags=${tags}&hitsPerPage=${perPage}`;
    return fetchWithTimeout(
      url,
      { headers: { Accept: "application/json", "User-Agent": COMMUNITY_UA } },
      timeoutMs,
      fetchImpl
    );
  };

  try {
    const limit = Math.min(8, Math.max(1, Number(maxResults || 5)));
    let effectiveQ = cleanQ;
    let resp = await fetchAlgolia(effectiveQ, "story", limit);
    if (!resp.ok) {
      return {
        ok: false,
        adapter: "hackernews",
        results: [],
        elapsed_ms: Math.round(performance.now() - t0),
        error: `http_${resp.status}`,
      };
    }

    let data = await resp.json();
    let hits = Array.isArray(data?.hits) ? data.hits : [];
    let storyItems = parseHackerNewsStories(hits, limit);

    if (!storyItems.length) {
      const fallbackQ = buildFallbackTechnicalQuery(cleanQ);
      if (fallbackQ && fallbackQ.toLowerCase() !== cleanQ.toLowerCase()) {
        effectiveQ = fallbackQ;
        const retryResp = await fetchAlgolia(effectiveQ, "story", limit);
        if (retryResp.ok) {
          const retryData = await retryResp.json();
          const retryHits = Array.isArray(retryData?.hits) ? retryData.hits : [];
          storyItems = parseHackerNewsStories(retryHits, limit);
        }
      }
    }

    const needsComments = storyItems.length === 0 || storyItems.some((it) => !it.hasStoryText);
    const commentResults = [];
    if (needsComments) {
      try {
        const cResp = await fetchAlgolia(effectiveQ, "comment", Math.min(4, limit));
        if (cResp.ok) {
          const cData = await cResp.json();
          const cHits = Array.isArray(cData?.hits) ? cData.hits : [];
          const parsedComments = parseHackerNewsComments(cHits, Math.min(4, limit));
          const storyById = new Map(storyItems.filter((s) => s.objectId).map((s) => [s.objectId, s]));
          for (const cm of parsedComments) {
            const matchedStory = cm.storyId ? storyById.get(cm.storyId) : null;
            if (matchedStory && !matchedStory.hasStoryText) {
              const excerpt = clipText(cm.commentText, 360);
              const quoteLabel = cm.author ? `Top HN comment (${cm.author}): ` : "Top HN comment: ";
              matchedStory.result.text = clipText(`${matchedStory.result.text} ${quoteLabel}${excerpt}`, 900);
              matchedStory.hasStoryText = true;
            } else {
              commentResults.push(cm.result);
            }
          }
        }
      } catch {
        // Comment enrichment is best-effort
      }
    }

    let results = storyItems.map((it) => it.result);
    if (commentResults.length) {
      const extraCap = Math.min(2, commentResults.length, limit);
      const keepStories = Math.max(0, limit - extraCap);
      if (results.length > keepStories) {
        results = [...results.slice(0, keepStories), ...commentResults.slice(0, extraCap)];
      } else {
        results = [...results, ...commentResults].slice(0, limit);
      }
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

function parseStackExchangeItems(items, limit) {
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
  return results;
}

/**
 * Stack Exchange / Stack Overflow v2.3 Search API (zero-key; optional STACKEXCHANGE_KEY boosts daily quota).
 * Returns top answered/high-signal developer Q&A threads with question body excerpts (`filter=withbody`).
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

  const fetchSe = async (qStr, safeSite, limit) => {
    const params = new URLSearchParams({
      order: "desc",
      sort: "relevance",
      site: safeSite,
      pagesize: String(limit),
      answers: "1",
      filter: "withbody",
      q: qStr,
    });
    if (key) params.set("key", key);
    const url = `https://api.stackexchange.com/2.3/search/advanced?${params.toString()}`;
    return fetchWithTimeout(
      url,
      { headers: { Accept: "application/json", "User-Agent": COMMUNITY_UA } },
      timeoutMs,
      fetchImpl
    );
  };

  try {
    const limit = Math.min(8, Math.max(1, Number(maxResults || 5)));
    const safeSite = /^[a-z0-9.-]{2,40}$/i.test(String(site || "")) ? String(site).toLowerCase() : "stackoverflow";

    const resp = await fetchSe(cleanQ, safeSite, limit);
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
    let results = parseStackExchangeItems(items, limit);

    if (!results.length) {
      const fallbackQ = buildFallbackTechnicalQuery(cleanQ);
      if (fallbackQ && fallbackQ.toLowerCase() !== cleanQ.toLowerCase()) {
        const retryResp = await fetchSe(fallbackQ, safeSite, limit);
        if (retryResp.ok) {
          const retryData = await retryResp.json();
          const retryItems = Array.isArray(retryData?.items) ? retryData.items : [];
          results = parseStackExchangeItems(retryItems, limit);
        }
      }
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
