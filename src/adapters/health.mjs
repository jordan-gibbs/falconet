/**
 * Clinical & Drug Regulatory Zero-Key Adapters:
 *   - `clinicaltrials`: https://clinicaltrials.gov/api/v2/studies (NCT lookup + trial search)
 *   - `openfda`:        https://api.fda.gov/drug/{label,enforcement,event}.json (FDA labels, recalls, FAERS counts)
 */
import { clipText, fetchWithTimeout } from "../core/utils.mjs";

const HEALTH_UA = "Falconet/0.1 (+https://falconet.dev)";

function formatStudy(study) {
  const p = study?.protocolSection || {};
  const id = p.identificationModule || {};
  const st = p.statusModule || {};
  const des = p.designModule || {};
  const sp = p.sponsorCollaboratorsModule || {};
  const cond = (p.conditionsModule?.conditions || []).join(", ");
  const arms = (p.armsInterventionsModule?.interventions || []).slice(0, 4).map((i) => i.name).join(", ");
  const nct = id.nctId || "";
  if (!nct) return null;
  return {
    url: `https://clinicaltrials.gov/study/${nct}`,
    host: "clinicaltrials.gov",
    title: `${nct}: ${id.briefTitle || id.officialTitle || "Clinical Study"}`,
    published_at: String(st.lastUpdatePostDateStruct?.date || st.startDateStruct?.date || "").slice(0, 10),
    text: clipText(
      `NCT ID: ${nct} | Status: ${st.overallStatus || "n/a"} | Phase: ${(des.phases || []).join(", ") || "n/a"} | Enrollment: ${des.enrollmentInfo?.count ?? "n/a"} (${des.enrollmentInfo?.type || ""}) | Sponsor: ${sp.leadSponsor?.name || "n/a"} | Conditions: ${cond || "n/a"} | Interventions: ${arms || "n/a"} | Start: ${st.startDateStruct?.date || "n/a"} | Primary Completion: ${st.primaryCompletionDateStruct?.date || "n/a"} | Summary: ${p.descriptionModule?.briefSummary || ""}`,
      1250
    ),
    origin: "structured",
    provider: "clinicaltrials",
    authority: 4.9,
  };
}

