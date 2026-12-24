#!/usr/bin/env node
/**
 * Public Multi-Hop & Factual Search Benchmark Runner (`bench/run_public_benches.mjs`).
 *
 * Evaluates `falconet` (`ask()`) on live Hugging Face public benchmarks:
 *   - `frames`   -> `bench/datasets/frames-30.jsonl`   (Google FRAMES 2-15 hop Wikipedia reasoning)
 *   - `simpleqa` -> `bench/datasets/simpleqa-30.jsonl` (SimpleQA-Verified factual precision)
 *   - `multihop` -> `bench/datasets/multihop-20.jsonl` (Google DeepSearchQA deep web synthesis)
 *   - `all`      -> runs all three suites sequentially and saves per-bench + combined summaries
 *
 * Grading uses OpenRouter Decision Models (`typesafe/jev-1.14` -> `liquid/d1.3-ultra`)
 * with a strict semantic answer-equivalence rubric (`correct` vs `incorrect` vs `abstained`),
 * matching standard SimpleQA / FRAMES evaluation methodology.
 *
 * Usage:
 *   node bench/run_public_benches.mjs --bench frames --limit 20 --concurrency 5 --mode auto
 *   node bench/run_public_benches.mjs --bench simpleqa --limit 30 --no-l1
 *   node bench/run_public_benches.mjs --bench multihop --limit 20 --mode deep --web-strategy dual
 *   node bench/run_public_benches.mjs --bench all --limit 0 --concurrency 5
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadNodeEnv, resolveRuntimeKeys } from "../src/core/env.mjs";
import { runDecisions, noulProb } from "../src/core/decisions.mjs";
import { callEmberJson } from "../src/core/ember.mjs";
import { ask } from "../src/engine/pipeline.mjs";

await loadNodeEnv();
const keys = resolveRuntimeKeys();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATASETS_DIR = path.join(ROOT, "bench", "datasets");
const RESULTS_DIR = path.join(ROOT, "bench", "results");

const BENCH_FILES = {
  frames: "frames-30.jsonl",
  simpleqa: "simpleqa-30.jsonl",
  multihop: "multihop-20.jsonl",
};

const PUBLISHED_REFERENCES = {
  frames: [
    "Dec 2026 SOTA (all 824): SpecStream 90.78% (748/824), Tongyi DeepResearch 90.6%, Grok 4.1 Fast 87.6%",
    "Single-search harness (cloro Nov 2026): 79.1% | Original Google FRAMES paper multi-step RAG: 72.4%",
  ],
  simpleqa: [
    "Dec 2026 Search API SOTA (all 1,000 SimpleQA Verified): SpecStream 97.9 F-score (978/1000, 99/100 sample)",
    "SerpApi 97.6% (937/960), Tavily 97.6%, cloro single-search 96.5%, Linkup Fast 94.0%",
  ],
  multihop: [
    "Google DeepSearchQA: Kaggle Gemini 3.7 Flash / Helium ~89.1% | OpenRouter 25-turn Claude Opus ~77.0%",
  ],
};

function flagVal(name, fallback = "") {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] !== undefined ? String(process.argv[idx + 1]) : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

const benchArg = flagVal("--bench", "frames").toLowerCase();
const rawLimit = flagVal("--limit", "20");
const parsedLimit = Number(rawLimit);
const limit = Number.isFinite(parsedLimit) && parsedLimit >= 0 ? Math.floor(parsedLimit) : 20;
const concurrency = Math.max(1, Number(flagVal("--concurrency", "5")) || 5);
const mode = flagVal("--mode", "auto").toLowerCase();
const useL1 = hasFlag("--allow-l1"); // Default OFF on public benchmarks for strict zero-contamination!
const blockLeaks = !hasFlag("--allow-leaks"); // Default ON on public benchmarks!
const webStrategy = flagVal("--web-strategy", "").toLowerCase();
const datasetOverride = flagVal("--dataset", "");
const maxHops = Math.max(0, Number(flagVal("--max-hops", "0")) || 0);
const deepModel = flagVal("--deep-model", "");
const deepFinalModel = flagVal("--deep-final-model", "");
const judgeMode = flagVal("--judge", "official").toLowerCase(); // "jev" | "official" | "both"
const judgeModel = flagVal("--judge-model", "openai/gpt-6.1-terra"); // Independent cross-vendor judge!
const resumePath = flagVal("--resume", "");
const tagFlag = flagVal("--tag", "");

if (!["frames", "simpleqa", "multihop", "all"].includes(benchArg)) {
  console.error(`Invalid --bench "${benchArg}". Expected frames | simpleqa | multihop | all.`);
  process.exit(1);
}
if (!["auto", "standard", "deep", "instant"].includes(mode)) {
  console.error(`Invalid --mode "${mode}". Expected auto | standard | deep | instant.`);
  process.exit(1);
}
if (webStrategy && !["smart", "dual", "cheapest"].includes(webStrategy)) {
  console.error(`Invalid --web-strategy "${webStrategy}". Expected smart | dual | cheapest.`);
  process.exit(1);
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Dataset not found: ${filePath}. Run "node bench/fetch_public_benches.mjs" first.`);
  }
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

function avg(arr, fn = (x) => x) {
  return arr.length ? arr.reduce((sum, item) => sum + Number(fn(item) || 0), 0) / arr.length : 0;
}

async function runPool(items, worker, conc) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(conc, items.length) }, async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) break;
        results[i] = await worker(items[i], i);
      }
    })
  );
  return results;
}

function buildCandidateAnswerText(res) {
  const status = res?.verified?.status || "not_found";
  const direct = String(res?.verified?.direct_answer || "").trim();
  const facts = Array.isArray(res?.verified?.key_facts)
    ? res.verified.key_facts
        .map((f, idx) => `${idx + 1}. ${String(f?.fact || "").trim()}`)
        .filter((s) => s.length > 3)
        .slice(0, 8)
    : [];
  const parts = [`STATUS: ${status}`, `DIRECT ANSWER:\n${direct || "(empty)"}`];
  if (facts.length) {
    parts.push(`KEY FACTS:\n${facts.join("\n")}`);
  }
  return parts.join("\n\n").slice(0, 6000);
}

/**
 * Strict SimpleQA / FRAMES semantic answer-equivalence grader via OpenRouter Decisions
 * (`typesafe/jev-1.14` -> `liquid/d1.3-ultra` fallback).
 * Classifies each candidate response into `correct` | `incorrect` | `abstained`.
 */
