# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Falconet, please do not open a public issue with exploit details.

Instead, report it privately to the maintainers with:

- A clear description of the vulnerability and affected files or endpoints.
- Minimal reproduction steps or a mocked test case.
- Any suggested remediation or mitigation.

We aim to acknowledge reports within 48 hours and publish a fix or mitigation guidance promptly once validated.

## Threat Model and Built-in Defenses

Falconet fetches untrusted web pages and third-party API payloads on behalf of AI agents. The codebase enforces five core security boundaries:

### 1. Prompt Injection Fencing (`<untrusted-source>`)

- External web and API text returned by MCP tools is wrapped in `<untrusted-source>...</untrusted-source>` tags via `fenceUntrusted()` in `src/core/utils.mjs`.
- Any attacker-supplied `<untrusted-source>` or `</untrusted-source>` tag inside scraped content is neutralized (`[fence-stripped]`) before fencing so untrusted pages cannot break out of the data boundary.
- `verifyAnswerPacket()` in `src/core/verify.mjs` deterministically snaps citations to fetched canonical URLs, verifies verbatim quotes against retrieved text, and audits numeric claims so injected instructions cannot forge citations.

### 2. SSRF Protection

- `sanitizePublicUrl()` and `isPrivateHost()` in `src/core/utils.mjs` reject non-HTTP(S) schemes (`file:`, `javascript:`, `data:`, `ftp:`) and block private or internal destinations before fetching or emitting citations:
  - Loopback hosts (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0`)
  - Local network suffixes (`*.local`, `*.internal`)
  - RFC1918 private IPv4 ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`)
  - Link-local and cloud metadata addresses (`169.254.0.0/16`, including `169.254.169.254`)
  - IPv6 ULA and link-local prefixes (`fc00::/7`, `fd00::/8`, `fe80::/10`)
- Self-hosted local services (`OLLAMA_HOST`, `SEARXNG_URL`, `FALCONET_LLM_BASE_URL`) are strictly operator-configured via environment variables and are never controlled by untrusted query or tool input.

### 3. Credential Hygiene and Zero Secret Logging

- API keys and tokens from `.env` or environment variables are never printed by `doctor`, `providers`, telemetry endpoints, or structured logs.
- CLI status views report only `active`, `configured`, or `not set` and strip any credentials or query parameters before displaying endpoint URLs.
- Error snippets from upstream providers (including Google Gemini URLs that pass `?key=...`) scrub API keys before returning error strings.
- OpenRouter chat and decision requests send `provider: { data_collection: "deny" }` by default.
- HTTP authentication in `src/core/auth.mjs` uses constant-time comparison (`timingSafeStringEqual`) and SHA-256 key prefix hashing (`key_<hex>`) for rate-limit buckets and metrics.

### 4. Supply-Chain Minimization

- Falconet ships with **zero npm runtime dependencies** and pure Web-standard APIs, minimizing transitive package supply-chain exposure across Node >= 20 and Cloudflare Workers deployments.

### 5. Input Bounds and Rate Limiting

- `validateAskPayload()` enforces strict payload schema validation (max 2,500 characters per question, max 5 questions per batch).
- `checkRateLimit()` enforces sliding-window per-key rate limiting on HTTP and MCP endpoints, and `CircuitBreaker` isolates failing upstream providers automatically.
