/**
 * Deterministic <5ms Citation, Verbatim Quote, and Numeric Grounding Verifier (`src/core/verify.mjs`).
 *
 * Zero LLM calls. Guarantees:
 *   1. Every citation URL snaps to an actual retrieved canonical URL (no fabricated links).
 *   2. Every `verbatim_quote` is verified by normalized substring or >=70% contiguous token overlap.
 *   3. Material numbers (prices, dates, percentages, counts) in the direct answer are checked
 *      against the verified source pool + original question so hallucinations are caught immediately.
 */
import { canonicalUrlKey, clipText, stripEmDashes } from "./utils.mjs";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have",
  "in", "is", "it", "of", "on", "or", "that", "the", "to", "was", "were", "with",
]);

export function normalizeQuoteText(text) {
  return stripEmDashes(String(text || ""))
    .toLowerCase()
    .replace(/[\u2018\u2019`]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013]/g, "-")
    .replace(/\*\*|__/g, "")
    .replace(/[^a-z0-9%$./-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeQuote(text) {
  const norm = normalizeQuoteText(text);
  if (!norm) return [];
  return norm
    .replace(/[^\w$%.-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[.,;:!?'"()[\]{}-]+|[.,;:!?'"()[\]{}-]+$/g, ""))
    .filter(Boolean);
}

export function isQuoteGroundedInEntries(quote, entries) {
  const raw = String(quote || "").trim();
  if (!raw || !Array.isArray(entries) || entries.length === 0) return false;
  const normQ = normalizeQuoteText(raw);
  const qToks = tokenizeQuote(raw);
  if (!normQ || qToks.length < 2) return false;

  // 1. Exact normalized substring
  for (const e of entries) {
    if (e.norm.includes(normQ)) return true;
  }

  // 2. >=70% ordered contiguous token window match (with content-token safeguard)
  const L = qToks.length;
  if (L < 3) return false;
  const minMatched = Math.ceil(L * 0.7);
  const contentIdx = new Set();
  for (let i = 0; i < L; i++) {
    if (qToks[i].length >= 2 && !STOPWORDS.has(qToks[i])) contentIdx.add(i);
  }
  const minContent = contentIdx.size >= 2 ? Math.max(2, Math.ceil(contentIdx.size * 0.7)) : contentIdx.size;
  const maxStartSkip = Math.max(0, L - minMatched);

  for (const e of entries) {
    const eToks = e.tokens;
    if (eToks.length < minMatched) continue;
    const starterMap = new Map();
    for (let qs = 0; qs <= maxStartSkip; qs++) {
      if (!starterMap.has(qToks[qs])) starterMap.set(qToks[qs], qs);
    }
    const maxWindow = L + 3;
    for (let es = 0; es < eToks.length; es++) {
      const qInit = starterMap.get(eToks[es]);
      if (qInit === undefined) continue;
      const eEnd = Math.min(eToks.length, es + maxWindow);
      let qPos = qInit;
      let matched = 0;
      let contentHits = 0;
      for (let ep = es; ep < eEnd && qPos < L; ep++) {
        const tok = eToks[ep];
        const lookEnd = Math.min(L, qPos + 3);
        for (let k = qPos; k < lookEnd; k++) {
          if (qToks[k] === tok) {
            matched++;
            if (contentIdx.has(k)) contentHits++;
            qPos = k + 1;
            break;
          }
        }
      }
      if (matched >= minMatched && contentHits >= minContent) return true;
    }
  }
  return false;
}

/**
 * Extract salient numeric tokens (prices, percentages, multi-digit numbers, dates/versions)
 * to check whether key figures in `direct_answer` are backed by retrieved sources or the question.
 */
export function extractSalientNumbers(text) {
  const s = String(text || "");
  const out = new Set();
  for (const m of s.matchAll(/(?:\$\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?%|\b\d{1,3}(?:,\d{3})+(?:\.\d+)?|\b\d+\.\d+\b|\b(?:19|20)\d{2}\b|\b\d{3,}\b)/g)) {
    const clean = m[0].replace(/\s+/g, "").replace(/,/g, "").replace(/^\$/, "").replace(/%$/, "");
    if (clean && clean.length >= 2) out.add(clean);
  }
  return [...out];
}

function escapeRe(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeLocalUrlKey(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!/^local:\/\//i.test(raw)) return "";
  return raw.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function verifyAnswerPacket(packet, sources, question = "") {
  const srcList = Array.isArray(sources) ? sources : [];
  const byId = new Map();
  const byUrlKey = new Map();
  const allRecords = [];

  srcList.forEach((src, idx) => {
    const sid = src.sid || `S${idx + 1}`;
    const fullText = `${src.title || ""} ${src.text || ""}`;
    const entry = { norm: normalizeQuoteText(fullText), tokens: tokenizeQuote(fullText) };
    const record = { ...src, sid, entry };
    byId.set(sid.toUpperCase(), record);
    const key = canonicalUrlKey(src.url);
    if (key) byUrlKey.set(key, record);
    const localKey = normalizeLocalUrlKey(src.url);
    if (localKey) {
      byUrlKey.set(localKey, record);
      const localNoHash = localKey.split("#")[0].replace(/\/+$/, "");
      if (localNoHash && !byUrlKey.has(localNoHash)) {
        byUrlKey.set(localNoHash, record);
      }
    }
    allRecords.push(record);
  });

  const verifiedFacts = [];
  let quotesChecked = 0;
  let quotesVerified = 0;
  let quotesDropped = 0;
  const usedSources = new Map();

  for (const rawFact of Array.isArray(packet?.key_facts) ? packet.key_facts : []) {
    if (!rawFact || typeof rawFact !== "object") continue;
    const factText = clipText(rawFact.fact || rawFact.claim || "", 360);
    if (!factText) continue;

    // Resolve canonical source by sid (`S1`), URL (public or local://), or fallback quote match
    const rawSid = String(rawFact.source_id || rawFact.sid || "").replace(/^\[|\]$/g, "").trim().toUpperCase();
    let matchedSrc = byId.get(rawSid) || null;
    if (!matchedSrc && rawFact.url) {
      const k = canonicalUrlKey(rawFact.url);
      if (k && byUrlKey.has(k)) {
        matchedSrc = byUrlKey.get(k);
      } else {
        const lk = normalizeLocalUrlKey(rawFact.url);
        if (lk && byUrlKey.has(lk)) {
          matchedSrc = byUrlKey.get(lk);
        } else if (lk) {
          const lkNoHash = lk.split("#")[0].replace(/\/+$/, "");
          if (lkNoHash && byUrlKey.has(lkNoHash)) matchedSrc = byUrlKey.get(lkNoHash);
        }
      }
    }

    const rawQuote = clipText(rawFact.verbatim_quote || rawFact.quote || "", 260);
    let quoteOk = false;
    if (rawQuote) {
      quotesChecked++;
      if (matchedSrc && isQuoteGroundedInEntries(rawQuote, [matchedSrc.entry])) {
        quoteOk = true;
      } else {
        // Check if quote matches another fetched source verbatim; always reassign matchedSrc to prevent citation laundering
        const hitRec = allRecords.find((rec) => isQuoteGroundedInEntries(rawQuote, [rec.entry]));
        if (hitRec) {
          quoteOk = true;
          matchedSrc = hitRec;
        }
      }
      if (quoteOk) quotesVerified++;
      else quotesDropped++;
    }

    if (matchedSrc) usedSources.set(matchedSrc.sid, matchedSrc);

    verifiedFacts.push({
      fact: factText,
      source_id: matchedSrc ? matchedSrc.sid : "",
      url: matchedSrc ? matchedSrc.url : "",
      host: matchedSrc ? matchedSrc.host : "",
      provider: matchedSrc ? matchedSrc.provider : "",
      date: String(rawFact.date || matchedSrc?.published_at || "").slice(0, 10),
      verbatim_quote: quoteOk ? rawQuote : "",
      quote_verified: quoteOk,
    });
  }

  // Numeric grounding audit across direct_answer vs fetched evidence + original question
  const directAnswer = stripEmDashes(String(packet?.direct_answer || "").trim());
  const answerNums = extractSalientNumbers(directAnswer);
  const corpusStr = `${question} ${srcList.map((s) => `${s.title || ""} ${s.text || ""}`).join(" ")}`.replace(/,/g, "");
  const ungroundedNumbers = [];
  for (const num of answerNums) {
    // Enforce numeric boundaries so "80" cannot match inside "1980" or "3.80"
    const exactRe = new RegExp(`(?<![\\d.])${escapeRe(num)}(?![\\d.])`);
    if (exactRe.test(corpusStr)) continue;
    // Allow rounded decimal display forms (e.g. 38.4 from 38.42) with strict leading/trailing boundaries
    const numFloat = Number(num);
    if (Number.isFinite(numFloat) && num.includes(".")) {
      const roundedRe = new RegExp(`(?<![\\d.])${escapeRe(num)}\\d+(?![\\d.])`);
      if (roundedRe.test(corpusStr)) continue;
      const prefix = num.slice(0, -1);
      if (prefix.length >= 3) {
        const prefixRe = new RegExp(`(?<![\\d.])${escapeRe(prefix)}\\d*(?![\\d.])`);
        if (prefixRe.test(corpusStr)) continue;
      }
    }
    ungroundedNumbers.push(num);
  }

  const warnings = (Array.isArray(packet?.warnings_or_obsolete) ? packet.warnings_or_obsolete : [])
    .map((w) => clipText(typeof w === "string" ? w : w?.warning || w?.summary || "", 260))
    .filter(Boolean)
    .slice(0, 6);

  const citations = [...usedSources.values()].map((s) => ({
    id: s.sid,
    title: s.title,
    url: s.url,
    host: s.host,
    provider: s.provider,
    published_at: s.published_at || "",
  }));

  return {
    status: ["answered", "partial", "not_found"].includes(packet?.status) ? packet.status : directAnswer ? "answered" : "not_found",
    direct_answer: directAnswer,
    key_facts: verifiedFacts,
    warnings_or_obsolete: warnings,
    citations,
    verification: {
      quotes_checked: quotesChecked,
      quotes_verified: quotesVerified,
      quotes_dropped: quotesDropped,
      answer_numbers_checked: answerNums.length,
      ungrounded_numbers: ungroundedNumbers.slice(0, 8),
      grounded: quotesDropped === 0 && ungroundedNumbers.length === 0,
    },
  };
}
