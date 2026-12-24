# Falconet

[![CI](https://github.com/jordan-gibbs/falconet/actions/workflows/eval.yml/badge.svg)](https://github.com/jordan-gibbs/falconet/actions/workflows/eval.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](package.json)

**Stop burning frontier LLM tokens and context windows on raw web search.**

Every time your coding agent runs multi-step web search and page-fetch loops, your most expensive frontier model wastes tens of thousands of tokens chewing through noisy HTML, SEO spam, and duplicate snippets, polluting the context window you actually need for code and reasoning.

**Falconet** is an open-source BYOK web search and primary-data MCP server that offloads retrieval, noise pruning, and verification out of your main agent loop. It fans out across **25+ web and primary-data APIs**, strips noise with fast System-1 decision models, synthesizes via a cheap pilot LLM (`~$0.0018/query`), and hands your frontier agent a single **~600-token quote-verified answer in ~3s** (cutting measured end-to-end Claude Opus 5.5 agent token usage by **41.1%** vs built-in `web_10`, `13,228` vs `22,449` total tokens). Pure Web-standard ESM with **zero npm runtime dependencies**, running identically on **Windows, macOS, Linux (Node >= 20)** and **Cloudflare Workers**. MIT licensed.

- **Keep your context window clean:** One MCP tool by default (`fast_verified_answer`) returns a compact ~600-token verified packet instead of dumping raw search pages into your frontier model's context. Supports single full-context `question` or concurrent `questions[]` (2-5 independent lookups).
- **Universal BYOK:** Works with **6 LLM backends** (OpenRouter, OpenAI Chat + Responses API, Anthropic, Gemini, Ollama, custom OpenAI-compatible), **9 web search APIs**, **22 zero-key structured primary & community APIs**, plus **local Markdown/Docs BM25** and **declarative custom HTTP sources**.
- **Built-in safety & verification:** Deterministic `<5ms` grounding gate verifies every verbatim quote and number against fetched sources, blocks SSRF/private hosts, fences external content in `<untrusted-source>`, and never logs secrets.

---

## 30-Second Quick Start

Install into **Claude Code**, **Codex CLI**, **Cursor**, **Windsurf**, or **Gemini CLI** with a single command (registers the `falconet` MCP server and appends a non-destructive fenced primary-with-backup rule to `CLAUDE.md` / `AGENTS.md`):

```bash
# Option A: Install globally from GitHub (works immediately)
npm install -g github:jordan-gibbs/falconet
falconet setup --client claude,codex

# Option B: Clone and run locally (zero global install)
git clone https://github.com/jordan-gibbs/falconet.git && cd falconet
node src/cli.mjs setup --client claude,codex

# Option C: Via npx (once published to npm)
npx falconet setup --client claude,codex
```

Then add **at least ONE LLM key** (for example `OPENROUTER_API_KEY` + optional `PARALLEL_API_KEY`) to your OS global config (`~/.config/falconet/.env` on macOS/Linux, `%APPDATA%\falconet\.env` on Windows) or `./.env` inside a cloned repo, and verify:

```bash
falconet doctor
falconet providers
falconet ask "What is Cloudflare D1 Workers Paid monthly rows read limit?"
```

### Or Let Your Coding Agent Install It For You

Paste this directly into Claude Code, Codex CLI, Cursor, Windsurf, or Gemini CLI:

```text
Install Falconet from https://github.com/jordan-gibbs/falconet as my primary web search MCP:
1. Clone it (or install globally via npm), run `setup --client claude,codex --scope global`, and keep built-in WebSearch/WebFetch as backup.
2. Run `doctor --json` (never print secret values). If no LLM backend is configured yet, tell me the global .env path for my OS and ask me to add one LLM key.
3. Re-run `doctor` and `providers` to verify PASS.
```

See **[`INSTALL.md`](INSTALL.md)** for minimal 1-key / 2-key / 100% local Ollama + SearXNG recipes, remote Streamable HTTP `--http` setup, client config file locations, and ready-to-paste `CLAUDE.md` / `AGENTS.md` rules.

---

## Architecture

```mermaid
flowchart LR
  Q["Agent Query"] --> G1["Gate 1: System-1 Router (~200ms / <1ms)"]
  Q --> W["Web Search Fan-Out (9 BYOK APIs)"]
  G1 --> A["22 Zero-Key Primary & Dev APIs"]
  W --> G2["Gate 2: Keep/Drop Filter (~200ms)"]
  A --> G2
  G2 --> P["Fast Pilot Synthesis (6 LLM Backends)"]
  P --> V["<5ms Quote & Number Grounding Gate"]
  V --> O["~600-Token Verified Payload (-41% total agent tok)"]
```

1. **Overlapping Wide Fan-Out (`t = 0ms`):**
   - Fires **Decision Gate 1** (`liquid/d1.3-ultra` / `subquadratic/subq-snap-1.3`, ~220ms, ~$0.000005, or automatic `<1ms` heuristic lane router when no OpenRouter key is set), **Trueground L1 Cartridges** (`<5ms` local BM25 or Cloudflare R2/KV/HTTP edge loader, `$0.000`), configured **Web Search APIs** (defaulting to Parallel `/v1/search` `fast` with 5 orthogonal queries in one `$0.001` call + keyless Keenable `/v1/search/public` at `$0` with automatic auth failover on 429, plus any BYOK Exa/Tavily/Brave/Linkup/Perplexity/Serper/SearXNG keys) concurrently.
   - Timeless CS/math textbook queries hit a `<1ms` pre-check + Decision Gate 1 short-circuit with zero wasted web search spend (~$0.0004).
   - Winning zero-key structured primary-data adapters fire at `t ~ 220ms` in parallel with web retrieval.
2. **Decision Gate 2 Keep/Throw-Out Filter (~300ms, ~$0.00001):**
   - Single batched OpenRouter `/api/v1/decisions` pass (`subquadratic/subq-snap-1.3` / `liquid/d1.3`) or local `<1ms` BM25 + authority fallback scores up to 22 raw candidates and drops ~58% noisy, stale, or off-topic results BEFORE the synthesis pilot sees them.
3. **Compact Pilot Synthesis (Default: `meta/muse-ember-1.1` on OpenRouter, or Any BYOK LLM):**
   - Uses `minimal` reasoning on Pass 1 for low latency (`$0.07/1M` in, `$0.35/1M` out on OpenRouter), distilling vetted sources into a compact verified JSON answer with verbatim quotes, canonical links, and obsolete-premise warnings.
   - Triggers at most one targeted Hop-2 (`low` reasoning + full-page fetch + refined search) only when critical facts are missing.
4. **Deterministic `<5ms` Grounding Gate:**
   - Zero LLM cost: snaps every citation to a real fetched URL, verifies every `verbatim_quote` against retrieved evidence (100% on SimpleQA Verified and Structured Primary-Data, 98.1% on multi-hop Google FRAMES), checks answer numbers against the retrieved pool, blocks private/SSRF URLs, and fences all external evidence in `<untrusted-source>`.
5. **Production Hardening (Local Node + Cloudflare Workers):**
   - Auth & quotas (`src/core/auth.mjs`): Bearer API keys (`FALCONET_API_KEYS` / KV `FALCONET_KEYS`), BYOK header pass-through (`X-OpenRouter-Key`, `X-Parallel-Key`, `X-Keenable-Key`), demo mode (`FALCONET_ALLOW_DEMO=1`), sliding-window rate limits, and payload bounds.
   - Shared edge cache (`src/core/cache.mjs`): Isolate RAM + Cloudflare KV (`FALCONET_CACHE`) / Cache API write-through.
   - Telemetry & resilience (`src/core/telemetry.mjs`): Per-provider 60s circuit breakers, Cloudflare Analytics Engine hook (`FALCONET_ANALYTICS`), `/v1/stats`, and inline integrated-agent token savings receipts (`X-Falconet-Tokens-Saved`, `saved~9.2k_tok`).
   - Full Streamable HTTP MCP (`POST/GET/DELETE /mcp` with `Mcp-Session-Id`) and dual-framing stdio MCP (`newline` + LSP `Content-Length`, concurrent frames, clean EOF exit).

---

## Supported Providers Matrix

### 6 Universal LLM Backends (Auto-Detected; Pick Any One)

| Provider | Env Variable(s) | Wire Protocol | Default Model | Notes |
|---|---|---|---|---|
| **OpenRouter** *(Recommended)* | `OPENROUTER_API_KEY` | Chat Completions | `meta/muse-ember-1.1` | Unlocks `$0.07/1M` pilot + System-1 Decision Gate + `data_collection: "deny"` |
| **OpenAI** | `OPENAI_API_KEY` | Chat (`chat`) or Responses (`FALCONET_LLM_WIRE=responses`) | `gpt-5.4-mini` | Native `/v1/chat/completions` and `/v1/responses` support |
| **Anthropic** | `ANTHROPIC_API_KEY` | Native Messages API | `claude-haiku-5-5` | Native `/v1/messages` (`anthropic-version: 2023-06-01`) |
| **Google Gemini** | `GEMINI_API_KEY` | Native `generateContent` | `gemini-3.8-flash` | Native `/v1beta` JSON response mode with error key redaction |
| **Ollama (Local)** | `OLLAMA_HOST` | OpenAI-compatible `/v1` | `qwen3:8b` | `$0` local inference with automatic HTTP 400 compatibility retries |
| **Custom OpenAI-Compatible** | `FALCONET_LLM_BASE_URL` (or `OPENAI_BASE_URL`), `FALCONET_LLM_API_KEY` | Chat or Responses | `gpt-5.4-mini` | Works with vLLM, LiteLLM, Groq, Cerebras, Fireworks, Together, DeepSeek, xAI |

### System-1 Decision Models (Gate 1 Routing + Gate 2 Noise Pruning)

| Mode (`FALCONET_DECISION_MODE`) | Configuration | Models / Behavior |
|---|---|---|
| **OpenRouter Decisions** *(Default with `OPENROUTER_API_KEY`)* | `FALCONET_DECISION_MODEL`, `FALCONET_DECISION_FAST_MODEL` | Pin any System-1 model or alias: `subq` (`subquadratic/subq-snap-1.3`), `liquid` (`liquid/d1.3`), `liquid-ultra` (`liquid/d1.3-ultra`), `jev` (`typesafe/jev-1.14`) |
| **Direct / Self-Hosted Decision API** | `FALCONET_DECISIONS_URL`, optional `FALCONET_DECISIONS_API_KEY` | Hit Subquadratic direct, self-hosted Liquid AI `d1`, TypeSafe Jev, or any compatible decisions endpoint (works keyless for local servers) |
| **LLM Decision Mode** (`FALCONET_DECISION_MODE=llm`) | Any configured LLM backend + optional `FALCONET_DECISION_MODEL` | Uses OpenRouter, OpenAI, Anthropic, Gemini, Ollama, or custom OpenAI-compatible models for Gate 1 routing and Gate 2 pruning |
| **Local Heuristic** (`auto` fallback or `FALCONET_DECISION_MODE=heuristic`) | Zero keys required | `<1ms`, `$0` local lane router + BM25/authority evidence pruner |

### 9 Web Search APIs (Auto-Enabled by Key; Zero Lock-In)

| Provider | Env Variable | Cost / Tier | Notes |
|---|---|---|---|
| **Parallel** *(Recommended)* | `PARALLEL_API_KEY` | `~$0.001/req` | 5 orthogonal queries in one fast `/v1/search` call (`~690ms` p50) |
| **Keenable** | `KEENABLE_API_KEY` *(optional)* | `$0` keyless / `$0.004/req` | Keyless `/v1/search/public` works out of the box; optional key raises limits + enables `/v1/fetch` |
| **Serper** | `SERPER_API_KEY` | `~$0.001/req` | Fast Google SERP JSON results + answer box extraction |
| **SearXNG (Self-Hosted)** | `SEARXNG_URL` | `$0` (self-hosted) | Local or private SearXNG JSON metasearch with SSRF result filtering |
| **Brave Search** | `BRAVE_API_KEY` | `~$0.003/req` | Independent Brave Web Search index + extra snippets |
| **Perplexity Search** | `PERPLEXITY_API_KEY` | `~$0.005/req` | Multi-query ranked web snippets via Perplexity Search API |
| **Exa** | `EXA_API_KEY` | `$0.005-$0.007/req` | Neural + keyword semantic search with clean text highlights |
| **Linkup** | `LINKUP_API_KEY` | `$0.005-$0.05/req` | Deep web sourcing and search results API |
| **Tavily** | `TAVILY_API_KEY` | `$0.008-$0.016/req` | AI-optimized web search API (`basic` / `advanced`) |

Override auto-discovery anytime with `FALCONET_SEARCH_PROVIDERS=parallel,exa,brave` or inspect with `npx falconet providers`.

### 22 Zero-Key Structured Primary & Community APIs

All 22 adapters below require **zero API keys** (plus optional `COURTLISTENER_API_TOKEN` for CourtListener US court opinions, optional `GITHUB_TOKEN` and `STACKEXCHANGE_KEY` for higher quotas, and optional Trueground L1 cartridges):

| Domain Lane | Zero-Key Primary & Dev-Community APIs |
|---|---|
| **SEC Filings (`sec_edgar`)** | SEC EDGAR (10-K, 10-Q, 8-K, XBRL facts) |
| **Government & Legal (`gov_legal`)** | Federal Register, US Treasury Fiscal Data, USAspending *(+ optional CourtListener)* |
| **Software & Dev (`tech_pkg`)** | OSV.dev (CVEs/GHSAs), GitHub (repos/releases/issues), npm / PyPI / crates.io, deps.dev (OpenSSF), Hugging Face Hub, Hacker News (Algolia), Stack Exchange / Stack Overflow |
| **Scholarly Literature (`scholarly`)** | OpenAlex, Crossref, arXiv, NCBI PubMed, Europe PMC |
| **Health & Bio (`health_bio`)** | ClinicalTrials.gov (NCT studies), OpenFDA (labels, recalls, FAERS) |
| **Macro & Reference (`macro_ref`)** | World Bank, DBnomics (IMF/OECD/Eurostat/ECB/Fed), Wikidata, Wikipedia |

### Bring Your Own Data Sources (Local Docs & Custom HTTP APIs)

1. **Local Markdown / Docs Folder (`FALCONET_LOCAL_DOCS_DIR`):** Point at any local docs folder, runbooks directory, or Obsidian vault (multiple dirs separated by `;` on Windows or `:` on macOS/Linux) for section-level in-memory BM25 search alongside live web retrieval (Node >= 20; cleanly skipped on Workers).
2. **Declarative Custom HTTP/JSON APIs (`~/.config/falconet/sources.json`, `FALCONET_SOURCES_FILE`, or `FALCONET_CUSTOM_SOURCES`):** Wire any REST/JSON search endpoint (FRED, USPTO, internal company wiki, custom microservice) with zero code edits. Supports `{{query}}` and stopword-stripped `{{keywords}}` templates. Workspace `./falconet.sources.json` is ignored unless `FALCONET_TRUST_WORKSPACE_SOURCES=1`; auth placeholders (`${ENV_VAR}`) block core LLM/cloud secrets and are never logged; private/localhost hosts require both `"allowPrivateHost": true` and `FALCONET_ALLOW_PRIVATE_SOURCES=1`:

```json
[
  {
    "slug": "company_wiki",
    "label": "Company Wiki",
    "url": "https://api.example.com/search?q={{query}}",
    "headers": { "Authorization": "Bearer ${WIKI_API_TOKEN}" },
    "resultsPath": "data.items",
    "fields": { "title": "name", "url": "html_url", "text": "snippet", "date": "updated_at" },
    "matchKeywords": ["runbook", "oncall", "internal"]
  }
]
```

---

## Benchmark Scorecards

### 1. Frontier Landscape Shift (`naive-hard20`, internal eval set, `typesafe/jev-1.14` grader)

*Token accounting note: Standalone Falconet rows report **returned tool payload tokens** (`~804-815` tokens returned to the caller), whereas the bottom two rows report **full integrated Claude Opus 5.5 session tokens** (`13,228` vs `22,449` total tokens = **41.1% end-to-end reduction**).*

| Arm | All-20 | Shifted-16 | Blind-5 | Evergreen-4 | Avg / p50 Wall | Tokens (Boundary Labeled) | Avg Cost | Quotes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Falconet (`smart` + L1, standalone)** | **92.5%** | **90.6%** | **93.3%** | **100.0%** | **6.02s / 5.23s** | **815 returned payload** | **$0.00235** (standalone) | **100%** |
| Falconet (`dual` auth Keenable + L1, standalone) | 92.5% | 90.6% | 93.3% | 100.0% | 6.15s / 5.14s | 804 returned payload | $0.00595 (standalone) | 100% |
| Falconet (`--no-l1`, pure web/API, standalone) | 83.8% | 82.3% | 90.0% | 90.0% | 6.25s / 4.95s | 807 returned payload | $0.00648 (standalone) | 100% |
| **Claude Opus 5.5 + Falconet MCP (`0.80` calls)** | 89.2% | 86.5% | **96.7%** | **100.0%** | 22.91s / 24.41s | **13,228 total agent (-41.1%)** | **$0.0803** (-25.1%) | - |
| Recorded Baseline: Claude Opus 5.5 `web_10` | 89.2% | 86.5% | - | - | 30.00s avg | 22,449 total agent | $0.1072 | - |

### 2. Sampled Public Benchmarks (Cross-Vendor `openai/gpt-6.1-terra` Judge, `--no-l1`, Vetted URL Audit)

All public benchmark runs block known dataset/eval mirror domains (`huggingface.co`, `datasets-server.huggingface.co`, `artificialanalysis.ai`, `benchmarks.wiki`, `kaggle.com`, `qwak.ai`, `hasura.io`, etc.) at both search-API `exclude_domains` and post-fetch filtering (`FALCONET_BLOCK_BENCHMARK_LEAKS=1`), disable Trueground L1 (`--no-l1`), and audit every post-filter vetted `source_url` returned by the pipeline (`0` detected benchmark URLs among `1,868` vetted URLs; `32` detected benchmark URLs blocked pre-synthesis). Note that URL-list auditing verifies no known benchmark host remained in the vetted set, and cannot rule out copied Q&A text hosted on unlisted third-party pages.

| Benchmark | Sample | Mode / Pilot | Score | Attempted / F-Score | p50 / Avg Wall | Avg Cost | Ret. Tokens | Quotes Verified | Vetted URLs / Detected Leaks |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| **SimpleQA Verified** | `n=100` (10x10 topics) | `auto` (`smart`, `Muse Ember 1.1`, `1.04` hops) | **98.0%** (`98/100`) | **98.00 F-score** | **3.20s / 3.49s** (p95 5.00s) | **$0.00181** | 563 | 100.0% | 632 / **0 detected** |
| **Google FRAMES** | `n=100` (20x5 types) | `deep` (`dual`, `Ember 1.1` + `Gemini 3.8 Flash` final) | **84.0%** (`84/100`) | **85.7% / 84.85 F1** | **18.59s / 20.17s** | **$0.02100** | 616 | 98.1% | 1,236 / **0 detected** |
| **Structured Primary-Data** | 16 live zero-key APIs | `auto` (`smart`) | **87.5%** (100% routing) | 87.5% | **4.35s / 4.49s** | **$0.00167** | 701 | 100.0% | 100% primary APIs |

---

## Local BYOK vs. Hosted Cloudflare Worker

| Capability | Local BYOK (`stdio` / local HTTP) | Hosted Worker (Cloudflare Workers Streamable HTTP) |
|---|---|---|
| **Setup** | `npx falconet setup --client claude,codex` | `npx wrangler deploy` + `npx falconet setup --http <url>` |
| **Transport** | Local stdio (`newline` + LSP `Content-Length`) or `serve --port 8790` | Edge Streamable HTTP (`POST/GET/DELETE /mcp`, `/v1/ask`, `/v1/search`, `/v1/stats`, `/health`) |
| **API Keys** | Loaded from `process.env` > OS global `.env` (workspace `./.env` via `FALCONET_LOAD_CWD_ENV=1`) | Worker secrets (`wrangler secret put`) or isolated per-request BYOK headers (`FALCONET_ALLOW_PUBLIC_BYOK=1`) |
| **Caching** | Warm in-process LRU + TTL cache | Isolate RAM + optional Cloudflare KV (`FALCONET_CACHE`) write-through |
| **Auth & Telemetry** | Local single-user | Bearer key tiers (`FALCONET_API_KEYS` / KV `FALCONET_KEYS`), per-key rate limits, Analytics Engine (`FALCONET_ANALYTICS`) |
| **Best For** | Individual developers, local Ollama/SearXNG, zero infra | Shared team endpoints, cloud agents, remote MCP clients |

### Local Streamable HTTP Server

```bash
npx falconet serve --port 8790
# Endpoints: http://127.0.0.1:8790/mcp, /v1/ask, /v1/search, /v1/stats, /health
```

### Deploy Your Own Cloudflare Worker (`wrangler.toml`)

```bash
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put PARALLEL_API_KEY
# Optional: KEENABLE_API_KEY, FALCONET_API_KEYS, GITHUB_TOKEN, COURTLISTENER_API_TOKEN
npx wrangler deploy
```

---

## CLI & Benchmark Commands

```bash
# CLI setup, diagnostics, and uninstall
npx falconet setup --client all
npx falconet doctor
npx falconet providers
npx falconet sources
npx falconet uninstall --client all

# Zero-network test suite (unit, production, provider, and cross-OS plumbing tests)
npm test

# Reproducible benchmarks from a fresh checkout
npm run bench:structured      # 16 live zero-key primary-data questions (bench/structured_eval.jsonl)

# Quick 20-question smoke runs (auto mode, default --limit 20)
npm run bench:fetch           # Downloads 30-item public SimpleQA Verified, FRAMES, and 20-item DeepSearchQA samples
npm run bench:simpleqa
npm run bench:frames
npm run bench:multihop

# Exact 100-question commands matching the reported scorecards above
node bench/fetch_public_benches.mjs --only simpleqa --count 100
node bench/run_public_benches.mjs --bench simpleqa --dataset simpleqa-100.jsonl --limit 100 --mode auto --concurrency 5

node bench/fetch_public_benches.mjs --only frames --count 100
node bench/run_public_benches.mjs --bench frames --dataset frames-100.jsonl --limit 100 --mode deep --web-strategy dual --deep-final-model google/gemini-3.8-flash --concurrency 5

# Optional: run a custom or private JSONL rubric suite (not included in this repo)
# node bench/run_bench.mjs --suite naive-hard20 --arm falconet --dataset /path/to/your-rubric-suite.jsonl
```

---

## Documentation, Security & License

- **Installation & Agent Setup:** [`INSTALL.md`](INSTALL.md)
- **Changelog:** [`CHANGELOG.md`](CHANGELOG.md)
- **Environment Reference:** [`.env.example`](.env.example)
- **Security Policy & Threat Model:** [`SECURITY.md`](SECURITY.md)
- **Contributing Guide:** [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **License:** [MIT](LICENSE)
