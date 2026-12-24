/**
 * Live Smoke Verification Suite (`test/smoke_live.mjs`).
 *
 * Tests EVERY single one of the 20 structured adapters live, plus Keenable, Parallel,
 * OpenRouter System-1 Decisions (Gate 1 + Gate 2), full end-to-end `ask()` (cold + warm cache),
 * and the real stdio MCP server subprocess!
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadNodeEnv, resolveRuntimeKeys } from "../src/core/env.mjs";
import { ADAPTER_BY_SLUG } from "../src/adapters/index.mjs";
import { searchTruegroundL1 } from "../src/adapters/trueground_l1.mjs";
import { keenableSearch, keenableFetch } from "../src/search/keenable.mjs";
import { parallelSearch } from "../src/search/parallel.mjs";
import { ask, askBatch } from "../src/engine/pipeline.mjs";

await loadNodeEnv();
const keys = resolveRuntimeKeys();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ADAPTER_PROBES = [
  ["edgar", "Apple AAPL FY2025 revenue 10-K"],
  ["federal_register", "HIPAA right of access final rule"],
  ["treasury_fiscal", "current US national debt to the penny"],
  ["usaspending", "Lockheed Martin federal contracts"],
  ["courtlistener", "Chevron deference Loper Bright Supreme Court"],
  ["osv", "CVE-2021-44228 log4j vulnerability"],
  ["github", "anthropics/anthropic-sdk-typescript latest release"],
  ["package_registry", "latest npm package express version"],
  ["deps_dev", "npm package lodash dependencies"],
  ["huggingface", "huggingface meta-llama models"],
  ["openalex", "Attention Is All You Need Vaswani"],
  ["crossref", "Attention Is All You Need Vaswani"],
  ["arxiv", "arXiv 1706.03762 transformer paper"],
  ["pubmed", "semaglutide cardiovascular outcomes"],
  ["europepmc", "CRISPR Cas9 clinical trial"],
  ["clinicaltrials", "NCT04283461 Moderna vaccine"],
  ["openfda", "Ozempic semaglutide FDA drug label"],
  ["worldbank", "United States GDP growth 2024"],
  ["dbnomics", "Eurostat inflation HICP"],
  ["wikidata", "Anthropic company founded"],
  ["wikipedia", "Model Context Protocol"],
];

console.log("=== 1. Live Probe: All 20 Structured Adapters (Concurrent) ===");
const adapterResults = await Promise.all(
  ADAPTER_PROBES.map(async ([slug, query]) => {
    const def = ADAPTER_BY_SLUG.get(slug);
    const r = await def.run({
      query,
      contactEmail: keys.contactEmail,
      token: keys.githubToken,
      apiToken: keys.courtlistenerToken,
      timeoutMs: 6000,
    });
    return { slug, ok: r.ok, hits: (r.results || []).length, ms: r.elapsed_ms, err: r.error || "", sample: r.results?.[0]?.title || "" };
  })
);

let adaptersWithHits = 0;
for (const r of adapterResults) {
  if (r.hits > 0) adaptersWithHits++;
  const status = r.hits > 0 ? "PASS" : r.ok ? "EMPTY" : "WARN";
  console.log(`  [${status}] ${r.slug.padEnd(18)} hits=${String(r.hits).padEnd(2)} ${String(r.ms).padStart(4)}ms  ${r.sample.slice(0, 62)}${r.err ? ` (${r.err})` : ""}`);
}
console.log(`Structured adapters returning live hits: ${adaptersWithHits}/${ADAPTER_PROBES.length}\n`);

console.log("=== 2. Live Probe: Trueground L1, Keenable Search/Fetch & Parallel Turbo ===");
const [l1Probe, kSearch, kFetch, pSearch] = await Promise.all([
  searchTruegroundL1({ query: "OpenAI Operator vs Anthropic computer_20251124 tool version pricing", maxCards: 4 }),
  keenableSearch({ query: "Meta Muse Ember 1.1 API pricing", apiKey: keys.keenableKey, maxResults: 5 }),
  keenableFetch({ url: "https://dev.meta.ai/resources/blog/build-with-muse-ember-1-1", apiKey: keys.keenableKey, maxChars: 2000 }),
  parallelSearch({ queries: ["Meta Muse Ember 1.1 API pricing"], apiKey: keys.parallelKey, mode: "turbo", maxResults: 5 }),
]);
console.log(`  Trueground L1:   ok=${l1Probe.ok} hits=${l1Probe.results.length} ${l1Probe.elapsed_ms}ms leaves=[${(l1Probe.leaves || []).join(",")}]`);
console.log(`  Keenable search: ok=${kSearch.ok} hits=${kSearch.results.length} ${kSearch.elapsed_ms}ms keyless=${kSearch.keyless} cost=$${kSearch.cost_usd}${kSearch.error ? ` err=${kSearch.error}` : ""}`);
console.log(`  Keenable fetch:  ok=${kFetch.ok} chars=${(kFetch.text || "").length} ${kFetch.elapsed_ms}ms`);
console.log(`  Parallel turbo:  ok=${pSearch.ok} hits=${pSearch.results.length} ${pSearch.elapsed_ms}ms cost=$${pSearch.cost_usd}\n`);

console.log("=== 3. Live End-to-End ask() (Cold + Warm Cache) ===");
const q1 = "What was NVIDIA's (NVDA) FY2025 or most recent full-year SEC 10-K revenue and net income?";
const r1 = await ask({ question: q1, mode: "auto" });
console.log(`Q1 (EDGAR + web): wall=${r1.telemetry.total_ms}ms (fanout=${r1.telemetry.fanout_ms}ms, g1=${r1.telemetry.gate1_ms}ms [${r1.telemetry.gate1_model}], g2=${r1.telemetry.gate2_ms}ms [${r1.telemetry.gate2_model}], ember=${r1.telemetry.ember_ms}ms)`);
console.log(`  cost=$${r1.telemetry.total_cost_usd} | raw=${r1.telemetry.raw_sources} -> kept=${r1.telemetry.kept_sources} | adapters=[${r1.telemetry.adapters_used.join(",")}] | quotes=${r1.verified.verification.quotes_verified}/${r1.verified.verification.quotes_checked} | tok~${r1.telemetry.returned_tokens_est}`);
console.log(`  answer: ${r1.verified.direct_answer.slice(0, 260)}\n`);

const r1Warm = await ask({ question: q1, mode: "auto" });
console.log(`Q1 (Warm cache):  cache_hit=${r1Warm.telemetry.cache_hit} wall=${r1Warm.telemetry.total_ms}ms cost=$${r1Warm.telemetry.total_cost_usd}\n`);

const q2 = "What is the current US national debt according to US Treasury Fiscal Data, and what are the top reported FAERS adverse events or boxed warning for Ozempic?";
const r2 = await ask({ question: q2, mode: "auto" });
console.log(`Q2 (Multi-source): wall=${r2.telemetry.total_ms}ms | cost=$${r2.telemetry.total_cost_usd} | adapters=[${r2.telemetry.adapters_used.join(",")}] | kept=${r2.telemetry.kept_sources}/${r2.telemetry.raw_sources} | quotes=${r2.verified.verification.quotes_verified}/${r2.verified.verification.quotes_checked}`);
console.log(`  answer: ${r2.verified.direct_answer.slice(0, 260)}\n`);

console.log("=== 3b. Live Concurrent Batch askBatch() (2 sub-questions in 1 call) ===");
const rb = await askBatch({
  questions: [
    "Latest npm version of express",
    "What is CVE-2021-44228?",
  ],
  mode: "auto",
  bypassCache: true,
});
console.log(`Batch(2): wall=${rb.telemetry.total_ms}ms | cost=$${rb.telemetry.total_cost_usd} | tok~${rb.telemetry.returned_tokens_est} | quotes=${rb.telemetry.quotes_verified}/${rb.telemetry.quotes_checked} | adapters=[${rb.telemetry.adapters_used.join(",")}]\n`);

console.log("=== 4. Live Subprocess Stdio MCP Test ===");
await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [path.join(ROOT, "src", "mcp", "stdio.mjs")], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => {
    out += d.toString("utf8");
    const lines = out.trim().split("\n").filter(Boolean);
    if (lines.length >= 2) {
      const m1 = JSON.parse(lines[0]);
      const m2 = JSON.parse(lines[1]);
      console.log(`  MCP initialize: server=${m1.result.serverInfo.name} v${m1.result.serverInfo.version}`);
      console.log(`  MCP tools/list: ${m2.result.tools.map((t) => t.name).join(", ")}`);
      child.kill();
      resolve();
    }
  });
  child.on("error", reject);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  setTimeout(() => {
    child.kill();
    reject(new Error("MCP stdio timeout"));
  }, 5000);
});

console.log("\nALL SMOKE CHECKS COMPLETE.");