export async function searchClinicalTrials({ query, timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  try {
    const q = String(query || "");
    const nctMatch = q.match(/\b(NCT\d{8})\b/i);
    let results = [];
    if (nctMatch) {
      const nct = nctMatch[1].toUpperCase();
      const resp = await fetchWithTimeout(
        `https://clinicaltrials.gov/api/v2/studies/${nct}`,
        { headers: { Accept: "application/json", "User-Agent": HEALTH_UA } },
        timeoutMs,
        fetchImpl
      );
      if (resp.ok) {
        const formatted = formatStudy(await resp.json());
        if (formatted) results.push(formatted);
      }
    } else {
      const params = new URLSearchParams({
        "query.term": q.slice(0, 180),
        pageSize: "4",
      });
      const resp = await fetchWithTimeout(
        `https://clinicaltrials.gov/api/v2/studies?${params.toString()}`,
        { headers: { Accept: "application/json", "User-Agent": HEALTH_UA } },
        timeoutMs,
        fetchImpl
      );
      if (resp.ok) {
        const data = await resp.json();
        results = (data?.studies || []).map(formatStudy).filter(Boolean);
      }
    }
    return { ok: true, adapter: "clinicaltrials", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "clinicaltrials", results: [], elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}

export async function searchOpenFda({ query, timeoutMs = 4500, fetchImpl = fetch }) {
  const t0 = performance.now();
  const q = String(query || "");
  const cleanTerms = q
    .replace(/\b(fda|openfda|drug|label|labels|recall|recalls|adverse|event|events|faers|side|effects?|boxed|warning|approved|indications?|for|of|the|what|is|are|has|been)\b/gi, " ")
    .replace(/[^a-zA-Z0-9 -]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanTerms) return { ok: true, adapter: "openfda", results: [], elapsed_ms: 0 };

  const primaryToken = cleanTerms.split(" ")[0];
  const wantsRecall = /\brecall|enforcement\b/i.test(q);
  const wantsFaers = /\b(adverse|faers|side\s+effects?|reactions?)\b/i.test(q);
  const results = [];

  try {
    const calls = [];
    if (wantsRecall) {
      calls.push(
        (async () => {
          const url = `https://api.fda.gov/drug/enforcement.json?search=${encodeURIComponent(cleanTerms)}&limit=3`;
          const resp = await fetchWithTimeout(url, { headers: { "User-Agent": HEALTH_UA } }, timeoutMs, fetchImpl);
          if (!resp.ok) return;
          const data = await resp.json();
          for (const r of (data?.results || []).slice(0, 3)) {
            results.push({
              url: "https://open.fda.gov/apis/drug/enforcement/",
              host: "open.fda.gov",
              title: `FDA Drug Recall ${r.recall_number || ""}: ${r.recalling_firm || ""}`,
              published_at: r.report_date ? `${r.report_date.slice(0, 4)}-${r.report_date.slice(4, 6)}-${r.report_date.slice(6, 8)}` : "",
              text: clipText(
                `Recall ${r.recall_number || ""} | Firm: ${r.recalling_firm || ""} | Status: ${r.status || ""} | Classification: ${r.classification || ""} | Reason: ${r.reason_for_recall || ""} | Product: ${r.product_description || ""}`,
                1000
              ),
              origin: "structured",
              provider: "openfda",
              authority: 4.9,
            });
          }
        })()
      );
    }

    if (wantsFaers) {
      calls.push(
        (async () => {
          const url = `https://api.fda.gov/drug/event.json?search=patient.drug.medicinalproduct:${encodeURIComponent(`"${primaryToken}"`)}&count=patient.reaction.reactionmeddrapt.exact&limit=10`;
          const resp = await fetchWithTimeout(url, { headers: { "User-Agent": HEALTH_UA } }, timeoutMs, fetchImpl);
          if (!resp.ok) return;
          const data = await resp.json();
          const top = (data?.results || []).slice(0, 10).map((x) => `${x.term}: ${x.count.toLocaleString("en-US")}`);
          if (top.length) {
            results.push({
              url: "https://open.fda.gov/apis/drug/event/",
              host: "open.fda.gov",
              title: `OpenFDA FAERS Top Reported Adverse Reactions for ${primaryToken}`,
              published_at: "",
              text: `OpenFDA FAERS top reported adverse event terms for "${primaryToken}" (counts are raw voluntary reports, not incidence rates): ${top.join(" | ")}`,
              origin: "structured",
              provider: "openfda",
              authority: 4.8,
            });
          }
        })()
      );
    }

    // Always pull FDA drug label when not strictly recall-only
    calls.push(
      (async () => {
        const searchExpr = `(openfda.brand_name:${JSON.stringify(primaryToken)}+OR+openfda.generic_name:${JSON.stringify(primaryToken)})`;
        const url = `https://api.fda.gov/drug/label.json?search=${searchExpr}&limit=2`;
        const resp = await fetchWithTimeout(url, { headers: { "User-Agent": HEALTH_UA } }, timeoutMs, fetchImpl);
        if (!resp.ok) return;
        const data = await resp.json();
        for (const lbl of (data?.results || []).slice(0, 2)) {
          const brand = (lbl.openfda?.brand_name || []).join(", ");
          const generic = (lbl.openfda?.generic_name || []).join(", ");
          const mfr = (lbl.openfda?.manufacturer_name || []).join(", ");
          const ind = Array.isArray(lbl.indications_and_usage) ? lbl.indications_and_usage[0] : "";
          const box = Array.isArray(lbl.boxed_warning) ? lbl.boxed_warning[0] : "";
          const setId = lbl.set_id || "";
          const urlLabel = setId ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${setId}` : "https://open.fda.gov/apis/drug/label/";
          results.push({
            url: urlLabel,
            host: setId ? "dailymed.nlm.nih.gov" : "open.fda.gov",
            title: `FDA Drug Label: ${brand || generic || primaryToken}`,
            published_at: lbl.effective_time ? `${lbl.effective_time.slice(0, 4)}-${lbl.effective_time.slice(4, 6)}-${lbl.effective_time.slice(6, 8)}` : "",
            text: clipText(
              `Brand: ${brand || "n/a"} | Generic: ${generic || "n/a"} | Manufacturer: ${mfr || "n/a"} | Effective: ${lbl.effective_time || "n/a"} | Boxed Warning: ${box ? clipText(box, 320) : "none"} | Indications: ${clipText(ind, 480)}`,
              1250
            ),
            origin: "structured",
            provider: "openfda",
            authority: 4.9,
          });
        }
      })()
    );

    await Promise.allSettled(calls);
    return { ok: true, adapter: "openfda", results, elapsed_ms: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, adapter: "openfda", results, elapsed_ms: Math.round(performance.now() - t0), error: String(err?.message || err) };
  }
}
