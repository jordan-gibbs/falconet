#!/usr/bin/env node
/**
 * Public Multi-Hop & Factual Benchmark Dataset Fetcher (`bench/fetch_public_benches.mjs`).
 *
 * Fetches deterministic, stratified samples directly from the live Hugging Face
 * Datasets Server API (zero npm dependencies, pure Node >= 20 built-ins):
 *   1. `bench/datasets/frames-30.jsonl`   <- `google/frames-benchmark` (default/test)
 *   2. `bench/datasets/simpleqa-30.jsonl` <- `google/simpleqa-verified` (fallback: `basicv8vc/SimpleQA`)
 *   3. `bench/datasets/multihop-20.jsonl` <- `google/deepsearchqa` (fallback: `hotpotqa/hotpot_qa`)
 *
 * Normalized JSONL schema for every row:
 *   { id, benchmark, question, gold_answer, category, hops_hint, source_refs, answer_type, source_dataset, source_row_idx }
 *
 * Usage:
 *   node bench/fetch_public_benches.mjs
 *   node bench/fetch_public_benches.mjs --only frames --seed 20261224
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "bench", "datasets");
const HF_ROWS_BASE = "https://datasets-server.huggingface.co/rows";
const USER_AGENT = "LightspeedAnswersBench/1.0 (+https://falconet.dev)";

function flagVal(name, fallback = "") {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] !== undefined ? String(process.argv[idx + 1]) : fallback;
}

const SEED = Number(flagVal("--seed", "20261224")) || 20261224;
const ONLY = flagVal("--only", "").toLowerCase();
const FULL = process.argv.includes("--full");
const COUNT_OVERRIDE = Math.max(0, Number(flagVal("--count", "0")) || 0);

/**
 * Deterministic PRNG (Mulberry32) so stratified sampling is 100% reproducible.
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(items, seed) {
  const arr = [...items];
  const rng = mulberry32(seed);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Clean whitespace and strip any U+2014 em dashes so generated JSONL stays strictly ASCII-dash safe.
 */