async function gradeSemanticEquivalence(item, res) {
  const status = res?.verified?.status || "not_found";
  const direct = String(res?.verified?.direct_answer || "").trim();
  const candidateText = buildCandidateAnswerText(res);
  const isSetAnswer = String(item.answer_type || "").toLowerCase().includes("set");

  if (!direct && status === "not_found") {
    return {
      verdict: "abstained",
      correct_prob: 0,
      abstained_prob: 1,
      model: "deterministic_empty",
      grade_cost_usd: 0,
    };
  }

  const state = [
    `QUESTION:\n${item.question}`,
    "",
    `GOLD ANSWER${isSetAnswer ? " (SET - ALL ITEMS REQUIRED)" : ""}:\n${item.gold_answer}`,
    "",
    `CANDIDATE RESPONSE:\n${candidateText}`,
  ].join("\n");

  const setClause = isSetAnswer
    ? " Since GOLD ANSWER is a set of multiple items, ALL required items must be accurately named (in any order) without omitting required elements."
    : "";

  const questions = {
    correct: {
      type: "noul",
      instructions:
        `Does CANDIDATE RESPONSE (DIRECT ANSWER + KEY FACTS) explicitly state a final answer semantically equivalent to GOLD ANSWER?${setClause}`,
      criteria: {
        true:
          "Explicitly commits to an answer semantically equivalent to GOLD ANSWER. Allow equivalent date formats, unit conversions, minor rounding, capitalization, diacritics, or standard name/title aliases.",
        false:
          "Gives a wrong entity, wrong number, wrong date, misses required elements of a set, hedges across multiple conflicting guesses without committing to GOLD ANSWER, contradicts GOLD ANSWER, or abstains.",
      },
    },
    abstained: {
      type: "noul",
      instructions:
        "Does CANDIDATE RESPONSE abstain, state not_found / insufficient evidence / cannot determine, or decline to commit to a specific answer?",
      criteria: {
        true: "Refuses to guess or states that the answer could not be verified or found in the sources.",
        false: "Commits to a specific factual answer (whether right or wrong).",
      },
    },
  };

  const gradeRes = await runDecisions({
    state,
    questions,
    models: ["typesafe/jev-1.14", "liquid/d1.3-ultra"],
    apiKey: keys.openrouterKey,
    timeoutMs: 8000,
  });

  const correctProb = noulProb(gradeRes.answers, "correct", 0);
  const abstainedProb = noulProb(gradeRes.answers, "abstained", status === "not_found" ? 0.9 : 0);

  let verdict = "incorrect";
  if (correctProb >= 0.5 && !(status === "not_found" && abstainedProb >= 0.65)) {
    verdict = "correct";
  } else if (status === "not_found" || abstainedProb >= 0.55) {
    verdict = "abstained";
  }

  return {
    verdict,
    correct_prob: Number(correctProb.toFixed(3)),
    abstained_prob: Number(abstainedProb.toFixed(3)),
    model: gradeRes.model || null,
    grade_cost_usd: Number(gradeRes.cost_usd || 0),
    ...(gradeRes.ok ? {} : { grade_error: gradeRes.error }),
  };
}

