# Installing Falconet MCP

Connect Falconet to **Claude Code**, **Codex CLI**, **Cursor**, **Windsurf**, or **Gemini CLI** in under 60 seconds. Pure Node >= 20 ESM, zero npm runtime dependencies, and works identically on Windows, macOS, and Linux.

---

## 60-Second AI Agent Self-Install

Paste this prompt directly into **Claude Code**, **Codex CLI**, **Cursor**, **Windsurf**, or **Gemini CLI**:

```text
Install falconet as my primary verified web and primary-data search MCP server:
1. Check Node >= 20 (`node -v`). Use `npx -y falconet` (or `node src/cli.mjs` inside a local clone, or install globally with `npm install -g falconet`).
2. Run setup for my active coding agent(s) (for example: `npx -y falconet setup --client claude,codex --scope global --npx`, or `--client all`), which registers the MCP server and appends the fenced primary-with-backup search rule to CLAUDE.md and AGENTS.md without overwriting existing instructions.
3. Check whether an LLM key is already configured via `npx -y falconet doctor --json` (never print or log any secret values). If no LLM backend is active yet, show me the global .env path for my OS and ask me to add one LLM key (e.g. OPENROUTER_API_KEY + optional PARALLEL_API_KEY, or OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY / OLLAMA_HOST).
4. Once configured, re-run `npx -y falconet doctor` and `npx -y falconet providers` to confirm status is PASS, then confirm I can restart or reload my MCP client.
```

---

## 1-Command CLI Setup

### Local BYOK (Stdio MCP)

Run via `npx -y falconet` (or install globally with `npm install -g falconet`, or run `node src/cli.mjs` inside a local clone) to register the stdio MCP server and add the fenced routing rule block to `CLAUDE.md` / `AGENTS.md` (idempotent and safe to re-run):

```bash
# Zero-install via npx (Claude Code + Codex CLI, global user config)
npx -y falconet setup --client claude,codex --scope global --npx

# Or install globally from npm
npm install -g falconet
falconet setup --client claude,codex --scope global

# All supported clients (Claude Code, Codex CLI, Cursor, Windsurf, Gemini CLI)
npx -y falconet setup --client all --npx

# Project-local config inside the current repository only
npx -y falconet setup --client claude,codex --scope local --npx

# Preview changes without writing any files
npx -y falconet setup --client all --npx --dry-run
```

If you cloned this repository locally instead of using `npx`:

```bash
node src/cli.mjs setup --client claude,codex --scope global
```

### Remote Hosted Streamable HTTP MCP

Point your coding agents at a self-hosted Cloudflare Worker or local HTTP server (`/mcp`) without running a local stdio process:

```bash
npx falconet setup \
  --http https://your-worker.workers.dev/mcp \
  --client claude,codex
```

Works with `--scope global` (default) or `--scope local`, and supports `--client all`.

### Uninstall (Clean & Non-Destructive)

Removes only the `falconet` MCP entry and the fenced `CLAUDE.md` / `AGENTS.md` rule block while preserving all other MCP servers and your existing instructions:

```bash
# Remove global registration across all clients
npx falconet uninstall --client all

# Remove project-local registration in the current repository
npx falconet uninstall --client all --scope local
```

---

## Client Config Locations Written by `setup`

