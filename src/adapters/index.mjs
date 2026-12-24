/**
 * Unified Registry of 22 Zero-Key Structured & Dev-Community Adapters (+ optional CourtListener).
 *
 * Maps Decision Gate 1 lane picks + lightweight intra-lane precision triggers
 * so ONLY the exact matching primary APIs fire concurrently (never wasting latency).
 */
import { searchHackerNews, searchStackExchange } from "./community.mjs";
import { searchEdgar } from "./edgar.mjs";
import { searchCourtListener, searchFederalRegister, searchTreasuryFiscal, searchUsaSpending } from "./gov.mjs";
import { searchDepsDev, searchGitHub, searchHuggingFace, searchOsv, searchPackageRegistry } from "./tech.mjs";
import { searchArxiv, searchCrossref, searchEuropePmc, searchOpenAlex, searchPubMed } from "./scholarly.mjs";
import { searchClinicalTrials, searchOpenFda } from "./health.mjs";
import { searchDbnomics, searchWikidata, searchWikipedia, searchWorldBank } from "./macro_ref.mjs";

export const ADAPTER_CATALOG = [
  { slug: "edgar", lane: "sec_edgar", label: "SEC EDGAR (10-K/10-Q/8-K/XBRL)", zeroKey: true, run: searchEdgar },
  { slug: "federal_register", lane: "gov_legal", label: "Federal Register (US rules & notices)", zeroKey: true, run: searchFederalRegister },
  { slug: "treasury_fiscal", lane: "gov_legal", label: "US Treasury Fiscal Data (debt, rates, MTS)", zeroKey: true, run: searchTreasuryFiscal },
  { slug: "usaspending", lane: "gov_legal", label: "USAspending (federal contracts & grants)", zeroKey: true, run: searchUsaSpending },
  { slug: "courtlistener", lane: "gov_legal", label: "CourtListener (US court opinions)", zeroKey: false, optionalKey: "COURTLISTENER_API_TOKEN", run: searchCourtListener },
  { slug: "osv", lane: "tech_pkg", label: "OSV.dev (CVEs, GHSAs, package vulns)", zeroKey: true, run: searchOsv },
  { slug: "github", lane: "tech_pkg", label: "GitHub (repos, releases, issues)", zeroKey: true, optionalKey: "GITHUB_TOKEN", run: searchGitHub },
  { slug: "package_registry", lane: "tech_pkg", label: "npm / PyPI / crates.io package metadata", zeroKey: true, run: searchPackageRegistry },
  { slug: "deps_dev", lane: "tech_pkg", label: "deps.dev (OpenSSF dependencies & advisories)", zeroKey: true, run: searchDepsDev },
  { slug: "huggingface", lane: "tech_pkg", label: "Hugging Face Hub (models & datasets)", zeroKey: true, run: searchHuggingFace },
  { slug: "hackernews", lane: "tech_pkg", label: "Hacker News (Algolia stories & dev discussions)", zeroKey: true, run: searchHackerNews },
  { slug: "stackexchange", lane: "tech_pkg", label: "Stack Exchange / Stack Overflow (answered dev Q&A)", zeroKey: true, optionalKey: "STACKEXCHANGE_KEY", run: searchStackExchange },
  { slug: "openalex", lane: "scholarly", label: "OpenAlex (papers, citations, abstracts)", zeroKey: true, run: searchOpenAlex },
  { slug: "crossref", lane: "scholarly", label: "Crossref (DOIs, journals, citations)", zeroKey: true, run: searchCrossref },
  { slug: "arxiv", lane: "scholarly", label: "arXiv (CS/ML/Physics/Math preprints)", zeroKey: true, run: searchArxiv },
  { slug: "pubmed", lane: "scholarly", label: "NCBI PubMed (biomedical literature)", zeroKey: true, run: searchPubMed },
  { slug: "europepmc", lane: "scholarly", label: "Europe PMC (life-science abstracts & citations)", zeroKey: true, run: searchEuropePmc },
  { slug: "clinicaltrials", lane: "health_bio", label: "ClinicalTrials.gov (NCT studies & phases)", zeroKey: true, run: searchClinicalTrials },
  { slug: "openfda", lane: "health_bio", label: "OpenFDA (drug labels, recalls, FAERS)", zeroKey: true, run: searchOpenFda },
  { slug: "worldbank", lane: "macro_ref", label: "World Bank (country GDP, CPI, pop, labor)", zeroKey: true, run: searchWorldBank },
  { slug: "dbnomics", lane: "macro_ref", label: "DBnomics (IMF, OECD, Eurostat, ECB, Fed)", zeroKey: true, run: searchDbnomics },
  { slug: "wikidata", lane: "macro_ref", label: "Wikidata (structured entity facts)", zeroKey: true, run: searchWikidata },
  { slug: "wikipedia", lane: "macro_ref", label: "Wikipedia (reference intros)", zeroKey: true, run: searchWikipedia },
];

