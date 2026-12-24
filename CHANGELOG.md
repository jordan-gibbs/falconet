# Changelog

All notable changes to Falconet are documented here.

## [0.1.0] - 2026-12-24

### Added
- Pure Web-standard ESM core engine with zero npm runtime dependencies (Node >= 20 and Cloudflare Workers compatible).
- Single-tool default MCP server (`fast_verified_answer` supporting single `question` or concurrent `questions[]`, plus optional raw fallback tools via `FALCONET_EXPOSE_RAW_TOOLS=1`).
- Universal BYOK LLM support across 6 backends: OpenRouter, OpenAI (Chat Completions and Responses API), Anthropic (native Messages API), Google Gemini (native `generateContent`), Ollama, and custom OpenAI-compatible servers.
- Multi-provider System-1 Decision Gate (`FALCONET_DECISION_MODE=auto|decisions|llm|heuristic`) supporting OpenRouter `/api/v1/decisions` with model pinning aliases (`subq`, `liquid`, `liquid-ultra`, `jev`), custom `FALCONET_DECISIONS_URL`, LLM mode, and `<1ms` local heuristic + BM25 pruning.
- 9 native web search providers: Parallel, Keenable (keyless `/v1/search/public` + auth failover), Exa, Tavily, Brave, Linkup, Perplexity Search, Serper, and self-hosted SearXNG.
- 22 zero-key structured primary & dev-community adapters (SEC EDGAR, Federal Register, Treasury Fiscal, USAspending, OSV, GitHub, npm/PyPI/crates.io, deps.dev, Hugging Face, Hacker News, Stack Exchange / Stack Overflow, OpenAlex, Crossref, arXiv, PubMed, Europe PMC, ClinicalTrials.gov, OpenFDA, World Bank, DBnomics, Wikidata, Wikipedia) plus optional CourtListener and Trueground L1 cartridges.
- Declarative custom HTTP/JSON sources (`FALCONET_SOURCES_FILE`, global OS `sources.json`, inline `FALCONET_CUSTOM_SOURCES`, or opt-in workspace `falconet.sources.json` via `FALCONET_TRUST_WORKSPACE_SOURCES=1`) with denylisted `${ENV_VAR}` header resolution, SSRF/redirect protection, and opt-in private hosts (`FALCONET_ALLOW_PRIVATE_SOURCES=1`).
- Local Markdown/Docs BM25 search (`FALCONET_LOCAL_DOCS_DIR`) indexing `.md`/`.mdx`/`.txt`/`.rst` directories (plus opt-in `.json` via `FALCONET_LOCAL_DOCS_JSON=1`) with symlink containment and sensitive-filename filtering.
- Deterministic `<5ms` grounding gate verifying verbatim quotes, canonical URLs, numeric boundary grounding, anti-citation-laundering, IPv4/IPv6 SSRF + redirect protection, and `<untrusted-source>` prompt-injection fencing.
- Cross-OS 1-command `setup` / `uninstall` CLI wiring Claude Code, Codex CLI, Cursor, Windsurf, and Gemini CLI with idempotent fenced `CLAUDE.md` / `AGENTS.md` primary-with-backup routing rules.
- Production Cloudflare Worker Streamable HTTP endpoint (`POST`/`GET`/`DELETE /mcp`, `/v1/ask`, `/v1/search`, `/v1/stats`, `/health`) with auth tiers, strict BYOK isolation, SHA-256 KV key hashing, streaming body & JSON-RPC batch caps, rate limiting, KV/Cache API edge caching, circuit breakers, and Analytics Engine telemetry.
