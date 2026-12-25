# Falconet

[![npm version](https://img.shields.io/npm/v/falconet.svg)](https://www.npmjs.com/package/falconet)
[![CI](https://github.com/jordan-gibbs/falconet/actions/workflows/eval.yml/badge.svg)](https://github.com/jordan-gibbs/falconet/actions/workflows/eval.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](package.json)

**Stop burning frontier LLM tokens and context windows on raw web search.**

Every time your coding agent runs multi-step web search and page-fetch loops, your most expensive frontier model wastes tens of thousands of tokens chewing through noisy HTML, SEO spam, and duplicate snippets, polluting the context window you actually need for code and reasoning.

**Falconet** is an open-source BYOK web search and primary-data MCP server that offloads retrieval, noise pruning, and verification out of your main agent loop. It fans out across **25+ web and primary-data APIs**, drops noise with fast System-1 decision models, synthesizes via a cheap pilot LLM (`~$0.0018/query`), and hands your frontier agent a single **~600-token quote-verified answer in ~3s**. Pure Web-standard ESM with **zero npm runtime dependencies**, running identically on **Windows, macOS, Linux (Node >= 20)** and **Cloudflare Workers**. MIT licensed.

- **Keep your context window clean:** One MCP tool by default (`fast_verified_answer`) returns a compact verified packet instead of dumping raw search pages into your frontier model's context. Supports single full-context `question` or concurrent `questions[]` (2-5 independent lookups).
- **Universal BYOK:** Works with **6 LLM backends**, **9 web search APIs**, **22 zero-key structured primary & dev-community APIs**, plus **local Markdown/Docs BM25** and **declarative custom HTTP sources**.
- **Deterministic safety & grounding:** `<5ms` zero-LLM verifier checks verbatim quotes and numbers against fetched evidence, blocks IPv4/IPv6 SSRF and private hosts, fences external content in `<untrusted-source>`, and never logs secrets.

---

## 30-Second Quick Start

Install into **Claude Code**, **Codex CLI**, **Cursor**, **Windsurf**, or **Gemini CLI** with one command (registers the `falconet` MCP server and appends a fenced primary-with-backup search rule to `CLAUDE.md` / `AGENTS.md`):

```bash
# Option A: Zero-install via npx (fastest)
npx -y falconet setup --client claude,codex --npx

# Option B: Install globally from npm
npm install -g falconet
falconet setup --client claude,codex

# Option C: Clone and run locally (zero global install)
git clone https://github.com/jordan-gibbs/falconet.git && cd falconet
node src/cli.mjs setup --client claude,codex
```

Add **at least ONE LLM key** (for example `OPENROUTER_API_KEY` + optional `PARALLEL_API_KEY`) to your OS global config (`~/.config/falconet/.env` on macOS/Linux, `%APPDATA%\falconet\.env` on Windows) or `./.env` inside a cloned repo, then verify:

```bash
# Via npx (Option A) or global install (Option B - drop `npx -y`):
npx -y falconet doctor
npx -y falconet providers
npx -y falconet ask "What is Cloudflare D1 Workers Paid monthly rows read limit?"

# If running from a local clone with zero global install (Option C):
node src/cli.mjs doctor
node src/cli.mjs providers
node src/cli.mjs ask "What is Cloudflare D1 Workers Paid monthly rows read limit?"
```

### Let Your Coding Agent Install It

Paste this into Claude Code, Codex CLI, Cursor, Windsurf, or Gemini CLI:

```text
Install Falconet (https://www.npmjs.com/package/falconet) as my primary web search MCP:
1. Run `npx -y falconet setup --client claude,codex --scope global --npx` to register the MCP server and keep built-in WebSearch/WebFetch as backup.
2. Run `npx -y falconet doctor --json` (never print secret values). If no LLM backend is configured yet, tell me the global .env path for my OS and ask me to add one LLM key.
3. Re-run `npx -y falconet doctor` and `npx -y falconet providers` to verify PASS.
```

See **[`INSTALL.md`](INSTALL.md)** for 1-key / 2-key / 100% local Ollama + SearXNG recipes, remote Streamable HTTP setup, and Cloudflare Workers deployment.

---

## Benchmarks & External References

### 1. Frontier Agent Token Savings (Head-to-Head)

Measured end-to-end on a 20-question post-cutoff engineering freshness suite (`Claude Opus 5.5` driving either built-in web search or Falconet MCP; Falconet arm ran with optional local knowledge cache enabled):

| Agent Setup | Accuracy | Avg Tool Calls | Avg Wall | Total Agent Tokens | Avg Cost |
|---|---:|---:|---:|---:|---:|
| **Claude Opus 5.5 + Falconet MCP** | **89.2%** | **0.80** MCP | **22.91s** | **13,228 (-41.1%)** | **$0.0803 (-25.1%)** |
| Claude Opus 5.5 built-in `web_10` | 89.2% | 2.80 web | 30.00s | 22,449 | $0.1072 |

### 2. SimpleQA Verified (`n=100` Sample vs. Published References)

Falconet was evaluated on a stratified 100-question sample of [Google DeepMind SimpleQA Verified](https://arxiv.org/abs/2509.07968) with local cache disabled (`--no-l1`), benchmark mirror blocking enabled (`FALCONET_BLOCK_BENCHMARK_LEAKS=1`), and cross-vendor `openai/gpt-6.1-terra` grading (`0` detected benchmark URLs among `632` vetted source URLs; `30` detected benchmark URLs blocked pre-synthesis). External rows are independently published reference scores from separate harnesses, sample draws, and judges, shown for cost/accuracy context:

| System | Source / Harness | Sample | Accuracy / F-Score | End-to-End Cost / 1k Queries | Notes |
|---|---|---:|---:|---:|---|
| **Falconet (`auto` / `smart`, `Muse Ember 1.1`)** | **This repo** (`--no-l1`) | `n=100` | **98.0%** (`98.00` F-score) | **$1.81** (`$0.00181/q`) | `3.20s` p50, `563` ret. tokens, `100.0%` quotes verified |
| Parallel Fast + GPT-5.6 Luna | [Parallel Benchmarks](https://parallel.ai/benchmarks) (Sept 2026) | `n=100` | 94.0% | $2.00 | Low-cost agentic search + extract |
| Perplexity + GPT-5.6 Luna | [Parallel Benchmarks](https://parallel.ai/benchmarks) (Sept 2026) | `n=100` | 94.0% | $5.50 | Low-cost search-only agent loop |
| Exa Auto + GPT-5.6 Luna | [Parallel Benchmarks](https://parallel.ai/benchmarks) (Sept 2026) | `n=100` | 91.0% | $7.90 | Low-cost agentic search + extract |
| Tavily + GPT-5.6 Luna | [Parallel Benchmarks](https://parallel.ai/benchmarks) (Sept 2026) | `n=100` | 94.0% | $17.40 | Low-cost agentic search + extract |
| Perplexity + GPT-5.6 Sol | [Parallel Benchmarks](https://parallel.ai/benchmarks) (Sept 2026) | `n=100` | 95.0% | $20.20 | Frontier reasoning agent loop |
| Parallel Advanced + GPT-5.6 Sol | [Parallel Benchmarks](https://parallel.ai/benchmarks) (Sept 2026) | `n=100` | 97.0% | $28.30 | Frontier reasoning agent loop |
| Exa Auto + GPT-5.6 Sol | [Parallel Benchmarks](https://parallel.ai/benchmarks) (Sept 2026) | `n=100` | 91.0% | $35.70 | Frontier reasoning agent loop |
| Tavily + GPT-5.6 Sol | [Parallel Benchmarks](https://parallel.ai/benchmarks) (Sept 2026) | `n=100` | 92.0% | $61.30 | Frontier reasoning agent loop |
| Gemini 2.5 Pro (closed-book, no search) | [arXiv:2509.07968](https://arxiv.org/abs/2509.07968) | `n=1,000` | 55.6 F1 | - | Parametric knowledge baseline |

### 3. Multi-Hop Retrieval (Google FRAMES)

Evaluated with `--no-l1`, `FALCONET_BLOCK_BENCHMARK_LEAKS=1`, and cross-vendor `openai/gpt-6.1-terra` grading (`0` detected benchmark URLs among `1,236` vetted source URLs; `2` blocked pre-synthesis). Note that URL-list auditing confirms no detected benchmark domain remained in the vetted set, and cannot exclude copied Q&A text hosted on unlisted third-party pages.

| System | Source | Sample | Accuracy / F1 | p50 Wall | Avg Cost | Ret. Tokens | Quotes Verified |
|---|---|---:|---:|---:|---:|---:|---:|
| **Falconet (`deep`, `dual`, `Ember 1.1` + `Gemini 3.8 Flash`)** | **This repo** | `n=100` | **84.0%** (`84.85` F1) | 18.59s | $0.02100 | 616 | 98.1% |
| Google FRAMES multi-step RAG pipeline | [arXiv:2409.12941](https://arxiv.org/abs/2409.12941) | `n=824` | 66.0% | - | - | - | - |
| Google FRAMES baseline (no retrieval) | [arXiv:2409.12941](https://arxiv.org/abs/2409.12941) | `n=824` | 40.0% | - | - | - | - |

### 4. Structured Primary-Data Suite (`bench/structured_eval.jsonl`)

`16` live questions across `15` distinct expected zero-key primary APIs (`auto` / `smart`, default runtime with optional local cache enabled on 3 of 16 rows, graded with `typesafe/jev-1.14` / `liquid/d1.3-ultra` rubric + keyword match): **`14/16` (`87.5%`) passed**, **`16/16` (`100%`) adapter routing hits**, **`4.35s` p50**, **`$0.00167/query`**, **`701` returned tokens**, **`100.0%` quotes verified**.

---

## How It Works

```mermaid
flowchart LR
  Q["Agent Query"] --> G1["Gate 1: Router (~200ms / <1ms)"]
  Q --> W["Web Search Fan-Out (9 BYOK APIs)"]
  G1 --> A["22 Zero-Key Primary & Dev APIs"]
  W --> G2["Gate 2: Keep/Drop Filter (~200ms)"]
  A --> G2
  G2 --> P["Fast Pilot Synthesis (6 LLM Backends)"]
  P --> V["<5ms Quote & Number Grounding Gate"]
  V --> O["~600-Token Verified Payload"]
```

1. **Parallel Fan-Out:** Fires a System-1 lane router, configured web search APIs, local docs / custom HTTP sources, and matching zero-key primary APIs concurrently. Timeless textbook questions short-circuit without wasted web calls.
2. **Noise Pruning (Gate 2):** A batched decision-model pass (or `<1ms` local BM25 fallback) scores raw candidates and drops ~58% noisy, duplicate, or off-topic pages before synthesis.
3. **Cheap Pilot Synthesis:** A fast, low-cost pilot LLM (`meta/muse-ember-1.1` by default, or any configured BYOK model) distills vetted evidence into a compact structured JSON packet, triggering at most one targeted follow-up hop when critical facts are missing.
4. **Deterministic `<5ms` Grounding Gate:** Zero-LLM verifier snaps every link to a fetched URL, checks verbatim quotes and numbers against source text, blocks SSRF/private targets, and fences external content in `<untrusted-source>`.

---

## Supported Providers & Data Sources

### 6 Universal LLM Backends (Pick Any One)

| Provider | Env Variable(s) | Wire Protocol | Default Model |
|---|---|---|---|
| **OpenRouter** *(Recommended)* | `OPENROUTER_API_KEY` | Chat Completions | `meta/muse-ember-1.1` |
| **OpenAI** | `OPENAI_API_KEY` | Chat (`chat`) or Responses (`FALCONET_LLM_WIRE=responses`) | `gpt-5.4-mini` |
| **Anthropic** | `ANTHROPIC_API_KEY` | Native Messages API | `claude-haiku-5-5` |
| **Google Gemini** | `GEMINI_API_KEY` | Native `generateContent` (`x-goog-api-key`) | `gemini-3.8-flash` |
| **Ollama (Local)** | `OLLAMA_HOST` | OpenAI-compatible `/v1` | `qwen3:8b` |
| **Custom OpenAI-Compatible** | `FALCONET_LLM_BASE_URL`, `FALCONET_LLM_API_KEY` | Chat or Responses (vLLM, LiteLLM, Groq, Cerebras, DeepSeek, etc.) | `gpt-5.4-mini` |

**System-1 Decision Gate (`FALCONET_DECISION_MODE`):** Uses OpenRouter `/api/v1/decisions` (`subq`, `liquid`, `liquid-ultra`, `jev`), a direct `FALCONET_DECISIONS_URL`, any LLM backend (`llm`), or `<1ms` `$0` local heuristic + BM25 (`heuristic` / automatic fallback).

### 9 Web Search APIs (Auto-Enabled by Key)

| Provider | Env Variable | Typical Cost | Notes |
|---|---|---|---|
| **Parallel** *(Recommended)* | `PARALLEL_API_KEY` | `~$0.001/req` | 5 orthogonal queries in one fast `/v1/search` call |
| **Keenable** | `KEENABLE_API_KEY` *(optional)* | `$0` keyless / `$0.004/req` | Keyless public search works out of the box; optional key adds `/v1/fetch` |
| **Serper** | `SERPER_API_KEY` | `~$0.001/req` | Google SERP JSON + answer box |
| **SearXNG** | `SEARXNG_URL` | `$0` (self-hosted) | Local or private metasearch with SSRF filtering |
| **Brave Search** | `BRAVE_API_KEY` | `~$0.003/req` | Independent Brave index + extra snippets |
| **Perplexity Search** | `PERPLEXITY_API_KEY` | `~$0.005/req` | Multi-query ranked web snippets |
| **Exa** | `EXA_API_KEY` | `$0.005-$0.007/req` | Neural + keyword search with highlights |
| **Linkup** | `LINKUP_API_KEY` | `$0.005-$0.05/req` | Deep web search results API |
| **Tavily** | `TAVILY_API_KEY` | `$0.008-$0.016/req` | AI-optimized search (`basic` / `advanced`) |

Override auto-discovery anytime with `FALCONET_SEARCH_PROVIDERS=parallel,exa,brave` or inspect with `falconet providers`.

### 22 Zero-Key Primary & Dev-Community APIs

All 22 adapters require **zero API keys** (plus optional `GITHUB_TOKEN`, `STACKEXCHANGE_KEY`, and `COURTLISTENER_API_TOKEN`):

| Lane | Zero-Key APIs |
|---|---|
| **SEC Filings** | SEC EDGAR (10-K, 10-Q, 8-K, XBRL facts) |
| **Gov & Legal** | Federal Register, US Treasury Fiscal Data, USAspending *(+ optional CourtListener)* |
| **Software & Dev** | OSV.dev (CVEs/GHSAs), GitHub, npm / PyPI / crates.io, deps.dev, Hugging Face Hub, Hacker News, Stack Exchange / Stack Overflow |
| **Scholarly** | OpenAlex, Crossref, arXiv, NCBI PubMed, Europe PMC |
| **Health & Bio** | ClinicalTrials.gov, OpenFDA (labels, recalls, FAERS) |
| **Macro & Ref** | World Bank, DBnomics, Wikidata, Wikipedia |

### Local Docs & Custom HTTP Sources

- **Local Markdown / Docs (`FALCONET_LOCAL_DOCS_DIR`):** In-memory section-level BM25 over `.md`/`.mdx`/`.txt`/`.rst` folders (optional `.json` via `FALCONET_LOCAL_DOCS_JSON=1`) with symlink containment and sensitive-filename filtering.
- **Declarative Custom HTTP/JSON APIs (`~/.config/falconet/sources.json`, `FALCONET_SOURCES_FILE`, or `FALCONET_CUSTOM_SOURCES`):** Wire internal wikis or REST APIs with `{{query}}` / `{{keywords}}` templates and `${ENV_VAR}` headers (core LLM/cloud secrets are denylisted; workspace `./falconet.sources.json` requires `FALCONET_TRUST_WORKSPACE_SOURCES=1`; private hosts require `allowPrivateHost: true` + `FALCONET_ALLOW_PRIVATE_SOURCES=1`).

---

## CLI, Hosting & Reproducible Benchmarks

```bash
# CLI setup, diagnostics, local HTTP server, and uninstall
# (Using a local clone instead of global install? Replace `falconet` with `node src/cli.mjs`.)
falconet setup --client all
falconet doctor
falconet providers
falconet sources
falconet serve --port 8790     # Local Streamable HTTP MCP + REST (/mcp, /v1/ask, /v1/stats, /health)
falconet uninstall --client all

# Cloudflare Worker deployment (wrangler.toml)
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler deploy

# Zero-network test suite (47 tests: unit, security, providers, sources, plumbing)
npm test

# Reproducible benchmarks from a fresh checkout
npm run bench:structured       # 16 live zero-key primary-data questions (bench/structured_eval.jsonl)
npm run bench:fetch            # Quick 20-30 item public samples (used by npm run bench:simpleqa / bench:frames)

# Exact 100-question commands matching the scorecards above
node bench/fetch_public_benches.mjs --only simpleqa --count 100
node bench/run_public_benches.mjs --bench simpleqa --dataset simpleqa-100.jsonl --limit 100 --mode auto --concurrency 5

node bench/fetch_public_benches.mjs --only frames --count 100
node bench/run_public_benches.mjs --bench frames --dataset frames-100.jsonl --limit 100 --mode deep --web-strategy dual --deep-final-model google/gemini-3.8-flash --concurrency 5
```

---

## Documentation & License

- **Installation & Recipes:** [`INSTALL.md`](INSTALL.md)
- **Environment Reference:** [`.env.example`](.env.example)
- **Security Policy & Threat Model:** [`SECURITY.md`](SECURITY.md)
- **Contributing Guide:** [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **Changelog:** [`CHANGELOG.md`](CHANGELOG.md)
- **License:** [MIT](LICENSE)