function sanitizeText(val) {
  return String(val ?? "")
    .replace(/\u2014/g, " - ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .trim();
}

function extractUrls(raw) {
  const text = Array.isArray(raw) ? raw.join(" ") : String(raw || "");
  const matches = text.match(/https?:\/\/[^\s'",)\]]+/g) || [];
  const seen = new Set();
  const out = [];
  for (const m of matches) {
    const clean = m.replace(/[.,;]+$/, "");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

async function fetchHfRowsPage(dataset, config, split, offset, length = 100, retries = 4) {
  const url =
    `${HF_ROWS_BASE}?dataset=${encodeURIComponent(dataset)}` +
    `&config=${encodeURIComponent(config)}` +
    `&split=${encodeURIComponent(split)}` +
    `&offset=${offset}&length=${length}`;

  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      });
      if (resp.status === 429 || resp.status >= 500) {
        const waitMs = 600 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, waitMs));
        lastErr = new Error(`HTTP ${resp.status} for ${dataset} offset=${offset}`);
        continue;
      }
      if (!resp.ok) {
        const body = await resp.text().catch(() => "");
        throw new Error(`HTTP ${resp.status} for ${dataset}: ${body.slice(0, 180)}`);
      }
      const data = await resp.json();
      return {
        total: Number(data?.num_rows_total || 0),
        rows: Array.isArray(data?.rows) ? data.rows : [],
      };
    } catch (err) {
      lastErr = err;
      const waitMs = 500 * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr || new Error(`Failed to fetch ${dataset} offset=${offset}`);
}

/**
 * Fetch evenly strided pages of 100 rows across the entire split so sampling spans
 * the full dataset rather than just the opening slice.
 */
async function fetchStridedPool(dataset, config, split, pageCount = 6) {
  const first = await fetchHfRowsPage(dataset, config, split, 0, 100);
  const total = first.total || first.rows.length;
  const collected = [...first.rows];

  if (total > 100 && pageCount > 1) {
    const maxOffset = Math.max(0, total - 100);
    const offsets = [];
    for (let i = 1; i < pageCount; i++) {
      const off = Math.min(maxOffset, Math.round((i * maxOffset) / (pageCount - 1)));
      if (off >= 100 && !offsets.includes(off)) offsets.push(off);
    }
    for (const off of offsets) {
      const page = await fetchHfRowsPage(dataset, config, split, off, 100);
      collected.push(...page.rows);
    }
  }

  // Deduplicate by row_idx in case pages overlap on smaller splits
  const seen = new Set();
  const deduped = [];
  for (const r of collected) {
    if (seen.has(r.row_idx)) continue;
    seen.add(r.row_idx);
    deduped.push(r);
  }
  return { total, rows: deduped };
}

/**
 * Deterministic round-robin stratified selector across bucket keys.
 */
function stratifiedPick(items, targetCount, keyFn, seed) {
  const buckets = new Map();
  for (const item of items) {
    const k = String(keyFn(item) || "Other");
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(item);
  }
  const bucketKeys = [...buckets.keys()].sort();
  for (const k of bucketKeys) {
    buckets.set(k, seededShuffle(buckets.get(k), seed + k.length * 997 + bucketKeys.indexOf(k) * 131));
  }

  const picked = [];
  const cursors = new Map(bucketKeys.map((k) => [k, 0]));
  while (picked.length < targetCount) {
    let addedInRound = false;
    for (const k of bucketKeys) {
      if (picked.length >= targetCount) break;
      const list = buckets.get(k);
      const idx = cursors.get(k);
      if (idx < list.length) {
        picked.push(list[idx]);
        cursors.set(k, idx + 1);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
  }
  return picked;
}

function normalizeFramesBucket(rawTypes) {
  const s = String(rawTypes || "").toLowerCase();
  // Prioritize rarer reasoning types first so all 5 FRAMES dimensions are richly represented
  if (s.includes("post")) return "Post-processing";
  if (s.includes("tabular")) return "Tabular reasoning";
  if (s.includes("temporal")) return "Temporal reasoning";
  if (s.includes("numerical")) return "Numerical reasoning";
  if (s.includes("multiple")) return "Multiple constraints";
  return sanitizeText(rawTypes) || "Multi-hop";
}

async function fetchAllPages(dataset, config, split) {
  const first = await fetchHfRowsPage(dataset, config, split, 0, 100);
  const total = first.total || first.rows.length;
  const collected = [...first.rows];
  for (let off = 100; off < total; off += 100) {
    const page = await fetchHfRowsPage(dataset, config, split, off, 100);
    collected.push(...page.rows);
  }
  const seen = new Set();
  const deduped = [];
  for (const r of collected) {
    if (seen.has(r.row_idx)) continue;
    seen.add(r.row_idx);
    deduped.push(r);
  }
  return { total, rows: deduped };
}

async function buildFramesDataset() {
  const dataset = "google/frames-benchmark";
  const targetCount = FULL ? 0 : (COUNT_OVERRIDE || 30);
  const { total, rows } = FULL || targetCount > 60
    ? await fetchAllPages(dataset, "default", "test")
    : await fetchStridedPool(dataset, "default", "test", 7);

  const candidates = [];
  for (const entry of rows) {
    const row = entry.row || {};
    const question = sanitizeText(row.Prompt);
    const gold = sanitizeText(row.Answer);
    if (!question || !gold || question.length < 20) continue;

    const refParts = [];
    for (let k = 1; k <= 10; k++) {
      if (row[`wikipedia_link_${k}`]) refParts.push(String(row[`wikipedia_link_${k}`]));
    }
    if (row["wikipedia_link_11+"]) refParts.push(String(row["wikipedia_link_11+"]));
    if (row.wiki_links) refParts.push(String(row.wiki_links));
    const refs = extractUrls(refParts);

    const primaryBucket = normalizeFramesBucket(row.reasoning_types);
    const rawCategory = sanitizeText(row.reasoning_types) || primaryBucket;
    candidates.push({
      row_idx: entry.row_idx,
      bucket: primaryBucket,
      question,
      gold_answer: gold,
      category: rawCategory,
      hops_hint: Math.max(2, refs.length || 2),
      source_refs: refs,
      answer_type: "Short Answer",
      source_dataset: dataset,
    });
  }

  // Stratify across all 5 reasoning buckets AND hop complexity (2-3 hops vs 4+ hops)
  const picked = FULL
    ? candidates
    : stratifiedPick(
        candidates,
        targetCount,
        (c) => `${c.bucket}::${c.hops_hint >= 4 ? "deep" : "mid"}`,
        SEED + 101
      );

  picked.sort((a, b) => a.row_idx - b.row_idx);
  const padWidth = picked.length >= 100 ? 3 : 2;
  const normalized = picked.map((c, idx) => ({
    id: `FRAMES-${String(idx + 1).padStart(padWidth, "0")}`,
    benchmark: "frames",
    question: c.question,
    gold_answer: c.gold_answer,
    category: c.bucket,
    hops_hint: c.hops_hint,
    source_refs: c.source_refs,
    reasoning_types: c.category,
    answer_type: c.answer_type,
    source_dataset: c.source_dataset,
    source_row_idx: c.row_idx,
  }));

  const outFile = FULL ? "frames-full.jsonl" : `frames-${normalized.length}.jsonl`;
  return { file: outFile, dataset, total, rows: normalized };
}

function parseSimpleQaMetadata(metaStr) {
  const s = String(metaStr || "");
  const topicMatch = s.match(/'topic'\s*:\s*'([^']+)'/);
  const typeMatch = s.match(/'answer_type'\s*:\s*'([^']+)'/);
  return {
    topic: topicMatch ? topicMatch[1] : "General",
    answerType: typeMatch ? typeMatch[1] : "Short Answer",
    urls: extractUrls(s),
  };
}

async function buildSimpleQaDataset() {
  let dataset = "google/simpleqa-verified";
  let total = 0;
  let candidates = [];
  const targetCount = FULL ? 0 : (COUNT_OVERRIDE || 30);

  try {
    const pool = FULL || targetCount > 60
      ? await fetchAllPages(dataset, "simpleqa_verified", "eval")
      : await fetchStridedPool(dataset, "simpleqa_verified", "eval", 6);
    total = pool.total;
    for (const entry of pool.rows) {
      const row = entry.row || {};
      const question = sanitizeText(row.problem);
      const gold = sanitizeText(row.answer);
      if (!question || !gold || question.length < 12) continue;
      const refs = extractUrls(row.urls);
      candidates.push({
        row_idx: entry.row_idx,
        original_index: row.original_index ?? entry.row_idx,
        question,
        gold_answer: gold,
        category: sanitizeText(row.topic) || "Other",
        hops_hint: row.multi_step ? 2 : 1,
        source_refs: refs,
        answer_type: sanitizeText(row.answer_type) || "Short Answer",
        source_dataset: dataset,
      });
    }
  } catch (err) {
    console.warn(`[warn] ${dataset} unavailable (${err.message}); falling back to basicv8vc/SimpleQA`);
    dataset = "basicv8vc/SimpleQA";
    const pool = await fetchStridedPool(dataset, "default", "test", 6);
    total = pool.total;
    for (const entry of pool.rows) {
      const row = entry.row || {};
      const question = sanitizeText(row.problem);
      const gold = sanitizeText(row.answer);
      if (!question || !gold || question.length < 12) continue;
      const meta = parseSimpleQaMetadata(row.metadata);
      candidates.push({
        row_idx: entry.row_idx,
        original_index: entry.row_idx,
        question,
        gold_answer: gold,
        category: sanitizeText(meta.topic) || "Other",
        hops_hint: 1,
        source_refs: meta.urls,
        answer_type: sanitizeText(meta.answerType) || "Short Answer",
        source_dataset: dataset,
      });
    }
  }

  const picked = FULL ? candidates : stratifiedPick(candidates, targetCount, (c) => c.category, SEED + 202);
  picked.sort((a, b) => a.row_idx - b.row_idx);

  const padWidth = picked.length >= 100 ? 3 : 2;
  const normalized = picked.map((c, idx) => ({
    id: `SIMPLEQA-${String(idx + 1).padStart(padWidth, "0")}`,
    benchmark: "simpleqa",
    question: c.question,
    gold_answer: c.gold_answer,
    category: c.category,
    hops_hint: c.hops_hint,
    source_refs: c.source_refs,
    answer_type: c.answer_type,
    source_dataset: c.source_dataset,
    source_row_idx: c.row_idx,
  }));

  const outFile = FULL ? "simpleqa-full.jsonl" : `simpleqa-${normalized.length}.jsonl`;
  return { file: outFile, dataset, total, rows: normalized };
}

async function buildMultihopDataset() {
  let dataset = "google/deepsearchqa";
  let benchmarkName = "deepsearchqa";
  let total = 0;
  let candidates = [];

  try {
    const pool = await fetchStridedPool(dataset, "deepsearchqa", "eval", 6);
    total = pool.total;
    for (const entry of pool.rows) {
      const row = entry.row || {};
      const question = sanitizeText(row.problem);
      const gold = sanitizeText(row.answer);
      if (!question || !gold || question.length < 25) continue;
      // Keep answers crisp and unambiguously gradable (exclude unusually huge essays)
      if (gold.length > 260) continue;
      const ansType = sanitizeText(row.answer_type) || "Single Answer";
      candidates.push({
        row_idx: entry.row_idx,
        question,
        gold_answer: gold,
        category: sanitizeText(row.problem_category) || "Other",
        hops_hint: ansType === "Set Answer" ? 4 : 3,
        source_refs: [],
        answer_type: ansType,
        source_dataset: dataset,
      });
    }
  } catch (err) {
    console.warn(`[warn] ${dataset} unavailable (${err.message}); falling back to hotpotqa/hotpot_qa`);
    dataset = "hotpotqa/hotpot_qa";
    benchmarkName = "hotpotqa";
    const pool = await fetchStridedPool(dataset, "distractor", "validation", 6);
    total = pool.total;
    for (const entry of pool.rows) {
      const row = entry.row || {};
      if (row.level && String(row.level).toLowerCase() !== "hard") continue;
      const question = sanitizeText(row.question);
      const gold = sanitizeText(row.answer);
      if (!question || !gold) continue;
      const titles = Array.isArray(row.supporting_facts?.title) ? [...new Set(row.supporting_facts.title)] : [];
      candidates.push({
        row_idx: entry.row_idx,
        question,
        gold_answer: gold,
        category: sanitizeText(row.type) || "bridge",
        hops_hint: Math.max(2, titles.length || 2),
        source_refs: titles.map((t) => `https://en.wikipedia.org/wiki/${encodeURIComponent(String(t).replace(/ /g, "_"))}`),
        answer_type: "Single Answer",
        source_dataset: dataset,
      });
    }
  }

  let picked;
  if (benchmarkName === "deepsearchqa") {
    // Balance 12 Single Answer + 8 Set Answer stratified across distinct domains
    const singles = candidates.filter((c) => c.answer_type === "Single Answer");
    const sets = candidates.filter((c) => c.answer_type !== "Single Answer");
    const pickSingles = stratifiedPick(singles, 12, (c) => c.category, SEED + 303);
    const pickSets = stratifiedPick(sets, 8, (c) => c.category, SEED + 404);
    picked = [...pickSingles, ...pickSets];
    if (picked.length < 20) {
      const used = new Set(picked.map((x) => x.row_idx));
      const rest = stratifiedPick(
        candidates.filter((c) => !used.has(c.row_idx)),
        20 - picked.length,
        (c) => c.category,
        SEED + 505
      );
      picked.push(...rest);
    }
  } else {
    picked = stratifiedPick(candidates, 20, (c) => c.category, SEED + 303);
  }

  picked.sort((a, b) => a.row_idx - b.row_idx);
  const idPrefix = benchmarkName === "deepsearchqa" ? "DEEPSEARCH" : "HOTPOT";
  const normalized = picked.map((c, idx) => ({
    id: `${idPrefix}-${String(idx + 1).padStart(2, "0")}`,
    benchmark: benchmarkName,
    question: c.question,
    gold_answer: c.gold_answer,
    category: c.category,
    hops_hint: c.hops_hint,
    source_refs: c.source_refs,
    answer_type: c.answer_type,
    source_dataset: c.source_dataset,
    source_row_idx: c.row_idx,
  }));

  return { file: "multihop-20.jsonl", dataset, total, rows: normalized };
}

function writeAndVerifyJsonl(filePath, rows) {
  const lines = rows.map((r) => JSON.stringify(r));
  const content = lines.join("\n") + "\n";
  if (content.includes("\u2014")) {
    throw new Error(`Em dash detected in output for ${filePath}`);
  }
  fs.writeFileSync(filePath, content, "utf8");

  // Read back and verify every row parses cleanly with required fields
  const parsed = fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  for (const row of parsed) {
    for (const key of ["id", "benchmark", "question", "gold_answer", "category", "hops_hint", "source_refs"]) {
      if (row[key] === undefined || row[key] === null) {
        throw new Error(`Missing required field '${key}' in ${filePath} row ${row.id}`);
      }
    }
    if (!String(row.question).trim() || !String(row.gold_answer).trim()) {
      throw new Error(`Empty question or gold_answer in ${filePath} row ${row.id}`);
    }
  }
  return parsed;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tasks = [];
  if (!ONLY || ONLY === "frames") tasks.push(["frames", buildFramesDataset]);
  if (!ONLY || ONLY === "simpleqa") tasks.push(["simpleqa", buildSimpleQaDataset]);
  if (!ONLY || ONLY === "multihop") tasks.push(["multihop", buildMultihopDataset]);

  if (!tasks.length) {
    console.error(`Unknown --only value: ${ONLY}. Expected frames, simpleqa, or multihop.`);
    process.exit(1);
  }

  console.log(`Fetching public HF benchmarks (seed=${SEED}) -> ${OUT_DIR}\n`);

  for (const [label, builder] of tasks) {
    const t0 = performance.now();
    const built = await builder();
    const outPath = path.join(OUT_DIR, built.file);
    const verified = writeAndVerifyJsonl(outPath, built.rows);
    const elapsedMs = Math.round(performance.now() - t0);

    const catCounts = {};
    for (const r of verified) {
      catCounts[r.category] = (catCounts[r.category] || 0) + 1;
    }

    console.log(`[OK] ${label.padEnd(9)} | ${built.dataset} (total=${built.total}) -> ${built.file} (${verified.length} rows, ${elapsedMs}ms)`);
    console.log(`     categories: ${JSON.stringify(catCounts)}`);
    const s0 = verified[0];
    console.log(`     sample[0]: ${s0.id} (${s0.category}, hops=${s0.hops_hint}) Q: ${s0.question.slice(0, 105)}... | Gold: ${s0.gold_answer.slice(0, 60)}`);
    console.log("");
  }
}

await main();
