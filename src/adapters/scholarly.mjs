/**
 * Scholarly & Scientific Literature Zero-Key Adapters:
 *   - `openalex`:  https://api.openalex.org/works (papers, citations, abstracts, open access)
 *   - `arxiv`:     https://export.arxiv.org/api/query (CS/ML/Physics/Math preprints, zero-dep XML parser)
 *   - `pubmed`:    https://eutils.ncbi.nlm.nih.gov/entrez/eutils (biomedical citations)
 *   - `europepmc`: https://www.ebi.ac.uk/europepmc/webservices/rest/search (life-science abstracts & full-text metadata)
 */
import { clipText, fetchWithTimeout, sanitizePublicUrl } from "../core/utils.mjs";

function encodeSlashPath(raw) {
  return String(raw || "")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function rebuildAbstract(invertedIndex) {
  if (!invertedIndex || typeof invertedIndex !== "object") return "";
  const words = [];
  for (const [word, positions] of Object.entries(invertedIndex)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (pos >= 0 && pos < 300) words[pos] = word;
    }
  }
  return words.filter(Boolean).join(" ");
}

export async function searchOpenAlex({ query, contactEmail = "", timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const params = new URLSearchParams({
      search: String(query || "").slice(0, 180),
      "per-page": "4",
    });
    if (contactEmail) params.set("mailto", contactEmail);
    const resp = await fetchWithTimeout(
      `https://api.openalex.org/works?${params.toString()}`,
      { headers: { Accept: "application/json", "User-Agent": `Falconet/0.1 (mailto:${contactEmail || "hello@falconet.dev"})` } },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return { ok: false, adapter: "openalex", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const results = [];
    for (const w of (data?.results || []).slice(0, 4)) {
      const rawUrl = w.doi || w.id || "";
      const safe = sanitizePublicUrl(rawUrl);
      if (!safe.ok) continue;
      const authors = (w.authorships || []).slice(0, 4).map((a) => a.author?.display_name).filter(Boolean).join(", ");
      const venue = w.primary_location?.source?.display_name || "";
      const abs = rebuildAbstract(w.abstract_inverted_index);
      results.push({
        url: safe.url,
        host: safe.host || "openalex.org",
        title: `${w.display_name || "Paper"} (${w.publication_year || ""})`,
        published_at: String(w.publication_date || w.publication_year || "").slice(0, 10),
        text: clipText(
          `Paper: ${w.display_name || ""} | Authors: ${authors || "n/a"} | Year: ${w.publication_year || "n/a"} | Venue: ${venue || "n/a"} | Citations: ${w.cited_by_count ?? 0} | DOI: ${w.doi || "n/a"} | Abstract: ${abs}`,
          1200
        ),
        origin: "structured",
        provider: "openalex",
        authority: 4.6,
      });
    }
    return { ok: true, adapter: "openalex", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "openalex", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

function xmlTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";
}

export async function searchArxiv({ query, timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const q = String(query || "");
    const idMatch = q.match(/\b(\d{4}\.\d{4,5}(?:v\d+)?)\b/);
    let url;
    if (idMatch) {
      url = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(idMatch[1])}`;
    } else {
      const terms = q
        .replace(/[^a-zA-Z0-9._ -]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !/^(what|does|paper|arxiv|preprint|find|about|the|and|for|with|from)$/i.test(w))
        .slice(0, 6);
      if (!terms.length) return { ok: true, adapter: "arxiv", results: [], elapsed_ms: 0 };
      const sq = terms.map((t) => `all:${t}`).join(" AND ");
      url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(sq)}&max_results=4&sortBy=relevance`;
    }
    const resp = await fetchWithTimeout(url, { headers: { "User-Agent": "Falconet/0.1 (+https://falconet.dev)" } }, timeoutMs, fetchImpl);
    if (!resp.ok) {
      return { ok: false, adapter: "arxiv", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${resp.status}` };
    }
    const xml = await resp.text();
    const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)].slice(0, 4);
    const results = [];
    for (const m of entries) {
      const block = m[1];
      const rawId = xmlTag(block, "id");
      const arxivId = rawId.replace(/^https?:\/\/arxiv\.org\/abs\//i, "").trim();
      const title = xmlTag(block, "title");
      const summary = xmlTag(block, "summary");
      const published = xmlTag(block, "published").slice(0, 10);
      const authors = [...block.matchAll(/<author>\s*<name>([^<]+)<\/name>/gi)].slice(0, 4).map((a) => a[1].trim()).join(", ");
      if (!arxivId || !title) continue;
      const safe = sanitizePublicUrl(`https://arxiv.org/abs/${encodeSlashPath(arxivId)}`);
      if (!safe.ok) continue;
      results.push({
        url: safe.url,
        host: safe.host || "arxiv.org",
        title: `arXiv:${arxivId} - ${title}`,
        published_at: published,
        text: clipText(`arXiv:${arxivId} | Title: ${title} | Authors: ${authors || "n/a"} | Published: ${published} | Abstract: ${summary}`, 1200),
        origin: "structured",
        provider: "arxiv",
        authority: 4.6,
      });
    }
    return { ok: true, adapter: "arxiv", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "arxiv", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchPubMed({ query, timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=4&sort=relevance&term=${encodeURIComponent(String(query || "").slice(0, 180))}`;
    const sResp = await fetchWithTimeout(searchUrl, { headers: { "User-Agent": "Falconet/0.1" } }, timeoutMs, fetchImpl);
    if (!sResp.ok) {
      return { ok: false, adapter: "pubmed", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${sResp.status}` };
    }
    const sData = await sResp.json();
    const ids = (sData?.esearchresult?.idlist || []).slice(0, 4);
    if (!ids.length) return { ok: true, adapter: "pubmed", results: [], elapsed_ms: Math.round(performance.now() - t0) };

    const sumUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${ids.join(",")}`;
    const sumResp = await fetchWithTimeout(sumUrl, { headers: { "User-Agent": "Falconet/0.1" } }, timeoutMs, fetchImpl);
    if (!sumResp.ok) {
      return { ok: false, adapter: "pubmed", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${sumResp.status}` };
    }
    const sumData = await sumResp.json();
    const resMap = sumData?.result || {};
    const results = [];
    for (const id of ids) {
      const rec = resMap[id];
      if (!rec?.title) continue;
      const authors = (rec.authors || []).slice(0, 4).map((a) => a.name).filter(Boolean).join(", ");
      const doiObj = (rec.articleids || []).find((a) => a.idtype === "doi");
      const safe = sanitizePublicUrl(`https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(id)}/`);
      if (!safe.ok) continue;
      results.push({
        url: safe.url,
        host: safe.host || "pubmed.ncbi.nlm.nih.gov",
        title: `PubMed PMID ${id}: ${rec.title}`,
        published_at: String(rec.pubdate || "").slice(0, 10),
        text: clipText(
          `PMID: ${id} | Title: ${rec.title} | Authors: ${authors || "n/a"} | Journal: ${rec.fulljournalname || rec.source || "n/a"} | Published: ${rec.pubdate || "n/a"} | DOI: ${doiObj?.value || "n/a"}`,
          900
        ),
        origin: "structured",
        provider: "pubmed",
        authority: 4.7,
      });
    }
    return { ok: true, adapter: "pubmed", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "pubmed", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchEuropePmc({ query, timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const params = new URLSearchParams({
      query: String(query || "").slice(0, 180),
      format: "json",
      resultType: "core",
      pageSize: "4",
    });
    const resp = await fetchWithTimeout(
      `https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params.toString()}`,
      { headers: { Accept: "application/json", "User-Agent": "Falconet/0.1" } },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return { ok: false, adapter: "europepmc", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const results = [];
    for (const r of (data?.resultList?.result || []).slice(0, 4)) {
      const rawUrl = r.pmcid
        ? `https://europepmc.org/article/PMC/${encodeURIComponent(r.pmcid)}`
        : r.doi
          ? `https://doi.org/${encodeSlashPath(r.doi)}`
          : `https://europepmc.org/article/${encodeURIComponent(r.source || "MED")}/${encodeURIComponent(r.id || "")}`;
      const safe = sanitizePublicUrl(rawUrl);
      if (!safe.ok) continue;
      const abs = String(r.abstractText || "").replace(/<[^>]+>/g, " ");
      results.push({
        url: safe.url,
        host: safe.host || "europepmc.org",
        title: `${r.title || "Article"} (${r.pubYear || ""})`,
        published_at: String(r.firstPublicationDate || r.pubYear || "").slice(0, 10),
        text: clipText(
          `Title: ${r.title || ""} | Authors: ${r.authorString || "n/a"} | Journal: ${r.journalTitle || "n/a"} (${r.pubYear || ""}) | Cited by: ${r.citedByCount ?? 0} | Abstract: ${abs}`,
          1200
        ),
        origin: "structured",
        provider: "europepmc",
        authority: 4.6,
      });
    }
    return { ok: true, adapter: "europepmc", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "europepmc", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchCrossref({ query, contactEmail = "", timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const params = new URLSearchParams({
      query: String(query || "").slice(0, 180),
      rows: "4",
    });
    if (contactEmail) params.set("mailto", contactEmail);
    const resp = await fetchWithTimeout(
      `https://api.crossref.org/works?${params.toString()}`,
      { headers: { Accept: "application/json", "User-Agent": `Falconet/0.1 (mailto:${contactEmail || "hello@falconet.dev"})` } },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return { ok: false, adapter: "crossref", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const items = data?.message?.items || [];
    const results = [];
    for (const w of items.slice(0, 4)) {
      const title = Array.isArray(w.title) ? w.title[0] : w.title || "Work";
      const authors = (w.author || []).slice(0, 4).map((a) => [a.given, a.family].filter(Boolean).join(" ")).filter(Boolean).join(", ");
      const yr = w.issued?.["date-parts"]?.[0]?.[0] || "";
      const journal = Array.isArray(w["container-title"]) ? w["container-title"][0] : "";
      const rawUrl = w.DOI ? `https://doi.org/${encodeSlashPath(w.DOI)}` : w.URL || "";
      const safe = sanitizePublicUrl(rawUrl);
      if (!safe.ok) continue;
      results.push({
        url: safe.url,
        host: safe.host || "doi.org",
        title: `${title} (${yr})`,
        published_at: yr ? `${yr}-01-01` : "",
        text: clipText(
          `Crossref DOI: ${w.DOI || "n/a"} | Title: ${title} | Authors: ${authors || "n/a"} | Journal/Publisher: ${journal || w.publisher || "n/a"} (${yr}) | Citations: ${w["is-referenced-by-count"] ?? 0} | Type: ${w.type || "n/a"}`,
          900
        ),
        origin: "structured",
        provider: "crossref",
        authority: 4.6,
      });
    }
    return { ok: true, adapter: "crossref", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "crossref", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