export const ADAPTER_BY_SLUG = new Map(ADAPTER_CATALOG.map((a) => [a.slug, a]));

/**
 * Given Decision Gate 1's winning lanes (and optional explicit slugs), pick the exact
 * high-precision adapters to execute concurrently (capped at 4 adapters per call).
 */
export function selectAdaptersForQuery(question, lanes = [], explicitSlugs = []) {
  const picked = new Set();
  for (const s of explicitSlugs || []) {
    if (ADAPTER_BY_SLUG.has(s)) picked.add(s);
  }
  if (picked.size > 0) return [...picked].slice(0, 5);

  const q = String(queryText(question));

  // Hard deterministic high-precision ID & community triggers (0ms, fire even if decision router skipped)
  if (/\b(?:CVE-\d{4}-\d{4,7}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|PYSEC-|RUSTSEC-)\b/i.test(q)) picked.add("osv");
  if (/\bNCT\d{8}\b/i.test(q)) picked.add("clinicaltrials");
  if (/\b\d{4}\.\d{4,5}(?:v\d+)?\b/.test(q) && /\barxiv|paper|preprint\b/i.test(q)) picked.add("arxiv");
  if (/\b(?:hacker\s*news|show\s+hn|ask\s+hn|hn\s+discussion)\b/i.test(q)) picked.add("hackernews");
  if (/\b(?:stack\s*overflow|stackexchange|stack\s+trace|typeerror|referenceerror|econnrefused|enoent|segfault)\b/i.test(q)) {
    picked.add("stackexchange");
  }

  for (const lane of lanes || []) {
    if (lane === "sec_edgar") {
      picked.add("edgar");
    } else if (lane === "gov_legal") {
      if (/\b(debt|treasury|deficit|surplus|receipts|outlays|interest\s+rate)\b/i.test(q)) picked.add("treasury_fiscal");
      if (/\b(contract|contracts|grant|grants|award|usaspending|federal\s+spending|dod\s+award)\b/i.test(q)) picked.add("usaspending");
      if (/\b(court|ruling|opinion|lawsuit|v\.|versus|circuit|supreme\s+court|injunction|case\s+law|docket)\b/i.test(q)) picked.add("courtlistener");
      if (
        /\b(federal\s+register|cfr|final\s+rule|proposed\s+rule|agency|regulation|rule|effective\s+date|hipaa|faa|fcc|ftc|epa|sec\s+rule|fdic|cms|hhs|osha)\b/i.test(q) ||
        picked.size === 0
      ) {
        picked.add("federal_register");
      }
    } else if (lane === "tech_pkg") {
      if (/\b(cve|ghsa|vulnerabilit|advisory|security\s+flaw|exploit|osv)\b/i.test(q)) picked.add("osv");
      if (/\b(hugging\s*face|huggingface|hf\b|weights|checkpoint|open-weight)\b/i.test(q)) picked.add("huggingface");
      if (/\b(npm|pypi|pip|crates?\.io|cargo|package|version|downloads|dependencies|deps\.dev|scorecard|@[a-z0-9-]+\/)\b/i.test(q)) {
        picked.add("package_registry");
        picked.add("deps_dev");
      }
      if (/\b(github|repo|repository|stars|release|changelog)\b/i.test(q) || /[a-z0-9_.-]+\/[a-z0-9_.-]+/.test(q)) {
        picked.add("github");
      }
      if (/\b(error|exception|workaround|how\s+to\s+fix|troubleshooting|stack\s*overflow|deprecated\s+warning)\b/i.test(q)) {
        picked.add("stackexchange");
      }
      if (/\b(postmortem|outage|developer\s+consensus|production\s+experience|hacker\s*news|show\s+hn|worth\s+using)\b/i.test(q)) {
        picked.add("hackernews");
      }
    } else if (lane === "scholarly") {
      if (/\b(arxiv|preprint|llm|transformer|neural|diffusion|machine\s+learning|cs\.|physics|math)\b/i.test(q)) picked.add("arxiv");
      if (/\b(doi|retract|crossref|journal\s+citation)\b/i.test(q)) picked.add("crossref");
      if (/\b(pubmed|clinical|biomedical|medical|disease|cancer|drug|therapy|patient|trial|protein|gene)\b/i.test(q)) {
        picked.add("pubmed");
        picked.add("europepmc");
      }
      picked.add("openalex");
    } else if (lane === "health_bio") {
      if (/\b(trial|nct\d|phase\s+[1234i]|enrollment|sponsor|study)\b/i.test(q)) picked.add("clinicaltrials");
      if (/\b(fda|label|recall|adverse|faers|drug|boxed\s+warning|indication|side\s+effect)\b/i.test(q) || !picked.has("clinicaltrials")) {
        picked.add("openfda");
      }
    } else if (lane === "macro_ref") {
      if (/\b(gdp|inflation|cpi|population|unemployment|life\s+expectancy|world\s+bank|fertility|economy)\b/i.test(q)) picked.add("worldbank");
      if (/\b(imf|oecd|eurostat|ecb|bis|macro|cpi|interest|gdp|dbnomics)\b/i.test(q)) picked.add("dbnomics");
      if (picked.size === 0 || /\b(who\s+is|what\s+is|founded|headquarters|capital|wikidata|wikipedia)\b/i.test(q)) {
        picked.add("wikidata");
        picked.add("wikipedia");
      }
    }
  }

  return [...picked].slice(0, 4);
}

function queryText(q) {
  return String(q || "").trim();
}

export async function runSelectedAdapters({
  query,
  slugs,
  keys = {},
  timeoutMs = 4200,
  fetchImpl = fetch,
}) {
  if (!Array.isArray(slugs) || slugs.length === 0) return { results: [], stats: [] };
  const runs = await Promise.all(
    slugs.map(async (slug) => {
      const def = ADAPTER_BY_SLUG.get(slug);
      if (!def) return { ok: false, adapter: slug, results: [], elapsed_ms: 0, error: "unknown_adapter" };
      return def.run({
        query,
        contactEmail: keys.contactEmail || "hello@falconet.dev",
        token: keys.githubToken || "",
        apiToken: keys.courtlistenerToken || "",
        stackexchangeKey: keys.stackexchangeKey || "",
        timeoutMs,
        fetchImpl,
      });
    })
  );

  const results = [];
  const stats = [];
  for (const r of runs) {
    stats.push({
      adapter: r.adapter,
      ok: Boolean(r.ok),
      hits: (r.results || []).length,
      elapsed_ms: r.elapsed_ms || 0,
      ...(r.error ? { error: r.error } : {}),
    });
    for (const item of r.results || []) results.push(item);
  }
  return { results, stats };
}
