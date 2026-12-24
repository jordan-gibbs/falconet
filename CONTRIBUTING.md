# Contributing to Falconet

Thank you for helping make verified web and primary-data retrieval faster, cheaper, and open to every AI agent stack.

## Engineering Principles

1. **Zero npm runtime dependencies:** Every file under `src/` must use pure Web-standard ESM (`fetch`, `URL`, `AbortController`, `crypto.subtle`, `performance.now`) so the package runs identically on Node >= 20 and Cloudflare Workers.
2. **Never log secrets:** Never print, echo, or interpolate API keys or `.env` values into logs, CLI output, or error messages.
3. **Deterministic verification first:** Grounding checks, URL canonicalization, SSRF guards, and quote matching stay deterministic and `<5ms`.
4. **Clean prose formatting:** Avoid em dashes in code, comments, prompts, and documentation. Use standard ASCII hyphens or colons instead.

## Local Setup and Verification

```bash
# Inspect your local runtime, LLM backend, search providers, and MCP install snippets
node src/cli.mjs doctor
node src/cli.mjs providers

# Run all zero-network unit, production, and provider tests
npm test
node --test test/providers.test.mjs

# Syntax-check modified modules
node --check src/core/llm.mjs
```

## Adding a Search Provider

1. Create a pure Web-standard ESM module under `src/search/<provider>.mjs` exporting `<provider>Search({ query, apiKey, maxResults, timeoutMs, fetchImpl = fetch })`.
2. Sanitize every returned URL with `sanitizePublicUrl` and skip spam hosts via `isJunkUrl` from `src/core/utils.mjs`.
3. Return normalized evidence objects matching:
   ```js
   {
     url,
     host,
     title,
     text,
     published_at: "",
     provider: "<provider>",
     origin: "web",
     authority: scoreSourceAuthority({ url, origin: "web" }),
   }
   ```
4. Register the provider's environment variable in `resolveRuntimeKeys()` (`src/core/env.mjs`), wire it into `src/search/providers.mjs` and `src/search/fanout.mjs`, document it in `.env.example`, and add it to `SEARCH_PROVIDER_SPECS` in `src/cli.mjs`.
5. Add zero-network mocked unit tests in `test/providers.test.mjs` passing a custom `fetchImpl`.

## Adding an LLM Backend or Wire Protocol

1. Add the backend entry to `LLM_PROVIDER_CATALOG` and `PROVIDER_DEFAULTS` in `src/core/llm.mjs`.
2. Register any new environment keys in `resolveRuntimeKeys()` (`src/core/env.mjs`) and update `resolveLlmBackend(keys)` in `src/core/llm.mjs`.
3. Implement or reuse the wire handler (`chat`, `responses`, `anthropic`, `gemini`, or a new protocol) inside `callUniversalLlmJson`, returning the standard normalized shape:
   ```js
   {
     ok: true,
     model,
     provider,
     wire,
     elapsed_ms,
     data,
     raw,
     usage: { prompt_tokens, completion_tokens, total_tokens },
     cost_usd,
   }
   ```
4. Handle HTTP 400 compatibility retries gracefully for optional fields such as `reasoning` and `response_format`, and sanitize any secret before formatting error strings.
5. Add mocked request/response assertions in `test/providers.test.mjs`.

## Adding a Zero-Key Structured Adapter

1. Implement the adapter in the matching domain module under `src/adapters/` (or create a new file for a new domain) exporting `search<Source>({ query, contactEmail, timeoutMs, fetchImpl = fetch })`.
2. Send a polite `User-Agent` header containing `contactEmail` when calling public institutional APIs (SEC EDGAR, OpenAlex, Wikimedia, etc.) and always use `fetchWithTimeout`.
3. Return `{ ok, adapter, results, elapsed_ms }` where each result has `origin: "structured"`, a canonical public `url`, and concise factual `text`.
4. Register the adapter in `ADAPTER_CATALOG` and wire lane/ID triggers in `selectAdaptersForQuery()` inside `src/adapters/index.mjs`.
5. Add routing and parser tests in `test/unit.test.mjs`.

## Pull Request Checklist

- All tests pass (`npm test`).
- Zero new runtime dependencies in `package.json`.
- Compatible with both Node >= 20 and Cloudflare Workers (no unguarded `node:*` imports in core/engine/search/adapters/mcp handler).
- No secrets, `.env` files, or API keys committed or logged.
