/**
 * Macroeconomic & Reference Zero-Key Adapters:
 *   - `worldbank`: https://api.worldbank.org/v2 (GDP, inflation, population, unemployment, life expectancy, etc.)
 *   - `dbnomics`:  https://api.db.nomics.world/v22 (IMF, OECD, Eurostat, ECB, BIS, Fed, BLS series)
 *   - `wikidata`:  https://www.wikidata.org/w/api.php (structured entity properties & identifiers)
 *   - `wikipedia`: https://en.wikipedia.org/w/api.php (clean reference extracts)
 */
import { clipText, fetchWithTimeout } from "../core/utils.mjs";

const REF_UA = "Falconet/0.1 (+https://falconet.dev)";

const COUNTRY_ISO = [
  [/\b(united\s+states|u\.s\.a?\.|america|us\s+(?:gdp|inflation|population|unemployment|economy))\b/i, "USA", "United States"],
  [/\b(china|chinese)\b/i, "CHN", "China"],
  [/\b(india|indian)\b/i, "IND", "India"],
  [/\b(germany|german)\b/i, "DEU", "Germany"],
  [/\b(japan|japanese)\b/i, "JPN", "Japan"],
  [/\b(united\s+kingdom|u\.k\.|britain|british)\b/i, "GBR", "United Kingdom"],
  [/\b(france|french)\b/i, "FRA", "France"],
  [/\b(canada|canadian)\b/i, "CAN", "Canada"],
  [/\b(brazil|brazilian)\b/i, "BRA", "Brazil"],
  [/\b(australia|australian)\b/i, "AUS", "Australia"],
  [/\b(south\s+korea|korea)\b/i, "KOR", "South Korea"],
  [/\b(mexico|mexican)\b/i, "MEX", "Mexico"],
  [/\b(italy|italian)\b/i, "ITA", "Italy"],
  [/\b(spain|spanish)\b/i, "ESP", "Spain"],
  [/\b(european\s+union|euro\s*area|eurozone)\b/i, "EUU", "European Union"],
  [/\b(world|global)\b/i, "WLD", "World"],
];

const WB_INDICATORS = [
  [/\bgdp\s+per\s+capita\b/i, "NY.GDP.PCAP.CD", "GDP per capita (current US$)"],
  [/\bgdp\s+growth\b/i, "NY.GDP.MKTP.KD.ZG", "GDP growth (annual %)"],
  [/\bgdp\b/i, "NY.GDP.MKTP.CD", "GDP (current US$)"],
  [/\binflation|cpi\b/i, "FP.CPI.TOTL.ZG", "Inflation, consumer prices (annual %)"],
  [/\bpopulation\b/i, "SP.POP.TOTL", "Total population"],
  [/\bunemployment\b/i, "SL.UEM.TOTL.ZS", "Unemployment (% of total labor force)"],
  [/\blife\s+expectancy\b/i, "SP.DYN.LE00.IN", "Life expectancy at birth (years)"],
  [/\bfertility\b/i, "SP.DYN.TFRT.IN", "Fertility rate (births per woman)"],
  [/\binternet\s+users?\b/i, "IT.NET.USER.ZS", "Individuals using the Internet (% of population)"],
];