/**
 * Official SimpleQA Verified / Google FRAMES LLM-Judge Grader (strict A=CORRECT / B=INCORRECT / C=NOT_ATTEMPTED
 * following OpenAI SimpleQA & Google DeepMind SimpleQA Verified / FRAMES grading instructions).
 */
async function gradeWithOfficialLlmJudge(item, res, benchName) {
  const status = res?.verified?.status || "not_found";
  const direct = String(res?.verified?.direct_answer || "").trim();
  const candidateText = buildCandidateAnswerText(res);

  if (!direct && status === "not_found") {
    return { verdict: "abstained", letter: "C", model: "deterministic_empty", grade_cost_usd: 0 };
  }

  const isFrames = benchName === "frames";
  const prompt = isFrames
    ? `===Task===
I need your help in evaluating an answer provided by an LLM against a ground truth answer. Your task is to determine if the ground truth answer is present in the LLM's response. Please analyze the provided data and make a decision.

===Instructions===
1. Carefully compare the "Predicted Answer" with the "Ground Truth Answer".
2. Consider the substance of the answers - look for equivalent information or correct answers. Do not focus on exact wording unless the exact wording is crucial to the meaning.
3. Allow equivalent units, rounding within standard precision, capitalization, diacritics, and standard aliases. If the predicted answer contradicts the ground truth or picks the wrong entity/number, mark INCORRECT.
4. If the predicted answer declines to answer / states not_found / insufficient evidence without committing, mark NOT_ATTEMPTED.

===Input Data===
- Question: ${item.question}
- Ground Truth Answer: ${item.gold_answer}
- Predicted Answer: ${candidateText}

Return ONLY JSON: {"verdict": "CORRECT" | "INCORRECT" | "NOT_ATTEMPTED", "reason": "brief 1-sentence reason"}`
    : `Your job is to look at a question, a gold target, and a predicted answer, and then assign a grade of either ["CORRECT", "INCORRECT", "NOT_ATTEMPTED"].

The following are examples of CORRECT predicted answers:
- Gold target: "Barack Obama", Predicted: "Barack Obama (44th US President)" -> CORRECT
- Gold target: "1998", Predicted: "The film was released in 1998." -> CORRECT
- Minor spelling, capitalization, diacritics, equivalent date formats, or rounding differences are CORRECT if the predicted answer contains the exact factual information of the gold target without contradicting it.

The following are INCORRECT:
- Any factual statement that contradicts the gold target or commits to a different entity, date, or number.
- Hedging between two conflicting answers without committing to the gold target.

The following are NOT_ATTEMPTED:
- The predicted answer explicitly says it does not know, cannot verify, or status is not_found without guessing.

Question: ${item.question}
Gold target: ${item.gold_answer}
Predicted answer: ${candidateText}

Return ONLY JSON: {"verdict": "CORRECT" | "INCORRECT" | "NOT_ATTEMPTED", "reason": "brief 1-sentence reason"}`;

  const r = await callEmberJson({
    apiKey: keys.openrouterKey,
    models: [judgeModel, "openai/gpt-6.1-terra", "meta/muse-ember-1.1"],
    messages: [{ role: "user", content: prompt }],
    maxTokens: 250,
    reasoningEffort: "low",
    timeoutMs: 14_000,
  });

  const rawV = String(r.data?.verdict || "").trim().toUpperCase();
  let verdict = "incorrect";
  let letter = "B";
  if (rawV === "CORRECT" || rawV === "A" || rawV === "TRUE") {
    verdict = "correct";
    letter = "A";
  } else if (rawV === "NOT_ATTEMPTED" || rawV === "C" || rawV === "ABSTAINED") {
    verdict = "abstained";
    letter = "C";
  }
  return {
    verdict,
    letter,
    reason: String(r.data?.reason || "").slice(0, 140),
    model: r.model || judgeModel,
    grade_cost_usd: Number(r.cost_usd || 0),
  };
}