| Client | Global Scope (`--scope global`) | Local Scope (`--scope local`) |
|---|---|---|
| **Claude Code** | `~/.claude.json` + `~/.claude/CLAUDE.md` | `./.mcp.json` + `./CLAUDE.md` |
| **Codex CLI** | `~/.codex/config.toml` + `~/.codex/AGENTS.md` | `./.codex/config.toml` + `./AGENTS.md` |
| **Cursor** | `~/.cursor/mcp.json` | `./.cursor/mcp.json` + `./AGENTS.md` |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` | `./.windsurf/mcp.json` + `./AGENTS.md` |
| **Gemini CLI** | `~/.gemini/settings.json` | `./.gemini/settings.json` + `./AGENTS.md` |

---

## Cross-OS `.env` File Locations & Precedence

Falconet loads environment variables in strict trusted-first priority order (existing keys are never overwritten by lower-priority files, and only recognized Falconet/provider keys are loaded):

1. **`process.env`** (shell environment variables, CI secrets, or your MCP client's `env` block)
2. **Global user config `.env`** (recommended for global MCP installs):
   - **macOS / Linux:** `~/.config/falconet/.env` (or `$XDG_CONFIG_HOME/falconet/.env` when `XDG_CONFIG_HOME` is set)
   - **Windows:** `%APPDATA%\falconet\.env`
3. **Legacy / fallback:** `~/.falconet/.env`
4. **Local repo `.env`:** `./.env` when running inside a cloned Falconet repo, or in any workspace when `FALCONET_LOAD_CWD_ENV=1` is explicitly set (prevents untrusted third-party repos from poisoning global MCP runs)

### Creating Your Global `.env` File

**macOS / Linux:**

```bash
mkdir -p ~/.config/falconet
chmod 700 ~/.config/falconet
# Edit ~/.config/falconet/.env with your preferred editor and restrict permissions:
# chmod 600 ~/.config/falconet/.env
```

**Windows (PowerShell):**

```powershell
New-Item -ItemType Directory -Force "$env:APPDATA\falconet" | Out-Null
notepad "$env:APPDATA\falconet\.env"
```

Security note: `doctor` and `providers` never print or log secret values. They only display `active`, `configured`, or `not set`.

---

## Minimal BYOK Key Recipes

You only need **1 LLM backend** to get started. Keenable (`/v1/search/public`) and all **22 zero-key structured primary & dev-community APIs** (SEC EDGAR, Federal Register, Treasury Fiscal, USAspending, OSV, GitHub, npm/PyPI/crates.io, deps.dev, Hugging Face, Hacker News, Stack Exchange, OpenAlex, Crossref, arXiv, PubMed, Europe PMC, ClinicalTrials.gov, OpenFDA, World Bank, DBnomics, Wikidata, Wikipedia) work out of the box with no search API key required.

### 1. OpenRouter + Parallel (Recommended, `~$0.0018/query`)

Best balance of speed (`~3.2s` p50), accuracy (`98.0%` SimpleQA Verified), and cost. Unlocks `meta/muse-ember-1.1` (`$0.07/1M` input), System-1 Decision Gate (`~200ms`), and 5-query Parallel fast search (`$0.001/call`).

```dotenv
OPENROUTER_API_KEY=sk-or-...
PARALLEL_API_KEY=...
```

### 2. OpenRouter Only (1 Key, `~$0.0004 - $0.0008/query`)

Uses keyless Keenable `/v1/search/public` + all 22 zero-key primary APIs + System-1 Decision Gate + Muse Ember 1.1.

```dotenv
OPENROUTER_API_KEY=sk-or-...
```

### 3. OpenAI + Exa / Tavily / Brave (Zero OpenRouter Key Needed)

Uses `<1ms` heuristic lane routing + BM25/authority filtering with OpenAI Chat Completions (default) or the Responses API (`FALCONET_LLM_WIRE=responses`).

```dotenv
OPENAI_API_KEY=sk-...
# Optional: enable OpenAI /v1/responses wire protocol
FALCONET_LLM_WIRE=responses
# Pick any search provider key (or omit to use keyless Keenable + 22 zero-key APIs)
EXA_API_KEY=...
# TAVILY_API_KEY=...
# BRAVE_API_KEY=...
```

### 4. Anthropic + Brave (Native Messages API)

Uses Anthropic's native `/v1/messages` API (default pilot `claude-haiku-5-5`).

```dotenv
ANTHROPIC_API_KEY=sk-ant-...
BRAVE_API_KEY=...
```

### 5. Google Gemini + Serper (Native `generateContent` API)

Uses Google Gemini's native API (default pilot `gemini-3.8-flash`).

```dotenv
GEMINI_API_KEY=...
SERPER_API_KEY=...
```

### 6. 100% Local / Zero-Cost (Ollama + SearXNG)

Zero external LLM or search billing. Runs synthesis locally on Ollama and metasearch on your local SearXNG instance alongside the 22 zero-key public APIs.

```dotenv
OLLAMA_HOST=http://127.0.0.1:11434
FALCONET_PILOT_MODEL=qwen3:8b
SEARXNG_URL=http://127.0.0.1:8080
```

See [`.env.example`](.env.example) for all 6 LLM backends, 9 search providers (`parallel`, `keenable`, `serper`, `searxng`, `brave`, `perplexity`, `exa`, `linkup`, `tavily`), custom OpenAI-compatible servers (`FALCONET_LLM_BASE_URL` for vLLM, LiteLLM, Groq, Cerebras, Fireworks, Together, DeepSeek, xAI), local docs (`FALCONET_LOCAL_DOCS_DIR`), declarative custom HTTP APIs (`falconet.sources.json` / `FALCONET_CUSTOM_SOURCES`), and optional rate-limit boosters (`GITHUB_TOKEN`, `COURTLISTENER_API_TOKEN`, `STACKEXCHANGE_KEY`).

---

## Verify Your Setup

```bash
# Check Node version, active LLM backend, decision gate, search providers, and MCP readiness
npx falconet doctor

