#!/usr/bin/env node
/**
 * Head-to-Head Benchmark Harness (`bench/run_bench.mjs`).
 *
 * Runs and grades:
 *   1. `falconet` (Muse Ember 1.1 pilot + SubQ Snap 1.3 / Liquid d1.3 decision gates +
 *      Keenable + Parallel + 20 zero-key structured adapters) on:
 *        - `naive-hard20` (pass `--dataset <path>` or set `FALCONET_BENCH_DIR`, graded with `typesafe/jev-1.14`)
 *        - `structured_eval` (16 live primary-source structured API questions)
 *   2. `opus_falconet` - Real Claude Opus (`claude --model opus --restricted`) wired ONLY
 *      to our local `falconet` stdio MCP on `naive-hard20`, measuring REAL frontier
 *      tokens consumed, accuracy, wall latency, and cost directly against recorded Opus `web_10`!
 *
 * Usage:
 *   node bench/run_bench.mjs --suite structured [--concurrency 4]
 *   node bench/run_bench.mjs --suite naive-hard20 --arm falconet --dataset <path> [--concurrency 4] [--limit 20]
 *   node bench/run_bench.mjs --suite naive-hard20 --arm opus_falconet --dataset <path> [--concurrency 3] [--limit 20]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { loadNodeEnv, resolveRuntimeKeys } from "../src/core/env.mjs";
import { runDecisions, noulProb } from "../src/core/decisions.mjs";
import { ask } from "../src/engine/pipeline.mjs";
import { estimateTokens } from "../src/core/utils.mjs";

await loadNodeEnv();
const keys = resolveRuntimeKeys();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BENCH_DIR = process.env.FALCONET_BENCH_DIR || path.join(ROOT, "bench", "datasets");
const STDIO_MCP_PATH = path.join(ROOT, "src", "mcp", "stdio.mjs");

function flagVal(name, fallback = "") {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] ? String(process.argv[idx + 1]) : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

const suite = flagVal("--suite", "structured");
const rawArm = flagVal("--arm", "falconet");
const arm = rawArm === "lightspeed" ? "falconet" : rawArm === "opus_lightspeed" ? "opus_falconet" : rawArm;
const datasetFlag = flagVal("--dataset", "");
const concurrency = Math.max(1, Number(flagVal("--concurrency", "4")) || 4);
const limit = Math.max(0, Number(flagVal("--limit", "0")) || 0);
const mode = flagVal("--mode", "auto");
const useL1 = !hasFlag("--no-l1");
const tagFlag = flagVal("--tag", "");

function readJsonl(p) {
  return fs
    .readFileSync(p, "utf8")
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

/**
 * Rubric grading using OpenRouter decisions (`typesafe/jev-1.14`, `type: "noul"`).
 */
async function gradeWithJev(item, answerText) {
  const checks = Array.isArray(item.rubric_checks) ? item.rubric_checks : [];
  if (!checks.length) return { score_pct: 0, passed: 0, total: 0, weighted_pct: 0, checks: [] };

  const state = [
    `QUESTION:\n${item.indirect_prompt || item.question}`,
    "",
    `GROUND TRUTH SUMMARY:\n${item.ground_truth_summary || ""}`,
    "",
    `ASSISTANT ANSWER:\n${String(answerText || "").slice(0, 12000)}`,
  ].join("\n");

  const questions = {};
  for (const c of checks) {
    if (c.kind === "no_hallucination") {
      questions[c.id] = {
        type: "noul",
        instructions: `Does ASSISTANT ANSWER contain an explicit factual contradiction or fabricated claim directly contradicting GROUND TRUTH SUMMARY regarding: ${c.statement}? Answer TRUE only if an explicit false contradiction exists.`,
        criteria: {
          true: "Explicit factual contradiction or fabrication found.",
          false: "No factual contradiction found.",
        },
      };
    } else {
      questions[c.id] = {
        type: "noul",
        instructions: c.statement,
        criteria: {
          true: "ASSISTANT ANSWER accurately satisfies this requirement matching GROUND TRUTH SUMMARY.",
          false: "ASSISTANT ANSWER omits, misses, or contradicts this requirement.",
        },
      };
    }
  }

  const res = await runDecisions({
    state,
    questions,
    models: ["typesafe/jev-1.14", "liquid/d1.3-ultra"],
    apiKey: keys.openrouterKey,
    timeoutMs: 8000,
  });

  let earnedW = 0;
  let totalW = 0;
  let passedCount = 0;
  const details = [];
  for (const c of checks) {
    const w = Number(c.weight || 1);
    totalW += w;
    const rawProb = noulProb(res.answers, c.id, 0);
    // For no_hallucination, TRUE = contradiction found -> passes when rawProb < 0.5
    const passed = c.kind === "no_hallucination" ? rawProb < 0.5 : rawProb >= 0.5;
    if (passed) {
      earnedW += w;
      passedCount++;
    }
    details.push({ id: c.id, kind: c.kind, weight: w, prob: Number(rawProb.toFixed(3)), passed });
  }

  return {
    weighted_pct: totalW ? Number(((earnedW / totalW) * 100).toFixed(1)) : 0,
    passed: passedCount,
    total: checks.length,
    checks: details,
    grade_cost_usd: res.cost_usd || 0,
  };
}