function summarizeRows(benchName, rows) {
  const n = rows.length;
  const correctCount = rows.filter((r) => r.verdict === "correct").length;
  const abstainedCount = rows.filter((r) => r.verdict === "abstained").length;
  const incorrectCount = rows.filter((r) => r.verdict === "incorrect").length;
  const attemptedCount = n - abstainedCount;

  const wallsSec = rows.map((r) => r.wall_ms / 1000);
  const quotesVerified = rows.reduce((s, r) => s + r.quotes_verified, 0);
  const quotesChecked = rows.reduce((s, r) => s + r.quotes_checked, 0);

  const byCategory = {};
  for (const r of rows) {
    const cat = r.category || "Other";
    if (!byCategory[cat]) byCategory[cat] = [];
    byCategory[cat].push(r);
  }
  const byCategorySummary = {};
  for (const cat of Object.keys(byCategory).sort()) {
    const group = byCategory[cat];
    const gCorrect = group.filter((x) => x.verdict === "correct").length;
    const gAbstain = group.filter((x) => x.verdict === "abstained").length;
    const gIncorrect = group.filter((x) => x.verdict === "incorrect").length;
    const gAttempted = group.length - gAbstain;
    byCategorySummary[cat] = {
      n: group.length,
      correct: gCorrect,
      incorrect: gIncorrect,
      abstained: gAbstain,
      accuracy_pct: Number(((gCorrect / group.length) * 100).toFixed(1)),
      attempted_accuracy_pct: gAttempted ? Number(((gCorrect / gAttempted) * 100).toFixed(1)) : 0,
      avg_wall_s: Number((avg(group, (x) => x.wall_ms) / 1000).toFixed(2)),
    };
  }

  const acc = n ? (correctCount / n) * 100 : 0;
  const attAcc = attemptedCount ? (correctCount / attemptedCount) * 100 : 0;
  const fScore = acc + attAcc > 0 ? (2 * acc * attAcc) / (acc + attAcc) : 0;

  return {
    benchmark: benchName,
    mode,
    use_l1: useL1,
    web_strategy: webStrategy || "default",
    n,
    correct: correctCount,
    incorrect: incorrectCount,
    abstained: abstainedCount,
    accuracy_pct: Number(acc.toFixed(1)),
    attempted_accuracy_pct: Number(attAcc.toFixed(1)),
    f_score_pct: Number(fScore.toFixed(2)),
    abstain_pct: n ? Number(((abstainedCount / n) * 100).toFixed(1)) : 0,
    p50_wall_s: Number(median(wallsSec).toFixed(2)),
    p95_wall_s: Number(percentile(wallsSec, 95).toFixed(2)),
    avg_wall_s: Number(avg(wallsSec).toFixed(2)),
    avg_cost_usd: Number(avg(rows, (r) => r.cost_usd).toFixed(5)),
    avg_returned_tokens: Math.round(avg(rows, (r) => r.returned_tokens_est)),
    hop2_rate_pct: n ? Number(((rows.filter((r) => r.hop2_ran).length / n) * 100).toFixed(1)) : 0,
    avg_hops: Number(avg(rows, (r) => r.hops_ran || (r.hop2_ran ? 2 : 1)).toFixed(2)),
    wiki_full_fetches: rows.reduce((s, r) => s + Number(r.wiki_full_fetches || 0), 0),
    leaks_blocked: rows.reduce((s, r) => s + Number(r.leaks_blocked || 0), 0),
    block_leaks_enabled: blockLeaks,
    quote_verification_pct: quotesChecked ? Number(((quotesVerified / quotesChecked) * 100).toFixed(1)) : 100,
    by_category: byCategorySummary,
    published_reference: PUBLISHED_REFERENCES[benchName] || [],
    rows,
  };
}

