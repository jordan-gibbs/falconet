/**
 * SEC EDGAR Zero-Key Adapter (`edgar`).
 *
 * Uses official SEC APIs (requires descriptive User-Agent contact header, zero API key):
 *   1. `https://www.sec.gov/files/company_tickers.json` (memoized ticker/company -> CIK10 map)
 *   2. `https://data.sec.gov/api/xbrl/companyfacts/CIK{cik10}.json` (verified GAAP financial series)
 *   3. `https://efts.sec.gov/LATEST/search-index` (full-text 10-K / 10-Q / 8-K / Form D search)
 */
import { clipText, fetchWithTimeout, sanitizePublicUrl, scoreSourceAuthority } from "../core/utils.mjs";

let tickersCache = null;
let tickersPromise = null;

function secHeaders(contactEmail) {
  return {
    "User-Agent": `Falconet/0.1 (${contactEmail || "hello@falconet.dev"})`,
    Accept: "application/json",
  };
}

async function loadTickers(contactEmail, fetchImpl = fetch) {
  const useGlobalCache = fetchImpl === fetch;
  if (useGlobalCache && tickersCache) return tickersCache;

  const fetchAndBuild = async () => {
    const resp = await fetchWithTimeout(
      "https://www.sec.gov/files/company_tickers.json",
      { headers: secHeaders(contactEmail) },
      4500,
      fetchImpl
    );
    if (!resp.ok) return null;
    const raw = await resp.json();
    const byTicker = new Map();
    const list = [];
    for (const entry of Object.values(raw || {})) {
      const ticker = String(entry?.ticker || "").toUpperCase();
      const title = String(entry?.title || "").trim();
      const cik = String(entry?.cik_str || "").padStart(10, "0");
      if (!ticker || !cik) continue;
      const item = { ticker, title, titleLower: title.toLowerCase(), cik };
      byTicker.set(ticker, item);
      list.push(item);
    }
    return { byTicker, list };
  };

  if (!useGlobalCache) {
    return fetchAndBuild().catch(() => null);
  }

  if (!tickersPromise) {
    tickersPromise = fetchAndBuild()
      .then((built) => {
        if (built) tickersCache = built;
        return built;
      })
      .catch(() => {
        tickersPromise = null;
        return null;
      });
  }
  return tickersPromise;
}

const COMMON_UPPER_STOP = new Set([
  "SEC", "EDGAR", "XBRL", "GAAP", "FY", "FY24", "FY25", "FY26", "FY27", "Q1", "Q2", "Q3", "Q4",
  "USD", "EPS", "CEO", "CFO", "IPO", "LLC", "INC", "CORP", "USA", "US", "UK", "EU", "AI", "API",
  "WHAT", "WAS", "WERE", "THE", "FOR", "AND", "HOW", "MUCH", "DID", "FORM", "CIK", "NET", "TOTAL",
]);