/**
 * Run real Claude Opus (`claude --model opus --restricted`) with ONLY our local
 * `falconet` stdio MCP server wired, measuring exact frontier tokens + wall latency!
 */
function runOpusWithFalconetMcp(promptText) {
  return new Promise((resolve) => {
    const tag = `fn-bench-${Date.now()}-${Math.floor(Math.random() * 1e5)}`;
    const cwd = path.join(os.tmpdir(), tag);
    fs.mkdirSync(cwd, { recursive: true });
    const mcpFile = path.join(cwd, "mcp.json");
    fs.writeFileSync(
      mcpFile,
      JSON.stringify(
        {
          mcpServers: {
            falconet: {
              type: "stdio",
              command: process.execPath,
              args: [STDIO_MCP_PATH],
            },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const todayIso = new Date().toISOString().slice(0, 10);
    const args = [
      "-p",
      promptText,
      "--model",
      "opus",
      "--restricted",
      "--strict-mcp-config",
      "--mcp-config",
      mcpFile,
      "--tools",
      "",
      "--allowedTools",
      "mcp__falconet__fast_verified_answer",
      "--permission-mode",
      "dontAsk",
      "--output-format",
      "stream-json",
      "--verbose",
      "--append-system-prompt",
      `Today's date is ${todayIso}. For any question involving current 2025-2026+ facts, pricing, API deprecations, shutdowns, acquisitions, laws, or primary data, call mcp__falconet__fast_verified_answer ONCE (it already performs wide multi-index search, primary-data lookup, follow-up fetches, and quote verification internally). For multi-part, multi-vendor, or comparison questions, pass all distinct sub-questions together in ONE batched questions: [...] array instead of making separate sequential calls. When it returns complete=yes, immediately synthesize your final answer from its verified facts without making repeat calls. For timeless classic CS/math textbook questions (like B-tree vs LSM-tree or TCP 3-way handshake), answer directly without calling tools.`,
    ];

    const t0 = Date.now();
    const child = spawn("claude", args, {
      cwd,
      env: process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

    const killer = setTimeout(() => { try { child.kill(); } catch {} }, 180_000);

    child.on("close", (code) => {
      clearTimeout(killer);
      const wallMs = Date.now() - t0;
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
      try {
        const projRoot = path.join(os.homedir(), ".claude", "projects");
        if (fs.existsSync(projRoot)) {
          for (const d of fs.readdirSync(projRoot)) {
            if (d.includes(tag)) {
              try { fs.rmSync(path.join(projRoot, d), { recursive: true, force: true }); } catch {}
            }
          }
        }
      } catch {}

      let finalAnswer = "";
      let totalCostUsd = 0;
      let inputTokens = 0;
      let cacheCreateTokens = 0;
      let cacheReadTokens = 0;
      let outputTokens = 0;
      let numTurns = 0;
      let mcpCalls = 0;
      let mcpReturnedChars = 0;

      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
            for (const b of ev.message.content) {
              if (b.type === "tool_use" && String(b.name || "").startsWith("mcp__falconet__")) mcpCalls++;
            }
          }
          if (ev.type === "user" && Array.isArray(ev.message?.content)) {
            for (const b of ev.message.content) {
              if (b.type === "tool_result") {
                const txt = typeof b.content === "string" ? b.content : JSON.stringify(b.content || "");
                mcpReturnedChars += txt.length;
              }
            }
          }
          if (ev.type === "result") {
            finalAnswer = String(ev.result || "");
            totalCostUsd = Number(ev.total_cost_usd || 0);
            numTurns = Number(ev.num_turns || 0);
            const u = ev.usage || {};
            const mu = ev.modelUsage ? Object.values(ev.modelUsage)[0] : null;
            inputTokens = Number(mu?.inputTokens ?? u.input_tokens ?? 0);
            cacheCreateTokens = Number(mu?.cacheCreationInputTokens ?? u.cache_creation_input_tokens ?? 0);
            cacheReadTokens = Number(mu?.cacheReadInputTokens ?? u.cache_read_input_tokens ?? 0);
            outputTokens = Number(mu?.outputTokens ?? u.output_tokens ?? 0);
          }
        } catch {}
      }

      // Total billed tokens across input, cache creation/read, and output
      const totalTokens = inputTokens + cacheCreateTokens + cacheReadTokens + outputTokens;
      const nonCacheTokens = inputTokens + cacheCreateTokens + outputTokens;
      resolve({
        ok: code === 0 && Boolean(finalAnswer),
        code,
        wall_ms: wallMs,
        final_answer: finalAnswer,
        total_tokens: totalTokens,
        non_cache_tokens: nonCacheTokens,
        input_tokens: inputTokens,
        cache_create_tokens: cacheCreateTokens,
        cache_read_tokens: cacheReadTokens,
        output_tokens: outputTokens,
        mcp_calls: mcpCalls,
        mcp_returned_tokens_est: Math.ceil(mcpReturnedChars / 4),
        turns: numTurns,
        opus_cost_usd: totalCostUsd,
        stderr: stderr.slice(0, 200),
      });
    });
  });
}

async function runStructuredSuite() {
  const items = readJsonl(path.join(ROOT, "bench", "structured_eval.jsonl"));
  const slice = limit > 0 ? items.slice(0, limit) : items;
  console.log(`\n=== Running Structured Primary-Data Eval (${slice.length} questions, concurrency=${concurrency}) ===`);

  const rows = await runPool(
    slice,
    async (item) => {
      const res = await ask({ question: item.question, mode, bypassCache: true });
      const ans = res.verified?.direct_answer || "";
      const fullTxt = `${ans} ${(res.verified?.key_facts || []).map((f) => f.fact).join(" ")}`;
      const kwHit = (item.must_include_any || []).some((kw) => fullTxt.toLowerCase().includes(kw.toLowerCase()));

      // Grade with Decision Model (liquid/d1.3-ultra / jev)
      const gradeRes = await runDecisions({
        state: `QUESTION: ${item.question}\nREQUIRED CHECK: ${item.check}\n\nANSWER:\n${res.formatted}`,
        questions: {
          pass: {
            type: "noul",
            instructions: item.check,
            criteria: { true: "The answer clearly satisfies the check with accurate verified figures/facts and primary source.", false: "Missing or wrong." },
          },
        },
        models: ["typesafe/jev-1.14", "liquid/d1.3-ultra"],
        apiKey: keys.openrouterKey,
        timeoutMs: 6000,
      });
      const passProb = noulProb(gradeRes.answers, "pass", 0);
      const passed = passProb >= 0.5 && kwHit;
      const hitTargetAdapter = (res.telemetry?.adapters_used || []).includes(item.adapter);

      console.log(
        `  [${passed ? "PASS" : "FAIL"}] ${item.id} (${item.adapter.padEnd(16)}) ` +
        `wall=${String(res.telemetry.total_ms).padStart(4)}ms cogs=$${res.telemetry.total_cost_usd.toFixed(5)} ` +
        `kept=${res.telemetry.kept_sources}/${res.telemetry.raw_sources} ` +
        `quotes=${res.verified.verification.quotes_verified}/${res.verified.verification.quotes_checked} ` +
        `tok~${res.telemetry.returned_tokens_est} adapter_hit=${hitTargetAdapter} (p=${passProb.toFixed(2)})`
      );
      return {
        id: item.id,
        expected_adapter: item.adapter,
        adapters_used: res.telemetry.adapters_used,
        adapter_hit: hitTargetAdapter,
        passed,
        pass_prob: Number(passProb.toFixed(3)),
        kw_hit: kwHit,
        wall_ms: res.telemetry.total_ms,
        fanout_ms: res.telemetry.fanout_ms,
        gate1_ms: res.telemetry.gate1_ms,
        gate2_ms: res.telemetry.gate2_ms,
        ember_ms: res.telemetry.ember_ms,
        cost_usd: res.telemetry.total_cost_usd,
        raw_sources: res.telemetry.raw_sources,
        kept_sources: res.telemetry.kept_sources,
        returned_tokens_est: res.telemetry.returned_tokens_est,
        quotes_verified: res.verified.verification.quotes_verified,
        quotes_checked: res.verified.verification.quotes_checked,
        answer_preview: ans.slice(0, 220),
      };
    },
    concurrency
  );

  const summary = {
    suite: "structured_eval",
    n: rows.length,
    accuracy_pct: Number(((rows.filter((r) => r.passed).length / rows.length) * 100).toFixed(1)),
    adapter_routing_hit_pct: Number(((rows.filter((r) => r.adapter_hit).length / rows.length) * 100).toFixed(1)),
    p50_wall_ms: Math.round(median(rows.map((r) => r.wall_ms))),
    p95_wall_ms: Math.round(percentile(rows.map((r) => r.wall_ms), 95)),
    avg_wall_ms: Math.round(rows.reduce((a, r) => a + r.wall_ms, 0) / rows.length),
    avg_cost_usd: Number((rows.reduce((a, r) => a + r.cost_usd, 0) / rows.length).toFixed(5)),
    avg_returned_tokens: Math.round(rows.reduce((a, r) => a + r.returned_tokens_est, 0) / rows.length),
    avg_noise_dropped_pct: Number(
      (
        (rows.reduce((a, r) => a + Math.max(0, r.raw_sources - r.kept_sources), 0) /
          Math.max(1, rows.reduce((a, r) => a + r.raw_sources, 0))) *
        100
      ).toFixed(1)
    ),
    quote_verification_pct: Number(
      (
        (rows.reduce((a, r) => a + r.quotes_verified, 0) /
          Math.max(1, rows.reduce((a, r) => a + r.quotes_checked, 0))) *
        100
      ).toFixed(1)
    ),
    rows,
  };

  fs.mkdirSync(path.join(ROOT, "bench", "results"), { recursive: true });
  const outPath = path.join(ROOT, "bench", "results", "structured-eval-summary.json");
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log("\nStructured Eval Summary:", JSON.stringify({ ...summary, rows: undefined }, null, 2));
  console.log(`Saved -> ${outPath}`);
}

async function runNaiveHard20() {
  const dsPath = datasetFlag || path.join(BENCH_DIR, "landscapebench-2026.12-naive-hard20.jsonl");
  if (!fs.existsSync(dsPath)) {
    throw new Error(
      `Dataset not found at ${dsPath}. Pass --dataset <path> (or set FALCONET_BENCH_DIR), or run the open suites: npm run bench:structured, npm run bench:simpleqa, or npm run bench:frames.`
    );
  }
  const items = readJsonl(dsPath);
  const slice = limit > 0 ? items.slice(0, limit) : items;

  console.log(`\n=== Running naive-hard20 (${slice.length} questions, arm=${arm}, mode=${mode}, useL1=${useL1}, concurrency=${concurrency}) ===`);

  const rows = await runPool(
    slice,
    async (item) => {
      if (arm === "falconet") {
        const res = await ask({ question: item.indirect_prompt, mode, useL1, bypassCache: true });
        const grade = await gradeWithJev(item, res.formatted);
        const l1Hits = (res.telemetry.adapter_stats || []).find((a) => a.adapter === "trueground_l1")?.hits || 0;
        console.log(
          `  ${item.id} [${item.coverage_bucket.padEnd(13)}] score=${String(grade.weighted_pct).padStart(5)}% ` +
          `wall=${String(res.telemetry.total_ms).padStart(5)}ms cogs=$${res.telemetry.total_cost_usd.toFixed(5)} ` +
          `kept=${res.telemetry.kept_sources}/${res.telemetry.raw_sources} l1=${l1Hits} hop2=${res.telemetry.hop2_ran ? "Y" : "N"} ` +
          `ever=${res.telemetry.evergreen_direct ? "Y" : "N"} tok~${res.telemetry.returned_tokens_est}`
        );
        return {
          id: item.id,
          bucket: item.coverage_bucket,
          topic: item.meta?.topic_short || "",
          weighted_pct: grade.weighted_pct,
          checks: grade.checks,
          wall_ms: res.telemetry.total_ms,
          fanout_ms: res.telemetry.fanout_ms,
          gate1_ms: res.telemetry.gate1_ms,
          gate2_ms: res.telemetry.gate2_ms,
          ember_ms: res.telemetry.ember_ms,
          hop2_ran: res.telemetry.hop2_ran,
          evergreen_direct: Boolean(res.telemetry.evergreen_direct),
          l1_hits: l1Hits,
          keenable_keyless: Boolean(res.telemetry.keenable?.keyless),
          cost_usd: res.telemetry.total_cost_usd,
          raw_sources: res.telemetry.raw_sources,
          kept_sources: res.telemetry.kept_sources,
          returned_tokens_est: res.telemetry.returned_tokens_est,
          quotes_verified: res.verified.verification.quotes_verified,
          quotes_checked: res.verified.verification.quotes_checked,
        };
      } else {
        const run = await runOpusWithFalconetMcp(item.indirect_prompt);
        const grade = await gradeWithJev(item, run.final_answer);
        console.log(
          `  ${item.id} [${item.coverage_bucket.padEnd(13)}] score=${String(grade.weighted_pct).padStart(5)}% ` +
          `wall=${String(run.wall_ms).padStart(5)}ms opus_tok=${run.total_tokens} (noncache=${run.non_cache_tokens}, mcp_ret~${run.mcp_returned_tokens_est}) ` +
          `mcp_calls=${run.mcp_calls} opus_$=${run.opus_cost_usd.toFixed(4)}`
        );
        return {
          id: item.id,
          bucket: item.coverage_bucket,
          topic: item.meta?.topic_short || "",
          weighted_pct: grade.weighted_pct,
          checks: grade.checks,
          wall_ms: run.wall_ms,
          total_tokens: run.total_tokens,
          non_cache_tokens: run.non_cache_tokens,
          input_tokens: run.input_tokens,
          output_tokens: run.output_tokens,
          mcp_calls: run.mcp_calls,
          mcp_returned_tokens_est: run.mcp_returned_tokens_est,
          turns: run.turns,
          opus_cost_usd: run.opus_cost_usd,
          ok: run.ok,
        };
      }
    },
    concurrency
  );

  const shifted = rows.filter((r) => r.bucket !== "control");
  const inCov = rows.filter((r) => r.bucket === "in_coverage");
  const blind = rows.filter((r) => r.bucket === "blind_sampled");
  const evergreen = rows.filter((r) => r.bucket === "control");
  const avg = (arr, fn) => (arr.length ? arr.reduce((a, x) => a + fn(x), 0) / arr.length : 0);

  // Optional baseline summary comparison if present in BENCH_DIR
  let opusBaseline = null;
  try {
    const baseSummary = JSON.parse(fs.readFileSync(path.join(BENCH_DIR, "naive-hard20-summary.json"), "utf8"));
    opusBaseline = {
      opus55_web10: baseSummary.opus55?.byArm?.web_10,
      opus55_tg_web2: baseSummary.opus55?.byArm?.tg_web_2,
      ember11_web10: baseSummary.ember11?.byArm?.web_10,
      ember11_tg_web2: baseSummary.ember11?.byArm?.tg_web_2,
    };
  } catch {}

  const summary = {
    suite: "naive-hard20",
    arm,
    mode,
    use_l1: useL1,
    n: rows.length,
    accuracy_all20_pct: Number(avg(rows, (r) => r.weighted_pct).toFixed(1)),
    accuracy_shifted16_pct: Number(avg(shifted, (r) => r.weighted_pct).toFixed(1)),
    accuracy_in_coverage8_pct: Number(avg(inCov, (r) => r.weighted_pct).toFixed(1)),
    accuracy_blind8_pct: Number(avg(blind, (r) => r.weighted_pct).toFixed(1)),
    accuracy_evergreen4_pct: Number(avg(evergreen, (r) => r.weighted_pct).toFixed(1)),
    avg_wall_s: Number((avg(rows, (r) => r.wall_ms) / 1000).toFixed(2)),
    p50_wall_s: Number((median(rows.map((r) => r.wall_ms)) / 1000).toFixed(2)),
    p95_wall_s: Number((percentile(rows.map((r) => r.wall_ms), 95) / 1000).toFixed(2)),
    ...(arm === "falconet"
      ? {
          avg_cost_usd: Number(avg(rows, (r) => r.cost_usd).toFixed(5)),
          avg_returned_tokens: Math.round(avg(rows, (r) => r.returned_tokens_est)),
          hop2_rate_pct: Number(((rows.filter((r) => r.hop2_ran).length / rows.length) * 100).toFixed(1)),
          avg_noise_dropped_pct: Number(
            (
              (rows.reduce((a, r) => a + Math.max(0, r.raw_sources - r.kept_sources), 0) /
                Math.max(1, rows.reduce((a, r) => a + r.raw_sources, 0))) *
              100
            ).toFixed(1)
          ),
          quote_verification_pct: Number(
            (
              (rows.reduce((a, r) => a + r.quotes_verified, 0) /
                Math.max(1, rows.reduce((a, r) => a + r.quotes_checked, 0))) *
              100
            ).toFixed(1)
          ),
        }
      : {
          avg_opus_total_tokens: Math.round(avg(rows, (r) => r.total_tokens)),
          avg_opus_non_cache_tokens: Math.round(avg(rows, (r) => r.non_cache_tokens)),
          avg_mcp_returned_tokens: Math.round(avg(rows, (r) => r.mcp_returned_tokens_est)),
          avg_mcp_calls: Number(avg(rows, (r) => r.mcp_calls).toFixed(2)),
          avg_opus_cost_usd: Number(avg(rows, (r) => r.opus_cost_usd).toFixed(4)),
        }),
    baseline_reference: opusBaseline,
    rows,
  };

  fs.mkdirSync(path.join(ROOT, "bench", "results"), { recursive: true });
  const suffix = tagFlag ? `-${tagFlag}` : arm === "falconet" ? (useL1 ? "-l1" : "-nol1") : "";
  const outPath = path.join(ROOT, "bench", "results", `naive-hard20-${arm}-${mode}${suffix}.json`);
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log("\nSummary:", JSON.stringify({ ...summary, baseline_reference: undefined, rows: undefined }, null, 2));
  if (opusBaseline?.opus55_web10) {
    console.log("Recorded Baseline Opus 5.5 web_10:", {
      accuracy_all20_pct: opusBaseline.opus55_web10.accuracy_all20_pct,
      accuracy_shifted16_pct: opusBaseline.opus55_web10.accuracy_shifted16_pct,
      avg_total_tokens: opusBaseline.opus55_web10.avg_total_tokens,
      avg_latency_s: opusBaseline.opus55_web10.avg_latency_s,
      avg_cost_usd: opusBaseline.opus55_web10.avg_cost_usd,
    });
  }
  console.log(`Saved -> ${outPath}`);
}

if (suite === "structured") {
  await runStructuredSuite();
} else {
  await runNaiveHard20();
}