export async function searchWorldBank({ query, timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  const q = String(query || "");
  const countries = COUNTRY_ISO.filter(([re]) => re.test(q)).slice(0, 2);
  const indicators = WB_INDICATORS.filter(([re]) => re.test(q)).slice(0, 2);
  if (!indicators.length) return { ok: true, adapter: "worldbank", results: [], elapsed_ms: 0 };
  const targetCountries = countries.length ? countries : [[null, "WLD", "World"]];

  const results = [];
  await Promise.allSettled(
    indicators.flatMap(([, code, label]) =>
      targetCountries.map(async ([, iso, cname]) => {
        const resp = await fetchWithTimeout(
          `https://api.worldbank.org/v2/country/${iso}/indicator/${code}?format=json&mrv=6`,
          { headers: { Accept: "application/json", "User-Agent": REF_UA } },
          timeoutMs,
          fetchImpl
        );
        if (!resp.ok) return;
        const json = await resp.json();
        const rows = (Array.isArray(json) && Array.isArray(json[1]) ? json[1] : []).filter((r) => r.value !== null && r.value !== undefined);
        if (!rows.length) return;
        const series = rows
          .slice(0, 5)
          .map((r) => {
            const v = Number(r.value);
            const fmt = Math.abs(v) >= 1e9 ? `${(v / 1e9).toFixed(2)}B (${v.toLocaleString("en-US", { maximumFractionDigits: 2 })})` : v.toLocaleString("en-US", { maximumFractionDigits: 2 });
            return `${r.date}: ${fmt}`;
          })
          .join(" | ");
        results.push({
          url: `https://data.worldbank.org/indicator/${code}?locations=${iso}`,
          host: "data.worldbank.org",
          title: `World Bank ${label} - ${cname}`,
          published_at: `${rows[0].date}-01-01`,
          text: `World Bank official series ${code} (${label}) for ${cname}: ${series}`,
          origin: "structured",
          provider: "worldbank",
          authority: 4.8,
        });
      })
    )
  );

  return { ok: true, adapter: "worldbank", results, elapsed_ms: Math.round(performance.now() - t0) };
}

export async function searchDbnomics({ query, timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const cleanQ = String(query || "")
      .replace(/\b(what|is|are|was|the|latest|current|dbnomics|stats|statistics|data|series)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    if (!cleanQ) return { ok: true, adapter: "dbnomics", results: [], elapsed_ms: 0 };

    const resp = await fetchWithTimeout(
      `https://api.db.nomics.world/v22/search?q=${encodeURIComponent(cleanQ)}&limit=3`,
      { headers: { Accept: "application/json", "User-Agent": REF_UA } },
      timeoutMs,
      fetchImpl
    );
    if (!resp.ok) {
      return { ok: false, adapter: "dbnomics", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    const docs = data?.results?.docs || [];
    const results = [];
    for (const d of docs.slice(0, 3)) {
      const prov = d.provider_code || "";
      const ds = d.code || "";
      if (!prov || !ds) continue;
      results.push({
        url: `https://db.nomics.world/${encodeURIComponent(prov)}/${encodeURIComponent(ds)}`,
        host: "db.nomics.world",
        title: `DBnomics ${prov}/${ds}: ${d.name || ""}`,
        published_at: String(d.indexed_at || "").slice(0, 10),
        text: clipText(
          `DBnomics dataset: ${prov}/${ds} (${d.provider_name || prov}) | Name: ${d.name || ""} | Series count: ${d.nb_series ?? "n/a"} | Description: ${d.description || ""}`,
          900
        ),
        origin: "structured",
        provider: "dbnomics",
        authority: 4.5,
      });
    }
    return { ok: true, adapter: "dbnomics", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "dbnomics", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchWikidata({ query, timeoutMs = 4000, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const cleanQ = String(query || "")
      .replace(/\b(what|who|when|where|is|was|are|were|the|of|in|for|did|does|founded|population|capital|ceo|headquarters|company|corporation|organization|inc|llc|ltd|city|country)\b/gi, " ")
      .replace(/[?!.,;:"()]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    if (!cleanQ) return { ok: true, adapter: "wikidata", results: [], elapsed_ms: 0 };

    const lookup = async (term) => {
      const sResp = await fetchWithTimeout(
        `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(term)}&language=en&limit=3&format=json`,
        { headers: { Accept: "application/json", "User-Agent": REF_UA } },
        timeoutMs,
        fetchImpl
      );
      if (!sResp.ok) return [];
      const sData = await sResp.json();
      return (sData?.search || []).slice(0, 2);
    };

    let hits = await lookup(cleanQ);
    if (!hits.length && cleanQ.includes(" ")) {
      hits = await lookup(cleanQ.split(" ").slice(0, 2).join(" "));
    }
    if (!hits.length) return { ok: true, adapter: "wikidata", results: [], elapsed_ms: Math.round(performance.now() - t0) };

    const ids = hits.map((h) => h.id).join("|");
    const eResp = await fetchWithTimeout(
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${ids}&props=labels|descriptions|claims&languages=en&format=json`,
      { headers: { Accept: "application/json", "User-Agent": REF_UA } },
      timeoutMs,
      fetchImpl
    );
    const entities = eResp.ok ? (await eResp.json())?.entities || {} : {};
    const results = hits.map((h) => {
      const ent = entities[h.id] || {};
      const claims = ent.claims || {};
      const extractProp = (prop) => {
        const dv = claims?.[prop]?.[0]?.mainsnak?.datavalue?.value;
        if (!dv) return "";
        if (typeof dv === "string") return dv;
        if (dv.amount) return String(dv.amount).replace(/^\+/, "");
        if (dv.time) return String(dv.time).replace(/^\+/, "").slice(0, 10);
        if (dv.id) return dv.id;
        return "";
      };
      const facts = [
        extractProp("P571") ? `Inception: ${extractProp("P571")}` : "",
        extractProp("P1082") ? `Population: ${extractProp("P1082")}` : "",
        extractProp("P856") ? `Official site: ${extractProp("P856")}` : "",
        extractProp("P2046") ? `Area: ${extractProp("P2046")}` : "",
        extractProp("P249") ? `Ticker: ${extractProp("P249")}` : "",
      ].filter(Boolean);
      return {
        url: `https://www.wikidata.org/wiki/${h.id}`,
        host: "wikidata.org",
        title: `Wikidata ${h.id}: ${h.label || ""}`,
        published_at: "",
        text: clipText(`Wikidata ${h.id} (${h.label || ""}): ${h.description || ""}${facts.length ? " | " + facts.join(" | ") : ""}`, 800),
        origin: "structured",
        provider: "wikidata",
        authority: 4.1,
      };
    });
    return { ok: true, adapter: "wikidata", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "wikidata", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchWikipedia({ query, timeoutMs = 3500, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const sResp = await fetchWithTimeout(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(String(query || "").slice(0, 160))}&srlimit=2&format=json`,
      { headers: { Accept: "application/json", "User-Agent": REF_UA } },
      timeoutMs,
      fetchImpl
    );
    if (!sResp.ok) return { ok: false, adapter: "wikipedia", results: [], elapsed_ms: Math.round(performance.now() - t0), error: `HTTP ${sResp.status}` };
    const sData = await sResp.json();
    const hits = (sData?.query?.search || []).slice(0, 2);
    if (!hits.length) return { ok: true, adapter: "wikipedia", results: [], elapsed_ms: Math.round(performance.now() - t0) };

    const titles = hits.map((h) => h.title).join("|");
    const exResp = await fetchWithTimeout(
      `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&titles=${encodeURIComponent(titles)}&format=json`,
      { headers: { Accept: "application/json", "User-Agent": REF_UA } },
      timeoutMs,
      fetchImpl
    );
    const pages = exResp.ok ? Object.values((await exResp.json())?.query?.pages || {}) : [];
    const results = pages
      .filter((p) => p.title && p.extract)
      .map((p) => ({
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, "_"))}`,
        host: "en.wikipedia.org",
        title: `Wikipedia: ${p.title}`,
        published_at: "",
        text: clipText(p.extract, 1100),
        origin: "structured",
        provider: "wikipedia",
        authority: 3.6,
      }));
    return { ok: true, adapter: "wikipedia", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "wikipedia", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}