function resolveCompanyFromQuery(query, cache) {
  if (!cache) return null;
  const q = String(query || "");
  // 1. Explicit parenthetical or $TICKER mention, e.g. ($AAPL) or (NVDA)
  for (const m of q.matchAll(/(?:\$|\()([A-Z]{1,5})(?:\)|\b)/g)) {
    const hit = cache.byTicker.get(m[1]);
    if (hit) return hit;
  }
  // 2. Standalone uppercase ticker token (2-5 chars) not in stopwords
  for (const m of q.matchAll(/\b([A-Z]{2,5})\b/g)) {
    if (COMMON_UPPER_STOP.has(m[1])) continue;
    const hit = cache.byTicker.get(m[1]);
    if (hit) return hit;
  }
  // 3. Company name substring match against SEC entity titles (prefer exact prefix/word matches, longest first)
  const lowQ = q.toLowerCase();
  const qWords = new Set(lowQ.split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
  let best = null;
  let bestScore = 0;
  for (const item of cache.list) {
    const coreName = item.titleLower
      .replace(/\b(inc|corp|corporation|co|company|ltd|plc|holdings?|group|technologies|systems|international|nv|sa|se|ag)\.?\b/g, "")
      .replace(/[^a-z0-9 ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!coreName || coreName.length < 4) continue;
    if (lowQ.includes(coreName)) {
      const words = coreName.split(" ").filter(Boolean);
      const exactWordHit = words.every((w) => qWords.has(w));
      if (!exactWordHit) continue;
      const score = coreName.length + (words.length >= 2 ? 10 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
  }
  return best;
}

const GAAP_METRICS = [
  {
    label: "Revenue",
    concepts: [
      "Revenues",
      "RevenueFromContractWithCustomerExcludingAssessedTax",
      "RevenueFromContractWithCustomerIncludingAssessedTax",
      "SalesRevenueNet",
    ],
  },
  { label: "Net Income", concepts: ["NetIncomeLoss"] },
  { label: "Operating Income", concepts: ["OperatingIncomeLoss"] },
  { label: "R&D Expense", concepts: ["ResearchAndDevelopmentExpense"] },
  { label: "Total Assets", concepts: ["Assets"] },
  { label: "Cash & Equivalents", concepts: ["CashAndCashEquivalentsAtCarryingValue"] },
  { label: "Stockholders Equity", concepts: ["StockholdersEquity"] },
  { label: "Diluted EPS", concepts: ["EarningsPerShareDiluted"], unit: "USD/shares" },
];

function formatMoney(val, isEps = false) {
  const n = Number(val);
  if (!Number.isFinite(n)) return String(val);
  if (isEps) return `$${n.toFixed(2)}/share`;
  const abs = Math.abs(n);
  if (abs >= 1e9) return `$${(n / 1e9).toFixed(2)}B ($${n.toLocaleString("en-US")})`;
  if (abs >= 1e6) return `$${(n / 1e6).toFixed(2)}M ($${n.toLocaleString("en-US")})`;
  return `$${n.toLocaleString("en-US")}`;
}

function parseYearNum(raw) {
  const m = String(raw ?? "").trim().match(/^(\d{4})/);
  return m ? Number(m[1]) : null;
}

function filingLagDays(entry) {
  if (!entry?.end || !entry?.filed) return null;
  const endMs = Date.parse(String(entry.end));
  const filedMs = Date.parse(String(entry.filed));
  if (!Number.isFinite(endMs) || !Number.isFinite(filedMs)) return null;
  return (filedMs - endMs) / 86_400_000;
}

function isOriginalAnnualFiling(entry) {
  const lag = filingLagDays(entry);
  return lag !== null && lag >= -7 && lag <= 300;
}

function compareOriginalFirst(a, b) {
  const aOrig = isOriginalAnnualFiling(a) ? 1 : 0;
  const bOrig = isOriginalAnnualFiling(b) ? 1 : 0;
  if (bOrig !== aOrig) return bOrig - aOrig;
  const aFy = parseYearNum(a?.fy);
  const bFy = parseYearNum(b?.fy);
  if (aFy !== null && bFy !== null && aFy !== bFy) return aFy - bFy;
  const aFiled = String(a?.filed || "");
  const bFiled = String(b?.filed || "");
  if (aFiled && bFiled && aFiled !== bFiled) return aFiled.localeCompare(bFiled);
  return 0;
}

export function deriveFiscalYearLabel(entry, { inferredFyOffset = null } = {}) {
  const endYear = parseYearNum(entry?.end);
  const fyNum = parseYearNum(entry?.fy);
  const frameMatch = String(entry?.frame || "").match(/^(?:CY|FY)(\d{4})/i);
  const lag = filingLagDays(entry);

  // 1. Original reporting-period filing (filed within ~10 months of period end, or no filing lag):
  //    trust the reporting period's authoritative XBRL `fy` (handles cross-calendar fiscal years
  //    such as Home Depot FY2024 ending 2025-02-02 and Walmart FY2026 ending 2026-01-31).
  if (fyNum !== null && (lag === null || (lag >= -7 && lag <= 300))) {
    return `FY${fyNum}`;
  }

  // 2. Comparative-only prior-year row (filed >300 days after `end`, so `fy` reflects a newer 10-K):
  //    use company-inferred (originalFy - endYear) offset when available, then frame, then endYear.
  if (endYear !== null && Number.isInteger(inferredFyOffset)) {
    return `FY${endYear + inferredFyOffset}`;
  }
  if (frameMatch) return `FY${frameMatch[1]}`;
  if (endYear !== null) return `FY${endYear}`;
  return fyNum !== null ? `FY${fyNum}` : "";
}

export function extractRecentFacts(companyFacts) {
  const usGaap = companyFacts?.facts?.["us-gaap"] || companyFacts?.facts?.["ifrs-full"] || {};
  const lines = [];
  let latestFiled = "";

  for (const metric of GAAP_METRICS) {
    // Evaluate all candidate GAAP concepts for this metric and choose the one with the
    // most recent annual period (tie-breaking by priority order in `metric.concepts`, so
    // `Revenues` beats `RevenueFromContractWithCustomerExcludingAssessedTax` when both are current,
    // while stale legacy tags never shadow newer ASC 606 tags).
    let annual = [];
    let bestLatestEnd = "";
    for (const concept of metric.concepts) {
      const node = usGaap[concept];
      if (!node?.units) continue;
      const unitArr = metric.unit
        ? node.units[metric.unit]
        : node.units.USD || Object.values(node.units)[0];
      if (!Array.isArray(unitArr) || !unitArr.length) continue;

      const filtered = unitArr
        .filter((e) => /^(10-K|20-F|40-F)$/i.test(String(e.form || "")) && e.val !== undefined)
        .filter((e) => {
          if (!e.start || !e.end) return true; // instant balance-sheet metric
          const days = (Date.parse(e.end) - Date.parse(e.start)) / 86_400_000;
          return days >= 300; // full fiscal year duration (avoid quarterly slices inside 10-K)
        });
      if (!filtered.length) continue;

      let conceptLatestEnd = "";
      for (const row of filtered) {
        const endStr = String(row.end || "");
        if (endStr > conceptLatestEnd) conceptLatestEnd = endStr;
      }
      if (!annual.length || conceptLatestEnd > bestLatestEnd) {
        annual = filtered;
        bestLatestEnd = conceptLatestEnd;
      }
    }
    if (!annual.length) continue;

    // Group all filings (original + comparative) by reporting period end date.
    const byPeriod = new Map();
    for (const e of annual) {
      const key = String(e.end || e.fy || "");
      if (!key) continue;
      if (!byPeriod.has(key)) byPeriod.set(key, []);
      byPeriod.get(key).push(e);
    }

    const periodKeys = [...byPeriod.keys()]
      .sort((a, b) => String(b).localeCompare(String(a)));

    // Infer company fiscal-year offset (originalFy - endYear) from the most recent original filing
    // so comparative-only prior periods also resolve accurately.
    let inferredFyOffset = null;
    for (const key of periodKeys) {
      const rows = byPeriod.get(key);
      const orig = [...rows].sort(compareOriginalFirst)[0];
      if (orig && isOriginalAnnualFiling(orig)) {
        const endYear = parseYearNum(orig.end);
        const fyNum = parseYearNum(orig.fy);
        if (endYear !== null && fyNum !== null) {
          inferredFyOffset = fyNum - endYear;
          break;
        }
      }
    }

    const selectedPeriods = [];
    for (const key of periodKeys.slice(0, 3)) {
      const rows = byPeriod.get(key);
      const original = [...rows].sort(compareOriginalFirst)[0];
      const latest = [...rows].sort((a, b) => {
        const filedCmp = String(b.filed || "").localeCompare(String(a.filed || ""));
        if (filedCmp !== 0) return filedCmp;
        return compareOriginalFirst(a, b);
      })[0];
      const fyLabel = deriveFiscalYearLabel(original, { inferredFyOffset });
      // Preserve restated value & filing date if a newer 10-K revised `val`; otherwise keep original filing metadata.
      const displayRow =
        latest && original && Number(latest.val) !== Number(original.val)
          ? latest
          : original;
      selectedPeriods.push({ fyLabel, entry: displayRow });
    }

    if (selectedPeriods.length) {
      const isEps = metric.unit === "USD/shares";
      const parts = selectedPeriods.map(({ fyLabel, entry: e }) => {
        if (String(e.filed || "") > latestFiled) latestFiled = String(e.filed || "");
        return `${fyLabel} (ended ${e.end}, ${e.form} filed ${e.filed}): ${formatMoney(e.val, isEps)}`;
      });
      lines.push(`${metric.label}: ${parts.join(" | ")}`);
    }
  }
  return { lines, latestFiled };
}

export async function searchEdgar({ query, contactEmail = "", timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  const results = [];
  try {
    const cache = await loadTickers(contactEmail, fetchImpl);
    const company = resolveCompanyFromQuery(query, cache);

    const tasks = [];
    if (company) {
      tasks.push(
        (async () => {
          const url = `https://data.sec.gov/api/xbrl/companyfacts/CIK${company.cik}.json`;
          const resp = await fetchWithTimeout(url, { headers: secHeaders(contactEmail) }, timeoutMs, fetchImpl);
          if (!resp.ok) return;
          const facts = await resp.json();
          const { lines, latestFiled } = extractRecentFacts(facts);
          if (!lines.length) return;
          const browseUrl = `https://www.sec.gov/edgar/browse/?CIK=${company.cik}`;
          results.push({
            url: browseUrl,
            host: "sec.gov",
            title: `SEC EDGAR XBRL Company Facts: ${company.title} (${company.ticker}, CIK ${company.cik})`,
            published_at: latestFiled,
            text: `Official SEC EDGAR XBRL financial facts for ${company.title} (${company.ticker}, CIK ${company.cik}):\n` + lines.join("\n"),
            origin: "structured",
            provider: "edgar",
            authority: 4.8,
          });
        })()
      );
    }

    // EFTS full-text filing search (great for recent 8-K, 10-K, Form D, or unmatched entities)
    tasks.push(
      (async () => {
        const cleanQ = String(query || "")
          .replace(/\b(what|was|were|did|does|is|are|the|latest|recent|in|its|their|sec|edgar|filing|filings|report)\b/gi, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 140);
        if (!cleanQ) return;
        const params = new URLSearchParams({
          q: company ? `"${company.ticker}" ${cleanQ}` : cleanQ,
          forms: "10-K,10-Q,8-K,20-F,D",
        });
        const resp = await fetchWithTimeout(
          `https://efts.sec.gov/LATEST/search-index?${params.toString()}`,
          { headers: secHeaders(contactEmail) },
          timeoutMs,
          fetchImpl
        );
        if (!resp.ok) return;
        const data = await resp.json();
        const hits = (data?.hits?.hits || []).slice(0, 3);
        for (const h of hits) {
          const s = h?._source || {};
          const cikRaw = Array.isArray(s.ciks) ? s.ciks[0] : s.cik;
          const cikNum = String(cikRaw || "").replace(/^0+/, "");
          const adsh = String(s.adsh || h?._id?.split(":")[0] || "");
          const file = String(h?._id?.split(":")[1] || "");
          const rawFilingUrl =
            cikNum && adsh && file
              ? `https://www.sec.gov/Archives/edgar/data/${encodeURIComponent(cikNum)}/${encodeURIComponent(adsh.replace(/-/g, ""))}/${encodeURIComponent(file)}`
              : cikNum
                ? `https://www.sec.gov/edgar/browse/?CIK=${encodeURIComponent(String(cikNum).padStart(10, "0"))}`
                : "";
          const safeFiling = sanitizePublicUrl(rawFilingUrl);
          if (!safeFiling.ok) continue;
          const filer = Array.isArray(s.display_names) ? s.display_names[0] : s.entity || "";
          results.push({
            url: safeFiling.url,
            host: safeFiling.host || "sec.gov",
            title: `SEC Form ${s.form || ""} - ${filer || "Filing"} (${s.file_date || ""})`,
            published_at: String(s.file_date || "").slice(0, 10),
            text: clipText(
              `SEC EDGAR filing: ${filer}, Form ${s.form || ""}, filed ${s.file_date || ""}, period ending ${s.period_ending || "n/a"}, doc type ${s.file_type || "n/a"}, adsh ${adsh}.`,
              600
            ),
            origin: "structured",
            provider: "edgar",
            authority: scoreSourceAuthority({ url: safeFiling.url, origin: "structured" }),
          });
        }
      })()
    );

    await Promise.allSettled(tasks);
    return {
      ok: true,
      adapter: "edgar",
      results,
      elapsed_ms: Math.round(performance.now() - t0),
    };
  } catch (err) {
    return {
      ok: false,
      adapter: "edgar",
      results,
      elapsed_ms: Math.round(performance.now() - t0),
      error: String(err?.message || err),
    };
  }
}
