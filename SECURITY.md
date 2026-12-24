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

- `sanitizePublicUrl()` and `isPrivateHost()` in `src/core/utils.mjs` reject non-HTTP(S) schemes (`file:`, `javascript:`, `data:`, `ftp:`), embedded credentials (`user:pass@host`), and private/internal destinations before fetching or emitting citations:
  - Loopback, unspecified, and single-label hosts (`localhost`, `*.localhost`, `127.0.0.0/8`, `0.0.0.0/8`, `::`, `::1`, single-label names, trailing-dot FQDNs)
  - Local network and metadata hosts (`*.local`, `*.internal`, `*.home.arpa`, `metadata.goog`, `169.254.0.0/16`)
  - RFC1918 and CGNAT/reserved IPv4 ranges (`10.0.0.0/8`, `100.64.0.0/10`, `172.16.0.0/12`, `192.168.0.0/16`, multicast/reserved)
  - IPv6 ULA, link-local, multicast, NAT64, 6to4, and IPv4-mapped IPv6 (`fc00::/7`, `fe80::/10`, `ff00::/8`, `::ffff:0:0/96`)
- `safeRedirectFetch()` validates every HTTP redirect hop manually and strips auth headers on cross-origin redirects.
- Self-hosted local services (`OLLAMA_HOST`, `SEARXNG_URL`, `FALCONET_LLM_BASE_URL`, `FALCONET_ALLOW_PRIVATE_SOURCES=1`) are strictly operator-configured via trusted environment variables; untrusted workspace `./.env` and `./falconet.sources.json` are not auto-loaded unless explicitly opted in.

### 3. Credential Hygiene and Zero Secret Logging

- API keys and tokens from `.env` or environment variables are never printed by `doctor`, `providers`, telemetry endpoints, or structured logs.
- CLI status views report only `active`, `configured`, or `not set` and strip any credentials or query parameters before displaying endpoint URLs.
- Official vendor credentials (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`) are strictly bound to their canonical HTTPS origins and are never forwarded to arbitrary custom base URLs or custom decision endpoints.
- Google Gemini authentication is sent via the `x-goog-api-key` header (never URL query strings), and error snippets redact secrets before truncation.
- OpenRouter chat and decision requests send `provider: { data_collection: "deny" }` by default.
- HTTP authentication in `src/core/auth.mjs` uses constant-time comparison, SHA-256 KV token hashing (`key:sha256:<hex>`), fail-closed Worker defaults (`FALCONET_ALLOW_DEMO="0"`), strict local `Host`/`Origin` checks on `falconet serve`, and isolated BYOK env partitioning.

### 4. Supply-Chain Minimization

- Falconet ships with **zero npm runtime dependencies** and pure Web-standard APIs, minimizing transitive package supply-chain exposure across Node >= 20 and Cloudflare Workers deployments.

### 5. Input Bounds and Rate Limiting

- `validateAskPayload()` enforces strict payload schema validation (max 2,500 characters per question, max 5 questions per batch).
- `checkRateLimit()` enforces sliding-window per-key rate limiting on HTTP and MCP endpoints, and `CircuitBreaker` isolates failing upstream providers automatically.
