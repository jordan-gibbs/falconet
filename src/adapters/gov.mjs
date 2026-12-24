/**
 * US Government, Regulatory, Fiscal, Spending, and Legal Zero-Key Adapters:
 *   - `federal_register`: https://www.federalregister.gov/api/v1/documents.json (zero key)
 *   - `treasury_fiscal`:  https://api.fiscaldata.treasury.gov/services/api/fiscal_service/... (zero key, no "Bot" UA)
 *   - `usaspending`:      https://api.usaspending.gov/api/v2/search/spending_by_award/ (zero key, no "Bot" UA)
 *   - `courtlistener`:    https://www.courtlistener.com/api/rest/v4/search/ (optional token, graceful skip if 401)
 */
import { clipText, fetchWithTimeout, sanitizePublicUrl } from "../core/utils.mjs";

// USAspending and Treasury WAF reject User-Agents containing "Bot"
const GOV_UA = "Falconet/0.1 (+https://falconet.dev)";

export async function searchFederalRegister({ query, timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const params = new URLSearchParams({
      "conditions[term]": String(query || "").slice(0, 200),
      per_page: "4",
      order: "relevance",
    });
    const url = `https://www.federalregister.gov/api/v1/documents.json?${params.toString()}`;
    const resp = await fetchWithTimeout(url, { headers: { Accept: "application/json", "User-Agent": GOV_UA } }, timeoutMs, fetchImpl);
    if (!resp.ok) {
      return { ok: false, adapter: "federal_register", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const results = [];
    for (const doc of (data?.results || []).slice(0, 4)) {
      const fallbackUrl = doc.document_number
        ? `https://www.federalregister.gov/d/${encodeURIComponent(doc.document_number)}`
        : "";
      const primarySafe = sanitizePublicUrl(doc.html_url || fallbackUrl);
      const safe = primarySafe.ok ? primarySafe : sanitizePublicUrl(fallbackUrl);
      if (!safe.ok) continue;
      const agencies = (doc.agencies || []).map((a) => a.name).filter(Boolean).join(", ");
      const details = [
        `Federal Register Document ${doc.document_number || ""} (${doc.type || "Document"})`,
        agencies ? `Agencies: ${agencies}` : "",
        doc.publication_date ? `Published: ${doc.publication_date}` : "",
        doc.effective_on ? `Effective: ${doc.effective_on}` : "",
        doc.citation ? `Citation: ${doc.citation}` : "",
        doc.abstract ? `Summary: ${doc.abstract}` : "",
      ]
        .filter(Boolean)
        .join(" | ");
      results.push({
        url: safe.url,
        host: safe.host || "federalregister.gov",
        title: String(doc.title || doc.document_number || "Federal Register Document"),
        published_at: String(doc.publication_date || "").slice(0, 10),
        text: clipText(details, 1200),
        origin: "structured",
        provider: "federal_register",
        authority: 4.8,
      });
    }
    return { ok: true, adapter: "federal_register", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "federal_register", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchTreasuryFiscal({ query, timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  const q = String(query || "").toLowerCase();
  const results = [];
  try {
    const wantsRates = /\b(interest\s+rate|treasury\s+(?:yield|rate|bill|note|bond)|borrowing\s+rate|average\s+interest)\b/i.test(q);
    const wantsBudget = /\b(deficit|surplus|receipts?|outlays?|federal\s+budget|monthly\s+treasury|mts)\b/i.test(q);
    const wantsDebt = !wantsRates && !wantsBudget ? true : /\b(national\s+debt|public\s+debt|debt\s+to\s+the\s+penny|federal\s+debt|us\s+debt|debt\s+ceiling)\b/i.test(q);

    const calls = [];
    if (wantsDebt) {
      calls.push(
        (async () => {
          const apiUrl = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=5";
          const resp = await fetchWithTimeout(apiUrl, { headers: { Accept: "application/json", "User-Agent": GOV_UA } }, timeoutMs, fetchImpl);
          if (!resp.ok) return;
          const json = await resp.json();
          const rows = json?.data || [];
          if (!rows.length) return;
          const lines = rows.map((r) => {
            const tot = Number(r.tot_pub_debt_out_amt || 0);
            const pub = Number(r.debt_held_public_amt || 0);
            const intra = Number(r.intragov_hold_amt || 0);
            return `${r.record_date}: Total Public Debt = $${(tot / 1e12).toFixed(3)}T ($${tot.toLocaleString("en-US", { maximumFractionDigits: 2 })}), Debt Held by Public = $${(pub / 1e12).toFixed(3)}T, Intragovernmental = $${(intra / 1e12).toFixed(3)}T`;
          });
          results.push({
            url: "https://fiscaldata.treasury.gov/datasets/debt-to-the-penny/debt-to-the-penny",
            host: "fiscaldata.treasury.gov",
            title: "US Treasury Fiscal Data: Debt to the Penny (Latest Official Daily Readings)",
            published_at: String(rows[0].record_date || "").slice(0, 10),
            text: "Official US Treasury Debt to the Penny readings:\n" + lines.join("\n"),
            origin: "structured",
            provider: "treasury_fiscal",
            authority: 4.9,
          });
        })()
      );
    }

    if (wantsRates) {
      calls.push(
        (async () => {
          const apiUrl = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?sort=-record_date&page[size]=10";
          const resp = await fetchWithTimeout(apiUrl, { headers: { Accept: "application/json", "User-Agent": GOV_UA } }, timeoutMs, fetchImpl);
          if (!resp.ok) return;
          const json = await resp.json();
          const rows = json?.data || [];
          if (!rows.length) return;
          const latestDate = rows[0].record_date;
          const lines = rows
            .filter((r) => r.record_date === latestDate)
            .slice(0, 8)
            .map((r) => `${r.security_desc} (${r.security_type_desc}): ${r.avg_interest_rate_amt}%`);
          results.push({
            url: "https://fiscaldata.treasury.gov/datasets/average-interest-rates-treasury-securities/average-interest-rates-on-u-s-treasury-securities",
            host: "fiscaldata.treasury.gov",
            title: `US Treasury Average Interest Rates on Treasury Securities (${latestDate})`,
            published_at: String(latestDate || "").slice(0, 10),
            text: `Official US Treasury Average Interest Rates as of ${latestDate}:\n` + lines.join("\n"),
            origin: "structured",
            provider: "treasury_fiscal",
            authority: 4.9,
          });
        })()
      );
    }

    if (wantsBudget) {
      calls.push(
        (async () => {
          const apiUrl = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/mts/mts_table_1?sort=-record_date&page[size]=12";
          const resp = await fetchWithTimeout(apiUrl, { headers: { Accept: "application/json", "User-Agent": GOV_UA } }, timeoutMs, fetchImpl);
          if (!resp.ok) return;
          const json = await resp.json();
          const rows = (json?.data || []).filter((r) => r.classification_desc && (r.current_month_gross_rcpt_amt || r.current_month_gross_outly_amt || r.current_month_dfct_sur_amt));
          if (!rows.length) return;
          const lines = rows.slice(0, 8).map((r) =>
            `${r.record_date} (${r.classification_desc}): Receipts=${r.current_month_gross_rcpt_amt || "n/a"}, Outlays=${r.current_month_gross_outly_amt || "n/a"}, Deficit/Surplus=${r.current_month_dfct_sur_amt || "n/a"} (in $ millions)`
          );
          results.push({
            url: "https://fiscaldata.treasury.gov/datasets/monthly-treasury-statement/summary-of-receipts-outlays-and-the-deficit-surplus-of-the-u-s-government",
            host: "fiscaldata.treasury.gov",
            title: `Monthly Treasury Statement (Receipts, Outlays & Deficit/Surplus as of ${rows[0].record_date})`,
            published_at: String(rows[0].record_date || "").slice(0, 10),
            text: "Official Monthly Treasury Statement (Table 1):\n" + lines.join("\n"),
            origin: "structured",
            provider: "treasury_fiscal",
            authority: 4.9,
          });
        })()
      );
    }

    await Promise.allSettled(calls);
    return { ok: true, adapter: "treasury_fiscal", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "treasury_fiscal", results, elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchUsaSpending({ query, timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const cleanKeywords = String(query || "")
      .replace(/\b(what|how|much|federal|contracts?|grants?|awards?|usaspending|government|money|received|total|largest|biggest|top|from|to|the|for|and|in|of|by|has|did|does)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    if (!cleanKeywords) return { ok: true, adapter: "usaspending", results: [], elapsed_ms: 0 };

    const body = {
      fields: ["Award ID", "Recipient Name", "Award Amount", "Awarding Agency", "Start Date", "End Date", "Description", "generated_internal_id"],
      filters: {
        keywords: [cleanKeywords],
        award_type_codes: ["A", "B", "C", "D"],
        time_period: [{ start_date: "2023-10-01", end_date: "2027-09-30" }],
      },
      limit: 5,
      page: 1,
      sort: "Award Amount",
      order: "desc",
    };

    const resp = await fetchWithTimeout(
      "https://api.usaspending.gov/api/v2/search/spending_by_award/",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": GOV_UA },
        body: JSON.stringify(body),
      },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return { ok: false, adapter: "usaspending", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const rows = data?.results || [];
    const results = [];
    for (const r of rows.slice(0, 4)) {
      const amt = Number(r["Award Amount"] || 0);
      const rawAwardUrl = r.generated_internal_id
        ? `https://www.usaspending.gov/award/${encodeURIComponent(r.generated_internal_id)}`
        : "https://www.usaspending.gov/search";
      const safe = sanitizePublicUrl(rawAwardUrl);
      if (!safe.ok) continue;
      results.push({
        url: safe.url,
        host: safe.host || "usaspending.gov",
        title: `USAspending Federal Award ${r["Award ID"] || ""}: ${r["Recipient Name"] || ""}`,
        published_at: String(r["Start Date"] || "").slice(0, 10),
        text: clipText(
          `Recipient: ${r["Recipient Name"] || "n/a"} | Award Amount: $${amt.toLocaleString("en-US")} | Agency: ${r["Awarding Agency"] || "n/a"} | Period: ${r["Start Date"] || "?"} to ${r["End Date"] || "?"} | Description: ${r.Description || ""}`,
          900
        ),
        origin: "structured",
        provider: "usaspending",
        authority: 4.8,
      });
    }
    return { ok: true, adapter: "usaspending", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "usaspending", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchCourtListener({ query, apiToken = "", timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  const cleanToken = String(apiToken || "").trim();
  const redactToken = (msg) => (cleanToken && cleanToken.length >= 4 ? String(msg || "").replaceAll(cleanToken, "[REDACTED]") : String(msg || ""));
  if (!cleanToken) {
    return { ok: true, adapter: "courtlistener", results: [], elapsed_ms: 0, skipped: "requires COURTLISTENER_API_TOKEN" };
  }
  try {
    const params = new URLSearchParams({
      q: String(query || "").slice(0, 180),
      type: "o",
      order_by: "score desc",
    });
    const headers = { Accept: "application/json", "User-Agent": GOV_UA, Authorization: `Token ${cleanToken}` };

    const resp = await fetchWithTimeout(
      `https://www.courtlistener.com/api/rest/v4/search/?${params.toString()}`,
      { headers },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return { ok: false, adapter: "courtlistener", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const results = [];
    for (const r of (data?.results || []).slice(0, 4)) {
      const rawAbs = String(r.absolute_url || "").trim();
      const candidateUrl = rawAbs.startsWith("/") && !rawAbs.startsWith("//")
        ? `https://www.courtlistener.com${rawAbs}`
        : rawAbs || "https://www.courtlistener.com/";
      const safePrimary = sanitizePublicUrl(candidateUrl);
      const safe = safePrimary.ok ? safePrimary : sanitizePublicUrl("https://www.courtlistener.com/");
      if (!safe.ok) continue;
      const cite = Array.isArray(r.citation) ? r.citation.join(", ") : r.citation || "";
      const snippet = Array.isArray(r.opinions) && r.opinions[0]?.snippet ? r.opinions[0].snippet.replace(/<[^>]+>/g, "") : r.snippet || "";
      results.push({
        url: safe.url,
        host: safe.host || "courtlistener.com",
        title: `${r.caseName || "Court Opinion"} (${r.court || ""}, ${r.dateFiled || ""})`,
        published_at: String(r.dateFiled || "").slice(0, 10),
        text: clipText(`Case: ${r.caseName || ""} | Court: ${r.court || ""} | Filed: ${r.dateFiled || ""} | Citation: ${cite} | Docket: ${r.docketNumber || ""} | Excerpt: ${snippet}`, 1000),
        origin: "structured",
        provider: "courtlistener",
        authority: 4.7,
      });
    }
    return { ok: true, adapter: "courtlistener", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "courtlistener", results: [], elapsed_ms: Math.round(performance.now() - t0), error: redactToken(err?.message || err) };
  }
}