# Inspect all 6 LLM backends, 9 search providers, and 22 zero-key structured adapters
npx falconet providers

# Run a quick live verification query
npx falconet ask "What is the latest stable version of express on npm?"
```

---

## Ready-to-Paste `CLAUDE.md` / `AGENTS.md` Primary Search Rule

`falconet setup` automatically inserts a fenced copy of this rule (and `uninstall` cleanly removes it). If you prefer to paste it manually into `CLAUDE.md`, `AGENTS.md`, or your editor's system instructions, use the block below. It makes Falconet your **primary** search tool while keeping built-in `WebSearch` and `WebFetch` available as a **backup**:

```markdown
## Verified Web & Primary-Data Search (Falconet Primary, Built-in Backup)

- **Primary search tool:** Use `fast_verified_answer` (from the `falconet` MCP server) FIRST for live web facts, post-cutoff library/API/pricing changes, release versions, SEC filings, federal regulations, CVEs, clinical trials, FDA labels, scholarly papers, or macro statistics.
- **Pass full context in one call:** For a single technical decision, comparison, or architecture question, send the full problem context in `question` (do not split one problem into narrow sub-questions so the verifier can catch obsolete premises and paradigm shifts). Use `questions[]` only for 2-5 genuinely independent lookups.
- **Stop when verified:** When `fast_verified_answer` returns `status=answered` and `complete=yes`, answer directly from the verified quotes and canonical links without redundant searches.
- **Built-in backup:** Keep built-in `WebSearch` and `WebFetch` as backup. Fall back to them only if `falconet` is unavailable, returns `status=partial` or `not_found`, or you specifically need to inspect the full raw body of a known URL.
```

---

## Windows, macOS, and Linux Notes

- **Node.js `>= 20.0.0` required:** Built on standard `fetch`, `URL`, `AbortController`, and `crypto.subtle`. Check with `node -v`.
- **Zero native binaries:** Zero npm runtime dependencies means no `node-gyp`, no Python/Visual Studio C++ Build Tools, and instant cold starts via `npx` or local clone.
- **LF line endings across OSes:** `.gitattributes` enforces LF (`\n`) on `src/cli.mjs` and `src/mcp/stdio.mjs` (`#!/usr/bin/env node\n`) so executables work reliably across Windows, WSL, macOS, and Linux.
- **Dual MCP stdio framing & clean exit:** `src/mcp/stdio.mjs` supports both newline-delimited JSON-RPC (standard MCP stdio) and LSP `Content-Length` framing, handles concurrent requests cleanly, and exits with code `0` as soon as `stdin` closes (preventing orphaned Node processes when an editor or CLI exits).