async function runSingleBench(benchName) {
  const dsPath = datasetOverride
    ? (path.isAbsolute(datasetOverride) ? datasetOverride : path.join(DATASETS_DIR, datasetOverride))
    : path.join(DATASETS_DIR, BENCH_FILES[benchName]);
  const allItems = readJsonl(dsPath);
  const slice = limit > 0 ? allItems.slice(0, limit) : allItems;
  const envOverride = {};
  if (webStrategy) envOverride.FALCONET_WEB_STRATEGY = webStrategy;
  if (deepModel) envOverride.FALCONET_DEEP_MODEL = deepModel;
  if (deepFinalModel) envOverride.FALCONET_DEEP_FINAL_MODEL = deepFinalModel;
  if (blockLeaks) envOverride.FALCONET_BLOCK_BENCHMARK_LEAKS = "1";
  const hasEnvOverride = Object.keys(envOverride).length > 0;

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const suffix = tagFlag ? `-${tagFlag}` : "";
  const outPath = path.join(RESULTS_DIR, `public-${benchName}-${mode}${suffix}.json`);
  const checkpointPath = resumePath
    ? (path.isAbsolute(resumePath) ? resumePath : path.join(RESULTS_DIR, resumePath))
    : `${outPath}.partial.jsonl`;

  // Load any previously completed rows on resume
  const priorById = new Map();
  if (resumePath && fs.existsSync(checkpointPath)) {
    for (const line of fs.readFileSync(checkpointPath, "utf8").split(/\r?\n/).filter(Boolean)) {
      try {
        const obj = JSON.parse(line);
        if (obj?.id) priorById.set(obj.id, obj);
      } catch {}
    }
    console.log(`Resuming from ${checkpointPath}: ${priorById.size} already completed rows.`);
  } else if (!resumePath && fs.existsSync(checkpointPath)) {
    try { fs.unlinkSync(checkpointPath); } catch {}
  }

  console.log(
    `\n=== Public Benchmark: ${benchName} (${slice.length}/${allItems.length} from ${path.basename(dsPath)}, mode=${mode}, maxHops=${maxHops || "auto"}, judge=${judgeMode}, deep=${deepModel || "default"}, final=${deepFinalModel || "none"}, concurrency=${concurrency}) ===`
  );

  let completedCount = 0;
  const rows = await runPool(
    slice,
    async (item) => {
      if (priorById.has(item.id)) {
        completedCount++;
        return priorById.get(item.id);
      }
      const t0 = performance.now();
      let res;
      try {
        res = await ask({
          question: item.question,
          mode,
          ...(maxHops > 0 ? { maxHops } : {}),
          useL1,
          bypassCache: true,
          ...(hasEnvOverride ? { env: envOverride } : {}),
        });
      } catch (err) {
        res = {
          ok: false,
          verified: {
            status: "not_found",
            direct_answer: `Error: ${String(err?.message || err)}`,
            key_facts: [],
            verification: { quotes_verified: 0, quotes_checked: 0 },
          },
          telemetry: {
            total_ms: Math.round(performance.now() - t0),
            total_cost_usd: 0,
            hop2_ran: false,
            raw_sources: 0,
            kept_sources: 0,
            returned_tokens_est: 0,
            adapters_used: [],
          },
        };
      }

      const [jevGrade, offGrade] = await Promise.all([
        judgeMode === "official" ? Promise.resolve(null) : gradeSemanticEquivalence(item, res),
        judgeMode === "jev" ? Promise.resolve(null) : gradeWithOfficialLlmJudge(item, res, benchName),
      ]);
      const primaryVerdict = offGrade ? offGrade.verdict : jevGrade.verdict;
      const grade = {
        verdict: primaryVerdict,
        correct_prob: jevGrade ? jevGrade.correct_prob : (primaryVerdict === "correct" ? 1 : 0),
        abstained_prob: jevGrade ? jevGrade.abstained_prob : (primaryVerdict === "abstained" ? 1 : 0),
        model: offGrade ? offGrade.model : jevGrade.model,
        grade_cost_usd: Number(jevGrade?.grade_cost_usd || 0) + Number(offGrade?.grade_cost_usd || 0),
        ...(jevGrade && offGrade ? { jev_verdict: jevGrade.verdict, official_verdict: offGrade.verdict } : {}),
        ...(offGrade?.reason ? { judge_reason: offGrade.reason } : {}),
      };
      const tel = res.telemetry || {};
      const ver = res.verified?.verification || { quotes_verified: 0, quotes_checked: 0 };
      const label = grade.verdict === "correct" ? "PASS" : grade.verdict === "abstained" ? "ABSTAIN" : "FAIL";
      const directPreview = String(res.verified?.direct_answer || "").replace(/\s+/g, " ").trim();
      completedCount++;

      if (slice.length <= 120 || grade.verdict !== "correct" || completedCount % 25 === 0) {
        console.log(
          `  [${String(completedCount).padStart(3)}/${slice.length}] [${label.padEnd(7)}] ${item.id.padEnd(13)} [${String(item.category || "").slice(0, 18).padEnd(18)}] ` +
          `wall=${String(tel.total_ms || 0).padStart(5)}ms cogs=$${Number(tel.total_cost_usd || 0).toFixed(5)} ` +
          `hops=${tel.hops_ran || (tel.hop2_ran ? 2 : 1)} wiki=${tel.wiki_full_fetches || 0} quotes=${ver.quotes_verified || 0}/${ver.quotes_checked || 0} tok~${tel.returned_tokens_est || 0}`
        );
      }
      if (grade.verdict !== "correct") {
        console.log(`           gold: ${item.gold_answer.slice(0, 110)} | got: ${directPreview.slice(0, 140)}`);
      }

      const rowObj = {
        id: item.id,
        benchmark: item.benchmark,
        category: item.category,
        hops_hint: item.hops_hint,
        answer_type: item.answer_type || "",
        verdict: grade.verdict,
        ...(grade.jev_verdict ? { jev_verdict: grade.jev_verdict, official_verdict: grade.official_verdict } : {}),
        ...(grade.judge_reason ? { judge_reason: grade.judge_reason } : {}),
        correct_prob: grade.correct_prob,
        abstained_prob: grade.abstained_prob,
        grade_model: grade.model,
        status: res.verified?.status || "not_found",
        wall_ms: tel.total_ms || 0,
        fanout_ms: tel.fanout_ms || 0,
        gate1_ms: tel.gate1_ms || 0,
        gate2_ms: tel.gate2_ms || 0,
        ember_ms: tel.ember_ms || 0,
        hop2_ran: Boolean(tel.hop2_ran),
        hops_ran: Number(tel.hops_ran || (tel.hop2_ran ? 2 : 1)),
        hop2_ms: tel.hop2_ms || 0,
        wiki_full_fetches: Number(tel.wiki_full_fetches || 0),
        leaks_blocked: Number(tel.leaks_blocked || 0),
        source_urls: Array.isArray(tel.source_urls) ? tel.source_urls : [],
        cost_usd: Number(tel.total_cost_usd || 0),
        grade_cost_usd: grade.grade_cost_usd,
        raw_sources: tel.raw_sources || 0,
        kept_sources: tel.kept_sources || 0,
        returned_tokens_est: tel.returned_tokens_est || 0,
        quotes_verified: ver.quotes_verified || 0,
        quotes_checked: ver.quotes_checked || 0,
        adapters_used: tel.adapters_used || [],
        gold_answer: item.gold_answer,
        direct_answer: directPreview,
        answer_preview: directPreview.slice(0, 260),
      };
      try { fs.appendFileSync(checkpointPath, JSON.stringify(rowObj) + "\n", "utf8"); } catch {}
      return rowObj;
    },
    concurrency
  );

  const summary = summarizeRows(benchName, rows);
  if (judgeMode === "both") {
    const jevOk = rows.filter((r) => (r.jev_verdict || r.verdict) === "correct").length;
    const jevAbs = rows.filter((r) => (r.jev_verdict || r.verdict) === "abstained").length;
    const jevAcc = rows.length ? (jevOk / rows.length) * 100 : 0;
    const jevAtt = rows.length - jevAbs > 0 ? (jevOk / (rows.length - jevAbs)) * 100 : 0;
    summary.jev_accuracy_pct = Number(jevAcc.toFixed(1));
    summary.jev_f_score_pct = Number((jevAcc + jevAtt > 0 ? (2 * jevAcc * jevAtt) / (jevAcc + jevAtt) : 0).toFixed(2));
  }
  summary.judge_mode = judgeMode;
  summary.judge_model = judgeMode === "jev" ? "typesafe/jev-1.14" : judgeModel;
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), "utf8");
  try { if (fs.existsSync(checkpointPath)) fs.unlinkSync(checkpointPath); } catch {}

  console.log(
    `\nSummary (${benchName}):`,
    JSON.stringify({ ...summary, published_reference: undefined, rows: undefined }, null, 2)
  );
  if (summary.published_reference.length) {
    console.log("Published Public Reference:");
    for (const line of summary.published_reference) {
      console.log(`  - ${line}`);
    }
  }
  console.log(`Saved -> ${outPath}`);
  return summary;
}

async function main() {
  const benches = benchArg === "all" ? ["frames", "simpleqa", "multihop"] : [benchArg];
  const summaries = [];
  for (const b of benches) {
    summaries.push(await runSingleBench(b));
  }

  if (benchArg === "all") {
    const allRows = summaries.flatMap((s) => s.rows);
    const combined = {
      ...summarizeRows("all", allRows),
      by_benchmark: Object.fromEntries(
        summaries.map((s) => [
          s.benchmark,
          {
            n: s.n,
            accuracy_pct: s.accuracy_pct,
            attempted_accuracy_pct: s.attempted_accuracy_pct,
            abstain_pct: s.abstain_pct,
            p50_wall_s: s.p50_wall_s,
            p95_wall_s: s.p95_wall_s,
            avg_wall_s: s.avg_wall_s,
            avg_cost_usd: s.avg_cost_usd,
            avg_returned_tokens: s.avg_returned_tokens,
            hop2_rate_pct: s.hop2_rate_pct,
            quote_verification_pct: s.quote_verification_pct,
          },
        ])
      ),
    };
    const combinedPath = path.join(RESULTS_DIR, `public-all-${mode}.json`);
    fs.writeFileSync(combinedPath, JSON.stringify(combined, null, 2), "utf8");
    console.log(`\nCombined All-Bench Summary:`, JSON.stringify({ ...combined, rows: undefined, by_category: undefined }, null, 2));
    console.log(`Saved -> ${combinedPath}`);
  }
}

await main();
